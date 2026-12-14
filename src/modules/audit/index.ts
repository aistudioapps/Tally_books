import "server-only";
import type { VerifiedUser } from "@/lib/auth/verified-user.server";
import { withUser, type Tx } from "@/lib/db";
import type { Permission } from "@/lib/permissions";
import { readInCompany } from "@/lib/tenant.server";
import { changedKeys, type AuditRecord } from "./describe";
import { filterSummary, type AuditFilters, type AuditQuery } from "./query";
import { readRetention, type Retention } from "./retention";

/**
 * The audit trail the Chartered Accountant described (D-063): who made a change, what the change was and when, in a
 * readable chronological list with filters, paging and a CSV export. Built to that description; not a compliance claim.
 *
 * Read-only for the current company and only for `audit.view` (a missing company, a non-member and a missing permission
 * are the same `null`, which the page turns into the same 404). The log itself is append-only in the database
 * (D-038); nothing here changes or deletes a row. The query layer hands money over as TEXT (never a JavaScript number).
 */
export {
  describeEvent,
  formatAmountText,
  formatIst,
  readableDay,
  type AuditRecord,
  type DescribedEvent,
} from "./describe";
export { AUDIT_CSV_HEADER, auditCsvRow, auditCsvRows } from "./csv";
export { readAuditCsvRows } from "./export-read";
export { ACTION_FILTERS, ENTITY_FILTERS, entityLabel } from "./describe";
export {
  filterParams,
  hasFilters,
  parseAuditFilters,
  parseAuditQuery,
  type AuditFilters,
  type AuditQuery,
} from "./query";
export { changedKeys };
export {
  DEFAULT_RETENTION_YEARS,
  getYearRetention,
  loadYearRetentions,
  readRetention,
  setAuditReportDate,
  type Retention,
  type YearRetention,
  type YearRetentionRow,
} from "./retention";

export const AUDIT_PAGE_SIZE = 50;
/** One CSV holds at most this many rows; a longer result asks for a narrower filter. */
export const AUDIT_EXPORT_LIMIT = 50_000;

interface RawRow {
  id: string;
  at_utc: string;
  actor_user_id: string | null;
  actor_name: string | null;
  live_name: string | null;
  source: "trigger" | "app";
  action: string;
  entity_type: string;
  entity_id: string | null;
  before_img: Record<string, unknown> | null;
  after_img: Record<string, unknown> | null;
  details_img: Record<string, unknown> | null;
  voucher_number: string | null;
  voucher_type: string | null;
  voucher_total: string | null;
}

/**
 * Up to `limit` audit rows of the CURRENT company, newest first, narrower than `cursor` and matching `f`. E-mail
 * addresses, names and key material are removed from every image HERE, so no such value ever reaches the page, the CSV or
 * a log line (the capture trigger already leaves most of them out; an invitation's e-mail is recorded and is dropped here). Row-level
 * security (current company + `audit.view`) applies on top of the explicit company predicate. Every number inside an
 * image is turned into TEXT here, so no amount ever passes through a JavaScript number. The voucher number and type
 * (and, for a posted voucher or a reversal, the voucher's total) are looked up for the rows of this page only.
 */
