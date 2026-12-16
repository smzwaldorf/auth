import { createHash } from "node:crypto";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { magicLink } from "better-auth/plugins";
import { eq, inArray, lte, sql } from "drizzle-orm";
import { createAuditRecorder } from "../audit-service.js";
import type { Database } from "../db/database.js";
import { user, verification } from "../db/schema.js";
import { isDevelopmentIdentity } from "../development/policy.js";
import { loginAllowed } from "../login-policy.js";
import type { RuntimeConfig } from "../runtime-config.js";
import { loginAddresses } from "../school-email.js";
import { normalizeEmail } from "../seed/model.js";
import { hashMagicLinkBinding, isMagicLinkBinding, magicLinkBindingCookieName, magicLinkBindingField, matchesMagicLinkBinding, readMagicLinkBindingCookie } from "./binding.js";
import { queueLoginMail, resendMailer, type LoginMailer } from "./mail.js";

export const magicLinkDeliveryLimits = {
  recipientHour: { scope: "recipient-hour", seconds: 60 * 60, max: 3 },
  recipientDay: { scope: "recipient-day", seconds: 24 * 60 * 60, max: 5 },
  deploymentDay: { scope: "deployment-day", seconds: 24 * 60 * 60, max: 100 },
} as const;

// Persist throttles in Postgres so separate Worker instances share the limit.
async function throttle(db: Database, key: string, seconds: number) {
  const id = `magic-throttle:${createHash("sha256").update(key).digest("hex")}`;
  const now = new Date();
  const rows = await db.insert(verification).values({ id, identifier: id, value: "throttle", expiresAt: new Date(now.getTime() + seconds * 1000) })
    .onConflictDoUpdate({ target: verification.id, set: { expiresAt: new Date(now.getTime() + seconds * 1000) }, setWhere: lte(verification.expiresAt, now) }).returning({ id: verification.id });
  if (!rows.length) throw new APIError("TOO_MANY_REQUESTS", { message: "Please wait before requesting another link" });
}
async function limitIp(db: Database, ip: string | null, purpose: string, max: number) {
  if (!ip) return; // Hosted requests get Cloudflare's trusted CF-Connecting-IP.
  const bucket = Math.floor(Date.now() / 60000);
  const id = `magic-throttle:${createHash("sha256").update(`${purpose}:${ip}:${bucket}`).digest("hex")}`;
  const [row] = await db.insert(verification).values({ id, identifier: id, value: "1", expiresAt: new Date((bucket + 2) * 60000) })
    .onConflictDoUpdate({ target: verification.id, set: { value: sql`(${verification.value}::integer + 1)::text` } }).returning({ value: verification.value });
  if (!row || Number(row.value) > max) throw new APIError("TOO_MANY_REQUESTS");
}

async function incrementDeliveryBudget(db: Database, scope: string, key: string, seconds: number) {
  const bucket = Math.floor(Date.now() / (seconds * 1000));
  const digest = createHash("sha256").update(key).digest("hex");
  const id = `magic-budget:${scope}:${digest}:${bucket}`;
  const [row] = await db.insert(verification).values({ id, identifier: id, value: "1", expiresAt: new Date((bucket + 2) * seconds * 1000) })
    .onConflictDoUpdate({ target: verification.id, set: { value: sql`(${verification.value}::integer + 1)::text` } }).returning({ value: verification.value });
  return Number(row?.value ?? Number.POSITIVE_INFINITY);
}

async function reserveDeliveryBudget(db: Database, recipientId: string) {
  const budgets = [
    { ...magicLinkDeliveryLimits.recipientHour, key: recipientId },
    { ...magicLinkDeliveryLimits.recipientDay, key: recipientId },
    { ...magicLinkDeliveryLimits.deploymentDay, key: "deployment" },
  ];
  for (const budget of budgets) {
    const count = await incrementDeliveryBudget(db, budget.scope, budget.key, budget.seconds);
    if (count > budget.max) return { allowed: false, scope: budget.scope, firstExceeded: count === budget.max + 1 };
  }
  return { allowed: true } as const;
}

