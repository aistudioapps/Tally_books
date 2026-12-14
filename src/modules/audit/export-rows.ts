/**
 * The audit trail as the whole-company export reads it (workstream M): the pure half, which turns the text the database
 * sends back into the `AuditRecord`s the audit vocabulary (`describe.ts`) understands. No I/O, no framework, no database types.
 *
 * WHY A SECOND READ PATH. The audit page reads 50 rows at a time and shows the before and after values of each change. The
 * export needs every row of the company's history in four facts a CSV row carries (when, who, what, amount, voucher number), and
 * at 114,000 audit rows the page's statement (three JSON aggregations a row, two joins, a correlated sum) cost 8.2 s of database
 * time and about the same again in the driver and the formatting. The export's statement therefore returns, for every row, only
 * what the four facts are made from, as ONE text value per chunk (a JSON array of arrays) that is parsed once, and the three
 * things the page joined row by row (the live name of the person, the number and type of the voucher, the total of a posted
 * voucher) come from three small lookups read once. The sentence, the amount, the voucher number and the name are still made by the
 * same functions as the page's (`describeForCsv`), so the file says exactly what it said before; a database test compares the two
 * paths row by row.
 */
import type { AuditRecord } from "./describe";

/** A voucher as the export's lookup knows it: the number and the type the audit sentence names. */
export interface VoucherFacts {
  number: string | null;
  type: string | null;
}

/** The three lookups the page used to join row by row (all of the current company, all read once). */
export interface AuditLookups {
  /** The voucher with this id, or `undefined`. */
  voucher: (id: string) => VoucherFacts | undefined;
  /** The total of a voucher's debit lines as the database sums them (decimal text), or `undefined`. */
  total: (id: string) => string | undefined;
  /** The name of the person with this id today, or `undefined` (the person is not visible, or has no name). */
  userName: (id: string) => string | null | undefined;
}

/** One row as the chunk statement sends it: a JSON array in this order (see `loadAuditCsvChunk`). */
type Wire = [
  id: string,
  atUtc: string,
  actorUserId: string | null,
  actorName: string | null,
  source: string,
  action: string,
  entityType: string,
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
  details: Record<string, unknown> | null,
  voucherRef: string | null,
];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);

/**
 * The records of one chunk (`json` is the chunk statement's text value, newest first). A row that is not the shape the
 * statement promises is a defect of the reader, not of the books, so it throws rather than being skipped.
 */
export function recordsFromChunk(json: string | null, lookups: AuditLookups): AuditRecord[] {
  if (json === null) return [];
  const rows: unknown = JSON.parse(json);
  if (!Array.isArray(rows)) throw new Error("audit_export_chunk_shape");
  return rows.map((row): AuditRecord => {
    if (!Array.isArray(row) || row.length !== 11) throw new Error("audit_export_row_shape");
    const [id, atUtc, actorUserId, actorName, source, action, entityType, before, after, details, voucherRef] =
      row as Wire;
    if (
      typeof id !== "string" ||
      typeof atUtc !== "string" ||
      typeof action !== "string" ||
      typeof entityType !== "string" ||
      (source !== "trigger" && source !== "app")
    )
      throw new Error("audit_export_row_shape");
    const beforeImage = isObject(before) ? before : null;
    const afterImage = isObject(after) ? after : null;
    const voucher = voucherRef === null ? undefined : lookups.voucher(voucherRef);
    // The voucher's total is read only where the page read it: a posted voucher's own row, and a reversal.
    const wantsTotal =
      (entityType === "vouchers" && afterImage?.status === "posted") || entityType === "voucher_reversals";
    return {
      id,
      atUtc,
      source,
      action,
      entityType,
      entityId: null,
      actorUserId: text(actorUserId),
      actorName: text(actorName),
      liveActorName: actorUserId === null ? null : (lookups.userName(actorUserId) ?? null),
      before: beforeImage,
      after: afterImage,
      details: isObject(details) ? details : null,
      voucherNumber: voucher?.number ?? null,
      voucherType: voucher?.type ?? null,
      voucherTotal:
        wantsTotal && voucherRef !== null && voucher !== undefined ? (lookups.total(voucherRef) ?? null) : null,
    };
  });
}
