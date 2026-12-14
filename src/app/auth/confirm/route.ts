import { verifyEmailLink } from "../flows.server";
import { flowDeps, storeRecoverySession } from "../next-flows.server";

/**
 * `GET /auth/confirm?token_hash=...&type=signup|recovery` (D-062): the target of the links in the Auth e-mails (templates
 * in docs/runbooks/auth-email-templates). The token HASH is verified here, on the server, with the Auth server; no token
 * ever travels in a URL fragment, a log line or a response body.
 *
 *   signup    -> the address is confirmed; nobody is signed in; redirect to /login?confirmed=1
 *   recovery  -> the session cookies are written (httpOnly) and the person goes to /reset-password
 *   anything else (malformed, unknown, expired, already used) -> /login?link=invalid, one generic outcome
 *
 * Redirect targets are FIXED strings: no `next` or other URL is ever taken from the request (no open redirect). The input
 * carries no company or tenant id and resolves nothing but the Auth server's own token (docs/tenant-input-reviews.md).
 */
const HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } as const;

function see(location: string): Response {
  // A relative Location, so the host is never derived from request headers.
  return new Response(null, { status: 303, headers: { ...HEADERS, Location: location } });
}

export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const outcome = await verifyEmailLink(flowDeps(), { tokenHash: params.get("token_hash"), type: params.get("type") });
  if (!outcome.ok) return see("/login?link=invalid");
  if (outcome.purpose === "signup") return see("/login?confirmed=1");
  await storeRecoverySession(outcome.tokens);
  return see("/reset-password");
}
