import { and, eq, sql } from "drizzle-orm";
import type { Database } from "../db/database.js";
import type { RuntimeConfig } from "../runtime-config.js";
import { AdminError } from "./model.js";
import { t } from "./i18n.js";
import { personRoles, session } from "../db/schema.js";
import { sessionAllowed } from "../login-policy.js";

type Connection = Pick<Database, "select">;
export async function isAdmin(db: Connection, config: RuntimeConfig, id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
  const [role] = await db.select({ id: personRoles.personId }).from(personRoles)
    .where(and(eq(personRoles.personId, id), eq(personRoles.role, "admin"))).limit(1);
  return !!role && sessionAllowed(db, config, id);
}

// Serialize directory writes and recheck the actor on the transaction's connection.
export async function requireAdminWrite(
  tx: Pick<Database, "select" | "execute">, config: RuntimeConfig, actorId: string, sessionId: string,
) {
  await tx.execute(sql`select pg_advisory_xact_lock(73692041)`);
  const [live] = await tx.select({ id: session.id }).from(session).where(and(
    eq(session.id, sessionId), eq(session.userId, actorId), sql`${session.expiresAt} > now()`,
  ));
  if (!live || !(await isAdmin(tx, config, actorId))) {
    throw new AdminError(t("Administrator access is no longer active."), 403);
  }
}
