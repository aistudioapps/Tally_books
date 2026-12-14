import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { PasswordChangeRequiredError, TenantAccessError } from "@/lib/auth/errors";
import { accessTokenOf, assertVerifiedUser, displayNameOf, type VerifiedUser } from "@/lib/auth/verified-user.server";
import { getPrisma } from "./client.server";

/**
 * The approved database boundary (D-035, implements D-024). Every tenant-scoped operation runs through one of
 * these two functions:
 *
 *  - `withUser(user, fn)`           user-scoped: own memberships and the companies the user belongs to;
 *  - `withTenant(user, companyId, fn)`  company-scoped: first VERIFIES, inside the same transaction and from the
 *    database, that `user` has an ACTIVE membership of `companyId`; only then is the company context set.
 *
 * Properties (each covered by tests):
 *  - the identity must be a `VerifiedUser` (issued only after `getUser()` succeeded); a plain id is rejected;
 *  - a user whose account is flagged "must change password" (D-062: an administrator-issued temporary password) is
 *    REFUSED before any transaction opens (`PasswordChangeRequiredError`): such a user reaches no data until they choose
 *    their own password, whatever page or Server Action they call (fail closed at the boundary, not page by page);
 *  - the company id is a selection HINT, never proof (D-006): non-member, invited, suspended, unknown and
 *    malformed ids all raise the same generic `TenantAccessError`, before `fn` runs (SD-12);
 *  - context is set with `set_config(..., true)` = TRANSACTION-LOCAL, so it cannot leak to the next request on a
 *    pooled connection; this is the ONLY place `set_config` may appear (structural test);
 *  - fail closed: any error rolls the whole transaction back;
 *  - ONE reviewed, opt-in variation (`{ snapshot: true }`, D-072): a company transaction that reads the whole company for the
 *    export is opened `REPEATABLE READ, READ ONLY`, so every statement sees the one moment the transaction began and the reader
 *    cannot write. It changes nothing else: the same verification, the same transaction-local context, the same 5 s / 20 s
 *    limits, the same role and policies. Nothing else in the application passes it;
 *  - row-level security is a GUARDRAIL against application mistakes, not a boundary against SQL injection or a
 *    compromised app (SD-02): never build SQL from strings.
 */
export type Tx = Prisma.TransactionClient;

const TRANSACTION_OPTIONS = { maxWait: 5_000, timeout: 20_000 } as const;
/** The same limits, and the isolation level that gives every statement the same snapshot (see `TenantTransactionOptions`). */
const SNAPSHOT_TRANSACTION_OPTIONS = { ...TRANSACTION_OPTIONS, isolationLevel: "RepeatableRead" } as const;

/**
 * The only variation of a company transaction (D-072). `snapshot: true` = `REPEATABLE READ, READ ONLY`: PostgreSQL takes one
 * snapshot at the first statement of the transaction and every later statement sees exactly that, so a read that has to be
 * consistent across many statements (the whole-company export) is one moment of the books without any retry, and a
 * read-only transaction cannot write by mistake (a write raises an error and the transaction is rolled back). The time limits,
 * the tenant verification and the transaction-local context are exactly those of every other company transaction.
 */
export interface TenantTransactionOptions {
  readonly snapshot?: boolean;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function setUserContext(tx: Tx, user: VerifiedUser): Promise<void> {
  // `app.user_id` is the trusted-context identity (a guardrail only, SD-02). `app.jwt` is the user's OWN access token:
  // in the strong mode the database verifies its signature, expiry, audience and role itself and derives the user id
  // (and the MFA assurance level) from the VERIFIED claims, ignoring `app.user_id` (D-047). Both are transaction-local.
  const token = accessTokenOf(user) ?? "";
  await tx.$queryRaw`SELECT set_config('app.user_id', ${user.id}, true), set_config('app.jwt', ${token}, true)`;
}

/** Both entry points (and `provisionUser`, which goes through `withUser`) refuse a flagged user first (D-062). */
function assertSettledUser(user: VerifiedUser): void {
  if (user.mustChangePassword) throw new PasswordChangeRequiredError();
}

export async function withUser<T>(user: VerifiedUser, fn: (tx: Tx, user: VerifiedUser) => Promise<T>): Promise<T> {
  assertVerifiedUser(user);
  assertSettledUser(user);
  return getPrisma().$transaction(async (tx) => {
    await setUserContext(tx, user);
    return fn(tx, user);
  }, TRANSACTION_OPTIONS);
}

export async function withTenant<T>(
  user: VerifiedUser,
  companyIdHint: string,
  fn: (tx: Tx, ctx: { user: VerifiedUser; companyId: string }) => Promise<T>,
  options: TenantTransactionOptions = {},
): Promise<T> {
  assertVerifiedUser(user);
  assertSettledUser(user);
  if (typeof companyIdHint !== "string" || !UUID.test(companyIdHint)) throw new TenantAccessError();
  const companyId = companyIdHint.toLowerCase();
  const snapshot = options.snapshot === true;
  return getPrisma().$transaction(
    async (tx) => {
      // Before any other statement (the isolation level was set by `BEGIN`'s own `SET TRANSACTION`): read-only from here on.
      if (snapshot) await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await setUserContext(tx, user);
      // The single access-resolution function (D-017): an ACTIVE membership of the CURRENT user, read from the
      // database under the user-scoped policy. Nothing from the request is trusted beyond "which company".
      const rows = await tx.$queryRaw<{ member: boolean }[]>`SELECT app.is_member(${companyId}::uuid) AS member`;
      if (rows[0]?.member !== true) throw new TenantAccessError();
      await tx.$queryRaw`SELECT set_config('app.company_id', ${companyId}, true)`;
      return fn(tx, { user, companyId });
    },
    snapshot ? SNAPSHOT_TRANSACTION_OPTIONS : TRANSACTION_OPTIONS,
  );
}

/**
 * Create the user's `app.users` row on first verified sign-in (SD-10: keyed by the Auth `sub`, only when the
 * Auth e-mail is confirmed). Idempotent. The policy lets a user insert only their own row.
 */
export async function provisionUser(user: VerifiedUser): Promise<void> {
  assertVerifiedUser(user);
  if (!user.emailConfirmed || !user.email) throw new TenantAccessError();
  const email = user.email;
  // The display name recorded in the audit trail (D-063). A row that already has a name keeps it (history is never
  // rewritten by a later change of the Auth metadata); a row without one takes the name once it is known.
  const fullName = displayNameOf(user);
  await withUser(user, async (tx) => {
    await tx.$queryRaw`
      INSERT INTO app.users (id, email, full_name) VALUES (${user.id}::uuid, ${email}, ${fullName}::text)
      ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name
        WHERE app.users.full_name IS NULL AND EXCLUDED.full_name IS NOT NULL
      RETURNING id`;
  });
}
