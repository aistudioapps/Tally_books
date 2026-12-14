import { Money } from "@/lib/money";

/**
 * Parties (D-054): shapes and pure helpers (no database, no server-only API, so they are unit-testable). A party is
 * an ordinary LEDGER marked as a customer or a supplier; nothing in here is an accounting rule. Every amount is a
 * decimal STRING and totals go through `Money` (never a JavaScript number).
 */
export const PARTY_KINDS = ["customer", "supplier"] as const;
export type PartyKind = (typeof PARTY_KINDS)[number];

export const PARTY_KIND_LABELS: Readonly<Record<PartyKind, string>> = { customer: "Customer", supplier: "Supplier" };

export function isPartyKind(value: unknown): value is PartyKind {
  return typeof value === "string" && (PARTY_KINDS as readonly string[]).includes(value);
}

/** The list filter: everything, or one kind. */
export type PartyFilter = "all" | PartyKind;

/** `?kind=customer` -> "customer"; anything else (missing, repeated, unknown) -> "all". */
export function parseFilter(value: string | string[] | undefined): PartyFilter {
  const first = Array.isArray(value) ? value[0] : value;
  return isPartyKind(first) ? first : "all";
}

/** Receive money = a Receipt voucher; pay money = a Payment voucher (D-053). */
export type MoneyDirection = "receive" | "pay";
export const VOUCHER_TYPE_OF: Readonly<Record<MoneyDirection, "receipt" | "payment">> = {
  receive: "receipt",
  pay: "payment",
};
export const VOUCHER_TYPE_NAMES: Readonly<Record<string, string>> = {
  receipt: "Receipt",
  payment: "Payment",
  contra: "Contra",
  journal: "Journal",
  // Phase 3a: a party's postings now include its invoices and bills (display only)
  sales: "Sales invoice",
  purchase: "Purchase bill",
  // Phase 3d (D-068): a note posts to the party's ledger too
  credit_note: "Credit note",
  debit_note: "Debit note",
};

export function isDirection(value: unknown): value is MoneyDirection {
  return value === "receive" || value === "pay";
}

