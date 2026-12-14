import "server-only";
import type { z } from "zod";
import type { VerifiedUser } from "@/lib/auth/verified-user.server";
import { refused, type ActionResult } from "@/lib/kg-errors";
import type { Permission } from "@/lib/permissions";
import { readInCompany, writeInCompany, type CompanyContext } from "@/lib/tenant.server";
import type { Period } from "@/modules/reports";
import {
  chargesTax,
  countDocuments,
  countNotes,
  GST_LEDGER_SPECS,
  isGstDocument,
  isRegistrationType,
  lessBy,
  netOf,
  summariseByRate,
  type GstEventRow,
  type GstLedgerKey,
  type GstRateTotals,
  type GstSideTotals,
  type HsnRow,
  type RegistrationType,
} from "./model";
import {
  createGstLedgersSchema,
  createTaxRateSchema,
  gstLedgersSchema,
  itemTaxSchema,
  partyTaxSchema,
  registrationSchema,
  tokenForInvalid,
  updateTaxRateSchema,
} from "./schemas";

/**
 * PUBLISHED API of the GST module (Phase 4, D-065; docs/features/4-gst.md). EVERYTHING here is a working rule that a
 * Chartered Accountant has NOT verified; the report is a "working paper, not a return". Every data function is server-only,
 * takes the VERIFIED user and a company id that is only a selection HINT (TIR-002 / TIR-003), and either returns a typed view
 * (`null` = not found or not allowed: render the same 404, SD-12) or an `ActionResult`. Amounts are decimal STRINGS.
 *
 *   getGstSettings(user, companyIdHint): Promise<GstSettingsView | null>                          // vouchers.view
 *   setGstRegistration(user, companyIdHint, raw): Promise<ActionResult>                          // company.update; raw = { type, gstin?, state? }
 *   setGstLedgers(user, companyIdHint, raw): Promise<ActionResult>                               // company.update; raw = { outputCgstId ... inputIgstId }
 *   createGstLedgers(user, companyIdHint, raw): Promise<ActionResult>                            // company.update (+ accounts.manage); raw = { outputGroupId, inputGroupId }
 *   createTaxRate(user, companyIdHint, raw): Promise<ActionResult<string>>                       // company.update; raw = { name, rate }
 *   updateTaxRate(user, companyIdHint, raw): Promise<ActionResult>                               // company.update; raw = { id, name, active }
 *   getPartyTax(user, companyIdHint, ledgerId): Promise<PartyTaxView | null>                     // accounts.view
 *   setPartyTax(user, companyIdHint, raw): Promise<ActionResult>                                 // accounts.manage; raw = { ledgerId, gstin?, state? }
 *   getItemTax(user, companyIdHint, itemId): Promise<ItemTaxView | null>                         // accounts.view
 *   setItemTax(user, companyIdHint, raw): Promise<ActionResult>                                  // accounts.manage; raw = { itemId, hsn?, rateId? }
 *   getGstReport(user, companyIdHint, period): Promise<GstReportView | null>                     // vouchers.view + accounts.view
 *   getGstWorkingPapers(user, companyIdHint, period): Promise<GstWorkingPapers | null>           // same; null unless Regular and "tax_invoice_plus_returns"
 *
 * The rules (the tax maths, the postings, the snapshot on the invoice, immutability once posted) live in the database
 * (`app.save_invoice_draft` and the functions of migration 20261204000000_gst); this module only calls them and reads the books.
 * The report is read from POSTED invoices only (INV-02, INV-09): an invoice counts in the period of its own date, a reversal
 * counts negatively in the period of the REVERSAL voucher's date, exactly as the six GST ledgers move.
 */

export {
  chargesTax,
  countDocuments,
  countNotes,
  documentLabel,
  GST_DOCUMENTS,
  GST_LEDGER_KEYS,
  GST_LEDGER_SPECS,
  GST_SCOPE_LABELS,
  HSN_PATTERN,
  HSN_TAX_NOTE,
  isGstDocument,
  isRegistrationType,
  lessBy,
  MAX_TAX_RATE_NAME_LENGTH,
  netOf,
  NOT_CA_VERIFIED_NOTE,
  NOT_GSTN_FORMAT_LABEL,
  REGISTRATION_HELP,
  REGISTRATION_LABELS,
  REGISTRATION_TYPES,
  stateText,
  summariseByRate,
  supplyTypeOf,
  TAX_RATE_PATTERN,
  TAX_ROUNDING_LABELS,
  WORKING_PAPER_LABEL,
  type GstDocument,
  type GstEventRow,
  type GstLedgerKey,
  type GstLedgerSpec,
  type GstRateTotals,
  type GstSideTotals,
  type HsnRow,
  type RegistrationType,
} from "./model";
export {
  GST_FILES,
  gstFileName,
  hsnSummaryCsv,
  isGstFile,
  purchaseRegisterCsv,
  salesRegisterCsv,
  totalsCsv,
  unregisteredSummaryCsv,
  type GstFile,
} from "./csv-rows";

type Tx = CompanyContext["tx"];

