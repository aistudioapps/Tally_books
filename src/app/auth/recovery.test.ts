import { describe, expect, it } from "vitest";
import { cameFromEmailLink, RECOVERY_WINDOW_SECONDS } from "./recovery";

const NOW = 1_800_000_000;

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** An unsigned token: `cameFromEmailLink` only reads the claim, the caller has already asked the Auth server who owns it. */
function token(payload: unknown): string {
  return `${b64url({ alg: "none", typ: "JWT" })}.${b64url(payload)}.sig`;
}

describe("cameFromEmailLink", () => {
  it("accepts an otp entry from just now", () => {
    expect(cameFromEmailLink(token({ amr: [{ method: "otp", timestamp: NOW }] }), NOW)).toBe(true);
  });

  it("accepts it up to exactly 15 minutes later, not a second more", () => {
    const t = token({ amr: [{ method: "otp", timestamp: NOW }] });
    expect(cameFromEmailLink(t, NOW + RECOVERY_WINDOW_SECONDS)).toBe(true);
    expect(cameFromEmailLink(t, NOW + RECOVERY_WINDOW_SECONDS + 1)).toBe(false);
  });

  it("an ordinary password session is not an e-mail link", () => {
    expect(cameFromEmailLink(token({ amr: [{ method: "password", timestamp: NOW }] }), NOW)).toBe(false);
  });

  it("password + totp is not an e-mail link either", () => {
    const amr = [
      { method: "password", timestamp: NOW - 5 },
      { method: "totp", timestamp: NOW },
    ];
    expect(cameFromEmailLink(token({ amr }), NOW)).toBe(false);
  });

  it("an old otp entry beside a fresh password sign-in does not count", () => {
    const amr = [
      { method: "password", timestamp: NOW },
      { method: "otp", timestamp: NOW - RECOVERY_WINDOW_SECONDS - 60 },
    ];
    expect(cameFromEmailLink(token({ amr }), NOW)).toBe(false);
  });

  it("tolerates a little clock skew but not an entry from the far future", () => {
    expect(cameFromEmailLink(token({ amr: [{ method: "otp", timestamp: NOW + 30 }] }), NOW)).toBe(true);
    expect(cameFromEmailLink(token({ amr: [{ method: "otp", timestamp: NOW + 3_600 }] }), NOW)).toBe(false);
  });

  it("a shorter custom window is honoured", () => {
    const t = token({ amr: [{ method: "otp", timestamp: NOW - 120 }] });
    expect(cameFromEmailLink(t, NOW, 60)).toBe(false);
    expect(cameFromEmailLink(t, NOW, 180)).toBe(true);
  });

  it.each([
    ["no amr", {}],
    ["amr not an array", { amr: "otp" }],
    ["amr of strings", { amr: ["otp"] }],
    ["null entries", { amr: [null] }],
    ["timestamp as a string", { amr: [{ method: "otp", timestamp: String(NOW) }] }],
    ["a missing timestamp", { amr: [{ method: "otp" }] }],
    ["a non-finite timestamp", { amr: [{ method: "otp", timestamp: null }] }],
  ])("refuses %s", (_name, payload) => {
    expect(cameFromEmailLink(token(payload), NOW)).toBe(false);
  });

  it.each([
    ["undefined", undefined],
    ["empty", ""],
    ["not a JWT", "abc"],
    ["two parts", "a.b"],
    ["four parts", "a.b.c.d"],
    ["a payload that is not base64 JSON", "a.!!!!.c"],
    ["a payload that is not an object", `a.${b64url([1, 2])}.c`],
    ["a JSON string payload", `a.${b64url("otp")}.c`],
    ["an oversized payload", `a.${"A".repeat(9_000)}.c`],
  ])("never throws and refuses %s", (_name, value) => {
    expect(cameFromEmailLink(value, NOW)).toBe(false);
  });
});
