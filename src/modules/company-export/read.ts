import "server-only";
import type { Tx } from "@/lib/db";
import { readAuditCsvRows, readRetention } from "@/modules/audit";
import { OPENING_NARRATION } from "@/modules/opening-balances";
import { GST_LEDGER_SPECS } from "@/modules/gst";
import { loadCompanyPolicies } from "@/modules/policies";
import { trialBalanceInTransaction } from "@/modules/reports";
import { AUDIT_CHUNK_ROWS, EXPORT_SCOPE, MAX_ROWS_PER_FILE, withinRowCap } from "./limits";
import type {
  AdjustmentLineRow,
  CompanyProfileRow,
  ExportData,
  ExportMoment,
  GroupRow,
  GstLedgerRow,
  GstRegistrationRow,
  InvoiceLineRow,
  InvoiceRow,
  InvoiceTaxLineRow,
  ItemRow,
  LedgerRow,
  MemberRow,
  MovementRow,
  NoteLineRow,
  NoteRow,
  NoteTaxLineRow,
  OpeningRow,
  PartyTaxRow,
  TaxRateRow,
  VoucherLineRow,
  VoucherRow,
  YearRow,
  YearTrialBalance,
} from "./types";

/**
 * Reads the whole company for the export (D-063), inside the company transaction the caller opened with `readInCompany`:
 * every query is the verified person's own (row-level security applies on top of the explicit company predicate), nothing
 * is written here, and no database function was added for it. Amounts and quantities are read as decimal TEXT; people are
 * read as NAMES only (no user id and no e-mail address leaves the database); instants are India time with the offset.
 *
 * GST RECORDS (workstream H) are read the same way: queries on the five GST tables and the GST columns of the invoices, in
 * THIS transaction. The GST module's own read functions each open a transaction of their own, so they could not give the same
 * moment as the rest of the copy; only its fixed list of the six ledger heads is reused. The tables are read with the permissions
 * the copy already requires (`vouchers.view` for the registration, the six ledgers, the rates and the tax lines; `accounts.view`
 * for a party's GSTIN), and the database applies its row-level policies on top. Nothing is worked out here: every figure is
 * the value saved with the invoice.
 *
 * ONE TRANSACTION, ONE MOMENT (workstream M, D-072). The caller opens the company transaction as `REPEATABLE READ, READ ONLY`
 * (`readInCompany(..., { snapshot: true })`): PostgreSQL takes one snapshot at the transaction's first statement and every
 * statement below sees exactly that, so a voucher another person posts while the files are being read cannot split a voucher
 * from its lines, and the earlier "read the counts again afterwards and read everything again if they moved" is gone. What
 * remains of the counts is their other use: the row cap is checked from them before anything heavy is read, and each file's
 * rows are compared with them afterwards (a difference is a defect of this reader, never of the books).
 */

/**
 * The counts of what the files will hold. Taken first and cheaply: each count stops at one row above the cap, so a company far
 * beyond the cap is refused after a bounded amount of work (about 0.1 s here for 114,000 audit rows), never after reading it.
 */
export interface Fingerprint {
  groups: number;
  ledgers: number;
  years: number;
  vouchers: number;
  voucherLines: number;
  invoices: number;
  invoiceLines: number;
  items: number;
  movements: number;
  adjustmentLines: number;
  rateRows: number;
  partyDetailRows: number;
  taxLineRows: number;
  notes: number;
  noteLines: number;
  noteTaxRows: number;
  members: number;
  audit: number;
  /** Not read any more (there is no second look at the books); optional only because an existing database test still builds one with it. */
  auditNewest?: string;
}

/** One more than the cap: counting stops here, which is all the cap check needs to know. */
const COUNT_STOP = MAX_ROWS_PER_FILE + 1;

