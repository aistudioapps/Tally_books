import { isSensitiveKey, scrubString } from "../logging/redact";
import type { AdminAlert, AlertKind } from "./index";

/**
 * Administrator alerts (D-062): "tell the administrator when something fails". The core is framework-free (every
 * collaborator is injected) so it is fully testable; `./index.ts` wires the real mail module and Next.js.
 *
 * Rules, each with a test (alerts.test.ts):
 *  - ALWAYS log a structured event; e-mail the recipient only when mail is configured;
 *  - the message carries NO personal or financial data and NO error text: the kind, the UTC time, the environment and
 *    a few safe scalar facts (ids, counts, route patterns, error class names). Detail keys that look sensitive are
 *    dropped, string values that look like an address are dropped, query strings are cut from routes;
 *  - best effort: never throws, never waits longer than a few seconds, must not delay a response (the e-mail is
 *    deferred, see `defer`);
 *  - repeats of the same kind + route are throttled to one e-mail per window (default 10 minutes per process);
 *    `admin_*` and `mail_test` alerts are never throttled (an administrator action is always worth one message).
 */
export interface AlertMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}

export interface AlertLog {
  info(msg: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(msg: string, fields?: Readonly<Record<string, unknown>>): void;
}

export interface AlertDeps {
  now(): Date;
  /** `development`, `test` or `production`. */
  environment(): string;
  /** The alert recipient when mail is configured, otherwise null (alerts are then log-only). */
  recipient(): string | null;
  send(message: AlertMessage, options: { timeoutMs: number }): Promise<{ readonly ok: boolean }>;
  log: AlertLog;
  /**
   * Run `work` after the response when the framework allows it, otherwise now. Resolves when the CALLER may continue:
   * immediately in the first case, when `work` has finished (bounded by the send timeout) in the second.
   */
  defer(work: () => Promise<void>): Promise<void>;
}

export interface AlertOptions {
  /** One e-mail per kind + route per window. Default 10 minutes. */
  readonly throttleMs?: number;
  /** The most one e-mail send may take. Default 5 seconds. */
  readonly sendTimeoutMs?: number;
  /** Upper bound on remembered kind + route pairs (memory). Default 500. */
  readonly maxTracked?: number;
}

export const DEFAULT_THROTTLE_MS = 10 * 60 * 1000;
export const DEFAULT_SEND_TIMEOUT_MS = 5_000;
const MAX_DETAIL_ENTRIES = 12;
const MAX_VALUE_LENGTH = 200;
const KEY = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
/** Keys that carry free text or personal data by nature, on top of the redaction module's sensitive words. */
const FORBIDDEN_KEYS = new Set(["message", "msg", "stack", "error", "errortext", "detail", "details", "body", "text"]);
const ROUTE_KEYS = new Set(["route", "path", "routepath"]);
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/g;

/** Alert kinds that are never throttled. */
export function isUnthrottled(kind: AlertKind): boolean {
  return kind.startsWith("admin_") || kind === "mail_test";
}

/** The facts that may be logged and e-mailed. Anything that is not a plain scalar with a plain name is dropped. */
export function safeDetail(detail: AdminAlert["detail"]): [string, string][] {
  const out: [string, string][] = [];
  if (!detail || typeof detail !== "object") return out;
  for (const [key, value] of Object.entries(detail)) {
    if (out.length >= MAX_DETAIL_ENTRIES) break;
    if (!KEY.test(key) || FORBIDDEN_KEYS.has(key.toLowerCase()) || isSensitiveKey(key)) continue;
    let text: string;
    if (typeof value === "boolean") text = value ? "true" : "false";
    else if (typeof value === "number") {
      if (!Number.isFinite(value)) continue;
      text = String(value);
    } else if (typeof value === "string") {
      text = value.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
      if (ROUTE_KEYS.has(key.toLowerCase())) text = (text.split(/[?#]/)[0] ?? "").trim();
      text = scrubString(text);
      if (text.includes("@")) text = "[omitted]"; // never an address, whatever the key
      if (text.length > MAX_VALUE_LENGTH) text = `${text.slice(0, MAX_VALUE_LENGTH)}...`;
    } else continue;
    out.push([key, text]);
  }
  return out;
}

/** Resolve with `work`, or reject after `ms`. The timer never keeps the process alive. */
async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("deadline")), ms);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function utcTime(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function formatAlertBody(args: {
  kind: AlertKind;
  time: Date;
  environment: string;
  detail: readonly (readonly [string, string])[];
  suppressed: number;
  throttleMs: number;
}): string {
  const lines = [
    "Khata Grid administrator alert",
    "",
    `Kind: ${args.kind}`,
    `Time (UTC): ${utcTime(args.time)}`,
    `Environment: ${args.environment}`,
    ...args.detail.map(([key, value]) => `${key}: ${value}`),
  ];
  if (args.suppressed > 0) {
    lines.push(
      "",
      `${args.suppressed} similar alert(s) since the last message were not e-mailed (limit: one per ${Math.round(args.throttleMs / 60_000)} minutes).`,
    );
  }
  lines.push(
    "",
    "Where to look: the application host log (on Vercel: the project's Logs), filtered by the route and digest above.",
    "On purpose, this message carries no personal or financial data and no error text.",
  );
  return lines.join("\n");
}

export function createAlerts(deps: AlertDeps, options: AlertOptions = {}) {
  const throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
  const sendTimeoutMs = options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
  const maxTracked = options.maxTracked ?? 500;
  const seen = new Map<string, { last: number; suppressed: number }>();

  function prune(now: number): void {
    if (seen.size <= maxTracked) return;
    for (const [key, entry] of seen) if (now - entry.last >= throttleMs) seen.delete(key);
    while (seen.size > maxTracked) {
      const oldest = seen.keys().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  }

  async function notifyAdmin(alert: AdminAlert): Promise<void> {
    try {
      const detail = safeDetail(alert.detail);
      const time = deps.now();
      const fields: Record<string, unknown> = { kind: alert.kind };
      for (const [key, value] of detail) fields[key] = value;
      // 1. Always log, whatever happens next.
      deps.log.warn("admin.alert", fields);

      // 2. E-mail only when mail is configured.
      const to = deps.recipient();
      if (!to) return;

      // 3. Throttle repeats of one kind on one route (never the administrator's own actions).
      let suppressed = 0;
      if (!isUnthrottled(alert.kind)) {
        const route = detail.find(([key]) => ROUTE_KEYS.has(key.toLowerCase()))?.[1] ?? "";
        const key = `${alert.kind}|${route}`;
        const now = time.getTime();
        const entry = seen.get(key);
        if (entry && now - entry.last < throttleMs) {
          entry.suppressed += 1;
          return;
        }
        suppressed = entry?.suppressed ?? 0;
        seen.delete(key); // re-insert at the end: Map order = age
        seen.set(key, { last: now, suppressed: 0 });
        prune(now);
      }

      // 4. Send after the response (or now, bounded), never throwing.
      const message: AlertMessage = {
        to,
        subject: `[Khata Grid] ${alert.kind}`,
        text: formatAlertBody({
          kind: alert.kind,
          time,
          environment: deps.environment(),
          detail,
          suppressed,
          throttleMs,
        }),
      };
      await deps.defer(async () => {
        try {
          // The mail module honours `timeoutMs`; the deadline here is the backstop for any sender that does not.
          const result = await withDeadline(deps.send(message, { timeoutMs: sendTimeoutMs }), sendTimeoutMs + 1_000);
          if (!result.ok) deps.log.warn("admin.alert.email_failed", { kind: alert.kind });
        } catch {
          deps.log.warn("admin.alert.email_failed", { kind: alert.kind });
        }
      });
    } catch {
      // An alert must never become a second failure.
    }
  }

  return {
    notifyAdmin,
    /** For tests: forget the throttle state. */
    reset(): void {
      seen.clear();
    },
  };
}