async function loadRows(tx: Tx, f: AuditFilters, cursor: string | null, limit: number): Promise<AuditRecord[]> {
  const rows = await tx.$queryRaw<RawRow[]>`
    WITH page AS (
      SELECT a.id, a.occurred_at, a.actor_user_id, a.actor_name, a.source, a.action, a.entity_type, a.entity_id,
             a.before, a.after, a.details,
             CASE
               WHEN a.entity_type IN ('vouchers', 'invoices', 'credit_debit_notes') THEN a.entity_id
               WHEN a.entity_type IN ('voucher_lines', 'invoice_lines', 'invoice_tax_lines', 'stock_adjustment_lines', 'stock_movements',
                                       'credit_debit_note_lines', 'credit_debit_note_tax_lines')
                 THEN coalesce(a.after, a.before) ->> 'voucher_id'
               WHEN a.entity_type = 'voucher_reversals' THEN coalesce(a.after, a.before) ->> 'original_id'
             END AS voucher_ref
        FROM app.audit_log a
       WHERE a.company_id = app.current_company_id()
         AND (${f.from}::date IS NULL OR a.occurred_at >= ((${f.from}::date)::timestamp AT TIME ZONE 'Asia/Kolkata'))
         AND (${f.to}::date IS NULL OR a.occurred_at < (((${f.to}::date + 1))::timestamp AT TIME ZONE 'Asia/Kolkata'))
         AND (${f.actor}::uuid IS NULL OR a.actor_user_id = ${f.actor}::uuid)
         AND (${f.entity}::text IS NULL OR a.entity_type = ${f.entity}::text)
         AND (${f.action}::text IS NULL
              OR (${f.action}::text = 'app' AND a.source = 'app')
              OR (${f.action}::text <> 'app' AND a.source = 'trigger' AND a.action = ${f.action}::text))
         AND (${cursor}::bigint IS NULL OR a.id < ${cursor}::bigint)
       ORDER BY a.id DESC
       LIMIT ${limit}::int
    )
    SELECT p.id::text AS id,
           to_char(p.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at_utc,
           p.actor_user_id::text AS actor_user_id, p.actor_name, u.full_name AS live_name,
           p.source, p.action, p.entity_type, p.entity_id,
           (SELECT jsonb_object_agg(e.key, CASE WHEN jsonb_typeof(e.value) = 'number' THEN to_jsonb(e.value #>> '{}') ELSE e.value END)
              FROM jsonb_each(p.before) e WHERE e.key NOT IN ('email', 'full_name', 'token_hash', 'jwt_ipad', 'jwt_opad')) AS before_img,
           (SELECT jsonb_object_agg(e.key, CASE WHEN jsonb_typeof(e.value) = 'number' THEN to_jsonb(e.value #>> '{}') ELSE e.value END)
              FROM jsonb_each(p.after) e WHERE e.key NOT IN ('email', 'full_name', 'token_hash', 'jwt_ipad', 'jwt_opad')) AS after_img,
           (SELECT jsonb_object_agg(e.key, CASE WHEN jsonb_typeof(e.value) = 'number' THEN to_jsonb(e.value #>> '{}') ELSE e.value END)
              FROM jsonb_each(p.details) e WHERE e.key NOT IN ('email', 'full_name', 'token_hash', 'jwt_ipad', 'jwt_opad')) AS details_img,
           v.number AS voucher_number, v.voucher_type,
           CASE WHEN (p.entity_type = 'vouchers' AND p.after ->> 'status' = 'posted') OR p.entity_type = 'voucher_reversals'
                THEN (SELECT sum(l.debit)::text FROM app.voucher_lines l WHERE l.voucher_id = v.id
                      AND (l.line_kind IN ('normal', 'tax') OR v.voucher_type = 'stock_adjustment'))
           END AS voucher_total
      FROM page p
      LEFT JOIN app.users u ON u.id = p.actor_user_id
      LEFT JOIN app.vouchers v
        ON v.id = (CASE WHEN p.voucher_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN p.voucher_ref::uuid END)
     ORDER BY p.id DESC`;
  return rows.map((r) => ({
    id: r.id,
    atUtc: r.at_utc,
    source: r.source,
    action: r.action,
    entityType: r.entity_type,
    entityId: r.entity_id,
    actorUserId: r.actor_user_id,
    actorName: r.actor_name,
    liveActorName: r.live_name,
    before: r.before_img,
    after: r.after_img,
    details: r.details_img,
    voucherNumber: r.voucher_number,
    voucherType: r.voucher_type,
    voucherTotal: r.voucher_total,
  }));
}

export interface AuditActor {
  id: string;
  name: string;
  /** `true` when the name shown is today's name because the rows carry no snapshot. */
  current: boolean;
}

