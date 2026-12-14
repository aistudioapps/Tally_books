import { describe, expect, it, vi } from "vitest";
import { PasswordChangeRequiredError } from "@/lib/auth/errors";
import { issueVerifiedUser } from "@/lib/auth/verified-user.server";
import { readInCompany, writeInCompany } from "@/lib/tenant.server";
import { provisionUser, withTenant, withUser } from "./context.server";

/**
 * The fail-closed guard of D-062 needs no database: it refuses a flagged user BEFORE any transaction opens. (The same
 * guard is also exercised against the real Auth server and PostgreSQL in tests/db/admin-accounts.test.ts.)
 */
const ID = "3f0c6a52-8d1e-4d8e-9a43-0b6f8f1d2c11";
const COMPANY = "00000000-0000-4000-8000-00000000a001";
const flagged = () => issueVerifiedUser({ id: ID, email: "a@b.test", emailConfirmed: true, mustChangePassword: true });

describe("a user who must change their password reaches no data (D-062)", () => {
  it("withUser refuses before running the callback", async () => {
    const fn = vi.fn();
    await expect(withUser(flagged(), fn)).rejects.toBeInstanceOf(PasswordChangeRequiredError);
    expect(fn).not.toHaveBeenCalled();
  });

  it("withTenant refuses before running the callback, even for a malformed company id", async () => {
    const fn = vi.fn();
    await expect(withTenant(flagged(), COMPANY, fn)).rejects.toBeInstanceOf(PasswordChangeRequiredError);
    await expect(withTenant(flagged(), "not-a-uuid", fn)).rejects.toBeInstanceOf(PasswordChangeRequiredError);
    expect(fn).not.toHaveBeenCalled();
  });

  it("provisionUser (which goes through withUser) refuses too", async () => {
    await expect(provisionUser(flagged())).rejects.toBeInstanceOf(PasswordChangeRequiredError);
  });

  it("the error is generic: it names no account, company or data", () => {
    const error = new PasswordChangeRequiredError();
    expect(error.name).toBe("PasswordChangeRequiredError");
    expect(error.message).toBe("A password change is required before continuing.");
  });

  it("module code that enters a company through readInCompany / writeInCompany is turned into a redirect to /account/password", async () => {
    const fn = vi.fn();
    for (const call of [
      () => readInCompany(flagged(), COMPANY, null, fn),
      () => writeInCompany(flagged(), COMPANY, null, fn),
    ]) {
      const error = await call().then(
        () => null,
        (e: unknown) => e as { digest?: string },
      );
      expect(error?.digest).toMatch(/^NEXT_REDIRECT;[a-z]+;\/account\/password;/);
    }
    expect(fn).not.toHaveBeenCalled();
  });
});
