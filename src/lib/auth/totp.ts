import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * RFC 6238 time-based one-time passwords (HMAC-SHA1, 6 digits, 30-second step), the format every authenticator app
 * understands. Pure: no I/O, no framework imports, no stored state. Replay protection (a code works once) and
 * lockout live in the database layer, not here.
 */
export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** Steps accepted either side of "now": tolerates a phone clock up to about 30 seconds off. */
export const TOTP_WINDOW = 1;
export const TOTP_CODE_PATTERN = /^[0-9]{6}$/;

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(input: string): Buffer {
  const clean = input.replace(/[\s=]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) throw new TypeError("not base32");
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A new random seed: 160 bits (the RFC 4226 recommendation), as the Base32 text the user types into their app. */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function stepAt(nowMs: number): number {
  return Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
}

/** The code for one step (RFC 4226 dynamic truncation). */
export function codeForStep(secretBase32: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac("sha1", base32Decode(secretBase32)).update(counter).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) | (hmac[offset + 1]! << 16) | (hmac[offset + 2]! << 8) | hmac[offset + 3]!;
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, "0");
}

/**
 * Which step (within the window) `code` belongs to, or null. Every step in the window is always checked and compared in
 * constant time, so the answer does not leak through timing how close a wrong guess was.
 */
export function matchTotp(
  secretBase32: string,
  code: string,
  nowMs: number,
  window: number = TOTP_WINDOW,
): number | null {
  if (!TOTP_CODE_PATTERN.test(code)) return null;
  const given = Buffer.from(code);
  const center = stepAt(nowMs);
  let matched: number | null = null;
  for (let step = center - window; step <= center + window; step += 1) {
    if (step < 0) continue;
    if (timingSafeEqual(given, Buffer.from(codeForStep(secretBase32, step)))) matched = step;
  }
  return matched;
}

/** The `otpauth://` link some authenticator apps open directly. It CONTAINS the seed: same handling as the seed. */
export function otpauthUri(params: { secret: string; account: string; issuer: string }): string {
  const label = `${encodeURIComponent(params.issuer)}:${encodeURIComponent(params.account)}`;
  const query = new URLSearchParams({
    secret: params.secret,
    issuer: params.issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${query.toString()}`;
}
