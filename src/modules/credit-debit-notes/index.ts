import "server-only";
import type { z } from "zod";
import type { VerifiedUser } from "@/lib/auth/verified-user.server";
import { refused, type ActionResult } from "@/lib/kg-errors";
import { Money, type TaxRounding } from "@/lib/money";
import type { Permission } from "@/lib/permissions";
import { readInCompany, writeInCompany, type CompanyContext } from "@/lib/tenant.server";
import { amountInWords, type InvoiceGst, type InvoicePosting, type InvoiceTaxRow } from "@/modules/invoices";
import { isVoucherStatus, todayInIndia, type VoucherRef, type VoucherStatus } from "@/modules/vouchers";
import {
  isNoteKind,
  isNoteMode,
  noteKindOf,
  type NoteKind,
  type NoteMode,
  type NoteSourceLine,
  type OriginalKind,
} from "./model";
import { likePattern, noteListQuerySchema, saveNoteSchema, tokenForInvalid, type SaveNoteInput } from "./schemas";

/**
 * PUBLISHED API of the credit-debit-notes module (Phase 3d, D-068; docs/features/3d-credit-and-debit-notes.md). A CREDIT NOTE
 * reduces ONE posted sales invoice, a DEBIT NOTE ONE posted purchase bill. STRUCTURE ONLY: the tax, round-off and stock-value
 * rules are working rules that a Chartered Accountant has not verified. Every data function is server-only, takes the VERIFIED
 * user and a company id that is only a selection HINT (TIR-003), and either returns a typed view (`null` = not found or not
 * allowed: render the same 404, SD-12) or an `ActionResult` (`{ ok: true, value }` or `{ ok: false, token, error }` with a fixed
 * message). Amounts are decimal STRINGS ("1234.00"), quantities too ("2.500"), never numbers.
 *
 *   listNotes(user, companyIdHint, kind, filters?): Promise<NoteListView | null>                          // vouchers.view
 *   getNote(user, companyIdHint, voucherId): Promise<NoteView | null>                                      // vouchers.view
 *   getNoteSource(user, companyIdHint, originalId, editingNoteId?): Promise<NoteSourceView | null>         // vouchers.create
 *   listNotesOfInvoice(user, companyIdHint, invoiceId): Promise<InvoiceNotes | null>                       // vouchers.view
 *   saveNoteDraft(user, companyIdHint, raw): Promise<ActionResult<string>>                                  // voucher id; vouchers.create
 *   saveAndPostNote(user, companyIdHint, raw): Promise<ActionResult<{ id: string; number: string }>>       // vouchers.post
 *
 * Discard, post, reverse and "create replacement draft" are the voucher functions of `@/modules/vouchers`, unchanged
 * (`discardDraft`, `postVoucher`, `reverseVoucher`, `createReplacementDraft`): the database copies the note header and lines
 * of a reversed note into the replacement draft, and refuses to reverse an invoice that has a live note against it.
 *
 * The rules (copying everything but the quantity or amount from the original line, the tax snapshot, the caps per original line,
 * the postings, the stock and cost effect, immutability once posted) live in the database; this module only calls them and
 * reads the books. The browser sends only a quantity or an amount per original line: never a company, user or role id.
 */

export {
  CREDIT_NOTE_STOCK_NOTE,
  DEBIT_NOTE_STOCK_NOTE,
  DEFAULT_NOTE_PAGE_SIZE,
  isBlankNoteLine,
  isNoteKind,
  isNoteMode,
  isNoteNotice,
  isUsedUp,
  lineAmountOf,
  lineProblem,
  MAX_NOTE_LINES,
  MAX_NOTE_SEARCH_LENGTH,
  MAX_REASON_LENGTH,
  MIN_REASON_LENGTH,
  modesOf,
  noteHeading,
  noteKindOf,
  noteKindOfSlug,
  NOTE_KINDS,
  NOTE_LIST_STATUSES,
  NOTE_MODE_LABELS,
  NOTE_MODES,
  NOTE_NOTICES,
  NOTE_PAGE_SIZES,
  NOTE_SLUGS,
  NOTE_SORT_DIRECTIONS,
  NOTE_SORTS,
  NOTE_STRUCTURE_NOTE,
  NOTE_WORDS,
  originalKindOf,
  reasonProblem,
  remainingAmount,
  remainingQuantity,
  SUPPLIER_PRICE_REDUCTION_NOTE,
  toWireLines,
  type NoteKind,
  type NoteLineDraft,
  type NoteMode,
  type NoteNotice,
  type NoteSort,
  type NoteSortDirection,
  type NoteSourceLine,
  type NoteWords,
  type OriginalKind,
  type WireNoteLine,
} from "./model";
export { escapeLike, parseNoteListQuery, type NoteListQuery } from "./schemas";

