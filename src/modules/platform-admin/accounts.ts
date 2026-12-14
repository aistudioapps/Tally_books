import "server-only";
import { z } from "zod";
import { AdminApiError, type AdminApi, type AuthUserPage, type AuthUserSummary } from "@/lib/auth/admin-api.server";
import { assertVerifiedUser, type VerifiedUser } from "@/lib/auth/verified-user.server";
import type { AdminAlert } from "@/lib/alerts";

/**
 * Administrator-created accounts (D-062): the business logic behind the Admin pages, with every collaborator injected
 * so it is tested with a fake Auth admin API (and, end to end, against the real local Auth server).
 *
 * Rules enforced here, in the function and not in the page:
 *  - the caller must still be a platform administrator when the function runs (`isAdmin`, re-checked every time): a
 *    Server Action never relies on the page guard alone;
 *  - input is validated with zod (e-mail trimmed and lower-cased, name 1-120 characters, target id a UUID);
 *  - a temporary password exists only in the return value of the call that created it: it is never stored, never
 *    logged, never put in an alert or a URL;
 *  - the alert and the log line carry the target id ONLY (no e-mail address, no name, no password);
 *  - the id of "issue a new temporary password" comes from the browser: it must be a UUID AND must be found in the Auth
 *    server's own list of accounts (docs/tenant-input-reviews.md, TIR-062: an Auth user id, not a tenant id).
 */
export const NAME_MAX = 120;
export const USERS_PER_PAGE = 50;
/** Looking an account up scans the Auth list in pages of 200, at most this many pages (5,000 accounts). */
export const LOOKUP_MAX_PAGES = 25;
const LOOKUP_PAGE_SIZE = 200;

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

export const createAccountSchema = z.object({
  email: z.string().trim().toLowerCase().min(3).max(254).email(),
  fullName: z
    .string()
    .trim()
    .min(1)
    .max(NAME_MAX)
    .refine((value) => !CONTROL_CHARACTERS.test(value)),
});

export const targetSchema = z.object({ targetId: z.string().trim().uuid() });

export interface CreatedAccount {
  id: string;
  email: string;
  fullName: string;
  /** Shown ONCE to the administrator by the caller; this module keeps no copy. */
  temporaryPassword: string;
}
export interface ResetAccount {
  id: string;
  email: string | null;
  temporaryPassword: string;
}

export type AccountResult<T> = { ok: true; value: T } | { ok: false; error: string };

export const MESSAGES = {
  notAllowed: "This action is not available.",
  keyOff: "Account creation in the app is off: the administrator key is not configured on the server.",
  invalid: "Check the e-mail address and the name, then try again.",
  exists: "An account with that e-mail address already exists.",
  notFound: "That account was not found.",
  keyRefused: "The Auth server refused the administrator key. Check the key in the server settings.",
  unavailable: "The Auth server could not be reached. Nothing was changed; try again in a moment.",
  failed: "The request failed. Nothing was changed; try again.",
} as const;

export interface AccountsDeps {
  /** The Auth admin API, or `null` when the key is not configured (the feature is off). */
  api: AdminApi | null;
  generatePassword: () => string;
  /** Re-check, inside the function, that this verified user is a platform administrator RIGHT NOW. */
  isAdmin: (user: VerifiedUser) => boolean;
  notify: (alert: AdminAlert) => Promise<void>;
  /** Event name and the target id only. */
  log: (event: string, fields: { targetId: string }) => void;
}

function messageFor(error: unknown): string {
  if (error instanceof AdminApiError) {
    switch (error.kind) {
      case "conflict":
        return MESSAGES.exists;
      case "not_found":
        return MESSAGES.notFound;
      case "refused":
        return MESSAGES.keyRefused;
      case "unavailable":
        return MESSAGES.unavailable;
      default:
        return MESSAGES.failed;
    }
  }
  return MESSAGES.failed;
}

