/**
 * Items and stock: shapes and pure helpers (no database, no server-only API, so they are unit-testable and usable by the
 * pages). Every quantity is a decimal STRING ("12.500") and every value a decimal string ("1234.50"); arithmetic goes
 * through `Quantity` and `Money` (BigInt), never a JavaScript number. The valuation rules (D-064) are PROVISIONAL and not
 * CA-verified: see docs/features/3b-items-and-stock.md. The database decides every cost; nothing here values stock.
 */
import { Money, Quantity, unitCost } from "@/lib/money";

export const MAX_ITEM_NAME_LENGTH = 100;
export const MAX_ITEM_CODE_LENGTH = 20;
export const MAX_UNIT_LENGTH = 10;
export const MAX_ADJUSTMENT_LINES = 100;
export const MAX_REASON_LENGTH = 200;
export const MAX_NARRATION_LENGTH = 500;
/** Rows of an item's stock ledger on one page, and in one CSV file (beyond this the person narrows the question). */
export const ITEM_LEDGER_PAGE_ROWS = 500;
export const ITEM_LEDGER_EXPORT_ROWS = 20_000;
export const MAX_ITEM_SEARCH_LENGTH = 100;

/** The code of an item: starts with a letter or digit, up to 20 letters, digits, dots, dashes, slashes, underscores. */
export const ITEM_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,19}$/;
/** A rate: zero or more, at most two decimals (the database re-checks). */
export const RATE_PATTERN = /^[0-9]{1,16}(\.[0-9]{1,2})?$/;
/** A total value of stock brought in: more than zero, at most two decimals. */
export const VALUE_PATTERN = RATE_PATTERN;

/** Units a person can pick with one click; any text of 1 to 10 characters is accepted. */
export const UNIT_SUGGESTIONS = ["pcs", "kg", "g", "ltr", "ml", "m", "box", "dozen", "pack", "set"] as const;

/**
 * The kinds of stock movement the database records. A credit note brings goods back (`sale_return`); a debit note sends goods
 * back to the supplier (`purchase_return`) (Phase 3d, D-068).
 */
export const MOVEMENT_TYPES = ["purchase", "sale", "adjustment", "reversal", "sale_return", "purchase_return"] as const;
export type MovementType = (typeof MOVEMENT_TYPES)[number];

export const MOVEMENT_LABELS: Readonly<Record<MovementType, string>> = {
  purchase: "Purchase",
  sale: "Sale",
  adjustment: "Adjustment",
  reversal: "Reversal",
  sale_return: "Sale return",
  purchase_return: "Purchase return",
};

export function isMovementType(value: unknown): value is MovementType {
  return typeof value === "string" && (MOVEMENT_TYPES as readonly string[]).includes(value);
}

/** The valuation method and the negative-stock choice, as stored in `company_policies` (D-061). */
export const VALUATION_LABELS = {
  weighted_average: "Weighted average",
  fifo: "First in, first out (FIFO)",
} as const;
export const NEGATIVE_STOCK_LABELS = {
  not_allowed: "Not allowed: a sale above the stock on hand is refused",
  allowed: "Allowed: the short quantity is costed at the last known unit cost",
} as const;

export interface ItemRow {
  id: string;
  name: string;
  code: string | null;
  unit: string;
  isActive: boolean;
  /** Default rates (decimal strings, two decimals); `null` = none set. */
  saleRate: string | null;
  purchaseRate: string | null;
  /** The quantity on hand and its value now; `null` for a person who may not see stock (it needs `vouchers.view`). */
  onHand: string | null;
  stockValue: string | null;
}

/** The text a person typed into the item search, tidied: spaces collapsed, control characters removed, length capped. */
export function cleanSearch(raw: unknown): string {
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (typeof first !== "string") return "";
  return first
    .replace(/\p{Cc}/gu, " ")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, MAX_ITEM_SEARCH_LENGTH);
}

/** Does `needle` (already cleaned) appear, ignoring case, in the item's name, code or unit? An empty needle matches. */
export function itemMatches(item: Pick<ItemRow, "name" | "code" | "unit">, needle: string): boolean {
  if (needle === "") return true;
  const wanted = needle.toLowerCase();
  return [item.name, item.code ?? "", item.unit].some((text) => text.toLowerCase().includes(wanted));
}

/** The items to list: those matching the search, hiding inactive ones unless asked. Order is kept. */
export function filterItems(items: readonly ItemRow[], options: { q: string; showInactive: boolean }): ItemRow[] {
  return items.filter((item) => (options.showInactive || item.isActive) && itemMatches(item, options.q));
}

/** Average cost of what is on hand ("100.00"), or `null` when nothing (or less than nothing) is on hand. Display only. */
export function averageCost(value: string, quantity: string): string | null {
  const q = Quantity.tryParse(quantity);
  const v = Money.tryParse(value);
  if (q === null || !v.ok) return null;
  return unitCost(v.value, q)?.toString() ?? null;
}

