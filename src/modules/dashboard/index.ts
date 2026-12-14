import "server-only";
import type { VerifiedUser } from "@/lib/auth/verified-user.server";
import type { Permission } from "@/lib/permissions";
import { readInCompany, type CompanyContext } from "@/lib/tenant.server";
import { partyTotals, type BalanceSide } from "@/modules/parties";
import { isDisplayVoucherType, todayInIndia, type DisplayVoucherType } from "@/modules/vouchers";
import {
  actionLabel,
  buildChecklist,
  buildMonthBars,
  chartMonthKeys,
  clampShare,
  describeBars,
  entityLabel,
  hasOpenSteps,
  monthBounds,
  monthLabel,
  pickCurrentYear,
  type ChecklistItem,
  type MonthBar,
  type SetupCounts,
  type YearRelation,
} from "./model";

export {
  activityTime,
  hasOpenSteps,
  partiesText,
  type ChecklistItem,
  type ChecklistKey,
  type MonthBar,
  type YearRelation,
} from "./model";

/**
 * The company dashboard (the page at `/companies/<id>`). READ-ONLY. Everything here is derived from data that exists:
 *
 *  - balances are `sum(debit) - sum(credit)` over POSTED voucher lines only (INV-02, INV-09: drafts and discarded
 *    vouchers never count), computed in PostgreSQL on `numeric` and read back as `numeric(18,2)::text`;
 *  - "To receive" / "To pay" are exactly the Parties screen's definition (`partyTotals`: the sum of every positive
 *    debit-minus-credit balance, and of every positive credit-minus-debit balance, over the party ledgers);
 *  - "Cash and bank" is the net of the ledgers that sit in groups NAMED "Cash-in-hand" or "Bank Accounts" (and their
 *    sub-groups). That is a PROVISIONAL stand-in: the chart's classification is not approved yet (CA-05, CA-14), so
 *    the screen says so and no profit, loss, income or expense figure is shown anywhere;
 *  - the chart counts vouchers, never amounts.
 *
 * Each section is read only for a member who holds the permissions it needs, and the database's row-level security
 * applies the same permissions (so a section that is left out here would be empty there too): money needs
 * `accounts.view` AND `vouchers.view`, vouchers need `vouchers.view`, the activity list needs `audit.view`, the financial
 * year needs `fy.view`. `companyIdHint` is only a selection hint (TIR-001): `readInCompany` verifies an active
 * membership in the database first. `null` means "not found or not allowed" and the page turns it into the same 404.
 * No e-mail address, name or user id of a person is read.
 */

/** How many rows the short lists show. */
export const RECENT_LIMIT = 8;
export const CASH_LEDGER_LIMIT = 5;
export const PARTY_LIMIT = 3;

/** The two group names whose ledgers make up "Cash and bank" (compared case-insensitively, ignoring outer spaces). */
export const CASH_AND_BANK_GROUPS = ["Cash-in-hand", "Bank Accounts"] as const;

type Tx = CompanyContext["tx"];

export interface DashboardYear {
  id: string;
  label: string;
  startDate: string;
  endDate: string;
  status: "open" | "locked";
  /** `current`: today is inside it. Otherwise the latest year is shown and today is after (`past`) or before (`future`) it. */
  relation: YearRelation;
}

export interface CashLedger {
  id: string;
  name: string;
  /** Signed: positive = debit (Dr), negative = credit (Cr), e.g. "-20.00". */
  balance: string;
}

export interface CashAndBank {
  /** How many groups carry one of the two names (0 = nothing to add up). */
  groupCount: number;
  /** How many ledgers sit in them. */
  ledgerCount: number;
  /** Signed net of all of them (Dr positive). */
  total: string;
  /** The largest by size of balance, at most `CASH_LEDGER_LIMIT`. */
  ledgers: CashLedger[];
}

export interface PartyBalance {
  id: string;
  name: string;
  /** Absolute balance, "20000.00". */
  amount: string;
}

