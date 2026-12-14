import "server-only";
import { randomBytes } from "node:crypto";
import nodemailer from "nodemailer";
import type { SMTPTransportOptions } from "nodemailer";
import { MAX_SUBJECT_LENGTH, isPlainEmailAddress, isSafeBody, isSafeSubject } from "./validate";

/**
 * The SMTP sender (D-062): provider-neutral, plain text only, one connection per message.
 *
 * What it guarantees (each one has a test in transport.test.ts):
 *  - a recipient or subject with a control character (CR, LF, ...), a recipient that is not ONE plain address, an empty
 *    or oversized body: refused BEFORE anything is sent (no header injection, no second recipient);
 *  - plain text only (no HTML part), no attachments, no file or URL access from message content;
 *  - timeouts: connect 10 s, greeting 10 s, socket inactivity 15 s, and a hard overall cap on one send;
 *  - in production the connection is implicit TLS or STARTTLS is REQUIRED (never plaintext), certificate checked;
 *  - the log carries an event name, a short random message id and a failure CLASS, never an address, a body, a
 *    credential or the server's reply text. `send` never throws.
 */
export type MailFailureReason =
  | "not_configured"
  | "invalid" // refused locally: bad recipient, subject or body
  | "auth" // credentials rejected
  | "connection" // refused, reset, DNS failure
  | "tls" // TLS or STARTTLS could not be established (mandatory in production)
  | "timeout"
  | "rejected" // the server refused the sender or the recipient
  | "temporary" // 4xx reply: try again later
  | "permanent" // 5xx reply
  | "failed";

export type SendMailResult =
  | { readonly ok: true; readonly mailId: string }
  | { readonly ok: false; readonly reason: MailFailureReason; readonly mailId: string };

export interface MailMessage {
  /** ONE plain address. */
  readonly to: string;
  /** One line, no control characters. */
  readonly subject: string;
  /** Plain text. */
  readonly text: string;
}

export interface SendOptions {
  /** Hard cap on this send, in milliseconds (default: the mailer's `overallTimeoutMs`). Alerts use a short one. */
  readonly timeoutMs?: number;
}

export interface MailerConfig {
  readonly host: string;
  readonly port: number;
  /** true = implicit TLS from the first byte. */
  readonly secure: boolean;
  readonly user?: string;
  readonly password?: string;
  /** The sender address. The display name is fixed ("Khata Grid"). */
  readonly from: string;
  /** Production: TLS is mandatory and the certificate is verified. */
  readonly production: boolean;
  readonly connectionTimeoutMs?: number;
  readonly greetingTimeoutMs?: number;
  readonly socketTimeoutMs?: number;
  /** Cap on one whole send. Default 30 s. */
  readonly overallTimeoutMs?: number;
}

export interface MailLog {
  info(msg: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(msg: string, fields?: Readonly<Record<string, unknown>>): void;
}

export interface Mailer {
  send(message: MailMessage, options?: SendOptions): Promise<SendMailResult>;
}

export const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000;
export const DEFAULT_SOCKET_TIMEOUT_MS = 15_000;
export const DEFAULT_OVERALL_TIMEOUT_MS = 30_000;
const DISPLAY_NAME = "Khata Grid";

/** The nodemailer options for a configuration. Exported so the TLS policy can be asserted without a network. */
export function buildTransportOptions(config: MailerConfig): SMTPTransportOptions {
  const fromDomain = config.from.slice(config.from.indexOf("@") + 1);
  return {
    host: config.host,
    port: config.port,
    secure: config.secure,
    // Production: when the connection is not implicit TLS, STARTTLS is REQUIRED (the send fails rather than going plain).
    requireTLS: config.production && !config.secure,
    ignoreTLS: false,
    tls: config.production ? { rejectUnauthorized: true, minVersion: "TLSv1.2" } : undefined,
    auth:
      config.user !== undefined && config.password !== undefined
        ? { user: config.user, pass: config.password }
        : undefined,
    connectionTimeout: config.connectionTimeoutMs ?? DEFAULT_CONNECTION_TIMEOUT_MS,
    greetingTimeout: config.greetingTimeoutMs ?? DEFAULT_CONNECTION_TIMEOUT_MS,
    socketTimeout: config.socketTimeoutMs ?? DEFAULT_SOCKET_TIMEOUT_MS,
    // Our own sending domain as the EHLO name: never this machine's host name.
    name: fromDomain,
    logger: false,
    debug: false,
    disableFileAccess: true,
    disableUrlAccess: true,
  };
}

/** Map a nodemailer / socket error to a short, safe class. Looks at codes only, never at message text. */
export function classifyMailError(error: unknown): MailFailureReason {
  const e = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; responseCode?: unknown };
  const code = typeof e.code === "string" ? e.code : "";
  const reply = typeof e.responseCode === "number" ? e.responseCode : 0;
  if (code === "EAUTH" || code === "ENOAUTH") return "auth";
  if (code === "ETIMEDOUT") return "timeout";
  if (code === "ETLS" || code === "EREQUIRETLS") return "tls";
  if (code === "EENVELOPE") return reply >= 400 && reply < 500 ? "temporary" : "rejected";
  if (reply >= 400 && reply < 500) return "temporary";
  if (reply >= 500 && reply < 600) return "permanent";
  if (
    ["ECONNECTION", "ESOCKET", "EDNS", "EPROXY", "ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EHOSTUNREACH"].includes(
      code,
    )
  )
    return "connection";
  return "failed";
}

function timeoutError(): Error {
  return Object.assign(new Error("send timed out"), { code: "ETIMEDOUT" });
}

/** Resolve with `work`, or reject with an ETIMEDOUT error after `ms`. The timer never keeps the process alive. */
async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(timeoutError()), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function newMailId(): string {
  return randomBytes(6).toString("hex");
}

export function createMailer(config: MailerConfig, log: MailLog): Mailer {
  return {
    async send(message, options = {}) {
      const mailId = newMailId();
      try {
        if (
          typeof message?.to !== "string" ||
          !isPlainEmailAddress(message.to) ||
          !isSafeSubject(message.subject) ||
          message.subject.length > MAX_SUBJECT_LENGTH ||
          !isSafeBody(message.text)
        ) {
          log.warn("mail.refused", { mailId, reason: "invalid" });
          return { ok: false, reason: "invalid", mailId };
        }
        const transporter = nodemailer.createTransport(buildTransportOptions(config));
        try {
          const sending = transporter.sendMail({
            from: { name: DISPLAY_NAME, address: config.from },
            to: message.to,
            subject: message.subject,
            text: message.text,
            envelope: { from: config.from, to: [message.to] },
          });
          sending.catch(() => undefined); // a send that loses the race below must not become an unhandled rejection
          await withTimeout(sending, options.timeoutMs ?? config.overallTimeoutMs ?? DEFAULT_OVERALL_TIMEOUT_MS);
          log.info("mail.sent", { mailId });
          return { ok: true, mailId };
        } finally {
          transporter.close();
        }
      } catch (error) {
        const reason = classifyMailError(error);
        log.warn("mail.failed", { mailId, reason });
        return { ok: false, reason, mailId };
      }
    },
  };
}
