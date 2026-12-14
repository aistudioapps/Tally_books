import "server-only";
import type { z } from "zod";
import type { VerifiedUser } from "@/lib/auth/verified-user.server";
import { refused, type ActionResult } from "@/lib/kg-errors";
import { Money } from "@/lib/money";
import type { Permission } from "@/lib/permissions";
import { readInCompany, writeInCompany, type CompanyContext } from "@/lib/tenant.server";
import {
  clampListLimit,
  DEFAULT_NUMBER_FORMAT,
  DISPLAY_VOUCHER_TYPES,
  isDisplayVoucherType,
  isVoucherStatus,
  type DisplayVoucherType,
  type NumberFormat,
  type VoucherStatus,
} from "./model";
import {
  likePattern,
  numberFormatSchema,
  reverseVoucherSchema,
  saveVoucherSchema,
  tokenForInvalid,
  voucherListQuerySchema,
  voucherTargetSchema,
  type SaveVoucherInput,
} from "./schemas";

export {
  clampListLimit,
  DEFAULT_LIST_LIMIT,
  DEFAULT_NUMBER_FORMAT,
  GUIDANCE_NOTE,
  DISPLAY_VOUCHER_TYPES,
  INVOICE_VOUCHER_TYPES,
  isDisplayVoucherType,
  isInvoiceVoucherType,
  isNoteVoucherType,
  isStockVoucherType,
  isVoucherNotice,
  isVoucherStatus,
  isVoucherType,
  MAX_LIST_LIMIT,
  NOTE_VOUCHER_TYPES,
  numberLabel,
  readableDate,
  readableDateTime,
  STOCK_VOUCHER_TYPES,
  todayInIndia,
  TYPE_GUIDANCE,
  VOUCHER_NOTICES,
  VOUCHER_STATUS_LABELS,
  VOUCHER_STATUSES,
  VOUCHER_TYPE_LABELS,
  VOUCHER_TYPES,
  type DisplayVoucherType,
  type InvoiceVoucherType,
  type NoteVoucherType,
  type NumberFormat,
  type StockVoucherType,
  type VoucherNotice,
  type VoucherStatus,
  type VoucherType,
} from "./model";
export {
  DEFAULT_VOUCHER_PAGE_SIZE,
  DEFAULT_VOUCHER_SORT,
  DEFAULT_VOUCHER_SORT_DIRECTION,
  escapeLike,
  MAX_VOUCHER_SEARCH_LENGTH,
  parseVoucherListQuery,
  VOUCHER_PAGE_SIZES,
  VOUCHER_SORT_DIRECTIONS,
  VOUCHER_SORTS,
  type VoucherListQuery,
  type VoucherSort,
  type VoucherSortDirection,
} from "./schemas";

/**
 * Vouchers (Phase 1C, D-053): the list, one voucher, the data the entry form needs, and the writes. The rules (a posted
 * voucher balances exactly and is never edited, a correction is a reversal plus a replacement, a voucher is posted only
 * inside an open financial year) live in the database functions this module calls; each one re-checks membership and
 * the permission and takes the company from the verified context.
 *
 * `companyIdHint` is only a selection hint (TIR-002 / TIR-003); the id of the voucher or ledger a person picked is a
 * TARGET that the database resolves inside the verified company (TIR-004). Amounts are decimal STRINGS from the
 * database to the screen (`::numeric(18,2)::text`) and back; totals use the `Money` type, never a JavaScript number.
 * Numbering and the voucher types' ledger rules are PROVISIONAL (CA-07, CA-14): see docs/ca-review-items.md.
 */

export interface VoucherRef {
  id: string;
  /** `null` while that voucher is still a draft. */
  number: string | null;
}

export interface VoucherSummary {
  id: string;
  /** Any stored type, including "sales" and "purchase" (invoices); only the first four can be created in the grid. */
  type: DisplayVoucherType;
  status: VoucherStatus;
  number: string | null;
  date: string;
  narration: string | null;
  /** The sum of the debit side, as a decimal string. */
  total: string;
  reversedBy: VoucherRef | null;
  reverses: VoucherRef | null;
  replaces: VoucherRef | null;
  /** The year-end closing journal of a company on `close_to_reserves`, or the reversal of one (D-061). */
  isYearEndClosing: boolean;
}

