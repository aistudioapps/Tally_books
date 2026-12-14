import "server-only";
import { randomInt } from "node:crypto";

/**
 * Temporary passwords for administrator-created accounts (D-062). One random password per person, shown once to the
 * administrator, valid only until the person chooses their own (the account carries the must-change flag).
 *
 * Rules (each covered by a test): `node:crypto` `randomInt` only (a CSPRNG; `randomInt` rejects modulo bias), never
 * `Math.random`; 16 characters; an alphabet without look-alikes (no 0 O 1 l I); at least one upper-case letter, one
 * lower-case letter, one digit and one symbol; the order is shuffled with an unbiased Fisher-Yates so the guaranteed
 * characters are not in predictable positions. About 98 bits of entropy.
 */
export const TEMP_PASSWORD_LENGTH = 16;

const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ"; // no I, O
const LOWER = "abcdefghijkmnopqrstuvwxyz"; // no l
const DIGITS = "23456789"; // no 0, 1
const SYMBOLS = "!#$%&*+-=?@"; // easy to read out or type; none that mail or chat clients rewrite
const ALL = UPPER + LOWER + DIGITS + SYMBOLS;

export const TEMP_PASSWORD_ALPHABET = { UPPER, LOWER, DIGITS, SYMBOLS } as const;

type RandomInt = (max: number) => number;

function pickFrom(alphabet: string, pick: RandomInt): string {
  return alphabet.charAt(pick(alphabet.length));
}

/** `pick` is injectable only so a test can prove the selection is unbiased and shuffled; production always uses `randomInt`. */
export function generateTemporaryPassword(pick: RandomInt = (max) => randomInt(max)): string {
  const chars = [pickFrom(UPPER, pick), pickFrom(LOWER, pick), pickFrom(DIGITS, pick), pickFrom(SYMBOLS, pick)];
  while (chars.length < TEMP_PASSWORD_LENGTH) chars.push(pickFrom(ALL, pick));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = pick(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join("");
}
