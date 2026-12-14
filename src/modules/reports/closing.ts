/**
 * The "Closing journal preview" of the year-end alternative `close_to_reserves` (D-061): what posting the year-end
 * closing journal WOULD do, shown before anyone presses the button. It mirrors what `app.close_year_to_reserves` computes
 * in the database (the net POSTED amount of every income and expense ledger inside the year, never counting a draft, a
 * discarded voucher or a closing voucher); the database is the authority and recomputes everything when the journal is
 * posted. This file only READS and shapes: it posts nothing.
 *
 * Pure: it takes the per-ledger sums PostgreSQL computed (`numeric(18,2)::text`) and does ALL arithmetic with `Money`
 * (INV-07).
 */
import { Money } from "@/lib/money";
import { groupPaths, type TbGroup } from "./trial-balance";

/** The database function refuses a journal with more lines than this (200 lines per voucher, one is the reserves line). */
export const MAX_CLOSING_LEDGERS = 199;

/** One income or expense ledger with a non-zero net posted amount inside the year, as selected. `net` is signed: positive = debit. */
export interface ClosingNet {
  ledgerId: string;
  name: string;
  groupId: string;
  net: string;
}

/** A ledger that may receive the result of the year: active, in a liability-class group (capital is part of that class). */
export interface ReservesCandidate {
  ledgerId: string;
  name: string;
  groupId: string;
}

/** The live closing voucher of a closed year. */
export interface ClosingVoucherRef {
  id: string;
  number: string | null;
}

export interface ClosingPreviewRow {
  ledgerId: string;
  name: string;
  groupPath: string;
  /** The year's net on this ledger, signed (positive = debit). */
  net: string;
  /** The closing line that brings it to zero: a credit balance (income) is debited, a debit balance (expense) is credited. */
  debit: string;
  credit: string;
}

export interface ReservesOption {
  ledgerId: string;
  name: string;
  groupPath: string;
}

export interface YearEndClosing {
  /** One row per income or expense ledger with a non-zero net, ordered by name. */
  rows: ClosingPreviewRow[];
  /** Income minus expenses for the year, signed: positive = profit (credited to the reserves ledger), negative = loss (debited). */
  profit: string;
  /** The result is a loss (debited to the reserves ledger); `false` for a profit or when income and expense cancel exactly. */
  isLoss: boolean;
  /** The line to the reserves ledger: a profit is credited, a loss is debited; both "0.00" when the result is zero. */
  reservesDebit: string;
  reservesCredit: string;
  /** Totals of the closing lines of `rows` (the reserves line excluded). */
  debitTotal: string;
  creditTotal: string;
  /** No income or expense ledger has anything to close: the journal would be empty and is refused. */
  nothingToClose: boolean;
  /** More ledgers than one voucher can hold. */
  tooMany: boolean;
  /** Active liability-class ledgers, by group path then name. */
  reserves: ReservesOption[];
  /** The ledger to preselect: the first one named like "Reserves", else `null` (nothing is guessed). */
  defaultReservesLedgerId: string | null;
  /** The live (un-reversed) closing voucher of a locked year, else `null`. */
  closingVoucher: ClosingVoucherRef | null;
}

export interface ClosingInput {
  groups: readonly TbGroup[];
  nets: readonly ClosingNet[];
  candidates: readonly ReservesCandidate[];
  closingVoucher: ClosingVoucherRef | null;
}

const byText = (a: string, b: string): number => a.localeCompare(b, "en", { sensitivity: "base", numeric: true });

export function buildClosing(input: ClosingInput): YearEndClosing {
  const paths = groupPaths(input.groups);
  const rows: ClosingPreviewRow[] = input.nets
    .map((n) => ({ n, net: Money.parse(n.net) }))
    .filter(({ net }) => !net.isZero())
    .map(({ n, net }) => ({
      ledgerId: n.ledgerId,
      name: n.name,
      groupPath: paths.get(n.groupId) ?? "",
      net: net.toString(),
      // A debit balance is cleared by a credit and the other way round.
      debit: net.isNegative() ? net.abs().toString() : "0.00",
      credit: net.isPositive() ? net.toString() : "0.00",
    }))
    .sort((a, b) => byText(a.name, b.name) || byText(a.ledgerId, b.ledgerId));

  const debitTotal = Money.sum(rows.map((r) => Money.parse(r.debit)));
  const creditTotal = Money.sum(rows.map((r) => Money.parse(r.credit)));
  // The reserves line balances the closing lines: positive = profit (a credit), negative = loss (a debit).
  const profit = debitTotal.sub(creditTotal);

  const reserves: ReservesOption[] = input.candidates
    .map((c) => ({ ledgerId: c.ledgerId, name: c.name, groupPath: paths.get(c.groupId) ?? "" }))
    .sort((a, b) => byText(a.groupPath, b.groupPath) || byText(a.name, b.name) || byText(a.ledgerId, b.ledgerId));
  const preferred = reserves.find((r) => /reserve/i.test(r.name));

  return {
    rows,
    profit: profit.toString(),
    isLoss: profit.isNegative(),
    reservesDebit: profit.isNegative() ? profit.abs().toString() : "0.00",
    reservesCredit: profit.isPositive() ? profit.toString() : "0.00",
    debitTotal: debitTotal.toString(),
    creditTotal: creditTotal.toString(),
    nothingToClose: rows.length === 0,
    tooMany: rows.length > MAX_CLOSING_LEDGERS,
    reserves,
    defaultReservesLedgerId: preferred?.ledgerId ?? null,
    closingVoucher: input.closingVoucher,
  };
}