async function fingerprint(tx: Tx): Promise<Fingerprint> {
  const [row] = await tx.$queryRaw<Fingerprint[]>`
    SELECT
           (SELECT count(*) FROM (SELECT 1 FROM app.account_groups WHERE company_id = app.current_company_id() LIMIT ${COUNT_STOP}::int) t)::int AS groups,
           (SELECT count(*) FROM (SELECT 1 FROM app.ledgers WHERE company_id = app.current_company_id() LIMIT ${COUNT_STOP}::int) t)::int AS ledgers,
           (SELECT count(*) FROM (SELECT 1 FROM app.financial_years WHERE company_id = app.current_company_id() LIMIT ${COUNT_STOP}::int) t)::int AS years,
           (SELECT count(*) FROM (SELECT 1 FROM app.vouchers WHERE company_id = app.current_company_id() LIMIT ${COUNT_STOP}::int) t)::int AS vouchers,
           (SELECT count(*) FROM (SELECT 1 FROM app.voucher_lines WHERE company_id = app.current_company_id() LIMIT ${COUNT_STOP}::int) t)::int AS "voucherLines",
           (SELECT count(*) FROM (SELECT 1 FROM app.invoices WHERE company_id = app.current_company_id() LIMIT ${COUNT_STOP}::int) t)::int AS invoices,
           (SELECT count(*) FROM (SELECT 1 FROM app.invoice_lines WHERE company_id = app.current_company_id() LIMIT ${COUNT_STOP}::int) t)::int AS "invoiceLines",
           (SELECT count(*) FROM (SELECT 1 FROM app.items WHERE company_id = app.current_company_id() LIMIT ${COUNT_STOP}::int) t)::int AS items,
           (SELECT count(*) FROM (SELECT 1 FROM app.stock_movements WHERE company_id = app.current_company_id() LIMIT ${COUNT_STOP}::int) t)::int AS movements,
           (SELECT count(*) FROM (SELECT 1 FROM app.stock_adjustment_lines WHERE company_id = app.current_company_id() LIMIT ${COUNT_STOP}::int) t)::int AS "adjustmentLines",
           (SELECT count(*) FROM (SELECT 1 FROM app.tax_rates WHERE company_id = app.current_company_id() LIMIT ${COUNT_STOP}::int) t)::int AS "rateRows",
           (SELECT count(*) FROM (SELECT 1 FROM app.party_tax_details WHERE company_id = app.current_company_id() LIMIT ${COUNT_STOP}::int) t)::int AS "partyDetailRows",
           (SELECT count(*) FROM (SELECT 1 FROM app.invoice_tax_lines WHERE company_id = app.current_company_id() LIMIT ${COUNT_STOP}::int) t)::int AS "taxLineRows",
           (SELECT count(*) FROM (SELECT 1 FROM app.credit_debit_notes WHERE company_id = app.current_company_id() LIMIT ${COUNT_STOP}::int) t)::int AS notes,
           (SELECT count(*) FROM (SELECT 1 FROM app.credit_debit_note_lines WHERE company_id = app.current_company_id() LIMIT ${COUNT_STOP}::int) t)::int AS "noteLines",
           (SELECT count(*) FROM (SELECT 1 FROM app.credit_debit_note_tax_lines WHERE company_id = app.current_company_id() LIMIT ${COUNT_STOP}::int) t)::int AS "noteTaxRows",
           (SELECT count(*) FROM (SELECT 1 FROM app.memberships WHERE company_id = app.current_company_id() LIMIT ${COUNT_STOP}::int) t)::int AS members,
           (SELECT count(*) FROM (SELECT 1 FROM app.audit_log WHERE company_id = app.current_company_id() LIMIT ${COUNT_STOP}::int) t)::int AS audit`;
  if (!row) throw new Error("company_export_fingerprint_missing");
  return row;
}

/** True when any file would exceed the row cap (checked from the counts, before the heavy reads). */
export function exceedsRowCap(f: Fingerprint): boolean {
  return [
    f.groups,
    f.ledgers,
    f.years,
    f.vouchers,
    f.voucherLines,
    f.invoices,
    f.invoiceLines,
    f.items,
    f.movements,
    f.adjustmentLines,
    f.rateRows,
    f.partyDetailRows,
    f.taxLineRows,
    f.notes,
    f.noteLines,
    f.noteTaxRows,
    f.members,
    f.audit,
  ].some((n) => !withinRowCap(n));
}

export type ReadOutcome = { kind: "data"; data: ExportData; moment: ExportMoment } | { kind: "too_large" };

async function readMoment(tx: Tx): Promise<ExportMoment> {
  const [row] = await tx.$queryRaw<ExportMoment[]>`
    WITH t AS (SELECT clock_timestamp() AS at)
    SELECT to_char(t.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS utc,
           to_char(t.at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS"+05:30"') AS ist
      FROM t`;
  if (!row) throw new Error("company_export_clock_missing");
  return row;
}

async function readCompany(tx: Tx): Promise<CompanyProfileRow> {
  const [row] = await tx.$queryRaw<CompanyProfileRow[]>`
    SELECT c.name, c.legal_name AS "legalName", c.base_currency AS "baseCurrency", c.fy_start_month::int AS "fyStartMonth",
           c.books_begin_date::text AS "booksBeginDate", c.is_active AS "isActive",
           to_char(c.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS"+05:30"') AS "createdAtIst"
      FROM app.companies c WHERE c.id = app.current_company_id()`;
  if (!row) throw new Error("company_export_company_missing");
  return row;
}

