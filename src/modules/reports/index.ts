import "server-only";
import type { VerifiedUser } from "@/lib/auth/verified-user.server";
import type { Permission } from "@/lib/permissions";
import { readInCompany, type CompanyContext } from "@/lib/tenant.server";
import { loadCompanyPolicies } from "@/modules/policies";
import { buildBalanceSheet, type BalanceSheet } from "./balance-sheet";
import {
  buildClosing,
  type ClosingNet,
  type ClosingVoucherRef,
  type ReservesCandidate,
  type YearEndClosing,
} from "./closing";
import { isNominalNature } from "./nature";
import { buildDayBook, type DayBook, type DayBookRow, type DayBookSummary } from "./day-book";
import { buildStatement, type LedgerStatement, type StatementLedger, type StatementRow } from "./ledger-statement";
import {
  defaultPeriod,
  ledgerIdSchema,
  MIN_REPORT_DATE,
  parsePeriod,
  todayInIndia,
  type Period,
  type ReportYear,
} from "./period";
import { buildProfitLoss, type LedgerPostings, type ProfitLoss } from "./profit-loss";
import { buildTrialBalance, type TbGroup, type TbLedgerSums, type TrialBalance } from "./trial-balance";
import { buildYearEnd, type YearEndNextYear, type YearEndView, type YearEndYear } from "./year-end";

export { balanceSheetCsv, dayBookCsv, ledgerStatementCsv, profitLossCsv, trialBalanceCsv } from "./csv-rows";
export {
  AS_ON_MESSAGE,
  PROFIT_LOSS_BROUGHT_FORWARD_LABEL,
  PROFIT_LOSS_CURRENT_LABEL,
  readAsOnParam,
  type AsOnParam,
  type BalanceSheet,
} from "./balance-sheet";
export {
  contraSide,
  isDebitNatural,
  type LedgerPostings,
  type ProfitLoss,
  type SectionRow,
  type StatementClass,
  type StatementSection,
} from "./profit-loss";
export type { DayBook, DayBookLine, DayBookVoucher } from "./day-book";
export {
  MAX_CLOSING_LEDGERS,
  type ClosingPreviewRow,
  type ClosingVoucherRef,
  type ReservesOption,
  type YearEndClosing,
} from "./closing";
export {
  balanceParts,
  formatAmount,
  formatBalance,
  voucherTypeLabel,
  VOUCHER_TYPE_LABELS,
  type BalanceSide,
} from "./format";
export type { LedgerStatement, StatementLedger, StatementLine } from "./ledger-statement";
export {
  defaultPeriod,
  isReportDate,
  matchingYearId,
  MAX_REPORT_DATE,
  MIN_REPORT_DATE,
  parsePeriod,
  PERIOD_MESSAGES,
  readableDate,
  readLedgerParam,
  readPeriodParams,
  todayInIndia,
  type LedgerParam,
  type Period,
  type PeriodParams,
  type ReportYear,
} from "./period";
export type { TbNature, TrialBalance, TrialBalanceRow, TrialBalanceTotals } from "./trial-balance";
export {
  BALANCE_FORWARD_STATEMENT,
  suggestNextYear,
  type CarryForward,
  type CarryForwardRow,
  type NextYearSuggestion,
  type YearEndCheck,
  type YearEndCheckKey,
  type YearEndView,
} from "./year-end";

/**
 * Reports (Phase 2 start): Day Book, Ledger statement and Trial Balance, then the Profit and Loss and the Balance
 * Sheet (management views by account-group class, D-058). READ-ONLY, and every query reads POSTED
 * vouchers only (`status = 'posted'`): drafts and discarded vouchers never reach a report (INV-02, INV-09). A voucher
 * that was reversed and its reversal are both posted and net to zero, so reports simply include both.
 *
 * Every function enters the company through `readInCompany` (INV-06: membership is verified in the database, then
 * `vouchers.view`; `accounts.view` is also required because the reports show ledger and group names). `null` means
 * "not found or not allowed" and the caller turns it into the same 404 (SD-12). The `companyIdHint` is only a selection
 * hint (TIR-002); the report filters (`ledgerId`, `from`, `to`) are TARGET / FILTER inputs (TIR-004): they are
 * validated here and still resolved inside the verified company.
 *
 * All sums and the Ledger statement's running balance are computed in PostgreSQL on `numeric` and read back as text
 * (`::numeric(18,2)::text`); any further arithmetic uses `Money` only (INV-07: no floating point anywhere).
 */

