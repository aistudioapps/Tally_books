import "server-only";
import { AuthClient } from "@supabase/auth-js";
import { cookies } from "next/headers";
import { cookieNames } from "@/lib/auth/cookies";
import { clearTokens, writeTokens, type CookieJar, type Tokens } from "@/lib/auth/session.server";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { getServerEnv } from "@/lib/env.server";
import { logger } from "@/lib/logger.server";
import type { FlowAuthPort, ResetDeps } from "./flows.server";
import { cameFromEmailLink } from "./recovery";

/** Next.js wiring of ./flows.server.ts: the real Auth client, the redacting logger, the httpOnly session cookies. */

/** A stateless Auth client (no stored session, no timers), like `createAuthClient` but with the sign-up calls. */
export function createFlowAuth(): FlowAuthPort {
  const env = getServerEnv();
  const client = new AuthClient({
    url: env.AUTH_API_URL,
    headers: env.SUPABASE_PUBLISHABLE_KEY ? { apikey: env.SUPABASE_PUBLISHABLE_KEY } : {},
    autoRefreshToken: false,
    persistSession: false,
    detectSessionInUrl: false,
  });
  return client as unknown as FlowAuthPort;
}

export function flowDeps(): ResetDeps {
  const env = getServerEnv();
  const log = logger.child({ module: "auth-flows" });
  return {
    auth: createFlowAuth(),
    baseUrl: env.AUTH_API_URL,
    apikey: env.SUPABASE_PUBLISHABLE_KEY,
    log: (event, fields) => log.info(event, fields),
  };
}

/** An absolute URL on this application, built from APP_ORIGIN only (never from request headers); undefined without it. */
export function appUrl(path: string): string | undefined {
  const origin = getServerEnv().APP_ORIGIN;
  return origin ? `${origin.replace(/\/$/, "")}${path}` : undefined;
}

async function cookieJar(): Promise<CookieJar> {
  const store = await cookies();
  return {
    get: (name) => store.get(name)?.value,
    set: (name, value, options) => store.set(name, value, options),
  };
}

/** Store the session of a recovery link in the httpOnly cookies (Route Handlers and Server Actions only). */
export async function storeRecoverySession(tokens: Tokens): Promise<void> {
  writeTokens(await cookieJar(), getServerEnv().NODE_ENV === "production", tokens);
}

/** Drop the session cookies (the Auth session itself was revoked by the reset). */
export async function dropSessionCookies(): Promise<void> {
  clearTokens(await cookieJar(), getServerEnv().NODE_ENV === "production");
}

/**
 * The access token of the current request IF it belongs to a verified user and came from an e-mailed link in the last
 * 15 minutes; otherwise null. This is the whole gate of `/reset-password`: an ordinary signed-in session returns null.
 */
export async function recoverySessionToken(): Promise<string | null> {
  const user = await getVerifiedUser(); // asks the Auth server who owns the token: revoked or forged tokens are null
  if (!user) return null;
  const token = (await cookieJar()).get(cookieNames(getServerEnv().NODE_ENV === "production").access);
  if (!token || !cameFromEmailLink(token, Math.floor(Date.now() / 1000))) return null;
  return token;
}
