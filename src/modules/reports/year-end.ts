/**
 * Year-end checklist and carry-forward preview for ONE financial year. Year-end is "balance forward, Tally style" (owner
 * rule, Q-005, 2026-12-08): the closing balances of the real accounts (assets, liabilities, capital) become the next
 * year's opening balances, income and expenses start the new year at zero, and the profit or loss accumulated so far is
 * carried forward as a visible line. NO closing journal is posted and no ledger is classified by us. This file only
 * READS and shows what that rule produces; it posts nothing and decides nothing else (nothing about year-end beyond that
 * rule is specified, so nothing else is invented).
 *
 * Pure: it takes counts and the per-ledger sums PostgreSQL computed (`numeric(18,2)::text`) and does ALL arithmetic with
 * `Money` (INV-07).
 */
import { Money } from "@/lib/money";
import type { YearEndTreatment } from "@/modules/policies";
import type { YearEndClosing } from "./closing";
import { isNominalNature } from "./nature";
import { addDays, isReportDate, readableDate, type Period } from "./period";
import { buildTrialBalance, groupPaths, type TbGroup, type TbLedgerSums } from "./trial-balance";

/** The sentence the page states on screen (the owner's wording). */
export const BALANCE_FORWARD_STATEMENT = "Balances carry forward automatically; no closing entry is posted.";

export interface YearEndYear {
  id: string;
  label: string;
  startDate: string;
  endDate: string;
  status: "open" | "locked";
  statusReason: string | null;
}

/** An existing financial year, as the "next year" check needs it. */
export interface YearEndNextYear {
  id: string;
  label: string;
  startDate: string;
  endDate: string;
}

/** A financial year the person may create next (presentation only: the dates can be changed in the form). */
export interface NextYearSuggestion {
  label: string;
  startDate: string;
  endDate: string;
}

export type YearEndCheckKey = "drafts" | "invoice-drafts" | "trial-balance" | "next-year";

export interface YearEndCheck {
  key: YearEndCheckKey;
  label: string;
  passed: boolean;
  /** One sentence for people saying what was found (never colour alone: the page also writes Done / Needs attention). */
  detail: string;
}

export interface CarryForwardRow {
  /** A real ledger, or `null` for the profit and loss line. */
  ledgerId: string | null;
  name: string;
  groupPath: string;
  /** Signed, positive = debit (Dr), negative = credit (Cr): the balance at the end of the year. */
  balance: string;
}

export interface CarryForward {
  rows: CarryForwardRow[];
  /** Sum of the debit balances and of the credit balances of `rows` (the profit and loss line included); they must agree. */
  debitTotal: string;
  creditTotal: string;
  /**
   * Income minus expenses posted from the first posting up to the last day of the year (earlier years included), signed:
   * positive = profit (a credit), negative = loss (a debit). It is the line "Profit and loss account brought forward
   * (previous years)" of the NEXT year.
   */
  profit: string;
  /** Debit and credit totals agree (always for sound books). */
  agree: boolean;
}

export interface YearEndView {
  year: YearEndYear;
  nextYear: YearEndNextYear | null;
  /** What to offer when `nextYear` is `null`; `null` when the dates cannot be worked out (for example past 2100). */
  suggestion: NextYearSuggestion | null;
  checks: YearEndCheck[];
  allChecksPass: boolean;
  /** Every check passes AND the year is still open: the only case in which the lock button is enabled. */
  canLock: boolean;
  /** The company's year-end treatment (D-061). `balance_forward` is the default and is what every earlier view showed. */
  treatment: YearEndTreatment;
  /** `close_to_reserves` only: the closing journal preview, the reserves ledger choices and the live closing voucher. */
  closing: YearEndClosing | null;
  /**
   * `close_to_reserves` only: the closing journal can be posted now: every check passes, the year is open and there is
   * something to close (and not more than one voucher can hold). `false` in `balance_forward`.
   */
  canClose: boolean;
  carryForward: CarryForward;
  /** Debit and credit totals of the Trial Balance for the year (period = the year). */
  trialBalance: { debit: string; credit: string; agree: boolean };
}

export interface YearEndInput {
  year: YearEndYear;
  nextYear: YearEndNextYear | null;
  /** Draft vouchers dated inside the year, other than invoices and bills. */
  draftVouchers: number;
  /** Draft invoices and bills (sales and purchase vouchers) dated inside the year. */
  draftInvoices: number;
  groups: readonly TbGroup[];
  /** Per-ledger sums for the period = the year, exactly as for the Trial Balance. */
  ledgers: readonly TbLedgerSums[];
  /** Defaults to `balance_forward`. */
  treatment?: YearEndTreatment;
  /** The closing preview; given for `close_to_reserves` only. */
  closing?: YearEndClosing | null;
}

const pad = (n: number): string => String(n).padStart(2, "0");

/**
 * The financial year after `endDate`: it starts the next day and lasts a year (a person can change the dates). `label`
 * is "2027-28" (or "2027" when the year starts in January). `null` when the dates leave 2000..2100.
 */
