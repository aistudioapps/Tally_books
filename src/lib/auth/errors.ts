/**
 * Authentication / tenant-access errors. Messages are CONSTANT and generic on purpose (SD-12): they never say
 * whether a company exists, whether a membership is invited or suspended, or whether an account exists. The
 * detail goes to the (redacted) server log, never to the caller.
 */
export class UnauthenticatedError extends Error {
  constructor() {
    super("Authentication required.");
    this.name = "UnauthenticatedError";
  }
}

export class TenantAccessError extends Error {
  constructor() {
    super("Access to this company is not available.");
    this.name = "TenantAccessError";
  }
}

/**
 * Thrown by `withUser` / `withTenant` (the database boundary) for a user whose account carries the "must change
 * password" flag (D-062). Fail closed: such a user may reach only the change-password page and sign-out, never data.
 * The pages render it as a redirect to `/account/password` (see `src/lib/tenant.server.ts` and the page guards).
 */
export class PasswordChangeRequiredError extends Error {
  constructor() {
    super("A password change is required before continuing.");
    this.name = "PasswordChangeRequiredError";
  }
}
