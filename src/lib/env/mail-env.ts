/**
 * Mail-related environment rules (D-062), kept apart from `schema.ts` so that file stays small. Pure, no I/O.
 *
 *  - `SMTP_HOST` set  =>  `MAIL_FROM` required.
 *  - `SMTP_USER` and `SMTP_PASSWORD` both or neither.
 *  - `INVITATION_DELIVERY=smtp`  =>  SMTP configured and, in production, `APP_ORIGIN` present (https is checked by the
 *    caller's existing rule).
 *  - production never uses a developer-machine relay (the local mail sink is for development and test only).
 *  - TLS is a property of the SEND (see `src/lib/mail/transport.ts`): in production the connection is implicit TLS or
 *    STARTTLS is required, never plaintext.
 *
 * Errors name the variable and the problem only; a value is never part of one (a password pasted into the wrong
 * variable is common).
 */
import { isLocalOnlySmtpHost, isPlainEmailAddress, isSmtpHost, hasControlCharacter } from "../mail/validate";

export { isPlainEmailAddress, isSmtpHost };

export interface MailEnvIssue {
  readonly name: string;
  readonly problem: "missing" | "invalid";
}

export const DEFAULT_SMTP_PORT = 587;

/** A credential value: non-empty, bounded, no control characters (no CR/LF smuggled into the SMTP dialogue). */
export function isSmtpCredential(value: string, maxLength: number): boolean {
  return value.length > 0 && value.length <= maxLength && !hasControlCharacter(value);
}

/** `1`..`65535` as an integer; the string form is already restricted to digits by the schema. */
export function parseSmtpPort(value: string | undefined): number | null {
  if (value === undefined) return DEFAULT_SMTP_PORT;
  const port = Number.parseInt(value, 10);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

/**
 * The first entry of `PLATFORM_ADMIN_EMAILS` (a comma-separated list owned by the admin-accounts workstream), read
 * tolerantly from the raw source: the default recipient of administrator alerts. `undefined` when the variable is
 * absent or its first entry is not a plain address (that variable has its own validation; this must never throw).
 */
export function firstPlatformAdminEmail(source: Readonly<Record<string, string | undefined>>): string | undefined {
  const raw = source.PLATFORM_ADMIN_EMAILS;
  if (raw === undefined) return undefined;
  const first = raw.split(",")[0]?.trim().toLowerCase();
  return first !== undefined && isPlainEmailAddress(first) ? first : undefined;
}

export interface MailEnvInput {
  readonly NODE_ENV: "development" | "test" | "production";
  readonly SMTP_HOST?: string | undefined;
  readonly SMTP_PORT?: string | undefined;
  readonly SMTP_USER?: string | undefined;
  readonly SMTP_PASSWORD?: string | undefined;
  readonly MAIL_FROM?: string | undefined;
  readonly INVITATION_DELIVERY?: string | undefined;
  readonly APP_ORIGIN?: string | undefined;
}

/** Cross-variable rules that a per-field schema cannot express. */
export function checkMailEnv(d: MailEnvInput): MailEnvIssue[] {
  const issues: MailEnvIssue[] = [];
  const add = (name: string, problem: MailEnvIssue["problem"]) => {
    if (!issues.some((i) => i.name === name && i.problem === problem)) issues.push({ name, problem });
  };
  if (parseSmtpPort(d.SMTP_PORT) === null) add("SMTP_PORT", "invalid");
  if (d.SMTP_HOST !== undefined && d.MAIL_FROM === undefined) add("MAIL_FROM", "missing");
  if (d.SMTP_USER !== undefined && d.SMTP_PASSWORD === undefined) add("SMTP_PASSWORD", "missing");
  if (d.SMTP_PASSWORD !== undefined && d.SMTP_USER === undefined) add("SMTP_USER", "missing");
  if (d.INVITATION_DELIVERY === "smtp") {
    if (d.SMTP_HOST === undefined) add("SMTP_HOST", "missing");
    if (d.NODE_ENV === "production" && d.APP_ORIGIN === undefined) add("APP_ORIGIN", "missing");
  }
  if (d.NODE_ENV === "production" && d.SMTP_HOST !== undefined && isLocalOnlySmtpHost(d.SMTP_HOST)) {
    add("SMTP_HOST", "invalid"); // the local mail sink / a private address is for development and test only
  }
  return issues;
}
