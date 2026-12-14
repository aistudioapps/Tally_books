import {
  isBlankNoteLine,
  lineAmountOf,
  lineProblem,
  remainingAmount,
  type NoteKind,
  type NoteLineDraft,
  type NoteMode,
  type NoteSourceLine,
} from "@/components/notes/note-pure";
import { KG_MESSAGES } from "@/lib/kg-errors";
import { Money, type TaxRounding } from "@/lib/money";
import {
  canonicalDecimal,
  computeInvoiceTotals,
  showQuantity,
  type GstContext,
  type InvoiceLineState,
  type InvoiceTotals,
} from "../invoices/invoice-model";

/*
 * The pure part of the credit / debit note entry form: what is typed against each line of the ORIGINAL invoice or bill, the
 * problems of it (the same fixed messages the database uses), the live totals and what goes to the server. No server API, no
 * database. MONEY: decimal STRINGS and `Money` / `Quantity` (BigInt) only; nothing here is a JavaScript number, and nothing
 * is rounded except the final total (CA-12), by the same `computeInvoiceTotals` the invoice form uses. STRUCTURE ONLY: the
 * database is the authority and repeats every check under a lock on the original.
 */

/** What is typed against one original line: a quantity of goods and / or an amount (an allowance). Text. */
export interface NoteRowState {
  quantity: string;
  amount: string;
}

/** The typed rows by the ORIGINAL line number. */
export type NoteRows = Readonly<Record<number, NoteRowState>>;

export const EMPTY_ROW: NoteRowState = { quantity: "", amount: "" };

/** A saved line of a draft note as the form shows it again. */
export interface SavedNoteLine {
  originalLineNo: number;
  mode: NoteMode;
  quantity: string | null;
  amount: string;
}

/** The typed rows of a saved draft (an empty set for a new note). A quantity is shown without trailing zeros ("2.5"). */
export function rowsFromSaved(saved: readonly SavedNoteLine[]): NoteRows {
  const rows: Record<number, NoteRowState> = {};
  for (const line of saved) {
    const row = rows[line.originalLineNo] ?? { ...EMPTY_ROW };
    rows[line.originalLineNo] =
      line.mode === "quantity"
        ? { ...row, quantity: showQuantity(line.quantity ?? "") }
        : { ...row, amount: line.amount };
  }
  return rows;
}

const rowOf = (rows: NoteRows, lineNo: number): NoteRowState => rows[lineNo] ?? EMPTY_ROW;

/** Two drafts for every original line, one for each way of using it (goods, allowance): typed text made canonical. */
export function draftsOf(sources: readonly NoteSourceLine[], rows: NoteRows): NoteLineDraft[] {
  return sources.flatMap((s): NoteLineDraft[] => {
    const row = rowOf(rows, s.lineNo);
    return [
      { originalLineNo: s.lineNo, mode: "quantity", quantity: canonicalDecimal(row.quantity), amount: "" },
      { originalLineNo: s.lineNo, mode: "amount", quantity: "", amount: canonicalDecimal(row.amount) },
    ];
  });
}

export interface RowProblems {
  quantity: string | null;
  amount: string | null;
}

/**
 * The fixed message for each typed field of one original line, or `null`. Each way of using the line is checked on its own with
 * `lineProblem` (the same function the module publishes); when both are typed and each is fine, together they must still fit in
 * what is left of the line's amount.
 */
export function rowProblems(kind: NoteKind, source: NoteSourceLine, row: NoteRowState): RowProblems {
  const goods: NoteLineDraft = {
    originalLineNo: source.lineNo,
    mode: "quantity",
    quantity: canonicalDecimal(row.quantity),
    amount: "",
  };
  const allowance: NoteLineDraft = {
    originalLineNo: source.lineNo,
    mode: "amount",
    quantity: "",
    amount: canonicalDecimal(row.amount),
  };
  const goodsTyped = !isBlankNoteLine(goods);
  const allowanceTyped = !isBlankNoteLine(allowance);
  const quantity = goodsTyped ? lineProblem(kind, source, goods) : null;
  let amount = allowanceTyped ? lineProblem(kind, source, allowance) : null;
  if (goodsTyped && allowanceTyped && quantity === null && amount === null) {
    const g = lineAmountOf(source, goods);
    const a = lineAmountOf(source, allowance);
    if (g && a) {
      try {
        if (Money.sum([g, a]).gt(Money.parse(remainingAmount(source)))) amount = KG_MESSAGES.kg_note_exceeds_original;
      } catch {
        amount = KG_MESSAGES.kg_invalid_amount;
      }
    }
  }
  return { quantity, amount };
}

