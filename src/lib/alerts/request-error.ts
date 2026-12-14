import type { AdminAlert } from "./index";

/**
 * Which server errors are worth an administrator alert (D-062), and what may be said about them. Pure.
 *
 * NOT failures (no alert): Next.js control flow that travels as an error: `redirect()`, `notFound()`, `unauthorized()`,
 * `forbidden()`, dynamic-rendering bail-outs, and this application's own "access refused" errors, which the pages turn
 * into a redirect or a 404 (a mistyped link is not an outage).
 *
 * What an alert may say: the route PATTERN (`/companies/[companyId]/reports`, no ids, no query string), the route type
 * (`render`, `route`, `action`, `proxy`), the error CLASS name and Next.js's opaque `digest` (to find the full error
 * in the host log). Never the error message, the stack, the request body, headers or cookies.
 */
const CONTROL_FLOW_DIGEST_PREFIXES = new Set([
  "NEXT_REDIRECT",
  "NEXT_HTTP_ERROR_FALLBACK", // notFound(), forbidden(), unauthorized(): NEXT_HTTP_ERROR_FALLBACK;404 | 403 | 401
  "NEXT_NOT_FOUND",
  "NEXT_UNAUTHORIZED",
  "NEXT_FORBIDDEN",
  "DYNAMIC_SERVER_USAGE",
  "BAILOUT_TO_CLIENT_SIDE_RENDERING",
  "NEXT_PRERENDER_INTERRUPTED",
  "HANGING_PROMISE_REJECTION",
]);
const ACCESS_ERROR_NAMES = new Set(["UnauthenticatedError", "TenantAccessError", "PasswordChangeRequiredError"]);

export interface RequestErrorInfo {
  readonly path?: unknown;
}
export interface RequestErrorContext {
  readonly routePath?: unknown;
  readonly routeType?: unknown;
}

function digestOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("digest" in error)) return undefined;
  const digest = (error as { digest?: unknown }).digest;
  return typeof digest === "string" && digest.length > 0 ? digest : undefined;
}

/** True when the error is control flow or an access refusal rather than a failure. */
export function isControlFlowError(error: unknown): boolean {
  const digest = digestOf(error);
  if (digest !== undefined && CONTROL_FLOW_DIGEST_PREFIXES.has(digest.split(";")[0] ?? "")) return true;
  const name = typeof error === "object" && error !== null ? (error as { name?: unknown }).name : undefined;
  return typeof name === "string" && ACCESS_ERROR_NAMES.has(name);
}

function route(request: RequestErrorInfo, context: RequestErrorContext): string {
  const pattern = typeof context.routePath === "string" ? context.routePath : "";
  const path = typeof request.path === "string" ? request.path : "";
  const chosen = pattern !== "" ? pattern : (path.split(/[?#]/)[0] ?? "");
  return chosen.length > 0 && chosen.length <= 200 ? chosen : "unknown";
}

function errorName(error: unknown): string {
  const name = typeof error === "object" && error !== null ? (error as { name?: unknown }).name : undefined;
  return typeof name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,59}$/.test(name) ? name : "Error";
}

function routeType(context: RequestErrorContext): string {
  const value = context.routeType;
  return typeof value === "string" && /^[a-z]{1,20}$/.test(value) ? value : "unknown";
}

/** The alert for this error, or null when it is not a failure. */
export function describeRequestError(
  error: unknown,
  request: RequestErrorInfo,
  context: RequestErrorContext,
): AdminAlert | null {
  if (isControlFlowError(error)) return null;
  const digest = digestOf(error);
  const safeDigest = digest !== undefined && /^[A-Za-z0-9_;:.-]{1,64}$/.test(digest) ? digest : undefined;
  return {
    kind: "server_error",
    detail: {
      route: route(request, context),
      routeType: routeType(context),
      errorName: errorName(error),
      ...(safeDigest !== undefined ? { digest: safeDigest } : {}),
    },
  };
}
