import "server-only";
import { getServerEnv } from "@/lib/env.server";
import type { AuthPort, AuthSessionData, AuthUser } from "./session.server";

/**
 * Neon Auth (Better Auth) adapter for `AuthPort`.
 *
 * Neon Auth does NOT accept its session token as a Bearer credential (the bearer mode is off: `get-session` answers
 * `null`). It identifies a session by the SIGNED cookie `__Secure-neon-auth.session_token`. The application keeps that
 * signed value in its own httpOnly cookie (the "access token" of `AuthPort`) and replays it to Neon Auth as a `Cookie`
 * header on every verification. The value is never sent to the browser as anything but the app's own httpOnly cookie.
 *
 * Neon Auth also rejects server-side calls without a valid `Origin` ("Missing or null Origin"). The origin must be one
 * of the project's trusted origins: set APP_ORIGIN to the public URL of the deployment (localhost for development).
 */
const NEON_SESSION_COOKIE = "__Secure-neon-auth.session_token";
const DEFAULT_SESSION_SECONDS = 3600;
const REQUEST_TIMEOUT_MS = 15_000;

function mapUser(raw: Record<string, unknown> | null | undefined): AuthUser | null {
  if (!raw || typeof raw.id !== "string") return null;
  return {
    id: raw.id,
    email: typeof raw.email === "string" ? raw.email : undefined,
    email_confirmed_at: raw.emailVerified === true ? new Date().toISOString() : undefined,
    user_metadata: typeof raw.name === "string" ? { full_name: raw.name } : null,
  };
}

function secondsUntil(expiresAt: unknown): number {
  if (typeof expiresAt !== "string" && !(expiresAt instanceof Date)) return DEFAULT_SESSION_SECONDS;
  const ms = new Date(expiresAt).getTime() - Date.now();
  return Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : DEFAULT_SESSION_SECONDS;
}

/** The signed session value out of the `Set-Cookie` headers of a sign-in response. */
function sessionCookieValue(headers: Headers): string | undefined {
  for (const line of headers.getSetCookie()) {
    const pair = line.split(";")[0] ?? "";
    const eq = pair.indexOf("=");
    if (eq > 0 && pair.slice(0, eq).trim() === NEON_SESSION_COOKIE) return pair.slice(eq + 1).trim();
  }
  return undefined;
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** A stateless Neon Auth client for server use that satisfies `AuthPort`. */
export function createAuthClient(): AuthPort {
  const env = getServerEnv();
  const base = env.AUTH_API_URL.replace(/\/+$/, "");
  const origin = env.APP_ORIGIN ?? "http://localhost:3000";

  function call(path: string, init: { method?: string; cookie?: string; body?: unknown }): Promise<Response> {
    const headers: Record<string, string> = { Origin: origin, Accept: "application/json" };
    if (init.cookie !== undefined) headers.Cookie = `${NEON_SESSION_COOKIE}=${init.cookie}`;
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    return fetch(`${base}${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      cache: "no-store",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }

  async function getSession(cookie: string) {
    const res = await call("/get-session", { cookie });
    if (!res.ok) return { error: { status: res.status }, user: null, expiresAt: undefined };
    const body = (await readJson(res)) as {
      session?: { expiresAt?: string } | null;
      user?: Record<string, unknown> | null;
    } | null;
    const user = mapUser(body?.user);
    if (!body?.session || !user) return { error: { status: 401 }, user: null, expiresAt: undefined };
    return { error: null, user, expiresAt: body.session.expiresAt };
  }

  return {
    async getUser(cookie: string) {
      try {
        const s = await getSession(cookie);
        if (s.error || !s.user) return { data: { user: null }, error: s.error ?? { status: 401 } };
        return { data: { user: s.user }, error: null };
      } catch (error) {
        return { data: { user: null }, error };
      }
    },

    async signInWithPassword({ email, password }) {
      try {
        const res = await call("/sign-in/email", { method: "POST", body: { email, password } });
        if (!res.ok) return { data: { session: null }, error: { status: res.status } };
        const cookie = sessionCookieValue(res.headers);
        if (!cookie) return { data: { session: null }, error: { status: 502 } };
        const s = await getSession(cookie);
        const session: AuthSessionData = {
          access_token: cookie,
          refresh_token: cookie,
          expires_in: secondsUntil(s.expiresAt),
        };
        return { data: { session }, error: null };
      } catch (error) {
        return { data: { session: null }, error };
      }
    },

    async refreshSession({ refresh_token }) {
      try {
        const s = await getSession(refresh_token);
        if (s.error || !s.user) return { data: { session: null }, error: s.error ?? { status: 401 } };
        const session: AuthSessionData = {
          access_token: refresh_token,
          refresh_token,
          expires_in: secondsUntil(s.expiresAt),
        };
        return { data: { session }, error: null };
      } catch (error) {
        return { data: { session: null }, error };
      }
    },

    admin: {
      async signOut(cookie: string) {
        try {
          const res = await call("/sign-out", { method: "POST", cookie, body: {} });
          return { error: res.ok ? null : { status: res.status } };
        } catch (error) {
          return { error };
        }
      },
    },
  };
}
