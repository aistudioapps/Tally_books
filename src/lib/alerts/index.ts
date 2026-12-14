import "server-only";
import { after } from "next/server";
import { getServerEnv } from "@/lib/env.server";
import { logger } from "@/lib/logger.server";
import { getMailStatus, sendMail } from "@/lib/mail";
import { createAlerts, type AlertDeps } from "./alerts";

/**
 * Administrator alerts (D-062): "tell the administrator when something fails". Best effort, never throws, never blocks
 * the caller, and the payload carries NO personal or financial data (no e-mail addresses of users, no amounts, no
 * tokens, no passwords, no error message text): only the kind, a few safe scalar facts and the time.
 *
 * Always logs a structured event; e-mails `ADMIN_ALERT_EMAIL` (default: the first platform administrator) when mail is
 * configured; throttles repeats of one kind + route. Details and tests: ./alerts.ts, ./alerts.test.ts.
 */
export type AlertKind =
  | "server_error"
  | "invitation_delivery_failed"
  | "admin_account_created"
  | "admin_password_reset"
  | "admin_sign_in"
  | "health_check_failed"
  | "mail_test";

export interface AdminAlert {
  readonly kind: AlertKind;
  /** Safe scalar facts only (ids, counts, route paths without query strings, error class names). */
  readonly detail?: Readonly<Record<string, string | number | boolean>>;
}

const log = logger.child({ module: "alerts" });

const deps: AlertDeps = {
  now: () => new Date(),
  environment: () => {
    try {
      return getServerEnv().NODE_ENV;
    } catch {
      return "unknown";
    }
  },
  recipient: () => {
    const status = getMailStatus();
    return status.configured ? status.alertRecipient : null;
  },
  send: (message, options) => sendMail(message, options),
  log,
  async defer(work) {
    // After the response whenever Next.js allows it (on Vercel the platform keeps the function alive for it); outside a
    // request scope (`after` throws there) the work runs now, and the send timeout bounds how long that can take.
    try {
      after(work);
      return;
    } catch {
      // not in a request scope
    }
    await work();
  },
};

const alerts = createAlerts(deps);

export async function notifyAdmin(alert: AdminAlert): Promise<void> {
  await alerts.notifyAdmin(alert);
}

/** For tests only: forget the throttle state. */
export function resetAlertsForTests(): void {
  alerts.reset();
}
