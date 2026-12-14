/**
 * Trial Balance: for a period, every ledger that has activity (or a balance carried in from earlier postings), nested
 * under the account-group tree with a subtotal per group, and grand totals that MUST agree. Pure: it takes the per-ledger
 * sums PostgreSQL computed (`numeric(18,2)::text`) and does ALL arithmetic with `Money` (INV-07).
 *
 * The "Opening" column is the net of earlier POSTED vouchers (opening balances are ordinary posted journals). Year-end
 * is "balance forward" (owner rule, Q-005, 2026-12-08): asset and liability ledgers carry their closing balance into the
 * next financial year as its opening, while income and expense ledgers start every financial year at ZERO and the net of
 * their postings in EARLIER financial years is ONE separate line, "Profit and loss account brought forward (previous
 * years)". No closing entry is posted and no ledger is reclassified; this only decides what the opening column shows.
 * The group tree is the provisional chart (CA-05).
 *
 * Sign convention for the Opening and Closing columns: positive = debit (Dr), negative = credit (Cr).
 */
import { Money } from "@/lib/money";
import type { Period } from "./period";
import { isNominalNature } from "./nature";

export type TbNature = "asset" | "liability" | "income" | "expense";
const NATURE_ORDER: readonly string[] = ["asset", "liability", "income", "expense"];

/** The label of the single line that carries the profit or loss of earlier financial years, exactly as people read it. */
export const PROFIT_LOSS_BROUGHT_FORWARD_LABEL = "Profit and loss account brought forward (previous years)";

export interface TbGroup {
  id: string;
  parentId: string | null;
  name: string;
  nature: string;
}

/** One ledger's sums, as selected. `opening` is signed; `debit` and `credit` are the period's totals. */
export interface TbLedgerSums {
  ledgerId: string;
  name: string;
  code: string | null;
  groupId: string;
  isActive: boolean;
  opening: string;
  debit: string;
  credit: string;
  /** Posted lines of this ledger inside the period. */
  lineCount: number;
  /**
   * Net (debit minus credit, signed) of this ledger's posted lines dated BEFORE the first day of the financial year the
   * period starts in; `"0.00"` when there is no such year or no such line. Only income and expense ledgers use it: the
   * builder takes it out of their opening and into the brought-forward line. Optional (absent = `"0.00"`).
   */
  earlierYears?: string;
}

export interface TrialBalanceRow {
  kind: "group" | "ledger";
  id: string;
  /** Indentation level, 0 = top. */
  depth: number;
  name: string;
  code: string | null;
  /** The class of a top-level group (shown as a hint); `null` for every other row. */
  nature: string | null;
  isActive: boolean;
  /** For a ledger: the path of its group ("Current Assets / Bank Accounts"); for a group: its own path. */
  groupPath: string;
  /** Signed. */
  opening: string;
  debit: string;
  credit: string;
  /** Signed. */
  closing: string;
}

export interface TrialBalanceTotals {
  debit: string;
  credit: string;
  openingDebit: string;
  openingCredit: string;
  closingDebit: string;
  closingCredit: string;
}

export interface TrialBalance {
  period: Period;
  rows: TrialBalanceRow[];
  ledgerCount: number;
  /**
   * The net, signed (positive = debit, negative = credit; a profit is a credit, so negative), of every income and
   * expense posting dated before the financial year the period starts in: the one line "Profit and loss account brought
   * forward (previous years)". `"0.00"` when there is none. It is part of the Opening and Closing totals, not of `rows`.
   */
  broughtForward: string;
  totals: TrialBalanceTotals;
  /** Debit total = credit total, and the debit and credit sides of the opening and closing balances agree. */
  agree: boolean;
}

/**
 * ONE collator for every comparison. `a.localeCompare(b, "en", options)` is defined as exactly `new Intl.Collator("en", options)
 * .compare(a, b)` (ECMA-402), but V8 builds a collator again on each call that passes options, which was 0.6 s of an export that
 * sorts the trial balance of three financial years (workstream M, `docs/performance-baseline.md` section 15). The order is the same.
 */