/** The most register rows one page or file holds; beyond it the person is asked for a shorter period. */
export const GST_ROW_LIMIT = 100_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Validates `raw` (an action's arguments: unknown on purpose) and runs `fn` in the company as someone holding `needs`.
 * A validation failure is a fixed message, never the validator's text.
 */
async function run<S extends z.ZodType, T>(
  user: VerifiedUser,
  companyIdHint: string,
  needs: Permission,
  schema: S,
  raw: unknown,
  fn: (ctx: CompanyContext, input: z.output<S>) => Promise<T>,
): Promise<ActionResult<T>> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return refused(tokenForInvalid(parsed.error));
  return writeInCompany(user, companyIdHint, needs, (ctx) => fn(ctx, parsed.data));
}

// ---------------------------------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------------------------------

export interface GstRegistrationView {
  type: RegistrationType;
  gstin: string | null;
  /** A two-digit state code, or `null`. */
  stateCode: string | null;
}

export interface GstLedgerChoice {
  key: GstLedgerKey;
  label: string;
  id: string;
  name: string;
  active: boolean;
}

export interface GstLedgerOption {
  id: string;
  name: string;
  /** The group path, for example "Current Liabilities / Duties and Taxes". */
  path: string;
  nature: string;
}

export interface GstGroupOption {
  id: string;
  name: string;
  path: string;
  nature: string;
}

export interface TaxRateRow {
  id: string;
  name: string;
  /** "18.000". */
  ratePercent: string;
  active: boolean;
}

export interface GstSettingsView {
  /** `null` until the company has recorded one (it is then not Regular: a plain invoice, exactly as before). */
  registration: GstRegistrationView | null;
  /** Regular with a GSTIN: an invoice line may then carry a tax rate. */
  chargesTax: boolean;
  /** The six chosen ledgers; `null` until chosen (all six are chosen together). */
  ledgers: GstLedgerChoice[] | null;
  /** Active ledgers to pick from. Empty without `accounts.view`. */
  ledgerOptions: GstLedgerOption[];
  /** Active groups the six ledgers can be created in. Empty unless the person holds `accounts.manage`. */
  groups: GstGroupOption[];
  rates: TaxRateRow[];
  /** The two policies the GST area shows in words (`null` when the row is missing). */
  taxRounding: string | null;
  gstScope: string | null;
  permissions: readonly Permission[];
}

async function loadLedgerOptions(tx: Tx): Promise<GstLedgerOption[]> {
  return tx.$queryRaw<GstLedgerOption[]>`
    WITH RECURSIVE tree AS (
      SELECT g.id, g.name::text AS path, 1 AS depth
        FROM app.account_groups g WHERE g.company_id = app.current_company_id() AND g.parent_id IS NULL
      UNION ALL
      SELECT c.id, t.path || ' / ' || c.name, t.depth + 1
        FROM app.account_groups c JOIN tree t ON c.parent_id = t.id
       WHERE c.company_id = app.current_company_id() AND t.depth < 12
    )
    SELECT l.id::text AS id, l.name, t.path, g.nature
      FROM app.ledgers l
      JOIN app.account_groups g ON g.company_id = l.company_id AND g.id = l.group_id
      JOIN tree t ON t.id = g.id
     WHERE l.company_id = app.current_company_id() AND l.is_active AND l.party_kind IS NULL
     ORDER BY lower(l.name), l.id`;
}

async function loadGroupOptions(tx: Tx): Promise<GstGroupOption[]> {
  return tx.$queryRaw<GstGroupOption[]>`
    WITH RECURSIVE tree AS (
      SELECT g.id, g.name::text AS path, 1 AS depth
        FROM app.account_groups g WHERE g.company_id = app.current_company_id() AND g.parent_id IS NULL
      UNION ALL
      SELECT c.id, t.path || ' / ' || c.name, t.depth + 1
        FROM app.account_groups c JOIN tree t ON c.parent_id = t.id
       WHERE c.company_id = app.current_company_id() AND t.depth < 12
    )
    SELECT g.id::text AS id, g.name, t.path, g.nature
      FROM app.account_groups g JOIN tree t ON t.id = g.id
     WHERE g.company_id = app.current_company_id() AND g.is_active
     ORDER BY t.path, g.id`;
}

async function loadRegistration(tx: Tx): Promise<GstRegistrationView | null> {
  const [row] = await tx.$queryRaw<{ type: string; gstin: string | null; state_code: string | null }[]>`
    SELECT r.registration_type AS type, r.gstin, r.state_code
      FROM app.gst_registration r WHERE r.company_id = app.current_company_id()`;
  return row && isRegistrationType(row.type) ? { type: row.type, gstin: row.gstin, stateCode: row.state_code } : null;
}

async function loadRates(tx: Tx): Promise<TaxRateRow[]> {
  const rows = await tx.$queryRaw<{ id: string; name: string; rate_percent: string; is_active: boolean }[]>`
    SELECT t.id::text AS id, t.name, t.rate_percent::numeric(6,3)::text AS rate_percent, t.is_active
      FROM app.tax_rates t WHERE t.company_id = app.current_company_id()
     ORDER BY t.rate_percent, lower(t.name), t.id`;
  return rows.map((r) => ({ id: r.id, name: r.name, ratePercent: r.rate_percent, active: r.is_active }));
}

