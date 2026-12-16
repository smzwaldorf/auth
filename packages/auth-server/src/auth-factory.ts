import { oauthProvider } from "@better-auth/oauth-provider";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { and, eq } from "drizzle-orm";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { createGlobalLogout } from "./global-logout.js";
import { googleLoginEmail, loginAllowed, sessionAllowed } from "./login-policy.js";
import { magicLinkPlugins } from "./magic-link/plugin.js";
import type { LoginMailer } from "./magic-link/mail.js";
import { jwt } from "better-auth/plugins";

import { createAuditRecorder } from "./audit-service.js";
import { runtimeUrls, type RuntimeConfig } from "./runtime-config.js";
import type { Database } from "./db/database.js";
import { loginInvitations, user } from "./db/schema.js";
import * as schema from "./db/schema.js";
import { createDirectory } from "./directory/service.js";

import { createDevelopmentLogin } from "./development/plugin.js";
import { isDevelopmentIdentity } from "./development/policy.js";

export function createAuth(config: RuntimeConfig, db: Database, localDevelopmentRequests = new WeakSet<Request>(), mailer?: LoginMailer) {
  const { directoryAudience, trustedClientIds, authOrigin } = runtimeUrls(config);
  const recordAuditEvent = createAuditRecorder(db);
  const { hasLiveAppAccess } = createDirectory(db, config);

  function accessDenied(message: string): APIError {
    return new APIError("FORBIDDEN", { message, error: "access_denied" });
  }

  const auth = betterAuth({
    appName: "SMZ Identity",
    onAPIError: { errorURL: `${authOrigin}/sign-in/error` },
    baseURL: config.AUTH_ISSUER,
    secret: config.BETTER_AUTH_SECRET,
    trustedOrigins: async () => {
      const rows = await db.select({ origin: schema.applications.publicOrigin }).from(schema.applications)
        .innerJoin(schema.oauthClient, eq(schema.applications.clientId, schema.oauthClient.clientId))
        .where(and(eq(schema.applications.enabled, true), eq(schema.oauthClient.disabled, false)));
      return [authOrigin, config.APP_A_ORIGIN, config.APP_B_ORIGIN, ...(config.CMS_ORIGIN ? [config.CMS_ORIGIN] : []), ...rows.map(r => r.origin).filter((v): v is string => Boolean(v))];
    },
    session: { expiresIn: 30 * 24 * 60 * 60, updateAge: 24 * 60 * 60 },
    database: drizzleAdapter(db, { provider: "pg", schema, transaction: true }),
    emailAndPassword: { enabled: false, disableSignUp: true },
    account: {
      encryptOAuthTokens: true,
      storeStateStrategy: "database",
      accountLinking: {
        enabled: true,
        trustedProviders: ["google"],
        // Seeded adults start unverified; the first approved Google link is
        // what verifies them. mapProfileToUser still rejects unverified Google
        // emails, and the account-create hook still requires a live invitation.
        requireLocalEmailVerified: false,
        allowDifferentEmails: false,
        allowUnlinkingAll: false,
      },
    },
    socialProviders: {
      google: {
        clientId: config.GOOGLE_CLIENT_ID || "google-not-configured",
        clientSecret: config.GOOGLE_CLIENT_SECRET || "google-not-configured",
        accessType: "online",
        // Users are pre-provisioned by the directory seed. The first Google
        // login still needs to create the provider account link; the hooks below
        // reject any identity that is not an active, invited adult.
        prompt: "select_account",
        overrideUserInfoOnSignIn: false,
        scopes: ["openid", "profile", "email"],
        async mapProfileToUser(profile) {
          const email = await googleLoginEmail(db, config.SCHOOL_EMAIL_DOMAINS, profile);
          if (!email) {
            const reason = profile.email_verified === true ? "google_identity_mismatch" : "google_email_unverified";
            await recordAuditEvent({ eventType: "identity.login.denied", actor: "better-auth", detail: { reason } });
            throw accessDenied("Google sign-in could not be matched to an approved account");
          }
          return {
            name: profile.name,
            email,
            emailVerified: true,
            image: profile.picture,
          };
        },
      },
    },
    databaseHooks: {
      user: {
        update: {
          before: async (data, ctx) => {
            if (ctx?.path === "/update-user" && data.name !== undefined) {
              throw accessDenied("Name changes require a profile request and independent approval");
            }
            return { data };
          },
        },
        create: {
          before: async () => {
            await recordAuditEvent({ eventType: "identity.login.denied", actor: "better-auth", detail: { reason: "not_preapproved" } });
            throw accessDenied("This email is not pre-approved for SMZ Identity");
          },
        },
      },
      account: {
        create: {
          before: async (newAccount) => {
            if (isDevelopmentIdentity(newAccount.userId)) throw accessDenied("Development identities cannot link providers");
            if (newAccount.providerId !== "google") {
              await recordAuditEvent({ eventType: "identity.login.denied", actor: "better-auth", personId: newAccount.userId, detail: { reason: "provider_not_allowed" } });
              throw accessDenied("Google is the only enabled identity provider");
            }
            if (!(await loginAllowed(db, config, newAccount.userId))) {
              await recordAuditEvent({ eventType: "identity.login.denied", actor: "better-auth", personId: newAccount.userId, detail: { reason: "invitation_inactive" } });
              throw accessDenied("This login invitation is missing, expired, or inactive");
            }
            return { data: newAccount };
          },
          after: async (newAccount) => {
            if (newAccount.providerId !== "google") return;
            const now = new Date();
            await db.transaction(async (tx) => {
              await tx
                .update(loginInvitations)
                .set({ status: "activated", activatedAt: now, updatedAt: now })
                .where(and(eq(loginInvitations.personId, newAccount.userId), eq(loginInvitations.status, "pending")));
              await tx.update(user).set({ emailVerified: true, updatedAt: now }).where(eq(user.id, newAccount.userId));
            });
            await recordAuditEvent({ eventType: "identity.google.linked", actor: "better-auth", personId: newAccount.userId });
          },
        },
      },
      session: {
        create: {
          before: async (newSession) => {
            if (!(await sessionAllowed(db, config, newSession.userId))) {
              throw accessDenied("Login invitation or account access is inactive");
            }
            return { data: newSession };
          },
          after: async (newSession, ctx) => {
            if (ctx?.path === "/magic-link/verify") {
              await db.update(loginInvitations).set({ status: "activated", activatedAt: new Date(), updatedAt: new Date() })
                .where(and(eq(loginInvitations.personId, newSession.userId), eq(loginInvitations.status, "pending")));
            }
            await recordAuditEvent({ eventType: "identity.session.created", actor: "better-auth", personId: newSession.userId });
          },
        },
      },
    },
    plugins: [
      ...magicLinkPlugins(config, db, mailer),
      createDevelopmentLogin(config, db, { hasLiveAppAccess }, localDevelopmentRequests),
      createGlobalLogout(db),
      jwt({ jwt: { issuer: config.AUTH_ISSUER } }),
      oauthProvider({
        loginPage: "/sign-in",
        consentPage: "/consent",
        scopes: ["openid", "profile", "email", "directory:access", "offline_access"],
        cachedResources: new Set([directoryAudience]),
        enforcePerClientResources: true,
        identifierValidator: (identifier) => identifier === directoryAudience,
        grantTypes: ["authorization_code", "refresh_token"],
        cachedTrustedClients: trustedClientIds,
        allowDynamicClientRegistration: false,
        allowUnauthenticatedClientRegistration: false,
        silenceWarnings: { oauthAuthServerConfig: true },
        clientPrivileges: () => false,
        accessTokenExpiresIn: 15 * 60,
        refreshTokenExpiresIn: 30 * 24 * 60 * 60,
        refreshTokenReuseInterval: 120,
        customAccessTokenClaims: async ({ user: tokenUser, metadata, resources }) => {
          const clientId = typeof metadata?.clientId === "string" ? metadata.clientId : undefined;
          const targetsDirectory = resources?.length === 1 && resources[0] === directoryAudience;
          if (!targetsDirectory || !tokenUser?.id || !clientId || !(await hasLiveAppAccess(tokenUser.id, clientId))) {
            await recordAuditEvent({
              eventType: "oauth.token.denied",
              actor: "oauth-provider",
              personId: tokenUser?.id,
              clientId,
              detail: { reason: targetsDirectory ? "person_or_app_access_inactive" : "unexpected_resource" },
            });
            throw accessDenied("This person does not have active access to the requested application");
          }
          return {};
        },
      }),
    ],
  });

  return auth;
}
