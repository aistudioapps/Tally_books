import { describe, expect, it } from "vitest";
import { decidePlatformAdmin, type PlatformAdminDecision } from "./platform-admin.server";

const ADMINS = ["owner@example.test", "second@example.test"] as const;

interface Case {
  name: string;
  user: {
    email: string | null;
    emailConfirmed: boolean;
    aal: "aal1" | "aal2" | null;
    mustChangePassword: boolean;
  } | null;
  expected: PlatformAdminDecision;
}

const u = (over: Partial<NonNullable<Case["user"]>> = {}): NonNullable<Case["user"]> => ({
  email: "owner@example.test",
  emailConfirmed: true,
  aal: "aal2",
  mustChangePassword: false,
  ...over,
});

const CASES: Case[] = [
  { name: "listed, confirmed, aal2, not flagged", user: u(), expected: "admin" },
  { name: "the second listed address", user: u({ email: "second@example.test" }), expected: "admin" },
  {
    name: "listed with different capitalisation and spaces",
    user: u({ email: "  Owner@Example.TEST " }),
    expected: "admin",
  },
  { name: "no user (not signed in)", user: null, expected: "not_admin" },
  { name: "signed in but not on the list", user: u({ email: "someone@example.test" }), expected: "not_admin" },
  {
    name: "a look-alike address (prefix / suffix / sub-domain)",
    user: u({ email: "xowner@example.test" }),
    expected: "not_admin",
  },
  { name: "a look-alike address with a plus tag", user: u({ email: "owner+x@example.test" }), expected: "not_admin" },
  { name: "listed but the e-mail is NOT confirmed", user: u({ emailConfirmed: false }), expected: "not_admin" },
  { name: "no e-mail address at all", user: u({ email: null }), expected: "not_admin" },
  { name: "listed but only a password session (aal1)", user: u({ aal: "aal1" }), expected: "needs_two_step" },
  { name: "listed with an unknown assurance level", user: u({ aal: null }), expected: "needs_two_step" },
  {
    name: "listed with a temporary password not yet replaced",
    user: u({ mustChangePassword: true }),
    expected: "must_change_password",
  },
  {
    name: "listed, flagged AND aal1: the password comes first",
    user: u({ mustChangePassword: true, aal: "aal1" }),
    expected: "must_change_password",
  },
  {
    name: "NOT listed and aal1: the same plain refusal (reveals nothing)",
    user: u({ email: "someone@example.test", aal: "aal1" }),
    expected: "not_admin",
  },
  {
    name: "NOT listed and flagged: the same plain refusal",
    user: u({ email: "someone@example.test", mustChangePassword: true }),
    expected: "not_admin",
  },
  {
    name: "NOT listed, unconfirmed and aal1",
    user: u({ email: "someone@example.test", emailConfirmed: false, aal: "aal1" }),
    expected: "not_admin",
  },
];

describe("decidePlatformAdmin: truth table (D-062)", () => {
  it.each(CASES)("$name -> $expected", ({ user, expected }) => {
    expect(decidePlatformAdmin(user, ADMINS)).toBe(expected);
  });

  it("an empty administrator list makes nobody an administrator, whatever the session", () => {
    for (const user of [u(), u({ aal: "aal1" }), u({ mustChangePassword: true }), null]) {
      expect(decidePlatformAdmin(user, [])).toBe("not_admin");
    }
  });

  it("only 'admin' lets a request into the Admin area; the others are a 404 or a redirect that reveals nothing new", () => {
    const outcomes = new Set(CASES.map((c) => c.expected));
    expect([...outcomes].sort()).toEqual(["admin", "must_change_password", "needs_two_step", "not_admin"]);
    // the two friendly redirects exist ONLY for a person who is on the list
    for (const c of CASES.filter((c) => c.expected === "needs_two_step" || c.expected === "must_change_password")) {
      expect(ADMINS).toContain(c.user!.email!.trim().toLowerCase());
    }
  });
});
