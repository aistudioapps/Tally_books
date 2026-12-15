import "server-only";
import { z } from "zod";
import {
  accessMaxAge,
  cookieNames,
  expiredCookieOptions,
  REFRESH_COOKIE_MAX_AGE_SECONDS,
  sessionCookieOptions,
  type SessionCookieOptions,
} from "./cookies";
import { issueVerifiedUser, type AssuranceLevel, type VerifiedUser } from "./verified-user.server";

/**
 * Session handling core (D-034). Framework-free: it takes its collaborators as arguments, so the SAME code is
 * exercised against the real GoTrue in the integration tests and wired to Next.js in `session.next.server.ts`.
 *
 * Rules enforced here:
 *  - identity = `auth.getUser(accessToken)`: the Auth server decides (revocation is seen at once); cookies and
 *    JWT contents are never trusted by themselves;
 *  - every failure (no cookie, bad/expired/revoked token, Auth server down, anonymous user, wrong audience)
 *    yields `null` = not authenticated: fail closed, no cached identity;
 *  - sign-in failure is one generic outcome (no "unknown e-mail" vs "wrong password", SD-12);
 *  - tokens are only ever written to httpOnly cookies and are never logged or returned to callers.
 */
export interface AuthUser {
  id: string;
  aud?: string;
  email?: string;
  email_confirmed_at?: string;
  is_anonymous?: boolean;
  /** Writable only with the service key (D-062); the user cannot edit it. Only `must_change_password === true` is read. */
  app_metadata?: { must_change_password?: unknown } | null;
  /** Writable by the user: read only for the display name (D-063), never for any decision. */
  user_metadata?: { full_name?: unknown } | null;
}
export interface AuthSessionData {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}
type Result<T> = Promise<{ data: T; error: unknown }>;

/** The subset of `@supabase/auth-js`'s client this module uses (the real client satisfies it). */
export interface AuthPort {
  getUser(jwt: string): Result<{ user: AuthUser | null }>;
  signInWithPassword(credentials: { email: string; password: string }): Result<{ session: AuthSessionData | null }>;
  refreshSession(session: { refresh_token: string }): Result<{ session: AuthSessionData | null }>;
  admin: { signOut(jwt: string, scope?: "global" | "local" | "others"): Promise<{ error: unknown }> };
}

export interface CookieJar {
  get(name: string): string | undefined;
  set(name: string, value: string, options: SessionCookieOptions): void;
}

export interface SessionDeps {
  auth: AuthPort;
  jar: CookieJar;
  isProduction: boolean;
  /** Optional structured event sink (event name only; never tokens, e-mail addresses or passwords). */
  log?: (event: string) => void;
  /**
   * The assurance level of a session whose token does not carry it (Neon Auth). Called with the user id the Auth server just
   * confirmed and the session token; absent = the level is read from the token (GoTrue).
   */
  assurance?: (userId: string, sessionToken: string) => AssuranceLevel | null;
}

export interface Tokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

/** auth-js reports an unreachable / failing server as a returned (not thrown) retryable-fetch or 5xx error. */
function isUnavailable(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const e = error as { name?: unknown; status?: unknown };
  return e.name === "AuthRetryableFetchError" || (typeof e.status === "number" && (e.status === 0 || e.status >= 500));
}

/** Ask the Auth server who owns this access token. `null` for anything but a valid, non-anonymous user. */
export async function verifyAccessToken(
  auth: Pick<AuthPort, "getUser">,
  token: string,
  log?: (event: string) => void,
  assurance?: SessionDeps["assurance"],
): Promise<VerifiedUser | null> {
  if (token.length === 0 || token.length > 8192) return null;
  let result: Awaited<ReturnType<AuthPort["getUser"]>>;
  try {
    result = await auth.getUser(token);
  } catch {
    log?.("auth.verify.unavailable");
    return null;
  }
  if (result.error && isUnavailable(result.error)) log?.("auth.verify.unavailable");
  const user = result.data?.user;
  if (result.error || !user) return null;
  if (user.is_anonymous === true) return null; // SD-10: anonymous sign-ins never reach tenant data
  if (user.aud !== undefined && user.aud !== "authenticated") return null;
  try {
    return issueVerifiedUser({
      id: user.id,
      email: user.email ? user.email.trim().toLowerCase() : null,
      emailConfirmed: Boolean(user.email_confirmed_at),
      accessToken: token,
      ...(assurance ? { aal: assurance(user.id, token) } : {}),
      mustChangePassword: user.app_metadata?.must_change_password === true, // strict boolean (D-062)
      fullName: user.user_metadata?.full_name,
    });
  } catch {
    return null; // an id that is not a UUID is not one of ours
  }
}

