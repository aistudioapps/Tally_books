import "server-only";
import type { z } from "zod";
import type { VerifiedUser } from "@/lib/auth/verified-user.server";
import { refused, type ActionResult } from "@/lib/kg-errors";
import { Money, type TaxRounding } from "@/lib/money";
import type { Permission } from "@/lib/permissions";
import { readInCompany, writeInCompany, type CompanyContext } from "@/lib/tenant.server";
import { isPartyKind, type PartyKind } from "@/modules/parties";
import {
  isVoucherStatus,
  todayInIndia,
  type LedgerOption,
  type VoucherRef,
  type VoucherStatus,
  type YearOption,
} from "@/modules/vouchers";
import {
  AGE_BUCKETS,
  AGEING_RULE_NOTE,
  allocateOldestFirst,
  amountInWords,
  DEFAULT_PARTY_KIND,
  isInvoiceKind,
  ROUND_OFF_LEDGER_NAME,
  type AgeBucket,
  type AllocatedInvoice,
  type InvoiceKind,
  type PaymentStatus,
} from "./model";
import {
  createRoundOffSchema,
  invoiceListQuerySchema,
  isValidIsoDate,
  likePattern,
  roundOffLedgerSchema,
  saveInvoiceSchema,
  tokenForInvalid,
  type SaveInvoiceInput,
} from "./schemas";

/**
 * PUBLISHED API of the invoices module (Phase 3a, D-058; docs/features/3a-invoices.md). Every data function is server-only,
 * takes the VERIFIED user and a company id that is only a selection HINT (TIR-002 / TIR-003), and either returns a typed
 * view (`null` = not found or not allowed: render the same 404, SD-12) or an `ActionResult` (`{ ok: true, value }` or
 * `{ ok: false, token, error }` with a fixed message). Amounts are decimal STRINGS ("1234.00"), never numbers.
 *
 *   saveInvoiceDraft(user, companyIdHint, raw: unknown): Promise<ActionResult<string>>                       // voucher id; vouchers.create
 *   saveAndPostInvoice(user, companyIdHint, raw: unknown): Promise<ActionResult<{ id: string; number: string }>>   // vouchers.post
 *   getInvoice(user, companyIdHint, voucherId: string): Promise<InvoiceView | null>                            // vouchers.view
 *   listInvoices(user, companyIdHint, filters?: InvoiceListFilters): Promise<InvoiceListView | null>           // vouchers.view
 *   getInvoiceFormData(user, companyIdHint, kind: string): Promise<InvoiceFormData | null>                     // vouchers.create
 *   listPartiesForInvoice(user, companyIdHint, kind: string): Promise<InvoicePartyOption[] | null>             // vouchers.create
 *   getRoundOffSetting(user, companyIdHint): Promise<RoundOffView | null>                                      // vouchers.view
 *   setRoundOffLedger(user, companyIdHint, raw: unknown): Promise<ActionResult>                               // company.update; raw = { ledgerId }
 *   createRoundOffLedger(user, companyIdHint, raw: unknown): Promise<ActionResult<string>>                    // company.update + accounts.manage; raw = { groupId }
 *   getAgeing(user, companyIdHint, options: { kind?: string | null; asOf?: string | null }): Promise<AgeingReport | null>
 *                                                                                                              // vouchers.view + accounts.view
 *
 * Discard, post, reverse and "create replacement draft" are the voucher functions of `@/modules/vouchers`, unchanged
 * (`discardDraft`, `postVoucher`, `reverseVoucher`, `createReplacementDraft`): the database copies the invoice header and
 * lines into the replacement. A reversal of an invoice is an ordinary posted voucher of the same type WITHOUT an invoice
 * header: `getInvoice` returns `null` for it, so link to `/vouchers/<id>` for reversal vouchers (`InvoiceDetail.reversedBy`).
 *
 * Pure helpers and constants (client-safe ones are ALSO in `@/lib/money`: `lineAmount`, `checkLine`, `previewTotals`):
 *   lineAmount, checkLine, previewTotals, invoiceStatus, allocateOldestFirst, ageBucket, daysBetween, amountInWords,
 *   INVOICE_KINDS, INVOICE_KIND_LABELS, INVOICE_DOCUMENT_TITLES, INVOICE_PARTY_LABELS, DEFAULT_PARTY_KIND, PAYMENT_STATUS_LABELS,
 *   AGE_BUCKETS, AGE_BUCKET_LABELS, AGEING_RULE_NOTE, EARLIER_BALANCE_LABEL, NO_GST_NOTE, ROUND_OFF_LEDGER_NAME, INVOICE_NOTICES,
 *   isInvoiceKind, isInvoiceNotice, invoiceNumberLabel, invoiceTitle, parseInvoiceListQuery, and the limits (MAX_INVOICE_LINES ...).
 *
 * The rules (exact `quantity x rate`, CA-12 rounding of the TOTAL only, the generated postings, immutability once posted,
 * gapless never-reassigned numbers) live in the database; this module only calls the reviewed functions. GST (Phase 4,
 * D-065; docs/features/4-gst.md; NOT CA-verified): a line may carry a tax rate and an HSN/SAC and the invoice a place of
 * supply; when the company is Regular with a GSTIN the database works the CGST/SGST or IGST out under the company's
 * `tax_rounding` option and posts it (`InvoiceDetail.gst`); a company that is not, or an invoice whose lines carry no rate,
 * is exactly the untaxed document it always was. No discount, TDS/TCS, cess or credit note exists: none is specified.
 * Stock (Phase 3b, D-064) is the `@/modules/stock` module; an invoice line may carry an item.
 */

export {
  AGE_BUCKET_LABELS,
  AGE_BUCKETS,
  AGEING_RULE_NOTE,
  ageBucket,
  allocateOldestFirst,
  amountInWords,
  checkLine,
  DEFAULT_PARTY_KIND,
  daysBetween,
  EARLIER_BALANCE_LABEL,
  INVOICE_DOCUMENT_TITLES,
  INVOICE_KIND_LABELS,
  INVOICE_KINDS,
  INVOICE_NOTICES,
  INVOICE_PARTY_LABELS,
  invoiceNumberLabel,
  invoiceStatus,
  invoiceTitle,
  isInvoiceKind,
  isInvoiceNotice,
  lineAmount,
  MAX_DESCRIPTION_LENGTH,
  MAX_INVOICE_LINES,
  MAX_NOTES_LENGTH,
  MAX_REFERENCE_LENGTH,
  NO_GST_NOTE,
  PAYMENT_STATUS_LABELS,
  PAYMENT_STATUSES,
  previewTotals,
  ROUND_OFF_LEDGER_NAME,
  type AgeBucket,
  type AgeingInput,
  type AllocatedInvoice,
  type Allocation,
  type InvoiceKind,
  type InvoiceNotice,
  type LineCheck,
  type LineProblem,
  type PaymentStatus,
  type TotalsBlocker,
  type TotalsPreview,
} from "./model";
export {
  DEFAULT_INVOICE_PAGE_SIZE,
  escapeLike,
  INVOICE_LIST_STATUSES,
  INVOICE_PAGE_SIZES,
  INVOICE_SORT_DIRECTIONS,
  INVOICE_SORTS,
  MAX_INVOICE_SEARCH_LENGTH,
  parseInvoiceListQuery,
  type InvoiceListQuery,
  type InvoiceSort,
  type InvoiceSortDirection,
} from "./schemas";

type Tx = CompanyContext["tx"];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ref = (id: string | null, number: string | null): VoucherRef | null => (id ? { id, number } : null);

// ---------------------------------------------------------------------------------------------------------------------
// Shared reads: open invoices, party balances, payment status
// ---------------------------------------------------------------------------------------------------------------------

interface OpenInvoiceRow {
  party_id: string;
  id: string;
  number: string | null;
  date: string;
  due_date: string | null;
  total: string;
}

