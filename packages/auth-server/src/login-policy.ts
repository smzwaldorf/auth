import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type { Database } from "./db/database.js";
import { loginInvitations, people, personRoles, user } from "./db/schema.js";
import type { RuntimeConfig } from "./runtime-config.js";
import { validDevelopmentIdentity } from "./development/identity.js";
import { isDevelopmentIdentity } from "./development/policy.js";
import { normalizeEmail } from "./seed/model.js";

export function stagingRoleAllowed(email: string, roles: Array<{ role: string }>, config: RuntimeConfig): boolean {
  const normalized = normalizeEmail(email);
  if (normalized === config.STAGING_ADMIN_EMAIL) return roles.some(r => r.role === "admin");
  if ([config.STAGING_PARENT_EMAIL, ...(config.STAGING_PARENT_EMAILS ?? [])].includes(normalized)) return roles.some(r => r.role === "parent") && !roles.some(r => r.role === "admin");
  return false;
}

export async function loginAllowed(db: Pick<Database, "select">, config: RuntimeConfig, userId: string): Promise<boolean> {
  // Auth uses text IDs. Reject non-canonical IDs before binding a UUID so
  // PostgreSQL can use the directory primary keys without casting the columns.
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(userId)) return false;
  const staging = config.STAGING_ADMIN_EMAIL || config.STAGING_PARENT_EMAIL || config.STAGING_PARENT_EMAILS?.length;
  const [row] = await db.select({
    email: user.email,
    personEmail: people.normalizedLoginEmail,
    invitationEmail: loginInvitations.normalizedEmail,
    roles: staging
      ? sql<string[]>`array(select role::text from ${personRoles} where person_id = ${userId})`
      : sql<string[]>`array[]::text[]`,
  }).from(user).innerJoin(people, eq(people.id, userId))
    .innerJoin(loginInvitations, eq(loginInvitations.personId, people.id))
    .where(and(eq(user.id, userId), eq(people.kind, "adult"), eq(people.status, "active"),
      inArray(loginInvitations.status, ["pending", "activated"]),
      or(isNull(loginInvitations.expiresAt), gt(loginInvitations.expiresAt, new Date())))).limit(1);
  if (!row || normalizeEmail(row.email) !== row.personEmail || row.personEmail !== row.invitationEmail) return false;
  if (staging) return stagingRoleAllowed(row.email, row.roles.map(role => ({ role })), config);
  return true;
}

// Synthetic accounts must satisfy their stricter local-only identity checks.
export function sessionAllowed(db: Pick<Database, "select">, config: RuntimeConfig, id: string) {
  return isDevelopmentIdentity(id)
    ? validDevelopmentIdentity(db, config, id)
    : loginAllowed(db, config, id);
}