export interface VoucherListFilters {
  status?: string | null;
  type?: string | null;
  /** Rows per page (a whole number from 1 to 200; the default is 100). */
  limit?: number | string | null;
  /** Case-insensitive text found in the narration or the voucher number. */
  q?: string | null;
  /** Voucher date range as "YYYY-MM-DD", both ends inclusive. */
  from?: string | null;
  to?: string | null;
  /** "date" (default), "number" or "amount"; the direction is "asc" or "desc" (default). */
  sort?: string | null;
  dir?: string | null;
  /** The page to show, from 1 (a page past the end is the last page). */
  page?: number | string | null;
}

export interface VoucherListView {
  vouchers: VoucherSummary[];
  permissions: readonly Permission[];
  /** How many active ledgers the company has; `null` when this person may not see the chart. */
  activeLedgerCount: number | null;
  /** Rows per page. */
  limit: number;
  /** More vouchers exist after this page. */
  truncated: boolean;
  /** How many vouchers match the filters in all (every page). */
  matchCount: number;
  /** The page shown (from 1) and how many pages there are. */
  page: number;
  pageCount: number;
}

const ref = (id: string | null, number: string | null): VoucherRef | null => (id ? { id, number } : null);

/**
 * Vouchers of a company (needs `vouchers.view`), newest first unless sorted otherwise, one page at a time; `null` =
 * not found / not allowed (SD-12). Every filter is validated (`voucherListQuerySchema`) and reaches the database as a
 * bound parameter; the sort is chosen from a fixed list inside the query, so no part of the SQL is built from input.
 * The read goes through `readInCompany`: the same membership check, permission and row-level security as before.
 */