export interface PartyPosition {
  /** How many parties (customers and suppliers) the company has. */
  partyCount: number;
  toReceive: string;
  toPay: string;
  /** How many parties owe us / we owe. */
  receiveCount: number;
  payCount: number;
  /** The share of "to receive" in the two totals together, 0 to 100; `null` when both are zero. */
  receiveShare: number | null;
  topReceive: PartyBalance[];
  topPay: PartyBalance[];
}

export interface MoneyPosition {
  cashAndBank: CashAndBank;
  parties: PartyPosition;
}

export interface RecentVoucher {
  id: string;
  type: DisplayVoucherType;
  status: "draft" | "posted";
  /** `null` for a draft. */
  number: string | null;
  date: string;
  narration: string | null;
  /** The sum of the debit lines. */
  total: string;
  /** A posted voucher that has been reversed. */
  reversed: boolean;
  /** A voucher that IS a reversal of another one. */
  isReversal: boolean;
}

export interface VouchersPanel {
  recent: RecentVoucher[];
  draftCount: number;
  postedThisMonth: number;
  /** "Dec 2026" */
  monthLabel: string;
  /** The first and last day of the current calendar month, inclusive ("2026-12-01", "2026-12-31"). */
  month: { from: string; to: string };
}

export interface ActivityRow {
  id: string;
  /** "30 Nov 2026, 14:35" in India time. */
  at: string;
  /** "Voucher" */
  what: string;
  /** "Added" */
  action: string;
}

export interface VoucherChart {
  /** Months of the financial year, from its start to now. */
  bars: MonthBar[];
  /** How many vouchers the bars add up to (a count, not an amount). */
  voucherCount: number;
  /** The same numbers in words. */
  summary: string;
  yearLabel: string;
}

export interface DashboardView {
  company: { id: string; name: string; legalName: string | null; role: string | null };
  /** "2026-12-01", India time. */
  today: string;
  permissions: readonly Permission[];
  /** `null` without `fy.view`, or when the company has no financial year. */
  year: DashboardYear | null;
  /** `null` without `accounts.view` and `vouchers.view`. */
  money: MoneyPosition | null;
  /** `null` without `vouchers.view`. */
  vouchers: VouchersPanel | null;
  /** `null` without `audit.view`. */
  activity: ActivityRow[] | null;
  /** The steps still to do; `null` when everything visible is done (the checklist is then hidden). */
  setup: ChecklistItem[] | null;
  /** `null` without `vouchers.view` and a financial year, or when no voucher was posted in the year. */
  chart: VoucherChart | null;
}

