import { describe, expect, it } from "vitest";
import { base32Decode, base32Encode, codeForStep, generateTotpSecret, matchTotp, otpauthUri, stepAt } from "./totp";

// RFC 6238 appendix B, SHA-1, seed "12345678901234567890". The RFC lists 8-digit codes; ours are the last 6 digits.
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890"));
const RFC_VECTORS: [number, string][] = [
  [59, "287082"],
  [1111111109, "081804"],
  [1111111111, "050471"],
  [1234567890, "005924"],
  [2000000000, "279037"],
  [20000000000, "353130"],
];

describe("base32", () => {
  it("round-trips arbitrary bytes and rejects other characters", () => {
    for (const len of [1, 2, 5, 10, 20, 33]) {
      const bytes = Buffer.from(Array.from({ length: len }, (_, i) => (i * 37 + 11) & 255));
      expect(base32Decode(base32Encode(bytes)).equals(bytes)).toBe(true);
    }
    expect(base32Decode("jbsw y3dp ehpk 3pxp=")).toEqual(base32Decode("JBSWY3DPEHPK3PXP"));
    expect(() => base32Decode("0189")).toThrow(TypeError);
  });
  it("generates a 160-bit seed as 32 Base32 characters, different every time", () => {
    const a = generateTotpSecret();
    expect(a).toMatch(/^[A-Z2-7]{32}$/);
    expect(generateTotpSecret()).not.toBe(a);
  });
});

describe("TOTP (RFC 6238 vectors)", () => {
  it.each(RFC_VECTORS)("T=%i gives %s", (seconds, expected) => {
    expect(codeForStep(RFC_SECRET, stepAt(seconds * 1000))).toBe(expected);
  });

  it("accepts the current step and one step either side, and says which step matched", () => {
    const now = 1_700_000_000_000;
    const step = stepAt(now);
    expect(matchTotp(RFC_SECRET, codeForStep(RFC_SECRET, step), now)).toBe(step);
    expect(matchTotp(RFC_SECRET, codeForStep(RFC_SECRET, step - 1), now)).toBe(step - 1);
    expect(matchTotp(RFC_SECRET, codeForStep(RFC_SECRET, step + 1), now)).toBe(step + 1);
  });

  it("rejects a code two steps away, a wrong code and anything not six digits", () => {
    const now = 1_700_000_000_000;
    const step = stepAt(now);
    expect(matchTotp(RFC_SECRET, codeForStep(RFC_SECRET, step - 2), now)).toBeNull();
    expect(matchTotp(RFC_SECRET, codeForStep(RFC_SECRET, step + 2), now)).toBeNull();
    for (const bad of ["", "12345", "1234567", "12345a", " 123456", "٣٣٣٣٣٣"]) {
      expect(matchTotp(RFC_SECRET, bad, now)).toBeNull();
    }
  });
});

describe("otpauthUri", () => {
  it("builds the standard link with the issuer, six digits and a 30-second period", () => {
    const uri = otpauthUri({ secret: "ABCDEFGH", account: "a+b@example.test", issuer: "Khata Grid" });
    expect(uri.startsWith("otpauth://totp/Khata%20Grid:a%2Bb%40example.test?")).toBe(true);
    const q = new URL(uri).searchParams;
    expect(q.get("secret")).toBe("ABCDEFGH");
    expect(q.get("issuer")).toBe("Khata Grid");
    expect(q.get("digits")).toBe("6");
    expect(q.get("period")).toBe("30");
  });
});
