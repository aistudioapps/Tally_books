/**
 * Profit and Loss: a MANAGEMENT view by account-group class (D-051 classes, accepted as written in D-058), never a
 * statutory format. For a period it lists the income groups and the expense groups as the same nested tree the Trial
 * Balance uses, with a subtotal per group, and the net profit or loss (income minus expenses). Pure: it takes the
 * per-ledger sums PostgreSQL computed (`numeric(18,2)::text`) and does ALL arithmetic with `Money` (INV-07).
 *
 * It reuses `buildTrialBalance` for the tree, so the groups, their order and their subtotals are the Trial Balance's by
 * construction. Only ledgers with posted lines IN the period appear. Stock appears only through its Inventory and Cost of Goods Sold ledgers (no separate closing-stock figure);
 * year-end is "balance forward" (Q-005, owner rule 2026-12-08: no closing entry), so a period's result is simply its own
 * postings; what earlier years earned is shown on the Trial Balance and the Balance Sheet, not here.
 *
 * Amounts are in the class's NATURAL direction: income = credits minus debits, expenses = debits minus credits. A
 * negative amount is a contra balance (for example an income ledger that is debit overall); screens show it with its
 * Dr / Cr marker, never with a minus sign.
 */
import { Money } from "@/lib/money";
import type { Period } from "./period";
import { buildTrialBalance, type TbGroup, type TbLedgerSums } from "./trial-balance";

export type StatementClass = "asset" | "liability" | "income" | "expense";

/** Assets and expenses are debit-natural; liabilities (and capital) and income are credit-natural. */
export function isDebitNatural(nature: StatementClass): boolean {
  return nature === "asset" || nature === "expense";
}

/** The side a CONTRA (negative natural) amount of this class falls on. */
export function contraSide(nature: StatementClass): "Dr" | "Cr" {
  return isDebitNatural(nature) ? "Cr" : "Dr";
}

/** A ledger's posted sums over the whole span of a statement (no opening balance: that is a Trial Balance idea). */
export type LedgerPostings = Omit<TbLedgerSums, "opening">;

export interface SectionRow {
  kind: "group" | "ledger";
  id: string;
  /** Indentation level, 0 = top. */
  depth: number;
  name: string;
  code: string | null;
  isActive: boolean;
  /** For a ledger: the path of its group ("Current Assets / Bank Accounts"); for a group: its own path. */
  groupPath: string;
  /** Natural amount, signed: negative = contra. */
  amount: string;
}

export interface StatementSection {
  nature: StatementClass;
  rows: SectionRow[];
  /** Natural total of every ledger in the section (from the ledgers, never from the tree). */
  total: string;
  ledgerCount: number;
}

/**
 * One class of the chart as a nested section. `ledgers` may hold ledgers of any class: only those whose group is of
 * `nature` are used. `debit` minus `credit` over the span is the ledger's net; the opening column is never used.
 */
export function buildSection(
  nature: StatementClass,
  span: Period,
  groups: readonly TbGroup[],
  ledgers: readonly LedgerPostings[],
): StatementSection {
  const classGroups = groups.filter((g) => g.nature === nature);
  const groupIds = new Set(classGroups.map((g) => g.id));
  // A statement spans its whole period: nothing is "earlier", so the balance-forward split is switched off here.
  const mine = ledgers
    .filter((l) => groupIds.has(l.groupId))
    .map((l): TbLedgerSums => ({ ...l, opening: "0.00", earlierYears: "0.00" }));
  const tree = buildTrialBalance(span, classGroups, mine);

  const natural = (debit: string, credit: string): Money => {
    const net = Money.parse(debit).sub(Money.parse(credit));
    return isDebitNatural(nature) ? net : net.neg();
  };
  const rows = tree.rows.map((r): SectionRow => ({
    kind: r.kind,
    id: r.id,
    depth: r.depth,
    name: r.name,
    code: r.code,
    isActive: r.isActive,
    groupPath: r.groupPath,
    amount: natural(r.debit, r.credit).toString(),
  }));
  const total = Money.sum(rows.filter((r) => r.kind === "ledger").map((r) => Money.parse(r.amount)));
  return { nature, rows, total: total.toString(), ledgerCount: tree.ledgerCount };
}

export type NetResult = "profit" | "loss" | "nil";

export interface ProfitLoss {
  period: Period;
  income: StatementSection;
  expenses: StatementSection;
  /** Income minus expenses, signed: positive = net profit, negative = net loss. */
  net: string;
  result: NetResult;
  ledgerCount: number;
}

export function resultOf(net: string): NetResult {
  const money = Money.parse(net);
  return money.isZero() ? "nil" : money.isNegative() ? "loss" : "profit";
}

/** `ledgers` are the ledgers with posted lines inside `period` (other classes are ignored). */
export function buildProfitLoss(
  period: Period,
  groups: readonly TbGroup[],
  ledgers: readonly LedgerPostings[],
): ProfitLoss {
  const income = buildSection("income", period, groups, ledgers);
  const expenses = buildSection("expense", period, groups, ledgers);
  const net = Money.parse(income.total).sub(Money.parse(expenses.total)).toString();
  return {
    period,
    income,
    expenses,
    net,
    result: resultOf(net),
    ledgerCount: income.ledgerCount + expenses.ledgerCount,
  };
}
