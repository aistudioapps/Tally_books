import "server-only";
import { z } from "zod";
import type { AuthSessionData, Tokens } from "@/lib/auth/session.server";
import { cameFromEmailLink } from "./recovery";

/**
 * E-mail sign-up and password reset (D-062), framework-free: every collaborator is passed in, so the SAME code runs
 * against the real Auth server in the integration tests and is wired to Next.js in `./next-flows.server.ts`.
 *
 * Rules:
 *  - NO ACCOUNT ENUMERATION: sign-up and "forgot password" give the same answer whether or not the address has an
 *    account. The only outcomes that differ say something about the PASSWORD or the SERVER, never about the address;
 *  - one-time links carry a `token_hash` that the SERVER verifies (`verifyOtp`); tokens never travel in a URL, a log
 *    line or a response body; sign-up confirmation does NOT sign anyone in (the session the Auth server mints is
 *    revoked on the spot); a recovery link yields a session that may be used for ONE thing: choosing a new password;
 *  - setting the password needs a session that came from an e-mailed link in the last 15 minutes (see ./recovery.ts);
 *    afterwards every other session of the user is revoked, and so is this one;
 *  - every failure is one generic outcome.
 */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 256;

/** The subset of auth-js's client these flows use (the real `AuthClient` satisfies it). */
export interface FlowAuthPort {
  signUp(credentials: {
    email: string;
    password: string;
    options?: { data?: Record<string, unknown>; emailRedirectTo?: string };
  }): Promise<{ data: unknown; error: unknown }>;
  resetPasswordForEmail(email: string, options?: { redirectTo?: string }): Promise<{ data: unknown; error: unknown }>;
  verifyOtp(params: {
    token_hash: string;
    type: "signup" | "email" | "recovery";
  }): Promise<{ data: { session: AuthSessionData | null }; error: unknown }>;
  admin: { signOut(jwt: string, scope?: "global" | "local" | "others"): Promise<{ error: unknown }> };
}

export interface FlowDeps {
  auth: FlowAuthPort;
  /** Event sink: event name and short class only (never an address, a token or a password). */
  log?: (event: string, fields?: Readonly<Record<string, string | number | boolean>>) => void;
}

// ---- input validation (pure) --------------------------------------------------------------------------------------

const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;