async function readYears(tx: Tx, retentionYears: number): Promise<YearRow[]> {
  // The same keep-until expression as `loadYearRetentions` in the audit module (a database test compares the two).
  return tx.$queryRaw<YearRow[]>`
    SELECT f.id::text AS id, f.label, f.start_date::text AS "startDate", f.end_date::text AS "endDate", f.status,
           f.status_reason AS "statusReason",
           to_char(f.status_changed_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS"+05:30"') AS "statusChangedAtIst",
           CASE WHEN f.status_changed_by IS NULL THEN NULL ELSE coalesce(u.full_name, '') END AS "statusChangedBy",
           f.audit_report_issued_on::text AS "auditReportIssuedOn",
           (f.audit_report_issued_on + make_interval(years => ${retentionYears}::int))::date::text AS "keepUntil"
      FROM app.financial_years f
      LEFT JOIN app.users u ON u.id = f.status_changed_by
     WHERE f.company_id = app.current_company_id()
     ORDER BY f.start_date, f.id`;
}

async function readGroups(tx: Tx): Promise<GroupRow[]> {
  return tx.$queryRaw<GroupRow[]>`
    WITH RECURSIVE tree AS (
      SELECT g.id, g.name::text AS path, 1 AS depth
        FROM app.account_groups g WHERE g.company_id = app.current_company_id() AND g.parent_id IS NULL
      UNION ALL
      SELECT c.id, t.path || ' / ' || c.name, t.depth + 1
        FROM app.account_groups c JOIN tree t ON c.parent_id = t.id
       WHERE c.company_id = app.current_company_id() AND t.depth < 12
    )
    SELECT g.id::text AS id, g.parent_id::text AS "parentId", g.name, t.path, g.nature,
           g.is_system AS "isSystem", g.is_active AS "isActive",
           to_char(g.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS"+05:30"') AS "createdAtIst",
           CASE WHEN g.created_by IS NULL THEN NULL ELSE coalesce(u.full_name, '') END AS "createdBy"
      FROM app.account_groups g
      LEFT JOIN tree t ON t.id = g.id
      LEFT JOIN app.users u ON u.id = g.created_by
     WHERE g.company_id = app.current_company_id()
     ORDER BY lower(coalesce(t.path, g.name)), g.id`;
}

async function readLedgers(tx: Tx): Promise<LedgerRow[]> {
  return tx.$queryRaw<LedgerRow[]>`
    WITH RECURSIVE tree AS (
      SELECT g.id, g.name::text AS path, 1 AS depth
        FROM app.account_groups g WHERE g.company_id = app.current_company_id() AND g.parent_id IS NULL
      UNION ALL
      SELECT c.id, t.path || ' / ' || c.name, t.depth + 1
        FROM app.account_groups c JOIN tree t ON c.parent_id = t.id
       WHERE c.company_id = app.current_company_id() AND t.depth < 12
    )
    SELECT l.id::text AS id, l.group_id::text AS "groupId", t.path AS "groupPath", l.name, l.code, l.description,
           l.party_kind AS "partyKind", l.is_active AS "isActive",
           to_char(l.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS"+05:30"') AS "createdAtIst",
           CASE WHEN l.created_by IS NULL THEN NULL ELSE coalesce(u.full_name, '') END AS "createdBy"
      FROM app.ledgers l
      LEFT JOIN tree t ON t.id = l.group_id
      LEFT JOIN app.users u ON u.id = l.created_by
     WHERE l.company_id = app.current_company_id()
     ORDER BY lower(l.name), l.id`;
}

/** The lines of the opening-balances journals: the same test the opening-balances screen uses (a non-discarded journal narrated exactly so, dated on the first day of a year). */
async function readOpeningBalances(tx: Tx): Promise<OpeningRow[]> {
  return tx.$queryRaw<OpeningRow[]>`
    SELECT fy.label AS "yearLabel", v.id::text AS "voucherId", v.number AS "voucherNumber", v.status AS "voucherStatus",
           v.voucher_date::text AS "voucherDate",
           EXISTS (SELECT 1 FROM app.voucher_reversals r WHERE r.company_id = v.company_id AND r.original_id = v.id) AS reversed,
           l.ledger_id::text AS "ledgerId", lg.name AS "ledgerName", l.debit::text AS debit, l.credit::text AS credit
      FROM app.vouchers v
      JOIN app.financial_years fy ON fy.company_id = v.company_id AND fy.start_date = v.voucher_date
      JOIN app.voucher_lines l ON l.company_id = v.company_id AND l.voucher_id = v.id
      JOIN app.ledgers lg ON lg.company_id = l.company_id AND lg.id = l.ledger_id
     WHERE v.company_id = app.current_company_id()
       AND v.voucher_type = 'journal' AND v.status <> 'discarded' AND v.narration = ${OPENING_NARRATION}::text
     ORDER BY fy.start_date, v.created_at, v.id, l.line_no`;
}