/** The most vouchers (Day Book) or lines (Ledger statement) a page shows; the export allows far more. Totals always
 *  cover the whole period, whatever is shown. */
export const PAGE_LIMITS = { dayBookVouchers: 1_000, statementLines: 2_000 } as const;
export const EXPORT_LIMITS = { dayBookVouchers: 50_000, statementLines: 100_000 } as const;

export interface ReportLedgerOption {
  id: string;
  name: string;
  code: string | null;
  isActive: boolean;
  groupName: string;
}

export interface ReportFormData {
  years: ReportYear[];
  ledgers: ReportLedgerOption[];
  /** The financial year containing today, else the latest; `null` when the company has no financial year yet. */
  defaultPeriod: Period | null;
  permissions: readonly Permission[];
}

/** Needs `vouchers.view` and `accounts.view`; otherwise `null` (same as not found). */
async function inReports<T>(
  user: VerifiedUser,
  companyIdHint: string,
  fn: (ctx: CompanyContext) => Promise<T | null>,
): Promise<T | null> {
  return readInCompany(user, companyIdHint, "vouchers.view", async (ctx) =>
    ctx.permissions.has("accounts.view") ? fn(ctx) : null,
  );
}

/** What the period picker and the ledger picker need. */
export async function getReportFormData(
  user: VerifiedUser,
  companyIdHint: string,
  now: Date = new Date(),
): Promise<ReportFormData | null> {
  return inReports(user, companyIdHint, async ({ tx, permissions }) => {
    const years = await tx.$queryRaw<ReportYear[]>`
      SELECT id::text AS id, label, start_date::text AS "startDate", end_date::text AS "endDate", status
        FROM app.financial_years WHERE company_id = app.current_company_id()
       ORDER BY start_date DESC, id`;
    const ledgers = await tx.$queryRaw<ReportLedgerOption[]>`
      SELECT l.id::text AS id, l.name, l.code, l.is_active AS "isActive", g.name AS "groupName"
        FROM app.ledgers l
        JOIN app.account_groups g ON g.company_id = l.company_id AND g.id = l.group_id
       WHERE l.company_id = app.current_company_id()
       ORDER BY lower(l.name), l.id`;
    return {
      years,
      ledgers,
      defaultPeriod: defaultPeriod(years, todayInIndia(now)),
      permissions: [...permissions].sort(),
    };
  });
}

export interface ReportOptions {
  /** A CSV export may carry far more rows than a page shows. */
  forExport?: boolean;
}

/**
 * Day Book: posted vouchers dated inside `period`, oldest first (date, then voucher type, then number), each with its
 * lines. `input` is untrusted (`{ from, to }`); anything invalid is `null`.
 */
