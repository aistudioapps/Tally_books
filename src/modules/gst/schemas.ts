import { z } from "zod";
import { checkGstin, GSTIN_PROBLEM_TEXT } from "@/lib/gst/gstin";
import { isGstStateCode } from "@/lib/gst/states";
import { KG_MESSAGES, type KgToken } from "@/lib/kg-errors";
import { parseRateMilli } from "@/lib/money";
import { HSN_PATTERN, MAX_TAX_RATE_NAME_LENGTH, REGISTRATION_TYPES } from "./model";

/**
 * Input validation for the GST settings (Phase 4, D-065; NOT CA-verified). It mirrors the database functions (which stay the
 * authority) so a person gets the right fixed message before a round trip. A percentage arrives as a decimal STRING and is
 * checked as an exact count of thousandths; nothing here rounds anything. The browser never sends a company, user or role id:
 * only the ids of rows the person picked (a ledger, a group, a party, an item, a tax rate): TARGETS resolved inside the
 * verified company by the database (tenant-input review TIR-072 to TIR-075).
 */
const NO_CONTROL = /^[^\p{Cc}]*$/u;
const emptyToNull = (value: unknown): unknown => (value === "" || value === undefined ? null : value);

const id = z.string().uuid();
const optionalId = z.preprocess(emptyToNull, id.nullable());

const trimmedOrNull = (value: unknown): unknown =>
  typeof value === "string" ? (value.trim() === "" ? null : value.trim()) : emptyToNull(value);

const optionalState = z.preprocess(trimmedOrNull, z.string().refine(isGstStateCode, "kg_invalid_state").nullable());

const optionalGstin = z.preprocess((v) => {
  const t = trimmedOrNull(v);
  return typeof t === "string" ? t.toUpperCase() : t;
}, z.string().max(15, "kg_invalid_gstin").nullable());

/** A GSTIN and the state it goes with, checked together (format and the two digits only; never the check digit). */
function withGstin<T extends z.ZodTypeAny>(schema: T) {
  return schema.superRefine((value, ctx) => {
    const v = value as { gstin: string | null; state: string | null };
    const checked = checkGstin(v.gstin, v.state);
    if (!checked.ok) {
      ctx.addIssue({
        code: "custom",
        message: checked.problem === "state_required" ? "kg_invalid_state" : "kg_invalid_gstin",
        path: [checked.problem === "state_required" ? "state" : "gstin"],
      });
    }
  });
}

/** The company's registration. A GSTIN may be saved with any type; only Regular with a GSTIN charges tax. */
export const registrationSchema = withGstin(
  z.object({ type: z.enum(REGISTRATION_TYPES), gstin: optionalGstin, state: optionalState }),
);

/** Which of the six ledgers is which is decided by the field name; the database checks each one's class. */
export const gstLedgersSchema = z.object({
  outputCgstId: id,
  outputSgstId: id,
  outputIgstId: id,
  inputCgstId: id,
  inputSgstId: id,
  inputIgstId: id,
});

/** The two groups the six ledgers are created in (one click); the person picks them, the database checks their class. */
export const createGstLedgersSchema = z.object({ outputGroupId: id, inputGroupId: id });

export const createTaxRateSchema = z.object({
  name: z.preprocess(
    (v) => (typeof v === "string" ? v.trim() : v),
    z
      .string()
      .min(1, "kg_invalid_tax_rate")
      .max(MAX_TAX_RATE_NAME_LENGTH, "kg_invalid_tax_rate")
      .regex(NO_CONTROL, "kg_invalid_tax_rate"),
  ),
  rate: z.preprocess(
    (v) => (typeof v === "string" ? v.trim() : v),
    z.string().refine((text) => parseRateMilli(text) !== null, "kg_invalid_tax_rate"),
  ),
});

export const updateTaxRateSchema = z.object({
  id,
  name: z.preprocess(
    (v) => (typeof v === "string" ? v.trim() : v),
    z
      .string()
      .min(1, "kg_invalid_tax_rate")
      .max(MAX_TAX_RATE_NAME_LENGTH, "kg_invalid_tax_rate")
      .regex(NO_CONTROL, "kg_invalid_tax_rate"),
  ),
  active: z.boolean(),
});

/** A party's optional GSTIN and state. */
export const partyTaxSchema = withGstin(z.object({ ledgerId: id, gstin: optionalGstin, state: optionalState }));

/** An item's optional HSN/SAC and default tax rate. */
export const itemTaxSchema = z.object({
  itemId: id,
  hsn: z.preprocess(trimmedOrNull, z.string().regex(HSN_PATTERN, "kg_invalid_hsn").nullable()),
  rateId: optionalId,
});

const FIELD_TOKENS: Readonly<Record<string, KgToken>> = {
  type: "kg_invalid_registration",
  gstin: "kg_invalid_gstin",
  state: "kg_invalid_state",
  name: "kg_invalid_tax_rate",
  rate: "kg_invalid_tax_rate",
  hsn: "kg_invalid_hsn",
  active: "kg_invalid_argument",
  ledgerId: "kg_not_found",
  itemId: "kg_not_found",
  rateId: "kg_not_found",
  id: "kg_not_found",
  outputGroupId: "kg_not_found",
  inputGroupId: "kg_not_found",
  outputCgstId: "kg_invalid_gst_ledger",
  outputSgstId: "kg_invalid_gst_ledger",
  outputIgstId: "kg_invalid_gst_ledger",
  inputCgstId: "kg_invalid_gst_ledger",
  inputSgstId: "kg_invalid_gst_ledger",
  inputIgstId: "kg_invalid_gst_ledger",
};

const isToken = (message: unknown): message is KgToken =>
  typeof message === "string" && Object.hasOwn(KG_MESSAGES, message);

/** Which fixed message to show for a failed validation: decided by the first offending issue (never the validator's own text). */
export function tokenForInvalid(error: z.ZodError): KgToken {
  const first = error.issues[0];
  if (first && isToken(first.message)) return first.message;
  const field = first?.path[0];
  return (typeof field === "string" ? FIELD_TOKENS[field] : undefined) ?? "kg_invalid_argument";
}

/** The sentence for a GSTIN problem found in the browser before anything is sent. */
export { GSTIN_PROBLEM_TEXT };
