import "server-only";
import { withUser } from "@/lib/db";
import { decryptSecret, encryptSecret } from "./mfa-crypto.server";
import { generateTotpSecret, matchTotp, otpauthUri, stepAt } from "./totp";
import type { VerifiedUser } from "./verified-user.server";

/**
 * Database side of the application-held TOTP factor (table app.user_totp, one row per user, migration
 * 20261214000000_user_totp). Everything runs through `withUser`, so the row-level policy confines each call to the
 * CALLER's own row; nothing here takes a user id from anywhere but the verified user.
 *
 *  - the seed is encrypted before it is stored and decrypted only to check a code (mfa-crypto.server.ts);
 *  - a code works ONCE: the matched 30-second step must be newer than the last accepted one (atomic UPDATE);
 *  - 5 wrong codes lock the factor for 15 minutes (counted in the database, so a restart or a second server cannot reset it);
 *  - a VERIFIED factor can never be replaced from a session (trigger user_totp_guard): enrolment only replaces a pending one.
 * Codes, seeds and keys are never logged. Callers get a small closed set of outcomes and say nothing finer to the user.
 */
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCK_MINUTES = 15;
export const TOTP_ISSUER = "Khata Grid";

export type TotpStatus = "none" | "pending" | "verified";
export type TotpOutcome = "ok" | "enrolled" | "invalid" | "locked" | "none";

export async function getTotpStatus(user: VerifiedUser): Promise<TotpStatus> {
  return withUser(user, async (tx) => {
    const rows = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM app.user_totp WHERE user_id = ${user.id}::uuid`;
    const status = rows[0]?.status;
    return status === "verified" ? "verified" : status === "pending" ? "pending" : "none";
  });
}

/**
 * Start (or restart) enrolment: a fresh seed replaces any PENDING one. Returns the seed and the `otpauth://` link ONCE for
 * the signed-in user to add to an authenticator app; `null` when a verified factor already exists (it is never replaced).
 */
export async function beginTotpEnrollment(
  user: VerifiedUser,
  key: Buffer,
): Promise<{ secret: string; uri: string } | null> {
  const secret = generateTotpSecret();
  const ciphertext = encryptSecret(key, user.id, secret);
  const stored = await withUser(user, async (tx) => {
    const rows = await tx.$queryRaw<{ user_id: string }[]>`
      INSERT INTO app.user_totp (user_id, secret_ciphertext, status)
      VALUES (${user.id}::uuid, ${ciphertext}, 'pending')
      ON CONFLICT (user_id) DO UPDATE
        SET secret_ciphertext = EXCLUDED.secret_ciphertext, status = 'pending',
            last_used_step = NULL, failed_attempts = 0, locked_until = NULL
        WHERE app.user_totp.status = 'pending'
      RETURNING user_id::text`;
    return rows.length === 1;
  });
  if (!stored) return null;
  return { secret, uri: otpauthUri({ secret, account: user.email ?? user.id, issuer: TOTP_ISSUER }) };
}

/**
 * Check a 6-digit code for the user's own factor. `ok`: a verified factor accepted it; `enrolled`: it was the first code
 * and the factor is now verified; `invalid`: wrong, already used, or not a code; `locked`: too many wrong codes recently;
 * `none`: no factor to check against.
 */
export async function verifyTotpCode(
  user: VerifiedUser,
  key: Buffer,
  code: string,
  nowMs: number = Date.now(),
): Promise<TotpOutcome> {
  return withUser(user, async (tx) => {
    // A lock that has run out is cleared first, so the next wrong code starts a new count.
    await tx.$executeRaw`
      UPDATE app.user_totp SET failed_attempts = 0, locked_until = NULL
       WHERE user_id = ${user.id}::uuid AND locked_until IS NOT NULL AND locked_until <= now()`;
    const rows = await tx.$queryRaw<
      { secret_ciphertext: string; status: string; last_used_step: bigint | null; locked: boolean }[]
    >`
      SELECT secret_ciphertext, status, last_used_step, (locked_until IS NOT NULL AND locked_until > now()) AS locked
        FROM app.user_totp WHERE user_id = ${user.id}::uuid FOR UPDATE`;
    const row = rows[0];
    if (!row) return "none";
    if (row.locked) return "locked";

    const matched = matchTotp(decryptSecret(key, user.id, row.secret_ciphertext), code, nowMs);
    const lastUsed = row.last_used_step === null ? null : Number(row.last_used_step);
    if (matched === null) {
      await tx.$executeRaw`
        UPDATE app.user_totp
           SET failed_attempts = failed_attempts + 1,
               locked_until = CASE WHEN failed_attempts + 1 >= ${MAX_FAILED_ATTEMPTS}
                                   THEN now() + make_interval(mins => ${LOCK_MINUTES}) ELSE locked_until END
         WHERE user_id = ${user.id}::uuid`;
      return "invalid";
    }
    // A code that was already used (or an older one) is refused without counting as a guess.
    if (lastUsed !== null && matched <= lastUsed) return "invalid";

    const updated = await tx.$executeRaw`
      UPDATE app.user_totp
         SET last_used_step = ${BigInt(matched)}, failed_attempts = 0, locked_until = NULL,
             status = 'verified', verified_at = COALESCE(verified_at, now())
       WHERE user_id = ${user.id}::uuid AND (last_used_step IS NULL OR last_used_step < ${BigInt(matched)})`;
    if (updated !== 1) return "invalid";
    return row.status === "verified" ? "ok" : "enrolled";
  });
}

/** The step "now" falls in; exported for tests that need to avoid reusing a code. */
export const currentStep = (nowMs: number = Date.now()): number => stepAt(nowMs);