export async function getDayBook(
  user: VerifiedUser,
  companyIdHint: string,
  input: unknown,
  options: ReportOptions = {},
): Promise<DayBook | null> {
  const period = parsePeriod(input);
  if (!period) return null;
  const limit = options.forExport ? EXPORT_LIMITS.dayBookVouchers : PAGE_LIMITS.dayBookVouchers;
  return inReports(user, companyIdHint, async ({ tx }) => {
    const [summary] = await tx.$queryRaw<DayBookSummary[]>`
      SELECT count(DISTINCT v.id)::int AS "voucherCount",
             coalesce(sum(l.debit::numeric), 0)::numeric(18,2)::text AS debit,
             coalesce(sum(l.credit::numeric), 0)::numeric(18,2)::text AS credit
        FROM app.vouchers v
        JOIN app.voucher_lines l ON l.company_id = v.company_id AND l.voucher_id = v.id
       WHERE v.company_id = app.current_company_id() AND v.status = 'posted'
         AND v.voucher_date BETWEEN ${period.from}::date AND ${period.to}::date`;
    const rows = await tx.$queryRaw<DayBookRow[]>`
      WITH picked AS (
        SELECT v.id, v.voucher_date, v.voucher_type, v.number, v.narration, v.is_year_end_closing
          FROM app.vouchers v
         WHERE v.company_id = app.current_company_id() AND v.status = 'posted'
           AND v.voucher_date BETWEEN ${period.from}::date AND ${period.to}::date
         ORDER BY v.voucher_date, v.voucher_type, length(v.number), v.number, v.id
         LIMIT ${limit}::int
      )
      SELECT p.id::text AS "voucherId", p.voucher_date::text AS "voucherDate", p.voucher_type AS "voucherType",
             p.number, p.narration AS "voucherNarration", l.line_no::int AS "lineNo",
             l.ledger_id::text AS "ledgerId", g.name AS "ledgerName",
             l.debit::numeric(18,2)::text AS debit, l.credit::numeric(18,2)::text AS credit,
             l.narration AS "lineNarration", p.is_year_end_closing AS "isYearEndClosing"
        FROM picked p
        JOIN app.voucher_lines l ON l.company_id = app.current_company_id() AND l.voucher_id = p.id
        JOIN app.ledgers g ON g.company_id = l.company_id AND g.id = l.ledger_id
       ORDER BY p.voucher_date, p.voucher_type, length(p.number), p.number, p.id, l.line_no`;
    return buildDayBook(period, rows, summary ?? { voucherCount: 0, debit: "0.00", credit: "0.00" }, limit);
  });
}

/**
 * Statement of one ledger. `null` when the company, the permission or the ledger is not available (a ledger id of
 * another company is simply "not found": the id is a TARGET resolved inside the verified company, TIR-004).
 */