type Tx = CompanyContext["tx"];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ref = (id: string | null, number: string | null): VoucherRef | null => (id ? { id, number } : null);

const isTaxRounding = (value: string | null): value is TaxRounding =>
  value === "invoice_total_only" || value === "per_tax_line";

// ---------------------------------------------------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------------------------------------------------

export interface NoteListFilters {
  status?: string | null;
  /** Note date range as "YYYY-MM-DD", both ends inclusive. */
  from?: string | null;
  to?: string | null;
  /** Case-insensitive text found in the number, the party's name, the original's number or the reason. */
  q?: string | null;
  /** "date" (default), "number" or "total"; the direction is "asc" or "desc" (default). */
  sort?: string | null;
  dir?: string | null;
  page?: number | string | null;
  /** Rows per page: 10, 25, 50 or 100 (default 50). */
  size?: number | string | null;
}

export interface NoteSummary {
  /** The voucher id: open it at `/credit-notes/<id>` or `/debit-notes/<id>`. */
  id: string;
  kind: NoteKind;
  status: VoucherStatus;
  /** `null` while a draft. */
  number: string | null;
  date: string;
  /** The invoice or bill the note is against. */
  originalId: string;
  originalNumber: string | null;
  partyId: string;
  /** The party's name; a person who may not see the chart gets a neutral word instead. */
  partyName: string;
  reason: string;
  /** The whole-rupee total, a decimal string. */
  total: string;
  reversedBy: VoucherRef | null;
  replaces: VoucherRef | null;
}

export interface NoteListView {
  notes: NoteSummary[];
  permissions: readonly Permission[];
  matchCount: number;
  page: number;
  pageCount: number;
  /** Rows per page. */
  limit: number;
  /** The sum of the totals of every note that matches the filters (all pages), excluding discarded drafts. */
  matchedTotal: string;
}

/**
 * Credit notes or debit notes of a company (needs `vouchers.view`), newest first unless sorted otherwise, one page at a time;
 * `null` = not found / not allowed. Every filter is validated and reaches the database as a bound parameter; the sort is chosen
 * from a fixed list, so no part of the SQL is built from input.
 */