/** The company's GST registration, six ledgers and tax rates. Needs `vouchers.view`; changing needs `company.update`. */
export async function getGstSettings(user: VerifiedUser, companyIdHint: string): Promise<GstSettingsView | null> {
  return readInCompany(user, companyIdHint, "vouchers.view", async ({ tx, permissions }) => {
    const registration = await loadRegistration(tx);
    const [chosen] = await tx.$queryRaw<
      {
        out_cgst: string;
        out_sgst: string;
        out_igst: string;
        in_cgst: string;
        in_sgst: string;
        in_igst: string;
      }[]
    >`
      SELECT s.output_cgst_ledger_id::text AS out_cgst, s.output_sgst_ledger_id::text AS out_sgst,
             s.output_igst_ledger_id::text AS out_igst, s.input_cgst_ledger_id::text AS in_cgst,
             s.input_sgst_ledger_id::text AS in_sgst, s.input_igst_ledger_id::text AS in_igst
        FROM app.gst_settings s WHERE s.company_id = app.current_company_id()`;
    let ledgers: GstLedgerChoice[] | null = null;
    if (chosen) {
      const ids = [chosen.out_cgst, chosen.out_sgst, chosen.out_igst, chosen.in_cgst, chosen.in_sgst, chosen.in_igst];
      const names = await tx.$queryRaw<{ id: string; name: string; active: boolean }[]>`
        SELECT l.id::text AS id, l.name, l.is_active AS active
          FROM app.ledgers l WHERE l.company_id = app.current_company_id() AND l.id = ANY(${ids}::uuid[])`;
      const byId = new Map(names.map((n) => [n.id, n]));
      ledgers = GST_LEDGER_SPECS.map((spec, i) => {
        const id = ids[i] ?? "";
        const found = byId.get(id);
        return { key: spec.key, label: spec.label, id, name: found?.name ?? spec.label, active: found?.active ?? true };
      });
    }
    const [policy] = await tx.$queryRaw<{ rounding: string | null; scope: string | null }[]>`
      SELECT p.tax_rounding AS rounding, p.gst_scope AS scope
        FROM app.company_policies p WHERE p.company_id = app.current_company_id()`;
    return {
      registration,
      chargesTax: chargesTax(registration ? { type: registration.type, gstin: registration.gstin } : null),
      ledgers,
      ledgerOptions: permissions.has("accounts.view") ? await loadLedgerOptions(tx) : [],
      groups: permissions.has("accounts.manage") ? await loadGroupOptions(tx) : [],
      rates: await loadRates(tx),
      taxRounding: policy?.rounding ?? null,
      gstScope: policy?.scope ?? null,
      permissions: [...permissions].sort(),
    };
  });
}

/**
 * Records the company's GST registration (needs `company.update`). `raw`: `{ type: "regular" | "composition" | "unregistered",
 * gstin?, state? }`. A GSTIN is checked for its FORMAT and for its first two digits matching the state only: the check digit
 * is not verified. Only Regular with a GSTIN charges tax; anything else keeps every invoice plain.
 */
