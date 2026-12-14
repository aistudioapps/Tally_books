/**
 * Ledger statement: one ledger over a period: opening balance, the posted lines in order with a running balance,
 * period totals and the closing balance. The database computes the sums and the running balance (window function
 * over `numeric`); this file shapes them and CHECKS them again with `Money` (INV-07). A balance is a signed decimal
 * string: positive = debit (Dr), negative = credit (Cr).
 *
 * The opening balance is the net of every posted line BEFORE the first day of the period. It is NOT an entered
 * opening balance (an opening balance is an ordinary posted journal). Year-end is "balance forward" (owner rule, Q-005,
 * 2026-12-08): for an INCOME or EXPENSE ledger the opening counts only lines dated on or after the first day of the
 * financial year the period starts in (those ledgers start every year at zero; what earlier years posted is the Trial
 * Balance's "Profit and loss account brought forward"), so the statement agrees with the Trial Balance row it was
 * opened from. Asset and liability ledgers carry everything. The database applies that rule; `earlierYears` only says
 * so.
 */
import { Money } from "@/lib/money";
import type { Period } from "./period";

export interface StatementRow {
  voucherId: string;
  voucherDate: string;
  voucherType: string;
  number: string;
  voucherNarration: string | null;
  lineNarration: string | null;
  debit: string;
  credit: string;
  /** Running balance after this line (opening + lines so far), signed, from the database's window function. */
  balance: string;
  /** The year-end closing journal of a company on `close_to_reserves`, or the reversal of one (D-061). Absent = false. */
  isYearEndClosing?: boolean;
}

/** Sums over the WHOLE period (not only the lines shown), from the database. */
export interface StatementSummary {
  /** Net of the posted lines before the period (income and expense ledgers: since the year began), signed. */
  opening: string;
  debit: string;
  credit: string;
  lineCount: number;
  /** Income and expense ledgers only: the first day of the financial year the opening starts from, and how many posted
   *  lines before it were left out (0 for every other ledger, or when there is no such year). */
  yearStart?: string | null;
  earlierYearsLines?: number;
}

export interface StatementLedger {
  id: string;
  name: string;
  code: string | null;
  isActive: boolean;
  groupName: string;
}

export interface StatementLine {
  date: string;
  voucherId: string;
  voucherType: string;
  voucherNumber: string;
  narration: string | null;
  lineNarration: string | null;
  debit: string;
  credit: string;
  /** Signed running balance. */
  balance: string;
  /** Shown as a "Year-end closing" badge. */
  isYearEndClosing: boolean;
}

export interface LedgerStatement {
  ledger: StatementLedger;
  period: Period;
  /** Signed. */
  opening: string;
  lines: StatementLine[];
  periodDebit: string;
  periodCredit: string;
  /** Signed. */
  closing: string;
  lineCount: number;
  truncated: boolean;
  /** The running balances are consistent with the opening balance and the totals (a self-check on the database's sums). */
  consistent: boolean;
  /**
   * Set only for an income or expense ledger that has posted lines before the financial year the period starts in: the
   * first day of that year. Those earlier lines are not in `opening` (balance forward); `null` otherwise.
   */
  openingStartsAt: string | null;
}

export function buildStatement(
  ledger: StatementLedger,
  period: Period,
  rows: readonly StatementRow[],
  summary: StatementSummary,
  limit: number,
): LedgerStatement {
  const opening = Money.parse(summary.opening);
  const periodDebit = Money.parse(summary.debit);
  const periodCredit = Money.parse(summary.credit);
  const closing = opening.add(periodDebit).sub(periodCredit);
  const truncated = summary.lineCount > limit;

  // Every shown balance must be the previous one plus this line; when all lines are shown the last must be the closing.
  let consistent = true;
  let previous = opening;
  for (const row of rows) {
    const expected = previous.add(Money.parse(row.debit)).sub(Money.parse(row.credit));
    if (!expected.eq(Money.parse(row.balance))) consistent = false;
    previous = expected;
  }
  if (!truncated && (rows.length !== summary.lineCount || !previous.eq(closing))) consistent = false;

  return {
    ledger,
    period,
    opening: opening.toString(),
    lines: rows.map((r) => ({
      date: r.voucherDate,
      voucherId: r.voucherId,
      voucherType: r.voucherType,
      voucherNumber: r.number,
      narration: r.voucherNarration,
      lineNarration: r.lineNarration,
      debit: r.debit,
      credit: r.credit,
      balance: r.balance,
      isYearEndClosing: r.isYearEndClosing === true,
    })),
    periodDebit: periodDebit.toString(),
    periodCredit: periodCredit.toString(),
    closing: closing.toString(),
    lineCount: summary.lineCount,
    truncated,
    consistent,
    openingStartsAt: (summary.earlierYearsLines ?? 0) > 0 ? (summary.yearStart ?? null) : null,
  };
}
