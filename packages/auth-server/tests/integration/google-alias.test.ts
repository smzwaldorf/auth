import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createAuth } from "../../src/auth-factory.js";
import { config } from "../../src/config.js";
import { closeDatabase, db } from "../../src/db/client.js";
import { account, loginInvitations, people, user } from "../../src/db/schema.js";
import { googleLoginEmail } from "../../src/login-policy.js";

const auth = createAuth({ ...config, GOOGLE_CLIENT_ID: "test-client", GOOGLE_CLIENT_SECRET: "test-secret" }, db);
const origin = new URL(config.AUTH_ISSUER).origin;
const ids: string[] = [];

async function invite(email: string) {
  const id = randomUUID();
  ids.push(id);
  await db.insert(people).values({ id, kind: "adult", displayName: "Test", normalizedLoginEmail: email });
  await db.insert(user).values({ id, name: "Test", email });
  await db.insert(loginInvitations).values({ id: randomUUID(), personId: id, normalizedEmail: email });
  return id;
}

// Simulate the Google token endpoint while exercising Better Auth's callback,
// account linking, session hooks and the persisted directory invitation.
async function signIn(email: string, sub: string) {
  const start = await auth.handler(new Request(`${config.AUTH_ISSUER}/sign-in/social`, {
    method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ provider: "google", callbackURL: origin + "/" }),
  }));
  const { url } = await start.json() as { url: string };
  const state = new URL(url).searchParams.get("state")!;
  const cookie = start.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
  const claims = { iss: "https://accounts.google.com", aud: "test-client", sub, name: "Test", email, email_verified: true, hd: "smzwaldorf.education" };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const endpoint = input instanceof Request ? input.url : String(input);
    if (endpoint !== "https://oauth2.googleapis.com/token") throw new Error("Unexpected outbound request");
    return Response.json({ access_token: "test", id_token: `eyJhbGciOiJSUzI1NiJ9.${payload}.test` });
  });
  const callback = await auth.handler(new Request(`${config.AUTH_ISSUER}/callback/google?${new URLSearchParams({ state, code: "test" })}`, { headers: { cookie } }));
  return callback.headers.getSetCookie().some(c => c.includes("session_token="));
}

describe.runIf(process.env.RUN_DB_TESTS === "true")("Google Workspace school aliases", () => {
  beforeAll(() => {
    const url = new URL(config.DATABASE_URL);
    if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/smz_magic_test_\d+$/.test(url.pathname)) {
      throw new Error("Google alias tests require a disposable local test database");
    }
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await db.delete(user).where(inArray(user.id, ids));
    await db.delete(people).where(inArray(people.id, ids));
    ids.length = 0;
  });
  afterAll(closeDatabase);

  it.each([["com", "education"], ["education", "com"], ["education", "education"]])(
    "uses the existing .%s record for a .%s Google profile", async (stored, incoming) => {
      const local = randomUUID();
      const email = `${local}@smzwaldorf.${stored}`;
      const id = await invite(email);
      const sub = randomUUID();
      const login = `${local}@smzwaldorf.${incoming}`;
      expect(await signIn(login, sub)).toBe(true);
      expect(await signIn(`${local}@smzwaldorf.education`, sub)).toBe(true);
      expect(await db.select({ id: account.accountId }).from(account).where(eq(account.userId, id))).toEqual([{ id: sub }]);
      expect(await db.select().from(loginInvitations).where(eq(loginInvitations.personId, id)))
        .toMatchObject([{ normalizedEmail: email, status: "activated" }]);
      expect(await signIn(login, randomUUID())).toBe(false);
      await db.update(people).set({ status: "disabled" }).where(eq(people.id, id));
      expect(await signIn(login, sub)).toBe(false);
    });

  it("denies unknown, ambiguous and conflicting identities", async () => {
    const local = randomUUID();
    const email = `${local}@smzwaldorf.education`;
    const profile = { email, email_verified: true, sub: randomUUID(), hd: "smzwaldorf.education" };
    expect(await googleLoginEmail(db, config.SCHOOL_EMAIL_DOMAINS, profile)).toBeNull();
    await invite(`${local}@smzwaldorf.com`);
    expect(await googleLoginEmail(db, config.SCHOOL_EMAIL_DOMAINS, { ...profile, email_verified: false })).toBeNull();
    expect(await googleLoginEmail(db, config.SCHOOL_EMAIL_DOMAINS, { ...profile, hd: undefined })).toBeNull();
    expect(await googleLoginEmail(db, config.SCHOOL_EMAIL_DOMAINS, { ...profile, hd: "another.school.test" })).toBeNull();
    expect(await googleLoginEmail(db, config.SCHOOL_EMAIL_DOMAINS, { ...profile, email: email.toUpperCase() })).toBe(`${local}@smzwaldorf.com`);
    expect(await signIn(email, profile.sub)).toBe(true);
    const other = `${randomUUID()}@smzwaldorf.education`;
    await invite(other);
    expect(await googleLoginEmail(db, config.SCHOOL_EMAIL_DOMAINS, { ...profile, email: other })).toBeNull();
    await invite(email);
    expect(await signIn(email, profile.sub)).toBe(false);
  });

  it("preserves the existing record when Google and the default domain change", async () => {
    const local = randomUUID();
    const stored = `${local}@smzwaldorf.education`;
    await invite(stored);
    const profile = { email: `${local}@new.school.test`, email_verified: true, hd: "new.school.test", sub: randomUUID() };
    expect(await googleLoginEmail(db, ["new.school.test", "smzwaldorf.com", "smzwaldorf.education"], profile)).toBe(stored);
  });

  it("keeps external Google accounts on exact normalized email matching", async () => {
    const profile = { email: " SMZWaldorf.education@gmail.com ", email_verified: true, sub: randomUUID() };
    expect(await googleLoginEmail(db, config.SCHOOL_EMAIL_DOMAINS, profile)).toBe("smzwaldorf.education@gmail.com");
    expect(await googleLoginEmail(db, config.SCHOOL_EMAIL_DOMAINS, { ...profile, email_verified: false })).toBeNull();
  });
});