export async function getLedgerStatement(
  user: VerifiedUser,
  companyIdHint: string,
  input: { ledgerId: unknown; from: unknown; to: unknown },
  options: ReportOptions = {},
): Promise<LedgerStatement | null> {
  const period = parsePeriod({ from: input.from, to: input.to });
  const ledgerId = ledgerIdSchema.safeParse(input.ledgerId);
  if (!period || !ledgerId.success) return null;
  const id = ledgerId.data;
  const limit = options.forExport ? EXPORT_LIMITS.statementLines : PAGE_LIMITS.statementLines;
  return inReports(user, companyIdHint, async ({ tx }) => {
    const [found] = await tx.$queryRaw<(StatementLedger & { nature: string })[]>`
      SELECT l.id::text AS id, l.name, l.code, l.is_active AS "isActive", g.name AS "groupName", g.nature
        FROM app.ledgers l
        JOIN app.account_groups g ON g.company_id = l.company_id AND g.id = l.group_id
       WHERE l.company_id = app.current_company_id() AND l.id = ${id}::uuid`;
    if (!found) return null;
    const ledger: StatementLedger = {
      id: found.id,
      name: found.name,
      code: found.code,
      isActive: found.isActive,
      groupName: found.groupName,
    };
    // Balance forward (see ledger-statement.ts): an income or expense ledger's opening counts only the lines dated on or
    // after the first day of the financial year the period starts in; every other ledger carries all earlier lines.
    const nominal = isNominalNature(found.nature);
    const [summary] = await tx.$queryRaw<
      {
        opening: string;
        debit: string;
        credit: string;
        lineCount: number;
        yearStart: string | null;
        earlierYearsLines: number;
      }[]
    >`
      WITH yr AS (
        SELECT max(fy.start_date) AS fy_start FROM app.financial_years fy
         WHERE fy.company_id = app.current_company_id() AND fy.start_date <= ${period.from}::date
      )
      SELECT coalesce(sum(CASE WHEN v.voucher_date < ${period.from}::date
                                AND (NOT ${nominal}::boolean OR yr.fy_start IS NULL OR v.voucher_date >= yr.fy_start)
                               THEN l.debit::numeric - l.credit::numeric END), 0)::numeric(18,2)::text AS opening,
             coalesce(sum(CASE WHEN v.voucher_date >= ${period.from}::date THEN l.debit::numeric END), 0)::numeric(18,2)::text AS debit,
             coalesce(sum(CASE WHEN v.voucher_date >= ${period.from}::date THEN l.credit::numeric END), 0)::numeric(18,2)::text AS credit,
             (count(*) FILTER (WHERE v.voucher_date >= ${period.from}::date))::int AS "lineCount",
             (SELECT fy_start::text FROM yr) AS "yearStart",
             (count(*) FILTER (WHERE ${nominal}::boolean AND v.voucher_date < yr.fy_start))::int AS "earlierYearsLines"
        FROM app.voucher_lines l
        JOIN app.vouchers v ON v.company_id = l.company_id AND v.id = l.voucher_id
        CROSS JOIN yr
       WHERE l.company_id = app.current_company_id() AND l.ledger_id = ${id}::uuid
         AND v.status = 'posted' AND v.voucher_date <= ${period.to}::date`;
    // `opening AS MATERIALIZED`: computed ONCE whatever the planner estimates. Without it, a small company's busy ledger in tables
    // that also hold bigger companies made the planner expect a handful of rows, inline the aggregate as the inner side of a
    // nested loop and re-run it once per statement line (164 times, 40 s: docs/performance-baseline.md, finding F-3).
    const rows = await tx.$queryRaw<StatementRow[]>`
      WITH yr AS (
        SELECT max(fy.start_date) AS fy_start FROM app.financial_years fy
         WHERE fy.company_id = app.current_company_id() AND fy.start_date <= ${period.from}::date
      ), opening AS MATERIALIZED (
        SELECT coalesce(sum(l.debit::numeric - l.credit::numeric), 0) AS net
          FROM app.voucher_lines l
          JOIN app.vouchers v ON v.company_id = l.company_id AND v.id = l.voucher_id
          CROSS JOIN yr
         WHERE l.company_id = app.current_company_id() AND l.ledger_id = ${id}::uuid
           AND v.status = 'posted' AND v.voucher_date < ${period.from}::date
           AND (NOT ${nominal}::boolean OR yr.fy_start IS NULL OR v.voucher_date >= yr.fy_start)
      ), lines AS (
        SELECT v.id AS voucher_id, v.voucher_date, v.voucher_type, v.number, v.narration AS voucher_narration,
               v.is_year_end_closing, l.line_no, l.narration AS line_narration,
               l.debit::numeric AS debit, l.credit::numeric AS credit
          FROM app.voucher_lines l
          JOIN app.vouchers v ON v.company_id = l.company_id AND v.id = l.voucher_id
         WHERE l.company_id = app.current_company_id() AND l.ledger_id = ${id}::uuid
           AND v.status = 'posted' AND v.voucher_date BETWEEN ${period.from}::date AND ${period.to}::date
      )
      SELECT x.voucher_id::text AS "voucherId", x.voucher_date::text AS "voucherDate", x.voucher_type AS "voucherType",
             x.number, x.voucher_narration AS "voucherNarration", x.line_narration AS "lineNarration",
             x.debit::numeric(18,2)::text AS debit, x.credit::numeric(18,2)::text AS credit,
             x.is_year_end_closing AS "isYearEndClosing",
             (o.net + sum(x.debit - x.credit) OVER (
                ORDER BY x.voucher_date, x.voucher_type, length(x.number), x.number, x.voucher_id, x.line_no
                ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW))::numeric(18,2)::text AS balance
        FROM lines x CROSS JOIN opening o
       ORDER BY x.voucher_date, x.voucher_type, length(x.number), x.number, x.voucher_id, x.line_no
       LIMIT ${limit}::int`;
    return buildStatement(
      ledger,
      period,
      rows,
      summary ?? {
        opening: "0.00",
        debit: "0.00",
        credit: "0.00",
        lineCount: 0,
        yearStart: null,
        earlierYearsLines: 0,
      },
      limit,
    );
  });
}