export function createPlatformAdminAccounts(deps: AccountsDeps) {
  function guard(admin: VerifiedUser): AccountResult<never> | null {
    assertVerifiedUser(admin);
    return deps.isAdmin(admin) ? null : { ok: false, error: MESSAGES.notAllowed };
  }

  /**
   * Log the event and alert the administrator, TARGET ID ONLY. Best effort by design: the account change has already
   * happened, so a failing log or alert must never hide the result (and the one-time password) from the administrator.
   */
  async function record(event: string, kind: "admin_account_created" | "admin_password_reset", targetId: string) {
    try {
      deps.log(event, { targetId });
      await deps.notify({ kind, detail: { targetId } });
    } catch {
      // the alert module never throws by contract; this is a belt-and-braces guard, not a place to log details
    }
  }

  /** Find one account in the Auth server's own list (bounded scan). `null` when it is not there. */
  async function findInList(api: AdminApi, id: string): Promise<AuthUserSummary | null> {
    for (let page = 1; page <= LOOKUP_MAX_PAGES; page++) {
      const result = await api.listAuthUsers({ page, perPage: LOOKUP_PAGE_SIZE });
      const hit = result.users.find((u) => u.id === id);
      if (hit) return hit;
      if (result.users.length < LOOKUP_PAGE_SIZE) return null;
    }
    return null;
  }

  return {
    async createAccount(admin: VerifiedUser, raw: unknown): Promise<AccountResult<CreatedAccount>> {
      const refusal = guard(admin);
      if (refusal) return refusal;
      if (deps.api === null) return { ok: false, error: MESSAGES.keyOff };
      const parsed = createAccountSchema.safeParse(raw);
      if (!parsed.success) return { ok: false, error: MESSAGES.invalid };
      const temporaryPassword = deps.generatePassword();
      try {
        const created = await deps.api.createAuthUser({
          email: parsed.data.email,
          fullName: parsed.data.fullName,
          temporaryPassword,
        });
        await record("admin.account_created", "admin_account_created", created.id);
        return {
          ok: true,
          value: { id: created.id, email: parsed.data.email, fullName: parsed.data.fullName, temporaryPassword },
        };
      } catch (error) {
        return { ok: false, error: messageFor(error) };
      }
    },

    async issueTemporaryPassword(admin: VerifiedUser, raw: unknown): Promise<AccountResult<ResetAccount>> {
      const refusal = guard(admin);
      if (refusal) return refusal;
      if (deps.api === null) return { ok: false, error: MESSAGES.keyOff };
      const parsed = targetSchema.safeParse(raw);
      if (!parsed.success) return { ok: false, error: MESSAGES.notFound };
      const targetId = parsed.data.targetId.toLowerCase();
      try {
        const target = await findInList(deps.api, targetId);
        if (!target) return { ok: false, error: MESSAGES.notFound };
        const temporaryPassword = deps.generatePassword();
        await deps.api.setTemporaryPassword(target.id, temporaryPassword);
        await record("admin.password_reset", "admin_password_reset", target.id);
        return { ok: true, value: { id: target.id, email: target.email, temporaryPassword } };
      } catch (error) {
        return { ok: false, error: messageFor(error) };
      }
    },

    /** One page of accounts (allowed fields only). `null` when the caller is not an administrator or the feature is off. */
    async listUsers(
      admin: VerifiedUser,
      rawPage: unknown,
    ): Promise<
      AccountResult<{ page: number; perPage: number; users: AuthUserPage["users"]; userCount: number | null }>
    > {
      const refusal = guard(admin);
      if (refusal) return refusal;
      if (deps.api === null) return { ok: false, error: MESSAGES.keyOff };
      const page = pageNumber(rawPage);
      try {
        const result = await deps.api.listAuthUsers({ page, perPage: USERS_PER_PAGE });
        return { ok: true, value: { page, perPage: USERS_PER_PAGE, users: result.users, userCount: result.userCount } };
      } catch (error) {
        return { ok: false, error: messageFor(error) };
      }
    },
  };
}

/** The `page` search parameter: a whole number from 1 to 1000, anything else is page 1. */
export function pageNumber(raw: unknown): number {
  if (typeof raw !== "string" || !/^[1-9][0-9]{0,3}$/.test(raw)) return 1;
  const n = Number.parseInt(raw, 10);
  return n >= 1 && n <= 1000 ? n : 1;
}