const emailSchema = z.string().trim().toLowerCase().min(3).max(254).email();
const passwordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Use at least ${PASSWORD_MIN_LENGTH} characters.`)
  .max(PASSWORD_MAX_LENGTH, `Use at most ${PASSWORD_MAX_LENGTH} characters.`);

export type FieldErrors = Partial<Record<"email" | "fullName" | "password" | "confirm", string>>;
export type Validated<T> = { ok: true; value: T } | { ok: false; errors: FieldErrors };

export interface SignUpInput {
  email: string;
  fullName: string;
  password: string;
}

export function validateSignUp(raw: {
  email: unknown;
  fullName: unknown;
  password: unknown;
  confirm: unknown;
}): Validated<SignUpInput> {
  const errors: FieldErrors = {};
  const email = emailSchema.safeParse(raw.email);
  if (!email.success) errors.email = "Enter a valid e-mail address.";
  const fullName = typeof raw.fullName === "string" ? raw.fullName.trim().replace(/\s+/g, " ") : "";
  if (fullName.length < 1 || fullName.length > 120 || CONTROL.test(fullName)) errors.fullName = "Enter your full name.";
  const password = passwordSchema.safeParse(raw.password);
  if (!password.success) errors.password = password.error.issues[0]?.message ?? "Choose a different password.";
  else if (raw.confirm !== raw.password) errors.confirm = "The two passwords are not the same.";
  if (!email.success || !password.success || errors.fullName || errors.confirm) return { ok: false, errors };
  return { ok: true, value: { email: email.data, fullName, password: password.data } };
}

export function validateEmail(raw: unknown): Validated<string> {
  const email = emailSchema.safeParse(raw);
  return email.success
    ? { ok: true, value: email.data }
    : { ok: false, errors: { email: "Enter a valid e-mail address." } };
}

export function validateNewPassword(rawPassword: unknown, rawConfirm: unknown): Validated<string> {
  const password = passwordSchema.safeParse(rawPassword);
  if (!password.success)
    return { ok: false, errors: { password: password.error.issues[0]?.message ?? "Choose a different password." } };
  if (rawConfirm !== rawPassword) return { ok: false, errors: { confirm: "The two passwords are not the same." } };
  return { ok: true, value: password.data };
}

// ---- sign-up --------------------------------------------------------------------------------------------------------

function errorCode(error: unknown): string {
  if (typeof error !== "object" || error === null) return "";
  const e = error as { code?: unknown; name?: unknown };
  return typeof e.code === "string" ? e.code : typeof e.name === "string" ? e.name : "";
}

export type SignUpOutcome = "sent" | "weak_password" | "closed";

/**
 * Ask the Auth server to create the account and e-mail the confirmation. The answer is `sent` for EVERY outcome that
 * could depend on whether the address already has an account (a new address, a confirmed one, an unconfirmed one, a
 * resend that was rate-limited), and for server trouble too: the person is told to check their e-mail either way and
 * nothing in the response tells an address that exists from one that does not. Only a password the Auth server refuses
 * (`weak_password`) or sign-up switched off (`closed`) is reported, because neither says anything about the address.
 */
export async function signUpWithEmail(
  deps: FlowDeps,
  input: SignUpInput,
  options: { emailRedirectTo?: string } = {},
): Promise<SignUpOutcome> {
  try {
    const { error } = await deps.auth.signUp({
      email: input.email,
      password: input.password,
      options: {
        data: { full_name: input.fullName },
        ...(options.emailRedirectTo ? { emailRedirectTo: options.emailRedirectTo } : {}),
      },
    });
    if (!error) {
      deps.log?.("auth.signup.requested");
      return "sent";
    }
    const code = errorCode(error);
    if (code === "signup_disabled") {
      deps.log?.("auth.signup.closed");
      return "closed";
    }
    if (code === "weak_password" || code === "AuthWeakPasswordError") {
      deps.log?.("auth.signup.weak_password");
      return "weak_password";
    }
    deps.log?.("auth.signup.not_completed", { code: code.slice(0, 40) });
    return "sent";
  } catch {
    deps.log?.("auth.signup.unavailable");
    return "sent";
  }
}

// ---- password reset request -----------------------------------------------------------------------------------------

/** Ask for a reset e-mail. Returns nothing: the caller shows the same neutral answer whatever happened. */
export async function requestPasswordReset(
  deps: FlowDeps,
  email: string,
  options: { redirectTo?: string } = {},
): Promise<void> {
  try {
    const { error } = await deps.auth.resetPasswordForEmail(
      email,
      options.redirectTo ? { redirectTo: options.redirectTo } : {},
    );
    deps.log?.(
      error ? "auth.reset.request_not_completed" : "auth.reset.requested",
      error ? { code: errorCode(error).slice(0, 40) } : undefined,
    );
  } catch {
    deps.log?.("auth.reset.request_unavailable");
  }
}

// ---- the e-mailed link ----------------------------------------------------------------------------------------------

const linkSchema = z.object({
  tokenHash: z.string().regex(/^[A-Za-z0-9_-]{16,200}$/),
  type: z.enum(["signup", "email", "recovery"]),
});

export type LinkOutcome =
  { ok: false } | { ok: true; purpose: "signup" } | { ok: true; purpose: "recovery"; tokens: Tokens };

/**
 * Verify an e-mailed link on the server. Sign-up (`signup`, or `email` as newer templates name it): the address is now
 * confirmed and NOBODY IS SIGNED IN (the session the Auth server just created is revoked). Recovery: the new session's
 * tokens are returned for the caller to store in the httpOnly session cookies (never in a URL or a response body).
 * Any problem (malformed, unknown, expired, already used) is the same `{ ok: false }`.
 */
export async function verifyEmailLink(
  deps: FlowDeps,
  raw: { tokenHash: unknown; type: unknown },
): Promise<LinkOutcome> {
  const parsed = linkSchema.safeParse(raw);
  if (!parsed.success) {
    deps.log?.("auth.confirm.malformed");
    return { ok: false };
  }
  try {
    const { data, error } = await deps.auth.verifyOtp({ token_hash: parsed.data.tokenHash, type: parsed.data.type });
    const session = data?.session;
    if (error || !session) {
      deps.log?.("auth.confirm.failed");
      return { ok: false };
    }
    if (parsed.data.type === "recovery") {
      deps.log?.("auth.confirm.recovery_ok");
      return {
        ok: true,
        purpose: "recovery",
        tokens: {
          accessToken: session.access_token,
          refreshToken: session.refresh_token,
          expiresIn: session.expires_in,
        },
      };
    }
    // Confirmation is not a sign-in: end the session the Auth server created for it (best effort; it is never delivered).
    await deps.auth.admin.signOut(session.access_token, "local").catch(() => undefined);
    deps.log?.("auth.confirm.signup_ok");
    return { ok: true, purpose: "signup" };
  } catch {
    deps.log?.("auth.confirm.unavailable");
    return { ok: false };
  }
}

// ---- choosing a new password ----------------------------------------------------------------------------------------

export interface ResetDeps extends FlowDeps {
  /** AUTH_API_URL. */
  baseUrl: string;
  /** Publishable key (not a secret), required by hosted projects. */
  apikey?: string;
  fetchImpl?: typeof fetch;
  nowSeconds?: () => number;
}

const userSchema = z.object({ id: z.string().uuid() });

async function putPassword(deps: ResetDeps, accessToken: string, password: string): Promise<boolean> {
  const doFetch = deps.fetchImpl ?? fetch;
  try {
    const response = await doFetch(`${deps.baseUrl.replace(/\/$/, "")}/user`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${accessToken}`,
        ...(deps.apikey ? { apikey: deps.apikey } : {}),
      },
      body: JSON.stringify({ password }),
      signal: AbortSignal.timeout(8_000),
      redirect: "error",
      cache: "no-store",
    });
    if (!response.ok) return false;
    return userSchema.safeParse(await response.json()).success;
  } catch {
    return false;
  }
}