const NAME_COLLATOR = new Intl.Collator("en", { sensitivity: "base", numeric: true });
const byName = (a: { name: string }, b: { name: string }): number => NAME_COLLATOR.compare(a.name, b.name);

interface Sums {
  opening: Money;
  debit: Money;
  credit: Money;
}

const closingOf = (s: Sums): Money => s.opening.add(s.debit).sub(s.credit);

interface Node {
  group: TbGroup;
  children: Node[];
  ledgers: TbLedgerSums[];
  /** Subtotal of everything below, including sub-groups. Set by `summarise`. */
  sums: Sums;
  hasLedgers: boolean;
}

function sumsOf(ledger: TbLedgerSums): Sums {
  return { opening: Money.parse(ledger.opening), debit: Money.parse(ledger.debit), credit: Money.parse(ledger.credit) };
}

function addSums(list: readonly Sums[]): Sums {
  return {
    opening: Money.sum(list.map((s) => s.opening)),
    debit: Money.sum(list.map((s) => s.debit)),
    credit: Money.sum(list.map((s) => s.credit)),
  };
}

/** "Current Assets / Bank Accounts" for every group id; a depth cap keeps a corrupt cycle from looping forever. */
function pathsOf(groups: readonly TbGroup[]): Map<string, string> {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const paths = new Map<string, string>();
  for (const group of groups) {
    const names: string[] = [];
    const seen = new Set<string>();
    let cursor: TbGroup | undefined = group;
    while (cursor && !seen.has(cursor.id) && names.length < 12) {
      seen.add(cursor.id);
      names.unshift(cursor.name);
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
    paths.set(group.id, names.join(" / "));
  }
  return paths;
}

/** "Current Assets / Bank Accounts" for every group id (exported for the year-end preview). */
export function groupPaths(groups: readonly TbGroup[]): Map<string, string> {
  return pathsOf(groups);
}

/** Posted lines in the period, or a balance from earlier postings, make a ledger part of the Trial Balance. */
function isShown(ledger: TbLedgerSums): boolean {
  return ledger.lineCount > 0 || !Money.parse(ledger.opening).isZero();
}

/**
 * Balance forward: an income or expense ledger opens at zero for postings of earlier financial years, and what it
 * leaves out is returned as ONE signed sum. Every other ledger is unchanged. A ledger whose group is unknown is never
 * a nominal ledger (nothing is dropped on a guess).
 */
function carryForward(
  groups: readonly TbGroup[],
  ledgerSums: readonly TbLedgerSums[],
): { ledgers: TbLedgerSums[]; broughtForward: Money } {
  const nominalGroups = new Set(groups.filter((g) => isNominalNature(g.nature)).map((g) => g.id));
  const earlier: Money[] = [];
  const ledgers = ledgerSums.map((ledger): TbLedgerSums => {
    if (!nominalGroups.has(ledger.groupId)) return ledger;
    const left = Money.parse(ledger.earlierYears ?? "0.00");
    if (left.isZero()) return ledger;
    earlier.push(left);
    return { ...ledger, opening: Money.parse(ledger.opening).sub(left).toString() };
  });
  return { ledgers, broughtForward: Money.sum(earlier) };
}

export function buildTrialBalance(
  period: Period,
  groups: readonly TbGroup[],
  ledgerSums: readonly TbLedgerSums[],
): TrialBalance {
  const carried = carryForward(groups, ledgerSums);
  const shown = carried.ledgers.filter(isShown);
  const paths = pathsOf(groups);

  const nodes = new Map<string, Node>();
  for (const group of groups) {
    nodes.set(group.id, {
      group,
      children: [],
      ledgers: [],
      sums: { opening: Money.ZERO, debit: Money.ZERO, credit: Money.ZERO },
      hasLedgers: false,
    });
  }
  const roots: Node[] = [];
  for (const node of nodes.values()) {
    const parent = node.group.parentId ? nodes.get(node.group.parentId) : undefined;
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  for (const ledger of shown) nodes.get(ledger.groupId)?.ledgers.push(ledger);

  roots.sort(
    (a, b) => NATURE_ORDER.indexOf(a.group.nature) - NATURE_ORDER.indexOf(b.group.nature) || byName(a.group, b.group),
  );
  const sortDeep = (list: Node[]): void => {
    for (const node of list) {
      node.children.sort((a, b) => byName(a.group, b.group));
      node.ledgers.sort(byName);
      sortDeep(node.children);
    }
  };
  sortDeep(roots);

  // Subtotals bottom-up; a group with no shown ledger anywhere below it is left out.
  const visited = new Set<string>();
  const summarise = (node: Node): void => {
    visited.add(node.group.id);
    for (const child of node.children) if (!visited.has(child.group.id)) summarise(child);
    node.hasLedgers = node.ledgers.length > 0 || node.children.some((c) => c.hasLedgers);
    node.sums = addSums([...node.ledgers.map(sumsOf), ...node.children.filter((c) => c.hasLedgers).map((c) => c.sums)]);
  };
  for (const root of roots) summarise(root);

  const rows: TrialBalanceRow[] = [];
  const placed = new Set<string>();
  const ledgerRow = (ledger: TbLedgerSums, depth: number, groupPath: string): TrialBalanceRow => {
    const s = sumsOf(ledger);
    placed.add(ledger.ledgerId);
    return {
      kind: "ledger",
      id: ledger.ledgerId,
      depth,
      name: ledger.name,
      code: ledger.code,
      nature: null,
      isActive: ledger.isActive,
      groupPath,
      opening: s.opening.toString(),
      debit: s.debit.toString(),
      credit: s.credit.toString(),
      closing: closingOf(s).toString(),
    };
  };
  const emitted = new Set<string>();
  const emit = (node: Node, depth: number): void => {
    if (!node.hasLedgers || emitted.has(node.group.id)) return;
    emitted.add(node.group.id);
    const path = paths.get(node.group.id) ?? node.group.name;
    rows.push({
      kind: "group",
      id: node.group.id,
      depth,
      name: node.group.name,
      code: null,
      nature: depth === 0 ? node.group.nature : null,
      isActive: true,
      groupPath: path,
      opening: node.sums.opening.toString(),
      debit: node.sums.debit.toString(),
      credit: node.sums.credit.toString(),
      closing: closingOf(node.sums).toString(),
    });
    for (const ledger of node.ledgers) rows.push(ledgerRow(ledger, depth + 1, path));
    for (const child of node.children) emit(child, depth + 1);
  };
  for (const root of roots) emit(root, 0);

  // A ledger whose group could not be placed in the tree (cannot happen under the database's keys) is still listed
  // and still counted: the grand totals below come from the ledgers, never from the tree.
  for (const ledger of shown) if (!placed.has(ledger.ledgerId)) rows.push(ledgerRow(ledger, 0, ""));

  const all = shown.map(sumsOf);
  const closings = all.map(closingOf);
  const side = (values: readonly Money[], wantNegative: boolean): Money =>
    Money.sum(values.filter((v) => (wantNegative ? v.isNegative() : v.isPositive())).map((v) => v.abs()));
  const debit = Money.sum(all.map((s) => s.debit));
  const credit = Money.sum(all.map((s) => s.credit));
  // The brought-forward line is part of both balance columns (it is the opening AND the closing of that line).
  const openings = [...all.map((s) => s.opening), carried.broughtForward];
  closings.push(carried.broughtForward);
  const totals: TrialBalanceTotals = {
    debit: debit.toString(),
    credit: credit.toString(),
    openingDebit: side(openings, false).toString(),
    openingCredit: side(openings, true).toString(),
    closingDebit: side(closings, false).toString(),
    closingCredit: side(closings, true).toString(),
  };
  const agree =
    debit.eq(credit) &&
    Money.parse(totals.openingDebit).eq(Money.parse(totals.openingCredit)) &&
    Money.parse(totals.closingDebit).eq(Money.parse(totals.closingCredit));

  return {
    period,
    rows,
    ledgerCount: shown.length,
    broughtForward: carried.broughtForward.toString(),
    totals,
    agree,
  };
}
