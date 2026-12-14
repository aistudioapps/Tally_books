import "server-only";
import type { Tx } from "@/lib/db";
import { auditCsvRow, AUDIT_CSV_HEADER } from "./csv";
import type { CsvCell } from "@/lib/csv";
import { recordsFromChunk, type AuditLookups, type VoucherFacts } from "./export-rows";

/**
 * The whole audit trail of the CURRENT company as CSV rows (workstream M; the page's CSV and the export's file use the same row
 * layout, `auditCsvRow`), read inside the caller's company transaction. The reasons for a second read path are in
 * `export-rows.ts`; what this file adds is the three statements. Every one filters on `app.current_company_id()` (the verified
 * context, never an argument) and runs under the caller's row-level security, exactly as the page's statement does. Nothing is
 * written. Money and quantities stay TEXT: a number inside an image is taken with `->>`, which gives the decimal text the
 * database holds, so no amount ever passes through a JavaScript number (the JSON the statement returns holds no numeric value).
 */

/** The voucher number and type for every voucher of the company (the audit sentence names "voucher PAY-1", "sales invoice INV-3"). */
async function loadVouchers(tx: Tx): Promise<Map<string, VoucherFacts>> {
  const rows = await tx.$queryRaw<{ id: string; number: string | null; type: string | null }[]>`
    SELECT v.id::text AS id, v.number, v.voucher_type AS type
      FROM app.vouchers v WHERE v.company_id = app.current_company_id()`;
  return new Map(rows.map((r) => [r.id, { number: r.number, type: r.type }]));
}

/**
 * The total of each voucher's debit lines, summed by the database exactly as the audit page sums it for one voucher: the normal
 * and tax lines, and every line of a stock adjustment. Decimal text.
 */
async function loadTotals(tx: Tx): Promise<Map<string, string>> {
  const rows = await tx.$queryRaw<{ id: string; total: string }[]>`
    SELECT l.voucher_id::text AS id, sum(l.debit)::text AS total
      FROM app.voucher_lines l
      JOIN app.vouchers v ON v.company_id = l.company_id AND v.id = l.voucher_id
     WHERE l.company_id = app.current_company_id()
       AND (l.line_kind IN ('normal', 'tax') OR v.voucher_type = 'stock_adjustment')
     GROUP BY l.voucher_id`;
  return new Map(rows.map((r) => [r.id, r.total]));
}

/** The people the current user may see (the company's members and themselves), by id: the name "today" for a row with no snapshot. */
async function loadUserNames(tx: Tx): Promise<Map<string, string | null>> {
  const rows = await tx.$queryRaw<
    { id: string; name: string | null }[]
  >`SELECT u.id::text AS id, u.full_name AS name FROM app.users u`;
  return new Map(rows.map((r) => [r.id, r.name]));
}

/**
 * Up to `limit` audit rows of the current company, newest first, older than `cursor` (`null` = from the newest), as ONE text value:
 * a JSON array with one array per row (the order of `Wire` in `export-rows.ts`). Only the keys of a row's images that the four
 * CSV facts are made from are sent, chosen by the kind of record (`voucher_lines`, which are four of five rows, need only
 * `debit` and `credit`); the amounts are text; the keys the audit page hides (e-mail, full name, token hashes) are never among
 * them. A company policy keeps its whole image, because its sentence lists the fields that changed. `voucherRef` is the id of the
 * voucher the row belongs to, found the way the page finds it.
 */