/**
 * The posted invoices of one kind that are NOT reversed as at `asOf` (a reversal counts only once its own date has come),
 * oldest first. `asOf` null = no date limit. `partyIds` null = every party.
 *
 * `total` is the invoice's total LESS the total of every live credit note (sales) or debit note (purchase) raised against it
 * (Phase 3d, D-068, option B): a note that is posted, dated on or before `asOf` and not reversed as at `asOf` (a note's reversal
 * counts only once its own date has come). The party ledger already carries the note, so the open amounts keep adding up to what
 * the party owes. An invoice the notes bring to nothing is not open any more. With no notes the rows are exactly what they were.
 */
async function loadOpenInvoices(
  tx: Tx,
  kind: InvoiceKind,
  asOf: string | null,
  partyIds: readonly string[] | null,
): Promise<OpenInvoiceRow[]> {
  const everyone = partyIds === null;
  const ids = partyIds === null ? [] : [...partyIds];
  if (!everyone && ids.length === 0) return [];
  return tx.$queryRaw<OpenInvoiceRow[]>`
    SELECT o.party_id, o.id, o.number, o.date, o.due_date, o.total::numeric(18,2)::text AS total
      FROM (
        SELECT i.party_ledger_id::text AS party_id, v.id::text AS id, v.number, v.voucher_date::text AS date,
               i.due_date::text AS due_date, v.voucher_date AS sort_date, v.posted_at AS sort_posted_at, v.id AS sort_id,
               greatest(i.total - coalesce((
                 SELECT sum(n.total)
                   FROM app.credit_debit_notes n
                   JOIN app.vouchers nv ON nv.company_id = n.company_id AND nv.id = n.voucher_id
                  WHERE n.company_id = i.company_id AND n.original_voucher_id = v.id AND nv.status = 'posted'
                    AND (${asOf}::date IS NULL OR nv.voucher_date <= ${asOf}::date)
                    AND NOT EXISTS (
                          SELECT 1 FROM app.voucher_reversals nr
                            JOIN app.vouchers nrv ON nrv.company_id = nr.company_id AND nrv.id = nr.reversal_id
                           WHERE nr.company_id = nv.company_id AND nr.original_id = nv.id
                             AND (${asOf}::date IS NULL OR nrv.voucher_date <= ${asOf}::date))), 0), 0) AS total
          FROM app.invoices i
          JOIN app.vouchers v ON v.company_id = i.company_id AND v.id = i.voucher_id
         WHERE i.company_id = app.current_company_id() AND i.kind = ${kind}::text AND v.status = 'posted'
           AND (${everyone}::boolean OR i.party_ledger_id = ANY(${ids}::uuid[]))
           AND (${asOf}::date IS NULL OR v.voucher_date <= ${asOf}::date)
           AND NOT EXISTS (
                 SELECT 1 FROM app.voucher_reversals r
                   JOIN app.vouchers rv ON rv.company_id = r.company_id AND rv.id = r.reversal_id
                  WHERE r.company_id = v.company_id AND r.original_id = v.id
                    AND (${asOf}::date IS NULL OR rv.voucher_date <= ${asOf}::date))
      ) o
     WHERE o.total > 0
     ORDER BY o.sort_date, o.sort_posted_at, o.sort_id`;
}

/**
 * The open invoices grouped by party, built ONCE (each party's list keeps the oldest-first order of `open`). Picking a party's
 * invoices with `open.filter(...)` inside a loop over the parties was O(parties x invoices): 2,000 parties against 11,759
 * invoices at 200,000 posted lines (docs/performance-baseline.md, finding F-6).
 */
function groupByParty(open: readonly OpenInvoiceRow[]): Map<string, OpenInvoiceRow[]> {
  const byParty = new Map<string, OpenInvoiceRow[]>();
  for (const row of open) {
    const list = byParty.get(row.party_id);
    if (list) list.push(row);
    else byParty.set(row.party_id, [row]);
  }
  return byParty;
}

/** Net debit minus credit of POSTED lines on each of these ledgers as at `asOf` (null = no limit): the Parties / Trial Balance logic. */
async function loadNetBalances(tx: Tx, asOf: string | null, ledgerIds: readonly string[]): Promise<Map<string, Money>> {
  if (ledgerIds.length === 0) return new Map();
  const ids = [...ledgerIds];
  const rows = await tx.$queryRaw<{ ledger_id: string; net: string }[]>`
    SELECT vl.ledger_id::text AS ledger_id, (sum(vl.debit) - sum(vl.credit))::numeric(18,2)::text AS net
      FROM app.voucher_lines vl
      JOIN app.vouchers v ON v.company_id = vl.company_id AND v.id = vl.voucher_id
     WHERE vl.company_id = app.current_company_id() AND v.status = 'posted'
       AND vl.ledger_id = ANY(${ids}::uuid[])
       AND (${asOf}::date IS NULL OR v.voucher_date <= ${asOf}::date)
     GROUP BY vl.ledger_id`;
  return new Map(rows.map((r) => [r.ledger_id, Money.parse(r.net)]));
}

/** The balance in the natural direction of the document: receivable for sales (debit - credit), payable for purchases. */
const naturalBalance = (kind: InvoiceKind, net: Money | undefined): Money =>
  net === undefined ? Money.ZERO : kind === "sales" ? net : net.neg();

export interface PaymentInfo {
  status: PaymentStatus;
  paid: string;
  outstanding: string;
}

/**
 * The derived payment status of posted, not-reversed invoices of ONE kind, from the SAME oldest-first function the ageing
 * report uses (all posted entries, no date limit). Keyed by voucher id.
 */
async function paymentStatuses(
  tx: Tx,
  kind: InvoiceKind,
  partyIds: readonly string[],
): Promise<Map<string, PaymentInfo>> {
  const unique = [...new Set(partyIds)];
  const result = new Map<string, PaymentInfo>();
  if (unique.length === 0) return result;
  const open = await loadOpenInvoices(tx, kind, null, unique);
  const net = await loadNetBalances(tx, null, unique);
  const today = todayInIndia();
  const openByParty = groupByParty(open);
  for (const partyId of unique) {
    const allocation = allocateOldestFirst({
      balance: naturalBalance(kind, net.get(partyId)).toString(),
      invoices: (openByParty.get(partyId) ?? []).map((o) => ({
        id: o.id,
        number: o.number,
        date: o.date,
        dueDate: o.due_date,
        total: o.total,
      })),
      asOf: today,
    });
    for (const i of allocation.invoices)
      result.set(i.id, { status: i.status, paid: i.paid, outstanding: i.outstanding });
  }
  return result;
}

// ---------------------------------------------------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------------------------------------------------

export interface InvoiceListFilters {
  kind?: string | null;
  status?: string | null;
  /** The party (customer or supplier ledger) to show. */
  party?: string | null;
  /** Invoice date range as "YYYY-MM-DD", both ends inclusive. */
  from?: string | null;
  to?: string | null;
  /** Case-insensitive text found in the number, the party's name or the party reference. */
  q?: string | null;
  /** "date" (default), "number" or "total"; the direction is "asc" or "desc" (default). */
  sort?: string | null;
  dir?: string | null;
  page?: number | string | null;
  /** Rows per page: 10, 25, 50 or 100 (default 50). */
  size?: number | string | null;
}

export interface InvoiceSummary {
  /** The voucher id: open it at `/invoices/<id>`. */
  id: string;
  kind: InvoiceKind;
  status: VoucherStatus;
  /** `null` while a draft. */
  number: string | null;
  date: string;
  dueDate: string | null;
  partyId: string;
  /** The party's name; a person who may not see the chart gets a neutral word instead. */
  partyName: string;
  partyReference: string | null;
  /** The whole-rupee total, a decimal string. */
  total: string;
  reversedBy: VoucherRef | null;
  replaces: VoucherRef | null;
  /** Unpaid / Partly paid / Paid for a posted invoice that is not reversed; `null` for drafts, discarded and reversed ones. */
  payment: PaymentInfo | null;
}

