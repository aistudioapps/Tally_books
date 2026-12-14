import { after } from "next/server";
import { healthResponse } from "./health";

/**
 * Liveness probe. Deliberately trivial: it reads no environment variables, touches no database
 * or secret, and returns a fixed body so it can never leak configuration, versions or data.
 *
 * Route Handlers are not cached by default in this Next.js version (docs: "Route Handlers >
 * Caching"); the explicit `no-store` header also stops any intermediary cache from keeping it.
 *
 * A failing check answers 503 and alerts the administrator after the response (D-062; see ./health.ts). The alert module
 * is imported only on that path, so the healthy path loads nothing extra.
 */
export function GET(): Response {
  return healthResponse({
    onFailure: () => {
      const alert = async () => {
        const { notifyAdmin } = await import("@/lib/alerts");
        await notifyAdmin({ kind: "health_check_failed", detail: { route: "/api/health" } });
      };
      try {
        after(alert);
      } catch {
        void alert().catch(() => undefined);
      }
    },
  });
}