type Tx = CompanyContext["tx"];

/** The group tree and the per-ledger sums of a period, as the Trial Balance needs them (shared with the year-end page). */
async function trialBalanceSums(tx: Tx, period: Period): Promise<{ groups: TbGroup[]; ledgers: TbLedgerSums[] }> {
  const groups = await tx.$queryRaw<TbGroup[]>`
    SELECT id::text AS id, parent_id::text AS "parentId", name, nature
      FROM app.account_groups WHERE company_id = app.current_company_id()
     ORDER BY lower(name), id`;
  const ledgers = await tx.$queryRaw<TbLedgerSums[]>`
    SELECT lg.id::text AS "ledgerId", lg.name, lg.code, lg.group_id::text AS "groupId", lg.is_active AS "isActive",
           coalesce(sum(CASE WHEN v.voucher_date < ${period.from}::date THEN l.debit::numeric - l.credit::numeric END), 0)::numeric(18,2)::text AS opening,
           coalesce(sum(CASE WHEN v.voucher_date >= ${period.from}::date THEN l.debit::numeric END), 0)::numeric(18,2)::text AS debit,
           coalesce(sum(CASE WHEN v.voucher_date >= ${period.from}::date THEN l.credit::numeric END), 0)::numeric(18,2)::text AS credit,
           (count(*) FILTER (WHERE v.voucher_date >= ${period.from}::date))::int AS "lineCount",
           coalesce(sum(CASE WHEN v.voucher_date < y.fy_start THEN l.debit::numeric - l.credit::numeric END), 0)::numeric(18,2)::text AS "earlierYears"
      FROM app.voucher_lines l
      JOIN app.vouchers v ON v.company_id = l.company_id AND v.id = l.voucher_id
      JOIN app.ledgers lg ON lg.company_id = l.company_id AND lg.id = l.ledger_id
      CROSS JOIN (
        SELECT max(fy.start_date) AS fy_start FROM app.financial_years fy
         WHERE fy.company_id = app.current_company_id() AND fy.start_date <= ${period.from}::date
      ) y
     WHERE l.company_id = app.current_company_id() AND v.status = 'posted' AND v.voucher_date <= ${period.to}::date
     GROUP BY lg.id, lg.name, lg.code, lg.group_id, lg.is_active`;
  return { groups, ledgers };
}

/**
 * The Trial Balance of a period inside a company transaction the CALLER already opened and verified (the whole-company
 * export reads every file from one transaction, so all of them show the same moment). The caller must have checked
 * `vouchers.view` and `accounts.view`; the builder and the SQL are the ones `getTrialBalance` uses.
 */
export async function trialBalanceInTransaction(tx: Tx, period: Period): Promise<TrialBalance> {
  const { groups, ledgers } = await trialBalanceSums(tx, period);
  return buildTrialBalance(period, groups, ledgers);
}

/** `{ from, to }` for a period, or `{ asOn }` for everything up to and including a date (no opening column then). */
export type TrialBalanceInput = { from: unknown; to: unknown } | { asOn: unknown };

/**
 * Trial Balance for a period: per ledger with activity (or a balance from earlier postings) the opening net, the
 * period's debit and credit totals and the closing balance, nested under the group tree with subtotals, and totals
 * that must agree. Balance forward (Q-005, owner rule 2026-12-08): income and expense ledgers open at zero for postings
 * dated before the financial year the period starts in; their net is ONE line, `broughtForward`. Opening balances are
 * ordinary posted journals; no stock; groups are provisional (CA-05).
 *
 * "The financial year the period starts in" is the latest financial year starting on or before `period.from`; when no
 * financial year starts that early (for example an "as at" report from the year 2000) nothing is split.
 */
