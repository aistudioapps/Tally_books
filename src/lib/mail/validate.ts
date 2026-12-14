/**
 * Pure checks for outgoing e-mail (D-062). No I/O, no framework imports, so the environment schema can use them.
 *
 * Header injection is refused, not "cleaned": an address or subject with a CR, LF or other control character is
 * rejected whole. Only plain ASCII addresses (`local@domain`, no display name, no quoting, no comma lists) are
 * accepted, because a recipient string is the one value that could add a second recipient or a header.
 */

const LOCAL_PART = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const DOMAIN_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
// C0 controls (CR, LF, NUL, ...), DEL, and the Unicode line/paragraph separators.
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;

export const MAX_ADDRESS_LENGTH = 254;
export const MAX_SUBJECT_LENGTH = 200;
export const MAX_BODY_LENGTH = 20_000;

/** True when `value` contains a control character (CR, LF, NUL, ...). */
export function hasControlCharacter(value: string): boolean {
  return CONTROL.test(value);
}

/** A plain ASCII e-mail address: one `@`, a dotted domain with a letter-only last label, nothing else. */
export function isPlainEmailAddress(value: string): boolean {
  if (typeof value !== "string" || value.length < 6 || value.length > MAX_ADDRESS_LENGTH) return false;
  const at = value.indexOf("@");
  if (at < 1 || at !== value.lastIndexOf("@")) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (local.length > 64 || !LOCAL_PART.test(local)) return false;
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  if (!labels.every((label) => DOMAIN_LABEL.test(label))) return false;
  return /^[A-Za-z]{2,63}$/.test(labels[labels.length - 1] ?? "");
}

/** A single-line subject: non-empty, no control characters (so no header can be smuggled in), bounded. */
export function isSafeSubject(value: string): boolean {
  return (
    typeof value === "string" && value.trim().length > 0 && value.length <= MAX_SUBJECT_LENGTH && !CONTROL.test(value)
  );
}

/** A plain-text body: non-empty, bounded, no NUL. Newlines are fine in a body. */
export function isSafeBody(value: string): boolean {
  return (
    typeof value === "string" && value.trim().length > 0 && value.length <= MAX_BODY_LENGTH && !value.includes("\0")
  );
}

/** One line of text from an untrusted value (a company or person name): control characters become spaces, runs of
 *  whitespace collapse, the result is trimmed and bounded. Used before a value is placed in a subject or a body. */
export function singleLine(value: string | null | undefined, maxLength = 80): string {
  const flat = (value ?? "")
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > maxLength ? `${flat.slice(0, maxLength - 1)}…` : flat;
}

/** A SMTP server name: a host name or IPv4 address, nothing else (no scheme, port, path or credentials). */
export function isSmtpHost(value: string): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 253) return false;
  const labels = value.split(".");
  return labels.every((label) => DOMAIN_LABEL.test(label));
}

/** Hosts that only make sense on a developer machine: not allowed as a production relay. */
export function isLocalOnlySmtpHost(value: string): boolean {
  const host = value.toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "mailsink" ||
    host === "0" ||
    host === "0.0.0.0" ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2[0-9]|3[01])\./.test(host) ||
    /^169\.254\./.test(host)
  );
}
