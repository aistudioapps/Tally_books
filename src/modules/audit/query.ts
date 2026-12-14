/**
 * What the audit viewer may be asked (D-063). Every value comes from the address bar or a form, so every value is
 * UNTRUSTED FILTER INPUT: it is validated here, a bad value is dropped (never echoed back as an error), and the database
 * still decides what the signed-in person may see (row-level security + `audit.view`). Pure; unit-tested.
 */
import { ACTION_FILTERS } from "./describe";

export const AUDIT_ACTIONS = ["insert", "update", "delete", "app"] as const;
export type AuditActionFilter = (typeof AUDIT_ACTIONS)[number];

export interface AuditFilters {
  /** Inclusive India-time calendar days, `YYYY-MM-DD`. */
  from: string | null;
  to: string | null;
  /** A person (their user id, taken from the list the page itself offered). */
  actor: string | null;
  entity: string | null;
  action: AuditActionFilter | null;
}

export interface AuditQuery extends AuditFilters {
  /** Keyset position: show rows older than this audit row id. */
  cursor: string | null;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENTITY = /^[a-z][a-z0-9_.]{0,63}$/;
/** An audit row id is a database BIGINT: at most 18 digits keeps it inside the range. */
const CURSOR = /^[1-9][0-9]{0,17}$/;

type Raw = Record<string, string | string[] | undefined>;

function one(value: string | string[] | undefined): string | null {
  const text = Array.isArray(value) ? value[0] : value;
  return typeof text === "string" && text.length <= 100 ? text.trim() : null;
}

/** A real calendar date between 2000 and 2100 (the books' own bounds), or `null`. */
export function readDate(value: string | null): string | null {
  const m = value === null ? null : ISO_DATE.exec(value);
  if (!m) return null;
  const [year, month, day] = [m[1], m[2], m[3]].map((p) => Number.parseInt(p ?? "0", 10)) as [number, number, number];
  if (year < 2000 || year > 2100) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  const real = check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
  return real ? (value as string) : null;
}

export function parseAuditFilters(raw: Raw): AuditFilters {
  let from = readDate(one(raw.from));
  let to = readDate(one(raw.to));
  if (from && to && from > to) {
    // an impossible range is dropped, not guessed at
    from = null;
    to = null;
  }
  const actorText = one(raw.actor);
  const entityText = one(raw.entity);
  const actionText = one(raw.action);
  return {
    from,
    to,
    actor: actorText && UUID.test(actorText) ? actorText.toLowerCase() : null,
    entity: entityText && ENTITY.test(entityText) ? entityText : null,
    action: (AUDIT_ACTIONS as readonly string[]).includes(actionText ?? "") ? (actionText as AuditActionFilter) : null,
  };
}

export function parseAuditQuery(raw: Raw): AuditQuery {
  const cursorText = one(raw.cursor);
  return { ...parseAuditFilters(raw), cursor: cursorText && CURSOR.test(cursorText) ? cursorText : null };
}

/** The filters as address parameters (a default is left out). */
export function filterParams(filters: AuditFilters): Record<string, string | null> {
  return {
    from: filters.from,
    to: filters.to,
    actor: filters.actor,
    entity: filters.entity,
    action: filters.action,
  };
}

export function hasFilters(filters: AuditFilters): boolean {
  return Object.values(filterParams(filters)).some((v) => v !== null);
}

/** The details of the `audit.exported` event: WHICH filter was used, never any data from the rows. */
export function filterSummary(filters: AuditFilters, rowCount: number): Record<string, string | number | boolean> {
  const summary: Record<string, string | number | boolean> = { rows: rowCount };
  if (filters.from) summary.from = filters.from;
  if (filters.to) summary.to = filters.to;
  if (filters.entity) summary.entity = filters.entity;
  if (filters.action) summary.action = filters.action;
  if (filters.actor) summary.person_filter = true;
  return summary;
}

/** Words for the action filter, for the page. */
export function actionLabel(action: AuditActionFilter | null): string {
  return ACTION_FILTERS.find((a) => a.value === action)?.label ?? "Any action";
}
