import "server-only";
import type { z } from "zod";
import type { VerifiedUser } from "@/lib/auth/verified-user.server";
import { refused, type ActionResult } from "@/lib/kg-errors";
import type { TaxRounding } from "@/lib/money";
import type { Permission } from "@/lib/permissions";
import { readInCompany, writeInCompany, type CompanyContext } from "@/lib/tenant.server";
import {
  amountInWords,
  getInvoiceFormData,
  type InvoiceFormData,
  type InvoiceGstHints,
  type InvoiceItemOption,
  type InvoicePartyOption,
} from "@/modules/invoices";
import { isPartyKind, type PartyKind } from "@/modules/parties";
import {
  isVoucherStatus,
  todayInIndia,
  type LedgerOption,
  type VoucherStatus,
  type YearOption,
} from "@/modules/vouchers";
import {
  availableActions,
  DOCUMENT_INVOICE_KIND,
  isDocumentKind,
  isDocumentStatus,
  type DocumentAction,
  type DocumentKind,
  type DocumentStatus,
} from "./model";
import {
  convertDocumentSchema,
  documentListQuerySchema,
  documentStatusSchema,
  documentTargetSchema,
  likePattern,
  saveDocumentSchema,
  tokenForInvalid,
  type SaveDocumentInput,
} from "./schemas";

/**
 * PUBLISHED API of the business-documents module (Phase 3c; docs/features/3c-quotations-and-orders.md): quotations, sales
 * orders and purchase orders. THESE ARE NOT ACCOUNTING ENTRIES: a document never posts, never changes stock and never reaches
 * a ledger, the trial balance, the stock summary or any report; it is not a tax invoice. The amounts are display only, worked
 * out with the same exact arithmetic and the same rounding choices as an invoice (exact `quantity x rate`, the company's
 * `tax_rounding` option, the whole-rupee total of CA-12) and saved with the document. NOT CA-verified: no accounting or tax
 * rule is decided here, and the structural choices (numbering at issue, revise, convert) are listed in the feature spec.
 *
 * Every data function is server-only, takes the VERIFIED user and a company id that is only a selection HINT (TIR-003), and
 * returns a typed view (`null` = not found or not allowed: render the same 404, SD-12) or an `ActionResult`. Amounts are
 * decimal STRINGS ("1234.00"), never numbers. Reading needs `vouchers.view`, every write needs `vouchers.create` (no new
 * permission); the database re-checks both.
 *
 *   listDocuments(user, companyIdHint, kind, filters?): Promise<DocumentListView | null>                  // vouchers.view
 *   getDocument(user, companyIdHint, documentId): Promise<DocumentView | null>                            // vouchers.view
 *   getDocumentFormData(user, companyIdHint, kind): Promise<DocumentFormData | null>                      // vouchers.create
 *   saveDocumentDraft(user, companyIdHint, raw): Promise<ActionResult<string>>                            // the document id
 *   saveAndIssueDocument(user, companyIdHint, raw): Promise<ActionResult<{ id: string; number: string }>> // one transaction
 *   discardDocumentDraft(user, companyIdHint, raw: { id }): Promise<ActionResult>
 *   issueDocument(user, companyIdHint, raw: { id }): Promise<ActionResult<string>>                        // the number, "QT-1"
 *   setDocumentStatus(user, companyIdHint, raw: { id, status, reason? }): Promise<ActionResult>           // accept, reject, expire, confirm, cancel
 *   reviseDocument(user, companyIdHint, raw: { id }): Promise<ActionResult<string>>                       // the new draft's id
 *   convertDocument(user, companyIdHint, raw: { id, ledgerId, idempotencyKey? }): Promise<ActionResult<string>> // the invoice or bill draft's voucher id
 */

