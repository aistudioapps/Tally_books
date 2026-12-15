import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AAL2_LIFETIME_SECONDS,
  MfaCryptoError,
  decryptSecret,
  encryptSecret,
  parseMfaKey,
  signAssurance,
  verifyAssurance,
} from "./mfa-crypto.server";

const KEY = randomBytes(32);
const OTHER_KEY = randomBytes(32);
const USER = "11111111-1111-4111-8111-111111111111";
const OTHER_USER = "22222222-2222-4222-8222-222222222222";
const SEED = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

describe("parseMfaKey", () => {
  it("accepts exactly 32 bytes in base64 or base64url, and nothing else", () => {
    expect(parseMfaKey(KEY.toString("base64url"))?.equals(KEY)).toBe(true);
    expect(parseMfaKey(KEY.toString("base64"))?.equals(KEY)).toBe(true);
    expect(parseMfaKey(undefined)).toBeNull();
    expect(parseMfaKey("")).toBeNull();
    expect(parseMfaKey(randomBytes(31).toString("base64url"))).toBeNull();
    expect(parseMfaKey(randomBytes(33).toString("base64url"))).toBeNull();
  });
});

describe("seed encryption", () => {
  it("round-trips, and never shows the seed in the stored text", () => {
    const stored = encryptSecret(KEY, USER, SEED);
    expect(stored.startsWith("v1.")).toBe(true);
    expect(stored).not.toContain(SEED);
    expect(decryptSecret(KEY, USER, stored)).toBe(SEED);
  });
  it("uses a fresh random nonce: the same seed encrypts differently each time", () => {
    expect(encryptSecret(KEY, USER, SEED)).not.toBe(encryptSecret(KEY, USER, SEED));
  });
  it("is bound to the user, the key and the exact bytes (authenticated)", () => {
    const stored = encryptSecret(KEY, USER, SEED);
    expect(() => decryptSecret(KEY, OTHER_USER, stored)).toThrow(MfaCryptoError);
    expect(() => decryptSecret(OTHER_KEY, USER, stored)).toThrow(MfaCryptoError);
    const [v, iv, tag, ct] = stored.split(".");
    const flipped = Buffer.from(ct!, "base64url");
    flipped[0] = flipped[0]! ^ 1;
    expect(() => decryptSecret(KEY, USER, [v, iv, tag, flipped.toString("base64url")].join("."))).toThrow(
      MfaCryptoError,
    );
    for (const junk of ["", "v1", "v2.a.b.c", "v1.a.b", "not a token"]) {
      expect(() => decryptSecret(KEY, USER, junk)).toThrow(MfaCryptoError);
    }
  });
  it("treats the user id case-insensitively", () => {
    expect(decryptSecret(KEY, USER.toUpperCase(), encryptSecret(KEY, USER, SEED))).toBe(SEED);
  });
});

describe("the aal2 assurance token", () => {
  const NOW = 1_700_000_000;
  const SESSION = "signed-session-value-aaaaaaaaaaaaaaaa";

  it("verifies for the same user and session until it expires", () => {
    const token = signAssurance(KEY, USER, SESSION, NOW);
    expect(verifyAssurance(KEY, token, USER, SESSION, NOW)).toBe(true);
    expect(verifyAssurance(KEY, token, USER, SESSION, NOW + AAL2_LIFETIME_SECONDS - 1)).toBe(true);
    expect(verifyAssurance(KEY, token, USER, SESSION, NOW + AAL2_LIFETIME_SECONDS)).toBe(false);
  });
  it("is bound to the user, the session and the key", () => {
    const token = signAssurance(KEY, USER, SESSION, NOW);
    expect(verifyAssurance(KEY, token, OTHER_USER, SESSION, NOW)).toBe(false);
    expect(verifyAssurance(KEY, token, USER, `${SESSION}x`, NOW)).toBe(false); // a new sign-in is aal1 again
    expect(verifyAssurance(OTHER_KEY, token, USER, SESSION, NOW)).toBe(false);
  });
  it("cannot be extended or forged", () => {
    const token = signAssurance(KEY, USER, SESSION, NOW);
    const [v, exp, mac] = token.split(".");
    expect(verifyAssurance(KEY, [v, Number(exp) + 1000, mac].join("."), USER, SESSION, NOW)).toBe(false);
    for (const junk of [undefined, "", "v1", "v1.9999999999.", "v2.9999999999.abc", "x".repeat(300), "v1.-5.abc"]) {
      expect(verifyAssurance(KEY, junk, USER, SESSION, NOW)).toBe(false);
    }
  });
});
