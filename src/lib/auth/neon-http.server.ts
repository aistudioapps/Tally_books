import "server-only";

/**
 * The HTTP layer shared by every Neon Auth (Better Auth) call of this application.
 *
 * Neon Auth identifies a session by the SIGNED cookie `__Secure-neon-auth.session_token`; the bearer mode is off. The
 * application keeps that signed value in its own httpOnly cookie and replays it as a `Cookie` header here. Neon Auth also
 * rejects server-side calls without a valid `Origin` ("Missing or null Origin"): it must be one of the project's trusted
 * origins, so it comes from APP_ORIGIN (localhost for development).
 */
export const NEON_SESSION_COOKIE = "__Secure-neon-auth.session_token";
export const NEON_REQUEST_TIMEOUT_MS = 15_000;

/** Whether `AUTH_API_URL` points at Neon Auth (`https://<endpoint>.neonauth.<region>.aws.neon.tech/<db>/auth`). */
export function isNeonAuthUrl(url: string): boolean {
  try {
    return new URL(url).hostname.split(".").includes("neonauth");
  } catch {
    return false;
  }
}

export interface NeonHttpConfig {
  /** AUTH_API_URL. */
  baseUrl: string;
  /** APP_ORIGIN, or undefined for the localhost default. */
  origin?: string | undefined;
  fetchImpl?: typeof fetch;
}

export interface NeonCallInit {
  method?: string;
  /** The signed session value to replay, if the call acts for a signed-in user. */
  cookie?: string;
  body?: unknown;
}

export function createNeonHttp(config: NeonHttpConfig) {
  const doFetch = config.fetchImpl ?? fetch;
  const base = config.baseUrl.replace(/\/+$/, "");
  const origin = config.origin ?? "http://localhost:3000";

  return {
    call(path: string, init: NeonCallInit = {}): Promise<Response> {
      const headers: Record<string, string> = { Origin: origin, Accept: "application/json" };
      if (init.cookie !== undefined) headers.Cookie = `${NEON_SESSION_COOKIE}=${init.cookie}`;
      if (init.body !== undefined) headers["Content-Type"] = "application/json";
      return doFetch(`${base}${path}`, {
        method: init.method ?? "GET",
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(NEON_REQUEST_TIMEOUT_MS),
      });
    },
  };
}

export type NeonHttp = ReturnType<typeof createNeonHttp>;

/** The signed session value out of the `Set-Cookie` headers of a sign-in response. */
export function sessionCookieValue(headers: Headers): string | undefined {
  for (const line of headers.getSetCookie()) {
    const pair = line.split(";")[0] ?? "";
    const eq = pair.indexOf("=");
    if (eq > 0 && pair.slice(0, eq).trim() === NEON_SESSION_COOKIE) return pair.slice(eq + 1).trim();
  }
  return undefined;
}

export async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}
