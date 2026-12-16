import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { eq, like } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "../../src/auth-factory.js";
import { createApp } from "../../src/app.js";
import { config } from "../../src/config.js";
import { db, closeDatabase } from "../../src/db/client.js";
import { auditEvents, loginInvitations, verification, user, personRoles, people } from "../../src/db/schema.js";
import { magicLinkDeliveryLimits } from "../../src/magic-link/plugin.js";
import { applyDirectorySeed } from "../../src/seed/apply.js";
import { validateDirectorySeed } from "../../src/seed/model.js";
import type { LoginMail } from "../../src/magic-link/mail.js";
import { createMagicLinkBinding, magicLinkBindingField } from "../../src/magic-link/binding.js";
const seed = validateDirectorySeed(JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "seeds/directory.seed.example.json"), "utf8")));
const testConfig = { ...config, MAGIC_LINK_ENABLED: "true" as const };
const outbox: LoginMail[] = [];
const auth = createAuth(testConfig, db, undefined, async mail => { outbox.push(mail); });
const app = createApp(testConfig, db, async mail => { outbox.push(mail); });
const origin = new URL(config.AUTH_ISSUER).origin;
const email = seed.people[0]!.loginEmail!;
const personId = seed.people[0]!.id;
let bindingCookie = "";
let bindingCookieHeader = "";
async function signedQuery(clientId = "vite-app") {
  const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: clientId === "vite-app" ? "http://localhost:5173/callback" : "http://localhost:4000/auth/callback", scope: "openid profile email directory:access offline_access", resource: `${origin}/api/directory/v1`, state: "magic-state", nonce: "magic-nonce", code_challenge: createHash("sha256").update("v".repeat(64)).digest("base64url"), code_challenge_method: "S256" });
  const response = await auth.handler(new Request(`${config.AUTH_ISSUER}/oauth2/authorize?${query}`));
  return new URL(response.headers.get("location")!, origin).search.slice(1);
}
async function requestLink(target = email, clientId = "vite-app") {
  const response = await app.request(`${origin}/sign-in/magic-link`, { method: "POST", headers: { origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ email: target, oauth_query: await signedQuery(clientId) }) });
  bindingCookieHeader = response.headers.getSetCookie().find(cookie => cookie.includes("smz_magic_link_")) || "";
  bindingCookie = bindingCookieHeader.split(";", 1)[0] || "";
  return response;
}
const redeem = (url: string, cookie = "") => auth.handler(new Request(url, { headers: { accept: "text/html", ...(cookie ? { cookie } : {}) } }));
const sessionCookie = (response: Response) => response.headers.getSetCookie().map(cookie => cookie.split(";", 1)[0]!).find(cookie => cookie.includes("session_token=")) || "";
describe.runIf(process.env.RUN_DB_TESTS === "true").sequential("magic links", () => {
  beforeAll(async () => applyDirectorySeed(seed));
  beforeEach(async () => {
    outbox.length = 0;
    await db.delete(verification).where(like(verification.identifier, "magic-throttle:%"));
    await db.delete(verification).where(like(verification.identifier, "magic-budget:%"));
    await db.delete(auditEvents).where(eq(auditEvents.eventType, "identity.magic_link.delivery_limited"));
    await db.update(loginInvitations).set({ status: "pending", expiresAt: null }).where(eq(loginInvitations.personId, personId));
  });
  afterAll(closeDatabase);
  it.each(["vite-app", "express-app"])("completes %s code exchange with a delivered single-use link", async clientId => {
    expect((await requestLink(email, clientId)).status).toBe(200);
    expect(outbox).toHaveLength(1);
    expect(bindingCookie).toContain("smz_magic_link_");
    expect(bindingCookieHeader).toContain("Max-Age=300");
    expect(bindingCookieHeader).toContain("HttpOnly");
    expect(bindingCookieHeader).toContain("SameSite=Lax");
    const url = outbox[0]!.url;
    const token = new URL(url).searchParams.get("token")!;
    expect(await db.select().from(verification).where(eq(verification.identifier, token))).toHaveLength(0);
    const nonce = bindingCookie.split("=", 2)[1]!;
    const [stored] = await db.select().from(verification).where(eq(verification.identifier, createHash("sha256").update(token).digest("base64url")));
    expect(stored!.value).not.toContain(nonce);
    expect(stored!.value).toContain(createHash("sha256").update(nonce).digest("base64url"));
    const response = await redeem(url, bindingCookie);
    expect(response.status).toBe(302);
    const cookie = sessionCookie(response);
    expect(cookie).toContain("session_token");
    const resume = await auth.handler(new Request(response.headers.get("location")!, { headers: { cookie } }));
    const callback = new URL(resume.headers.get("location")!);
    expect(callback.searchParams.get("state")).toBe("magic-state");
    const code = callback.searchParams.get("code");
    expect(code).toBeTruthy();
    const body = new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code: code!, code_verifier: "v".repeat(64), redirect_uri: clientId === "vite-app" ? "http://localhost:5173/callback" : "http://localhost:4000/auth/callback", ...(clientId === "express-app" ? { client_secret: config.APP_B_CLIENT_SECRET } : {}) });
    const tokens = await auth.handler(new Request(`${config.AUTH_ISSUER}/oauth2/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body }));
    expect(tokens.status).toBe(200);
    expect(await tokens.json()).toMatchObject({ access_token: expect.any(String), id_token: expect.any(String), refresh_token: expect.any(String) });
    expect(sessionCookie(await redeem(url, bindingCookie))).toBe("");
  });
  it("accepts a school alias, delivers only to the stored address and shares its throttle", async () => {
    const id = randomUUID();
    const stored = `${id}@smzwaldorf.education`;
    await db.insert(people).values({ id, kind: "adult", displayName: "Test", normalizedLoginEmail: stored });
    await db.insert(user).values({ id, name: "Test", email: stored });
    await db.insert(loginInvitations).values({ id: randomUUID(), personId: id, normalizedEmail: stored });
    try {
      expect((await requestLink(`${id}@smzwaldorf.com`)).status).toBe(200);
      expect(outbox.map(mail => mail.email)).toEqual([stored]);
      expect(sessionCookie(await redeem(outbox[0]!.url, bindingCookie))).toContain("session_token");
      await requestLink(stored);
      expect(outbox).toHaveLength(1);
    } finally {
      await db.delete(user).where(eq(user.id, id));
      await db.delete(people).where(eq(people.id, id));
    }
  });
  it("rejects redemption outside the browser that requested the link", async () => {
    await requestLink();
    const response = await redeem(outbox[0]!.url);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`${origin}/magic-link/error`);
    expect(sessionCookie(response)).toBe("");
  });
  it("rejects a substituted browser binding", async () => {
    await requestLink();
    const cookieName = bindingCookie.split("=", 1)[0]!;
    const response = await redeem(outbox[0]!.url, `${cookieName}=${"A".repeat(43)}`);
    expect(response.headers.get("location")).toBe(`${origin}/magic-link/error`);
    expect(sessionCookie(response)).toBe("");
  });
  it("binds direct API link requests before delivery", async () => {
    const response = await app.request(`${config.AUTH_ISSUER}/sign-in/magic-link`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ email, oauth_query: await signedQuery() }) });
    const cookie = response.headers.getSetCookie().find(value => value.includes("smz_magic_link_")) || "";
    expect(response.status).toBe(200);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(outbox).toHaveLength(1);
    expect((await redeem(outbox[0]!.url)).headers.get("location")).toBe(`${origin}/magic-link/error`);
  });
  it("permits only one concurrent redemption across auth instances", async () => {
    await requestLink();
    const second = createAuth(testConfig, db);
    const responses = await Promise.all([redeem(outbox[0]!.url, bindingCookie), second.handler(new Request(outbox[0]!.url, { headers: { cookie: bindingCookie } }))]);
    expect(responses.filter(r => r.headers.get("set-cookie")?.includes("session_token"))).toHaveLength(1);
  });
  it("fails closed for unselected staging accounts and never assigns roles", async () => {
    const restricted = createAuth({ ...testConfig, STAGING_ADMIN_EMAIL: "admin@example.invalid", STAGING_PARENT_EMAIL: "parent@example.invalid" }, db, undefined, async mail => { outbox.push(mail); });
    const query = await signedQuery();
    const binding = createMagicLinkBinding();
    const response = await restricted.handler(new Request(`${config.AUTH_ISSUER}/sign-in/magic-link`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ email, oauth_query: query, [magicLinkBindingField]: binding.nonce }) }));
    expect(response.status).toBe(200);
    expect(outbox).toHaveLength(0);
    expect((await db.select().from(personRoles).where(eq(personRoles.personId, personId))).map(r => r.role).sort()).toEqual(["parent", "teacher"]);
  });
  it("rejects forged OAuth continuation before delivery", async () => {
    const response = await app.request(`${origin}/sign-in/magic-link`, { method: "POST", headers: { origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ email, oauth_query: "client_id=vite-app&sig=forged" }) });
    expect(response.status).toBe(400);
    expect(outbox).toHaveLength(0);
    expect(await db.select().from(verification).where(like(verification.identifier, "magic-budget:%"))).toHaveLength(0);
  });
  it("hides delivery failure and rejects foreign origins", async () => {
    const failing = createApp(testConfig, db, async () => { throw new Error("private provider detail"); });
    const body = new URLSearchParams({ email, oauth_query: await signedQuery() });
    const request = (requestOrigin: string) => failing.request(`${origin}/sign-in/magic-link`, { method: "POST", headers: { origin: requestOrigin, "content-type": "application/x-www-form-urlencoded" }, body });
    expect((await request("https://foreign.example")).status).toBe(403);
    const response = await request(origin);
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain("private provider detail");
  });
  it("acknowledges approved requests before delivery settles", async () => {
    let finishDelivery!: () => void;
    const pendingDelivery = new Promise<void>(resolve => { finishDelivery = resolve; });
    let deliveryStarted = false;
    const queued = createApp(testConfig, db, async () => {
      deliveryStarted = true;
      await pendingDelivery;
    });
    const body = JSON.stringify({ email, oauth_query: await signedQuery() });
    const response = await queued.fetch(new Request(`${config.AUTH_ISSUER}/sign-in/magic-link`, { method: "POST", headers: { origin, "content-type": "application/json" }, body }));
    expect(response.status).toBe(200);
    expect(deliveryStarted).toBe(true);
    finishDelivery();
    await pendingDelivery;
  });
  it("rejects expired links", async () => {
    await requestLink();
    const token = new URL(outbox[0]!.url).searchParams.get("token")!;
    await db.update(verification).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(verification.identifier, createHash("sha256").update(token).digest("base64url")));
    expect((await redeem(outbox[0]!.url, bindingCookie)).headers.get("location")).toContain("INVALID_TOKEN");
  });
  it("rejects access revoked between delivery and redemption", async () => {
    await requestLink();
    await db.update(loginInvitations).set({ status: "revoked" }).where(eq(loginInvitations.personId, personId));
    expect(sessionCookie(await redeem(outbox[0]!.url, bindingCookie))).toBe("");
  });
  it("does not send to or provision unknown identities and throttles resend", async () => {
    expect((await requestLink("unknown@example.invalid")).status).toBe(200);
    expect(outbox).toHaveLength(0);
    expect(await db.select().from(user).where(eq(user.email, "unknown@example.invalid"))).toHaveLength(0);
    expect((await requestLink("unknown@example.invalid")).status).toBe(429);
  });
  it.each([
    [magicLinkDeliveryLimits.recipientHour.scope, magicLinkDeliveryLimits.recipientHour.max, []],
    [magicLinkDeliveryLimits.recipientDay.scope, magicLinkDeliveryLimits.recipientDay.max, [magicLinkDeliveryLimits.recipientHour.scope]],
    [magicLinkDeliveryLimits.deploymentDay.scope, magicLinkDeliveryLimits.deploymentDay.max, [magicLinkDeliveryLimits.recipientHour.scope, magicLinkDeliveryLimits.recipientDay.scope]],
  ] as const)("stops delivery at the %s budget without revealing account status", async (scope, max, earlierScopes) => {
    expect((await requestLink()).status).toBe(200);
    expect(outbox).toHaveLength(1);
    await db.update(verification).set({ value: String(max) }).where(like(verification.identifier, `magic-budget:${scope}:%`));
    await db.delete(verification).where(like(verification.identifier, "magic-throttle:%"));
    for (const earlierScope of earlierScopes) await db.delete(verification).where(like(verification.identifier, `magic-budget:${earlierScope}:%`));
    const limited = await requestLink();
    const unknown = await requestLink(`${scope}@example.invalid`);
    expect(limited.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(await limited.text()).toBe(await unknown.text());
    expect(outbox).toHaveLength(1);
    const events = await db.select().from(auditEvents).where(eq(auditEvents.eventType, "identity.magic_link.delivery_limited"));
    expect(events).toHaveLength(1);
    expect(events[0]!.detail).toMatchObject({ budget: scope });
  });
  it("rejects all password routes even for well-formed credentials", async () => {
    for (const route of ["sign-in/email", "sign-up/email", "set-password", "change-password", "reset-password", "request-password-reset", "forget-password"]) {
      const response = await auth.handler(new Request(`${config.AUTH_ISSUER}/${route}`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ email, password: "not-a-real-password", name: "Test", newPassword: "not-a-real-password", currentPassword: "not-a-real-password", token: "invalid" }) }));
      expect(response.status).toBeGreaterThanOrEqual(400);
    }
    expect(outbox).toHaveLength(0);
  });
  it("renders the email form alongside Google and preserves OAuth continuation", async () => {
    const googleApp = createApp({ ...testConfig, GOOGLE_CLIENT_ID: "test", GOOGLE_CLIENT_SECRET: "test" }, db, async mail => { outbox.push(mail); });
    const query = await signedQuery();
    const html = await (await googleApp.request(`${origin}/sign-in?${query}`)).text();
    expect(html).toContain('name="email"');
    expect(html).toContain("使用 Google 繼續");
    expect(html).not.toContain('type="password"');
    const response = await googleApp.request(`${origin}/sign-in/magic-link`, { method: "POST", headers: { origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ email, oauth_query: query }) });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Check your email");
    expect(outbox).toHaveLength(1);
  });
  it("renders the same acknowledgement for failed and skipped delivery", async () => {
    const app = createApp(testConfig, db, async () => { throw new Error("private provider detail"); });
    const query = await signedQuery();
    const request = (target: string) => app.request(`${origin}/sign-in/magic-link`, { method: "POST", headers: { origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ email: target, oauth_query: query }) });
    const approved = await request(email);
    const unknown = await request("unknown@example.invalid");
    const approvedBody = await approved.text();
    const unknownBody = await unknown.text();
    expect(approved.status).toBe(200);
    expect(unknown.status).toBe(200);
    // Each response gets its own random binding. Compare all other headers and cookie attributes.
    const comparableHeaders = (response: Response) => {
      const headers = new Headers(response.headers);
      const cookies = headers.getSetCookie().map(cookie => {
        const binding = /^smz_magic_link_[A-Za-z0-9_-]{43}=[A-Za-z0-9_-]{43}(;.*)$/.exec(cookie);
        return binding ? `smz_magic_link=<random>${binding[1]}` : cookie;
      });
      expect(cookies.some(cookie => cookie.startsWith("smz_magic_link=<random>"))).toBe(true);
      headers.delete("set-cookie");
      return { headers: [...headers].sort(), cookies: cookies.sort() };
    };
    expect(comparableHeaders(approved)).toEqual(comparableHeaders(unknown));
    expect(approvedBody).toBe(unknownBody);
    expect(approvedBody).toContain("Check your email");
  });
});