async function readVouchers(tx: Tx): Promise<VoucherRow[]> {
  return tx.$queryRaw<VoucherRow[]>`
    SELECT v.id::text AS id, v.voucher_type AS type, v.number, v.voucher_date::text AS date, fy.label AS "yearLabel",
           v.status, v.narration, v.replaces_voucher_id::text AS "replacesId",
           rv_of.original_id::text AS "reversesId", rv_by.reversal_id::text AS "reversedById", rv_by.reason AS "reversalReason",
           to_char(rv_by.reversed_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS"+05:30"') AS "reversedAtIst",
           CASE WHEN rv_by.reversed_by IS NULL THEN NULL ELSE coalesce(ur.full_name, '') END AS "reversedBy",
           v.is_year_end_closing AS "isYearEndClosing",
           to_char(v.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS"+05:30"') AS "createdAtIst",
           CASE WHEN v.created_by IS NULL THEN NULL ELSE coalesce(uc.full_name, '') END AS "createdBy",
           to_char(v.posted_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS"+05:30"') AS "postedAtIst",
           CASE WHEN v.posted_by IS NULL THEN NULL ELSE coalesce(up.full_name, '') END AS "postedBy",
           to_char(v.discarded_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS"+05:30"') AS "discardedAtIst",
           CASE WHEN v.discarded_by IS NULL THEN NULL ELSE coalesce(ud.full_name, '') END AS "discardedBy"
      FROM app.vouchers v
      LEFT JOIN app.financial_years fy ON fy.company_id = v.company_id AND fy.id = v.fy_id
      LEFT JOIN app.voucher_reversals rv_of ON rv_of.company_id = v.company_id AND rv_of.reversal_id = v.id
      LEFT JOIN app.voucher_reversals rv_by ON rv_by.company_id = v.company_id AND rv_by.original_id = v.id
      LEFT JOIN app.users uc ON uc.id = v.created_by
      LEFT JOIN app.users up ON up.id = v.posted_by
      LEFT JOIN app.users ud ON ud.id = v.discarded_by
      LEFT JOIN app.users ur ON ur.id = rv_by.reversed_by
     WHERE v.company_id = app.current_company_id()
     ORDER BY v.voucher_date, v.voucher_type, length(v.number), v.number, v.id`;
}

async function readVoucherLines(tx: Tx): Promise<VoucherLineRow[]> {
  return tx.$queryRaw<VoucherLineRow[]>`
    SELECT l.voucher_id::text AS "voucherId", v.number AS "voucherNumber", v.voucher_type AS "voucherType",
           v.voucher_date::text AS "voucherDate", v.status AS "voucherStatus", l.line_no::int AS "lineNo",
           l.ledger_id::text AS "ledgerId", lg.name AS "ledgerName", l.debit::text AS debit, l.credit::text AS credit,
           l.line_kind AS "lineKind", l.narration
      FROM app.voucher_lines l
      JOIN app.vouchers v ON v.company_id = l.company_id AND v.id = l.voucher_id
      JOIN app.ledgers lg ON lg.company_id = l.company_id AND lg.id = l.ledger_id
     WHERE l.company_id = app.current_company_id()
     ORDER BY v.voucher_date, v.voucher_type, length(v.number), v.number, v.id, l.line_no`;
}

async function readInvoices(tx: Tx): Promise<InvoiceRow[]> {
  return tx.$queryRaw<InvoiceRow[]>`
    SELECT i.voucher_id::text AS "voucherId", i.kind, v.number, v.voucher_date::text AS date, v.status,
           i.party_ledger_id::text AS "partyId", pl.name AS "partyName", i.due_date::text AS "dueDate",
           i.party_reference AS "partyReference", i.notes, i.subtotal::text AS subtotal, i.round_off::text AS "roundOff",
           i.total::text AS total, i.tax_total::text AS "taxTotal", i.gst_taxed AS "gstTaxed",
           i.tax_rounding AS "taxRounding", i.place_of_supply AS "placeOfSupply", i.company_gstin AS "companyGstin",
           i.company_state AS "companyState", i.party_gstin AS "partyGstin", i.party_state AS "partyState"
      FROM app.invoices i
      JOIN app.vouchers v ON v.company_id = i.company_id AND v.id = i.voucher_id
      JOIN app.ledgers pl ON pl.company_id = i.company_id AND pl.id = i.party_ledger_id
     WHERE i.company_id = app.current_company_id()
     ORDER BY v.voucher_date, i.kind, length(v.number), v.number, i.voucher_id`;
}