/** The exact amount of an original line as typed so far (goods plus allowance), or `null` when nothing is typed or it has a problem. */
export function rowAmount(source: NoteSourceLine, row: NoteRowState): Money | null {
  const drafts = draftsOf([source], { [source.lineNo]: row }).filter((d) => !isBlankNoteLine(d));
  if (drafts.length === 0) return null;
  const amounts: Money[] = [];
  for (const d of drafts) {
    const amount = lineAmountOf(source, d);
    if (amount === null) return null;
    amounts.push(amount);
  }
  try {
    return Money.sum(amounts);
  } catch {
    return null;
  }
}

/** What the live tax summary needs, from the original's saved GST snapshot (the note never chooses it again). */
export interface NoteGstSnapshot {
  taxRounding: TaxRounding;
  place: string;
  interstate: boolean;
  rates: readonly { id: string; ratePercent: string }[];
}

export function gstContextOf(gst: NoteGstSnapshot | null): GstContext | null {
  return gst
    ? {
        rateById: new Map(gst.rates.map((r) => [r.id, r.ratePercent])),
        rounding: gst.taxRounding,
        interstate: gst.interstate,
      }
    : null;
}

export interface NotePreview {
  totals: InvoiceTotals;
  /** Some typed field has a problem (the totals then say "not ready"). */
  hasProblem: boolean;
  /** The number of original lines something is typed against. */
  usedLines: number;
}

/**
 * The exact subtotal, tax, round-off and whole-rupee total of what is typed, by the same exact rule the invoice form and the
 * database apply (a goods line is the quantity x the ORIGINAL rate, an allowance is the amount itself; the tax is worked out
 * from the rate the original line carried, under the original's rounding option; only the total is rounded, CA-12).
 */
export function previewOf(
  kind: NoteKind,
  sources: readonly NoteSourceLine[],
  rows: NoteRows,
  gst: NoteGstSnapshot | null,
): NotePreview {
  const lines: InvoiceLineState[] = [];
  let hasProblem = false;
  let usedLines = 0;
  for (const s of sources) {
    const row = rowOf(rows, s.lineNo);
    const problems = rowProblems(kind, s, row);
    if (problems.quantity !== null || problems.amount !== null) hasProblem = true;
    const drafts = draftsOf([s], { [s.lineNo]: row }).filter((d) => !isBlankNoteLine(d));
    if (drafts.length > 0) usedLines += 1;
    for (const d of drafts) {
      lines.push({
        key: `${s.lineNo}-${d.mode}`,
        description: s.description,
        quantity: d.mode === "quantity" ? d.quantity : "1",
        rate: d.mode === "quantity" ? s.rate : d.amount,
        ledgerId: "",
        ledgerLabel: "",
        taxRateId: s.taxRateId ?? "",
        taxRatePercent: s.taxRatePercent ?? "",
      });
    }
  }
  const totals = computeInvoiceTotals(lines, gstContextOf(gst));
  const blocked =
    hasProblem && totals.preview.blocker === null
      ? { ...totals, preview: { ...totals.preview, blocker: "line_problem" as const } }
      : totals;
  return { totals: blocked, hasProblem, usedLines };
}

/** The sentence under the totals when nothing can be saved yet (what the note still needs). */
export function noteBlockerText(preview: NotePreview): string {
  if (preview.usedLines === 0) return "Enter a quantity or an amount against at least one line.";
  if (preview.hasProblem) return "Fix the lines marked above before saving.";
  return "";
}
