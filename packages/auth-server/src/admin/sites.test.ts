import { describe, expect, it } from "vitest";
import { siteOrigin } from "./sites.js";

describe("application site URL", () => {
  it("normalizes origins and preserves distinct schemes and ports", () => {
    expect(siteOrigin("https://SCHOOL.example:443/")).toBe("https://school.example");
    expect(siteOrigin("http://school.example")).toBe("http://school.example");
    expect(siteOrigin("https://school.example:8443")).toBe("https://school.example:8443");
  });
  it("rejects missing and non-origin URLs", () => {
    for (const url of [null, "invalid", "https://school.example/path", "javascript:alert(1)", "https://user:pass@example.com", "https://example.com?x=1", "https://example.com/#x"]) {
      expect(siteOrigin(url)).toBeNull();
    }
  });
});