async function readInvoiceLines(tx: Tx): Promise<InvoiceLineRow[]> {
  return tx.$queryRaw<InvoiceLineRow[]>`
    SELECT il.voucher_id::text AS "voucherId", v.number AS "invoiceNumber", i.kind, il.line_no::int AS "lineNo",
           il.description, il.item_id::text AS "itemId", it.name AS "itemName", il.quantity::text AS quantity,
           il.rate::text AS rate, il.amount::text AS amount, il.ledger_id::text AS "ledgerId", lg.name AS "ledgerName",
           il.hsn_sac AS "hsnSac", il.tax_rate_id::text AS "taxRateId", tr.name AS "taxRateName",
           il.tax_rate_percent::numeric(6,3)::text AS "taxRatePercent",
           CASE WHEN il.tax_rate_id IS NULL THEN NULL ELSE il.amount::text END AS "taxableValue",
           il.cgst::text AS cgst, il.sgst::text AS sgst, il.igst::text AS igst
      FROM app.invoice_lines il
      JOIN app.invoices i ON i.company_id = il.company_id AND i.voucher_id = il.voucher_id
      JOIN app.vouchers v ON v.company_id = il.company_id AND v.id = il.voucher_id
      JOIN app.ledgers lg ON lg.company_id = il.company_id AND lg.id = il.ledger_id
      LEFT JOIN app.items it ON it.company_id = il.company_id AND it.id = il.item_id
      LEFT JOIN app.tax_rates tr ON tr.company_id = il.company_id AND tr.id = il.tax_rate_id
     WHERE il.company_id = app.current_company_id()
     ORDER BY v.voucher_date, i.kind, length(v.number), v.number, il.voucher_id, il.line_no`;
}

async function readItems(tx: Tx): Promise<ItemRow[]> {
  return tx.$queryRaw<ItemRow[]>`
    SELECT it.id::text AS id, it.name, it.code, it.unit, it.is_active AS "isActive",
           it.sale_rate::text AS "saleRate", it.purchase_rate::text AS "purchaseRate",
           coalesce(sp.qty::text, '0.000') AS "onHand", coalesce(sp.value::text, '0.00') AS "stockValue",
           to_char(it.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS"+05:30"') AS "createdAtIst",
           CASE WHEN it.created_by IS NULL THEN NULL ELSE coalesce(u.full_name, '') END AS "createdBy",
           it.hsn_sac AS "hsnSac", it.default_tax_rate_id::text AS "defaultTaxRateId", tr.name AS "defaultTaxRateName"
      FROM app.items it
      LEFT JOIN app.stock_positions sp ON sp.company_id = it.company_id AND sp.item_id = it.id
      LEFT JOIN app.users u ON u.id = it.created_by
      LEFT JOIN app.tax_rates tr ON tr.company_id = it.company_id AND tr.id = it.default_tax_rate_id
     WHERE it.company_id = app.current_company_id()
     ORDER BY lower(it.name), it.id`;
}

async function readMovements(tx: Tx): Promise<MovementRow[]> {
  return tx.$queryRaw<MovementRow[]>`
    SELECT m.posting_seq::text AS "postingSeq", m.id::text AS id, m.movement_date::text AS date,
           m.item_id::text AS "itemId", it.name AS "itemName", m.voucher_id::text AS "voucherId",
           v.number AS "voucherNumber", v.voucher_type AS "voucherType", m.line_no::int AS "lineNo",
           m.movement_type AS type, m.qty_in::text AS "qtyIn", m.qty_out::text AS "qtyOut",
           m.value_in::text AS "valueIn", m.value_out::text AS "valueOut",
           m.reverses_movement_id::text AS "reversesId",
           to_char(m.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS"+05:30"') AS "recordedAtIst"
      FROM app.stock_movements m
      JOIN app.items it ON it.company_id = m.company_id AND it.id = m.item_id
      JOIN app.vouchers v ON v.company_id = m.company_id AND v.id = m.voucher_id
     WHERE m.company_id = app.current_company_id()
     ORDER BY m.posting_seq`;
}

async function readAdjustmentLines(tx: Tx): Promise<AdjustmentLineRow[]> {
  return tx.$queryRaw<AdjustmentLineRow[]>`
    SELECT a.voucher_id::text AS "voucherId", v.number AS "voucherNumber", v.status AS "voucherStatus",
           v.voucher_date::text AS "voucherDate", a.line_no::int AS "lineNo", a.item_id::text AS "itemId",
           it.name AS "itemName", a.direction, a.quantity::text AS quantity, a.value::text AS value, a.reason
      FROM app.stock_adjustment_lines a
      JOIN app.vouchers v ON v.company_id = a.company_id AND v.id = a.voucher_id
      JOIN app.items it ON it.company_id = a.company_id AND it.id = a.item_id
     WHERE a.company_id = app.current_company_id()
     ORDER BY v.voucher_date, length(v.number), v.number, a.voucher_id, a.line_no`;
}

