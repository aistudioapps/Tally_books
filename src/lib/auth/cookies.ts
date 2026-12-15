/**
 * Session cookie names, options and token-expiry helpers (D-034). Pure: no I/O, no framework imports.
 *
 * Two httpOnly cookies hold the Auth tokens; the browser's JavaScript can never read them. In production the
 * `__Host-` prefix makes browsers require `Secure`, `Path=/` and no `Domain`, so a sibling subdomain cannot
 * plant or overwrite them.
 */
export const REFRESH_COOKIE_MAX_AGE_SECONDS = 14 * 24 * 60 * 60;
/** Refresh when the access token has less than this many seconds left. */
export const REFRESH_SKEW_SECONDS = 60;

export interface CookieNames {
  readonly access: string;
  readonly refresh: string;
  /** The signed "this session passed two-step verification" token (application-held TOTP, Neon Auth). */
  readonly assurance: string;
}

export function cookieNames(isProduction: boolean): CookieNames {
  return isProduction
    ? { access: "__Host-kg_at", refresh: "__Host-kg_rt", assurance: "__Host-kg_aal" }
    : { access: "kg_at", refresh: "kg_rt", assurance: "kg_aal" };
}

export interface SessionCookieOptions {
  readonly httpOnly: true;
  readonly secure: boolean;
  readonly sameSite: "lax";
  readonly path: "/";
  readonly maxAge: number;
  /** Only on expired (clearing) cookies, see `expiredCookieOptions`. */
  readonly expires?: Date;
}

export function sessionCookieOptions(isProduction: boolean, maxAgeSeconds: number): SessionCookieOptions {
  return {
    httpOnly: true,
    secure: isProduction,
    sameSite: "lax",
    path: "/",
    maxAge: Math.max(0, Math.floor(maxAgeSeconds)),
  };
}

/**
 * Options that EXPIRE a session cookie: the full attribute set (a `__Host-` cookie is only accepted with
 * `Secure; Path=/`, so a bare delete is ignored) plus BOTH `Max-Age=0` and an epoch `Expires`. The `Expires` is not
 * redundancy: when a response from the proxy is followed by a redirect, Next.js re-parses the proxy's Set-Cookie and
 * drops falsy attributes, so `Max-Age=0` alone is lost and the browser keeps an empty session cookie (found by the
 * E2E suite). A Date object survives that round trip.
 */
export function expiredCookieOptions(isProduction: boolean): SessionCookieOptions {
  return { ...sessionCookieOptions(isProduction, 0), expires: new Date(0) };
}

/**
 * The `exp` claim of a JWT, read WITHOUT verifying the signature. It is only ever a scheduling hint ("is it
 * time to refresh?"); authentication is always `getUser()`. Returns null for anything that is not a JWT with a
 * numeric exp. Never throws.
 */
export function unverifiedExpiry(jwt: string | undefined): number | null {
  if (!jwt) return null;
  const parts = jwt.split(".");
  if (parts.length !== 3 || parts[1] === undefined) return null;
  try {
    const json = Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    const exp = (JSON.parse(json) as { exp?: unknown }).exp;
    return typeof exp === "number" && Number.isFinite(exp) ? exp : null;
  } catch {
    return null;
  }
}

/** Should the proxy try to refresh? Only when there IS a refresh token and the access token is missing/stale. */
export function shouldRefresh(
  accessToken: string | undefined,
  refreshToken: string | undefined,
  nowSeconds: number,
): boolean {
  if (!refreshToken) return false;
  const exp = unverifiedExpiry(accessToken);
  return exp === null || exp - nowSeconds < REFRESH_SKEW_SECONDS;
}

/** Seconds of life left on an access token, used for its cookie's Max-Age (0 when unknown/expired). */
export function accessMaxAge(expiresInSeconds: number | undefined): number {
  return typeof expiresInSeconds === "number" && expiresInSeconds > 0 ? expiresInSeconds : 0;
}