export interface InvoiceListView {
  invoices: InvoiceSummary[];
  permissions: readonly Permission[];
  matchCount: number;
  page: number;
  pageCount: number;
  /** Rows per page. */
  limit: number;
  /** The sum of the totals of every invoice that matches the filters (all pages), excluding discarded drafts. */
  matchedTotal: string;
}

/**
 * Invoices and bills of a company (needs `vouchers.view`), newest first unless sorted otherwise, one page at a time; `null`
 * = not found / not allowed. Every filter is validated and reaches the database as a bound parameter; the sort is chosen
 * from a fixed list, so no part of the SQL is built from input.
 */
export async function listInvoices(
  user: VerifiedUser,
  companyIdHint: string,
  filters: InvoiceListFilters = {},
): Promise<InvoiceListView | null> {
  const query = invoiceListQuerySchema.parse({
    kind: filters.kind,
    status: filters.status,
    party: filters.party,
    q: filters.q,
    from: filters.from,
    to: filters.to,
    sort: filters.sort,
    dir: filters.dir,
    page: filters.page,
    size: filters.size,
  });
  const { kind, status, party, from, to, sort, dir } = query;
  const pattern = likePattern(query.q);
  const limit = query.size;
  return readInCompany(user, companyIdHint, "vouchers.view", async ({ tx, permissions }) => {
    const [counted] = await tx.$queryRaw<{ n: number; matched: string }[]>`
      SELECT count(*)::int AS n,
             coalesce(sum(i.total) FILTER (WHERE v.status <> 'discarded'), 0)::numeric(18,2)::text AS matched
        FROM app.invoices i
        JOIN app.vouchers v ON v.company_id = i.company_id AND v.id = i.voucher_id
        LEFT JOIN app.ledgers p ON p.company_id = i.company_id AND p.id = i.party_ledger_id
       WHERE i.company_id = app.current_company_id()
         AND (${kind}::text IS NULL OR i.kind = ${kind}::text)
         AND (${status}::text IS NULL OR v.status = ${status}::text)
         AND (${party}::uuid IS NULL OR i.party_ledger_id = ${party}::uuid)
         AND (${from}::date IS NULL OR v.voucher_date >= ${from}::date)
         AND (${to}::date IS NULL OR v.voucher_date <= ${to}::date)
         AND (${pattern}::text IS NULL OR v.number ILIKE ${pattern}::text ESCAPE '!' OR p.name ILIKE ${pattern}::text ESCAPE '!'
              OR i.party_reference ILIKE ${pattern}::text ESCAPE '!')`;
    const matchCount = counted?.n ?? 0;
    const pageCount = Math.max(1, Math.ceil(matchCount / limit));
    const page = Math.min(query.page, pageCount); // a stale link past the end shows the last page
    const offset = (page - 1) * limit;

    const rows = await tx.$queryRaw<
      {
        id: string;
        kind: string;
        status: string;
        number: string | null;
        date: string;
        due_date: string | null;
        party_id: string;
        party_name: string | null;
        party_reference: string | null;
        total: string;
        reversed_by_id: string | null;
        reversed_by_number: string | null;
        replaces_id: string | null;
        replaces_number: string | null;
      }[]
    >`
      WITH picked AS (
        SELECT v.id, i.kind, v.status, v.number, v.voucher_date, v.created_at, i.due_date, i.party_ledger_id,
               p.name AS party_name, i.party_reference, i.total, v.replaces_voucher_id,
               nullif(substring(v.number from '[0-9]+$'), '')::numeric AS number_seq
          FROM app.invoices i
          JOIN app.vouchers v ON v.company_id = i.company_id AND v.id = i.voucher_id
          LEFT JOIN app.ledgers p ON p.company_id = i.company_id AND p.id = i.party_ledger_id
         WHERE i.company_id = app.current_company_id()
           AND (${kind}::text IS NULL OR i.kind = ${kind}::text)
           AND (${status}::text IS NULL OR v.status = ${status}::text)
           AND (${party}::uuid IS NULL OR i.party_ledger_id = ${party}::uuid)
           AND (${from}::date IS NULL OR v.voucher_date >= ${from}::date)
           AND (${to}::date IS NULL OR v.voucher_date <= ${to}::date)
           AND (${pattern}::text IS NULL OR v.number ILIKE ${pattern}::text ESCAPE '!' OR p.name ILIKE ${pattern}::text ESCAPE '!'
                OR i.party_reference ILIKE ${pattern}::text ESCAPE '!')
      ), ranked AS (
        SELECT q.*, row_number() OVER (ORDER BY
                 CASE WHEN ${sort}::text = 'date' AND ${dir}::text = 'asc' THEN q.voucher_date END ASC,
                 CASE WHEN ${sort}::text = 'date' AND ${dir}::text = 'desc' THEN q.voucher_date END DESC,
                 CASE WHEN ${sort}::text = 'date' AND ${dir}::text = 'asc' THEN q.created_at END ASC,
                 CASE WHEN ${sort}::text = 'date' AND ${dir}::text = 'desc' THEN q.created_at END DESC,
                 CASE WHEN ${sort}::text = 'total' AND ${dir}::text = 'asc' THEN q.total END ASC,
                 CASE WHEN ${sort}::text = 'total' AND ${dir}::text = 'desc' THEN q.total END DESC,
                 CASE WHEN ${sort}::text = 'number' AND ${dir}::text = 'asc' THEN q.number_seq END ASC NULLS LAST,
                 CASE WHEN ${sort}::text = 'number' AND ${dir}::text = 'desc' THEN q.number_seq END DESC NULLS LAST,
                 q.voucher_date DESC, q.created_at DESC, q.id DESC) AS ord
          FROM picked q
      )
      SELECT o.id::text AS id, o.kind, o.status, o.number, o.voucher_date::text AS date, o.due_date::text AS due_date,
             o.party_ledger_id::text AS party_id, o.party_name, o.party_reference, o.total::numeric(18,2)::text AS total,
             rev.reversal_id::text AS reversed_by_id, rvv.number AS reversed_by_number,
             o.replaces_voucher_id::text AS replaces_id, rp.number AS replaces_number
        FROM (SELECT r.* FROM ranked r WHERE r.ord > ${offset}::int AND r.ord <= ${offset + limit}::int) o
        LEFT JOIN app.voucher_reversals rev ON rev.original_id = o.id
        LEFT JOIN app.vouchers rvv ON rvv.id = rev.reversal_id
        LEFT JOIN app.vouchers rp ON rp.id = o.replaces_voucher_id
       ORDER BY o.ord`;

    // Payment status: from the same oldest-first function as the ageing report, per kind, for the parties on this page.
    const payments = new Map<string, PaymentInfo>();
    for (const k of ["sales", "purchase"] as const) {
      const partyIds = rows
        .filter((r) => r.kind === k && r.status === "posted" && !r.reversed_by_id)
        .map((r) => r.party_id);
      for (const [id, info] of await paymentStatuses(tx, k, partyIds)) payments.set(id, info);
    }

    const invoices = rows.flatMap((r): InvoiceSummary[] =>
      // The database CHECKs guarantee a valid kind and status; a row that somehow is not one is left out, not guessed.
      isInvoiceKind(r.kind) && isVoucherStatus(r.status)
        ? [
            {
              id: r.id,
              kind: r.kind,
              status: r.status,
              number: r.number,
              date: r.date,
              dueDate: r.due_date,
              partyId: r.party_id,
              partyName: r.party_name ?? "Party",
              partyReference: r.party_reference,
              total: r.total,
              reversedBy: ref(r.reversed_by_id, r.reversed_by_number),
              replaces: ref(r.replaces_id, r.replaces_number),
              payment: r.status === "posted" && !r.reversed_by_id ? (payments.get(r.id) ?? null) : null,
            },
          ]
        : [],
    );
    return {
      invoices,
      permissions: [...permissions].sort(),
      matchCount,
      page,
      pageCount,
      limit,
      matchedTotal: counted?.matched ?? "0.00",
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// One invoice
// ---------------------------------------------------------------------------------------------------------------------

export interface InvoiceLineView {
  lineNo: number;
  description: string;
  /** Three decimals ("2.500"). */
  quantity: string;
  rate: string;
  amount: string;
  ledgerId: string;
  /** The ledger's name; a person who may not see the chart gets a neutral word instead. */
  ledgerName: string;
  ledgerActive: boolean;
  /** The item sold or bought on this line (Phase 3b, D-064); `null` for a plain line. A person who may not see items gets a neutral name. */
  itemId: string | null;
  itemName: string | null;
  itemUnit: string | null;
  /** GST (Phase 4): the rate picked for the line and the percentage AS SAVED ("18.000"); `null` = an untaxed line. */
  taxRateId: string | null;
  taxRatePercent: string | null;
  /** The rate's current name (for an editor whose rate has since been deactivated); a person without access gets a neutral word. */
  taxRateName: string | null;
  /** The HSN/SAC saved with the line (4, 6 or 8 digits); `null` = none. */
  hsnSac: string | null;
  /**
   * The line's own tax split as saved: filled only for an invoice saved under `per_tax_line` (where each line carries its own
   * rounded tax); `null` under `invoice_total_only` (the tax is worked out once per rate, not per line) and for an untaxed line.
   */
  cgst: string | null;
  sgst: string | null;
  igst: string | null;
}

/** One rate of the tax summary of an invoice (the saved `invoice_tax_lines` row). Decimal STRINGS. */
export interface InvoiceTaxRow {
  /** "18.000". */
  ratePercent: string;
  /** The taxable value at this rate. */
  taxable: string;
  cgst: string;
  sgst: string;
  igst: string;
}

/**
 * The GST of a taxed invoice, as saved (Phase 4; NOT CA-verified). `null` on `InvoiceDetail` = an untaxed document. The
 * supplier and recipient details are the SNAPSHOT taken at save: changing the registration or the party later never alters
 * a saved invoice.
 */
export interface InvoiceGst {
  /** The company's `tax_rounding` option when the invoice was saved. */
  taxRounding: TaxRounding;
  /** The place of supply (a two-digit state code). */
  place: string;
  companyGstin: string;
  companyState: string;
  partyGstin: string | null;
  partyState: string | null;
  /** The place of supply is another state than the company's: IGST instead of CGST + SGST. */
  interstate: boolean;
  /** The tax in total (the sum of every row), before the whole-rupee total. */
  taxTotal: string;
  rows: InvoiceTaxRow[];
}

export interface InvoicePosting {
  lineNo: number;
  ledgerId: string;
  ledgerName: string;
  debit: string;
  credit: string;
  /**
   * `stock_cost` = a SYSTEM line written at posting (cost of goods sold against Inventory): part of the books, never of the
   * invoice. `tax` = a GST line (output or input CGST, SGST or IGST) written at saving: part of the invoice's total.
   */
  kind: "normal" | "stock_cost" | "tax";
}

export interface InvoiceDetail {
  /** The voucher id. */
  id: string;
  kind: InvoiceKind;
  status: VoucherStatus;
  number: string | null;
  date: string;
  dueDate: string | null;
  partyReference: string | null;
  notes: string | null;
  party: { id: string; name: string; kind: PartyKind | null; active: boolean };
  lines: InvoiceLineView[];
  /** The exact sum of the line amounts, the round-off (total minus subtotal plus tax, -0.49..+0.50) and the whole-rupee total (CA-12). */
  subtotal: string;
  /** The GST in total ("0.00" for an untaxed document). */
  taxTotal: string;
  roundOff: string;
  total: string;
  /** "Rupees One Lakh Twenty Three Thousand Four Hundred Fifty Six Only" (Indian numbering). */
  totalInWords: string;
  /** The GST block; `null` for an untaxed document (the printed page is then a plain "Invoice" / "Bill", exactly as before). */
  gst: InvoiceGst | null;
  /** The postings the database generated (debit and credit per ledger). */
  postings: InvoicePosting[];
  /** When it was posted, "YYYY-MM-DD HH:MM" in India time; `null` for a draft or a discarded invoice. */
  postedAt: string | null;
  /** The voucher that reversed this invoice (open it at `/vouchers/<id>`: it has no invoice page) and the reason. */
  reversedBy: (VoucherRef & { reason: string }) | null;
  /** This invoice is a replacement for that one (a draft or posted correction). */
  replaces: VoucherRef | null;
  /** The live (draft or posted) replacement of this invoice, if one was created. */
  replacedBy: (VoucherRef & { status: VoucherStatus }) | null;
  /** Unpaid / Partly paid / Paid: only for a posted invoice that is not reversed. */
  payment: PaymentInfo | null;
}

export interface InvoiceView {
  invoice: InvoiceDetail;
  /** For the printed page. A GSTIN and state appear only on a taxed invoice (`invoice.gst`); no address: not specified (CA-08). */
  companyName: string;
  permissions: readonly Permission[];
}

const isTaxRounding = (value: string | null): value is TaxRounding =>
  value === "invoice_total_only" || value === "per_tax_line";

/** The saved GST of an invoice (`null` for an untaxed one): what the snapshot columns and the tax summary rows hold. */
function gstOf(
  row: {
    gst_taxed: boolean;
    tax_total: string;
    place_of_supply: string | null;
    company_gstin: string | null;
    company_state: string | null;
    party_gstin: string | null;
    party_state: string | null;
    tax_rounding: string | null;
  },
  taxRows: readonly { rate_percent: string; taxable: string; cgst: string; sgst: string; igst: string }[],
): InvoiceGst | null {
  if (
    !row.gst_taxed ||
    row.place_of_supply === null ||
    row.company_gstin === null ||
    row.company_state === null ||
    !isTaxRounding(row.tax_rounding)
  ) {
    return null;
  }
  return {
    taxRounding: row.tax_rounding,
    place: row.place_of_supply,
    companyGstin: row.company_gstin,
    companyState: row.company_state,
    partyGstin: row.party_gstin,
    partyState: row.party_state,
    interstate: row.place_of_supply !== row.company_state,
    taxTotal: row.tax_total,
    rows: taxRows.map((t) => ({
      ratePercent: t.rate_percent,
      taxable: t.taxable,
      cgst: t.cgst,
      sgst: t.sgst,
      igst: t.igst,
    })),
  };
}

/**
 * One invoice or bill with its lines, totals, postings and correction chain (needs `vouchers.view`); `null` = malformed
 * id, not found, not an invoice (a reversal voucher has no invoice header), or not allowed.
 */
export async function getInvoice(
  user: VerifiedUser,
  companyIdHint: string,
  voucherId: string,
): Promise<InvoiceView | null> {
  if (!UUID.test(voucherId)) return null;
  return readInCompany(user, companyIdHint, "vouchers.view", async ({ tx, permissions }) => {
    const [row] = await tx.$queryRaw<
      {
        id: string;
        kind: string;
        status: string;
        number: string | null;
        date: string;
        due_date: string | null;
        party_reference: string | null;
        notes: string | null;
        subtotal: string;
        tax_total: string;
        round_off: string;
        total: string;
        gst_taxed: boolean;
        place_of_supply: string | null;
        company_gstin: string | null;
        company_state: string | null;
        party_gstin: string | null;
        party_state: string | null;
        tax_rounding: string | null;
        party_id: string;
        party_name: string | null;
        party_kind: string | null;
        party_active: boolean | null;
        posted_at: string | null;
        reversed_by_id: string | null;
        reversed_by_number: string | null;
        reversed_by_reason: string | null;
        replaces_id: string | null;
        replaces_number: string | null;
        replaced_by_id: string | null;
        replaced_by_number: string | null;
        replaced_by_status: string | null;
        company_name: string | null;
      }[]
    >`
      SELECT v.id::text AS id, i.kind, v.status, v.number, v.voucher_date::text AS date, i.due_date::text AS due_date,
             i.party_reference, i.notes, i.subtotal::numeric(18,2)::text AS subtotal, i.round_off::numeric(18,2)::text AS round_off,
             i.total::numeric(18,2)::text AS total, i.tax_total::numeric(18,2)::text AS tax_total, i.gst_taxed,
             i.place_of_supply, i.company_gstin, i.company_state, i.party_gstin, i.party_state, i.tax_rounding,
             i.party_ledger_id::text AS party_id, p.name AS party_name,
             p.party_kind, p.is_active AS party_active,
             to_char(v.posted_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') AS posted_at,
             rev.reversal_id::text AS reversed_by_id, rvv.number AS reversed_by_number, rev.reason AS reversed_by_reason,
             v.replaces_voucher_id::text AS replaces_id, rp.number AS replaces_number,
             repl.id::text AS replaced_by_id, repl.number AS replaced_by_number, repl.status AS replaced_by_status,
             (SELECT c.name FROM app.companies c WHERE c.id = app.current_company_id()) AS company_name
        FROM app.invoices i
        JOIN app.vouchers v ON v.company_id = i.company_id AND v.id = i.voucher_id
        LEFT JOIN app.ledgers p ON p.company_id = i.company_id AND p.id = i.party_ledger_id
        LEFT JOIN app.voucher_reversals rev ON rev.original_id = v.id
        LEFT JOIN app.vouchers rvv ON rvv.id = rev.reversal_id
        LEFT JOIN app.vouchers rp ON rp.id = v.replaces_voucher_id
        LEFT JOIN app.vouchers repl ON repl.replaces_voucher_id = v.id AND repl.status <> 'discarded'
       WHERE v.id = ${voucherId}::uuid AND i.company_id = app.current_company_id()`;
    if (!row || !isInvoiceKind(row.kind) || !isVoucherStatus(row.status)) return null;

    const lineRows = await tx.$queryRaw<
      {
        line_no: number;
        description: string;
        quantity: string;
        rate: string;
        amount: string;
        ledger_id: string;
        ledger_name: string | null;
        ledger_active: boolean | null;
        item_id: string | null;
        item_name: string | null;
        item_unit: string | null;
        tax_rate_id: string | null;
        tax_rate_percent: string | null;
        tax_rate_name: string | null;
        hsn_sac: string | null;
        cgst: string | null;
        sgst: string | null;
        igst: string | null;
      }[]
    >`
      SELECT l.line_no::int AS line_no, l.description, l.quantity::numeric(15,3)::text AS quantity,
             l.rate::numeric(18,2)::text AS rate, l.amount::numeric(18,2)::text AS amount,
             l.ledger_id::text AS ledger_id, g.name AS ledger_name, g.is_active AS ledger_active,
             l.item_id::text AS item_id, it.name AS item_name, it.unit AS item_unit,
             l.tax_rate_id::text AS tax_rate_id, l.tax_rate_percent::numeric(6,3)::text AS tax_rate_percent, tr.name AS tax_rate_name, l.hsn_sac,
             l.cgst::numeric(18,2)::text AS cgst, l.sgst::numeric(18,2)::text AS sgst, l.igst::numeric(18,2)::text AS igst
        FROM app.invoice_lines l
        LEFT JOIN app.ledgers g ON g.company_id = l.company_id AND g.id = l.ledger_id
        LEFT JOIN app.items it ON it.company_id = l.company_id AND it.id = l.item_id
        LEFT JOIN app.tax_rates tr ON tr.company_id = l.company_id AND tr.id = l.tax_rate_id
       WHERE l.voucher_id = ${voucherId}::uuid AND l.company_id = app.current_company_id()
       ORDER BY l.line_no`;
    const taxRows = row.gst_taxed
      ? await tx.$queryRaw<{ rate_percent: string; taxable: string; cgst: string; sgst: string; igst: string }[]>`
          SELECT t.rate_percent::numeric(6,3)::text AS rate_percent, t.taxable::numeric(18,2)::text AS taxable,
                 t.cgst::numeric(18,2)::text AS cgst, t.sgst::numeric(18,2)::text AS sgst, t.igst::numeric(18,2)::text AS igst
            FROM app.invoice_tax_lines t
           WHERE t.voucher_id = ${voucherId}::uuid AND t.company_id = app.current_company_id()
           ORDER BY t.rate_percent`
      : [];
    const postingRows = await tx.$queryRaw<
      {
        line_no: number;
        ledger_id: string;
        ledger_name: string | null;
        debit: string;
        credit: string;
        line_kind: string;
      }[]
    >`
      SELECT l.line_no::int AS line_no, l.ledger_id::text AS ledger_id, g.name AS ledger_name,
             l.debit::numeric(18,2)::text AS debit, l.credit::numeric(18,2)::text AS credit, l.line_kind
        FROM app.voucher_lines l
        LEFT JOIN app.ledgers g ON g.company_id = l.company_id AND g.id = l.ledger_id
       WHERE l.voucher_id = ${voucherId}::uuid AND l.company_id = app.current_company_id()
       ORDER BY l.line_no`;

    const reversedBy = ref(row.reversed_by_id, row.reversed_by_number);
    const replacedBy = ref(row.replaced_by_id, row.replaced_by_number);
    const payment =
      row.status === "posted" && !row.reversed_by_id
        ? ((await paymentStatuses(tx, row.kind, [row.party_id])).get(row.id) ?? null)
        : null;
    return {
      invoice: {
        id: row.id,
        kind: row.kind,
        status: row.status,
        number: row.number,
        date: row.date,
        dueDate: row.due_date,
        partyReference: row.party_reference,
        notes: row.notes,
        party: {
          id: row.party_id,
          name: row.party_name ?? "Party",
          kind: isPartyKind(row.party_kind) ? row.party_kind : null,
          active: row.party_active ?? true,
        },
        lines: lineRows.map((l) => ({
          lineNo: l.line_no,
          description: l.description,
          quantity: l.quantity,
          rate: l.rate,
          amount: l.amount,
          ledgerId: l.ledger_id,
          ledgerName: l.ledger_name ?? "Ledger",
          ledgerActive: l.ledger_active ?? true,
          itemId: l.item_id,
          itemName: l.item_id ? (l.item_name ?? "Item") : null,
          itemUnit: l.item_id ? (l.item_unit ?? "") : null,
          taxRateId: l.tax_rate_id,
          taxRatePercent: l.tax_rate_percent,
          taxRateName: l.tax_rate_id ? (l.tax_rate_name ?? "Tax rate") : null,
          hsnSac: l.hsn_sac,
          cgst: l.cgst,
          sgst: l.sgst,
          igst: l.igst,
        })),
        subtotal: row.subtotal,
        taxTotal: row.tax_total,
        roundOff: row.round_off,
        total: row.total,
        totalInWords: amountInWords(row.total),
        gst: gstOf(row, taxRows),
        postings: postingRows.map((p) => ({
          lineNo: p.line_no,
          ledgerId: p.ledger_id,
          ledgerName: p.ledger_name ?? "Ledger",
          debit: p.debit,
          credit: p.credit,
          kind: p.line_kind === "stock_cost" ? "stock_cost" : p.line_kind === "tax" ? "tax" : "normal",
        })),
        postedAt: row.posted_at,
        reversedBy: reversedBy ? { ...reversedBy, reason: row.reversed_by_reason ?? "" } : null,
        replaces: ref(row.replaces_id, row.replaces_number),
        replacedBy:
          replacedBy && isVoucherStatus(row.replaced_by_status)
            ? { ...replacedBy, status: row.replaced_by_status }
            : null,
        payment,
      },
      companyName: row.company_name ?? "Company",
      permissions: [...permissions].sort(),
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The entry form's data, parties, Round Off
// ---------------------------------------------------------------------------------------------------------------------

export interface InvoicePartyOption {
  id: string;
  name: string;
  code: string | null;
  kind: PartyKind;
  /** GST (Phase 4): the party's state code and GSTIN, when set (a hint for the place of supply; the database decides). */
  gstState: string | null;
  gstin: string | null;
  /** The party kind matches the document (customer for sales, supplier for purchases): a screen lists these first. */
  matchesKind: boolean;
}

export interface RoundOffLedger {
  id: string;
  name: string;
  active: boolean;
}

/** An active item for the line picker (Phase 3b, D-064). Amounts and quantities are decimal STRINGS. */
export interface InvoiceItemOption {
  id: string;
  name: string;
  code: string | null;
  unit: string;
  /** The item's default rates (suggestions for a new line); `null` = none set. */
  saleRate: string | null;
  purchaseRate: string | null;
  /** The quantity on hand now ("12.500", may be negative with negative stock allowed): a hint on sales lines, never the check. */
  onHand: string;
  /** GST (Phase 4): the item's HSN/SAC and default tax rate (a suggestion for a new line; the database never applies it by itself). */
  hsnSac: string | null;
  defaultTaxRateId: string | null;
}

/** An active tax rate for the line's rate picker (Phase 4). */
export interface InvoiceTaxRateOption {
  id: string;
  name: string;
  /** "18.000". */
  ratePercent: string;
}

/**
 * What the form needs to offer GST (Phase 4; NOT CA-verified). `enabled` = the company is Regular with a GSTIN: only then can a
 * line carry a rate. `ledgersChosen` = its six GST ledgers are chosen (a taxed save is refused until then).
 */
export interface InvoiceGstHints {
  enabled: boolean;
  companyState: string | null;
  ledgersChosen: boolean;
  /** The company's `tax_rounding` option (the live tax summary on the form follows it; the database applies the same rule). */
  taxRounding: TaxRounding;
  rates: InvoiceTaxRateOption[];
}

export interface InvoiceFormData {
  kind: InvoiceKind;
  /** Active parties, those matching the kind first. Empty for someone without `accounts.view` (row-level security). */
  parties: InvoicePartyOption[];
  /** Active ledgers with their group path, for the line ledger picker. No class is imposed on a line ledger. */
  ledgers: LedgerOption[];
  /**
   * Active items for the item picker (empty without `accounts.view`). `stockLedgersChosen` is false until the company has
   * chosen its Inventory, cost and adjustment ledgers: item lines are refused until then.
   */
  items: InvoiceItemOption[];
  stockLedgersChosen: boolean;
  /** The Inventory ledger: it carries stock postings only, so a plain line may not use it. `null` until chosen. */
  inventoryLedgerId: string | null;
  /** The company's negative-stock choice (a hint for the on-hand warning; the database decides). */
  negativeStockAllowed: boolean;
  /** GST (Phase 4): see `InvoiceGstHints`. */
  gst: InvoiceGstHints;
  /** The company's Round Off ledger; `null` until chosen (an invoice that needs a round-off is refused until then). */
  roundOff: RoundOffLedger | null;
  years: YearOption[];
  permissions: readonly Permission[];
}

async function loadParties(tx: Tx, kind: InvoiceKind): Promise<InvoicePartyOption[]> {
  const rows = await tx.$queryRaw<
    {
      id: string;
      name: string;
      code: string | null;
      party_kind: string;
      gst_state: string | null;
      gstin: string | null;
    }[]
  >`
    SELECT l.id::text AS id, l.name, l.code, l.party_kind, t.state_code AS gst_state, t.gstin
      FROM app.ledgers l
      LEFT JOIN app.party_tax_details t ON t.company_id = l.company_id AND t.ledger_id = l.id
     WHERE l.company_id = app.current_company_id() AND l.is_active AND l.party_kind IS NOT NULL
     ORDER BY lower(l.name), l.id`;
  const wanted = DEFAULT_PARTY_KIND[kind];
  const all = rows.flatMap((r): InvoicePartyOption[] =>
    isPartyKind(r.party_kind)
      ? [
          {
            id: r.id,
            name: r.name,
            code: r.code,
            kind: r.party_kind,
            gstState: r.gst_state,
            gstin: r.gstin,
            matchesKind: r.party_kind === wanted,
          },
        ]
      : [],
  );
  return [...all.filter((p) => p.matchesKind), ...all.filter((p) => !p.matchesKind)];
}

/** Active ledgers with their group path (same shape as the voucher form's picker). */
async function loadLedgerOptions(tx: Tx): Promise<LedgerOption[]> {
  return tx.$queryRaw<LedgerOption[]>`
    WITH RECURSIVE tree AS (
      SELECT g.id, g.name::text AS path, 1 AS depth
        FROM app.account_groups g WHERE g.company_id = app.current_company_id() AND g.parent_id IS NULL
      UNION ALL
      SELECT c.id, t.path || ' / ' || c.name, t.depth + 1
        FROM app.account_groups c JOIN tree t ON c.parent_id = t.id
       WHERE c.company_id = app.current_company_id() AND t.depth < 12
    )
    SELECT l.id::text AS id, l.name, l.code, t.path, g.nature
      FROM app.ledgers l
      JOIN app.account_groups g ON g.company_id = l.company_id AND g.id = l.group_id
      JOIN tree t ON t.id = g.id
     WHERE l.company_id = app.current_company_id() AND l.is_active
     ORDER BY lower(l.name), l.id`;
}

/** Active items with their rates and quantity on hand, for the line picker (at most 1000; the picker filters on the client). */
async function loadItemOptions(tx: Tx): Promise<InvoiceItemOption[]> {
  const rows = await tx.$queryRaw<
    {
      id: string;
      name: string;
      code: string | null;
      unit: string;
      sale_rate: string | null;
      purchase_rate: string | null;
      on_hand: string;
      hsn_sac: string | null;
      default_tax_rate_id: string | null;
    }[]
  >`
    SELECT i.id::text AS id, i.name, i.code, i.unit, i.sale_rate::numeric(18,2)::text AS sale_rate,
           i.purchase_rate::numeric(18,2)::text AS purchase_rate, coalesce(p.qty, 0)::numeric(18,3)::text AS on_hand,
           i.hsn_sac, i.default_tax_rate_id::text AS default_tax_rate_id
      FROM app.items i
      LEFT JOIN app.stock_positions p ON p.company_id = i.company_id AND p.item_id = i.id
     WHERE i.company_id = app.current_company_id() AND i.is_active
     ORDER BY lower(i.name), i.id
     LIMIT 1000`;
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    code: r.code,
    unit: r.unit,
    saleRate: r.sale_rate,
    purchaseRate: r.purchase_rate,
    onHand: r.on_hand,
    hsnSac: r.hsn_sac,
    defaultTaxRateId: r.default_tax_rate_id,
  }));
}

/**
 * The GST hints of the entry form: is the company Regular with a GSTIN, are its six GST ledgers chosen, which rounding option
 * applies, and the active rates. Read in the same transaction as the form; the database re-checks everything at save.
 */
async function loadGstHints(tx: Tx): Promise<InvoiceGstHints> {
  const [row] = await tx.$queryRaw<
    {
      registration_type: string | null;
      gstin: string | null;
      state_code: string | null;
      ledgers: boolean;
      rounding: string | null;
    }[]
  >`
    SELECT r.registration_type, r.gstin, r.state_code,
           EXISTS (SELECT 1 FROM app.gst_settings s WHERE s.company_id = app.current_company_id()) AS ledgers,
           (SELECT p.tax_rounding FROM app.company_policies p WHERE p.company_id = app.current_company_id()) AS rounding
      FROM (SELECT 1) one
      LEFT JOIN app.gst_registration r ON r.company_id = app.current_company_id()`;
  const rates = await tx.$queryRaw<{ id: string; name: string; rate_percent: string }[]>`
    SELECT t.id::text AS id, t.name, t.rate_percent::numeric(6,3)::text AS rate_percent
      FROM app.tax_rates t
     WHERE t.company_id = app.current_company_id() AND t.is_active
     ORDER BY t.rate_percent, lower(t.name), t.id`;
  const rounding = row?.rounding ?? null;
  return {
    enabled: row?.registration_type === "regular" && row.gstin !== null,
    companyState: row?.state_code ?? null,
    ledgersChosen: row?.ledgers ?? false,
    taxRounding: isTaxRounding(rounding) ? rounding : "invoice_total_only",
    rates: rates.map((r) => ({ id: r.id, name: r.name, ratePercent: r.rate_percent })),
  };
}

async function loadStockHints(tx: Tx): Promise<{ inventoryLedgerId: string | null; negativeStockAllowed: boolean }> {
  const [row] = await tx.$queryRaw<{ inventory: string | null; negative: string | null }[]>`
    SELECT (SELECT s.inventory_ledger_id::text FROM app.stock_settings s WHERE s.company_id = app.current_company_id()) AS inventory,
           (SELECT p.negative_stock FROM app.company_policies p WHERE p.company_id = app.current_company_id()) AS negative`;
  return { inventoryLedgerId: row?.inventory ?? null, negativeStockAllowed: row?.negative === "allowed" };
}

async function loadRoundOff(tx: Tx): Promise<RoundOffLedger | null> {
  const [row] = await tx.$queryRaw<{ id: string; name: string | null; active: boolean | null }[]>`
    SELECT s.round_off_ledger_id::text AS id, g.name, g.is_active AS active
      FROM app.invoice_settings s
      LEFT JOIN app.ledgers g ON g.company_id = s.company_id AND g.id = s.round_off_ledger_id
     WHERE s.company_id = app.current_company_id()`;
  return row ? { id: row.id, name: row.name ?? "Round Off", active: row.active ?? true } : null;
}

/**
 * What the new / edit form needs: the parties (matching ones first), the active ledgers, the Round Off ledger, the
 * financial years. Needs `vouchers.create`; the parties and ledgers also need `accounts.view` (row-level security): a
 * person who may create vouchers but not see the chart gets empty pickers, never someone else's data.
 */
export async function getInvoiceFormData(
  user: VerifiedUser,
  companyIdHint: string,
  kind: string,
): Promise<InvoiceFormData | null> {
  if (!isInvoiceKind(kind)) return null;
  return readInCompany(user, companyIdHint, "vouchers.create", async ({ tx, permissions }) => {
    const years = await tx.$queryRaw<
      { id: string; label: string; start_date: string; end_date: string; status: "open" | "locked" }[]
    >`
      SELECT id::text AS id, label, start_date::text AS start_date, end_date::text AS end_date, status
        FROM app.financial_years WHERE company_id = app.current_company_id() ORDER BY start_date DESC`;
    const hints = await loadStockHints(tx);
    return {
      kind,
      parties: await loadParties(tx, kind),
      ledgers: await loadLedgerOptions(tx),
      items: await loadItemOptions(tx),
      stockLedgersChosen: hints.inventoryLedgerId !== null,
      inventoryLedgerId: hints.inventoryLedgerId,
      negativeStockAllowed: hints.negativeStockAllowed,
      gst: await loadGstHints(tx),
      roundOff: await loadRoundOff(tx),
      years: years.map((y) => ({
        id: y.id,
        label: y.label,
        startDate: y.start_date,
        endDate: y.end_date,
        status: y.status,
      })),
      permissions: [...permissions].sort(),
    };
  });
}

/** The active parties for the party picker of a new document (matching ones first). Needs `vouchers.create`. */
export async function listPartiesForInvoice(
  user: VerifiedUser,
  companyIdHint: string,
  kind: string,
): Promise<InvoicePartyOption[] | null> {
  if (!isInvoiceKind(kind)) return null;
  return readInCompany(user, companyIdHint, "vouchers.create", ({ tx }) => loadParties(tx, kind));
}

export interface RoundOffGroupOption {
  id: string;
  name: string;
  /** "Expenses / Indirect Expenses" */
  path: string;
  nature: string;
}

export interface RoundOffView {
  /** The chosen ledger; `null` until the company chooses one. */
  ledger: RoundOffLedger | null;
  /** Active ledgers to pick from. Empty without `accounts.view`. */
  ledgers: LedgerOption[];
  /** Active groups the "Round Off" ledger can be created in with one click. Empty unless the person holds `accounts.manage`. */
  groups: RoundOffGroupOption[];
  /** The name the one-click ledger gets. */
  suggestedName: string;
  permissions: readonly Permission[];
}

/** The company's Round Off setting and what is needed to change it. Needs `vouchers.view`; changing it needs `company.update`. */
export async function getRoundOffSetting(user: VerifiedUser, companyIdHint: string): Promise<RoundOffView | null> {
  return readInCompany(user, companyIdHint, "vouchers.view", async ({ tx, permissions }) => {
    const groups = permissions.has("accounts.manage")
      ? await tx.$queryRaw<RoundOffGroupOption[]>`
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
           ORDER BY t.path, g.id`
      : [];
    return {
      ledger: await loadRoundOff(tx),
      ledgers: permissions.has("accounts.view") ? await loadLedgerOptions(tx) : [],
      groups,
      suggestedName: ROUND_OFF_LEDGER_NAME,
      permissions: [...permissions].sort(),
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------------------------------------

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

/** The lines in the shape the database function reads: quantities and rates stay decimal STRINGS (never JSON numbers). */
function linesJson(input: SaveInvoiceInput): string {
  return JSON.stringify(
    input.lines.map((l) => ({
      description: l.description,
      quantity: l.quantity,
      rate: l.rate,
      ledger_id: l.ledgerId,
      item_id: l.itemId,
      tax_rate_id: l.taxRateId,
      hsn_sac: l.hsnSac,
    })),
  );
}

async function saveIn(tx: Tx, input: SaveInvoiceInput): Promise<string> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT app.save_invoice_draft(${input.id}::uuid, ${input.kind}::text, ${input.partyId}::uuid, ${input.date}::date,
                                  ${input.dueDate}::date, ${input.partyReference}::text, ${input.notes}::text,
                                  ${linesJson(input)}::jsonb, ${input.idempotencyKey}::text, ${input.placeOfSupply}::text)::text AS id`;
  return rows[0]!.id;
}

/**
 * Creates a draft invoice or bill (`id` null) or replaces the header and lines of an existing draft. The database computes
 * every amount (exact `quantity x rate`, the whole-rupee total, the round-off) and the balanced postings; a line amount
 * with more than two decimals is refused, never rounded. Repeating the same `idempotencyKey` returns the draft the first
 * call created. Needs `vouchers.create`. Returns the voucher id.
 *
 * `raw`: `{ id?: string | null, kind: "sales" | "purchase", partyId, date, dueDate?, partyReference?, notes?, placeOfSupply?,
 *           lines: { description, quantity, rate, ledgerId?, itemId?, taxRateId?, hsnSac? }[] (1..100), idempotencyKey? }`.
 *           An item line of a purchase bill needs no ledger (it is posted to the Inventory ledger); a plain line always does.
 *           GST (Phase 4): `taxRateId` (a rate of this company; none = untaxed) and `placeOfSupply` (a two-digit state code;
 *           none = the party's state, else the company's) only take effect when the company is Regular with a GSTIN and its
 *           six GST ledgers are chosen; otherwise a line with a rate is refused (`kg_gst_not_registered`).
 */
export async function saveInvoiceDraft(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult<string>> {
  return run(user, companyIdHint, "vouchers.create", saveInvoiceSchema, raw, ({ tx }, input) => saveIn(tx, input));
}

/**
 * Saves and posts in ONE transaction: if posting is refused (no open financial year, an inactive ledger ...) nothing is
 * saved and the person's form stays as they typed it. Needs `vouchers.post` (the database re-checks `vouchers.create`).
 * Returns the voucher id and the number the database assigned.
 */
export async function saveAndPostInvoice(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult<{ id: string; number: string }>> {
  return run(user, companyIdHint, "vouchers.post", saveInvoiceSchema, raw, async ({ tx }, input) => {
    const id = await saveIn(tx, input);
    const rows = await tx.$queryRaw<{ n: string }[]>`SELECT app.post_voucher(${id}::uuid) AS n`;
    return { id, number: rows[0]!.n };
  });
}

/** Chooses the company's Round Off ledger (an active ledger of the company). Needs `company.update`. `raw`: `{ ledgerId }`. */
export async function setRoundOffLedger(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult> {
  return run(user, companyIdHint, "company.update", roundOffLedgerSchema, raw, async ({ tx }, input) => {
    await tx.$executeRaw`SELECT app.set_round_off_ledger(${input.ledgerId}::uuid)`;
    return undefined;
  });
}

/**
 * The one-click path: creates a ledger named "Round Off" in the group the person picked and makes it the company's Round
 * Off ledger, in ONE transaction. No account class is imposed (the person picks the group). Needs `company.update` and
 * `accounts.manage`. `raw`: `{ groupId }`. Returns the new ledger's id.
 */
export async function createRoundOffLedger(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult<string>> {
  return run(user, companyIdHint, "company.update", createRoundOffSchema, raw, async ({ tx }, input) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT app.create_ledger(${input.groupId}::uuid, ${ROUND_OFF_LEDGER_NAME}::text, NULL::text, NULL::text)::text AS id`;
    const ledgerId = rows[0]!.id;
    await tx.$executeRaw`SELECT app.set_round_off_ledger(${ledgerId}::uuid)`;
    return ledgerId;
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Ageing
// ---------------------------------------------------------------------------------------------------------------------

export interface AgeingInvoice {
  id: string;
  number: string | null;
  date: string;
  dueDate: string | null;
  total: string;
  paid: string;
  outstanding: string;
  status: PaymentStatus;
  bucket: AgeBucket;
  /** Days past the due date (the invoice date when there is none); zero or negative = not yet due. */
  daysPastDue: number;
}

export interface AgeingParty {
  partyId: string;
  name: string;
  /** The party's net balance as at the date, in the direction of the document (receivable / payable); negative = a credit. */
  balance: string;
  /** What the invoices still leave outstanding, and the part of the balance that invoices do not explain. */
  outstanding: string;
  earlier: string;
  /** Only the invoices with something outstanding, oldest first. */
  invoices: AgeingInvoice[];
  buckets: Record<AgeBucket, string>;
}

export interface AgeingReport {
  kind: InvoiceKind;
  /** "YYYY-MM-DD". */
  asOf: string;
  parties: AgeingParty[];
  totals: { balance: string; outstanding: string; earlier: string; buckets: Record<AgeBucket, string> };
  /** The sentence the screen must show: payments are matched to the oldest invoices first. */
  rule: string;
  /**
   * A live credit note (receivables) or debit note (payables) dated on or before `asOf` exists: the invoices above are shown
   * at their total LESS those notes (D-068), and the screen says so in one extra sentence. `false` (or absent) with no notes.
   */
  notesApplied?: boolean;
}

/**
 * Receivables (`kind` "sales", customers) or payables (`kind` "purchase", suppliers) as at a date, per party (AC-12): the
 * party's net balance over POSTED entries up to that date (the same logic as the Parties and Trial Balance modules) is
 * matched against its posted, not-reversed invoices OLDEST FIRST; what remains is outstanding per invoice and by age bucket
 * (days past the due date, the invoice date when there is none); a balance that invoices do not explain is the party's
 * "Earlier balance and other entries". Parties with nothing outstanding and nothing earlier are left out. `asOf` defaults
 * to today (India). Needs `vouchers.view` and `accounts.view` (the party names); `null` otherwise.
 */
export async function getAgeing(
  user: VerifiedUser,
  companyIdHint: string,
  options: { kind?: string | null; asOf?: string | null },
): Promise<AgeingReport | null> {
  const kind: InvoiceKind = isInvoiceKind(options.kind) ? options.kind : "sales";
  const asOf = options.asOf && isValidIsoDate(options.asOf) ? options.asOf : todayInIndia();
  return readInCompany(user, companyIdHint, "vouchers.view", async ({ tx, permissions }) => {
    if (!permissions.has("accounts.view")) return null;
    const open = await loadOpenInvoices(tx, kind, asOf, null);
    const withInvoices = [...new Set(open.map((o) => o.party_id))];
    const wantedKind = DEFAULT_PARTY_KIND[kind];
    const ledgers = await tx.$queryRaw<{ id: string; name: string }[]>`
      SELECT l.id::text AS id, l.name
        FROM app.ledgers l
       WHERE l.company_id = app.current_company_id()
         AND (l.party_kind = ${wantedKind}::text OR l.id = ANY(${withInvoices}::uuid[]))
       ORDER BY lower(l.name), l.id`;
    const net = await loadNetBalances(
      tx,
      asOf,
      ledgers.map((l) => l.id),
    );

    const parties: AgeingParty[] = [];
    const openByParty = groupByParty(open);
    for (const ledger of ledgers) {
      const balance = naturalBalance(kind, net.get(ledger.id));
      const allocation = allocateOldestFirst({
        balance: balance.toString(),
        invoices: (openByParty.get(ledger.id) ?? []).map((o) => ({
          id: o.id,
          number: o.number,
          date: o.date,
          dueDate: o.due_date,
          total: o.total,
        })),
        asOf,
      });
      const outstanding = allocation.invoices.filter(
        (i): i is AllocatedInvoice & { bucket: AgeBucket; daysPastDue: number } =>
          i.bucket !== null && i.daysPastDue !== null,
      );
      if (outstanding.length === 0 && Money.parse(allocation.earlier).isZero()) continue;
      parties.push({
        partyId: ledger.id,
        name: ledger.name,
        balance: balance.toString(),
        outstanding: allocation.outstanding,
        earlier: allocation.earlier,
        invoices: outstanding.map((i) => ({
          id: i.id,
          number: i.number,
          date: i.date,
          dueDate: i.dueDate,
          total: i.total,
          paid: i.paid,
          outstanding: i.outstanding,
          status: i.status,
          bucket: i.bucket,
          daysPastDue: i.daysPastDue,
        })),
        buckets: allocation.buckets,
      });
    }

    const [notes] = await tx.$queryRaw<{ applied: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM app.credit_debit_notes n
          JOIN app.vouchers nv ON nv.company_id = n.company_id AND nv.id = n.voucher_id
         WHERE n.company_id = app.current_company_id() AND n.kind = ${kind === "sales" ? "credit_note" : "debit_note"}::text
           AND nv.status = 'posted' AND nv.voucher_date <= ${asOf}::date
           AND NOT EXISTS (
                 SELECT 1 FROM app.voucher_reversals nr
                   JOIN app.vouchers nrv ON nrv.company_id = nr.company_id AND nrv.id = nr.reversal_id
                  WHERE nr.company_id = nv.company_id AND nr.original_id = nv.id AND nrv.voucher_date <= ${asOf}::date)
      ) AS applied`;
    const sum = (pick: (p: AgeingParty) => string): string =>
      Money.sum(parties.map((p) => Money.parse(pick(p)))).toString();
    return {
      kind,
      asOf,
      parties,
      totals: {
        balance: sum((p) => p.balance),
        outstanding: sum((p) => p.outstanding),
        earlier: sum((p) => p.earlier),
        buckets: Object.fromEntries(AGE_BUCKETS.map((b) => [b, sum((p) => p.buckets[b])])) as Record<AgeBucket, string>,
      },
      rule: AGEING_RULE_NOTE,
      notesApplied: notes?.applied === true,
    };
  });
}