export async function getDashboard(
  user: VerifiedUser,
  companyIdHint: string,
  now: Date = new Date(),
): Promise<DashboardView | null> {
  const today = todayInIndia(now);
  const month = monthBounds(today);
  if (!month) return null;
  return readInCompany(user, companyIdHint, "company.view", async ({ tx, companyId, permissions }) => {
    const can = (p: Permission): boolean => permissions.has(p);
    const [company] = await tx.$queryRaw<{ name: string; legal_name: string | null }[]>`
      SELECT name, legal_name FROM app.companies WHERE id = app.current_company_id()`;
    if (!company) return null;
    const [membership] = await tx.$queryRaw<{ role: string | null }[]>`
      SELECT r.name AS role
        FROM app.memberships m JOIN app.roles r ON r.id = m.role_id
       WHERE m.user_id = app.current_user_id() AND m.company_id = app.current_company_id() AND m.status = 'active'`;

    const counts = await loadCounts(tx, month);
    const year = can("fy.view") ? await loadYear(tx, today) : null;
    const canBalances = can("accounts.view") && can("vouchers.view");

    const setupItems = buildChecklist(permissions, {
      years: counts.years,
      groups: counts.groups,
      ledgers: counts.ledgers,
      parties: counts.parties,
      posted: counts.posted,
    });

    return {
      company: { id: companyId, name: company.name, legalName: company.legal_name, role: membership?.role ?? null },
      today,
      permissions: [...permissions].sort(),
      year,
      money: canBalances ? await loadMoney(tx, counts.parties) : null,
      vouchers: can("vouchers.view")
        ? {
            recent: await loadRecentVouchers(tx),
            draftCount: counts.drafts,
            postedThisMonth: counts.postedThisMonth,
            monthLabel: monthLabel(today.slice(0, 7), true),
            month,
          }
        : null,
      activity: can("audit.view") ? await loadActivity(tx) : null,
      setup: hasOpenSteps(setupItems) ? setupItems : null,
      chart: can("vouchers.view") && year ? await loadChart(tx, year, today) : null,
    } satisfies DashboardView;
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Queries. Each one is a plain read inside the company transaction (`app.current_company_id()`); row-level security
// applies the permission on top.
// ---------------------------------------------------------------------------------------------------------------------

interface Counts extends SetupCounts {
  drafts: number;
  postedThisMonth: number;
}

async function loadCounts(tx: Tx, month: { from: string; to: string }): Promise<Counts> {
  const [row] = await tx.$queryRaw<Counts[]>`
    SELECT (SELECT count(*) FROM app.financial_years WHERE company_id = app.current_company_id())::int AS years,
           (SELECT count(*) FROM app.account_groups WHERE company_id = app.current_company_id())::int AS groups,
           (SELECT count(*) FROM app.ledgers WHERE company_id = app.current_company_id())::int AS ledgers,
           (SELECT count(*) FROM app.ledgers
             WHERE company_id = app.current_company_id() AND party_kind IS NOT NULL)::int AS parties,
           (SELECT count(*) FROM app.vouchers
             WHERE company_id = app.current_company_id() AND status = 'posted')::int AS posted,
           (SELECT count(*) FROM app.vouchers
             WHERE company_id = app.current_company_id() AND status = 'draft')::int AS drafts,
           (SELECT count(*) FROM app.vouchers
             WHERE company_id = app.current_company_id() AND status = 'posted'
               AND voucher_date BETWEEN ${month.from}::date AND ${month.to}::date)::int AS "postedThisMonth"`;
  return row ?? { years: 0, groups: 0, ledgers: 0, parties: 0, posted: 0, drafts: 0, postedThisMonth: 0 };
}

async function loadYear(tx: Tx, today: string): Promise<DashboardYear | null> {
  const rows = await tx.$queryRaw<
    { id: string; label: string; start_date: string; end_date: string; status: string }[]
  >`
    SELECT id::text AS id, label, start_date::text AS start_date, end_date::text AS end_date, status
      FROM app.financial_years WHERE company_id = app.current_company_id()
     ORDER BY start_date DESC, id`;
  const picked = pickCurrentYear(
    rows.map((r) => ({
      id: r.id,
      label: r.label,
      startDate: r.start_date,
      endDate: r.end_date,
      status: r.status === "locked" ? ("locked" as const) : ("open" as const),
    })),
    today,
  );
  return picked ? { ...picked.year, relation: picked.relation } : null;
}

/** Cash and bank, then the parties: both read POSTED lines only. */
async function loadMoney(tx: Tx, partyCount: number): Promise<MoneyPosition> {
  // How many groups carry one of the two names (none = the screen explains how to start instead of showing a zero).
  const groups = await tx.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM app.account_groups
     WHERE company_id = app.current_company_id() AND lower(btrim(name)) IN ('cash-in-hand', 'bank accounts')`;
  // Every ledger in those groups and in their sub-groups, with its net (debit minus credit over posted lines). The
  // window sums run over ALL of those ledgers before the LIMIT, so the total is never just the five shown.
  const ledgers = await tx.$queryRaw<{ id: string; name: string; net: string; total: string; ledger_count: number }[]>`
    WITH RECURSIVE g AS (
      SELECT id FROM app.account_groups
       WHERE company_id = app.current_company_id() AND lower(btrim(name)) IN ('cash-in-hand', 'bank accounts')
      UNION
      SELECT c.id FROM app.account_groups c JOIN g ON c.parent_id = g.id
       WHERE c.company_id = app.current_company_id()
    ), net AS (
      SELECT vl.ledger_id, sum(vl.debit) - sum(vl.credit) AS net
        FROM app.voucher_lines vl
        JOIN app.vouchers v ON v.company_id = vl.company_id AND v.id = vl.voucher_id
       WHERE vl.company_id = app.current_company_id() AND v.status = 'posted'
       GROUP BY vl.ledger_id
    ), picked AS (
      SELECT l.id, l.name, coalesce(n.net, 0) AS net
        FROM app.ledgers l LEFT JOIN net n ON n.ledger_id = l.id
       WHERE l.company_id = app.current_company_id() AND l.group_id IN (SELECT id FROM g)
    )
    SELECT p.id::text AS id, p.name, p.net::numeric(18,2)::text AS net,
           (sum(p.net) OVER ())::numeric(18,2)::text AS total, (count(*) OVER ())::int AS ledger_count
      FROM picked p
     ORDER BY abs(p.net) DESC, lower(p.name), p.id
     LIMIT ${CASH_LEDGER_LIMIT}::int`;
  const cashAndBank: CashAndBank = {
    groupCount: groups[0]?.n ?? 0,
    ledgerCount: ledgers[0]?.ledger_count ?? 0,
    total: ledgers[0]?.total ?? "0.00",
    ledgers: ledgers.map((l) => ({ id: l.id, name: l.name, balance: l.net })),
  };

  // Party balances, largest first. A party without posted lines (or with a settled balance) has no row.
  const rows = await tx.$queryRaw<{ id: string; name: string; amount: string; side: BalanceSide }[]>`
    SELECT t.ledger_id::text AS id, l.name, abs(t.net)::numeric(18,2)::text AS amount,
           CASE WHEN t.net > 0 THEN 'debit' WHEN t.net < 0 THEN 'credit' ELSE 'zero' END AS side
      FROM (SELECT vl.ledger_id, sum(vl.debit) - sum(vl.credit) AS net
              FROM app.voucher_lines vl
              JOIN app.vouchers v ON v.company_id = vl.company_id AND v.id = vl.voucher_id
             WHERE vl.company_id = app.current_company_id() AND v.status = 'posted'
             GROUP BY vl.ledger_id) t
      JOIN app.ledgers l ON l.company_id = app.current_company_id() AND l.id = t.ledger_id
     WHERE l.party_kind IS NOT NULL AND t.net <> 0
     ORDER BY abs(t.net) DESC, lower(l.name), l.id`;
  const totals = partyTotals(rows.map((r) => ({ balance: r.amount, side: r.side })));
  const owedToUs = rows.filter((r) => r.side === "debit");
  const owedByUs = rows.filter((r) => r.side === "credit");
  const [share] = await tx.$queryRaw<{ pct: number | null }[]>`
    SELECT CASE WHEN ${totals.toReceive}::numeric + ${totals.toPay}::numeric = 0 THEN NULL
                ELSE round(100 * ${totals.toReceive}::numeric / (${totals.toReceive}::numeric + ${totals.toPay}::numeric))::int
           END AS pct`;
  return {
    cashAndBank,
    parties: {
      partyCount,
      toReceive: totals.toReceive,
      toPay: totals.toPay,
      receiveCount: owedToUs.length,
      payCount: owedByUs.length,
      receiveShare: clampShare(share?.pct ?? null, owedToUs.length === 0, owedByUs.length === 0),
      topReceive: owedToUs.slice(0, PARTY_LIMIT).map(({ id, name, amount }) => ({ id, name, amount })),
      topPay: owedByUs.slice(0, PARTY_LIMIT).map(({ id, name, amount }) => ({ id, name, amount })),
    },
  };
}

/** The latest vouchers, drafts included, discarded ones left out (the same order as the voucher list). */
async function loadRecentVouchers(tx: Tx): Promise<RecentVoucher[]> {
  const rows = await tx.$queryRaw<
    {
      id: string;
      type: string;
      status: string;
      number: string | null;
      date: string;
      narration: string | null;
      total: string;
      reversed: boolean;
      is_reversal: boolean;
    }[]
  >`
    SELECT v.id::text AS id, v.voucher_type AS type, v.status, v.number, v.voucher_date::text AS date, v.narration,
           coalesce((SELECT sum(l.debit) FROM app.voucher_lines l
                      WHERE l.company_id = v.company_id AND l.voucher_id = v.id
                        AND (l.line_kind IN ('normal', 'tax') OR v.voucher_type = 'stock_adjustment')), 0)::numeric(18,2)::text AS total,
           EXISTS (SELECT 1 FROM app.voucher_reversals r
                    WHERE r.company_id = v.company_id AND r.original_id = v.id) AS reversed,
           EXISTS (SELECT 1 FROM app.voucher_reversals r
                    WHERE r.company_id = v.company_id AND r.reversal_id = v.id) AS is_reversal
      FROM app.vouchers v
     WHERE v.company_id = app.current_company_id() AND v.status IN ('draft', 'posted')
     ORDER BY v.voucher_date DESC, v.created_at DESC, v.id DESC
     LIMIT ${RECENT_LIMIT}::int`;
  return rows.flatMap((r): RecentVoucher[] =>
    // The database CHECKs guarantee a valid type and status; a row that somehow is not one is left out, not guessed.
    isDisplayVoucherType(r.type) && (r.status === "draft" || r.status === "posted")
      ? [
          {
            id: r.id,
            type: r.type,
            status: r.status,
            number: r.number,
            date: r.date,
            narration: r.narration,
            total: r.total,
            reversed: r.reversed,
            isReversal: r.is_reversal,
          },
        ]
      : [],
  );
}

/**
 * The latest audit events: what changed and when, nothing about who (no user id, no e-mail address, no before/after
 * values). A voucher's line rows are left out: each voucher already has its own event and the lines would crowd the
 * list; the full log has everything.
 */
async function loadActivity(tx: Tx): Promise<ActivityRow[]> {
  // `ORDER BY a.id`, not `ORDER BY id`: a bare name in ORDER BY means the OUTPUT column first, and the output column `id` is the
  // text `a.id::text`, so the unqualified form sorted as TEXT (ids 99999 and 99998 came before 113724: wrong rows, and a sort of
  // the company's whole log). The company is filtered explicitly so that the (company_id, id DESC) index can serve the newest
  // rows; row-level security applies on top (`audit.view`, the same company), so no row is added by the explicit filter.
  const rows = await tx.$queryRaw<{ id: string; at: string; source: string; action: string; entity_type: string }[]>`
    SELECT a.id::text AS id, to_char(a.occurred_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') AS at,
           a.source, a.action, a.entity_type
      FROM app.audit_log a
     WHERE a.company_id = app.current_company_id() AND a.entity_type <> 'voucher_lines'
     ORDER BY a.id DESC
     LIMIT ${RECENT_LIMIT}::int`;
  return rows.map((r) => ({
    id: r.id,
    at: r.at,
    what: entityLabel(r.entity_type),
    action: actionLabel(r.source, r.action),
  }));
}

/** Posted vouchers per month of the financial year (counts), or `null` when none was posted in it. */
async function loadChart(tx: Tx, year: DashboardYear, today: string): Promise<VoucherChart | null> {
  const rows = await tx.$queryRaw<{ month: string; count: number }[]>`
    SELECT to_char(v.voucher_date, 'YYYY-MM') AS month, count(*)::int AS count
      FROM app.vouchers v
     WHERE v.company_id = app.current_company_id() AND v.status = 'posted' AND v.fy_id = ${year.id}::uuid
     GROUP BY 1 ORDER BY 1`;
  const voucherCount = rows.reduce((n, r) => n + r.count, 0);
  if (voucherCount === 0) return null;
  const bars = buildMonthBars(
    chartMonthKeys(
      year,
      today,
      rows.map((r) => r.month),
    ),
    rows,
  );
  return { bars, voucherCount, summary: describeBars(bars), yearLabel: year.label };
}
