/**
 * Credit notes and debit notes: shapes, labels and the pure rules (no database, no server-only API: unit-testable and safe to
 * use from the browser through `@/components/notes/note-pure`). Phase 3d, D-068. STRUCTURE ONLY: not verified by a Chartered
 * Accountant, and no wording anywhere calls these notes compliant.
 *
 * A credit note (kind `credit_note`) reduces a posted SALES INVOICE; a debit note (kind `debit_note`) reduces a posted PURCHASE
 * BILL. Each is raised against exactly ONE original invoice, takes its party, ledgers, items, tax rates, HSN/SAC and GST snapshot
 * from the original lines, and carries only a quantity (goods) or an amount (an allowance) per original line. The database
 * (`app.save_credit_debit_note_draft`) is the authority; the checks here only give a person the right fixed message sooner.
 *
 * MONEY: every amount and quantity is a decimal STRING and every sum is `Money` / `Quantity` (BigInt): no JavaScript number
 * is ever used for either. Nothing here rounds anything.
 */
import { KG_MESSAGES } from "@/lib/kg-errors";
import { checkLine, Money, Quantity } from "@/lib/money";

// ---------------------------------------------------------------------------------------------------------------------
// Kinds and words
// ---------------------------------------------------------------------------------------------------------------------

export const NOTE_KINDS = ["credit_note", "debit_note"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

export function isNoteKind(value: unknown): value is NoteKind {
  return typeof value === "string" && (NOTE_KINDS as readonly string[]).includes(value);
}

/** The kind of the ORIGINAL document of each kind of note. */
export type OriginalKind = "sales" | "purchase";

export function originalKindOf(kind: NoteKind): OriginalKind {
  return kind === "credit_note" ? "sales" : "purchase";
}

export function noteKindOf(original: OriginalKind): NoteKind {
  return original === "sales" ? "credit_note" : "debit_note";
}

/** The route segment of each kind below a company (`/credit-notes`, `/debit-notes`). */
export const NOTE_SLUGS: Readonly<Record<NoteKind, "credit-notes" | "debit-notes">> = {
  credit_note: "credit-notes",
  debit_note: "debit-notes",
};

/** The kind a route segment names; `null` for anything else (an unknown segment is a 404, never a guess). */
export function noteKindOfSlug(slug: unknown): NoteKind | null {
  return slug === "credit-notes" ? "credit_note" : slug === "debit-notes" ? "debit_note" : null;
}

export interface NoteWords {
  /** "credit note" (lower case, for a sentence). */
  noun: string;
  /** "Credit note". */
  title: string;
  /** "Credit notes". */
  plural: string;
  /** "sales invoice" / "purchase bill". */
  original: string;
  /** "Sales invoice" / "Purchase bill". */
  originalTitle: string;
  /** "invoice" / "bill". */
  originalShort: string;
  /** "Customer" / "Supplier". */
  party: string;
  /** The route segment of the original ("invoices": both kinds open on the invoice pages). */
  originalSlug: "invoices";
}

export const NOTE_WORDS: Readonly<Record<NoteKind, NoteWords>> = {
  credit_note: {
    noun: "credit note",
    title: "Credit note",
    plural: "Credit notes",
    original: "sales invoice",
    originalTitle: "Sales invoice",
    originalShort: "invoice",
    party: "Customer",
    originalSlug: "invoices",
  },
  debit_note: {
    noun: "debit note",
    title: "Debit note",
    plural: "Debit notes",
    original: "purchase bill",
    originalTitle: "Purchase bill",
    originalShort: "bill",
    party: "Supplier",
    originalSlug: "invoices",
  },
};

/** "Credit note CN-4" or "Credit note draft" while it has no number. */
export function noteHeading(kind: NoteKind, number: string | null): string {
  return number ? `${NOTE_WORDS[kind].title} ${number}` : `${NOTE_WORDS[kind].title} draft`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Limits, the reason, the standing notes
// ---------------------------------------------------------------------------------------------------------------------

export const MAX_NOTE_LINES = 100;
export const MIN_REASON_LENGTH = 5;
export const MAX_REASON_LENGTH = 200;

/** The reason of a note: 5 to 200 characters, no control characters (the database CHECK says the same). */
export function reasonProblem(text: string): string | null {
  const trimmed = text.trim();
  const hasControl = /[\u0000-\u001f\u007f-\u009f]/.test(trimmed);
  return trimmed.length >= MIN_REASON_LENGTH && trimmed.length <= MAX_REASON_LENGTH && !hasControl
    ? null
    : KG_MESSAGES.kg_note_reason_required;
}

/** Said on the screen wherever a debit note could be raised for stocked goods: only a return by quantity is supported. */
export const SUPPLIER_PRICE_REDUCTION_NOTE =
  "A supplier price reduction on stocked goods is not supported yet. Send the goods back by quantity instead.";

/** The standing note: what these notes are and are not (never "compliant"). */
export const NOTE_STRUCTURE_NOTE =
  "Credit and debit notes follow working rules that your Chartered Accountant has not verified: how the tax and the round-off of a note are worked out, and the value of goods that come back or go back. Check them before you rely on a figure.";

/** Said under a credit note that returns goods: what happens to stock. */
export const CREDIT_NOTE_STOCK_NOTE =
  "Goods returned by quantity come back into stock at the cost they left it, in proportion to the quantity returned. An allowance (an amount only) changes no stock.";

/** Said under a debit note that returns goods: what happens to stock. */
export const DEBIT_NOTE_STOCK_NOTE =
  "Goods sent back by quantity leave stock at the price on the original bill. A debit note by amount is not available for stocked goods.";

/** Which message a page shows after an action sent the person here (fixed words only, never text from the URL). */
export const NOTE_NOTICES = ["saved", "posted", "reversed", "replacement", "discarded"] as const;
export type NoteNotice = (typeof NOTE_NOTICES)[number];

export function isNoteNotice(value: unknown): value is NoteNotice {
  return typeof value === "string" && (NOTE_NOTICES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------------------------------------------------
// The original's lines and what is left of them
// ---------------------------------------------------------------------------------------------------------------------

export const NOTE_MODES = ["quantity", "amount"] as const;
export type NoteMode = (typeof NOTE_MODES)[number];

export function isNoteMode(value: unknown): value is NoteMode {
  return typeof value === "string" && (NOTE_MODES as readonly string[]).includes(value);
}

export const NOTE_MODE_LABELS: Readonly<Record<NoteMode, string>> = {
  quantity: "Goods (by quantity)",
  amount: "Allowance (by amount)",
};

/**
 * One line of the ORIGINAL invoice or bill as the note form needs it, with what the live notes already use of it. Decimal STRINGS:
 * `quantity` has three decimals, the amounts two. `usedQuantity` and `usedAmount` count only notes that are posted and not
 * reversed (the same notion the database cap uses); the note being edited is left out of them.
 */
export interface NoteSourceLine {
  lineNo: number;
  description: string;
  itemId: string | null;
  itemName: string | null;
  itemUnit: string | null;
  quantity: string;
  rate: string;
  amount: string;
  ledgerName: string;
  /** The tax rate and the HSN/SAC of the original line (copied onto the note line by the database). */
  taxRateId: string | null;
  taxRatePercent: string | null;
  hsnSac: string | null;
  usedQuantity: string;
  usedAmount: string;
}

/** The quantity of the original line not yet used by a live note ("0.000" when it has no item or is used up). */
export function remainingQuantity(line: Pick<NoteSourceLine, "itemId" | "quantity" | "usedQuantity">): string {
  if (line.itemId === null) return "0.000";
  const original = Quantity.tryParse(line.quantity);
  const used = Quantity.tryParse(line.usedQuantity);
  if (original === null || used === null) return "0.000";
  const left = original.sub(used);
  return left.isPositive() ? left.toString() : "0.000";
}

/** The amount of the original line not yet used by a live note (never negative). */
export function remainingAmount(line: Pick<NoteSourceLine, "amount" | "usedAmount">): string {
  const original = Money.tryParse(line.amount);
  const used = Money.tryParse(line.usedAmount);
  if (!original.ok || !used.ok) return "0.00";
  const left = original.value.sub(used.value);
  return left.isPositive() ? left.toString() : "0.00";
}

/**
 * The ways a note can use an original line: goods by quantity (an item line with quantity left) and an allowance by amount
 * (any line with amount left). A debit note cannot be raised by amount for a stocked line (no value-only stock movement exists).
 */
export function modesOf(kind: NoteKind, line: NoteSourceLine): NoteMode[] {
  const modes: NoteMode[] = [];
  // `remainingQuantity` and `remainingAmount` always return well-formed decimal text.
  if (line.itemId !== null && Quantity.parse(remainingQuantity(line)).isPositive()) modes.push("quantity");
  const stocked = line.itemId !== null;
  if (!(kind === "debit_note" && stocked) && Money.parse(remainingAmount(line)).isPositive()) modes.push("amount");
  return modes;
}

/** True when the original line is used up (nothing more can be raised against it, by any mode). */
export function isUsedUp(kind: NoteKind, line: NoteSourceLine): boolean {
  return modesOf(kind, line).length === 0;
}

/** What the person typed on one line of a note form: all text. */
export interface NoteLineDraft {
  /** The original line this line is raised against. */
  originalLineNo: number;
  mode: NoteMode;
  /** Goods: the quantity returned ("1.500"). */
  quantity: string;
  /** Allowance: the amount ("50.00"). */
  amount: string;
}

/** What goes to the server for one line: only the field of its mode. */
export interface WireNoteLine {
  originalLineNo: number;
  mode: NoteMode;
  quantity?: string;
  amount?: string;
}

const QUANTITY_FORMAT = /^[0-9]{1,12}(\.[0-9]{1,3})?$/;
const AMOUNT_FORMAT = /^[0-9]{1,16}(\.[0-9]{1,2})?$/;

/** A blank row: nothing typed in the field of its mode. */
export function isBlankNoteLine(line: NoteLineDraft): boolean {
  return (line.mode === "quantity" ? line.quantity : line.amount).trim() === "";
}

/**
 * The fixed message for one typed line, or `null` when it is fine as far as the browser can tell. The checks: the text is a
 * well-formed quantity or amount; goods are exact to the paisa at the ORIGINAL rate (an amount that would need more decimals is
 * refused, never rounded); a quantity or an amount above what is left of the original line is refused. The database repeats every
 * check under a lock on the original.
 */
export function lineProblem(kind: NoteKind, source: NoteSourceLine, line: NoteLineDraft): string | null {
  if (line.mode === "quantity") {
    const text = line.quantity.trim();
    if (source.itemId === null) return KG_MESSAGES.kg_note_lines_invalid;
    if (!QUANTITY_FORMAT.test(text)) return KG_MESSAGES.kg_invalid_quantity;
    const quantity = Quantity.tryParse(text);
    if (quantity === null || !quantity.isPositive()) return KG_MESSAGES.kg_invalid_quantity;
    const checked = checkLine(text, source.rate);
    if (!checked.ok) {
      return checked.problem === "inexact"
        ? KG_MESSAGES.kg_line_amount_inexact
        : checked.problem === "zero"
          ? KG_MESSAGES.kg_line_amount_zero
          : KG_MESSAGES.kg_invalid_amount;
    }
    if (quantity.gt(Quantity.parse(remainingQuantity(source)))) return KG_MESSAGES.kg_note_exceeds_original;
    // The amount of these goods must also fit in what is left of the line's amount.
    if (checked.amount.gt(Money.parse(remainingAmount(source)))) return KG_MESSAGES.kg_note_exceeds_original;
    return null;
  }
  const text = line.amount.trim();
  if (kind === "debit_note" && source.itemId !== null) return KG_MESSAGES.kg_note_amount_on_stock_line;
  if (!AMOUNT_FORMAT.test(text)) return KG_MESSAGES.kg_invalid_amount;
  const amount = Money.tryParse(text);
  if (!amount.ok || !amount.value.isPositive()) return KG_MESSAGES.kg_line_amount_zero;
  if (amount.value.gt(Money.parse(remainingAmount(source)))) return KG_MESSAGES.kg_note_exceeds_original;
  return null;
}

/** The exact amount of a typed line (goods: quantity x the original rate; an allowance: the amount), or `null` if it has a problem. */
export function lineAmountOf(source: NoteSourceLine, line: NoteLineDraft): Money | null {
  if (line.mode === "amount") {
    const parsed = Money.tryParse(line.amount.trim());
    return parsed.ok && AMOUNT_FORMAT.test(line.amount.trim()) ? parsed.value : null;
  }
  const text = line.quantity.trim();
  if (!QUANTITY_FORMAT.test(text)) return null;
  const checked = checkLine(text, source.rate);
  return checked.ok ? checked.amount : null;
}

/** The lines as the server action reads them: blanks dropped, text trimmed, only the field of the mode. */
export function toWireLines(lines: readonly NoteLineDraft[]): WireNoteLine[] {
  return lines
    .filter((l) => !isBlankNoteLine(l))
    .map((l) =>
      l.mode === "quantity"
        ? { originalLineNo: l.originalLineNo, mode: "quantity" as const, quantity: l.quantity.trim() }
        : { originalLineNo: l.originalLineNo, mode: "amount" as const, amount: l.amount.trim() },
    );
}

// ---------------------------------------------------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------------------------------------------------

export const NOTE_LIST_STATUSES = ["draft", "posted", "discarded"] as const;
export const NOTE_SORTS = ["date", "number", "total"] as const;
export type NoteSort = (typeof NOTE_SORTS)[number];
export const NOTE_SORT_DIRECTIONS = ["asc", "desc"] as const;
export type NoteSortDirection = (typeof NOTE_SORT_DIRECTIONS)[number];
export const NOTE_PAGE_SIZES = [10, 25, 50, 100] as const;
export const DEFAULT_NOTE_PAGE_SIZE = 50;
export const MAX_NOTE_SEARCH_LENGTH = 100;