export function suggestNextYear(endDate: string): NextYearSuggestion | null {
  const startDate = addDays(endDate, 1);
  if (!startDate) return null;
  const [y, m, d] = startDate.split("-").map(Number) as [number, number, number];
  // The same day a year later, minus one day. Date.UTC rolls a day that does not exist (29 February in a common year)
  // into March, so the result is 28 February: exactly the last day of a twelve-month year.
  const last = new Date(Date.UTC(y + 1, m - 1, d - 1));
  const endText = `${last.getUTCFullYear()}-${pad(last.getUTCMonth() + 1)}-${pad(last.getUTCDate())}`;
  if (!isReportDate(endText)) return null;
  const label = m === 1 && d === 1 ? `${y}` : `${y}-${pad((y + 1) % 100)}`;
  return { label, startDate, endDate: endText };
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function buildYearEnd(input: YearEndInput): YearEndView {
  const { year, nextYear, groups, ledgers } = input;
  const treatment: YearEndTreatment = input.treatment ?? "balance_forward";
  const closing = treatment === "close_to_reserves" ? (input.closing ?? null) : null;
  const period: Period = { from: year.startDate, to: year.endDate };
  const tb = buildTrialBalance(period, groups, ledgers);

  const nominalGroups = new Set(groups.filter((g) => isNominalNature(g.nature)).map((g) => g.id));
  const paths = groupPaths(groups);
  const net = (l: TbLedgerSums): Money => Money.parse(l.opening).add(Money.parse(l.debit)).sub(Money.parse(l.credit));

  // Real accounts (assets, liabilities, capital): the closing balance at the end of the year is next year's opening.
  const real: CarryForwardRow[] = [];
  for (const ledger of ledgers) {
    if (nominalGroups.has(ledger.groupId)) continue;
    const balance = net(ledger);
    if (balance.isZero()) continue;
    real.push({
      ledgerId: ledger.ledgerId,
      name: ledger.name,
      groupPath: paths.get(ledger.groupId) ?? "",
      balance: balance.toString(),
    });
  }
  real.sort(
    (a, b) =>
      a.groupPath.localeCompare(b.groupPath, "en", { sensitivity: "base", numeric: true }) ||
      a.name.localeCompare(b.name, "en", { sensitivity: "base", numeric: true }),
  );

  // Nominal accounts (income, expenses): they restart at zero; their whole net so far is the profit and loss line.
  const nominalNet = Money.sum(ledgers.filter((l) => nominalGroups.has(l.groupId)).map(net));
  const profit = nominalNet.neg();
  const rows: CarryForwardRow[] = [...real];
  if (!profit.isZero()) {
    rows.push({
      ledgerId: null,
      name:
        treatment === "close_to_reserves"
          ? "Result of the year, carried to the reserves ledger"
          : "Profit and loss account",
      groupPath:
        treatment === "close_to_reserves"
          ? "Closing journal"
          : profit.isNegative()
            ? "Loss carried forward"
            : "Profit carried forward",
      balance: nominalNet.toString(),
    });
  }
  const sideTotal = (wantNegative: boolean): Money =>
    Money.sum(
      rows
        .map((r) => Money.parse(r.balance))
        .filter((v) => (wantNegative ? v.isNegative() : v.isPositive()))
        .map((v) => v.abs()),
    );
  const debitTotal = sideTotal(false);
  const creditTotal = sideTotal(true);

  const draftCheck = (
    key: "drafts" | "invoice-drafts",
    count: number,
    noun: [string, string],
    label: string,
  ): YearEndCheck => ({
    key,
    label,
    passed: count === 0,
    detail:
      count === 0
        ? `None dated between ${readableDate(year.startDate)} and ${readableDate(year.endDate)}.`
        : `${plural(count, noun[0], noun[1])} dated in this year. Post or discard ${count === 1 ? "it" : "them"} first.`,
  });
  const checks: YearEndCheck[] = [
    draftCheck(
      "drafts",
      input.draftVouchers,
      ["draft voucher", "draft vouchers"],
      "No draft vouchers dated in this year",
    ),
    draftCheck(
      "invoice-drafts",
      input.draftInvoices,
      ["draft invoice or bill", "draft invoices or bills"],
      "No unposted invoice drafts",
    ),
    {
      key: "trial-balance",
      label: "Trial Balance debits equal credits for the year",
      passed: tb.agree,
      detail: tb.agree
        ? "Debit and credit totals match."
        : "The Trial Balance does not agree: do not lock this year and contact support.",
    },
    {
      key: "next-year",
      label: "The next financial year exists",
      passed: nextYear !== null,
      detail: nextYear
        ? `${nextYear.label} starts on ${readableDate(nextYear.startDate)}; the balances below become its opening balances.`
        : "There is no financial year starting the day after this one ends. Create it first.",
    },
  ];
  const allChecksPass = checks.every((c) => c.passed);

  return {
    year,
    nextYear,
    suggestion: nextYear ? null : suggestNextYear(year.endDate),
    checks,
    allChecksPass,
    canLock: allChecksPass && year.status === "open",
    treatment,
    closing,
    canClose:
      closing !== null && allChecksPass && year.status === "open" && !closing.nothingToClose && !closing.tooMany,
    carryForward: {
      rows,
      debitTotal: debitTotal.toString(),
      creditTotal: creditTotal.toString(),
      profit: profit.toString(),
      agree: debitTotal.eq(creditTotal),
    },
    trialBalance: { debit: tb.totals.debit, credit: tb.totals.credit, agree: tb.agree },
  };
}
