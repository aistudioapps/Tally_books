import "server-only";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { getServerEnv } from "@/lib/env.server";
import { logger } from "@/lib/logger.server";
import { createAuthClient } from "./auth-client.server";
import { cookieNames } from "./cookies";
import { createMfaClient, type MfaEnrollment } from "./mfa.server";
import { UnauthenticatedError } from "./errors";
import {
  resolveVerifiedUser,
  signInWithPassword as signIn,
  signOut as signOutSession,
  writeTokens,
  type CookieJar,
  type SessionDeps,
} from "./session.server";
import type { VerifiedUser } from "./verified-user.server";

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