/**
 * Set a new password for the owner of `accessToken`, which must be a session that came from an e-mailed link in the
 * last 15 minutes. On success every OTHER session of the user is revoked and so is this one (the person signs in with
 * the new password). `false` for every failure, without saying which (not from a link, expired, refused by the Auth
 * server because the account has two-step verification or the password is not acceptable, server down).
 */
export async function completePasswordReset(
  deps: ResetDeps,
  accessToken: string,
  newPassword: string,
): Promise<boolean> {
  const now = deps.nowSeconds?.() ?? Math.floor(Date.now() / 1000);
  if (!cameFromEmailLink(accessToken, now)) {
    deps.log?.("auth.reset.not_from_link");
    return false;
  }
  if (newPassword.length < PASSWORD_MIN_LENGTH || newPassword.length > PASSWORD_MAX_LENGTH) return false;
  if (!(await putPassword(deps, accessToken, newPassword))) {
    deps.log?.("auth.reset.update_refused");
    return false;
  }
  // The password is changed. Revoke every other session (someone who knew the old password is out), then this one.
  try {
    if ((await deps.auth.admin.signOut(accessToken, "others")).error) deps.log?.("auth.reset.revoke_others_failed");
  } catch {
    deps.log?.("auth.reset.revoke_others_failed");
  }
  try {
    if ((await deps.auth.admin.signOut(accessToken, "local")).error) deps.log?.("auth.reset.revoke_own_failed");
  } catch {
    deps.log?.("auth.reset.revoke_own_failed");
  }
  deps.log?.("auth.reset.completed");
  return true;
}
