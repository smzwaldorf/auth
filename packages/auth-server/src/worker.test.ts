import { beforeEach, describe, expect, it, vi } from "vitest";
import { queueLoginMail } from "./magic-link/mail.js";

const mocks = vi.hoisted(() => ({
  close: vi.fn(),
  createApp: vi.fn(),
  createDatabase: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("./app.js", () => ({ createApp: mocks.createApp }));
vi.mock("./db/database.js", () => ({ createDatabase: mocks.createDatabase }));
vi.mock("./runtime-config.js", () => ({ parseRuntimeConfig: vi.fn(() => ({ environment: "production" })) }));

import worker from "./worker.js";

const env = {
  HYPERDRIVE: { connectionString: "postgres://hyperdrive.test/smz" },
  AUTH_ISSUER: "https://auth.school.test/api/auth",
  APP_A_ORIGIN: "https://app-a.school.test",
  APP_B_ORIGIN: "https://app-b.school.test",
  BETTER_AUTH_SECRET: "s".repeat(32),
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret",
  APP_B_CLIENT_SECRET: "b".repeat(32),
};

describe("Auth Worker runtime", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    let requestNumber = 0;
    mocks.createDatabase.mockImplementation(() => ({ db: { requestNumber: ++requestNumber }, close: mocks.close }));
    mocks.createApp.mockImplementation((_config, database) => ({
      fetch: vi.fn(async () => {
        queueLoginMail(async () => {}, { email: "approved@example.test", url: "https://auth.school.test/magic-link/verify" });
        await Promise.resolve();
        return new Response(String(database.requestNumber));
      }),
    }));
  });

  it("reuses the app, scopes databases, and extends queued delivery", async () => {
    const firstWaitUntil = vi.fn();
    const secondWaitUntil = vi.fn();
    const [first, second] = await Promise.all([
      worker.fetch(new Request("https://auth.school.test/health"), env, { waitUntil: firstWaitUntil }),
      worker.fetch(new Request("https://auth.school.test/api/auth/oauth2/token", { method: "POST" }), env, { waitUntil: secondWaitUntil }),
    ]);

    expect(await first.text()).toBe("1");
    expect(await second.text()).toBe("2");
    expect(mocks.createDatabase).toHaveBeenCalledTimes(2);
    expect(mocks.createApp).toHaveBeenCalledOnce();
    expect(mocks.close).toHaveBeenCalledTimes(2);
    expect(firstWaitUntil).toHaveBeenCalledOnce();
    expect(secondWaitUntil).toHaveBeenCalledOnce();
    expect(firstWaitUntil.mock.calls[0]![0]).toBeInstanceOf(Promise);
    expect(secondWaitUntil.mock.calls[0]![0]).toBeInstanceOf(Promise);
  });
});