async function loadAuditCsvChunk(tx: Tx, cursor: string | null, limit: number): Promise<AuditChunk> {
  const [chunk] = await tx.$queryRaw<{ chunk: string | null; count: number; oldest: string | null }[]>`
    SELECT json_agg(r.wire ORDER BY r.id DESC)::text AS chunk, count(*)::int AS count, min(r.id)::text AS oldest
      FROM (
        SELECT a.id,
               json_build_array(
                 a.id::text,
                 to_char(a.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                 a.actor_user_id::text, a.actor_name, a.source, a.action, a.entity_type,
                 CASE
                   WHEN a.before IS NULL THEN NULL
                   WHEN a.entity_type = 'voucher_lines' THEN jsonb_build_object('debit', a.before ->> 'debit', 'credit', a.before ->> 'credit')
                   WHEN a.entity_type IN ('invoice_lines', 'credit_debit_note_lines') THEN jsonb_build_object('amount', a.before ->> 'amount')
                   WHEN a.entity_type IN ('invoice_tax_lines', 'credit_debit_note_tax_lines', 'voucher_reversals') THEN NULL
                   WHEN a.entity_type = 'stock_movements' THEN jsonb_build_object('movement_type', a.before -> 'movement_type', 'qty_in', a.before ->> 'qty_in', 'value_in', a.before ->> 'value_in', 'value_out', a.before ->> 'value_out')
                   WHEN a.entity_type = 'company_policies' THEN (SELECT jsonb_object_agg(e.key, CASE WHEN jsonb_typeof(e.value) = 'number' THEN to_jsonb(e.value #>> '{}') ELSE e.value END) FROM jsonb_each(a.before) e WHERE e.key NOT IN ('email', 'full_name', 'token_hash', 'jwt_ipad', 'jwt_opad'))
                   ELSE jsonb_build_object('name', a.before -> 'name', 'label', a.before -> 'label', 'voucher_type', a.before -> 'voucher_type', 'kind', a.before -> 'kind', 'number', a.before -> 'number', 'is_active', a.before -> 'is_active', 'party_kind', a.before -> 'party_kind', 'role_id', a.before -> 'role_id', 'status', a.before -> 'status', 'audit_report_issued_on', a.before -> 'audit_report_issued_on', 'replaces_voucher_id', a.before -> 'replaces_voucher_id', 'movement_type', a.before -> 'movement_type', 'debit', a.before ->> 'debit', 'credit', a.before ->> 'credit', 'total', a.before ->> 'total', 'amount', a.before ->> 'amount', 'value', a.before ->> 'value', 'value_in', a.before ->> 'value_in', 'value_out', a.before ->> 'value_out', 'qty_in', a.before ->> 'qty_in')
                 END,
                 CASE
                   WHEN a.after IS NULL THEN NULL
                   WHEN a.entity_type = 'voucher_lines' THEN jsonb_build_object('debit', a.after ->> 'debit', 'credit', a.after ->> 'credit')
                   WHEN a.entity_type IN ('invoice_lines', 'credit_debit_note_lines') THEN jsonb_build_object('amount', a.after ->> 'amount')
                   WHEN a.entity_type IN ('invoice_tax_lines', 'credit_debit_note_tax_lines', 'voucher_reversals') THEN NULL
                   WHEN a.entity_type = 'stock_movements' THEN jsonb_build_object('movement_type', a.after -> 'movement_type', 'qty_in', a.after ->> 'qty_in', 'value_in', a.after ->> 'value_in', 'value_out', a.after ->> 'value_out')
                   WHEN a.entity_type = 'company_policies' THEN (SELECT jsonb_object_agg(e.key, CASE WHEN jsonb_typeof(e.value) = 'number' THEN to_jsonb(e.value #>> '{}') ELSE e.value END) FROM jsonb_each(a.after) e WHERE e.key NOT IN ('email', 'full_name', 'token_hash', 'jwt_ipad', 'jwt_opad'))
                   ELSE jsonb_build_object('name', a.after -> 'name', 'label', a.after -> 'label', 'voucher_type', a.after -> 'voucher_type', 'kind', a.after -> 'kind', 'number', a.after -> 'number', 'is_active', a.after -> 'is_active', 'party_kind', a.after -> 'party_kind', 'role_id', a.after -> 'role_id', 'status', a.after -> 'status', 'audit_report_issued_on', a.after -> 'audit_report_issued_on', 'replaces_voucher_id', a.after -> 'replaces_voucher_id', 'movement_type', a.after -> 'movement_type', 'debit', a.after ->> 'debit', 'credit', a.after ->> 'credit', 'total', a.after ->> 'total', 'amount', a.after ->> 'amount', 'value', a.after ->> 'value', 'value_in', a.after ->> 'value_in', 'value_out', a.after ->> 'value_out', 'qty_in', a.after ->> 'qty_in')
                 END,
                 CASE WHEN a.details IS NULL THEN NULL ELSE jsonb_build_object('scope', a.details -> 'scope') END,
                 CASE
                   WHEN a.entity_type IN ('vouchers', 'invoices', 'credit_debit_notes') THEN a.entity_id
                   WHEN a.entity_type IN ('voucher_lines', 'invoice_lines', 'invoice_tax_lines', 'stock_adjustment_lines', 'stock_movements',
                                           'credit_debit_note_lines', 'credit_debit_note_tax_lines')
                     THEN coalesce(a.after, a.before) ->> 'voucher_id'
                   WHEN a.entity_type = 'voucher_reversals' THEN coalesce(a.after, a.before) ->> 'original_id'
                 END
               ) AS wire
          FROM app.audit_log a
         WHERE a.company_id = app.current_company_id()
           AND (${cursor}::bigint IS NULL OR a.id < ${cursor}::bigint)
         ORDER BY a.id DESC
         LIMIT ${limit}::int
      ) r`;
  return { json: chunk?.chunk ?? null, count: chunk?.count ?? 0, oldest: chunk?.oldest ?? null };
}

