/**
 * GSTIN format checking (D-065; docs/features/4-gst.md). NOT CA-verified.
 *
 * FORMAT ONLY: fifteen characters shaped `NN AAAAA NNNN A N Z N` (two state digits, ten PAN-shaped characters, an entity
 * number, the letter Z, and a last character), and the first two digits must equal the state the person chose. The CHECK
 * DIGIT (the last character) is deliberately NOT validated: no checksum rule has been specified, so a GSTIN that passes here
 * has the right SHAPE and nothing more. It is never looked up or verified against the GST portal.
 * The same pattern is the database constraint on `gst_registration`, `party_tax_details` and `invoices`.
 */
import { isGstStateCode } from "./states";

export const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/** Trim and upper-case what the person typed; empty becomes null. */
export function normaliseGstin(text: string | null | undefined): string | null {
  const t = (text ?? "").trim().toUpperCase();
  return t === "" ? null : t;
}

export type GstinProblem = "format" | "state_required" | "state_mismatch";

export type GstinCheck = { ok: true; gstin: string | null } | { ok: false; problem: GstinProblem };

/**
 * A GSTIN against the state chosen with it. An empty GSTIN is fine (it is optional). A GSTIN needs a state, the state must be
 * one of the fixed codes, and the first two digits of the GSTIN must be that state's code.
 */
export function checkGstin(text: string | null | undefined, stateCode: string | null | undefined): GstinCheck {
  const gstin = normaliseGstin(text);
  if (gstin === null) return { ok: true, gstin: null };
  if (!GSTIN_PATTERN.test(gstin)) return { ok: false, problem: "format" };
  if (!stateCode || !isGstStateCode(stateCode)) return { ok: false, problem: "state_required" };
  if (gstin.slice(0, 2) !== stateCode) return { ok: false, problem: "state_mismatch" };
  return { ok: true, gstin };
}

export const GSTIN_PROBLEM_TEXT: Record<GstinProblem, string> = {
  format: "A GSTIN has 15 characters, for example 27AAAAA0000A1Z5. Only the shape is checked, not the check digit.",
  state_required: "Choose the state that goes with this GSTIN.",
  state_mismatch: "The first two digits of the GSTIN must be the code of the chosen state.",
};
