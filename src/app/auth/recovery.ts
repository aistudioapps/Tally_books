/**
 * Proof that a session came from an e-mailed link (D-062). Pure.
 *
 * A one-time e-mail link (sign-up confirmation, password recovery) gives the Auth server a session whose `amr`
 * (authentication methods reference) claim lists `{ "method": "otp", "timestamp": <unix seconds> }`. A password
 * sign-in lists `password`, a second step `totp`. `/reset-password` accepts ONLY a session with an `otp` entry from the
 * last 15 minutes: a stolen ordinary session cannot change the password without knowing it, and a recovery session
 * that was left open expires for this purpose.
 *
 * The token is NOT verified here: it is the caller's job to have asked the Auth server who owns it (`getUser`) first;
 * this only reads a claim from a token that is already known to be genuine, exactly as the session module reads `exp`.
 */
export const RECOVERY_WINDOW_SECONDS = 15 * 60;
/** A little clock skew between the Auth server and this server is tolerated (an entry stamped slightly ahead). */
const SKEW_SECONDS = 60;

function payloadOf(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split(".");
  if (parts.length !== 3 || parts[1] === undefined || parts[1].length > 8192) return null;
  try {
    const json = Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** True when the token carries an `otp` authentication entry stamped within the last `maxAgeSeconds`. Never throws. */
export function cameFromEmailLink(
  accessToken: string | undefined,
  nowSeconds: number,
  maxAgeSeconds: number = RECOVERY_WINDOW_SECONDS,
): boolean {
  if (!accessToken) return false;
  const amr = payloadOf(accessToken)?.amr;
  if (!Array.isArray(amr)) return false;
  return amr.some((entry) => {
    if (typeof entry !== "object" || entry === null) return false;
    const { method, timestamp } = entry as { method?: unknown; timestamp?: unknown };
    return (
      method === "otp" &&
      typeof timestamp === "number" &&
      Number.isFinite(timestamp) &&
      nowSeconds - timestamp <= maxAgeSeconds &&
      timestamp - nowSeconds <= SKEW_SECONDS
    );
  });
}