/** The company's GST registration as recorded, or `null` when none was (a company that never recorded GST). */
async function readGstRegistration(tx: Tx): Promise<GstRegistrationRow | null> {
  const [row] = await tx.$queryRaw<GstRegistrationRow[]>`
    SELECT r.registration_type AS type, r.gstin, r.state_code AS "stateCode",
           to_char(r.updated_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS"+05:30"') AS "updatedAtIst",
           CASE WHEN r.updated_by IS NULL THEN NULL ELSE coalesce(u.full_name, '') END AS "updatedBy"
      FROM app.gst_registration r
      LEFT JOIN app.users u ON u.id = r.updated_by
     WHERE r.company_id = app.current_company_id()`;
  return row ?? null;
}

/** The six ledgers the company chose for GST, in the fixed order of the GST module's list; empty until they were chosen. */
async function readGstLedgers(tx: Tx): Promise<GstLedgerRow[]> {
  const [chosen] = await tx.$queryRaw<{ ids: string[] }[]>`
    SELECT ARRAY[s.output_cgst_ledger_id::text, s.output_sgst_ledger_id::text, s.output_igst_ledger_id::text,
                 s.input_cgst_ledger_id::text, s.input_sgst_ledger_id::text, s.input_igst_ledger_id::text] AS ids
      FROM app.gst_settings s WHERE s.company_id = app.current_company_id()`;
  if (!chosen) return [];
  const named = await tx.$queryRaw<{ id: string; name: string; isActive: boolean }[]>`
    SELECT l.id::text AS id, l.name, l.is_active AS "isActive"
      FROM app.ledgers l WHERE l.company_id = app.current_company_id() AND l.id = ANY(${chosen.ids}::uuid[])`;
  const byId = new Map(named.map((n) => [n.id, n]));
  return GST_LEDGER_SPECS.flatMap((spec, i): GstLedgerRow[] => {
    const ledgerId = chosen.ids[i] ?? "";
    const found = byId.get(ledgerId);
    return found ? [{ head: spec.label, ledgerId, ledgerName: found.name, isActive: found.isActive }] : [];
  });
}

async function readTaxRates(tx: Tx): Promise<TaxRateRow[]> {
  return tx.$queryRaw<TaxRateRow[]>`
    SELECT t.id::text AS id, t.name, t.rate_percent::numeric(6,3)::text AS "ratePercent", t.is_active AS "isActive",
           to_char(t.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS"+05:30"') AS "createdAtIst",
           CASE WHEN t.created_by IS NULL THEN NULL ELSE coalesce(u.full_name, '') END AS "createdBy",
           to_char(t.updated_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS"+05:30"') AS "updatedAtIst"
      FROM app.tax_rates t
      LEFT JOIN app.users u ON u.id = t.created_by
     WHERE t.company_id = app.current_company_id()
     ORDER BY t.rate_percent, lower(t.name), t.id`;
}

async function readPartyTax(tx: Tx): Promise<PartyTaxRow[]> {
  return tx.$queryRaw<PartyTaxRow[]>`
    SELECT p.ledger_id::text AS "ledgerId", l.name AS "partyName", l.party_kind AS "partyKind", p.gstin,
           p.state_code AS "stateCode",
           to_char(p.updated_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS"+05:30"') AS "updatedAtIst",
           CASE WHEN p.updated_by IS NULL THEN NULL ELSE coalesce(u.full_name, '') END AS "updatedBy"
      FROM app.party_tax_details p
      JOIN app.ledgers l ON l.company_id = p.company_id AND l.id = p.ledger_id
      LEFT JOIN app.users u ON u.id = p.updated_by
     WHERE p.company_id = app.current_company_id()
     ORDER BY lower(l.name), p.ledger_id`;
}

/** The tax of each invoice per rate as it was saved (drafts included: the status says so). */
async function readInvoiceTaxLines(tx: Tx): Promise<InvoiceTaxLineRow[]> {
  return tx.$queryRaw<InvoiceTaxLineRow[]>`
    SELECT t.voucher_id::text AS "voucherId", v.number AS "invoiceNumber", i.kind, v.status, v.voucher_date::text AS date,
           t.rate_percent::numeric(6,3)::text AS "ratePercent", t.taxable::text AS taxable, t.cgst::text AS cgst,
           t.sgst::text AS sgst, t.igst::text AS igst
      FROM app.invoice_tax_lines t
      JOIN app.invoices i ON i.company_id = t.company_id AND i.voucher_id = t.voucher_id
      JOIN app.vouchers v ON v.company_id = t.company_id AND v.id = t.voucher_id
     WHERE t.company_id = app.current_company_id()
     ORDER BY v.voucher_date, i.kind, length(v.number), v.number, t.voucher_id, t.rate_percent`;
}