export async function getVoucherList(
  user: VerifiedUser,
  companyIdHint: string,
  filters: VoucherListFilters = {},
): Promise<VoucherListView | null> {
  const query = voucherListQuerySchema.parse({
    status: filters.status,
    type: filters.type,
    q: filters.q,
    from: filters.from,
    to: filters.to,
    sort: filters.sort,
    dir: filters.dir,
    page: filters.page,
  });
  const { status, type, from, to, sort, dir } = query;
  const pattern = likePattern(query.q);
  const limit = clampListLimit(filters.limit);
  return readInCompany(user, companyIdHint, "vouchers.view", async ({ tx, permissions }) => {
    const [counted] = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n
        FROM app.vouchers v
       WHERE v.company_id = app.current_company_id()
         AND (${status}::text IS NULL OR v.status = ${status}::text)
         AND (${type}::text IS NULL OR v.voucher_type = ${type}::text)
         AND (${from}::date IS NULL OR v.voucher_date >= ${from}::date)
         AND (${to}::date IS NULL OR v.voucher_date <= ${to}::date)
         AND (${pattern}::text IS NULL OR v.narration ILIKE ${pattern}::text ESCAPE '!' OR v.number ILIKE ${pattern}::text ESCAPE '!')`;
    const matchCount = counted?.n ?? 0;
    const pageCount = Math.max(1, Math.ceil(matchCount / limit));
    // A page past the end is the last page (a stale link after vouchers were discarded must not show an empty list).
    const page = Math.min(query.page, pageCount);
    const offset = (page - 1) * limit;

    const rows = await tx.$queryRaw<
      {
        id: string;
        type: string;
        status: string;
        number: string | null;
        date: string;
        narration: string | null;
        total: string;
        reversed_by_id: string | null;
        reversed_by_number: string | null;
        reverses_id: string | null;
        reverses_number: string | null;
        replaces_id: string | null;
        replaces_number: string | null;
        is_year_end_closing: boolean;
      }[]
    >`
      WITH picked AS (
        SELECT v.id, v.voucher_type, v.status, v.number, v.voucher_date, v.created_at, v.narration,
               v.replaces_voucher_id, v.is_year_end_closing,
               coalesce((SELECT sum(l.debit) FROM app.voucher_lines l WHERE l.company_id = v.company_id AND l.voucher_id = v.id
                           AND (l.line_kind IN ('normal', 'tax') OR v.voucher_type = 'stock_adjustment')), 0.00) AS total,
               nullif(substring(v.number from '[0-9]+$'), '')::numeric AS number_seq
          FROM app.vouchers v
         WHERE v.company_id = app.current_company_id()
           AND (${status}::text IS NULL OR v.status = ${status}::text)
           AND (${type}::text IS NULL OR v.voucher_type = ${type}::text)
           AND (${from}::date IS NULL OR v.voucher_date >= ${from}::date)
           AND (${to}::date IS NULL OR v.voucher_date <= ${to}::date)
           AND (${pattern}::text IS NULL OR v.narration ILIKE ${pattern}::text ESCAPE '!' OR v.number ILIKE ${pattern}::text ESCAPE '!')
      ), ranked AS (
        SELECT p.*, row_number() OVER (ORDER BY
                 CASE WHEN ${sort}::text = 'date' AND ${dir}::text = 'asc' THEN p.voucher_date END ASC,
                 CASE WHEN ${sort}::text = 'date' AND ${dir}::text = 'desc' THEN p.voucher_date END DESC,
                 CASE WHEN ${sort}::text = 'date' AND ${dir}::text = 'asc' THEN p.created_at END ASC,
                 CASE WHEN ${sort}::text = 'date' AND ${dir}::text = 'desc' THEN p.created_at END DESC,
                 CASE WHEN ${sort}::text = 'amount' AND ${dir}::text = 'asc' THEN p.total END ASC,
                 CASE WHEN ${sort}::text = 'amount' AND ${dir}::text = 'desc' THEN p.total END DESC,
                 CASE WHEN ${sort}::text = 'number' AND ${dir}::text = 'asc' THEN p.number_seq END ASC NULLS LAST,
                 CASE WHEN ${sort}::text = 'number' AND ${dir}::text = 'desc' THEN p.number_seq END DESC NULLS LAST,
                 p.voucher_date DESC, p.created_at DESC, p.id DESC) AS ord
          FROM picked p
      )
      SELECT o.id::text AS id, o.voucher_type AS type, o.status, o.number, o.voucher_date::text AS date, o.narration,
             o.total::numeric(18,2)::text AS total,
             rev.reversal_id::text AS reversed_by_id, rvv.number AS reversed_by_number,
             rr.original_id::text AS reverses_id, ro.number AS reverses_number,
             o.replaces_voucher_id::text AS replaces_id, rp.number AS replaces_number,
             o.is_year_end_closing
        FROM (SELECT r.* FROM ranked r WHERE r.ord > ${offset}::int AND r.ord <= ${offset + limit}::int) o
        LEFT JOIN app.voucher_reversals rev ON rev.original_id = o.id
        LEFT JOIN app.vouchers rvv ON rvv.id = rev.reversal_id
        LEFT JOIN app.voucher_reversals rr ON rr.reversal_id = o.id
        LEFT JOIN app.vouchers ro ON ro.id = rr.original_id
        LEFT JOIN app.vouchers rp ON rp.id = o.replaces_voucher_id
       ORDER BY o.ord`;
    const vouchers = rows.flatMap((r): VoucherSummary[] =>
      // The database CHECKs guarantee a valid type and status; a row that somehow is not one is left out, not guessed.
      isDisplayVoucherType(r.type) && isVoucherStatus(r.status)
        ? [
            {
              id: r.id,
              type: r.type,
              status: r.status,
              number: r.number,
              date: r.date,
              narration: r.narration,
              total: r.total,
              reversedBy: ref(r.reversed_by_id, r.reversed_by_number),
              reverses: ref(r.reverses_id, r.reverses_number),
              replaces: ref(r.replaces_id, r.replaces_number),
              isYearEndClosing: r.is_year_end_closing,
            },
          ]
        : [],
    );
    let activeLedgerCount: number | null = null;
    if (permissions.has("accounts.view")) {
      const [row] = await tx.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM app.ledgers WHERE company_id = app.current_company_id() AND is_active`;
      activeLedgerCount = row?.n ?? 0;
    }
    return {
      vouchers,
      permissions: [...permissions].sort(),
      activeLedgerCount,
      limit,
      truncated: page < pageCount,
      matchCount,
      page,
      pageCount,
    };
  });
}

export interface VoucherLine {
  lineNo: number;
  ledgerId: string;
  /** The ledger's name; a person who may not see the chart gets a neutral word instead. */
  ledgerName: string;
  ledgerActive: boolean;
  side: "debit" | "credit";
  debit: string;
  credit: string;
  narration: string | null;
  /**
   * `stock_cost` = a SYSTEM line written at posting (cost of goods sold against Inventory, D-064); `tax` = a GST line of an
   * invoice (output or input CGST, SGST, IGST; Phase 4). Neither is ever typed by a person.
   */
  kind: "normal" | "stock_cost" | "tax";
}

