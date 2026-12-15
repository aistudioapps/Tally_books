import { describe, expect, it } from "vitest";
import {
  REFRESH_COOKIE_MAX_AGE_SECONDS,
  REFRESH_SKEW_SECONDS,
  accessMaxAge,
  cookieNames,
  expiredCookieOptions,
  sessionCookieOptions,
  shouldRefresh,
  unverifiedExpiry,
} from "./cookies";

function jwt(payload: unknown): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64(payload)}.signature`;
}

describe("cookie names and options", () => {
  it("uses the __Host- prefix in production only (requires Secure, Path=/, no Domain)", () => {
    expect(cookieNames(true)).toEqual({ access: "__Host-kg_at", refresh: "__Host-kg_rt", assurance: "__Host-kg_aal" });
    expect(cookieNames(false)).toEqual({ access: "kg_at", refresh: "kg_rt", assurance: "kg_aal" });
  });

  it("is httpOnly, SameSite=Lax, Path=/, and Secure exactly in production", () => {
    expect(sessionCookieOptions(true, 3600)).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: 3600,
    });
    expect(sessionCookieOptions(false, 3600).secure).toBe(false);
    expect(sessionCookieOptions(false, 3600).httpOnly).toBe(true);
  });

  it("never produces a negative or fractional Max-Age", () => {
    expect(sessionCookieOptions(true, -5).maxAge).toBe(0);
    expect(sessionCookieOptions(true, 59.9).maxAge).toBe(59);
  });

  it("the refresh cookie lives 14 days", () => {
    expect(REFRESH_COOKIE_MAX_AGE_SECONDS).toBe(1_209_600);
  });

  it("accessMaxAge follows the token lifetime and is 0 when unknown", () => {
    expect(accessMaxAge(3600)).toBe(3600);
    expect(accessMaxAge(0)).toBe(0);
    expect(accessMaxAge(-1)).toBe(0);
    expect(accessMaxAge(undefined)).toBe(0);
  });
});

describe("expiredCookieOptions (clearing a session cookie)", () => {
  it("carries the full attribute set, Max-Age=0 AND an epoch Expires", () => {
    expect(expiredCookieOptions(true)).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: 0,
      expires: new Date(0),
    });
    expect(expiredCookieOptions(false).secure).toBe(false);
  });
});

describe("unverifiedExpiry (a scheduling hint, never proof)", () => {
  it("reads a numeric exp", () => {
    expect(unverifiedExpiry(jwt({ exp: 1_900_000_000 }))).toBe(1_900_000_000);
  });

  it.each([
    ["undefined", undefined],
    ["empty", ""],
    ["not a jwt", "abc"],
    ["two parts", "a.b"],
    ["four parts", "a.b.c.d"],
    ["payload not base64 json", "a.!!!.c"],
    ["payload not json", `a.${Buffer.from("not json").toString("base64url")}.c`],
    ["exp missing", jwt({ sub: "x" })],
    ["exp a string", jwt({ exp: "1900000000" })],
    ["exp null", jwt({ exp: null })],
    ["exp NaN-ish", jwt({ exp: "NaN" })],
  ])("returns null (never throws) for %s", (_name, value) => {
    expect(unverifiedExpiry(value)).toBeNull();
  });
});

describe("shouldRefresh", () => {
  const now = 1_800_000_000;
  const fresh = jwt({ exp: now + 3600 });
  const stale = jwt({ exp: now + REFRESH_SKEW_SECONDS - 1 });
  const expired = jwt({ exp: now - 10 });

  it("no refresh token => never (nothing to refresh with)", () => {
    expect(shouldRefresh(undefined, undefined, now)).toBe(false);
    expect(shouldRefresh(expired, undefined, now)).toBe(false);
  });

  it("a fresh access token => no refresh", () => {
    expect(shouldRefresh(fresh, "rt", now)).toBe(false);
  });

  it("an expired, nearly expired, missing or unreadable access token => refresh", () => {
    expect(shouldRefresh(expired, "rt", now)).toBe(true);
    expect(shouldRefresh(stale, "rt", now)).toBe(true);
    expect(shouldRefresh(undefined, "rt", now)).toBe(true);
    expect(shouldRefresh("garbage", "rt", now)).toBe(true);
  });

  it("the boundary: exactly the skew left is NOT yet stale", () => {
    expect(shouldRefresh(jwt({ exp: now + REFRESH_SKEW_SECONDS }), "rt", now)).toBe(false);
  });
});
