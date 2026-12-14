/**
 * Helpers for tests that use the local mail sink and the sign-up-enabled Auth server (compose profile `mail`, D-062).
 * They FAIL (never skip) when the services are not running: a green run must mean the e-mail path really worked.
 */
import { AUTH_SIGNUP_URL, MAILSINK_URL } from "../../../scripts/db/lib.mjs";

export interface SinkMessage {
  id: number;
  receivedAt: string;
  from: string;
  to: string[];
  subject: string;
  contentType: string;
  text: string;
  raw: string;
}

const HINT = "Start the local mail services first:  pnpm db:up   (compose profile `mail`: mailsink + auth-signup)";

async function healthy(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(3_000) });
    return response.ok;
  } catch {
    return false;
  }
}

/** Throws with an actionable message when the sink or the sign-up Auth server is not reachable. */
export async function requireMailServices(): Promise<void> {
  const sink = await healthy(`${MAILSINK_URL}/health`);
  const auth = await healthy(`${AUTH_SIGNUP_URL}/health`);
  if (!sink || !auth) {
    throw new Error(
      `Mail services are not running (mailsink: ${sink ? "up" : "DOWN"}, auth-signup: ${auth ? "up" : "DOWN"}). ${HINT}`,
    );
  }
}

export async function sinkMessages(): Promise<SinkMessage[]> {
  const response = await fetch(`${MAILSINK_URL}/messages`, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`mailsink answered ${response.status}`);
  return (await response.json()) as SinkMessage[];
}

/** Every message addressed to `email` (case-insensitive). */
export async function messagesFor(email: string): Promise<SinkMessage[]> {
  const wanted = email.toLowerCase();
  return (await sinkMessages()).filter((m) => m.to.some((t) => t.toLowerCase().includes(wanted)));
}

/** Wait until at least `count` messages for `email` match `predicate`; returns them. Fails after `timeoutMs`. */
export async function waitForMail(
  email: string,
  predicate: (m: SinkMessage) => boolean = () => true,
  { count = 1, timeoutMs = 15_000 }: { count?: number; timeoutMs?: number } = {},
): Promise<SinkMessage[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = (await messagesFor(email)).filter(predicate);
    if (found.length >= count) return found;
    if (Date.now() >= deadline) throw new Error(`no matching message for the address arrived within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/** A short grace period for "nothing should arrive" checks, then the messages that did. */
export async function settledMessagesFor(email: string, graceMs = 1_500): Promise<SinkMessage[]> {
  await new Promise((resolve) => setTimeout(resolve, graceMs));
  return messagesFor(email);
}

export interface EmailLink {
  tokenHash: string;
  type: string;
  /** The whole link, `&amp;` decoded. */
  url: string;
}

/** The `/auth/confirm?token_hash=…&type=…` link in a message (HTML or text). */
export function extractConfirmLink(message: SinkMessage): EmailLink {
  const match = /(https?:\/\/[^\s"'<>]*\/auth\/confirm\?token_hash=([A-Za-z0-9_-]+)(?:&amp;|&)type=([a-z_]+))/.exec(
    message.text,
  );
  if (!match?.[1] || !match[2] || !match[3]) throw new Error("the message has no /auth/confirm link");
  return { tokenHash: match[2], type: match[3], url: match[1].replace(/&amp;/g, "&") };
}