/** The authenticated user for this request, or null. Reads the access-token cookie only. */
export async function resolveVerifiedUser(deps: SessionDeps): Promise<VerifiedUser | null> {
  const token = deps.jar.get(cookieNames(deps.isProduction).access);
  if (!token) return null;
  return verifyAccessToken(deps.auth, token, deps.log, deps.assurance);
}

export function writeTokens(jar: CookieJar, isProduction: boolean, tokens: Tokens): void {
  const names = cookieNames(isProduction);
  jar.set(names.access, tokens.accessToken, sessionCookieOptions(isProduction, accessMaxAge(tokens.expiresIn)));
  jar.set(names.refresh, tokens.refreshToken, sessionCookieOptions(isProduction, REFRESH_COOKIE_MAX_AGE_SECONDS));
}

export function clearTokens(jar: CookieJar, isProduction: boolean): void {
  const names = cookieNames(isProduction);
  // Expire the cookies by re-setting them with the SAME attributes: a `__Host-` cookie can only be written with
  // `Secure; Path=/`, so a bare delete (a Set-Cookie without them) is silently ignored by the browser and the
  // cookie would survive sign-out. An empty value with Max-Age=0 and the full attribute set is accepted.
  jar.set(names.access, "", expiredCookieOptions(isProduction));
  jar.set(names.refresh, "", expiredCookieOptions(isProduction));
  jar.set(names.assurance, "", expiredCookieOptions(isProduction));
}

const credentialsSchema = z.object({
  email: z.string().trim().min(3).max(254).email(),
  password: z.string().min(1).max(256),
});

/**
 * Sign in with e-mail + password. On success the tokens are written to httpOnly cookies and `true` is returned.
 * On ANY failure (malformed input, unknown account, wrong password, rate limit, Auth down) returns `false`
 * without saying which. Never returns or logs the tokens or the password.
 */
export async function signInWithPassword(deps: SessionDeps, rawEmail: unknown, rawPassword: unknown): Promise<boolean> {
  const parsed = credentialsSchema.safeParse({ email: rawEmail, password: rawPassword });
  if (!parsed.success) return false;
  try {
    const { data, error } = await deps.auth.signInWithPassword({
      email: parsed.data.email.toLowerCase(),
      password: parsed.data.password,
    });
    const session = data?.session;
    if (error || !session) {
      deps.log?.("auth.signin.failed");
      return false;
    }
    writeTokens(deps.jar, deps.isProduction, {
      accessToken: session.access_token,
      refreshToken: session.refresh_token,
      expiresIn: session.expires_in,
    });
    // A new sign-in is aal1: any earlier two-step token belongs to another session and is dropped.
    deps.jar.set(cookieNames(deps.isProduction).assurance, "", expiredCookieOptions(deps.isProduction));
    deps.log?.("auth.signin.ok");
    return true;
  } catch {
    deps.log?.("auth.signin.unavailable");
    return false;
  }
}

/** End THIS session: revoke it at the Auth server (best effort) and ALWAYS clear the cookies. */
export async function signOut(deps: SessionDeps): Promise<void> {
  const token = deps.jar.get(cookieNames(deps.isProduction).access);
  try {
    if (token) await deps.auth.admin.signOut(token, "local");
  } catch {
    deps.log?.("auth.signout.unavailable");
  } finally {
    clearTokens(deps.jar, deps.isProduction);
  }
}

/** Exchange a refresh token for new tokens (rotation). `null` on any failure. */
export async function refreshTokens(
  auth: Pick<AuthPort, "refreshSession">,
  refreshToken: string,
): Promise<Tokens | null> {
  if (refreshToken.length === 0 || refreshToken.length > 4096) return null;
  try {
    const { data, error } = await auth.refreshSession({ refresh_token: refreshToken });
    const session = data?.session;
    if (error || !session) return null;
    return { accessToken: session.access_token, refreshToken: session.refresh_token, expiresIn: session.expires_in };
  } catch {
    return null;
  }
}