/** The people who appear in this company's log (for the "Who" filter). At most 200, by name. */
async function loadActors(tx: Tx): Promise<AuditActor[]> {
  // A "loose index scan": one probe of `audit_log_company_actor_idx` per person (the next actor id above the last one found,
  // then that person's newest non-empty name), instead of aggregating every audit row of the company, which cost 7.7 s at 10,000
  // voucher lines (docs/performance-baseline.md, finding F-7). The people come out in id order and the LIMIT stops the walk.
  const rows = await tx.$queryRaw<{ id: string; snapshot: string | null; live: string | null }[]>`
    WITH RECURSIVE actors AS (
      (SELECT a.actor_user_id FROM app.audit_log a
        WHERE a.company_id = app.current_company_id() AND a.actor_user_id IS NOT NULL
        ORDER BY a.actor_user_id LIMIT 1)
      UNION ALL
      SELECT (SELECT a.actor_user_id FROM app.audit_log a
               WHERE a.company_id = app.current_company_id() AND a.actor_user_id > s.actor_user_id
               ORDER BY a.actor_user_id LIMIT 1)
        FROM actors s WHERE s.actor_user_id IS NOT NULL
    )
    SELECT s.actor_user_id::text AS id,
           (SELECT a.actor_name FROM app.audit_log a
             WHERE a.company_id = app.current_company_id() AND a.actor_user_id = s.actor_user_id AND a.actor_name IS NOT NULL
             ORDER BY a.id DESC LIMIT 1) AS snapshot,
           (SELECT u.full_name FROM app.users u WHERE u.id = s.actor_user_id) AS live
      FROM actors s
     WHERE s.actor_user_id IS NOT NULL
     LIMIT 200`;
  return rows
    .map((r) => {
      const name = (r.snapshot ?? r.live ?? "").replace(/\s+/g, " ").trim();
      return { id: r.id, name: name === "" ? "Unnamed user" : name, current: r.snapshot === null && name !== "" };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export interface AuditPage {
  rows: AuditRecord[];
  /** Older rows exist beyond this page. */
  hasMore: boolean;
  /** Pass as `cursor` to see the next (older) page. */
  nextCursor: string | null;
  actors: AuditActor[];
  retention: Retention;
  permissions: readonly Permission[];
}

/** One page of the log (needs `audit.view`); `null` = not found / not allowed (SD-12). */
export async function getAuditPage(
  user: VerifiedUser,
  companyIdHint: string,
  query: AuditQuery,
): Promise<AuditPage | null> {
  return readInCompany(user, companyIdHint, "audit.view", async ({ tx, permissions }) => {
    const loaded = await loadRows(tx, query, query.cursor, AUDIT_PAGE_SIZE + 1);
    const rows = loaded.slice(0, AUDIT_PAGE_SIZE);
    const hasMore = loaded.length > AUDIT_PAGE_SIZE;
    return {
      rows,
      hasMore,
      nextCursor: hasMore ? (rows[rows.length - 1]?.id ?? null) : null,
      actors: await loadActors(tx),
      retention: await readRetention(tx),
      permissions: [...permissions].sort(),
    };
  });
}

export type AuditExport = { kind: "rows"; rows: AuditRecord[] } | { kind: "too_many" };

/**
 * Every row that matches the filters, for the CSV (needs `audit.view`). The export is itself an event: it is recorded as
 * `audit.exported` with the filter summary and the row count, never any data (D-063). The rows are read first, so the
 * file does not contain its own export event.
 */
export async function exportAuditLog(
  user: VerifiedUser,
  companyIdHint: string,
  filters: AuditFilters,
): Promise<AuditExport | null> {
  return readInCompany(user, companyIdHint, "audit.view", async ({ tx }): Promise<AuditExport> => {
    const rows = await loadRows(tx, filters, null, AUDIT_EXPORT_LIMIT + 1);
    if (rows.length > AUDIT_EXPORT_LIMIT) return { kind: "too_many" };
    const details = JSON.stringify(filterSummary(filters, rows.length));
    await tx.$executeRaw`SELECT app.record_audit_event('audit.exported', 'audit_log', NULL, ${details}::jsonb)`;
    return { kind: "rows", rows };
  });
}

/** Application events recorded for the signed-in user (no company): sign-in, sign-out. Best effort by design: a failure
 *  to write an audit event must never block signing in or out, but it IS logged by the caller. */
export async function recordUserEvent(user: VerifiedUser, action: "auth.sign_in" | "auth.sign_out"): Promise<void> {
  await withUser(user, async (tx) => {
    await tx.$executeRaw`SELECT app.record_audit_event(${action}, 'session', NULL, NULL)`;
  });
}
