import { describe, expect, it } from "vitest";
import {
  accessTokenOf,
  assertVerifiedUser,
  displayNameOf,
  isVerifiedUser,
  issueVerifiedUser,
  normalizeDisplayName,
} from "./verified-user.server";

const ID = "3f0c6a52-8d1e-4d8e-9a43-0b6f8f1d2c11";

describe("VerifiedUser", () => {
  it("is issued for a UUID, lower-cased, and frozen", () => {
    const u = issueVerifiedUser({ id: ID.toUpperCase(), email: "a@b.test", emailConfirmed: true });
    expect(u).toEqual({ id: ID, email: "a@b.test", emailConfirmed: true, aal: null, mustChangePassword: false });
    expect(Object.isFrozen(u)).toBe(true);
    expect(isVerifiedUser(u)).toBe(true);
  });

  it.each([
    "",
    "not-a-uuid",
    "123",
    "3f0c6a52-8d1e-4d8e-9a43-0b6f8f1d2c1",
    "3f0c6a52-8d1e-4d8e-9a43-0b6f8f1d2c111",
    `${ID}; DROP TABLE x`,
  ])("refuses to issue for the non-UUID id %j", (id) => {
    expect(() => issueVerifiedUser({ id, email: null, emailConfirmed: false })).toThrow(TypeError);
  });

  it("a hand-built object, a copy, a string or null is NOT verified (runtime brand, not just a type)", () => {
    const real = issueVerifiedUser({ id: ID, email: null, emailConfirmed: false });
    expect(isVerifiedUser({ id: ID, email: null, emailConfirmed: false })).toBe(false);
    expect(isVerifiedUser({ ...real })).toBe(false); // a copy loses the brand
    expect(isVerifiedUser(Object.create(real))).toBe(false);
    expect(isVerifiedUser(ID)).toBe(false);
    expect(isVerifiedUser(null)).toBe(false);
    expect(isVerifiedUser(undefined)).toBe(false);
    expect(isVerifiedUser(JSON.parse(JSON.stringify(real)))).toBe(false); // survives no serialisation round trip
  });

  it("assertVerifiedUser throws for anything that was not issued", () => {
    expect(() => assertVerifiedUser({ id: ID })).toThrow(TypeError);
    expect(() => assertVerifiedUser(ID)).toThrow(TypeError);
    expect(() => assertVerifiedUser(issueVerifiedUser({ id: ID, email: null, emailConfirmed: false }))).not.toThrow();
  });
});

describe("VerifiedUser access token and assurance level (D-047, D-048)", () => {
  const token = (payload: object) =>
    `${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;

  it("reads aal1 / aal2 from the token the Auth server just verified, and nothing else", () => {
    const mk = (payload: object) =>
      issueVerifiedUser({ id: ID, email: null, emailConfirmed: true, accessToken: token(payload) });
    expect(mk({ aal: "aal1" }).aal).toBe("aal1");
    expect(mk({ aal: "aal2" }).aal).toBe("aal2");
    expect(mk({ aal: "aal3" }).aal).toBeNull();
    expect(mk({}).aal).toBeNull();
    expect(issueVerifiedUser({ id: ID, email: null, emailConfirmed: true, accessToken: "garbage" }).aal).toBeNull();
    expect(issueVerifiedUser({ id: ID, email: null, emailConfirmed: true }).aal).toBeNull();
  });

  it("keeps the token OUT of the object (so it cannot be logged or serialised by accident) and hands it only to the database layer's accessor", () => {
    const t = token({ aal: "aal2" });
    const u = issueVerifiedUser({ id: ID, email: "a@b.test", emailConfirmed: true, accessToken: t });
    expect(JSON.stringify(u)).not.toContain(t);
    expect(Object.keys(u).sort()).toEqual(["aal", "email", "emailConfirmed", "id", "mustChangePassword"]);
    expect(accessTokenOf(u)).toBe(t);
    expect(accessTokenOf(issueVerifiedUser({ id: ID, email: null, emailConfirmed: false }))).toBeNull();
    expect(() => accessTokenOf({ id: ID } as never)).toThrow(TypeError); // a hand-built object has no token
  });
});

describe("VerifiedUser must-change-password flag (D-062)", () => {
  it("is false unless the issuer says exactly true", () => {
    const mk = (mustChangePassword?: unknown) =>
      issueVerifiedUser({
        id: ID,
        email: null,
        emailConfirmed: true,
        mustChangePassword: mustChangePassword as boolean,
      });
    expect(mk().mustChangePassword).toBe(false);
    expect(mk(false).mustChangePassword).toBe(false);
    expect(mk(true).mustChangePassword).toBe(true);
    for (const loose of ["true", 1, "yes", {}, [], null])
      expect(mk(loose).mustChangePassword, String(loose)).toBe(false);
  });

  it("is part of the frozen, branded identity: a copy that flips it is not a verified user", () => {
    const flagged = issueVerifiedUser({ id: ID, email: null, emailConfirmed: true, mustChangePassword: true });
    expect(Object.isFrozen(flagged)).toBe(true);
    expect(() => {
      "use strict";
      (flagged as { mustChangePassword: boolean }).mustChangePassword = false;
    }).toThrow(TypeError);
    expect(isVerifiedUser({ ...flagged, mustChangePassword: false })).toBe(false);
  });
});

describe("the display name for the audit trail (D-063)", () => {
  it("keeps it out of the user object and hands it out only through displayNameOf", () => {
    const named = issueVerifiedUser({ id: ID, email: "a@b.test", emailConfirmed: true, fullName: "Asha Kulkarni" });
    expect(displayNameOf(named)).toBe("Asha Kulkarni");
    expect(Object.keys(named).sort()).toEqual(["aal", "email", "emailConfirmed", "id", "mustChangePassword"]);
    expect(JSON.stringify(named)).not.toContain("Asha");
    expect(displayNameOf(issueVerifiedUser({ id: ID, email: null, emailConfirmed: true }))).toBeNull();
    expect(() => displayNameOf({ id: ID } as never)).toThrow(TypeError);
  });

  it.each([
    ["  Asha   Kulkarni  ", "Asha Kulkarni"],
    ["Asha\u0007\u0000 Kulkarni", "Asha Kulkarni"],
    ["Asha\u200bKulkarni", "Asha Kulkarni"],
    ["Asha\nKulkarni\t", "Asha Kulkarni"],
    [
      "\u0905\u0936\u093e \u0915\u0941\u0932\u0915\u0930\u094d\u0923\u0940",
      "\u0905\u0936\u093e \u0915\u0941\u0932\u0915\u0930\u094d\u0923\u0940",
    ],
  ])("cleans %j", (raw, expected) => {
    expect(normalizeDisplayName(raw)).toBe(expected);
  });

  it.each([[undefined], [null], [""], ["   "], ["\u0007\u200b"], [42], [{}], [["a"]], [true]])(
    "is null for %j",
    (raw) => {
      expect(normalizeDisplayName(raw)).toBeNull();
    },
  );

  it("is at most 120 characters and never cuts a character in half", () => {
    const out = normalizeDisplayName("a".repeat(500));
    expect(out).toHaveLength(120);
    const emoji = normalizeDisplayName("\u{1F600}".repeat(500));
    expect(Array.from(emoji ?? "")).toHaveLength(120);
  });
});
