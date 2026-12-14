/**
 * Day Book: the posted vouchers of a period, each with its lines. Pure shaping of rows that PostgreSQL has already
 * selected and ordered (date, type, number); the only arithmetic is `Money` (INV-07). Drafts and discarded vouchers
 * never reach this file: the query reads `status = 'posted'` only (INV-02, INV-09).
 */
import { Money } from "@/lib/money";
import type { Period } from "./period";

/** One line of one posted voucher, as selected. Amounts are `numeric(18,2)::text`. */
export interface DayBookRow {
  voucherId: string;
  voucherDate: string;
  voucherType: string;
  number: string;
  voucherNarration: string | null;
  lineNo: number;
  ledgerId: string;
  ledgerName: string;
  debit: string;
  credit: string;
  lineNarration: string | null;
  /** The year-end closing journal of a company on `close_to_reserves`, or the reversal of one (D-061). Absent = false. */
  isYearEndClosing?: boolean;
}

/** Totals over ALL posted vouchers of the period, computed by the database (not only the ones shown). */
export interface DayBookSummary {
  voucherCount: number;
  debit: string;
  credit: string;
}

export interface DayBookLine {
  lineNo: number;
  ledgerId: string;
  ledgerName: string;
  debit: string;
  credit: string;
  narration: string | null;
}

export interface DayBookVoucher {
  id: string;
  date: string;
  type: string;
  number: string;
  narration: string | null;
  lines: DayBookLine[];
  debit: string;
  credit: string;
  /** Shown as a "Year-end closing" badge. */
  isYearEndClosing: boolean;
}

export interface DayBook {
  period: Period;
  vouchers: DayBookVoucher[];
  /** All posted vouchers in the period; larger than `vouchers.length` when the list was cut. */
  voucherCount: number;
  truncated: boolean;
  /** Period totals over all vouchers of the period. */
  totalDebit: string;
  totalCredit: string;
  /** Debit and credit totals are equal (they must be: every posted voucher balances, INV-01). */
  agree: boolean;
}

/** Groups consecutive rows of one voucher (the query orders by voucher, then line). */
export function groupDayBook(rows: readonly DayBookRow[]): DayBookVoucher[] {
  const vouchers: DayBookVoucher[] = [];
  let current: DayBookVoucher | undefined;
  for (const row of rows) {
    if (!current || current.id !== row.voucherId) {
      current = {
        id: row.voucherId,
        date: row.voucherDate,
        type: row.voucherType,
        number: row.number,
        narration: row.voucherNarration,
        lines: [],
        debit: "0.00",
        credit: "0.00",
        isYearEndClosing: row.isYearEndClosing === true,
      };
      vouchers.push(current);
    }
    current.lines.push({
      lineNo: row.lineNo,
      ledgerId: row.ledgerId,
      ledgerName: row.ledgerName,
      debit: row.debit,
      credit: row.credit,
      narration: row.lineNarration,
    });
  }
  for (const voucher of vouchers) {
    voucher.debit = Money.sum(voucher.lines.map((l) => Money.parse(l.debit))).toString();
    voucher.credit = Money.sum(voucher.lines.map((l) => Money.parse(l.credit))).toString();
  }
  return vouchers;
}

export function buildDayBook(
  period: Period,
  rows: readonly DayBookRow[],
  summary: DayBookSummary,
  limit: number,
): DayBook {
  const vouchers = groupDayBook(rows);
  return {
    period,
    vouchers,
    voucherCount: summary.voucherCount,
    truncated: summary.voucherCount > limit,
    totalDebit: Money.parse(summary.debit).toString(),
    totalCredit: Money.parse(summary.credit).toString(),
    agree: Money.parse(summary.debit).eq(Money.parse(summary.credit)),
  };
}
