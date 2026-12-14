import "server-only";
import type { Tx } from "@/lib/db";
import {
  DEFAULT_POLICIES,
  GST_SCOPES,
  MAX_RETENTION_YEARS,
  MIN_RETENTION_YEARS,
  NEGATIVE_STOCKS,
  STOCK_VALUATIONS,
  TAX_ROUNDINGS,
  YEAR_END_TREATMENTS,
  type CompanyPolicies,
} from "./catalogue";

interface PolicyRow {
  yearEndTreatment: string;
  taxRounding: string;
  stockValuation: string;
  negativeStock: string;
  gstScope: string;
  retentionYears: number;
}

const pick = <T extends string>(allowed: readonly T[], value: string, fallback: T): T =>
  (allowed as readonly string[]).includes(value) ? (value as T) : fallback;

/**
 * The policies of the CURRENT company (the tenant context the transaction was opened with), read inside the caller's
 * transaction so a report or a year-end page sees the same row its own queries see. A company without a stored row (one
 * added by hand, never by the application) has the defaults; every value is checked against the allowed list again, so a
 * value the database would never hold cannot change behaviour.
 */
export async function loadCompanyPolicies(tx: Tx): Promise<CompanyPolicies> {
  const [row] = await tx.$queryRaw<PolicyRow[]>`
    SELECT year_end_treatment AS "yearEndTreatment", tax_rounding AS "taxRounding", stock_valuation AS "stockValuation",
           negative_stock AS "negativeStock", gst_scope AS "gstScope", retention_years::int AS "retentionYears"
      FROM app.company_policies WHERE company_id = app.current_company_id()`;
  if (!row) return { ...DEFAULT_POLICIES };
  const years = Number.isInteger(row.retentionYears) ? row.retentionYears : DEFAULT_POLICIES.retentionYears;
  return {
    yearEndTreatment: pick(YEAR_END_TREATMENTS, row.yearEndTreatment, DEFAULT_POLICIES.yearEndTreatment),
    taxRounding: pick(TAX_ROUNDINGS, row.taxRounding, DEFAULT_POLICIES.taxRounding),
    stockValuation: pick(STOCK_VALUATIONS, row.stockValuation, DEFAULT_POLICIES.stockValuation),
    negativeStock: pick(NEGATIVE_STOCKS, row.negativeStock, DEFAULT_POLICIES.negativeStock),
    gstScope: pick(GST_SCOPES, row.gstScope, DEFAULT_POLICIES.gstScope),
    retentionYears:
      years >= MIN_RETENTION_YEARS && years <= MAX_RETENTION_YEARS ? years : DEFAULT_POLICIES.retentionYears,
  };
}
