/**
 * The health response, with a failure path (D-062): when the check throws, the answer is `503 {"status":"error"}` and
 * the administrator is alerted (`health_check_failed`, throttled). The success contract is unchanged: HTTP 200, the
 * fixed body `{"status":"ok"}`, `no-store`; nothing else is ever exposed.
 *
 * The probe is deliberately EMPTY today (liveness only: a monitor polls this every minute, so it must not touch the
 * database or the Auth server). If a deeper check is ever wanted, put it in `probe`; a throw becomes the failure path.
 */
export interface HealthDeps {
  /** Throws when the application is not healthy. */
  readonly probe?: () => void;
  /** Called once per failed check. Must not throw. */
  readonly onFailure: () => void;
}

const HEADERS = { "Cache-Control": "no-store" } as const;

export function healthResponse(deps: HealthDeps): Response {
  try {
    deps.probe?.();
    return Response.json({ status: "ok" }, { headers: HEADERS });
  } catch {
    try {
      deps.onFailure();
    } catch {
      // the alert is best effort; the answer is the same
    }
    return Response.json({ status: "error" }, { status: 503, headers: HEADERS });
  }
}