export {
  availableActions,
  CANCEL_REASON_MIN_LENGTH,
  documentNumberLabel,
  documentTitle,
  DOCUMENT_ACTIONS,
  DOCUMENT_CONVERT_NOUN,
  DOCUMENT_INVOICE_KIND,
  DOCUMENT_KIND_LABELS,
  DOCUMENT_KIND_PLURALS,
  DOCUMENT_KINDS,
  DOCUMENT_LIST_STATUSES,
  DOCUMENT_NOTICES,
  DOCUMENT_NUMBER_PREFIX,
  DOCUMENT_PARTY_KIND,
  DOCUMENT_PARTY_LABELS,
  DOCUMENT_SLUGS,
  DOCUMENT_STATUS_LABELS,
  DOCUMENT_STATUS_TONES,
  DOCUMENT_STATUSES,
  isDocumentKind,
  isDocumentNotice,
  isDocumentStatus,
  isRevisable,
  kindFromSlug,
  MAX_DOCUMENT_LINES,
  MAX_DOCUMENT_NOTES_LENGTH,
  MAX_REASON_LENGTH,
  NOT_A_TAX_INVOICE_GENERIC,
  notTaxInvoiceNote,
  reasonProblem,
  statusesForKind,
  type DocumentAction,
  type DocumentKind,
  type DocumentNotice,
  type DocumentStatus,
} from "./model";
export {
  DEFAULT_DOCUMENT_PAGE_SIZE,
  DOCUMENT_PAGE_SIZES,
  DOCUMENT_SORT_DIRECTIONS,
  DOCUMENT_SORTS,
  escapeLike,
  MAX_DOCUMENT_SEARCH_LENGTH,
  parseDocumentListQuery,
  type DocumentListQuery,
  type DocumentSort,
  type DocumentSortDirection,
} from "./schemas";

type Tx = CompanyContext["tx"];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------------------------------------------------

export interface DocumentListFilters {
  status?: string | null;
  /** The party (customer or supplier ledger) to show. */
  party?: string | null;
  /** Document date range as "YYYY-MM-DD", both ends inclusive. */
  from?: string | null;
  to?: string | null;
  /** Case-insensitive text found in the number or the party's name. */
  q?: string | null;
  /** "date" (default), "number" or "total"; the direction is "asc" or "desc" (default). */
  sort?: string | null;
  dir?: string | null;
  page?: number | string | null;
  /** Rows per page: 10, 25, 50 or 100 (default 50). */
  size?: number | string | null;
}

/** A link to another document: open it at `/<kind slug>/<id>`. */
export interface DocumentRef {
  id: string;
  /** `null` while a draft. */
  number: string | null;
  status: DocumentStatus;
}

export interface DocumentSummary {
  id: string;
  kind: DocumentKind;
  status: DocumentStatus;
  /** `null` while a draft. */
  number: string | null;
  date: string;
  validUntil: string | null;
  deliveryDate: string | null;
  partyId: string;
  /** The party's name; a person who may not see the chart gets a neutral word instead. */
  partyName: string;
  /** The whole-rupee total, a decimal string. Display only: nothing here reaches the books. */
  total: string;
  /** This document is a revision of an earlier one. */
  revisesNumber: string | null;
}

export interface DocumentListView {
  documents: DocumentSummary[];
  permissions: readonly Permission[];
  matchCount: number;
  page: number;
  pageCount: number;
  /** Rows per page. */
  limit: number;
}

/**
 * The documents of ONE kind (needs `vouchers.view`), newest first unless sorted otherwise, one page at a time; `null` = not
 * found / not allowed / not a kind. Every filter is validated and reaches the database as a bound parameter; the sort is
 * chosen from a fixed list, so no part of the SQL is built from input.
 */