export async function setGstRegistration(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult> {
  return run(user, companyIdHint, "company.update", registrationSchema, raw, async ({ tx }, input) => {
    await tx.$executeRaw`SELECT app.set_gst_registration(${input.type}::text, ${input.gstin}::text, ${input.state}::text)`;
    return undefined;
  });
}

/** Chooses the six GST ledgers (needs `company.update`): output ones are liability class, input ones asset class, all different. */
export async function setGstLedgers(user: VerifiedUser, companyIdHint: string, raw: unknown): Promise<ActionResult> {
  return run(user, companyIdHint, "company.update", gstLedgersSchema, raw, async ({ tx }, input) => {
    await tx.$executeRaw`
      SELECT app.set_gst_ledgers(${input.outputCgstId}::uuid, ${input.outputSgstId}::uuid, ${input.outputIgstId}::uuid,
                                 ${input.inputCgstId}::uuid, ${input.inputSgstId}::uuid, ${input.inputIgstId}::uuid)`;
    return undefined;
  });
}

/**
 * The one-click path: creates the three output ledgers in the group the person picked and the three input ledgers in the other
 * group, and makes them the company's six GST ledgers, in ONE transaction. Needs `company.update`; creating a ledger also needs
 * `accounts.manage` (the database function re-checks it). `raw`: `{ outputGroupId, inputGroupId }`. The database refuses output
 * ledgers outside a liability group and input ledgers outside an asset group.
 */
export async function createGstLedgers(user: VerifiedUser, companyIdHint: string, raw: unknown): Promise<ActionResult> {
  return run(user, companyIdHint, "company.update", createGstLedgersSchema, raw, async ({ tx }, input) => {
    const make = async (groupId: string, name: string): Promise<string> => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT app.create_ledger(${groupId}::uuid, ${name}::text, NULL::text, NULL::text)::text AS id`;
      return rows[0]!.id;
    };
    const ids: string[] = [];
    for (const spec of GST_LEDGER_SPECS) {
      ids.push(await make(spec.nature === "liability" ? input.outputGroupId : input.inputGroupId, spec.suggestedName));
    }
    const [outCgst, outSgst, outIgst, inCgst, inSgst, inIgst] = ids as [string, string, string, string, string, string];
    await tx.$executeRaw`
      SELECT app.set_gst_ledgers(${outCgst}::uuid, ${outSgst}::uuid, ${outIgst}::uuid,
                                 ${inCgst}::uuid, ${inSgst}::uuid, ${inIgst}::uuid)`;
    return undefined;
  });
}

/** Creates a tax rate (needs `company.update`). `raw`: `{ name, rate }`, the rate a percentage 0 to 100 with at most three decimals. Nothing is pre-loaded. */
export async function createTaxRate(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult<string>> {
  return run(user, companyIdHint, "company.update", createTaxRateSchema, raw, async ({ tx }, input) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT app.create_tax_rate(${input.name}::text, ${input.rate}::text)::text AS id`;
    return rows[0]!.id;
  });
}

/** Renames or (de)activates a tax rate (needs `company.update`); its percentage never changes. `raw`: `{ id, name, active }`. */
export async function updateTaxRate(user: VerifiedUser, companyIdHint: string, raw: unknown): Promise<ActionResult> {
  return run(user, companyIdHint, "company.update", updateTaxRateSchema, raw, async ({ tx }, input) => {
    await tx.$executeRaw`SELECT app.update_tax_rate(${input.id}::uuid, ${input.name}::text, ${input.active}::boolean)`;
    return undefined;
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// A party's and an item's tax details
// ---------------------------------------------------------------------------------------------------------------------

export interface PartyTaxView {
  gstin: string | null;
  stateCode: string | null;
  /** The company's own state: a party with no state is treated as being there. */
  companyState: string | null;
  /** The company is Regular with a GSTIN, so tax details matter on its invoices. */
  companyCharges: boolean;
  canEdit: boolean;
}

/** The optional GSTIN and state of a party (needs `accounts.view`); `null` = malformed id, not a party of this company, or not allowed. */
export async function getPartyTax(
  user: VerifiedUser,
  companyIdHint: string,
  ledgerId: string,
): Promise<PartyTaxView | null> {
  if (!UUID.test(ledgerId)) return null;
  return readInCompany(user, companyIdHint, "accounts.view", async ({ tx, permissions }) => {
    const [row] = await tx.$queryRaw<
      {
        gstin: string | null;
        state_code: string | null;
        company_state: string | null;
        company_type: string | null;
        company_gstin: string | null;
      }[]
    >`
      SELECT t.gstin, t.state_code, r.state_code AS company_state, r.registration_type AS company_type, r.gstin AS company_gstin
        FROM app.ledgers l
        LEFT JOIN app.gst_registration r ON r.company_id = l.company_id
        LEFT JOIN app.party_tax_details t ON t.company_id = l.company_id AND t.ledger_id = l.id
       WHERE l.company_id = app.current_company_id() AND l.id = ${ledgerId}::uuid AND l.party_kind IS NOT NULL`;
    if (!row) return null;
    return {
      gstin: row.gstin,
      stateCode: row.state_code,
      companyState: row.company_state,
      companyCharges: chargesTax(row.company_type ? { type: row.company_type, gstin: row.company_gstin } : null),
      canEdit: permissions.has("accounts.manage"),
    };
  });
}

/** Sets or clears the GSTIN and state of a party (needs `accounts.manage`). `raw`: `{ ledgerId, gstin?, state? }`. */
export async function setPartyTax(user: VerifiedUser, companyIdHint: string, raw: unknown): Promise<ActionResult> {
  return run(user, companyIdHint, "accounts.manage", partyTaxSchema, raw, async ({ tx }, input) => {
    await tx.$executeRaw`
      SELECT app.set_party_tax_details(${input.ledgerId}::uuid, ${input.gstin}::text, ${input.state}::text)`;
    return undefined;
  });
}

export interface ItemTaxView {
  hsnSac: string | null;
  defaultTaxRateId: string | null;
  /** Active rates, plus the item's current default even when it is inactive (it may stay, it cannot be newly chosen). */
  rates: TaxRateRow[];
  /** The company is Regular with a GSTIN, so a tax rate on an item matters. */
  companyCharges: boolean;
  canEdit: boolean;
}

/** An item's HSN/SAC and default tax rate (needs `accounts.view`); `null` = malformed id, not found, or not allowed. */
export async function getItemTax(
  user: VerifiedUser,
  companyIdHint: string,
  itemId: string,
): Promise<ItemTaxView | null> {
  if (!UUID.test(itemId)) return null;
  return readInCompany(user, companyIdHint, "accounts.view", async ({ tx, permissions }) => {
    const [row] = await tx.$queryRaw<{ hsn_sac: string | null; default_tax_rate_id: string | null }[]>`
      SELECT i.hsn_sac, i.default_tax_rate_id::text AS default_tax_rate_id
        FROM app.items i WHERE i.company_id = app.current_company_id() AND i.id = ${itemId}::uuid`;
    if (!row) return null;
    const all = await loadRates(tx);
    const registration = await loadRegistration(tx);
    return {
      hsnSac: row.hsn_sac,
      defaultTaxRateId: row.default_tax_rate_id,
      rates: all.filter((r) => r.active || r.id === row.default_tax_rate_id),
      companyCharges: chargesTax(registration ? { type: registration.type, gstin: registration.gstin } : null),
      canEdit: permissions.has("accounts.manage"),
    };
  });
}

/** Sets or clears an item's HSN/SAC and default tax rate (needs `accounts.manage`). `raw`: `{ itemId, hsn?, rateId? }`. */
export async function setItemTax(user: VerifiedUser, companyIdHint: string, raw: unknown): Promise<ActionResult> {
  return run(user, companyIdHint, "accounts.manage", itemTaxSchema, raw, async ({ tx }, input) => {
    await tx.$executeRaw`SELECT app.set_item_tax(${input.itemId}::uuid, ${input.hsn}::text, ${input.rateId}::uuid)`;
    return undefined;
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The report (a working paper)
// ---------------------------------------------------------------------------------------------------------------------

/** One GST ledger's movement in the period against what the report says for the same head. */
export interface GstLedgerCheckRow {
  /** "Output CGST" ... "Input IGST". */
  label: string;
  /** What the invoices in the report come to for this head. */
  report: string;
  /** The net movement of POSTED lines on the ledger in the period (credits less debits for an output ledger, the reverse for an input ledger). */
  ledger: string;
  /** Ledger minus report: not zero when something other than an invoice (for example a journal) was posted to the ledger. */
  difference: string;
}

/** One side of the report: the rates, the total and the counts of the documents behind them (notes counted apart, D-068). */
export interface GstSideReport {
  byRate: GstRateTotals[];
  total: GstSideTotals;
  invoices: number;
  reversals: number;
  /** Credit notes (outward) or debit notes (inward) in the period: they are IN the figures, negative. */
  notes: number;
  /** Reversals of those notes in the period: in the figures, positive. */
  noteReversals: number;
}

export interface GstReport {
  period: Period;
  outward: GstSideReport;
  inward: GstSideReport;
  /** Output tax minus input tax, per head and in total. No input-credit rule is applied. */
  net: { cgst: string; sgst: string; igst: string; tax: string };
  /** Posted invoices of the period that carry no GST at all (not in the figures above). */
  untaxedInvoices: { sales: number; purchase: number };
  /** `null` until the six GST ledgers are chosen. */
  ledgerCheck: GstLedgerCheckRow[] | null;
}

export interface GstReportView {
  registration: GstRegistrationView | null;
  /** The company is Regular with a GSTIN: the report exists. */
  available: boolean;
  scope: "tax_invoice_only" | "tax_invoice_plus_returns";
  /** `null` when not available, or when the period has more rows than a page holds. */
  report: GstReport | null;
  tooLarge: boolean;
  permissions: readonly Permission[];
}

export interface GstWorkingPapers {
  /** The company's GSTIN, for the heading of every file. */
  gstin: string | null;
  report: GstReport;
  events: GstEventRow[];
  /** The HSN summary of outward supplies (taxed lines). */
  hsn: HsnRow[];
}

interface RawEvent {
  kind: string;
  document: string;
  number: string | null;
  date: string;
  invoice_number: string | null;
  invoice_date: string;
  party_name: string;
  party_gstin: string | null;
  party_state: string | null;
  place: string;
  company_state: string;
  rate_percent: string;
  taxable: string;
  cgst: string;
  sgst: string;
  igst: string;
  invoice_total: string | null;
}

/**
 * Every (invoice, rate) row of the POSTED taxed invoices that count in the period, signed. An invoice counts in the period of its
 * own date (+); a reversed invoice counts again, negatively, in the period of its REVERSAL voucher's date (-): the same days the
 * six GST ledgers move. Ordered by kind, date, number and rate. At most `limit` rows are returned.
 */
async function loadEvents(tx: Tx, period: Period, limit: number): Promise<GstEventRow[]> {
  const rows = await tx.$queryRaw<RawEvent[]>`
    WITH inv AS (
      SELECT v.id, v.number, v.voucher_date, i.kind, i.party_ledger_id, i.party_gstin, i.party_state, i.place_of_supply,
             i.company_state, i.total
        FROM app.invoices i
        JOIN app.vouchers v ON v.company_id = i.company_id AND v.id = i.voucher_id
       WHERE i.company_id = app.current_company_id() AND i.gst_taxed AND v.status = 'posted'
    ), ev AS (
      SELECT inv.id, inv.number AS invoice_number, inv.voucher_date AS invoice_date, inv.kind, inv.party_ledger_id,
             inv.party_gstin, inv.party_state, inv.place_of_supply, inv.company_state, inv.total,
             1 AS sign, 'invoice'::text AS document, inv.number AS doc_number, inv.voucher_date AS doc_date
        FROM inv
       WHERE inv.voucher_date BETWEEN ${period.from}::date AND ${period.to}::date
      UNION ALL
      SELECT inv.id, inv.number, inv.voucher_date, inv.kind, inv.party_ledger_id,
             inv.party_gstin, inv.party_state, inv.place_of_supply, inv.company_state, inv.total,
             -1, 'reversal', rv.number, rv.voucher_date
        FROM inv
        JOIN app.voucher_reversals r ON r.company_id = app.current_company_id() AND r.original_id = inv.id
        JOIN app.vouchers rv ON rv.company_id = r.company_id AND rv.id = r.reversal_id
       WHERE rv.status = 'posted' AND rv.voucher_date BETWEEN ${period.from}::date AND ${period.to}::date
    ), nt AS (
      SELECT v.id, v.number, v.voucher_date, CASE n.kind WHEN 'credit_note' THEN 'sales' ELSE 'purchase' END AS kind,
             n.party_ledger_id, n.party_gstin, n.party_state, n.place_of_supply, n.company_state, n.total,
             o.number AS original_number, o.voucher_date AS original_date
        FROM app.credit_debit_notes n
        JOIN app.vouchers v ON v.company_id = n.company_id AND v.id = n.voucher_id
        JOIN app.vouchers o ON o.company_id = n.company_id AND o.id = n.original_voucher_id
       WHERE n.company_id = app.current_company_id() AND n.gst_taxed AND v.status = 'posted'
    ), nev AS (
      SELECT nt.id, nt.original_number AS invoice_number, nt.original_date AS invoice_date, nt.kind, nt.party_ledger_id,
             nt.party_gstin, nt.party_state, nt.place_of_supply, nt.company_state, nt.total,
             -1 AS sign, 'note'::text AS document, nt.number AS doc_number, nt.voucher_date AS doc_date
        FROM nt
       WHERE nt.voucher_date BETWEEN ${period.from}::date AND ${period.to}::date
      UNION ALL
      SELECT nt.id, nt.original_number, nt.original_date, nt.kind, nt.party_ledger_id,
             nt.party_gstin, nt.party_state, nt.place_of_supply, nt.company_state, nt.total,
             1, 'note_reversal', rv.number, rv.voucher_date
        FROM nt
        JOIN app.voucher_reversals r ON r.company_id = app.current_company_id() AND r.original_id = nt.id
        JOIN app.vouchers rv ON rv.company_id = r.company_id AND rv.id = r.reversal_id
       WHERE rv.status = 'posted' AND rv.voucher_date BETWEEN ${period.from}::date AND ${period.to}::date
    ), allev AS (
      SELECT * FROM ev
      UNION ALL
      SELECT * FROM nev
    ), tl AS (
      SELECT t.voucher_id, t.rate_percent, t.taxable, t.cgst, t.sgst, t.igst
        FROM app.invoice_tax_lines t WHERE t.company_id = app.current_company_id()
      UNION ALL
      SELECT t.voucher_id, t.rate_percent, t.taxable, t.cgst, t.sgst, t.igst
        FROM app.credit_debit_note_tax_lines t WHERE t.company_id = app.current_company_id()
    )
    SELECT ev.kind, ev.document, ev.doc_number AS number, ev.doc_date::text AS date,
           ev.invoice_number, ev.invoice_date::text AS invoice_date, coalesce(p.name, 'Party') AS party_name,
           ev.party_gstin, ev.party_state, ev.place_of_supply AS place, ev.company_state,
           t.rate_percent::numeric(6,3)::text AS rate_percent,
           (ev.sign * t.taxable)::numeric(18,2)::text AS taxable, (ev.sign * t.cgst)::numeric(18,2)::text AS cgst,
           (ev.sign * t.sgst)::numeric(18,2)::text AS sgst, (ev.sign * t.igst)::numeric(18,2)::text AS igst,
           CASE WHEN row_number() OVER (PARTITION BY ev.id, ev.document ORDER BY t.rate_percent) = 1
                THEN (ev.sign * ev.total)::numeric(18,2)::text END AS invoice_total
      FROM allev ev
      JOIN tl t ON t.voucher_id = ev.id
      LEFT JOIN app.ledgers p ON p.company_id = app.current_company_id() AND p.id = ev.party_ledger_id
     ORDER BY ev.kind, ev.doc_date, ev.doc_number, ev.id, ev.document, t.rate_percent
     LIMIT ${limit}::int`;
  return rows.flatMap((r): GstEventRow[] =>
    (r.kind === "sales" || r.kind === "purchase") && isGstDocument(r.document)
      ? [
          {
            kind: r.kind,
            document: r.document,
            number: r.number,
            date: r.date,
            invoiceNumber: r.invoice_number,
            invoiceDate: r.invoice_date,
            partyName: r.party_name,
            partyGstin: r.party_gstin,
            partyState: r.party_state,
            place: r.place,
            companyState: r.company_state,
            ratePercent: r.rate_percent,
            taxable: r.taxable,
            cgst: r.cgst,
            sgst: r.sgst,
            igst: r.igst,
            invoiceTotal: r.invoice_total,
          },
        ]
      : [],
  );
}

/**
 * The HSN/SAC summary of outward supplies: taxed lines of the same documents, grouped by HSN, unit and rate. A posted credit note
 * (against a sales invoice) adds its lines negatively, in the period of the note; the reversal of a note adds them back (D-068).
 */
async function loadHsn(tx: Tx, period: Period): Promise<HsnRow[]> {
  const rows = await tx.$queryRaw<
    {
      hsn: string;
      unit: string;
      rate_percent: string;
      quantity: string;
      taxable: string;
      cgst: string | null;
      sgst: string | null;
      igst: string | null;
    }[]
  >`
    WITH inv AS (
      SELECT v.id, v.voucher_date, i.kind, i.tax_rounding
        FROM app.invoices i
        JOIN app.vouchers v ON v.company_id = i.company_id AND v.id = i.voucher_id
       WHERE i.company_id = app.current_company_id() AND i.gst_taxed AND v.status = 'posted' AND i.kind = 'sales'
    ), ev AS (
      SELECT inv.id, inv.tax_rounding, 1 AS sign FROM inv
       WHERE inv.voucher_date BETWEEN ${period.from}::date AND ${period.to}::date
      UNION ALL
      SELECT inv.id, inv.tax_rounding, -1
        FROM inv
        JOIN app.voucher_reversals r ON r.company_id = app.current_company_id() AND r.original_id = inv.id
        JOIN app.vouchers rv ON rv.company_id = r.company_id AND rv.id = r.reversal_id
       WHERE rv.status = 'posted' AND rv.voucher_date BETWEEN ${period.from}::date AND ${period.to}::date
    ), nt AS (
      SELECT v.id, v.voucher_date, n.tax_rounding
        FROM app.credit_debit_notes n
        JOIN app.vouchers v ON v.company_id = n.company_id AND v.id = n.voucher_id
       WHERE n.company_id = app.current_company_id() AND n.gst_taxed AND v.status = 'posted' AND n.kind = 'credit_note'
    ), nev AS (
      SELECT nt.id, nt.tax_rounding, -1 AS sign FROM nt
       WHERE nt.voucher_date BETWEEN ${period.from}::date AND ${period.to}::date
      UNION ALL
      SELECT nt.id, nt.tax_rounding, 1
        FROM nt
        JOIN app.voucher_reversals r ON r.company_id = app.current_company_id() AND r.original_id = nt.id
        JOIN app.vouchers rv ON rv.company_id = r.company_id AND rv.id = r.reversal_id
       WHERE rv.status = 'posted' AND rv.voucher_date BETWEEN ${period.from}::date AND ${period.to}::date
    ), lines AS (
      SELECT ev.sign, ev.tax_rounding, l.hsn_sac, l.item_id, l.company_id, l.tax_rate_percent,
             l.quantity, l.amount, l.cgst, l.sgst, l.igst
        FROM ev
        JOIN app.invoice_lines l ON l.company_id = app.current_company_id() AND l.voucher_id = ev.id AND l.tax_rate_id IS NOT NULL
      UNION ALL
      SELECT nev.sign, nev.tax_rounding, l.hsn_sac, l.item_id, l.company_id, l.tax_rate_percent,
             l.quantity, l.amount, l.cgst, l.sgst, l.igst
        FROM nev
        JOIN app.credit_debit_note_lines l ON l.company_id = app.current_company_id() AND l.voucher_id = nev.id AND l.tax_rate_id IS NOT NULL
    )
    SELECT coalesce(l.hsn_sac, '') AS hsn, coalesce(it.unit, '') AS unit, l.tax_rate_percent::numeric(6,3)::text AS rate_percent,
           coalesce(sum(l.sign * l.quantity), 0)::numeric(18,3)::text AS quantity, sum(l.sign * l.amount)::numeric(18,2)::text AS taxable,
           CASE WHEN bool_and(l.tax_rounding = 'per_tax_line') THEN sum(l.sign * l.cgst)::numeric(18,2)::text END AS cgst,
           CASE WHEN bool_and(l.tax_rounding = 'per_tax_line') THEN sum(l.sign * l.sgst)::numeric(18,2)::text END AS sgst,
           CASE WHEN bool_and(l.tax_rounding = 'per_tax_line') THEN sum(l.sign * l.igst)::numeric(18,2)::text END AS igst
      FROM lines l
      LEFT JOIN app.items it ON it.company_id = l.company_id AND it.id = l.item_id
     GROUP BY coalesce(l.hsn_sac, ''), coalesce(it.unit, ''), l.tax_rate_percent
     ORDER BY coalesce(l.hsn_sac, ''), coalesce(it.unit, ''), l.tax_rate_percent`;
  return rows.map((r) => ({
    hsn: r.hsn,
    unit: r.unit,
    ratePercent: r.rate_percent,
    quantity: r.quantity,
    taxable: r.taxable,
    cgst: r.cgst,
    sgst: r.sgst,
    igst: r.igst,
  }));
}

/** The movement of the six GST ledgers in the period, for the "ledger check" under the report. `null` until the ledgers are chosen. */
async function loadLedgerCheck(
  tx: Tx,
  period: Period,
  outward: GstSideTotals,
  inward: GstSideTotals,
): Promise<GstLedgerCheckRow[] | null> {
  const [chosen] = await tx.$queryRaw<{ ids: string[] }[]>`
    SELECT ARRAY[s.output_cgst_ledger_id::text, s.output_sgst_ledger_id::text, s.output_igst_ledger_id::text,
                 s.input_cgst_ledger_id::text, s.input_sgst_ledger_id::text, s.input_igst_ledger_id::text] AS ids
      FROM app.gst_settings s WHERE s.company_id = app.current_company_id()`;
  if (!chosen) return null;
  const ids = chosen.ids;
  const moved = await tx.$queryRaw<{ ledger_id: string; debit: string; credit: string }[]>`
    SELECT vl.ledger_id::text AS ledger_id, sum(vl.debit)::numeric(18,2)::text AS debit, sum(vl.credit)::numeric(18,2)::text AS credit
      FROM app.voucher_lines vl
      JOIN app.vouchers v ON v.company_id = vl.company_id AND v.id = vl.voucher_id
     WHERE vl.company_id = app.current_company_id() AND v.status = 'posted'
       AND v.voucher_date BETWEEN ${period.from}::date AND ${period.to}::date
       AND vl.ledger_id = ANY(${ids}::uuid[])
     GROUP BY vl.ledger_id`;
  const byLedger = new Map(moved.map((m) => [m.ledger_id, m]));
  const reportFigures = [outward.cgst, outward.sgst, outward.igst, inward.cgst, inward.sgst, inward.igst];
  return GST_LEDGER_SPECS.map((spec, i) => {
    const m = byLedger.get(ids[i] ?? "");
    const debit = m?.debit ?? "0.00";
    const credit = m?.credit ?? "0.00";
    const output = spec.nature === "liability";
    const ledger = lessBy(output ? credit : debit, output ? debit : credit);
    const report = reportFigures[i] ?? "0.00";
    return { label: spec.label, report, ledger, difference: lessBy(ledger, report) };
  });
}

function buildReport(
  period: Period,
  events: readonly GstEventRow[],
  untaxed: { sales: number; purchase: number },
  ledgerCheck: GstLedgerCheckRow[] | null,
): GstReport {
  const outwardRows = events.filter((e) => e.kind === "sales");
  const inwardRows = events.filter((e) => e.kind === "purchase");
  const outward = summariseByRate(outwardRows);
  const inward = summariseByRate(inwardRows);
  return {
    period,
    outward: { ...outward, ...countDocuments(events, "sales"), ...countNotes(events, "sales") },
    inward: { ...inward, ...countDocuments(events, "purchase"), ...countNotes(events, "purchase") },
    net: netOf(outward.total, inward.total),
    untaxedInvoices: untaxed,
    ledgerCheck,
  };
}

async function loadUntaxed(tx: Tx, period: Period): Promise<{ sales: number; purchase: number }> {
  const rows = await tx.$queryRaw<{ kind: string; n: number }[]>`
    SELECT i.kind, count(*)::int AS n
      FROM app.invoices i
      JOIN app.vouchers v ON v.company_id = i.company_id AND v.id = i.voucher_id
     WHERE i.company_id = app.current_company_id() AND NOT i.gst_taxed AND v.status = 'posted'
       AND v.voucher_date BETWEEN ${period.from}::date AND ${period.to}::date
     GROUP BY i.kind`;
  return {
    sales: rows.find((r) => r.kind === "sales")?.n ?? 0,
    purchase: rows.find((r) => r.kind === "purchase")?.n ?? 0,
  };
}

async function readScope(tx: Tx): Promise<GstReportView["scope"]> {
  const [row] = await tx.$queryRaw<{ scope: string | null }[]>`
    SELECT p.gst_scope AS scope FROM app.company_policies p WHERE p.company_id = app.current_company_id()`;
  return row?.scope === "tax_invoice_plus_returns" ? "tax_invoice_plus_returns" : "tax_invoice_only";
}

/**
 * The GST working paper of a period (needs `vouchers.view` and `accounts.view`; `null` = not found or not allowed). From POSTED
 * invoices and bills only. Available once the company is Regular with a GSTIN; before that `available` is false and there is no
 * report. A period with more rows than `GST_ROW_LIMIT` is `tooLarge`. NOT a return: it is not in the GSTN's format.
 */
export async function getGstReport(
  user: VerifiedUser,
  companyIdHint: string,
  period: Period,
): Promise<GstReportView | null> {
  return readInCompany(user, companyIdHint, "vouchers.view", async ({ tx, permissions }) => {
    if (!permissions.has("accounts.view")) return null;
    const registration = await loadRegistration(tx);
    const scope = await readScope(tx);
    const base = { registration, scope, permissions: [...permissions].sort() };
    const available = chargesTax(registration ? { type: registration.type, gstin: registration.gstin } : null);
    if (!available) return { ...base, available: false, report: null, tooLarge: false };
    const events = await loadEvents(tx, period, GST_ROW_LIMIT + 1);
    if (events.length > GST_ROW_LIMIT) return { ...base, available, report: null, tooLarge: true };
    const totals = {
      outward: summariseByRate(events.filter((e) => e.kind === "sales")).total,
      inward: summariseByRate(events.filter((e) => e.kind === "purchase")).total,
    };
    const check = await loadLedgerCheck(tx, period, totals.outward, totals.inward);
    return {
      ...base,
      available,
      report: buildReport(period, events, await loadUntaxed(tx, period), check),
      tooLarge: false,
    };
  });
}

/**
 * Everything the CSV working papers are made of, from ONE transaction so every file shows the same moment (needs `vouchers.view`
 * and `accounts.view`). `null` unless the company is Regular with a GSTIN AND chose "tax invoices and return working papers"
 * (GST scope): with "tax invoices only" no CSV exists. Too many rows is `null` as well (choose a shorter period).
 */
export async function getGstWorkingPapers(
  user: VerifiedUser,
  companyIdHint: string,
  period: Period,
): Promise<GstWorkingPapers | null> {
  return readInCompany(user, companyIdHint, "vouchers.view", async ({ tx, permissions }) => {
    if (!permissions.has("accounts.view")) return null;
    const registration = await loadRegistration(tx);
    if (!chargesTax(registration ? { type: registration.type, gstin: registration.gstin } : null)) return null;
    if ((await readScope(tx)) !== "tax_invoice_plus_returns") return null;
    const events = await loadEvents(tx, period, GST_ROW_LIMIT + 1);
    if (events.length > GST_ROW_LIMIT) return null;
    const totals = {
      outward: summariseByRate(events.filter((e) => e.kind === "sales")).total,
      inward: summariseByRate(events.filter((e) => e.kind === "purchase")).total,
    };
    const check = await loadLedgerCheck(tx, period, totals.outward, totals.inward);
    return {
      gstin: registration?.gstin ?? null,
      report: buildReport(period, events, await loadUntaxed(tx, period), check),
      events,
      hsn: await loadHsn(tx, period),
    };
  });
}
