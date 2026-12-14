import { Money, Quantity } from "@/lib/money";
import { canonicalDecimal } from "../../invoices/invoice-model";

/**
 * Plain, client-safe helpers for the stock adjustment form. Quantities and values are decimal STRINGS: a quantity is checked
 * with the exact `Quantity` type (at most three decimals, never rounded) and a value with the exact `Money` type (at most two
 * decimals); no number is ever computed here. The database stays the authority and re-checks every line.
 */

/** One row of the form as the person is editing it (everything is text until it is checked). */
export interface AdjustmentLineState {
  /** A stable identity for React and for moving focus; never sent to the server. */
  key: string;
  itemId: string;
  /** Shown when `itemId` is not among the active items (an item deactivated after the draft was saved). */
  itemLabel: string;
  direction: "in" | "out";
  quantity: string;
  /** The TOTAL value of an "in" line; empty on an "out" line. */
  value: string;
  reason: string;
}

export const INITIAL_ADJUSTMENT_ROWS = 2;

export function emptyAdjustmentLine(key: string): AdjustmentLineState {
  return { key, itemId: "", itemLabel: "", direction: "in", quantity: "", value: "", reason: "" };
}

/** At least `minimum` rows; keys continue the sequence. */
export function padAdjustmentRows(
  lines: readonly AdjustmentLineState[],
  minimum = INITIAL_ADJUSTMENT_ROWS,
): AdjustmentLineState[] {
  const rows = [...lines];
  while (rows.length < minimum) rows.push(emptyAdjustmentLine(`line-${rows.length}`));
  return rows;
}

/** A row nobody has started. */
export function isBlankAdjustmentLine(line: AdjustmentLineState): boolean {
  return line.itemId === "" && line.quantity.trim() === "" && line.value.trim() === "" && line.reason.trim() === "";
}

/** A saved line as the server returns it for editing: the quantity without its trailing zeros, the value as stored. */
export function adjustmentLineFromSaved(
  key: string,
  saved: {
    itemId: string;
    itemName: string;
    direction: "in" | "out";
    quantity: string;
    value: string | null;
    reason: string | null;
  },
): AdjustmentLineState {
  return {
    key,
    itemId: saved.itemId,
    itemLabel: saved.itemName,
    direction: saved.direction,
    quantity: /^\d+\.\d+$/.test(saved.quantity) ? saved.quantity.replace(/\.?0+$/, "") : saved.quantity,
    value: saved.direction === "in" ? (saved.value ?? "") : "",
    reason: saved.reason ?? "",
  };
}

/** A line as the server action reads it. */
export interface WireAdjustmentLine {
  itemId: string;
  direction: "in" | "out";
  quantity: string;
  value: string;
  reason: string;
}

export interface AdjustmentProblem {
  /** The row position the person sees (1-based). */
  row: number;
  message: string;
}

const VALUE = /^[0-9]{1,16}(\.[0-9]{1,2})?$/;

/** The problems of one started row, in words ("Line 2: ..."). */
export function adjustmentLineProblems(line: AdjustmentLineState, row: number): string[] {
  const found: string[] = [];
  if (line.itemId === "") found.push("Choose an item from the list.");
  const quantity = Quantity.tryParse(canonicalDecimal(line.quantity));
  if (quantity === null || !quantity.isPositive()) {
    found.push("Enter a quantity greater than zero, with at most three decimals.");
  }
  const value = canonicalDecimal(line.value);
  if (line.direction === "in") {
    if (!VALUE.test(value) || !Money.parse(value).isPositive()) {
      found.push("Enter the total value of the quantity brought in: more than zero, at most two decimals.");
    }
  } else if (value !== "") {
    found.push("Leave the value empty: stock taken out is valued by your company's method when it is posted.");
  }
  return found.map((message) => `Line ${row}: ${message}`);
}

/** Turns the form into what is saved: blank rows are dropped, every other row must be complete and exact. */
export function prepareAdjustmentLines(lines: readonly AdjustmentLineState[]): {
  lines: WireAdjustmentLine[];
  problems: AdjustmentProblem[];
} {
  const wire: WireAdjustmentLine[] = [];
  const problems: AdjustmentProblem[] = [];
  lines.forEach((line, index) => {
    if (isBlankAdjustmentLine(line)) return;
    const row = index + 1;
    const found = adjustmentLineProblems(line, row);
    if (found.length > 0) {
      for (const message of found) problems.push({ row, message });
      return;
    }
    wire.push({
      itemId: line.itemId,
      direction: line.direction,
      quantity: canonicalDecimal(line.quantity),
      value: line.direction === "in" ? canonicalDecimal(line.value) : "",
      reason: line.reason.trim(),
    });
  });
  if (wire.length === 0 && problems.length === 0) problems.push({ row: 1, message: "Add at least one line." });
  return { lines: wire, problems };
}