export async function getTrialBalance(
  user: VerifiedUser,
  companyIdHint: string,
  input: TrialBalanceInput,
): Promise<TrialBalance | null> {
  const period = parsePeriod("asOn" in input ? { from: MIN_REPORT_DATE, to: input.asOn } : input);
  if (!period) return null;
  return inReports(user, companyIdHint, async ({ tx }) => {
    const { groups, ledgers } = await trialBalanceSums(tx, period);
    return buildTrialBalance(period, groups, ledgers);
  });
}

/**
 * Profit and Loss for a period: income and expense ledgers with POSTED lines dated inside the period, nested under the
 * group tree, with the net profit or loss. A management view by class, not a statutory format; no stock. A year-end
 * closing journal (treatment `close_to_reserves`, D-061) and the reversal of one are NOT counted: they only move the
 * year's result to the reserves ledger, so the profit shown for a year is the same in both treatments (R1). Same permissions as the Trial Balance; `null` = not found or not allowed (SD-12).
 */
export async function getProfitAndLoss(
  user: VerifiedUser,
  companyIdHint: string,
  input: { from: unknown; to: unknown },
): Promise<ProfitLoss | null> {
  const period = parsePeriod(input);
  if (!period) return null;
  return inReports(user, companyIdHint, async ({ tx }) => {
    const groups = await tx.$queryRaw<TbGroup[]>`
      SELECT id::text AS id, parent_id::text AS "parentId", name, nature
        FROM app.account_groups
       WHERE company_id = app.current_company_id() AND nature IN ('income', 'expense')
       ORDER BY lower(name), id`;
    const ledgers = await tx.$queryRaw<LedgerPostings[]>`
      SELECT lg.id::text AS "ledgerId", lg.name, lg.code, lg.group_id::text AS "groupId", lg.is_active AS "isActive",
             coalesce(sum(l.debit::numeric), 0)::numeric(18,2)::text AS debit,
             coalesce(sum(l.credit::numeric), 0)::numeric(18,2)::text AS credit,
             count(*)::int AS "lineCount"
        FROM app.voucher_lines l
        JOIN app.vouchers v ON v.company_id = l.company_id AND v.id = l.voucher_id
        JOIN app.ledgers lg ON lg.company_id = l.company_id AND lg.id = l.ledger_id
        JOIN app.account_groups g ON g.company_id = lg.company_id AND g.id = lg.group_id
       WHERE l.company_id = app.current_company_id() AND v.status = 'posted'
         AND NOT v.is_year_end_closing
         AND v.voucher_date BETWEEN ${period.from}::date AND ${period.to}::date
         AND g.nature IN ('income', 'expense')
       GROUP BY lg.id, lg.name, lg.code, lg.group_id, lg.is_active`;
    return buildProfitLoss(period, groups, ledgers);
  });
}

/**
 * Balance Sheet as at a date: every POSTED voucher dated up to and including `asOn` (all financial years; opening
 * balances are ordinary posted journals). Assets, liabilities and capital as the group tree plus TWO lines for the
 * profit or loss: "brought forward (previous years)" (income minus expenses before the financial year `asOn` falls in)
 * and "(current year)" (from that year's first day), because year-end is balance forward and posts no closing entry
 * (Q-005, owner rule 2026-12-08); Assets = Liabilities and capital is checked. A management view by class, not a
 * statutory format; no stock. `asOn` is untrusted: anything that is not a real date between 2000 and 2100 gives `null`.
 */
