/**
 * Display helpers for report amounts. Every amount in a report view is a canonical DECIMAL STRING (for example
 * "1234.50", or "-20.00" for a credit balance): it came out of PostgreSQL as `numeric(18,2)::text` and is only ever
 * touched through the `Money` module (INV-07: no floating point). A balance is a SIGNED string: positive = debit
 * (Dr), negative = credit (Cr), zero = nothing owed either way.
 */
import { formatInr, Money } from "@/lib/money";

/** "1234.5" is not accepted (the database always gives two decimals); this throws `MoneyError` on anything odd. */
export function formatAmount(decimal: string): string {
  return formatInr(Money.parse(decimal));
}

export type BalanceSide = "Dr" | "Cr" | "";

/** A signed balance as an absolute decimal string and the side it falls on (`""` for zero). */
export function balanceParts(signed: string): { amount: string; side: BalanceSide } {
  const money = Money.parse(signed);
  return { amount: money.abs().toString(), side: money.isZero() ? "" : money.isNegative() ? "Cr" : "Dr" };
}

/** "1,23,456.00 Dr" / "20.00 Cr" / "0.00" for people. */
export function formatBalance(signed: string): string {
  const { amount, side } = balanceParts(signed);
  const text = formatAmount(amount);
  return side === "" ? text : `${text} ${side}`;
}

/** Voucher types of this phase and their names for people (a stored word is never shown raw). */
export const VOUCHER_TYPE_LABELS: Readonly<Record<string, string>> = {
  payment: "Payment",
  receipt: "Receipt",
  contra: "Contra",
  journal: "Journal",
  sales: "Sales invoice",
  purchase: "Purchase bill",
  credit_note: "Credit note",
  debit_note: "Debit note",
};

export function voucherTypeLabel(type: string): string {
  return (Object.hasOwn(VOUCHER_TYPE_LABELS, type) ? VOUCHER_TYPE_LABELS[type] : undefined) ?? type;
}
