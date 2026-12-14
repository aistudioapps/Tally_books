import "server-only";
import { getServerEnv } from "@/lib/env.server";
import { logger } from "@/lib/logger.server";
import { createMailer, type Mailer, type MailMessage, type SendMailResult, type SendOptions } from "./transport";
import { isPlainEmailAddress } from "./validate";

/**
 * Outgoing e-mail (D-062). Provider-neutral: any SMTP relay (a free tier is enough). The Admin pages and the alert
 * module code against THIS interface; the SMTP sender behind it is in ./transport.ts. Nothing here puts a password,
 * a token, an address or a message body into a log line (event name, short message id and a failure class only).
 */
export interface MailStatus {
  /** True when an SMTP host and sender address are configured and valid. */
  readonly configured: boolean;
  /** The SMTP host (never credentials), or null. */
  readonly host: string | null;
  /** The sender address in use, or null. */
  readonly from: string | null;
  /** Where administrator alerts are sent, or null when none is configured. */
  readonly alertRecipient: string | null;
}

export type SendTestResult = { ok: true } | { ok: false; reason: "not_configured" | "failed" };

export type { MailFailureReason, MailMessage, SendMailResult, SendOptions } from "./transport";
export { singleLine } from "./validate";

const log = logger.child({ module: "mail" });

interface MailSettings {
  readonly host: string;
  readonly from: string;
  readonly alertRecipient: string | null;
  readonly mailer: Mailer;
}

let cached: { readonly env: object; readonly settings: MailSettings } | undefined;

/** The configured relay, or null. Never throws: an unreadable environment means "not configured". */
function settings(): MailSettings | null {
  try {
    const env = getServerEnv();
    if (env.SMTP_HOST === undefined || env.MAIL_FROM === undefined) return null;
    // Rebuilt only when the (validated, memoised) environment object changes, i.e. never in production.
    if (cached?.env === env) return cached.settings;
    const next: MailSettings = {
      host: env.SMTP_HOST,
      from: env.MAIL_FROM,
      alertRecipient: env.ADMIN_ALERT_EMAIL ?? null,
      mailer: createMailer(
        {
          host: env.SMTP_HOST,
          port: env.SMTP_PORT,
          secure: env.SMTP_SECURE,
          user: env.SMTP_USER,
          password: env.SMTP_PASSWORD,
          from: env.MAIL_FROM,
          production: env.NODE_ENV === "production",
        },
        log,
      ),
    };
    cached = { env, settings: next };
    return next;
  } catch {
    return null;
  }
}

export function getMailStatus(): MailStatus {
  const s = settings();
  if (s) return { configured: true, host: s.host, from: s.from, alertRecipient: s.alertRecipient };
  let alertRecipient: string | null = null;
  try {
    alertRecipient = getServerEnv().ADMIN_ALERT_EMAIL ?? null;
  } catch {
    alertRecipient = null;
  }
  return { configured: false, host: null, from: null, alertRecipient };
}

/** Send one plain-text message. Never throws; `reason` says why not (`not_configured`, `invalid`, `auth`, ...). */
export async function sendMail(message: MailMessage, options?: SendOptions): Promise<SendMailResult> {
  const s = settings();
  if (!s) return { ok: false, reason: "not_configured", mailId: "none" };
  return s.mailer.send(message, options);
}

/** Send a one-line test message to `to` (used by the platform administrator's Mail panel). Never throws. */
export async function sendTestEmail(to: string): Promise<SendTestResult> {
  if (!settings()) return { ok: false, reason: "not_configured" };
  if (typeof to !== "string" || !isPlainEmailAddress(to.trim())) return { ok: false, reason: "failed" };
  const result = await sendMail({
    to: to.trim(),
    subject: "[Khata Grid] E-mail test",
    text: [
      "This is a test message from Khata Grid.",
      "",
      "If you can read it, outgoing e-mail through the configured relay works.",
      "No action is needed.",
    ].join("\n"),
  });
  return result.ok ? { ok: true } : { ok: false, reason: "failed" };
}