/** Credit and debit notes, drafts included (the status says so), with the number of the invoice or bill each is against. */
async function readNotes(tx: Tx): Promise<NoteRow[]> {
  return tx.$queryRaw<NoteRow[]>`
    SELECT n.voucher_id::text AS "voucherId", n.kind, v.number, v.voucher_date::text AS date, v.status,
           n.original_voucher_id::text AS "originalVoucherId", ov.number AS "originalNumber",
           n.party_ledger_id::text AS "partyId", pl.name AS "partyName", n.reason,
           n.subtotal::text AS subtotal, n.tax_total::text AS "taxTotal", n.round_off::text AS "roundOff",
           n.total::text AS total, n.gst_taxed AS "gstTaxed", n.tax_rounding AS "taxRounding",
           n.place_of_supply AS "placeOfSupply", n.company_gstin AS "companyGstin", n.company_state AS "companyState",
           n.party_gstin AS "partyGstin", n.party_state AS "partyState"
      FROM app.credit_debit_notes n
      JOIN app.vouchers v ON v.company_id = n.company_id AND v.id = n.voucher_id
      JOIN app.vouchers ov ON ov.company_id = n.company_id AND ov.id = n.original_voucher_id
      JOIN app.ledgers pl ON pl.company_id = n.company_id AND pl.id = n.party_ledger_id
     WHERE n.company_id = app.current_company_id()
     ORDER BY v.voucher_date, n.kind, length(v.number), v.number, n.voucher_id`;
}

async function readNoteLines(tx: Tx): Promise<NoteLineRow[]> {
  return tx.$queryRaw<NoteLineRow[]>`
    SELECT nl.voucher_id::text AS "voucherId", v.number AS "noteNumber", n.kind, nl.line_no::int AS "lineNo",
           nl.original_line_no::int AS "originalLineNo", nl.mode, nl.description, nl.item_id::text AS "itemId",
           it.name AS "itemName", nl.quantity::text AS quantity, nl.rate::text AS rate, nl.amount::text AS amount,
           nl.ledger_id::text AS "ledgerId", lg.name AS "ledgerName", nl.hsn_sac AS "hsnSac",
           nl.tax_rate_id::text AS "taxRateId", tr.name AS "taxRateName",
           nl.tax_rate_percent::numeric(6,3)::text AS "taxRatePercent",
           nl.cgst::text AS cgst, nl.sgst::text AS sgst, nl.igst::text AS igst
      FROM app.credit_debit_note_lines nl
      JOIN app.credit_debit_notes n ON n.company_id = nl.company_id AND n.voucher_id = nl.voucher_id
      JOIN app.vouchers v ON v.company_id = nl.company_id AND v.id = nl.voucher_id
      JOIN app.ledgers lg ON lg.company_id = nl.company_id AND lg.id = nl.ledger_id
      LEFT JOIN app.items it ON it.company_id = nl.company_id AND it.id = nl.item_id
      LEFT JOIN app.tax_rates tr ON tr.company_id = nl.company_id AND tr.id = nl.tax_rate_id
     WHERE nl.company_id = app.current_company_id()
     ORDER BY v.voucher_date, n.kind, length(v.number), v.number, nl.voucher_id, nl.line_no`;
}

/** The tax of each note per rate as it was saved (drafts included: the status says so). */
async function readNoteTaxLines(tx: Tx): Promise<NoteTaxLineRow[]> {
  return tx.$queryRaw<NoteTaxLineRow[]>`
    SELECT t.voucher_id::text AS "voucherId", v.number AS "noteNumber", n.kind, v.status, v.voucher_date::text AS date,
           t.rate_percent::numeric(6,3)::text AS "ratePercent", t.taxable::text AS taxable, t.cgst::text AS cgst,
           t.sgst::text AS sgst, t.igst::text AS igst
      FROM app.credit_debit_note_tax_lines t
      JOIN app.credit_debit_notes n ON n.company_id = t.company_id AND n.voucher_id = t.voucher_id
      JOIN app.vouchers v ON v.company_id = t.company_id AND v.id = t.voucher_id
     WHERE t.company_id = app.current_company_id()
     ORDER BY v.voucher_date, n.kind, length(v.number), v.number, t.voucher_id, t.rate_percent`;
}

/** Name, role, state and the day added: NOT the e-mail address and NOT the user id (neither is selected). */
async function readMembers(tx: Tx): Promise<MemberRow[]> {
  return tx.$queryRaw<MemberRow[]>`
    SELECT coalesce(u.full_name, '') AS name, r.name AS role, m.status,
           to_char(m.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS"+05:30"') AS "addedAtIst"
      FROM app.memberships m
      LEFT JOIN app.users u ON u.id = m.user_id
      LEFT JOIN app.roles r ON r.id = m.role_id
     WHERE m.company_id = app.current_company_id()
     ORDER BY CASE m.status WHEN 'active' THEN 0 WHEN 'invited' THEN 1 ELSE 2 END,
              lower(coalesce(u.full_name, '')), m.created_at, m.id`;
}