/** The exact difference "stock value minus ledger balance" and whether they agree; `null` when the ledger is not chosen. */
export function reconcile(
  stockValue: string,
  ledgerBalance: string | null,
): { difference: string; agrees: boolean } | null {
  if (ledgerBalance === null) return null;
  const stock = Money.tryParse(stockValue);
  const ledger = Money.tryParse(ledgerBalance);
  if (!stock.ok || !ledger.ok) return null;
  const difference = stock.value.sub(ledger.value);
  return { difference: difference.toString(), agrees: difference.isZero() };
}

/** The exact sum of decimal strings; strings that are not decimals are skipped (the database never produces one). */
export function sumValues(values: readonly string[]): string {
  const parsed: Money[] = [];
  for (const text of values) {
    const m = Money.tryParse(text);
    if (m.ok) parsed.push(m.value);
  }
  return Money.sum(parsed).toString();
}

/** One row of an item's stock ledger, in posting order. */
export interface LedgerMovement {
  /** The posting-order number (the order in which costs were fixed); not shown as a voucher number. */
  seq: string;
  date: string;
  type: MovementType;
  voucherId: string;
  voucherNumber: string | null;
  /** Where the voucher opens: an invoice or bill, a stock adjustment, a credit or debit note, or the plain voucher page (a reversal). */
  href: "invoice" | "adjustment" | "credit-note" | "debit-note" | "voucher";
  qtyIn: string;
  qtyOut: string;
  valueIn: string;
  valueOut: string;
  /** The quantity and value on hand right after this movement, in posting order. */
  runningQty: string;
  runningValue: string;
}

/** Where a movement's voucher opens. A reversal voucher has no invoice header, so it opens as a plain voucher. */
export function movementHref(voucherType: string, isReversal: boolean): LedgerMovement["href"] {
  if (isReversal) return "voucher";
  if (voucherType === "sales" || voucherType === "purchase") return "invoice";
  if (voucherType === "stock_adjustment") return "adjustment";
  if (voucherType === "credit_note") return "credit-note";
  if (voucherType === "debit_note") return "debit-note";
  return "voucher";
}

/** The page a movement's voucher opens at, below the company. */
export function movementPath(companyId: string, m: Pick<LedgerMovement, "href" | "voucherId">): string {
  const base = `/companies/${companyId}`;
  switch (m.href) {
    case "invoice":
      return `${base}/invoices/${m.voucherId}`;
    case "adjustment":
      return `${base}/stock/adjustments/${m.voucherId}`;
    case "credit-note":
      return `${base}/credit-notes/${m.voucherId}`;
    case "debit-note":
      return `${base}/debit-notes/${m.voucherId}`;
    default:
      return `${base}/vouchers/${m.voucherId}`;
  }
}

/** The state before the first listed movement, computed exactly from that movement's running figures. */
export function openingBefore(
  first: Pick<LedgerMovement, "qtyIn" | "qtyOut" | "valueIn" | "valueOut" | "runningQty" | "runningValue">,
): {
  qty: string;
  value: string;
} | null {
  const runQty = Quantity.tryParse(first.runningQty);
  const qIn = Quantity.tryParse(first.qtyIn);
  const qOut = Quantity.tryParse(first.qtyOut);
  const runValue = Money.tryParse(first.runningValue);
  const vIn = Money.tryParse(first.valueIn);
  const vOut = Money.tryParse(first.valueOut);
  if (runQty === null || qIn === null || qOut === null || !runValue.ok || !vIn.ok || !vOut.ok) return null;
  return {
    qty: runQty.sub(qIn).add(qOut).toString(),
    value: runValue.value.sub(vIn.value).add(vOut.value).toString(),
  };
}

/** The lines of a stock adjustment form while it is being edited (everything is text until it is checked). */
export interface AdjustmentLineDraft {
  itemId: string;
  direction: "in" | "out";
  quantity: string;
  value: string;
  reason: string;
}

export const EMPTY_ADJUSTMENT_LINE: AdjustmentLineDraft = {
  itemId: "",
  direction: "in",
  quantity: "",
  value: "",
  reason: "",
};

/** What a screen shows for a quantity: Indian digit grouping, trailing zeros dropped. Falls back to the raw text. */
export function showQuantity(text: string): string {
  return Quantity.tryParse(text)?.format() ?? text;
}

/** The state a stock form action returns to its form. */
export interface StockActionState {
  error: string | null;
  token?: string;
  message?: string | null;
  /** The id of the row an action created, when the page wants to link to it. */
  createdId?: string | null;
}

export const INITIAL_STOCK_STATE: StockActionState = { error: null };

/** The notices the stock pages show after an action (`?notice=...`). */
export const STOCK_NOTICES = ["saved", "posted", "discarded", "reversed", "replacement"] as const;
export type StockNotice = (typeof STOCK_NOTICES)[number];

export function isStockNotice(value: unknown): value is StockNotice {
  return typeof value === "string" && (STOCK_NOTICES as readonly string[]).includes(value);
}
