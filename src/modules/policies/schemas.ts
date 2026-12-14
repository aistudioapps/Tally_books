import { z } from "zod";
import type { KgToken } from "@/lib/kg-errors";
import {
  GST_SCOPES,
  MAX_RETENTION_YEARS,
  MIN_RETENTION_YEARS,
  NEGATIVE_STOCKS,
  STOCK_VALUATIONS,
  TAX_ROUNDINGS,
  YEAR_END_TREATMENTS,
} from "./catalogue";

/**
 * Input validation for the company policies. It mirrors the database CHECKs and the `set_company_policy` guards (which
 * stay the authority) so a person gets the right message before a round trip. The company is NOT part of this schema:
 * the server uses the company of the verified session (`companyId` of the tenant context), never a value from the form.
 * `value` is always text on the wire (the retention period too: digits only, no sign, no decimals, no spaces).
 */
const retentionText = z
  .string()
  .regex(/^[0-9]{1,3}$/)
  .refine((v) => Number(v) >= MIN_RETENTION_YEARS && Number(v) <= MAX_RETENTION_YEARS);

export const setPolicySchema = z.discriminatedUnion("key", [
  z.object({ key: z.literal("year_end_treatment"), value: z.enum(YEAR_END_TREATMENTS) }),
  z.object({ key: z.literal("tax_rounding"), value: z.enum(TAX_ROUNDINGS) }),
  z.object({ key: z.literal("stock_valuation"), value: z.enum(STOCK_VALUATIONS) }),
  z.object({ key: z.literal("negative_stock"), value: z.enum(NEGATIVE_STOCKS) }),
  z.object({ key: z.literal("gst_scope"), value: z.enum(GST_SCOPES) }),
  z.object({ key: z.literal("retention_years"), value: retentionText }),
]);

export type SetPolicyInput = z.infer<typeof setPolicySchema>;

/** Which fixed message to show for a failed validation: the retention period has its own. */
export function tokenForInvalidPolicy(input: unknown): KgToken {
  const key = typeof input === "object" && input !== null ? (input as { key?: unknown }).key : undefined;
  return key === "retention_years" ? "kg_invalid_retention" : "kg_invalid_policy";
}