export interface VoucherDetail {
  id: string;
  /** Any stored type, including "sales" and "purchase" (invoices): open those on their invoice page. */
  type: DisplayVoucherType;
  status: VoucherStatus;
  number: string | null;
  date: string;
  narration: string | null;
  /** When it was posted, "YYYY-MM-DD HH:MM" in India time; `null` for a draft or a discarded voucher. */
  postedAt: string | null;
  lines: VoucherLine[];
  totalDebit: string;
  totalCredit: string;
  /** This voucher IS a reversal of that one. */
  reverses: (VoucherRef & { reason: string }) | null;
  reversedBy: (VoucherRef & { reason: string }) | null;
  /** This voucher is a replacement for that one (a draft or posted correction). */
  replaces: VoucherRef | null;
  /** The live (draft or posted) replacement of this voucher, if one was created. */
  replacedBy: (VoucherRef & { status: VoucherStatus }) | null;
  /** The year-end closing journal of a company on `close_to_reserves`, or the reversal of one (D-061). It can only be
   *  undone by re-opening the financial year: it is never reversed or replaced on its own. */
  isYearEndClosing: boolean;
}

export interface VoucherView {
  voucher: VoucherDetail;
  permissions: readonly Permission[];
}

/** One voucher with its lines and its correction chain (needs `vouchers.view`); `null` = not found / not allowed. */
export async function getVoucher(
  user: VerifiedUser,
  companyIdHint: string,
  voucherId: string,
): Promise<VoucherView | null> {
  if (!voucherTargetSchema.safeParse({ id: voucherId }).success) return null;
  return readInCompany(user, companyIdHint, "vouchers.view", async ({ tx, permissions }) => {
    const [row] = await tx.$queryRaw<
      {
        id: string;
        type: string;
        status: string;
        number: string | null;
        date: string;
        narration: string | null;
        posted_at: string | null;
        reverses_id: string | null;
        reverses_number: string | null;
        reverses_reason: string | null;
        reversed_by_id: string | null;
        reversed_by_number: string | null;
        reversed_by_reason: string | null;
        replaces_id: string | null;
        replaces_number: string | null;
        replaced_by_id: string | null;
        replaced_by_number: string | null;
        replaced_by_status: string | null;
        is_year_end_closing: boolean;
      }[]
    >`
      SELECT v.id::text AS id, v.voucher_type AS type, v.status, v.number, v.voucher_date::text AS date, v.narration,
             to_char(v.posted_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') AS posted_at,
             rr.original_id::text AS reverses_id, ro.number AS reverses_number, rr.reason AS reverses_reason,
             rev.reversal_id::text AS reversed_by_id, rvv.number AS reversed_by_number, rev.reason AS reversed_by_reason,
             v.replaces_voucher_id::text AS replaces_id, rp.number AS replaces_number,
             repl.id::text AS replaced_by_id, repl.number AS replaced_by_number, repl.status AS replaced_by_status,
             v.is_year_end_closing
        FROM app.vouchers v
        LEFT JOIN app.voucher_reversals rr ON rr.reversal_id = v.id
        LEFT JOIN app.vouchers ro ON ro.id = rr.original_id
        LEFT JOIN app.voucher_reversals rev ON rev.original_id = v.id
        LEFT JOIN app.vouchers rvv ON rvv.id = rev.reversal_id
        LEFT JOIN app.vouchers rp ON rp.id = v.replaces_voucher_id
        LEFT JOIN app.vouchers repl ON repl.replaces_voucher_id = v.id AND repl.status <> 'discarded'
       WHERE v.id = ${voucherId}::uuid AND v.company_id = app.current_company_id()`;
    if (!row || !isDisplayVoucherType(row.type) || !isVoucherStatus(row.status)) return null;

    const lineRows = await tx.$queryRaw<
      {
        line_no: number;
        ledger_id: string;
        ledger_name: string | null;
        ledger_active: boolean | null;
        debit: string;
        credit: string;
        narration: string | null;
        line_kind: string;
      }[]
    >`
      SELECT l.line_no::int AS line_no, l.ledger_id::text AS ledger_id, g.name AS ledger_name, g.is_active AS ledger_active,
             l.debit::numeric(18,2)::text AS debit, l.credit::numeric(18,2)::text AS credit, l.narration, l.line_kind
        FROM app.voucher_lines l
        LEFT JOIN app.ledgers g ON g.company_id = l.company_id AND g.id = l.ledger_id
       WHERE l.voucher_id = ${voucherId}::uuid AND l.company_id = app.current_company_id()
       ORDER BY l.line_no`;
    const lines: VoucherLine[] = lineRows.map((l) => ({
      lineNo: l.line_no,
      ledgerId: l.ledger_id,
      ledgerName: l.ledger_name ?? "Ledger",
      ledgerActive: l.ledger_active ?? true,
      side: Money.parse(l.debit).isZero() ? "credit" : "debit",
      debit: l.debit,
      credit: l.credit,
      narration: l.narration,
      kind: l.line_kind === "stock_cost" ? "stock_cost" : l.line_kind === "tax" ? "tax" : "normal",
    }));

    const reverses = ref(row.reverses_id, row.reverses_number);
    const reversedBy = ref(row.reversed_by_id, row.reversed_by_number);
    const replacedBy = ref(row.replaced_by_id, row.replaced_by_number);
    return {
      voucher: {
        id: row.id,
        type: row.type,
        status: row.status,
        number: row.number,
        date: row.date,
        narration: row.narration,
        postedAt: row.posted_at,
        lines,
        totalDebit: Money.sum(lines.map((l) => Money.parse(l.debit))).toString(),
        totalCredit: Money.sum(lines.map((l) => Money.parse(l.credit))).toString(),
        reverses: reverses ? { ...reverses, reason: row.reverses_reason ?? "" } : null,
        reversedBy: reversedBy ? { ...reversedBy, reason: row.reversed_by_reason ?? "" } : null,
        replaces: ref(row.replaces_id, row.replaces_number),
        replacedBy:
          replacedBy && isVoucherStatus(row.replaced_by_status)
            ? { ...replacedBy, status: row.replaced_by_status }
            : null,
        isYearEndClosing: row.is_year_end_closing,
      },
      permissions: [...permissions].sort(),
    };
  });
}