/** "Received from Mehta & Sons" / "Paid to Rathi Wholesale": the narration offered when the form opens. */
export function defaultNarration(direction: MoneyDirection, partyName: string): string {
  return direction === "receive" ? `Received from ${partyName}` : `Paid to ${partyName}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Balances. A balance is `sum(debit) - sum(credit)` over POSTED lines of the ledger, computed in SQL; the page only
// receives its absolute value as a decimal string plus which side it is on.
// ---------------------------------------------------------------------------------------------------------------------

export type BalanceSide = "debit" | "credit" | "zero";

/** The database's `sign(net)` (1, -1 or 0): not an amount, just which side the balance is on. */
export function sideOfSign(sign: number): BalanceSide {
  return sign > 0 ? "debit" : sign < 0 ? "credit" : "zero";
}

/**
 * The balance in plain words, never accounting jargon. A customer who owes us has a debit balance ("To receive"); a
 * supplier we owe has a credit balance ("To pay"); the opposite sign is an advance. "Settled" has no amount.
 */
export function balanceLabel(kind: PartyKind, side: BalanceSide): string {
  if (side === "zero") return "Settled";
  if (kind === "customer") return side === "debit" ? "To receive" : "Advance received";
  return side === "credit" ? "To pay" : "Advance paid";
}

export interface PartyRow {
  id: string;
  name: string;
  code: string | null;
  kind: PartyKind;
  isActive: boolean;
  /** Absolute balance, e.g. "20000.00"; `null` for someone without `vouchers.view` (balances are hidden). */
  balance: string | null;
  side: BalanceSide | null;
}

/**
 * "You will receive" = the sum of every positive (debit - credit) balance over the parties; "You will pay" = the sum of
 * every positive (credit - debit) balance. Exact (`Money`), returned as decimal strings.
 */
export function partyTotals(rows: readonly Pick<PartyRow, "balance" | "side">[]): { toReceive: string; toPay: string } {
  const owedToUs: Money[] = [];
  const owedByUs: Money[] = [];
  for (const row of rows) {
    if (row.balance === null || row.side === null || row.side === "zero") continue;
    (row.side === "debit" ? owedToUs : owedByUs).push(Money.parse(row.balance));
  }
  return { toReceive: Money.sum(owedToUs).toString(), toPay: Money.sum(owedByUs).toString() };
}

/** "All" lists everything (inactive ledgers greyed); a kind lists only the active parties of that kind. */
export function filterParties(rows: readonly PartyRow[], filter: PartyFilter): PartyRow[] {
  return filter === "all" ? [...rows] : rows.filter((r) => r.kind === filter && r.isActive);
}

// ---------------------------------------------------------------------------------------------------------------------
// Choices for the forms.
// ---------------------------------------------------------------------------------------------------------------------

export interface GroupChoice {
  id: string;
  name: string;
  /** asset | liability | income | expense */
  nature: string;
  isActive: boolean;
  /** "Current Assets / Sundry Debtors" */
  path: string;
}

export interface LedgerRef {
  id: string;
  name: string;
  code: string | null;
  isActive: boolean;
  partyKind: PartyKind | null;
  groupId: string;
}

export interface AccountChoice {
  id: string;
  name: string;
  code: string | null;
  groupPath: string;
}

const byName = (a: { name: string }, b: { name: string }): number =>
  a.name.localeCompare(b.name, "en", { sensitivity: "base", numeric: true });

/**
 * The group a new party goes into when nothing else was chosen: a group named Sundry Debtors (customers) or Sundry
 * Creditors (suppliers) when there is an active one, else the first active group of class asset (customers) or
 * liability (suppliers) in the order given. `null` when there is nothing suitable.
 */
export function defaultPartyGroupId(groups: readonly GroupChoice[], kind: PartyKind): string | null {
  const wanted = kind === "customer" ? "sundry debtors" : "sundry creditors";
  const nature = kind === "customer" ? "asset" : "liability";
  const active = groups.filter((g) => g.isActive);
  return (
    (active.find((g) => g.name.trim().toLowerCase() === wanted) ?? active.find((g) => g.nature === nature))?.id ?? null
  );
}

/**
 * Where money can go in or come from: ACTIVE ledgers whose group is of class asset, leaving out the parties themselves
 * (a customer is not a till). This is only a convenience filter: no rule forces a "cash or bank" ledger yet (CA-14), so
 * the database accepts any active ledger.
 */
export function cashOrBankChoices(ledgers: readonly LedgerRef[], groups: readonly GroupChoice[]): AccountChoice[] {
  const byId = new Map(groups.map((g) => [g.id, g]));
  return ledgers
    .filter((l) => l.isActive && l.partyKind === null && byId.get(l.groupId)?.nature === "asset")
    .sort(byName)
    .map((l) => ({ id: l.id, name: l.name, code: l.code, groupPath: byId.get(l.groupId)?.path ?? "" }));
}

/** Active ledgers that are not parties yet, for "mark an existing ledger as a party". */
export function unmarkedLedgerChoices(ledgers: readonly LedgerRef[], groups: readonly GroupChoice[]): AccountChoice[] {
  const byId = new Map(groups.map((g) => [g.id, g]));
  return ledgers
    .filter((l) => l.isActive && l.partyKind === null)
    .sort(byName)
    .map((l) => ({ id: l.id, name: l.name, code: l.code, groupPath: byId.get(l.groupId)?.path ?? "" }));
}

// ---------------------------------------------------------------------------------------------------------------------
// Dates (plain "YYYY-MM-DD" strings: no time zone surprises).
// ---------------------------------------------------------------------------------------------------------------------

/** Today's date in India as "YYYY-MM-DD". */
export function todayInIndia(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/** A real calendar date written "YYYY-MM-DD", between 2000 and 2100 (the database range). */
export function isRealDate(text: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= daysInMonth;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-04-15" -> "15 Apr 2026"; anything else is shown as given. */
export function readableDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  const month = m ? MONTHS[Number(m[2]) - 1] : undefined;
  return m && month ? `${Number(m[3])} ${month} ${m[1]}` : iso;
}

// ---------------------------------------------------------------------------------------------------------------------
// Replay protection for receive / pay (the engine returns the FIRST voucher for a repeated idempotency key without
// comparing what was asked; a different request under the same key must be refused, not silently merged).
// ---------------------------------------------------------------------------------------------------------------------

export interface StoredLine {
  ledgerId: string;
  debit: string;
  credit: string;
}

export interface StoredVoucher {
  type: string;
  date: string;
  lines: readonly StoredLine[];
}

export interface RequestedMovement {
  direction: MoneyDirection;
  partyLedgerId: string;
  cashOrBankLedgerId: string;
  /** Canonical amount, e.g. "5000.00". */
  amount: string;
  date: string;
}

/** Whether a stored voucher is exactly what a receive / pay request asks for (type, date, two lines, amounts, sides). */
export function matchesMovement(stored: StoredVoucher, wanted: RequestedMovement): boolean {
  if (stored.type !== VOUCHER_TYPE_OF[wanted.direction] || stored.date !== wanted.date || stored.lines.length !== 2) {
    return false;
  }
  const amount = Money.parse(wanted.amount);
  const sideOf = (ledgerId: string): { debit: Money; credit: Money } | null => {
    const line = stored.lines.find((l) => l.ledgerId.toLowerCase() === ledgerId.toLowerCase());
    return line ? { debit: Money.parse(line.debit), credit: Money.parse(line.credit) } : null;
  };
  const party = sideOf(wanted.partyLedgerId);
  const bank = sideOf(wanted.cashOrBankLedgerId);
  if (!party || !bank) return false;
  const [partyAmount, bankAmount] =
    wanted.direction === "receive"
      ? [party.credit, bank.debit] // a receipt: Dr cash/bank, Cr party
      : [party.debit, bank.credit]; // a payment: Dr party, Cr cash/bank
  const [partyOther, bankOther] =
    wanted.direction === "receive" ? [party.debit, bank.credit] : [party.credit, bank.debit];
  return partyAmount.eq(amount) && bankAmount.eq(amount) && partyOther.isZero() && bankOther.isZero();
}