export function magicLinkPlugins(config: RuntimeConfig, db: Database, mailer: LoginMailer = resendMailer(config)) {
  const recordAuditEvent = createAuditRecorder(db);

  async function uniqueRecipient(email: string) {
    const matches = await db.select({ id: user.id, email: user.email }).from(user)
      .where(inArray(user.email, loginAddresses(email, config.SCHOOL_EMAIL_DOMAINS))).limit(2);
    return matches.length === 1 ? matches[0] : undefined;
  }

  return [magicLink({ disableSignUp: true, expiresIn: 300, storeToken: "hashed", sendMagicLink: async ({ email, url, token, metadata }) => {
    const candidate = await uniqueRecipient(email);
    if (!candidate || candidate.email !== email || isDevelopmentIdentity(candidate.id) || !(await loginAllowed(db, config, candidate.id))) return;
    const budget = await reserveDeliveryBudget(db, candidate.id);
    if (!budget.allowed) {
      if (budget.firstExceeded) {
        try { await recordAuditEvent({ eventType: "identity.magic_link.delivery_limited", actor: "magic-link-policy", personId: candidate.id, detail: { budget: budget.scope } }); }
        catch { console.warn("Magic-link delivery limit audit recording failed", { budget: budget.scope }); }
      }
      return;
    }
    // Better Auth creates the single-use record before invoking this callback.
    // Persist the server-selected continuation before the token leaves the issuer.
    const identifier = createHash("sha256").update(token).digest("base64url");
    const binding = metadata?.binding;
    const callbackURL = metadata?.callbackURL;
    if (typeof binding !== "string" || !isMagicLinkBinding(binding) || typeof callbackURL !== "string") {
      throw new APIError("BAD_REQUEST");
    }
    const [saved] = await db.update(verification).set({ value: JSON.stringify({ email, binding, callbackURL }) })
      .where(eq(verification.identifier, identifier)).returning({ id: verification.id });
    if (!saved) throw new APIError("INTERNAL_SERVER_ERROR");
    queueLoginMail(mailer, { email, url });
  }}), {
    id: "smz-magic-link-policy",
    hooks: { before: [{ matcher: (ctx: { path?: string }) => ["/sign-in/email", "/sign-up/email", "/set-password", "/change-password", "/reset-password", "/request-password-reset", "/forget-password"].some(p => ctx.path === p || ctx.path?.startsWith(p + "/")), handler: createAuthMiddleware(async () => { throw new APIError("FORBIDDEN", { code: "PASSWORD_AUTH_DISABLED", message: "Password authentication is disabled" }); }) },
    { matcher: (ctx: { path?: string }) => ctx.path === "/magic-link/verify", handler: createAuthMiddleware(async ctx => {
      if (config.MAGIC_LINK_ENABLED !== "true") throw new APIError("NOT_FOUND");
      await limitIp(db, ctx.headers?.get("cf-connecting-ip") ?? null, "verify", 30);
      if (!ctx.query) throw new APIError("BAD_REQUEST");
      const token = typeof ctx.query.token === "string" ? ctx.query.token : "";
      const hash = createHash("sha256").update(token).digest("base64url");
      const [record] = await db.select().from(verification).where(eq(verification.identifier, hash)).limit(1);
      if (record && record.expiresAt > new Date()) {
        let value: { email?: unknown; binding?: unknown; callbackURL?: unknown };
        try { value = JSON.parse(record.value) as typeof value; }
        catch {
          await db.delete(verification).where(eq(verification.id, record.id));
          throw ctx.redirect(`${new URL(config.AUTH_ISSUER).origin}/magic-link/error`);
        }
        const email = typeof value.email === "string" ? value.email : "";
        const candidate = await uniqueRecipient(email);
        if (!candidate || candidate.email !== email || isDevelopmentIdentity(candidate.id) || !(await loginAllowed(db, config, candidate.id))) {
          await db.delete(verification).where(eq(verification.id, record.id));
          throw ctx.redirect(`${new URL(config.AUTH_ISSUER).origin}/magic-link/error`);
        }
        const binding = typeof value.binding === "string" ? value.binding : "";
        const cookieName = magicLinkBindingCookieName(config.AUTH_ISSUER, binding);
        const nonce = cookieName ? readMagicLinkBindingCookie(ctx.headers?.get("cookie") ?? null, cookieName) : undefined;
        if (!matchesMagicLinkBinding(binding, nonce) || typeof value.callbackURL !== "string") {
          await db.delete(verification).where(eq(verification.id, record.id));
          throw ctx.redirect(`${new URL(config.AUTH_ISSUER).origin}/magic-link/error`);
        }
        // The plugin decodes these query values once and atomically consumes the token.
        ctx.query.callbackURL = encodeURIComponent(value.callbackURL);
        ctx.query.errorCallbackURL = `${new URL(config.AUTH_ISSUER).origin}/magic-link/error`;
        delete ctx.query.newUserCallbackURL;
      }
    }) }, { matcher: (ctx: { path?: string }) => ctx.path === "/sign-in/magic-link", handler: createAuthMiddleware(async ctx => {
      if (config.MAGIC_LINK_ENABLED !== "true") throw new APIError("NOT_FOUND");
      if (!ctx.headers || ctx.headers.get("origin") !== new URL(config.AUTH_ISSUER).origin) throw new APIError("FORBIDDEN");
      await limitIp(db, ctx.headers.get("cf-connecting-ip"), "send", 10);
      const email = typeof ctx.body?.email === "string" ? normalizeEmail(ctx.body.email) : "";
      if (!email || email.length > 254 || !email.includes("@")) throw new APIError("BAD_REQUEST");
      await throttle(db, `email:${loginAddresses(email, config.SCHOOL_EMAIL_DOMAINS)[0]}`, 60);
      const query = typeof ctx.body?.oauth_query === "string" ? ctx.body.oauth_query : "";
      if (!query || query.length > 8192 || !new URLSearchParams(query).has("sig")) throw new APIError("BAD_REQUEST", { message: "Start sign-in from an application" });
      const browserBinding = typeof ctx.body?.[magicLinkBindingField] === "string" ? ctx.body[magicLinkBindingField] : "";
      if (!isMagicLinkBinding(browserBinding)) throw new APIError("BAD_REQUEST", { message: "Start sign-in from an application" });
      // OAuth provider verifies oauth_query in its own before hook. Reauthorize
      // only after redemption proves it returned to the initiating browser.
      const continuation = new URLSearchParams(query);
      for (const key of ["sig", "exp", "ba_iat", "ba_pl", "max_age"]) continuation.delete(key);
      const prompt = (continuation.get("prompt") || "").split(" ").filter(p => p && p !== "login").join(" ");
      if (prompt) continuation.set("prompt", prompt); else continuation.delete("prompt");
      ctx.body.metadata = { binding: hashMagicLinkBinding(browserBinding), callbackURL: `${config.AUTH_ISSUER}/oauth2/authorize?${continuation}` };
      ctx.body.callbackURL = new URL(config.AUTH_ISSUER).origin;
      ctx.body.errorCallbackURL = `${new URL(config.AUTH_ISSUER).origin}/magic-link/error`;
      delete ctx.body[magicLinkBindingField];
      delete ctx.body.newUserCallbackURL;
      const candidate = await uniqueRecipient(email);
      if (!candidate || isDevelopmentIdentity(candidate.id) || !(await loginAllowed(db, config, candidate.id))) return ctx.json({ status: true });
      // The submitted alias is a lookup key only. Bind and deliver to the approved address.
      ctx.body.email = candidate.email;
    }) }] },
  }];
}
