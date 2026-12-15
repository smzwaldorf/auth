import fs from "node:fs";
import path from "node:path";

import { and, count, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { config } from "../../src/config.js";
import { createDirectory } from "../../src/directory/service.js";
import { closeDatabase, db, pool } from "../../src/db/client.js";
import { appAccess, auditEvents, classMemberships, loginInvitations, oauthAccessToken, people, user } from "../../src/db/schema.js";
import { getAccessContext } from "../../src/directory/access-context.js";
import { applyDirectorySeed } from "../../src/seed/apply.js";
import { normalizeEmail, validateDirectorySeed } from "../../src/seed/model.js";

const enabled = process.env.RUN_DB_TESTS === "true";
const adultId = "10000000-0000-4000-8000-000000000001";
const gradeFourMembershipId = "41000000-0000-4000-8000-000000000001";
const seed = validateDirectorySeed(
  JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "seeds/directory.seed.example.json"), "utf8")) as unknown,
);

describe.runIf(enabled).sequential("live PostgreSQL directory", () => {
  beforeAll(async () => applyDirectorySeed(seed));
  afterAll(async () => closeDatabase());

  it("returns the parent and teacher scope union for a dual-role adult", async () => {
    const context = await getAccessContext(adultId, "vite-app", new Date("2026-08-15T00:00:00Z"));
    expect(context).toMatchObject({
      roles: ["parent", "teacher"],
      relatedStudentIds: ["10000000-0000-4000-8000-000000000002"],
      classScopes: { parent: ["G4"], teacher: ["G6"], effective: ["G4", "G6"] },
    });
  });

  it("keeps live dual-role directory reads bounded", async () => {
    const query = vi.spyOn(pool, "query");
    try {
      const directory = createDirectory(db, config);
      const access = await directory.getAccessContext(adultId, "vite-app");
      expect(query.mock.calls.length).toBeLessThanOrEqual(2);
      query.mockClear();
      const context = await directory.getDirectoryContext(adultId, "vite-app");
      expect(context).toMatchObject(access!);
      expect(context?.classScopes.effective).toEqual(["G4", "G6"]);
      expect(query.mock.calls.length).toBeLessThanOrEqual(5);
    } finally {
      query.mockRestore();
    }
  });

  it("is idempotent, including its audit record", async () => {
    await applyDirectorySeed(seed);
    const [before] = await db.select({ value: count() }).from(auditEvents).where(eq(auditEvents.eventType, "directory.seed.applied"));
    await applyDirectorySeed(seed);
    const [after] = await db.select({ value: count() }).from(auditEvents).where(eq(auditEvents.eventType, "directory.seed.applied"));
    expect(after?.value).toBe(before?.value);
  });

  it("accepts a normalized-equivalent login email for an existing person", async () => {
    const equivalent = structuredClone(seed);
    equivalent.people[0]!.loginEmail = equivalent.people[0]!.loginEmail!.toUpperCase();
    await expect(applyDirectorySeed(equivalent)).resolves.toBeUndefined();
    const [person] = await db.select().from(people).where(eq(people.id, adultId));
    expect(person?.normalizedLoginEmail).toBe(normalizeEmail(seed.people[0]!.loginEmail!));
  });

  it("rejects login-email reassignment before changing an existing identity", async () => {
    const changed = structuredClone(seed);
    changed.people[0]!.loginEmail = "replacement@example.invalid";
    changed.people[0]!.displayName = "Reassigned identity";
    const [beforeAudit] = await db.select({ value: count() }).from(auditEvents).where(eq(auditEvents.eventType, "directory.seed.applied"));

    await expect(applyDirectorySeed(changed)).rejects.toThrow(`Directory seed cannot change login email for existing person ${adultId}`);

    const [[person], [authUser], [invitation], [afterAudit]] = await Promise.all([
      db.select().from(people).where(eq(people.id, adultId)),
      db.select().from(user).where(eq(user.id, adultId)),
      db.select().from(loginInvitations).where(eq(loginInvitations.personId, adultId)),
      db.select({ value: count() }).from(auditEvents).where(eq(auditEvents.eventType, "directory.seed.applied")),
    ]);
    const originalEmail = normalizeEmail(seed.people[0]!.loginEmail!);
    expect(person).toMatchObject({ displayName: seed.people[0]!.displayName, normalizedLoginEmail: originalEmail });
    expect(authUser).toMatchObject({ name: seed.people[0]!.displayName, email: originalEmail });
    expect(invitation?.normalizedEmail).toBe(originalEmail);
    expect(afterAudit?.value).toBe(beforeAudit?.value);
  });

  it("filters inactive class relationships live", async () => {
    await db.update(classMemberships).set({ status: "inactive" }).where(eq(classMemberships.id, gradeFourMembershipId));
    const context = await getAccessContext(adultId, "vite-app", new Date("2026-08-15T00:00:00Z"));
    expect(context?.classScopes).toEqual({ parent: [], teacher: ["G6"], effective: ["G6"] });
    await db.update(classMemberships).set({ status: "active" }).where(eq(classMemberships.id, gradeFourMembershipId));
  });

  it("leaves legacy grants and current tokens untouched on reseed", async () => {
    const clientId = "vite-app", tokenId = crypto.randomUUID();
    const pair = and(eq(appAccess.personId, adultId), eq(appAccess.clientId, clientId));
    const [original] = await db.select().from(appAccess).where(pair);
    try {
      await db.insert(appAccess).values({ personId: adultId, clientId, status: "revoked" })
        .onConflictDoUpdate({ target: [appAccess.personId, appAccess.clientId], set: { status: "revoked" } });
      await db.insert(oauthAccessToken).values({ id: tokenId, userId: adultId, clientId, scopes: ["openid"] });
      await applyDirectorySeed(seed);
      expect(await db.select().from(appAccess).where(pair)).toMatchObject([{ status: "revoked" }]);
      expect(await db.select().from(oauthAccessToken).where(eq(oauthAccessToken.id, tokenId))).toHaveLength(1);
      expect(await getAccessContext(adultId, clientId)).not.toBeNull();
    } finally {
      await db.delete(oauthAccessToken).where(eq(oauthAccessToken.id, tokenId));
      if (original) await db.update(appAccess).set({ status: original.status }).where(pair);
      else await db.delete(appAccess).where(pair);
    }
  });
});
