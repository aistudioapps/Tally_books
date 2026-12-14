import "server-only";
import { z } from "zod";

/**
 * Changing your OWN password (D-062), against the Auth service with the user's OWN access token, like
 * `mfa.server.ts` (no service key here: clearing the administrator's must-change flag is passed in as a function, so
 * the one module that holds the key stays `admin-api.server.ts`).
 *
 * Framework-free and stateless: it takes its collaborators as arguments, so the SAME code runs against the real GoTrue
 * in tests/db/admin-accounts.test.ts and is wired to Next.js in src/app/account/password/actions.ts.
 *
 * Order of the flow (`changeOwnPassword`), and why:
 *  1. validate the input (length 12-256 to match GOTRUE_PASSWORD_MIN_LENGTH, confirmation matches, differs from the
 *     current one) before any call;
 *  2. a flagged account needs the administrator key to be released afterwards: if it is not configured, STOP before
 *     changing anything (otherwise the person would change the password and still be locked out in a loop);
 *  3. RE-VERIFY the current password with a real sign-in against the Auth server (the e-mail comes from the verified
 *     session, never from the browser); the throw-away session that sign-in creates is ended at once;
 *  4. update the password through the user's own token (`PUT /user`);
 *  5. clear the must-change flag (flagged accounts only) with the verified user's own id;
 *  6. end the user's OTHER sessions (`POST /logout?scope=others` with the user's token), so a stolen or forgotten
 *     session does not survive a password change.
 * Every failure of steps 3-4 is ONE generic outcome: it never says whether the current password, the new one or the
 * service was at fault. Passwords and tokens are never logged or returned.
 */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 256;

export class PasswordError extends Error {
  constructor() {
    super("Password change failed.");
    this.name = "PasswordError";
  }
}

export interface PasswordClientConfig {
  /** AUTH_API_URL: `http://127.0.0.1:54321` locally, `https://<ref>.supabase.co/auth/v1` hosted. */
  baseUrl: string;
  /** The publishable key (not a secret), required by hosted projects. */
  apikey?: string;
  fetchImpl?: typeof fetch;
}

const sessionSchema = z.object({ access_token: z.string().min(20).max(4096) });

export function createPasswordClient(config: PasswordClientConfig) {
  const doFetch = config.fetchImpl ?? fetch;
  const base = config.baseUrl.replace(/\/$/, "");

  async function call(method: string, path: string, token: string | null, body?: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await doFetch(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(config.apikey ? { apikey: config.apikey } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(8_000),
        redirect: "error",
        cache: "no-store",
      });
    } catch {
      throw new PasswordError();
    }
    if (!response.ok) throw new PasswordError();
    try {
      return await response.json();
    } catch {
      return {};
    }
  }

  return {
    /** Prove the person knows their current password: a real sign-in. The session it creates is ended immediately. */
    async verifyCurrent(email: string, password: string): Promise<void> {
      const session = sessionSchema.safeParse(
        await call("POST", "/token?grant_type=password", null, { email, password }),
      );
      if (!session.success) throw new PasswordError();
      await call("POST", "/logout?scope=local", session.data.access_token).catch(() => undefined);
    },

    /** `PUT /user` with the user's own token. Returns nothing; the Auth server enforces its own password policy too. */
    async updatePassword(token: string, newPassword: string): Promise<void> {
      await call("PUT", "/user", token, { password: newPassword });
    },

    /** End every session of this user EXCEPT the one that owns `token`. */
    async signOutOthers(token: string): Promise<void> {
      await call("POST", "/logout?scope=others", token);
    },
  };
}

export type PasswordClient = ReturnType<typeof createPasswordClient>;

export interface PasswordInput {
  current: string;
  next: string;
  confirm: string;
}

/** A message about the NEW password (never about the current one), safe to show; `null` when the input is acceptable. */
export function validatePasswordInput(input: PasswordInput): string | null {
  const { current, next, confirm } = input;
  if (current.length === 0 || current.length > PASSWORD_MAX_LENGTH) return "Enter your current password.";
  if (next.length < PASSWORD_MIN_LENGTH || next.length > PASSWORD_MAX_LENGTH) {
    return `The new password must be ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters long.`;
  }
  if (next !== confirm) return "The new password and its confirmation do not match.";
  if (next === current) return "The new password must be different from the current one.";
  return null;
}

export interface PasswordSubject {
  userId: string;
  /** From the verified session. */
  email: string | null;
  mustChangePassword: boolean;
  /** The user's own access token (from the session cookie). */
  accessToken: string;
}

export interface ChangePasswordDeps {
  client: PasswordClient;
  /** Clears the must-change flag for the given verified user id, or `null` when the administrator key is not configured. */
  releaseAccount: ((userId: string) => Promise<void>) | null;
  /** Event names only (never a password, token or e-mail address). */
  log?: (event: string) => void;
}

export type ChangePasswordOutcome =
  | { ok: true; released: boolean; otherSessionsEnded: boolean }
  | { ok: false; reason: "invalid"; message: string }
  | { ok: false; reason: "contact_administrator" }
  | { ok: false; reason: "failed" }
  | { ok: false; reason: "released_failed" };

export async function changeOwnPassword(
  deps: ChangePasswordDeps,
  subject: PasswordSubject,
  input: PasswordInput,
): Promise<ChangePasswordOutcome> {
  const invalid = validatePasswordInput(input);
  if (invalid) return { ok: false, reason: "invalid", message: invalid };
  if (subject.mustChangePassword && deps.releaseAccount === null) {
    deps.log?.("auth.password.release_unavailable");
    return { ok: false, reason: "contact_administrator" };
  }
  if (!subject.email) return { ok: false, reason: "failed" };

  try {
    await deps.client.verifyCurrent(subject.email, input.current);
    await deps.client.updatePassword(subject.accessToken, input.next);
  } catch {
    deps.log?.("auth.password.change_failed");
    return { ok: false, reason: "failed" };
  }
  deps.log?.("auth.password.changed");

  let released = false;
  if (subject.mustChangePassword && deps.releaseAccount !== null) {
    try {
      await deps.releaseAccount(subject.userId);
      released = true;
      deps.log?.("auth.password.released");
    } catch {
      deps.log?.("auth.password.release_failed");
      return { ok: false, reason: "released_failed" };
    }
  }

  let otherSessionsEnded = false;
  try {
    await deps.client.signOutOthers(subject.accessToken);
    otherSessionsEnded = true;
  } catch {
    deps.log?.("auth.password.others_not_ended");
  }
  return { ok: true, released, otherSessionsEnded };
}
