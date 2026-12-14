import { describe, expect, it } from "vitest";
import { DEFAULT_AFTER_SIGN_IN, safeNextPath } from "./safe-next";

const ID = "00000000-0000-4000-8000-00000000a001";

describe("safeNextPath (open-redirect guard)", () => {
  it.each([
    "/invitations/accept",
    "/companies",
    "/companies/new",
    "/admin", // the platform administrator area (D-062); the page itself still answers 404 to everyone else
    "/admin/users",
    "/account/password",
    `/companies/${ID}`,
    `/companies/${ID}/members`,
    `/companies/${ID}/audit`,
    `/companies/${ID}/accounts`,
    `/companies/${ID}/parties`,
    `/companies/${ID}/vouchers`,
    `/companies/${ID}/reports`,
    `/companies/${ID}/settings`,
  ])("allows %s", (v) => expect(safeNextPath(v)).toBe(v));
  it.each([
    "https://evil.example/companies",
    "//evil.example",
    "/\evil.example",
    "/companies/../../etc",
    "/companies/x/members",
    `/companies/${ID}/members/../../..`,
    `/companies/${ID}/secret`,
    `/companies/${ID}/vouchers/new?type=payment`,
    `/companies/${ID}/reports/../members`,
    `/companies/${ID}/vouchers//evil.example`,
    "/invitations/accept?x=1",
    "/admin/",
    "/admin/users?page=2",
    "/admin/../companies",
    "/admin/secret",
    "/account/password?next=/admin",
    "/invitations/accept#t=abc",
    "javascript:alert(1)",
    "",
    "   ",
    "/login",
    "/api/health",
    "/" + "a".repeat(200),
    null,
    undefined,
    42,
    {},
    ["/companies"],
  ])("falls back for %j", (v) => expect(safeNextPath(v)).toBe(DEFAULT_AFTER_SIGN_IN));
});
