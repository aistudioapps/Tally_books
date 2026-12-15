import "server-only";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { getServerEnv } from "@/lib/env.server";
import { logger } from "@/lib/logger.server";
import { createAuthClient } from "./auth-client.server";
import { cookieNames, sessionCookieOptions } from "./cookies";
import { createMfaClient, type MfaEnrollment } from "./mfa.server";
import { UnauthenticatedError } from "./errors";
import { AAL2_LIFETIME_SECONDS, getMfaKey, signAssurance, verifyAssurance } from "./mfa-crypto.server";
import { isNeonAuthUrl } from "./neon-http.server";
import { beginTotpEnrollment, getTotpStatus, verifyTotpCode } from "./totp-store.server";
import {
  resolveVerifiedUser,
  signInWithPassword as signIn,
  signOut as signOutSession,
  writeTokens,
  type CookieJar,
  type SessionDeps,
} from "./session.server";
import type { VerifiedUser } from "./verified-user.server";

/**
 * Neon Auth has no MFA of its own: two-step verification is a TOTP factor the application holds (totp-store.server.ts),
 * and "this session passed it" is a signed token in its own httpOnly cookie, bound to the user and to the session.
 * Against GoTrue (the local stack, hosted Supabase) nothing changes: the level is read from the token as before.
 */
function usesAppTotp(): boolean {
  return isNeonAuthUrl(getServerEnv().AUTH_API_URL);
}

/** aal2 only with a valid signed token for THIS user and THIS session; aal1 otherwise (also when no key is configured). */
function assuranceFor(jar: CookieJar, userId: string, sessionToken: string): "aal1" | "aal2" {
  const key = getMfaKey();
  if (!key) return "aal1";
  const value = jar.get(cookieNames(getServerEnv().NODE_ENV === "production").assurance);
  return verifyAssurance(key, value, userId, sessionToken, Math.floor(Date.now() / 1000)) ? "aal2" : "aal1";
}

/** Next.js wiring of the session core: cookies from the request, the real Auth client, the redacting logger. */
async function deps(): Promise<SessionDeps> {
  const store = await cookies();
  const jar: CookieJar = {
    get: (name) => store.get(name)?.value,
    set: (name, value, options) => store.set(name, value, options),
  };
  return {
    auth: createAuthClient(),
    jar,
    isProduction: getServerEnv().NODE_ENV === "production",
    log: (event) => logger.info(event),
    // Neon Auth: the token is an opaque session, so the two-step level comes from the signed token we set ourselves.
    ...(usesAppTotp()
      ? { assurance: (userId: string, sessionToken: string) => assuranceFor(jar, userId, sessionToken) }
      : {}),
  };
}

/**
 * Who is signed in? Asks the Auth server (D-034); null when nobody is. Safe in Server Components.
 * `cache()` de-duplicates the Auth round trip within ONE render pass (layout + page); Server Actions and Route
 * Handlers are not render passes, so there every call verifies afresh (Next.js docs, "Authentication").
 */
export const getVerifiedUser = cache(async (): Promise<VerifiedUser | null> => resolveVerifiedUser(await deps()));

/**
 * Verify the session AGAIN with the Auth server, bypassing the per-render cache of `getVerifiedUser`. Server Actions
 * that change who the user is (a password change that clears the must-change flag) use it to get the CURRENT answer.
 */
export async function reverifyUser(): Promise<VerifiedUser | null> {
  return resolveVerifiedUser(await deps());
}

/**
 * A flagged account (D-062: an administrator-issued temporary password) may reach only `/account/password` and
 * sign-out. Pages that need an ordinary session call this right after verifying the user; the database boundary
 * (`withUser` / `withTenant`) refuses such a user regardless, this only sends them to the right place.
 */
export function redirectIfPasswordChangeRequired(user: VerifiedUser | null): void {
  if (user?.mustChangePassword) redirect("/account/password");
}

/** Like `getVerifiedUser` but throws `UnauthenticatedError` (fail closed). */
export async function requireVerifiedUser(): Promise<VerifiedUser> {
  const user = await getVerifiedUser();
  if (!user) throw new UnauthenticatedError();
  return user;
}

/**
 * For Server Actions / Route Handlers only (they may write cookies). On success the cookies are written and the
 * freshly VERIFIED user is returned (the Auth server is asked once more, with the new token); any failure is a
 * single generic `null`.
 */
