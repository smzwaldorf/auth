import fs from "node:fs";
import path from "node:path";

import { count, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { closeDatabase, db } from "../../src/db/client.js";
import { appAccess, applications, auditEvents, classMemberships, loginInvitations, oauthClient, people, user } from "../../src/db/schema.js";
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

  it("ignores legacy grant revocation while enforcing disabled applications", async () => {
    const [previousGrant] = await db.select({ status: appAccess.status }).from(appAccess).where(eq(appAccess.personId, adultId));
    const [previousApplication] = await db.select({ enabled: applications.enabled }).from(applications).where(eq(applications.clientId, "vite-app"));
    const [previousClient] = await db.select({ disabled: oauthClient.disabled }).from(oauthClient).where(eq(oauthClient.clientId, "vite-app"));
    try {
      await db.update(appAccess).set({ status: "revoked" }).where(eq(appAccess.personId, adultId));
      expect(await getAccessContext(adultId, "vite-app")).not.toBeNull();
      await db.update(applications).set({ enabled: false }).where(eq(applications.clientId, "vite-app"));
      expect(await getAccessContext(adultId, "vite-app")).toBeNull();
    } finally {
      if (previousGrant) await db.update(appAccess).set({ status: previousGrant.status }).where(eq(appAccess.personId, adultId));
      if (previousApplication) await db.update(applications).set({ enabled: previousApplication.enabled }).where(eq(applications.clientId, "vite-app"));
      if (previousClient) await db.update(oauthClient).set({ disabled: previousClient.disabled }).where(eq(oauthClient.clientId, "vite-app"));
    }
  });
});
