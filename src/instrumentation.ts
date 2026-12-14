import type { Instrumentation } from "next";

/**
 * Runs once when a Next.js server instance starts and must finish before requests are served
 * (Next.js docs: "Instrumentation"). We use it to FAIL FAST on a bad configuration: an invalid or
 * incomplete environment stops the server at boot with a clear, secret-free message instead of
 * failing on the first request.
 */
export async function register(): Promise<void> {
  // instrumentation.ts only ever runs on the server and NEXT_RUNTIME is set by the framework (not a secret).
  // eslint-disable-next-line khata/require-server-only-for-server-apis -- framework flag, server-only file
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { getServerEnv } = await import("./lib/env.server");
    getServerEnv();
  }
}

/**
 * Next.js calls this for every server error it captures (Next.js docs: "instrumentation.js > onRequestError"). We tell
 * the platform administrator (D-062), on the Node.js runtime only, and only for real failures: `redirect()`, `notFound()`,
 * `unauthorized()`, `forbidden()` and our own access refusals travel as errors too and are filtered out. The alert carries
 * the route pattern, the route type, the error CLASS and Next.js's digest, never the message, stack, query or body.
 * Best effort: nothing in here can throw into the request.
 */
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  // The Node.js check is a literal block (not an early return) so the Edge build drops the dynamic imports entirely.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    try {
      const { describeRequestError } = await import("./lib/alerts/request-error");
      const alert = describeRequestError(error, request, context);
      if (alert !== null) {
        const { notifyAdmin } = await import("./lib/alerts");
        await notifyAdmin(alert);
      }
    } catch {
      // an alert must never become a second failure
    }
  }
};