/**
 * Everything, in the order the files are listed. `ctx.tx` must be a company transaction opened by `readInCompany` whose
 * caller has checked the permissions the reads need (see `index.ts`).
 */
export async function readCompanyData(tx: Tx): Promise<ReadOutcome> {
  const counts = await fingerprint(tx);
  if (exceedsRowCap(counts)) return { kind: "too_large" };
  const moment = await readMoment(tx);
  const company = await readCompany(tx);
  const policies = await loadCompanyPolicies(tx);
  const retention = await readRetention(tx);
  const years = await readYears(tx, retention.years);
  const groups = await readGroups(tx);
  const ledgers = await readLedgers(tx);
  const openingBalances = await readOpeningBalances(tx);
  const vouchers = await readVouchers(tx);
  const voucherLines = await readVoucherLines(tx);
  const invoices = await readInvoices(tx);
  const invoiceLines = await readInvoiceLines(tx);
  const items = await readItems(tx);
  const movements = await readMovements(tx);
  const adjustmentLines = await readAdjustmentLines(tx);
  const gstRegistration = await readGstRegistration(tx);
  const gstLedgers = await readGstLedgers(tx);
  const taxRates = await readTaxRates(tx);
  const partyTax = await readPartyTax(tx);
  const invoiceTaxLines = await readInvoiceTaxLines(tx);
  const notes = await readNotes(tx);
  const noteLines = await readNoteLines(tx);
  const noteTaxLines = await readNoteTaxLines(tx);
  const members = await readMembers(tx);
  const trialBalances: YearTrialBalance[] = [];
  for (const year of years) {
    const report = await trialBalanceInTransaction(tx, { from: year.startDate, to: year.endDate });
    trialBalances.push({ yearLabel: year.label, startDate: year.startDate, endDate: year.endDate, report });
  }
  const auditCsv = await readAuditCsvRows(tx, AUDIT_CHUNK_ROWS);

  // The rows read must be exactly the rows counted at the start of THIS snapshot: a difference is a defect of this reader
  // (or a transaction that is not a snapshot), not a change of the books.
  const counted: [number, number][] = [
    [groups.length, counts.groups],
    [ledgers.length, counts.ledgers],
    [years.length, counts.years],
    [vouchers.length, counts.vouchers],
    [voucherLines.length, counts.voucherLines],
    [invoices.length, counts.invoices],
    [invoiceLines.length, counts.invoiceLines],
    [items.length, counts.items],
    [movements.length, counts.movements],
    [adjustmentLines.length, counts.adjustmentLines],
    [taxRates.length, counts.rateRows],
    [partyTax.length, counts.partyDetailRows],
    [invoiceTaxLines.length, counts.taxLineRows],
    [notes.length, counts.notes],
    [noteLines.length, counts.noteLines],
    [noteTaxLines.length, counts.noteTaxRows],
    [members.length, counts.members],
    [auditCsv.length - 1, counts.audit],
  ];
  if (counted.some(([read, expected]) => read !== expected)) throw new Error("company_export_row_count_mismatch");

  return {
    kind: "data",
    moment,
    data: {
      company,
      policies,
      years,
      groups,
      ledgers,
      openingBalances,
      vouchers,
      voucherLines,
      invoices,
      invoiceLines,
      items,
      movements,
      adjustmentLines,
      gstRegistration,
      gstLedgers,
      taxRates,
      partyTax,
      invoiceTaxLines,
      notes,
      noteLines,
      noteTaxLines,
      members,
      trialBalances,
      auditCsv,
    },
  };
}

/** What the export page shows: the company's name, its retention period and the last time the copy was downloaded. */
export interface ExportPageRead {
  companyName: string;
  retentionYears: number;
  /** The newest `company data export` event, or `null` when none was recorded. `actor` is a NAME (or `null`). */
  last: { atUtc: string; actor: string | null } | null;
}

export async function readExportPage(tx: Tx): Promise<ExportPageRead> {
  const company = await readCompany(tx);
  const retention = await readRetention(tx);
  const [last] = await tx.$queryRaw<{ atUtc: string; actor: string | null }[]>`
    SELECT to_char(a.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "atUtc",
           CASE WHEN a.actor_user_id IS NULL THEN NULL ELSE coalesce(a.actor_name, u.full_name, '') END AS actor
      FROM app.audit_log a
      LEFT JOIN app.users u ON u.id = a.actor_user_id
     WHERE a.company_id = app.current_company_id() AND a.source = 'app' AND a.action = 'audit.exported'
       AND a.details ->> 'scope' = ${EXPORT_SCOPE}::text
     ORDER BY a.id DESC
     LIMIT 1`;
  return { companyName: company.name, retentionYears: retention.years, last: last ?? null };
}
