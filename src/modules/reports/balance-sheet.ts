/**
 * Balance Sheet as at a date: a MANAGEMENT view by account-group class (D-051 classes, accepted as written in D-058),
 * never a statutory format. "Assets" (debits minus credits) and "Liabilities and capital" (credits minus debits) as
 * the same nested group tree the Trial Balance uses, from every posted voucher up to and including the date (opening
 * balances are ordinary posted journals, and every financial year counts).
 *
 * Year-end is "balance forward" (owner rule, Q-005, 2026-12-08): no closing entry is posted and no ledger is
 * reclassified, so income and expenses are never transferred to capital. Instead the result of the books is shown as
 * TWO explicit lines under Liabilities and capital: "Profit and loss account brought forward (previous years)" (income
 * minus expenses posted before the financial year `asOn` falls in) and "Profit and loss account (current year)" (from
 * the first day of that financial year up to `asOn`). Together they are the cumulative result from the first posting.
 * With them Assets = Liabilities and capital always (double entry); when they do not agree, `agree` is false and
 * `difference` says by how much. Stock appears only through its Inventory and Cost of Goods Sold ledgers (no separate closing-stock figure). Pure: all arithmetic is `Money`
 * (INV-07).
 */
import { Money } from "@/lib/money";
import { isNominalNature } from "./nature";
import { addDays, MIN_REPORT_DATE, isReportDate } from "./period";
import { buildSection, resultOf, type LedgerPostings, type NetResult, type StatementSection } from "./profit-loss";
import { PROFIT_LOSS_BROUGHT_FORWARD_LABEL, type TbGroup } from "./trial-balance";

export { PROFIT_LOSS_BROUGHT_FORWARD_LABEL };

/** The label of the current financial year's result line, exactly as the person reads it. */
export const PROFIT_LOSS_CURRENT_LABEL = "Profit and loss account (current year)";

export interface BalanceSheet {
  asOn: string;
  assets: StatementSection;
  liabilities: StatementSection;
  /**
   * Cumulative income minus expenses from the first posting up to `asOn`, signed: positive = profit (it adds to
   * Liabilities and capital), negative = loss (shown as a contra, Dr). Always the sum of the two lines below.
   */
  profitAndLoss: string;
  profitAndLossResult: NetResult;
  /** Income minus expenses posted BEFORE the financial year `asOn` falls in (credit-natural, signed like the line above). */
  profitAndLossBroughtForward: string;
  profitAndLossBroughtForwardResult: NetResult;
  /** Income minus expenses from the first day of that financial year up to `asOn` (credit-natural, signed). */
  profitAndLossCurrent: string;
  profitAndLossCurrentResult: NetResult;
  /**
   * First day of the financial year that `asOn` falls in (the latest financial year starting on or before `asOn`), where
   * the current-year line starts; `null` when no financial year starts on or before `asOn` (then nothing is brought forward).
   */
  yearStart: string | null;
  /** The day before `yearStart`, where the brought-forward line ends; `null` when there is no `yearStart`. */
  previousYearsEnd: string | null;
  /** The date of the first posted voucher up to `asOn`, else `null`. */
  firstPostingDate: string | null;
  assetsTotal: string;
  /** The liabilities section total plus both profit and loss lines. */
  liabilitiesAndCapitalTotal: string;
  /** Assets total minus liabilities and capital total: always "0.00" for sound books. */
  difference: string;
  agree: boolean;
  ledgerCount: number;
}

/**
 * `ledgers` are the ledgers with posted lines dated up to and including `asOn`; each may carry `earlierYears` (the net
 * of its lines dated before `yearStart`, see `TbLedgerSums`). Only income and expense ledgers use it.
 */
export function buildBalanceSheet(
  asOn: string,
  groups: readonly TbGroup[],
  ledgers: readonly LedgerPostings[],
  firstPostingDate: string | null = null,
  yearStart: string | null = null,
): BalanceSheet {
  const span = { from: MIN_REPORT_DATE, to: asOn };
  const assets = buildSection("asset", span, groups, ledgers);
  const liabilities = buildSection("liability", span, groups, ledgers);
  const income = buildSection("income", span, groups, ledgers);
  const expenses = buildSection("expense", span, groups, ledgers);

  const cumulative = Money.parse(income.total).sub(Money.parse(expenses.total));
  // Before the financial year: the net (Dr minus Cr) of the income and expense ledgers, negated into credit terms.
  const nominalGroups = new Set(groups.filter((g) => isNominalNature(g.nature)).map((g) => g.id));
  const broughtForward = Money.sum(
    ledgers.filter((l) => nominalGroups.has(l.groupId)).map((l) => Money.parse(l.earlierYears ?? "0.00")),
  ).neg();
  const current = cumulative.sub(broughtForward);
  const liabilitiesAndCapital = Money.parse(liabilities.total).add(broughtForward).add(current);
  const difference = Money.parse(assets.total).sub(liabilitiesAndCapital);
  return {
    asOn,
    assets,
    liabilities,
    profitAndLoss: cumulative.toString(),
    profitAndLossResult: resultOf(cumulative.toString()),
    profitAndLossBroughtForward: broughtForward.toString(),
    profitAndLossBroughtForwardResult: resultOf(broughtForward.toString()),
    profitAndLossCurrent: current.toString(),
    profitAndLossCurrentResult: resultOf(current.toString()),
    yearStart,
    previousYearsEnd: yearStart ? addDays(yearStart, -1) : null,
    firstPostingDate,
    assetsTotal: assets.total,
    liabilitiesAndCapitalTotal: liabilitiesAndCapital.toString(),
    difference: difference.toString(),
    agree: difference.isZero(),
    ledgerCount: assets.ledgerCount + liabilities.ledgerCount + income.ledgerCount + expenses.ledgerCount,
  };
}

/** What the person asked for as the "as at" date in the query string. */
export type AsOnParam = { kind: "none" } | { kind: "ok"; asOn: string } | { kind: "invalid"; message: string };

export const AS_ON_MESSAGE = "Enter a real date between 2000 and 2100.";

/** Reads `asOn` from a Next.js `searchParams` object. A repeated value or anything that is not a real date is invalid. */
export function readAsOnParam(raw: Readonly<Record<string, string | string[] | undefined>>): AsOnParam {
  const { asOn } = raw;
  if (asOn === undefined || asOn === "") return { kind: "none" };
  return isReportDate(asOn) ? { kind: "ok", asOn } : { kind: "invalid", message: AS_ON_MESSAGE };
}