export interface LedgerOption {
  id: string;
  name: string;
  code: string | null;
  /** The group path, for example "Current Assets / Bank Accounts". */
  path: string;
  nature: string;
}

export interface YearOption {
  id: string;
  label: string;
  startDate: string;
  endDate: string;
  status: "open" | "locked";
}

export interface VoucherFormData {
  /** Active ledgers only, by name. */
  ledgers: LedgerOption[];
  years: YearOption[];
  permissions: readonly Permission[];
}

/**
 * What the entry form needs: the active ledgers with their group path (for the picker) and the financial years (for
 * friendly date hints). Needs `vouchers.create`. The ledgers also need `accounts.view` (row-level security): a person
 * who may create vouchers but not see the chart gets an empty picker, never someone else's ledgers.
 */
export async function getVoucherFormData(user: VerifiedUser, companyIdHint: string): Promise<VoucherFormData | null> {
  return readInCompany(user, companyIdHint, "vouchers.create", async ({ tx, permissions }) => {
    const ledgers = await tx.$queryRaw<
      { id: string; name: string; code: string | null; path: string; nature: string }[]
    >`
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
    const years = await tx.$queryRaw<
      { id: string; label: string; start_date: string; end_date: string; status: "open" | "locked" }[]
    >`
      SELECT id::text AS id, label, start_date::text AS start_date, end_date::text AS end_date, status
        FROM app.financial_years WHERE company_id = app.current_company_id() ORDER BY start_date DESC`;
    return {
      ledgers,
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

export interface NumberFormatsView {
  formats: NumberFormat[];
  permissions: readonly Permission[];
}

/** The numbering of each voucher type (a type nobody configured has no prefix and one digit). Needs `vouchers.view`. */
export async function getNumberFormats(user: VerifiedUser, companyIdHint: string): Promise<NumberFormatsView | null> {
  return readInCompany(user, companyIdHint, "vouchers.view", async ({ tx, permissions }) => {
    const rows = await tx.$queryRaw<{ type: string; prefix: string; min_digits: number }[]>`
      SELECT voucher_type AS type, prefix, min_digits::int AS min_digits
        FROM app.voucher_number_formats WHERE company_id = app.current_company_id()`;
    const configured = new Map(rows.map((r) => [r.type, r]));
    return {
      formats: DISPLAY_VOUCHER_TYPES.map((type) => {
        const row = configured.get(type);
        return {
          type,
          prefix: row?.prefix ?? DEFAULT_NUMBER_FORMAT.prefix,
          minDigits: row?.min_digits ?? DEFAULT_NUMBER_FORMAT.minDigits,
        };
      }),
      permissions: [...permissions].sort(),
    };
  });
}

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
  fn: (tx: CompanyContext["tx"], input: z.output<S>) => Promise<T>,
): Promise<ActionResult<T>> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return refused(tokenForInvalid(parsed.error));
  return writeInCompany(user, companyIdHint, needs, ({ tx }) => fn(tx, parsed.data));
}

/** The lines in the shape the database function reads: amounts stay decimal STRINGS (never JSON numbers). */
function linesJson(input: SaveVoucherInput): string {
  return JSON.stringify(
    input.lines.map((l) =>
      l.side === "debit"
        ? { ledger_id: l.ledgerId, debit: l.amount, narration: l.narration ?? undefined }
        : { ledger_id: l.ledgerId, credit: l.amount, narration: l.narration ?? undefined },
    ),
  );
}

async function saveIn(tx: CompanyContext["tx"], input: SaveVoucherInput): Promise<string> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT app.save_voucher_draft(${input.id}::uuid, ${input.type}::text, ${input.date}::date, ${input.narration}::text,
                                  ${linesJson(input)}::jsonb, ${input.idempotencyKey}::text)::text AS id`;
  return rows[0]!.id;
}

async function postIn(tx: CompanyContext["tx"], id: string): Promise<string> {
  const rows = await tx.$queryRaw<{ n: string }[]>`SELECT app.post_voucher(${id}::uuid) AS n`;
  return rows[0]!.n;
}

/**
 * Creates a draft (`id` null) or replaces the date, narration and lines of an existing one. A draft may be unbalanced:
 * balance is enforced only when posting. Repeating the same `idempotencyKey` returns the draft the first call created.
 * Returns the voucher id.
 */
export async function saveDraft(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult<string>> {
  return run(user, companyIdHint, "vouchers.create", saveVoucherSchema, raw, (tx, input) => saveIn(tx, input));
}

/**
 * Saves and posts in ONE transaction: if posting is refused (unbalanced, no open financial year, ...) nothing is saved
 * and the person's form stays as they typed it. Needs `vouchers.post` (and the database re-checks `vouchers.create`).
 * Returns the voucher id and the number the database assigned.
 */
export async function saveAndPost(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult<{ id: string; number: string }>> {
  return run(user, companyIdHint, "vouchers.post", saveVoucherSchema, raw, async (tx, input) => {
    const id = await saveIn(tx, input);
    return { id, number: await postIn(tx, id) };
  });
}

/** Posts an existing draft as it is. Returns its number (posting twice returns the same number). */
export async function postVoucher(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult<string>> {
  return run(user, companyIdHint, "vouchers.post", voucherTargetSchema, raw, (tx, input) => postIn(tx, input.id));
}

/** Discards a draft (a soft delete: the row stays for the audit trail and never reaches a report). */
export async function discardDraft(user: VerifiedUser, companyIdHint: string, raw: unknown): Promise<ActionResult> {
  return run(user, companyIdHint, "vouchers.create", voucherTargetSchema, raw, async (tx, input) => {
    await tx.$executeRaw`SELECT app.discard_voucher_draft(${input.id}::uuid)`;
    return undefined;
  });
}

/**
 * Reverses a posted voucher: a NEW posted voucher with every side swapped, dated `date` (inside an open year), linked to
 * the original, which is never touched. Returns the id of the reversal voucher.
 */
export async function reverseVoucher(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult<string>> {
  return run(user, companyIdHint, "vouchers.reverse", reverseVoucherSchema, raw, async (tx, input) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT app.reverse_voucher(${input.id}::uuid, ${input.reason}::text, ${input.date}::date)::text AS id`;
    return rows[0]!.id;
  });
}

/** A draft pre-filled from a voucher that has been reversed (the second step of a correction). Returns the draft's id. */
export async function createReplacementDraft(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult<string>> {
  return run(user, companyIdHint, "vouchers.create", voucherTargetSchema, raw, async (tx, input) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT app.create_replacement_draft(${input.id}::uuid)::text AS id`;
    return rows[0]!.id;
  });
}

/** Numbering of one voucher type (PROVISIONAL, CA-07): applies to numbers given from now on; needs `company.update`. */
export async function setNumberFormat(user: VerifiedUser, companyIdHint: string, raw: unknown): Promise<ActionResult> {
  return run(user, companyIdHint, "company.update", numberFormatSchema, raw, async (tx, input) => {
    await tx.$executeRaw`
      SELECT app.set_voucher_number_format(${input.type}::text, ${input.prefix}::text, ${input.minDigits}::int)`;
    return undefined;
  });
}
