import "server-only";
import { cache } from "react";
import { z } from "zod";
import type { VerifiedUser } from "@/lib/auth/verified-user.server";
import type { Tx } from "@/lib/db";
import { refused, type ActionResult } from "@/lib/kg-errors";
import { readInCompany, writeInCompany } from "@/lib/tenant.server";
import { readDate } from "./query";

/** The minimum retention the CA gave (at least 7 years from the date the audit report is issued). */
export const DEFAULT_RETENTION_YEARS = 7;

export interface Retention {
  /** Years the records are kept from the date the audit report is issued (at least 7). */
  years: number;
  /** `false` when the company's own setting could not be read, so the minimum is shown. */
  fromPolicy: boolean;
}

/**
 * The company's retention period in years. It lives in `app.company_policies` (company policies, D-061). The table may
 * not exist yet in an older database, or its row may be hidden from this role: the CA's minimum of 7 years is shown
 * then, and the page says it is the minimum. Nothing is ever deleted automatically either way.
 */
export async function readRetention(tx: Tx): Promise<Retention> {
  const [present] = await tx.$queryRaw<
    { present: boolean }[]
  >`SELECT to_regclass('app.company_policies') IS NOT NULL AS present`;
  if (!present?.present) return { years: DEFAULT_RETENTION_YEARS, fromPolicy: false };
  const rows = await tx.$queryRaw<{ years: number }[]>`
    SELECT retention_years::int AS years FROM app.company_policies WHERE company_id = app.current_company_id()`;
  const years = rows[0]?.years;
  return typeof years === "number" && Number.isInteger(years) && years >= DEFAULT_RETENTION_YEARS
    ? { years, fromPolicy: true }
    : { years: DEFAULT_RETENTION_YEARS, fromPolicy: false };
}

/**
 * The retention date of a financial year (D-063). The CA's answer, relayed by the owner: vouchers, invoices, the audit
 * trail and GST records are kept at least 7 years from the date the audit report is issued, more if the company's own
 * policy says so. This records that date for a LOCKED year and shows "keep the records of this year until ...".
 * It is information only: nothing is deleted automatically and no purge or archive job exists.
 */
export interface YearRetentionRow {
  yearId: string;
  label: string;
  status: "open" | "locked";
  /** `YYYY-MM-DD`, or `null` while no audit report date has been recorded. */
  auditReportIssuedOn: string | null;
  /** The audit report date plus the retention years, `YYYY-MM-DD`, or `null` without a date. */
  keepUntil: string | null;
}

export interface YearRetention {
  years: YearRetentionRow[];
  retention: Retention;
  /** Needs `fy.manage`; the database enforces it again and only a locked year is accepted. */
  canSet: boolean;
}

/**
 * Every year of the company with its audit-report date (needs `fy.view`); `null` = not found / not allowed (SD-12).
 * `cache()` shares one query between the rows of the Financial years list within one render.
 */
export const loadYearRetentions = cache(
  async (user: VerifiedUser, companyIdHint: string): Promise<YearRetention | null> =>
    readInCompany(user, companyIdHint, "fy.view", async ({ tx, permissions }) => {
      const retention = await readRetention(tx);
      const rows = await tx.$queryRaw<
        { id: string; label: string; status: "open" | "locked"; issued: string | null; keep_until: string | null }[]
      >`
        SELECT f.id::text AS id, f.label, f.status, f.audit_report_issued_on::text AS issued,
               (f.audit_report_issued_on + make_interval(years => ${retention.years}::int))::date::text AS keep_until
          FROM app.financial_years f
         ORDER BY f.start_date DESC`;
      return {
        years: rows.map((r) => ({
          yearId: r.id,
          label: r.label,
          status: r.status,
          auditReportIssuedOn: r.issued,
          keepUntil: r.keep_until,
        })),
        retention,
        canSet: permissions.has("fy.manage"),
      };
    }),
);

/** One year of the company (a target chosen from the company's own list); `null` for another company's year, a bad id or no access. */
export async function getYearRetention(
  user: VerifiedUser,
  companyIdHint: string,
  yearId: string,
): Promise<{ year: YearRetentionRow; retention: Retention; canSet: boolean } | null> {
  const all = await loadYearRetentions(user, companyIdHint);
  const year = all?.years.find((y) => y.yearId === yearId.toLowerCase());
  return all && year ? { year, retention: all.retention, canSet: all.canSet } : null;
}

const setSchema = z.object({ yearId: z.string().uuid(), date: z.string() });

/**
 * Records (or corrects) the date the audit report of a LOCKED year was issued. Needs `fy.manage`; the database refuses
 * any other year state, a date outside 2000-2100 and a year of another company. A correction is allowed and is audited
 * by the financial-year trigger (the log keeps the old and the new date).
 */
export async function setAuditReportDate(
  user: VerifiedUser,
  companyIdHint: string,
  yearId: string,
  date: string,
): Promise<ActionResult> {
  const parsed = setSchema.safeParse({ yearId, date });
  const day = parsed.success ? readDate(parsed.data.date) : null;
  if (!parsed.success || day === null) return refused("kg_invalid_date");
  return writeInCompany(user, companyIdHint, "fy.manage", async ({ tx, companyId }) => {
    // `companyId` is the company VERIFIED by withTenant (not the browser's hint); the function requires it to equal the context.
    await tx.$executeRaw`SELECT app.set_audit_report_date(${companyId}::uuid, ${parsed.data.yearId}::uuid, ${day}::date)`;
    return undefined;
  });
}