export async function listDocuments(
  user: VerifiedUser,
  companyIdHint: string,
  kind: string,
  filters: DocumentListFilters = {},
): Promise<DocumentListView | null> {
  if (!isDocumentKind(kind)) return null;
  const query = documentListQuerySchema.parse({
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
  const { status, party, from, to, sort, dir } = query;
  const pattern = likePattern(query.q);
  const limit = query.size;
  return readInCompany(user, companyIdHint, "vouchers.view", async ({ tx, permissions }) => {
    const [counted] = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n
        FROM app.business_documents d
        LEFT JOIN app.ledgers p ON p.company_id = d.company_id AND p.id = d.party_ledger_id
       WHERE d.company_id = app.current_company_id() AND d.kind = ${kind}::text
         AND (${status}::text IS NULL OR d.status = ${status}::text)
         AND (${party}::uuid IS NULL OR d.party_ledger_id = ${party}::uuid)
         AND (${from}::date IS NULL OR d.document_date >= ${from}::date)
         AND (${to}::date IS NULL OR d.document_date <= ${to}::date)
         AND (${pattern}::text IS NULL OR d.number ILIKE ${pattern}::text ESCAPE '!' OR p.name ILIKE ${pattern}::text ESCAPE '!')`;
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
        valid_until: string | null;
        delivery_date: string | null;
        party_id: string;
        party_name: string | null;
        total: string;
        revises_number: string | null;
      }[]
    >`
      WITH picked AS (
        SELECT d.id, d.kind, d.status, d.number, d.document_date, d.created_at, d.valid_until, d.delivery_date,
               d.party_ledger_id, p.name AS party_name, d.total, d.revises_id,
               nullif(substring(d.number from '[0-9]+$'), '')::numeric AS number_seq
          FROM app.business_documents d
          LEFT JOIN app.ledgers p ON p.company_id = d.company_id AND p.id = d.party_ledger_id
         WHERE d.company_id = app.current_company_id() AND d.kind = ${kind}::text
           AND (${status}::text IS NULL OR d.status = ${status}::text)
           AND (${party}::uuid IS NULL OR d.party_ledger_id = ${party}::uuid)
           AND (${from}::date IS NULL OR d.document_date >= ${from}::date)
           AND (${to}::date IS NULL OR d.document_date <= ${to}::date)
           AND (${pattern}::text IS NULL OR d.number ILIKE ${pattern}::text ESCAPE '!' OR p.name ILIKE ${pattern}::text ESCAPE '!')
      ), ranked AS (
        SELECT q.*, row_number() OVER (ORDER BY
                 CASE WHEN ${sort}::text = 'date' AND ${dir}::text = 'asc' THEN q.document_date END ASC,
                 CASE WHEN ${sort}::text = 'date' AND ${dir}::text = 'desc' THEN q.document_date END DESC,
                 CASE WHEN ${sort}::text = 'date' AND ${dir}::text = 'asc' THEN q.created_at END ASC,
                 CASE WHEN ${sort}::text = 'date' AND ${dir}::text = 'desc' THEN q.created_at END DESC,
                 CASE WHEN ${sort}::text = 'total' AND ${dir}::text = 'asc' THEN q.total END ASC,
                 CASE WHEN ${sort}::text = 'total' AND ${dir}::text = 'desc' THEN q.total END DESC,
                 CASE WHEN ${sort}::text = 'number' AND ${dir}::text = 'asc' THEN q.number_seq END ASC NULLS LAST,
                 CASE WHEN ${sort}::text = 'number' AND ${dir}::text = 'desc' THEN q.number_seq END DESC NULLS LAST,
                 q.document_date DESC, q.created_at DESC, q.id DESC) AS ord
          FROM picked q
      )
      SELECT o.id::text AS id, o.kind, o.status, o.number, o.document_date::text AS date, o.valid_until::text AS valid_until,
             o.delivery_date::text AS delivery_date, o.party_ledger_id::text AS party_id, o.party_name,
             o.total::numeric(18,2)::text AS total, rv.number AS revises_number
        FROM (SELECT r.* FROM ranked r WHERE r.ord > ${offset}::int AND r.ord <= ${offset + limit}::int) o
        LEFT JOIN app.business_documents rv ON rv.company_id = app.current_company_id() AND rv.id = o.revises_id
       ORDER BY o.ord`;

    const documents = rows.flatMap((r): DocumentSummary[] =>
      // The database CHECKs guarantee a valid kind and status; a row that somehow is not one is left out, not guessed.
      isDocumentKind(r.kind) && isDocumentStatus(r.status)
        ? [
            {
              id: r.id,
              kind: r.kind,
              status: r.status,
              number: r.number,
              date: r.date,
              validUntil: r.valid_until,
              deliveryDate: r.delivery_date,
              partyId: r.party_id,
              partyName: r.party_name ?? "Party",
              total: r.total,
              revisesNumber: r.revises_number,
            },
          ]
        : [],
    );
    return { documents, permissions: [...permissions].sort(), matchCount, page, pageCount, limit };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// One document
// ---------------------------------------------------------------------------------------------------------------------

export interface DocumentLineView {
  lineNo: number;
  description: string;
  /** Three decimals ("2.500"). */
  quantity: string;
  rate: string;
  amount: string;
  /** The item on this line; `null` for a plain line. A person who may not see items gets a neutral name. */
  itemId: string | null;
  itemName: string | null;
  itemUnit: string | null;
  /** GST: the tax rate picked for the line and the percentage AS SAVED ("18.000"); `null` = an untaxed line. */
  taxRateId: string | null;
  taxRatePercent: string | null;
  /** The rate's current name (for an editor whose rate has since been deactivated). */
  taxRateName: string | null;
  hsnSac: string | null;
  /** The line's own tax split as saved (only under `per_tax_line`); `null` otherwise. */
  cgst: string | null;
  sgst: string | null;
  igst: string | null;
}

export interface DocumentTaxRow {
  /** "18.000". */
  ratePercent: string;
  taxable: string;
  cgst: string;
  sgst: string;
  igst: string;
}

/** The GST shown on a taxed document, as saved (a snapshot: changing the registration or the party later never alters it). */
export interface DocumentGst {
  taxRounding: TaxRounding;
  place: string;
  companyGstin: string;
  companyState: string;
  partyGstin: string | null;
  partyState: string | null;
  interstate: boolean;
  taxTotal: string;
  rows: DocumentTaxRow[];
}

export interface DocumentDetail {
  id: string;
  kind: DocumentKind;
  status: DocumentStatus;
  /** `null` while a draft. */
  number: string | null;
  date: string;
  /** A quotation's last day; `null` = none set. */
  validUntil: string | null;
  /** An order's wanted date; `null` = none set. */
  deliveryDate: string | null;
  notes: string | null;
  party: { id: string; name: string; kind: PartyKind | null; active: boolean };
  lines: DocumentLineView[];
  /** The exact sum of the line amounts, the tax, the round-off and the whole-rupee total (CA-12). Display only. */
  subtotal: string;
  taxTotal: string;
  roundOff: string;
  total: string;
  /** "Rupees One Lakh Twenty Three Thousand Four Hundred Fifty Six Only" (Indian numbering). */
  totalInWords: string;
  gst: DocumentGst | null;
  /** The reason given when it was rejected, expired, confirmed or cancelled; `null` = none. */
  statusReason: string | null;
  /** When the status last changed, "YYYY-MM-DD HH:MM" in India time; `null` for a draft. */
  statusChangedAt: string | null;
  /** When it was issued (numbered), "YYYY-MM-DD HH:MM" in India time; `null` for a draft or a discarded draft. */
  issuedAt: string | null;
  /** The earlier document this one revises, and the live (not discarded) revision of this one. */
  revises: DocumentRef | null;
  revisedBy: DocumentRef | null;
  /** The invoice or bill draft created from this document (open it at `/invoices/<id>`), and whether it was since discarded. */
  converted: { id: string; number: string | null; status: VoucherStatus; discarded: boolean } | null;
}

export interface DocumentView {
  document: DocumentDetail;
  /** For the printed page. No tax identifier appears unless the document is taxed; no address (not specified, CA-08). */
  companyName: string;
  permissions: readonly Permission[];
  /** What this person may do with the document now, in display order (every one needs `vouchers.create`). */
  actions: DocumentAction[];
}

const isTaxRounding = (value: string | null): value is TaxRounding =>
  value === "invoice_total_only" || value === "per_tax_line";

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
): DocumentGst | null {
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
 * One document with its lines, totals and links (needs `vouchers.view`); `null` = malformed id, not found, or not allowed.
 * The kind is part of the answer: a page for one kind must refuse a document of another.
 */
export async function getDocument(
  user: VerifiedUser,
  companyIdHint: string,
  documentId: string,
): Promise<DocumentView | null> {
  if (!UUID.test(documentId)) return null;
  return readInCompany(user, companyIdHint, "vouchers.view", async ({ tx, permissions }) => {
    const [row] = await tx.$queryRaw<
      {
        id: string;
        kind: string;
        status: string;
        number: string | null;
        date: string;
        valid_until: string | null;
        delivery_date: string | null;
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
        status_reason: string | null;
        status_changed_at: string | null;
        issued_at: string | null;
        party_id: string;
        party_name: string | null;
        party_kind: string | null;
        party_active: boolean | null;
        revises_id: string | null;
        revises_number: string | null;
        revises_status: string | null;
        revised_by_id: string | null;
        revised_by_number: string | null;
        revised_by_status: string | null;
        converted_id: string | null;
        converted_number: string | null;
        converted_status: string | null;
        company_name: string | null;
      }[]
    >`
      SELECT d.id::text AS id, d.kind, d.status, d.number, d.document_date::text AS date, d.valid_until::text AS valid_until,
             d.delivery_date::text AS delivery_date, d.notes, d.subtotal::numeric(18,2)::text AS subtotal,
             d.tax_total::numeric(18,2)::text AS tax_total, d.round_off::numeric(18,2)::text AS round_off,
             d.total::numeric(18,2)::text AS total, d.gst_taxed, d.place_of_supply, d.company_gstin, d.company_state,
             d.party_gstin, d.party_state, d.tax_rounding, d.status_reason,
             to_char(d.status_changed_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') AS status_changed_at,
             to_char(d.issued_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') AS issued_at,
             d.party_ledger_id::text AS party_id, p.name AS party_name, p.party_kind, p.is_active AS party_active,
             rv.id::text AS revises_id, rv.number AS revises_number, rv.status AS revises_status,
             nx.id::text AS revised_by_id, nx.number AS revised_by_number, nx.status AS revised_by_status,
             cv.id::text AS converted_id, cv.number AS converted_number, cv.status AS converted_status,
             (SELECT c.name FROM app.companies c WHERE c.id = app.current_company_id()) AS company_name
        FROM app.business_documents d
        LEFT JOIN app.ledgers p ON p.company_id = d.company_id AND p.id = d.party_ledger_id
        LEFT JOIN app.business_documents rv ON rv.company_id = d.company_id AND rv.id = d.revises_id
        LEFT JOIN app.business_documents nx ON nx.company_id = d.company_id AND nx.revises_id = d.id AND nx.status <> 'discarded'
        LEFT JOIN app.vouchers cv ON cv.company_id = d.company_id AND cv.id = d.converted_voucher_id
       WHERE d.id = ${documentId}::uuid AND d.company_id = app.current_company_id()`;
    if (!row || !isDocumentKind(row.kind) || !isDocumentStatus(row.status)) return null;

    const lineRows = await tx.$queryRaw<
      {
        line_no: number;
        description: string;
        quantity: string;
        rate: string;
        amount: string;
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
             l.item_id::text AS item_id, it.name AS item_name, it.unit AS item_unit,
             l.tax_rate_id::text AS tax_rate_id, l.tax_rate_percent::numeric(6,3)::text AS tax_rate_percent,
             tr.name AS tax_rate_name, l.hsn_sac,
             l.cgst::numeric(18,2)::text AS cgst, l.sgst::numeric(18,2)::text AS sgst, l.igst::numeric(18,2)::text AS igst
        FROM app.business_document_lines l
        LEFT JOIN app.items it ON it.company_id = l.company_id AND it.id = l.item_id
        LEFT JOIN app.tax_rates tr ON tr.company_id = l.company_id AND tr.id = l.tax_rate_id
       WHERE l.document_id = ${documentId}::uuid AND l.company_id = app.current_company_id()
       ORDER BY l.line_no`;
    const taxRows = row.gst_taxed
      ? await tx.$queryRaw<{ rate_percent: string; taxable: string; cgst: string; sgst: string; igst: string }[]>`
          SELECT t.rate_percent::numeric(6,3)::text AS rate_percent, t.taxable::numeric(18,2)::text AS taxable,
                 t.cgst::numeric(18,2)::text AS cgst, t.sgst::numeric(18,2)::text AS sgst, t.igst::numeric(18,2)::text AS igst
            FROM app.business_document_tax_lines t
           WHERE t.document_id = ${documentId}::uuid AND t.company_id = app.current_company_id()
           ORDER BY t.rate_percent`
      : [];

    const refOf = (id: string | null, number: string | null, status: string | null): DocumentRef | null =>
      id && isDocumentStatus(status) ? { id, number, status } : null;
    const revisedBy = refOf(row.revised_by_id, row.revised_by_number, row.revised_by_status);
    const converted =
      row.converted_id && isVoucherStatus(row.converted_status)
        ? {
            id: row.converted_id,
            number: row.converted_number,
            status: row.converted_status,
            discarded: row.converted_status === "discarded",
          }
        : null;
    const detail: DocumentDetail = {
      id: row.id,
      kind: row.kind,
      status: row.status,
      number: row.number,
      date: row.date,
      validUntil: row.valid_until,
      deliveryDate: row.delivery_date,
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
      statusReason: row.status_reason,
      statusChangedAt: row.status_changed_at,
      issuedAt: row.issued_at,
      revises: refOf(row.revises_id, row.revises_number, row.revises_status),
      revisedBy,
      converted,
    };
    const canWrite = permissions.has("vouchers.create");
    return {
      document: detail,
      companyName: row.company_name ?? "Company",
      permissions: [...permissions].sort(),
      actions: canWrite
        ? availableActions({
            kind: detail.kind,
            status: detail.status,
            validUntil: detail.validUntil,
            today: todayInIndia(),
            linkDiscarded: converted?.discarded ?? false,
            hasLiveRevision: revisedBy !== null,
          })
        : [],
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The entry form's data
// ---------------------------------------------------------------------------------------------------------------------

export interface DocumentFormData {
  kind: DocumentKind;
  /** Active parties of the right kind only (a customer for a quotation or a sales order, a supplier for a purchase order). */
  parties: InvoicePartyOption[];
  /** Active ledgers with their group path: used only to choose the ledger of an invoice when converting. */
  ledgers: LedgerOption[];
  /** The Inventory ledger carries stock postings only, so a plain invoice line may not use it; `null` until chosen. */
  inventoryLedgerId: string | null;
  /** Active items for the line picker (empty without `accounts.view`). The quantity on hand is not used: a document checks no stock. */
  items: InvoiceItemOption[];
  /** GST hints: only whether the company can show tax (Regular with a GSTIN), its state, its rounding option and the active rates. */
  gst: InvoiceGstHints;
  years: YearOption[];
  permissions: readonly Permission[];
}

/**
 * What the new / edit form needs (needs `vouchers.create`; the parties, ledgers and items also need `accounts.view`: a person
 * who may create vouchers but not see the chart gets empty pickers, never someone else's data). It is the invoice form's data
 * for the matching kind (a sales invoice for a quotation or a sales order, a purchase bill for a purchase order) with only
 * the parties the document may use.
 */
export async function getDocumentFormData(
  user: VerifiedUser,
  companyIdHint: string,
  kind: string,
): Promise<DocumentFormData | null> {
  if (!isDocumentKind(kind)) return null;
  const data: InvoiceFormData | null = await getInvoiceFormData(user, companyIdHint, DOCUMENT_INVOICE_KIND[kind]);
  if (!data) return null;
  return {
    kind,
    parties: data.parties.filter((p) => p.matchesKind),
    ledgers: data.ledgers,
    inventoryLedgerId: data.inventoryLedgerId,
    items: data.items,
    gst: data.gst,
    years: data.years,
    permissions: data.permissions,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Validates `raw` (an action's arguments: unknown on purpose) and runs `fn` in the company as someone holding
 * `vouchers.create`. A validation failure is a fixed message, never the validator's text.
 */
async function run<S extends z.ZodType, T>(
  user: VerifiedUser,
  companyIdHint: string,
  schema: S,
  raw: unknown,
  fn: (ctx: CompanyContext, input: z.output<S>) => Promise<T>,
): Promise<ActionResult<T>> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return refused(tokenForInvalid(parsed.error));
  return writeInCompany(user, companyIdHint, "vouchers.create", (ctx) => fn(ctx, parsed.data));
}

/** The lines in the shape the database function reads: quantities and rates stay decimal STRINGS (never JSON numbers). */
function linesJson(input: SaveDocumentInput): string {
  return JSON.stringify(
    input.lines.map((l) => ({
      description: l.description,
      quantity: l.quantity,
      rate: l.rate,
      item_id: l.itemId,
      tax_rate_id: l.taxRateId,
      hsn_sac: l.hsnSac,
    })),
  );
}

async function saveIn(tx: Tx, input: SaveDocumentInput): Promise<string> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT app.save_business_document_draft(${input.id}::uuid, ${input.kind}::text, ${input.partyId}::uuid, ${input.date}::date,
                                            ${input.validUntil}::date, ${input.deliveryDate}::date, ${input.placeOfSupply}::text,
                                            ${input.notes}::text, ${linesJson(input)}::jsonb, ${input.idempotencyKey}::text)::text AS id`;
  return rows[0]!.id;
}

/**
 * Creates a draft document (`id` null) or replaces the header and lines of an existing draft. The database computes every
 * amount (exact `quantity x rate`, the whole-rupee total, the round-off, the GST of the lines that carry a rate) and refuses
 * a line amount with more than two decimals instead of rounding it. Repeating the same `idempotencyKey` returns the draft the
 * first call created. Returns the document id.
 *
 * `raw`: `{ id?: string | null, kind, partyId, date, validUntil?, deliveryDate?, notes?, placeOfSupply?,
 *           lines: { description, quantity, rate, itemId?, taxRateId?, hsnSac? }[] (1..100), idempotencyKey? }`. There is no ledger
 *           on a line: a document posts nothing. A quotation may carry `validUntil`, an order `deliveryDate`; never both.
 */
export async function saveDocumentDraft(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult<string>> {
  return run(user, companyIdHint, saveDocumentSchema, raw, ({ tx }, input) => saveIn(tx, input));
}

/**
 * Saves and issues in ONE transaction: if issuing is refused (no financial year covers the date, the party is inactive ...)
 * nothing is saved and the person's form stays as they typed it. Returns the document id and its number. `raw` as for
 * `saveDocumentDraft`.
 */
export async function saveAndIssueDocument(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult<{ id: string; number: string }>> {
  return run(user, companyIdHint, saveDocumentSchema, raw, async ({ tx }, input) => {
    const id = await saveIn(tx, input);
    const rows = await tx.$queryRaw<{ n: string }[]>`SELECT app.issue_business_document(${id}::uuid)::text AS n`;
    return { id, number: rows[0]!.n };
  });
}

/** Discards a draft (it was never numbered and stays in the audit history). Discarding twice is harmless. `raw`: `{ id }`. */
export async function discardDocumentDraft(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult> {
  return run(user, companyIdHint, documentTargetSchema, raw, async ({ tx }, input) => {
    await tx.$executeRaw`SELECT app.discard_business_document_draft(${input.id}::uuid)`;
    return undefined;
  });
}

/**
 * Issues a draft: it gets the next number of its kind and financial year ("QT-1", never reused) and can no longer be edited.
 * Issuing a revision supersedes the earlier version. Returns the number. `raw`: `{ id }`.
 */
export async function issueDocument(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult<string>> {
  return run(user, companyIdHint, documentTargetSchema, raw, async ({ tx }, input) => {
    const rows = await tx.$queryRaw<{ n: string }[]>`SELECT app.issue_business_document(${input.id}::uuid)::text AS n`;
    return rows[0]!.n;
  });
}

/**
 * Moves an issued document along its path: a quotation to `accepted`, `rejected` or `expired` (only after its valid-until
 * date), an order to `confirmed` or `cancelled` (cancelling needs a written reason). `raw`: `{ id, status, reason? }`.
 */
export async function setDocumentStatus(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult> {
  return run(user, companyIdHint, documentStatusSchema, raw, async ({ tx }, input) => {
    await tx.$executeRaw`SELECT app.set_business_document_status(${input.id}::uuid, ${input.status}::text, ${input.reason}::text)`;
    return undefined;
  });
}

/**
 * Revises an issued document: a NEW draft carrying its header and lines, linked to it. The earlier document is kept exactly as
 * it was and becomes superseded when the revision is issued. Returns the new draft's id. `raw`: `{ id }`.
 */
export async function reviseDocument(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult<string>> {
  return run(user, companyIdHint, documentTargetSchema, raw, async ({ tx }, input) => {
    const rows = await tx.$queryRaw<
      { id: string }[]
    >`SELECT app.revise_business_document(${input.id}::uuid)::text AS id`;
    return rows[0]!.id;
  });
}

/**
 * Creates the sales invoice draft (quotation, sales order) or purchase bill draft (purchase order) from a document, through
 * the invoice engine's own draft function. No stock is reserved or checked. `ledgerId` is the one ledger the new lines are
 * posted to (the person picks it; the invoice checks apply to it). A document converts once unless the draft it created was
 * discarded. Returns the new invoice's voucher id (open it at `/invoices/<id>`). `raw`: `{ id, ledgerId, idempotencyKey? }`.
 */
export async function convertDocument(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult<string>> {
  return run(user, companyIdHint, convertDocumentSchema, raw, async ({ tx }, input) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT app.convert_business_document(${input.id}::uuid, ${input.ledgerId}::uuid, ${input.idempotencyKey}::text)::text AS id`;
    return rows[0]!.id;
  });
}