export async function getBalanceSheet(
  user: VerifiedUser,
  companyIdHint: string,
  input: { asOn: unknown },
): Promise<BalanceSheet | null> {
  const parsed = parsePeriod({ from: MIN_REPORT_DATE, to: input.asOn });
  if (!parsed) return null;
  const asOn = parsed.to;
  return inReports(user, companyIdHint, async ({ tx }) => {
    const groups = await tx.$queryRaw<TbGroup[]>`
      SELECT id::text AS id, parent_id::text AS "parentId", name, nature
        FROM app.account_groups WHERE company_id = app.current_company_id()
       ORDER BY lower(name), id`;
    const ledgers = await tx.$queryRaw<LedgerPostings[]>`
      SELECT lg.id::text AS "ledgerId", lg.name, lg.code, lg.group_id::text AS "groupId", lg.is_active AS "isActive",
             coalesce(sum(l.debit::numeric), 0)::numeric(18,2)::text AS debit,
             coalesce(sum(l.credit::numeric), 0)::numeric(18,2)::text AS credit,
             count(*)::int AS "lineCount",
             coalesce(sum(CASE WHEN v.voucher_date < y.fy_start THEN l.debit::numeric - l.credit::numeric END), 0)::numeric(18,2)::text AS "earlierYears"
        FROM app.voucher_lines l
        JOIN app.vouchers v ON v.company_id = l.company_id AND v.id = l.voucher_id
        JOIN app.ledgers lg ON lg.company_id = l.company_id AND lg.id = l.ledger_id
        CROSS JOIN (
          SELECT max(fy.start_date) AS fy_start FROM app.financial_years fy
           WHERE fy.company_id = app.current_company_id() AND fy.start_date <= ${asOn}::date
        ) y
       WHERE l.company_id = app.current_company_id() AND v.status = 'posted' AND v.voucher_date <= ${asOn}::date
       GROUP BY lg.id, lg.name, lg.code, lg.group_id, lg.is_active`;
    const [first] = await tx.$queryRaw<{ firstPostingDate: string | null; yearStart: string | null }[]>`
      SELECT min(v.voucher_date)::text AS "firstPostingDate",
             (SELECT max(fy.start_date)::text FROM app.financial_years fy
               WHERE fy.company_id = app.current_company_id() AND fy.start_date <= ${asOn}::date) AS "yearStart"
        FROM app.vouchers v
       WHERE v.company_id = app.current_company_id() AND v.status = 'posted' AND v.voucher_date <= ${asOn}::date`;
    return buildBalanceSheet(asOn, groups, ledgers, first?.firstPostingDate ?? null, first?.yearStart ?? null);
  });
}

/**
 * The year-end checklist and the carry-forward preview of ONE financial year (read-only; nothing is posted, the owner's
 * "balance forward" rule, Q-005). Needs `fy.manage` (the page that offers the lock), and also `vouchers.view` and
 * `accounts.view` because it shows ledger balances; otherwise `null` (the same as not found, SD-12). `yearId` is a TARGET
 * (TIR-004): it must be a year of the verified company or the answer is `null`.
 */
