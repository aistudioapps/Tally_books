import "server-only";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { getServerEnv } from "@/lib/env.server";

/**
 * Cryptography for the application-held TOTP factor (Neon Auth has no MFA of its own).
 *
 *  - The TOTP seed is stored AES-256-GCM encrypted, with the user id as additional authenticated data: a ciphertext cannot
 *    be moved to another user's row. The key lives OUTSIDE the database (MFA_ENCRYPTION_KEY), so a database dump alone
 *    does not yield working seeds. Format `v1.<iv>.<tag>.<ciphertext>` (base64url); the version allows a later rotation.
 *  - "This session passed two-step verification" is a signed token (HMAC-SHA256) bound to the user id AND to the session
 *    it was earned in: a new sign-in (a new session) is aal1 again, and the token cannot be copied to another user or
 *    session. Separate sub-keys are derived with HKDF so encryption and signing never share a key.
 * Framework-free where possible: the functions take the key as an argument; only `getMfaKey` reads the environment.
 */
export class MfaCryptoError extends Error {
  constructor() {
    super("Two-step verification data could not be processed.");
    this.name = "MfaCryptoError";
  }
}

const ENC_LABEL = "khata-grid/totp-encryption/v1";
const SIG_LABEL = "khata-grid/aal2-assurance/v1";

function subkey(master: Buffer, label: string): Buffer {
  return Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), label, 32));
}

/** MFA_ENCRYPTION_KEY: 32 random bytes, base64 or base64url. `null` when it is not configured (two-step is then off). */
export function parseMfaKey(raw: string | undefined): Buffer | null {
  if (!raw) return null;
  const key = Buffer.from(raw, "base64url");
  return key.length === 32 ? key : null;
}

export function getMfaKey(): Buffer | null {
  return parseMfaKey(getServerEnv().MFA_ENCRYPTION_KEY);
}

export function encryptSecret(master: Buffer, userId: string, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", subkey(master, ENC_LABEL), iv);
  cipher.setAAD(Buffer.from(`user:${userId.toLowerCase()}`));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ct.toString("base64url")].join(
    ".",
  );
}

export function decryptSecret(master: Buffer, userId: string, token: string): string {
  try {
    const [version, iv, tag, ct] = token.split(".");
    if (version !== "v1" || !iv || !tag || !ct) throw new MfaCryptoError();
    const decipher = createDecipheriv("aes-256-gcm", subkey(master, ENC_LABEL), Buffer.from(iv, "base64url"));
    decipher.setAAD(Buffer.from(`user:${userId.toLowerCase()}`));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(ct, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    throw new MfaCryptoError();
  }
}

// ---- the "this session is two-step verified" token ------------------------------------------------------------------

/** How long one verification keeps a session at aal2. Shorter than the Auth session itself, on purpose. */
export const AAL2_LIFETIME_SECONDS = 12 * 60 * 60;

function assuranceMac(master: Buffer, userId: string, sessionToken: string, expiresAt: number): Buffer {
  const sessionHash = createHash("sha256").update(sessionToken).digest("hex");
  return createHmac("sha256", subkey(master, SIG_LABEL))
    .update(`aal2|${userId.toLowerCase()}|${sessionHash}|${expiresAt}`)
    .digest();
}

export function signAssurance(master: Buffer, userId: string, sessionToken: string, nowSeconds: number): string {
  const expiresAt = nowSeconds + AAL2_LIFETIME_SECONDS;
  return `v1.${expiresAt}.${assuranceMac(master, userId, sessionToken, expiresAt).toString("base64url")}`;
}

export function verifyAssurance(
  master: Buffer,
  value: string | undefined,
  userId: string,
  sessionToken: string,
  nowSeconds: number,
): boolean {
  if (!value || value.length > 200) return false;
  const [version, exp, mac] = value.split(".");
  if (version !== "v1" || !exp || !mac || !/^[0-9]{1,12}$/.test(exp)) return false;
  const expiresAt = Number.parseInt(exp, 10);
  if (!(expiresAt > nowSeconds)) return false;
  const given = Buffer.from(mac, "base64url");
  const expected = assuranceMac(master, userId, sessionToken, expiresAt);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