export async function signInWithPassword(email: unknown, password: unknown): Promise<VerifiedUser | null> {
  const d = await deps();
  if (!(await signIn(d, email, password))) return null;
  const user = await resolveVerifiedUser(d);
  if (!user) await signOutSession(d); // signed in but not verifiable: leave nothing behind
  return user;
}

export async function signOut(): Promise<void> {
  await signOutSession(await deps());
}

// ---- Two-step verification (D-048) ----------------------------------------------------------------------------------

export interface MfaPageState {
  user: VerifiedUser;
  /** The id of the user's verified factor (their own), or null when none is enrolled yet. */
  verifiedFactorId: string | null;
}

async function mfaClient() {
  const env = getServerEnv();
  return createMfaClient({ baseUrl: env.AUTH_API_URL, apikey: env.SUPABASE_PUBLISHABLE_KEY });
}

/** The user's own access token from the session cookie (for calls to the Auth server on their behalf), or null. */
export async function currentAccessToken(): Promise<string | null> {
  const d = await deps();
  return d.jar.get(cookieNames(d.isProduction).access) ?? null;
}

/** Who is asking and whether they already have a verified factor. `null` when not signed in. */
export async function getMfaPageState(): Promise<MfaPageState | null> {
  const user = await getVerifiedUser();
  const token = await currentAccessToken();
  if (!user || !token) return null;
  try {
    if (usesAppTotp()) return { user, verifiedFactorId: (await getTotpStatus(user)) === "verified" ? user.id : null };
    const factors = await (await mfaClient()).listFactors(token);
    return { user, verifiedFactorId: factors.find((f) => f.status === "verified")?.id ?? null };
  } catch {
    return { user, verifiedFactorId: null };
  }
}

/** Server Action only (writes nothing, returns the seed once). `null` on any failure. */
export async function startMfaEnrollment(): Promise<MfaEnrollment | null> {
  const user = await getVerifiedUser();
  const token = await currentAccessToken();
  if (!user || !token) return null;
  try {
    if (usesAppTotp()) {
      const key = getMfaKey();
      if (!key) {
        logger.warn("auth.mfa.key_missing");
        return null;
      }
      const started = await beginTotpEnrollment(user, key);
      return started ? { factorId: user.id, secret: started.secret, uri: started.uri } : null;
    }
    return await (await mfaClient()).enroll(token);
  } catch {
    logger.warn("auth.mfa.enroll_failed");
    return null;
  }
}

/** Server Action only: check the code and, on success, REPLACE the session cookies with the upgraded (aal2) tokens. */
export async function completeMfa(factorId: string, code: string): Promise<boolean> {
  const user = await getVerifiedUser();
  const token = await currentAccessToken();
  if (!user || !token) return false;
  try {
    if (usesAppTotp()) return await completeAppTotp(user, token, factorId, code);
    const session = await (await mfaClient()).verify(token, factorId, code);
    const d = await deps();
    writeTokens(d.jar, d.isProduction, session);
    logger.info("auth.mfa.verified");
    return true;
  } catch {
    logger.info("auth.mfa.rejected");
    return false;
  }
}

/** Neon Auth: check the code against the application-held factor and, on success, set the signed aal2 token for this session. */
async function completeAppTotp(
  user: VerifiedUser,
  sessionToken: string,
  factorId: string,
  code: string,
): Promise<boolean> {
  const key = getMfaKey();
  if (!key) {
    logger.warn("auth.mfa.key_missing");
    return false;
  }
  if (factorId.toLowerCase() !== user.id) return false; // the only factor is the caller's own
  const outcome = await verifyTotpCode(user, key, code);
  if (outcome !== "ok" && outcome !== "enrolled") {
    logger.info(outcome === "locked" ? "auth.mfa.locked" : "auth.mfa.rejected");
    return false;
  }
  const d = await deps();
  d.jar.set(
    cookieNames(d.isProduction).assurance,
    signAssurance(key, user.id, sessionToken, Math.floor(Date.now() / 1000)),
    sessionCookieOptions(d.isProduction, AAL2_LIFETIME_SECONDS),
  );
  logger.info(outcome === "enrolled" ? "auth.mfa.enrolled" : "auth.mfa.verified");
  return true;
}