/** One chunk as the database returned it: the JSON text, how many rows it holds and the id of the oldest (the next chunk's cursor). */
interface AuditChunk {
  json: string | null;
  count: number;
  oldest: string | null;
}

/** Gives the event loop one turn, so a statement already handed to the driver is written to the socket before more JavaScript runs. */
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** How many rows are turned into CSV rows between two turns of the event loop. */
const SLICE_ROWS = 2_000;

/**
 * Every audit row of the current company as CSV rows (header first), newest first, `chunkRows` at a time. The caller checks the
 * row count against its own count of the table: a difference is a defect and is thrown by the caller.
 *
 * THE NEXT CHUNK IS ASKED FOR BEFORE THE CURRENT ONE IS TURNED INTO ROWS. The database needs about as long to produce a chunk as
 * this process needs to turn the previous one into CSV rows, and the two are independent: the cursor of the next chunk (the oldest
 * id of this one) comes back with the chunk, so the statement can leave at once and the database works on it while the rows of
 * this chunk are made. There is still only ONE statement outstanding on the transaction at any time and the transaction's single
 * snapshot is untouched, so the rows are exactly those of the sequential read; nothing but the waiting overlaps. The rows are made
 * in slices with a turn of the event loop between them (the statement is sent and its answer read in those turns, and the server's
 * other requests are not held up for the whole chunk).
 */
export async function readAuditCsvRows(tx: Tx, chunkRows: number): Promise<CsvCell[][]> {
  const [vouchers, totals, names] = [await loadVouchers(tx), await loadTotals(tx), await loadUserNames(tx)];
  const lookups: AuditLookups = {
    voucher: (id) => vouchers.get(id),
    total: (id) => totals.get(id),
    userName: (id) => names.get(id),
  };
  const out: CsvCell[][] = [[...AUDIT_CSV_HEADER]];
  const start = (cursor: string | null): Promise<AuditChunk> => {
    const asked = loadAuditCsvChunk(tx, cursor, chunkRows);
    // an answer that fails while the rows of the previous chunk are being made is not "unhandled": it is thrown where it is awaited
    asked.catch(() => undefined);
    return asked;
  };
  let pending: Promise<AuditChunk> | null = start(null);
  try {
    while (pending) {
      const chunk: AuditChunk = await pending;
      pending = chunk.count >= chunkRows && chunk.oldest !== null ? start(chunk.oldest) : null;
      if (pending) await turn();
      const records = recordsFromChunk(chunk.json, lookups);
      if (records.length !== chunk.count) throw new Error("audit_export_chunk_count_mismatch");
      for (let from = 0; from < records.length; from += SLICE_ROWS) {
        for (const record of records.slice(from, from + SLICE_ROWS)) out.push(auditCsvRow(record));
        if (pending) await turn();
      }
    }
  } finally {
    // never leave a statement running on the caller's transaction after this function has returned or thrown
    if (pending) await pending.catch(() => undefined);
  }
  return out;
}
