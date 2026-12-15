import type { RuntimeConfig } from "../runtime-config.js";
import { sessionAllowed } from "../login-policy.js";
import { and, eq, gte, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";

import type { Database } from "../db/database.js";
import {
  oauthClient,
  applications,
  classMemberships,
  classes,
  families,
  familyMemberships,
  people,
  personRoles,
} from "../db/schema.js";

export type FamilyRelationship = "father" | "mother" | "guardian" | "child";
export type DeliveryGuardianRelationship = Exclude<FamilyRelationship, "child">;

export type AccessContext = {
  sub: string;
  clientId: string;
  access: "active";
  roles: Array<"admin" | "teacher" | "parent" | "student">;
  familyMemberships: Array<{ familyId: string; relationship: FamilyRelationship }>;
  relatedStudentIds: string[];
  classScopes: { parent: string[]; teacher: string[]; effective: string[] };
};

export type DirectoryClassRow = { id: string; code: string; displayName: string };
export type DirectoryClassMembership = { classId: string; personId: string; relationship: "teacher" | "student" };
export type DirectoryFamilyMembership = { familyId: string; personId: string; relationship: FamilyRelationship };

export type DirectoryScope = {
  allowedFamilyIds: string[];
  familyMemberships: DirectoryFamilyMembership[];
  classMemberships: DirectoryClassMembership[];
  personIds: string[];
};

export type DeliveryContactFamily = {
  familyId: string;
  familyCode: string;
  relationships: DeliveryGuardianRelationship[];
  classIds: string[];
  classCodes: string[];
};

export type DeliveryContact = {
  personId: string;
  displayName: string;
  email: string;
  families: DeliveryContactFamily[];
};

/**
 * Apply the role and relationship boundary to already-live directory rows.
 *
 * Preconditions: the SQL caller has already removed disabled and out-of-date
 * people, families, and memberships, and has restricted classMemberships to
 * the active classes in `classes` (the effective class scope for non-admins).
 * Keeping the remaining visibility decision pure makes the CMS contract
 * reviewable without weakening the live session/app-admission checks.
 */
export function scopeDirectoryRows(input: {
  context: AccessContext;
  personId: string;
  classes: DirectoryClassRow[];
  classMemberships: DirectoryClassMembership[];
  familyMemberships: DirectoryFamilyMembership[];
}): DirectoryScope {
  const admin = input.context.roles.includes("admin");
  const ownFamilies = input.context.familyMemberships.map((membership) => membership.familyId);
  const ownStudents = new Set(input.context.relatedStudentIds);
  const teacherCodes = new Set(input.context.roles.includes("teacher") ? input.context.classScopes.teacher : []);
  const teacherClasses = new Set(input.classes.filter((schoolClass) => teacherCodes.has(schoolClass.code)).map((schoolClass) => schoolClass.id));
  const classMemberships = input.classMemberships.filter((membership) =>
    admin || teacherClasses.has(membership.classId) || membership.relationship === "teacher" || ownStudents.has(membership.personId),
  );
  const visibleStudents = new Set(classMemberships.filter((membership) => membership.relationship === "student").map((membership) => membership.personId));
  const allowedFamilyIds = new Set(
    admin
      ? input.familyMemberships.map((membership) => membership.familyId)
      : [...ownFamilies, ...input.familyMemberships.filter((membership) => membership.relationship === "child" && visibleStudents.has(membership.personId)).map((membership) => membership.familyId)],
  );
  const familyMemberships = input.familyMemberships.filter((membership) =>
    allowedFamilyIds.has(membership.familyId) && (admin || ownFamilies.includes(membership.familyId) || membership.relationship !== "child" || visibleStudents.has(membership.personId)),
  );
  const personIds = [...new Set([input.personId, ...familyMemberships.map((membership) => membership.personId), ...classMemberships.map((membership) => membership.personId)])].sort();
  return {
    allowedFamilyIds: [...allowedFamilyIds].sort(),
    familyMemberships,
    classMemberships,
    personIds,
  };
}

export function assembleAccessContext(input: {
  personId: string;
  clientId: string;
  roles: AccessContext["roles"];
  ownFamilies: AccessContext["familyMemberships"];
  relatedStudentIds: string[];
  parentClassCodes: string[];
  teacherClassCodes: string[];
}): AccessContext {
  const roles = [...new Set(input.roles)].sort();
  const parent = [...new Set(input.parentClassCodes)].sort();
  const teacher = roles.includes("teacher") ? [...new Set(input.teacherClassCodes)].sort() : [];
  return {
    sub: input.personId,
    clientId: input.clientId,
    access: "active",
    roles,
    familyMemberships: input.ownFamilies
      .map((membership) => ({ ...membership }))
      .sort((left, right) => `${left.familyId}:${left.relationship}`.localeCompare(`${right.familyId}:${right.relationship}`)),
    relatedStudentIds: [...new Set(input.relatedStudentIds)].sort(),
    classScopes: { parent, teacher, effective: [...new Set([...parent, ...teacher])].sort() },
  };
}

function todayUtc(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

function activeMemberships(at: Date) {
  const date = todayUtc(at);
  const activeFamily = and(
    eq(familyMemberships.status, "active"),
    or(isNull(familyMemberships.startsOn), lte(familyMemberships.startsOn, date)),
    or(isNull(familyMemberships.endsOn), gte(familyMemberships.endsOn, date)),
  );
  const activeClass = and(
    eq(classMemberships.status, "active"),
    or(isNull(classMemberships.startsOn), lte(classMemberships.startsOn, date)),
    or(isNull(classMemberships.endsOn), gte(classMemberships.endsOn, date)),
  );
  return { activeFamily, activeClass };
}

export function createDirectory(db: Database, config: RuntimeConfig) {
  function enabledClient(clientId: string) {
    return db.select({ id: applications.clientId }).from(applications)
      .innerJoin(oauthClient, eq(oauthClient.clientId, applications.clientId))
      .where(and(eq(applications.clientId, clientId), eq(applications.enabled, true), eq(oauthClient.disabled, false)));
  }

  async function hasLiveAppAccess(personId: string, clientId: string): Promise<boolean> {
    return await sessionAllowed(db, config, personId) && (await enabledClient(clientId)).length > 0;
  }

  async function getAccessContext(personId: string, clientId: string, at = new Date()): Promise<AccessContext | null> {
    if (!(await sessionAllowed(db, config, personId))) return null;
    const { activeFamily, activeClass } = activeMemberships(at);

    // One snapshot for the five related sets. Separate aggregates avoid a
    // roles × families × students × classes product for dual-role adults.
    type Scope = Omit<Parameters<typeof assembleAccessContext>[0], "personId" | "clientId">;
    const { rows: [scope] } = await db.execute<Scope>(sql`
      WITH own AS (
        SELECT family_id AS "familyId", relationship
        FROM ${familyMemberships} JOIN ${families} ON families.id = family_id
        WHERE person_id = ${personId} AND families.status = 'active' AND ${activeFamily}
      ), students AS (
        SELECT DISTINCT person_id
        FROM ${familyMemberships} JOIN ${people} ON people.id = person_id
        WHERE family_id IN (SELECT "familyId" FROM own) AND relationship = 'child'
          AND people.kind = 'student' AND people.status = 'active' AND ${activeFamily}
      ), members AS (
        SELECT ${personId}::uuid AS person_id, 'teacher'::directory.class_relationship AS relationship
        UNION ALL
        SELECT person_id, 'student' FROM students
      ), enrolled AS (
        SELECT code, relationship
        FROM members JOIN ${classMemberships} USING (person_id, relationship)
        JOIN ${classes} ON classes.id = class_id
        WHERE classes.status = 'active' AND ${activeClass}
      )
      SELECT
        ARRAY(SELECT role::text FROM ${personRoles} WHERE person_id = ${personId}) AS roles,
        COALESCE((SELECT json_agg(own) FROM own), '[]') AS "ownFamilies",
        ARRAY(SELECT person_id FROM students) AS "relatedStudentIds",
        ARRAY(SELECT code FROM enrolled WHERE relationship = 'student') AS "parentClassCodes",
        ARRAY(SELECT code FROM enrolled WHERE relationship = 'teacher') AS "teacherClassCodes"
      WHERE EXISTS ${enabledClient(clientId)}
    `);
    return scope ? assembleAccessContext({ personId, clientId, ...scope }) : null;
  }

  async function getDirectoryContext(personId: string, clientId: string) {
    const at = new Date();
    const context = await getAccessContext(personId, clientId, at);
    if (!context) return null;
    const { activeFamily, activeClass } = activeMemberships(at);
    const admin = context.roles.includes("admin");
    // Fetch only candidate memberships. Keep the final visibility check in
    // scopeDirectoryRows, including children shared by multiple households.
    const classRows = await db.select({
      id: classes.id, code: classes.code, displayName: classes.displayName,
      members: sql<DirectoryClassMembership[]>`coalesce(json_agg(json_build_object(
        'classId', ${classes.id}, 'personId', ${people.id}, 'relationship', ${classMemberships.relationship}
      )) filter (where ${people.id} is not null), '[]')`,
    }).from(classes)
      .leftJoin(classMemberships, and(eq(classMemberships.classId, classes.id), activeClass,
        admin ? undefined : or(
          inArray(classes.code, context.classScopes.teacher),
          eq(classMemberships.relationship, "teacher"),
          inArray(classMemberships.personId, context.relatedStudentIds),
        )))
      .leftJoin(people, and(eq(people.id, classMemberships.personId), eq(people.status, "active")))
      .where(and(eq(classes.status, "active"), admin ? undefined : inArray(classes.code, context.classScopes.effective)))
      .groupBy(classes.id);

    const memberships = classRows.flatMap(row => row.members);
    const students = memberships.filter(m => m.relationship === "student").map(m => m.personId);
    const own = context.familyMemberships.map(m => m.familyId);
    // ANY over the related IDs keeps the family primary-key lookup indexable
    // even when the viewer has both personal and teaching relationships.
    const relatedFamilies = db.select({ id: familyMemberships.familyId }).from(familyMemberships)
      .where(and(activeFamily, eq(familyMemberships.relationship, "child"), inArray(familyMemberships.personId, students)));
    const familyRows = await db.select({
      id: families.id, code: families.code, displayName: families.displayName,
      members: sql<DirectoryFamilyMembership[]>`coalesce(json_agg(json_build_object(
        'familyId', ${families.id}, 'personId', ${people.id}, 'relationship', ${familyMemberships.relationship}
      )) filter (where ${people.id} is not null), '[]')`,
    }).from(families)
      .leftJoin(familyMemberships, and(eq(familyMemberships.familyId, families.id), activeFamily))
      .leftJoin(people, and(eq(people.id, familyMemberships.personId), eq(people.status, "active")))
      .where(and(eq(families.status, "active"), admin ? undefined : or(
        inArray(families.id, own), sql`${families.id} = any(array${relatedFamilies})`,
      )))
      .groupBy(families.id);
    const scoped = scopeDirectoryRows({
      context, personId, classes: classRows, classMemberships: memberships,
      familyMemberships: familyRows.flatMap(row => row.members),
    });
    const persons = await db.select({ id: people.id, displayName: people.displayName, kind: people.kind })
      .from(people).where(and(eq(people.status, "active"), admin ? undefined : inArray(people.id, scoped.personIds)));
    const visibleFamilies = new Set(scoped.allowedFamilyIds);
    return { ...context, directory: {
      people: persons,
      families: familyRows.filter(row => admin || visibleFamilies.has(row.id)).map(({ members, ...family }) => family),
      classes: classRows.map(({ members, ...schoolClass }) => schoolClass),
      familyMemberships: scoped.familyMemberships,
      classMemberships: scoped.classMemberships,
    } };
  }

  async function getDeliveryContacts(at = new Date()): Promise<DeliveryContact[]> {
    const { activeFamily, activeClass } = activeMemberships(at);
    const guardianRows = await db
      .select({
        personId: people.id,
        displayName: people.displayName,
        email: people.normalizedLoginEmail,
        familyId: families.id,
        familyCode: families.code,
        relationship: familyMemberships.relationship,
      })
      .from(familyMemberships)
      .innerJoin(families, and(eq(families.id, familyMemberships.familyId), eq(families.status, "active")))
      .innerJoin(people, and(
        eq(people.id, familyMemberships.personId),
        eq(people.kind, "adult"),
        eq(people.status, "active"),
        isNotNull(people.normalizedLoginEmail),
      ))
      .where(and(
        activeFamily,
        inArray(familyMemberships.relationship, ["father", "mother", "guardian"]),
      ))
      .orderBy(people.id, families.id);

    const familyIds = [...new Set(guardianRows.map(row => row.familyId))];
    const classRows = familyIds.length
      ? await db
          .select({
            familyId: familyMemberships.familyId,
            classId: classes.id,
            classCode: classes.code,
          })
          .from(familyMemberships)
          .innerJoin(people, and(
            eq(people.id, familyMemberships.personId),
            eq(people.kind, "student"),
            eq(people.status, "active"),
          ))
          .innerJoin(classMemberships, and(
            eq(classMemberships.personId, people.id),
            eq(classMemberships.relationship, "student"),
            activeClass,
          ))
          .innerJoin(classes, and(eq(classes.id, classMemberships.classId), eq(classes.status, "active")))
          .where(and(
            inArray(familyMemberships.familyId, familyIds),
            eq(familyMemberships.relationship, "child"),
            activeFamily,
          ))
          .orderBy(familyMemberships.familyId, classes.id)
      : [];

    const familiesById = new Map<string, DeliveryContactFamily[]>();
    const contactsByPerson = new Map<string, DeliveryContact & { familiesById: Map<string, DeliveryContactFamily> }>();
    for (const row of guardianRows) {
      if (!row.email) continue;
      const contact: DeliveryContact & { familiesById: Map<string, DeliveryContactFamily> } = contactsByPerson.get(row.personId) ?? {
        personId: row.personId,
        displayName: row.displayName,
        email: row.email,
        families: [] as DeliveryContactFamily[],
        familiesById: new Map<string, DeliveryContactFamily>(),
      };
      let family = contact.familiesById.get(row.familyId);
      if (!family) {
        family = {
          familyId: row.familyId,
          familyCode: row.familyCode,
          relationships: [],
          classIds: [],
          classCodes: [],
        };
        contact.familiesById.set(row.familyId, family);
        contact.families.push(family);
        const familyContacts = familiesById.get(row.familyId) ?? [];
        familyContacts.push(family);
        familiesById.set(row.familyId, familyContacts);
      }
      if (!family.relationships.includes(row.relationship as DeliveryGuardianRelationship)) {
        family.relationships.push(row.relationship as DeliveryGuardianRelationship);
      }
      contactsByPerson.set(row.personId, contact);
    }
    for (const row of classRows) {
      for (const family of familiesById.get(row.familyId) ?? []) {
        if (!family.classIds.includes(row.classId)) family.classIds.push(row.classId);
        if (!family.classCodes.includes(row.classCode)) family.classCodes.push(row.classCode);
      }
    }

    return [...contactsByPerson.values()]
      .map(({ familiesById: _familiesById, ...contact }) => ({
        ...contact,
        families: contact.families
          .map(family => ({
            ...family,
            relationships: [...family.relationships].sort(),
            classIds: [...family.classIds].sort(),
            classCodes: [...family.classCodes].sort(),
          }))
          .sort((left, right) => left.familyId.localeCompare(right.familyId)),
      }))
      .sort((left, right) => left.personId.localeCompare(right.personId));
  }

  return { hasLiveAppAccess, getAccessContext, getDirectoryContext, getDeliveryContacts };

}
