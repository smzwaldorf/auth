import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const magicLinkBindingField = "browser_binding";
const bindingPattern = /^[A-Za-z0-9_-]{43}$/;

export type MagicLinkBinding = { nonce: string; digest: string };

export function hashMagicLinkBinding(nonce: string): string {
  return createHash("sha256").update(nonce).digest("base64url");
}

export function createMagicLinkBinding(): MagicLinkBinding {
  const nonce = randomBytes(32).toString("base64url");
  return { nonce, digest: hashMagicLinkBinding(nonce) };
}

export function isMagicLinkBinding(value: string): boolean {
  return bindingPattern.test(value);
}

export function magicLinkBindingCookieName(issuer: string, digest: string): string | null {
  if (!isMagicLinkBinding(digest)) return null;
  const prefix = new URL(issuer).protocol === "https:" ? "__Host-" : "";
  return `${prefix}smz_magic_link_${digest}`;
}

export function serializeMagicLinkBindingCookie(issuer: string, binding: MagicLinkBinding): string {
  const name = magicLinkBindingCookieName(issuer, binding.digest);
  if (!name) throw new Error("Invalid magic-link binding");
  const secure = new URL(issuer).protocol === "https:" ? "; Secure" : "";
  return `${name}=${binding.nonce}; Path=/; Max-Age=300; HttpOnly; SameSite=Lax${secure}`;
}

export function readMagicLinkBindingCookie(cookieHeader: string | null, name: string): string | undefined {
  for (const part of (cookieHeader || "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    return part.slice(separator + 1).trim();
  }
  return undefined;
}

export function matchesMagicLinkBinding(digest: string, nonce: string | undefined): boolean {
  if (!isMagicLinkBinding(digest) || !nonce || !isMagicLinkBinding(nonce)) return false;
  const expected = Buffer.from(digest, "base64url");
  const actual = Buffer.from(hashMagicLinkBinding(nonce), "base64url");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
