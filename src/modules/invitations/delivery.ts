import "server-only";
import type { InvitationDeliverySetting } from "@/lib/env/schema";
import { notifyAdmin, type AdminAlert } from "@/lib/alerts";
import { logger } from "@/lib/logger.server";
import { sendMail, singleLine, type MailMessage, type SendMailResult } from "@/lib/mail";

/**
 * Invitation delivery behind a provider abstraction (D-039, D-018, D-062). Three implementations:
 *
 *   disabled  (default) sends nothing and says so; the inviter is shown the one-time link instead;
 *   capture   an in-memory outbox for tests; refused by the environment schema in production;
 *   smtp      e-mail through the configured SMTP relay (any provider; the owner chooses and signs up, D-062).
 *
 * The message carries the link, so an adapter must never log it; the logger redacts it anyway (logging tests).
 */
export interface InvitationMessage {
  /** Recipient, as stored (lower-case). */
  to: string;
  companyName: string;
  roleName: string;
  inviterName: string | null;
  /** The one-time accept link. A SECRET until used or expired. */
  link: string;
  expiresAt: Date;
  /** The invitation's id (not secret). Used only for the failure log line and the administrator alert. */
  invitationId?: string;
}

export type DeliveryResult = { delivered: true } | { delivered: false; reason: "disabled" | "failed" };

export interface InvitationDelivery {
  readonly id: InvitationDeliverySetting;
  deliver(message: InvitationMessage): Promise<DeliveryResult>;
}

export const disabledDelivery: InvitationDelivery = {
  id: "disabled",
  async deliver() {
    return { delivered: false, reason: "disabled" };
  },
};

/** Test outbox. Holds messages in memory only. */
export class CaptureDelivery implements InvitationDelivery {
  readonly id = "capture" as const;
  readonly outbox: InvitationMessage[] = [];
  async deliver(message: InvitationMessage): Promise<DeliveryResult> {
    this.outbox.push(message);
    return { delivered: true };
  }
}

export interface SmtpDeliveryDeps {
  send(message: MailMessage): Promise<SendMailResult>;
  notify(alert: AdminAlert): Promise<void>;
  log: { warn(msg: string, fields?: Readonly<Record<string, unknown>>): void };
}

function utcMinute(date: Date): string {
  return Number.isNaN(date.getTime()) ? "a later date" : `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** The plain-text invitation. Untrusted names are flattened to one line first (no header or layout games). */
export function invitationEmail(message: InvitationMessage): { subject: string; text: string } {
  const company = singleLine(message.companyName, 80) || "a company";
  const role = singleLine(message.roleName, 60) || "a member";
  const inviter = singleLine(message.inviterName, 80) || "A colleague";
  return {
    subject: `Invitation to join ${company} on Khata Grid`,
    text: [
      "Hello,",
      "",
      `${inviter} has invited you to join ${company} on Khata Grid as ${role}.`,
      "",
      "To accept, open this link and sign in with this e-mail address:",
      message.link,
      "",
      `The link works once and expires on ${utcMinute(message.expiresAt)}. Anyone who has it can try to use it, so please do not forward this message.`,
      "You need a Khata Grid account for this e-mail address. If you do not have one yet, ask the person who invited you.",
      "",
      "If you were not expecting this invitation, ignore this message: nothing happens until the link is used.",
    ].join("\n"),
  };
}

/**
 * E-mail through the SMTP relay (D-062). On ANY failure the invitation still exists and the inviter is shown the link
 * (`delivered: false`, today's behaviour for a disabled delivery), the failure is logged WITHOUT the link, the address or
 * the server's reply, and the administrator is alerted (`invitation_delivery_failed`, invitation id only). Never throws.
 */
export class SmtpDelivery implements InvitationDelivery {
  readonly id = "smtp" as const;
  private readonly deps: SmtpDeliveryDeps;

  constructor(deps?: SmtpDeliveryDeps) {
    this.deps = deps ?? {
      send: (message) => sendMail(message),
      notify: notifyAdmin,
      log: logger.child({ module: "invitations" }),
    };
  }

  async deliver(message: InvitationMessage): Promise<DeliveryResult> {
    // A path-only link cannot be e-mailed: it needs APP_ORIGIN (the link is never built from request headers).
    let reason: string | null = /^https?:\/\//.test(message.link) ? null : "no_origin";
    if (reason === null) {
      try {
        const { subject, text } = invitationEmail(message);
        const result = await this.deps.send({ to: message.to, subject, text });
        if (result.ok) return { delivered: true };
        if (result.reason === "not_configured") return { delivered: false, reason: "disabled" };
        reason = result.reason;
      } catch {
        reason = "failed";
      }
    }
    // Class of failure only: never the link, the address, or the server's words.
    this.deps.log.warn("invitations.delivery_failed", { invitationId: message.invitationId ?? "unknown", reason });
    try {
      await this.deps.notify({
        kind: "invitation_delivery_failed",
        detail: message.invitationId ? { invitationId: message.invitationId } : {},
      });
    } catch {
      // best effort
    }
    return { delivered: false, reason: "failed" };
  }
}

/** Build the configured delivery. Unknown values cannot reach here (the environment schema rejects them); the
 *  default branch fails closed to `disabled` anyway. */
export function createDelivery(setting: InvitationDeliverySetting, nodeEnv: string): InvitationDelivery {
  if (setting === "capture" && nodeEnv !== "production") return new CaptureDelivery();
  if (setting === "smtp") return new SmtpDelivery();
  return disabledDelivery;
}