export async function listNotes(
  user: VerifiedUser,
  companyIdHint: string,
  kind: NoteKind,
  filters: NoteListFilters = {},
): Promise<NoteListView | null> {
  const query = noteListQuerySchema.parse({
    status: filters.status,
    q: filters.q,
    from: filters.from,
    to: filters.to,
    sort: filters.sort,
    dir: filters.dir,
    page: filters.page,
    size: filters.size,
  });
  const { status, from, to, sort, dir } = query;
  const pattern = likePattern(query.q);
  const limit = query.size;
  return readInCompany(user, companyIdHint, "vouchers.view", async ({ tx, permissions }) => {
    const [counted] = await tx.$queryRaw<{ n: number; matched: string }[]>`
      SELECT count(*)::int AS n,
             coalesce(sum(n.total) FILTER (WHERE v.status <> 'discarded'), 0)::numeric(18,2)::text AS matched
        FROM app.credit_debit_notes n
        JOIN app.vouchers v ON v.company_id = n.company_id AND v.id = n.voucher_id
        JOIN app.vouchers o ON o.company_id = n.company_id AND o.id = n.original_voucher_id
        LEFT JOIN app.ledgers p ON p.company_id = n.company_id AND p.id = n.party_ledger_id
       WHERE n.company_id = app.current_company_id() AND n.kind = ${kind}::text
         AND (${status}::text IS NULL OR v.status = ${status}::text)
         AND (${from}::date IS NULL OR v.voucher_date >= ${from}::date)
         AND (${to}::date IS NULL OR v.voucher_date <= ${to}::date)
         AND (${pattern}::text IS NULL OR v.number ILIKE ${pattern}::text ESCAPE '!' OR p.name ILIKE ${pattern}::text ESCAPE '!'
              OR o.number ILIKE ${pattern}::text ESCAPE '!' OR n.reason ILIKE ${pattern}::text ESCAPE '!')`;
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
        original_id: string;
        original_number: string | null;
        party_id: string;
        party_name: string | null;
        reason: string;
        total: string;
        reversed_by_id: string | null;
        reversed_by_number: string | null;
        replaces_id: string | null;
        replaces_number: string | null;
      }[]
    >`
      WITH picked AS (
        SELECT v.id, n.kind, v.status, v.number, v.voucher_date, v.created_at, n.original_voucher_id, o.number AS original_number,
               n.party_ledger_id, p.name AS party_name, n.reason, n.total, v.replaces_voucher_id,
               nullif(substring(v.number from '[0-9]+$'), '')::numeric AS number_seq
          FROM app.credit_debit_notes n
          JOIN app.vouchers v ON v.company_id = n.company_id AND v.id = n.voucher_id
          JOIN app.vouchers o ON o.company_id = n.company_id AND o.id = n.original_voucher_id
          LEFT JOIN app.ledgers p ON p.company_id = n.company_id AND p.id = n.party_ledger_id
         WHERE n.company_id = app.current_company_id() AND n.kind = ${kind}::text
           AND (${status}::text IS NULL OR v.status = ${status}::text)
           AND (${from}::date IS NULL OR v.voucher_date >= ${from}::date)
           AND (${to}::date IS NULL OR v.voucher_date <= ${to}::date)
           AND (${pattern}::text IS NULL OR v.number ILIKE ${pattern}::text ESCAPE '!' OR p.name ILIKE ${pattern}::text ESCAPE '!'
                OR o.number ILIKE ${pattern}::text ESCAPE '!' OR n.reason ILIKE ${pattern}::text ESCAPE '!')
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
      SELECT o.id::text AS id, o.kind, o.status, o.number, o.voucher_date::text AS date,
             o.original_voucher_id::text AS original_id, o.original_number,
             o.party_ledger_id::text AS party_id, o.party_name, o.reason, o.total::numeric(18,2)::text AS total,
             rev.reversal_id::text AS reversed_by_id, rvv.number AS reversed_by_number,
             o.replaces_voucher_id::text AS replaces_id, rp.number AS replaces_number
        FROM (SELECT r.* FROM ranked r WHERE r.ord > ${offset}::int AND r.ord <= ${offset + limit}::int) o
        LEFT JOIN app.voucher_reversals rev ON rev.original_id = o.id
        LEFT JOIN app.vouchers rvv ON rvv.id = rev.reversal_id
        LEFT JOIN app.vouchers rp ON rp.id = o.replaces_voucher_id
       ORDER BY o.ord`;

    const notes = rows.flatMap((r): NoteSummary[] =>
      // The database CHECKs guarantee a valid kind and status; a row that somehow is not one is left out, not guessed.
      isNoteKind(r.kind) && isVoucherStatus(r.status)
        ? [
            {
              id: r.id,
              kind: r.kind,
              status: r.status,
              number: r.number,
              date: r.date,
              originalId: r.original_id,
              originalNumber: r.original_number,
              partyId: r.party_id,
              partyName: r.party_name ?? "Party",
              reason: r.reason,
              total: r.total,
              reversedBy: ref(r.reversed_by_id, r.reversed_by_number),
              replaces: ref(r.replaces_id, r.replaces_number),
            },
          ]
        : [],
    );
    return {
      notes,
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
// One note
// ---------------------------------------------------------------------------------------------------------------------

export interface NoteLineView {
  lineNo: number;
  /** The line of the original invoice or bill this line is raised against. */
  originalLineNo: number;
  mode: NoteMode;
  description: string;
  /** Goods only ("1.500"); `null` for an allowance. */
  quantity: string | null;
  /** The ORIGINAL rate, goods only; `null` for an allowance. */
  rate: string | null;
  amount: string;
  ledgerId: string;
  ledgerName: string;
  itemId: string | null;
  itemName: string | null;
  itemUnit: string | null;
  taxRateId: string | null;
  taxRatePercent: string | null;
  hsnSac: string | null;
  cgst: string | null;
  sgst: string | null;
  igst: string | null;
}

export interface NoteOriginal {
  /** The voucher id of the invoice or bill (open it at `/invoices/<id>`). */
  id: string;
  number: string | null;
  date: string;
  kind: OriginalKind;
  status: VoucherStatus;
  total: string;
  /** The original has been reversed (no new note can be raised, and a note of it cannot be posted). */
  reversed: boolean;
}

export interface NoteDetail {
  /** The voucher id. */
  id: string;
  kind: NoteKind;
  status: VoucherStatus;
  number: string | null;
  date: string;
  reason: string;
  original: NoteOriginal;
  party: { id: string; name: string; active: boolean };
  lines: NoteLineView[];
  /** The exact sum of the line amounts, the GST in total, the round-off and the whole-rupee total (CA-12). */
  subtotal: string;
  taxTotal: string;
  roundOff: string;
  total: string;
  totalInWords: string;
  /** The GST of the note, as taken over from the original's snapshot; `null` for an untaxed note. */
  gst: InvoiceGst | null;
  /** The postings the database generated (debit and credit per ledger). */
  postings: InvoicePosting[];
  /** When it was posted, "YYYY-MM-DD HH:MM" in India time; `null` for a draft or a discarded note. */
  postedAt: string | null;
  /** The voucher that reversed this note (open it at `/vouchers/<id>`: it has no note page) and the reason. */
  reversedBy: (VoucherRef & { reason: string }) | null;
  /** This note is a replacement for that one. */
  replaces: VoucherRef | null;
  /** The live (draft or posted) replacement of this note, if one was created. */
  replacedBy: (VoucherRef & { status: VoucherStatus }) | null;
}

export interface NoteView {
  note: NoteDetail;
  companyName: string;
  permissions: readonly Permission[];
}

/**
 * One credit or debit note with its lines, totals, postings and correction chain (needs `vouchers.view`); `null` = malformed
 * id, not found, not a note (a reversal voucher has no note header), or not allowed.
 */
export async function getNote(user: VerifiedUser, companyIdHint: string, voucherId: string): Promise<NoteView | null> {
  if (!UUID.test(voucherId)) return null;
  return readInCompany(user, companyIdHint, "vouchers.view", async ({ tx, permissions }) => {
    const [row] = await tx.$queryRaw<
      {
        id: string;
        kind: string;
        status: string;
        number: string | null;
        date: string;
        reason: string;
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
        party_active: boolean | null;
        original_id: string;
        original_number: string | null;
        original_date: string;
        original_status: string;
        original_kind: string | null;
        original_total: string | null;
        original_reversed: boolean;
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
      SELECT v.id::text AS id, n.kind, v.status, v.number, v.voucher_date::text AS date, n.reason,
             n.subtotal::numeric(18,2)::text AS subtotal, n.round_off::numeric(18,2)::text AS round_off,
             n.total::numeric(18,2)::text AS total, n.tax_total::numeric(18,2)::text AS tax_total, n.gst_taxed,
             n.place_of_supply, n.company_gstin, n.company_state, n.party_gstin, n.party_state, n.tax_rounding,
             n.party_ledger_id::text AS party_id, p.name AS party_name, p.is_active AS party_active,
             o.id::text AS original_id, o.number AS original_number, o.voucher_date::text AS original_date, o.status AS original_status,
             oi.kind AS original_kind, oi.total::numeric(18,2)::text AS original_total,
             EXISTS (SELECT 1 FROM app.voucher_reversals orr WHERE orr.original_id = o.id) AS original_reversed,
             to_char(v.posted_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') AS posted_at,
             rev.reversal_id::text AS reversed_by_id, rvv.number AS reversed_by_number, rev.reason AS reversed_by_reason,
             v.replaces_voucher_id::text AS replaces_id, rp.number AS replaces_number,
             repl.id::text AS replaced_by_id, repl.number AS replaced_by_number, repl.status AS replaced_by_status,
             (SELECT c.name FROM app.companies c WHERE c.id = app.current_company_id()) AS company_name
        FROM app.credit_debit_notes n
        JOIN app.vouchers v ON v.company_id = n.company_id AND v.id = n.voucher_id
        JOIN app.vouchers o ON o.company_id = n.company_id AND o.id = n.original_voucher_id
        LEFT JOIN app.invoices oi ON oi.company_id = n.company_id AND oi.voucher_id = n.original_voucher_id
        LEFT JOIN app.ledgers p ON p.company_id = n.company_id AND p.id = n.party_ledger_id
        LEFT JOIN app.voucher_reversals rev ON rev.original_id = v.id
        LEFT JOIN app.vouchers rvv ON rvv.id = rev.reversal_id
        LEFT JOIN app.vouchers rp ON rp.id = v.replaces_voucher_id
        LEFT JOIN app.vouchers repl ON repl.replaces_voucher_id = v.id AND repl.status <> 'discarded'
       WHERE v.id = ${voucherId}::uuid AND n.company_id = app.current_company_id()`;
    if (
      !row ||
      !isNoteKind(row.kind) ||
      !isVoucherStatus(row.status) ||
      !isVoucherStatus(row.original_status) ||
      (row.original_kind !== "sales" && row.original_kind !== "purchase")
    ) {
      return null;
    }

    const lineRows = await tx.$queryRaw<
      {
        line_no: number;
        original_line_no: number;
        mode: string;
        description: string;
        quantity: string | null;
        rate: string | null;
        amount: string;
        ledger_id: string;
        ledger_name: string | null;
        item_id: string | null;
        item_name: string | null;
        item_unit: string | null;
        tax_rate_id: string | null;
        tax_rate_percent: string | null;
        hsn_sac: string | null;
        cgst: string | null;
        sgst: string | null;
        igst: string | null;
      }[]
    >`
      SELECT l.line_no::int AS line_no, l.original_line_no::int AS original_line_no, l.mode, l.description,
             l.quantity::numeric(15,3)::text AS quantity, l.rate::numeric(18,2)::text AS rate, l.amount::numeric(18,2)::text AS amount,
             l.ledger_id::text AS ledger_id, g.name AS ledger_name,
             l.item_id::text AS item_id, it.name AS item_name, it.unit AS item_unit,
             l.tax_rate_id::text AS tax_rate_id, l.tax_rate_percent::numeric(6,3)::text AS tax_rate_percent, l.hsn_sac,
             l.cgst::numeric(18,2)::text AS cgst, l.sgst::numeric(18,2)::text AS sgst, l.igst::numeric(18,2)::text AS igst
        FROM app.credit_debit_note_lines l
        LEFT JOIN app.ledgers g ON g.company_id = l.company_id AND g.id = l.ledger_id
        LEFT JOIN app.items it ON it.company_id = l.company_id AND it.id = l.item_id
       WHERE l.voucher_id = ${voucherId}::uuid AND l.company_id = app.current_company_id()
       ORDER BY l.line_no`;
    const taxRows = row.gst_taxed
      ? await tx.$queryRaw<{ rate_percent: string; taxable: string; cgst: string; sgst: string; igst: string }[]>`
          SELECT t.rate_percent::numeric(6,3)::text AS rate_percent, t.taxable::numeric(18,2)::text AS taxable,
                 t.cgst::numeric(18,2)::text AS cgst, t.sgst::numeric(18,2)::text AS sgst, t.igst::numeric(18,2)::text AS igst
            FROM app.credit_debit_note_tax_lines t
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
    const taxRounding = row.tax_rounding;
    const gst: InvoiceGst | null =
      row.gst_taxed &&
      row.place_of_supply !== null &&
      row.company_gstin !== null &&
      row.company_state !== null &&
      isTaxRounding(taxRounding)
        ? {
            taxRounding,
            place: row.place_of_supply,
            companyGstin: row.company_gstin,
            companyState: row.company_state,
            partyGstin: row.party_gstin,
            partyState: row.party_state,
            interstate: row.place_of_supply !== row.company_state,
            taxTotal: row.tax_total,
            rows: taxRows.map((t): InvoiceTaxRow => ({
              ratePercent: t.rate_percent,
              taxable: t.taxable,
              cgst: t.cgst,
              sgst: t.sgst,
              igst: t.igst,
            })),
          }
        : null;
    return {
      note: {
        id: row.id,
        kind: row.kind,
        status: row.status,
        number: row.number,
        date: row.date,
        reason: row.reason,
        original: {
          id: row.original_id,
          number: row.original_number,
          date: row.original_date,
          kind: row.original_kind,
          status: row.original_status,
          total: row.original_total ?? "0.00",
          reversed: row.original_reversed,
        },
        party: { id: row.party_id, name: row.party_name ?? "Party", active: row.party_active ?? true },
        lines: lineRows.flatMap((l): NoteLineView[] =>
          isNoteMode(l.mode)
            ? [
                {
                  lineNo: l.line_no,
                  originalLineNo: l.original_line_no,
                  mode: l.mode,
                  description: l.description,
                  quantity: l.quantity,
                  rate: l.rate,
                  amount: l.amount,
                  ledgerId: l.ledger_id,
                  ledgerName: l.ledger_name ?? "Ledger",
                  itemId: l.item_id,
                  itemName: l.item_id ? (l.item_name ?? "Item") : null,
                  itemUnit: l.item_id ? (l.item_unit ?? "") : null,
                  taxRateId: l.tax_rate_id,
                  taxRatePercent: l.tax_rate_percent,
                  hsnSac: l.hsn_sac,
                  cgst: l.cgst,
                  sgst: l.sgst,
                  igst: l.igst,
                },
              ]
            : [],
        ),
        subtotal: row.subtotal,
        taxTotal: row.tax_total,
        roundOff: row.round_off,
        total: row.total,
        totalInWords: amountInWords(row.total),
        gst,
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
      },
      companyName: row.company_name ?? "Company",
      permissions: [...permissions].sort(),
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// What a new or edited note is raised against
// ---------------------------------------------------------------------------------------------------------------------

/** Why a note cannot be raised against an invoice or bill now (`null` = it can). */
export type NoteUnavailable = "not_posted" | "reversed";

export interface NoteSourceView {
  /** The kind of note raised against this original: a credit note for an invoice, a debit note for a bill. */
  kind: NoteKind;
  original: {
    id: string;
    number: string | null;
    date: string;
    kind: OriginalKind;
    total: string;
    partyId: string;
    partyName: string;
  };
  /** `null` = a note can be raised now. */
  unavailable: NoteUnavailable | null;
  lines: NoteSourceLine[];
  /**
   * The original's GST snapshot, which the note takes over (never chosen again): `null` for an untaxed original. `rates` holds the
   * percentage of every tax rate used on its lines, by rate id, for the live tax summary.
   */
  gst: {
    taxRounding: TaxRounding;
    place: string;
    companyState: string;
    interstate: boolean;
    rates: { id: string; ratePercent: string }[];
  } | null;
  /** Today in India (the default date of a new note, and the latest the form suggests). */
  today: string;
  permissions: readonly Permission[];
}

/**
 * The original invoice or bill a note is raised against, with each of its lines and how much of it the live notes already use
 * (needs `vouchers.create`; `null` = malformed id, not found, not an invoice or bill, or not allowed). `editingNoteId` leaves the
 * lines of that draft note out of what is used, so the person can see what the draft itself may still take.
 */
export async function getNoteSource(
  user: VerifiedUser,
  companyIdHint: string,
  originalId: string,
  editingNoteId?: string | null,
): Promise<NoteSourceView | null> {
  if (!UUID.test(originalId)) return null;
  const editing = editingNoteId && UUID.test(editingNoteId) ? editingNoteId : null;
  return readInCompany(user, companyIdHint, "vouchers.create", async ({ tx, permissions }) => {
    const [row] = await tx.$queryRaw<
      {
        id: string;
        kind: string;
        status: string;
        number: string | null;
        date: string;
        total: string;
        party_id: string;
        party_name: string | null;
        gst_taxed: boolean;
        place_of_supply: string | null;
        company_state: string | null;
        tax_rounding: string | null;
        reversed: boolean;
      }[]
    >`
      SELECT v.id::text AS id, i.kind, v.status, v.number, v.voucher_date::text AS date, i.total::numeric(18,2)::text AS total,
             i.party_ledger_id::text AS party_id, p.name AS party_name, i.gst_taxed, i.place_of_supply, i.company_state, i.tax_rounding,
             EXISTS (SELECT 1 FROM app.voucher_reversals r WHERE r.original_id = v.id) AS reversed
        FROM app.invoices i
        JOIN app.vouchers v ON v.company_id = i.company_id AND v.id = i.voucher_id
        LEFT JOIN app.ledgers p ON p.company_id = i.company_id AND p.id = i.party_ledger_id
       WHERE v.id = ${originalId}::uuid AND i.company_id = app.current_company_id()`;
    if (!row || (row.kind !== "sales" && row.kind !== "purchase") || !isVoucherStatus(row.status)) return null;

    const lineRows = await tx.$queryRaw<
      {
        line_no: number;
        description: string;
        quantity: string;
        rate: string;
        amount: string;
        ledger_name: string | null;
        item_id: string | null;
        item_name: string | null;
        item_unit: string | null;
        tax_rate_id: string | null;
        tax_rate_percent: string | null;
        hsn_sac: string | null;
        used_quantity: string;
        used_amount: string;
      }[]
    >`
      SELECT l.line_no::int AS line_no, l.description, l.quantity::numeric(15,3)::text AS quantity,
             l.rate::numeric(18,2)::text AS rate, l.amount::numeric(18,2)::text AS amount, g.name AS ledger_name,
             l.item_id::text AS item_id, it.name AS item_name, it.unit AS item_unit,
             l.tax_rate_id::text AS tax_rate_id, l.tax_rate_percent::numeric(6,3)::text AS tax_rate_percent, l.hsn_sac,
             coalesce((SELECT sum(x.quantity)
                         FROM app.credit_debit_note_lines x
                         JOIN app.vouchers xv ON xv.company_id = x.company_id AND xv.id = x.voucher_id
                        WHERE x.company_id = l.company_id AND x.original_voucher_id = l.voucher_id AND x.original_line_no = l.line_no
                          AND x.mode = 'quantity' AND x.voucher_id IS DISTINCT FROM ${editing}::uuid
                          AND xv.status = 'posted'
                          AND NOT EXISTS (SELECT 1 FROM app.voucher_reversals rr WHERE rr.original_id = x.voucher_id)), 0)::numeric(15,3)::text AS used_quantity,
             coalesce((SELECT sum(x.amount)
                         FROM app.credit_debit_note_lines x
                         JOIN app.vouchers xv ON xv.company_id = x.company_id AND xv.id = x.voucher_id
                        WHERE x.company_id = l.company_id AND x.original_voucher_id = l.voucher_id AND x.original_line_no = l.line_no
                          AND x.voucher_id IS DISTINCT FROM ${editing}::uuid
                          AND xv.status = 'posted'
                          AND NOT EXISTS (SELECT 1 FROM app.voucher_reversals rr WHERE rr.original_id = x.voucher_id)), 0)::numeric(18,2)::text AS used_amount
        FROM app.invoice_lines l
        LEFT JOIN app.ledgers g ON g.company_id = l.company_id AND g.id = l.ledger_id
        LEFT JOIN app.items it ON it.company_id = l.company_id AND it.id = l.item_id
       WHERE l.voucher_id = ${originalId}::uuid AND l.company_id = app.current_company_id()
       ORDER BY l.line_no`;

    const lines: NoteSourceLine[] = lineRows.map((l) => ({
      lineNo: l.line_no,
      description: l.description,
      itemId: l.item_id,
      itemName: l.item_id ? (l.item_name ?? "Item") : null,
      itemUnit: l.item_id ? (l.item_unit ?? "") : null,
      quantity: l.quantity,
      rate: l.rate,
      amount: l.amount,
      ledgerName: l.ledger_name ?? "Ledger",
      taxRateId: l.tax_rate_id,
      taxRatePercent: l.tax_rate_percent,
      hsnSac: l.hsn_sac,
      usedQuantity: l.used_quantity,
      usedAmount: l.used_amount,
    }));
    const rates = new Map<string, string>();
    for (const l of lines) if (l.taxRateId && l.taxRatePercent) rates.set(l.taxRateId, l.taxRatePercent);
    const taxRounding = row.tax_rounding;
    const gst: NoteSourceView["gst"] =
      row.gst_taxed && row.place_of_supply !== null && row.company_state !== null && isTaxRounding(taxRounding)
        ? {
            taxRounding,
            place: row.place_of_supply,
            companyState: row.company_state,
            interstate: row.place_of_supply !== row.company_state,
            rates: [...rates.entries()].map(([id, ratePercent]) => ({ id, ratePercent })),
          }
        : null;
    return {
      kind: noteKindOf(row.kind),
      original: {
        id: row.id,
        number: row.number,
        date: row.date,
        kind: row.kind,
        total: row.total,
        partyId: row.party_id,
        partyName: row.party_name ?? "Party",
      },
      unavailable: row.status !== "posted" ? "not_posted" : row.reversed ? "reversed" : null,
      lines,
      gst,
      today: todayInIndia(),
      permissions: [...permissions].sort(),
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The notes of one invoice (for the invoice page)
// ---------------------------------------------------------------------------------------------------------------------

export interface InvoiceNoteRow {
  id: string;
  kind: NoteKind;
  status: VoucherStatus;
  number: string | null;
  date: string;
  reason: string;
  total: string;
  /** The note has been reversed (it then no longer reduces the invoice). */
  reversed: boolean;
}

export interface InvoiceNotes {
  notes: InvoiceNoteRow[];
  /** The sum of the totals of the notes that are posted and not reversed. */
  liveTotal: string;
  /** The kind of note that can be raised against this invoice or bill. */
  noteKind: NoteKind;
}

/**
 * The credit or debit notes raised against one invoice or bill (needs `vouchers.view`; `null` = malformed id, not found, not an
 * invoice or bill, or not allowed). Discarded drafts are left out.
 */
export async function listNotesOfInvoice(
  user: VerifiedUser,
  companyIdHint: string,
  invoiceId: string,
): Promise<InvoiceNotes | null> {
  if (!UUID.test(invoiceId)) return null;
  return readInCompany(user, companyIdHint, "vouchers.view", async ({ tx }) => {
    const [original] = await tx.$queryRaw<{ kind: string }[]>`
      SELECT i.kind FROM app.invoices i WHERE i.voucher_id = ${invoiceId}::uuid AND i.company_id = app.current_company_id()`;
    if (!original || (original.kind !== "sales" && original.kind !== "purchase")) return null;
    const rows = await tx.$queryRaw<
      {
        id: string;
        kind: string;
        status: string;
        number: string | null;
        date: string;
        reason: string;
        total: string;
        reversed: boolean;
      }[]
    >`
      SELECT v.id::text AS id, n.kind, v.status, v.number, v.voucher_date::text AS date, n.reason,
             n.total::numeric(18,2)::text AS total,
             EXISTS (SELECT 1 FROM app.voucher_reversals r WHERE r.original_id = v.id) AS reversed
        FROM app.credit_debit_notes n
        JOIN app.vouchers v ON v.company_id = n.company_id AND v.id = n.voucher_id
       WHERE n.company_id = app.current_company_id() AND n.original_voucher_id = ${invoiceId}::uuid AND v.status <> 'discarded'
       ORDER BY v.voucher_date, v.created_at, v.id`;
    const notes = rows.flatMap((r): InvoiceNoteRow[] =>
      isNoteKind(r.kind) && isVoucherStatus(r.status) ? [{ ...r, kind: r.kind, status: r.status }] : [],
    );
    const live = notes.filter((n) => n.status === "posted" && !n.reversed).map((n) => Money.parse(n.total));
    return { notes, liveTotal: Money.sum(live).toString(), noteKind: noteKindOf(original.kind) };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------------------------------------

/** Validates `raw` (an action's arguments: unknown on purpose) and runs `fn` in the company as someone holding `needs`. */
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

/** The lines in the shape the database function reads: quantities and amounts stay decimal STRINGS (never JSON numbers). */
function linesJson(input: SaveNoteInput): string {
  return JSON.stringify(
    input.lines.map((l) =>
      l.mode === "quantity"
        ? { original_line_no: l.originalLineNo, mode: "quantity", quantity: l.quantity }
        : { original_line_no: l.originalLineNo, mode: "amount", amount: l.amount },
    ),
  );
}

async function saveIn(tx: Tx, input: SaveNoteInput): Promise<string> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT app.save_credit_debit_note_draft(${input.id}::uuid, ${input.originalId}::uuid, ${input.date}::date,
                                            ${input.reason}::text, ${linesJson(input)}::jsonb, ${input.idempotencyKey}::text)::text AS id`;
  return rows[0]!.id;
}

/**
 * Creates a draft credit or debit note (`id` null) or replaces the header and lines of an existing draft. The database takes the
 * party, ledgers, items, tax rates and HSN/SAC from the original lines and the place of supply, GSTINs and rounding option from
 * the original invoice; it computes every amount (goods: the exact quantity x the ORIGINAL rate; a line amount with more than two
 * decimals is refused, never rounded), the tax, the whole-rupee total and the balanced postings. Repeating the same
 * `idempotencyKey` returns the draft the first call created. Needs `vouchers.create`. Returns the voucher id.
 *
 * `raw`: `{ id?: string | null, originalId: string, date, reason (5..200 characters),
 *           lines: ({ originalLineNo, mode: "quantity", quantity } | { originalLineNo, mode: "amount", amount })[] (1..100),
 *           idempotencyKey? }`. The kind of note follows the original: a credit note for a sales invoice, a debit note for a purchase
 *           bill. A debit note by amount is refused for stocked goods (`kg_note_amount_on_stock_line`).
 */
export async function saveNoteDraft(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult<string>> {
  return run(user, companyIdHint, "vouchers.create", saveNoteSchema, raw, ({ tx }, input) => saveIn(tx, input));
}

/**
 * Saves and posts in ONE transaction: if posting is refused (no open financial year, an inactive ledger, a quantity above what
 * the original has left, negative stock ...) nothing is saved and the person's form stays as they typed it. Needs `vouchers.post`
 * (the database re-checks `vouchers.create`). Returns the voucher id and the number the database assigned.
 */
export async function saveAndPostNote(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult<{ id: string; number: string }>> {
  return run(user, companyIdHint, "vouchers.post", saveNoteSchema, raw, async ({ tx }, input) => {
    const id = await saveIn(tx, input);
    const rows = await tx.$queryRaw<{ n: string }[]>`SELECT app.post_voucher(${id}::uuid) AS n`;
    return { id, number: rows[0]!.n };
  });
}