export async function getYearEndView(
  user: VerifiedUser,
  companyIdHint: string,
  yearId: unknown,
): Promise<YearEndView | null> {
  const id = ledgerIdSchema.safeParse(yearId);
  if (!id.success) return null;
  const target = id.data.toLowerCase();
  return readInCompany(user, companyIdHint, "fy.manage", async ({ tx, permissions }) => {
    if (!permissions.has("vouchers.view") || !permissions.has("accounts.view")) return null;
    const [year] = await tx.$queryRaw<YearEndYear[]>`
      SELECT id::text AS id, label, start_date::text AS "startDate", end_date::text AS "endDate", status,
             status_reason AS "statusReason"
        FROM app.financial_years
       WHERE company_id = app.current_company_id() AND id = ${target}::uuid`;
    if (!year) return null;
    const [next] = await tx.$queryRaw<YearEndNextYear[]>`
      SELECT id::text AS id, label, start_date::text AS "startDate", end_date::text AS "endDate"
        FROM app.financial_years
       WHERE company_id = app.current_company_id() AND start_date = ${year.endDate}::date + 1`;
    const [counts] = await tx.$queryRaw<{ draftVouchers: number; draftInvoices: number }[]>`
      SELECT (count(*) FILTER (WHERE v.voucher_type NOT IN ('sales', 'purchase')))::int AS "draftVouchers",
             (count(*) FILTER (WHERE v.voucher_type IN ('sales', 'purchase')))::int AS "draftInvoices"
        FROM app.vouchers v
       WHERE v.company_id = app.current_company_id() AND v.status = 'draft'
         AND v.voucher_date BETWEEN ${year.startDate}::date AND ${year.endDate}::date`;
    const { groups, ledgers } = await trialBalanceSums(tx, { from: year.startDate, to: year.endDate });
    const { yearEndTreatment: treatment } = await loadCompanyPolicies(tx);
    const closing = treatment === "close_to_reserves" ? await closingPreview(tx, year, groups) : null;
    return buildYearEnd({
      year,
      nextYear: next ?? null,
      draftVouchers: counts?.draftVouchers ?? 0,
      draftInvoices: counts?.draftInvoices ?? 0,
      groups,
      ledgers,
      treatment,
      closing,
    });
  });
}

/**
 * `close_to_reserves` only (D-061): the net POSTED amount of every income and expense ledger inside the year (never a
 * draft, a discarded voucher or a closing voucher: the same rule `app.close_year_to_reserves` applies), the ledgers that
 * may receive the result, and the live closing voucher of a closed year.
 */
async function closingPreview(tx: Tx, year: YearEndYear, groups: TbGroup[]): Promise<YearEndClosing> {
  const nets = await tx.$queryRaw<ClosingNet[]>`
    SELECT lg.id::text AS "ledgerId", lg.name, lg.group_id::text AS "groupId",
           (sum(l.debit::numeric) - sum(l.credit::numeric))::numeric(18,2)::text AS net
      FROM app.voucher_lines l
      JOIN app.vouchers v ON v.company_id = l.company_id AND v.id = l.voucher_id
      JOIN app.ledgers lg ON lg.company_id = l.company_id AND lg.id = l.ledger_id
      JOIN app.account_groups g ON g.company_id = lg.company_id AND g.id = lg.group_id
     WHERE l.company_id = app.current_company_id() AND v.status = 'posted' AND NOT v.is_year_end_closing
       AND v.voucher_date BETWEEN ${year.startDate}::date AND ${year.endDate}::date
       AND g.nature IN ('income', 'expense')
     GROUP BY lg.id, lg.name, lg.group_id
    HAVING sum(l.debit::numeric) - sum(l.credit::numeric) <> 0
     ORDER BY lower(lg.name), lg.id`;
  const candidates = await tx.$queryRaw<ReservesCandidate[]>`
    SELECT lg.id::text AS "ledgerId", lg.name, lg.group_id::text AS "groupId"
      FROM app.ledgers lg
      JOIN app.account_groups g ON g.company_id = lg.company_id AND g.id = lg.group_id
     WHERE lg.company_id = app.current_company_id() AND lg.is_active AND g.nature = 'liability'
     ORDER BY lower(lg.name), lg.id`;
  const [voucher] = await tx.$queryRaw<ClosingVoucherRef[]>`
    SELECT v.id::text AS id, v.number
      FROM app.vouchers v
     WHERE v.company_id = app.current_company_id() AND v.is_year_end_closing AND v.status = 'posted'
       AND v.voucher_type = 'journal' AND v.voucher_date = ${year.endDate}::date
       AND NOT EXISTS (SELECT 1 FROM app.voucher_reversals r
                        WHERE r.company_id = v.company_id AND (r.original_id = v.id OR r.reversal_id = v.id))
     ORDER BY v.posted_at DESC, v.id
     LIMIT 1`;
  return buildClosing({ groups, nets, candidates, closingVoucher: voucher ?? null });
}
