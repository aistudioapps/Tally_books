import { describe, expect, it } from "vitest";
import { KG_MESSAGES } from "@/lib/kg-errors";
import {
  CREDIT_NOTE_STOCK_NOTE,
  DEBIT_NOTE_STOCK_NOTE,
  isBlankNoteLine,
  isNoteKind,
  isNoteMode,
  isNoteNotice,
  isUsedUp,
  lineAmountOf,
  lineProblem,
  modesOf,
  noteHeading,
  noteKindOf,
  noteKindOfSlug,
  NOTE_KINDS,
  NOTE_MODES,
  NOTE_NOTICES,
  NOTE_SLUGS,
  NOTE_STRUCTURE_NOTE,
  NOTE_WORDS,
  originalKindOf,
  reasonProblem,
  remainingAmount,
  remainingQuantity,
  SUPPLIER_PRICE_REDUCTION_NOTE,
  toWireLines,
  type NoteLineDraft,
  type NoteSourceLine,
} from "./model";

/** An item line of the original: 10 pieces at 33.50 = 335.00, of which `used` pieces are already taken by live notes. */
const goods = (over: Partial<NoteSourceLine> = {}): NoteSourceLine => ({
  lineNo: 1,
  description: "Widget",
  itemId: "11111111-1111-4111-8111-111111111111",
  itemName: "Widget",
  itemUnit: "pcs",
  quantity: "10.000",
  rate: "33.50",
  amount: "335.00",
  ledgerName: "Sales",
  taxRateId: null,
  taxRatePercent: null,
  hsnSac: null,
  usedQuantity: "0.000",
  usedAmount: "0.00",
  ...over,
});

/** A plain line of the original (a service: no item, so no quantity mode). */
const service = (over: Partial<NoteSourceLine> = {}): NoteSourceLine =>
  goods({ itemId: null, itemName: null, itemUnit: null, quantity: "1.000", rate: "500.00", amount: "500.00", ...over });

const draft = (over: Partial<NoteLineDraft> = {}): NoteLineDraft => ({
  originalLineNo: 1,
  mode: "quantity",
  quantity: "",
  amount: "",
  ...over,
});

describe("kinds, slugs and words", () => {
  it("knows exactly two kinds, each tied to one kind of original", () => {
    expect([...NOTE_KINDS]).toEqual(["credit_note", "debit_note"]);
    expect(originalKindOf("credit_note")).toBe("sales");
    expect(originalKindOf("debit_note")).toBe("purchase");
    expect(noteKindOf("sales")).toBe("credit_note");
    expect(noteKindOf("purchase")).toBe("debit_note");
    for (const kind of NOTE_KINDS) {
      expect(isNoteKind(kind)).toBe(true);
      expect(noteKindOf(originalKindOf(kind))).toBe(kind);
    }
    for (const bad of ["credit-note", "Credit_note", "sales", "", null, undefined, 3])
      expect(isNoteKind(bad)).toBe(false);
  });

  it("names the route segments and refuses any other", () => {
    expect(NOTE_SLUGS).toEqual({ credit_note: "credit-notes", debit_note: "debit-notes" });
    expect(noteKindOfSlug("credit-notes")).toBe("credit_note");
    expect(noteKindOfSlug("debit-notes")).toBe("debit_note");
    for (const bad of ["credit_note", "invoices", "", "Credit-Notes", null, undefined, ["credit-notes"]]) {
      expect(noteKindOfSlug(bad)).toBeNull();
    }
  });

  it("has plain words for both kinds and a heading with or without a number", () => {
    expect(NOTE_WORDS.credit_note).toMatchObject({
      title: "Credit note",
      original: "sales invoice",
      party: "Customer",
    });
    expect(NOTE_WORDS.debit_note).toMatchObject({ title: "Debit note", original: "purchase bill", party: "Supplier" });
    expect(noteHeading("credit_note", "CN-4")).toBe("Credit note CN-4");
    expect(noteHeading("debit_note", null)).toBe("Debit note draft");
  });

  it("says what the notes are: structure only, never compliant", () => {
    expect(NOTE_STRUCTURE_NOTE).toMatch(/not verified/i);
    for (const text of [NOTE_STRUCTURE_NOTE, CREDIT_NOTE_STOCK_NOTE, DEBIT_NOTE_STOCK_NOTE]) {
      expect(text.toLowerCase()).not.toContain("compliant");
    }
    expect(SUPPLIER_PRICE_REDUCTION_NOTE).toBe(KG_MESSAGES.kg_note_amount_on_stock_line);
    expect(SUPPLIER_PRICE_REDUCTION_NOTE).toContain("not supported yet");
  });

  it("knows its fixed notices and modes", () => {
    for (const n of NOTE_NOTICES) expect(isNoteNotice(n)).toBe(true);
    for (const bad of ["<script>", "", "kg_forbidden", null, undefined]) expect(isNoteNotice(bad)).toBe(false);
    expect([...NOTE_MODES]).toEqual(["quantity", "amount"]);
    for (const bad of ["Quantity", "price", "", null]) expect(isNoteMode(bad)).toBe(false);
  });
});

describe("the reason (5 to 200 characters)", () => {
  it("accepts 5 to 200 characters and refuses the rest, with the fixed message", () => {
    expect(reasonProblem("Goods returned")).toBeNull();
    expect(reasonProblem("12345")).toBeNull();
    expect(reasonProblem("x".repeat(200))).toBeNull();
    for (const bad of ["", "1234", "    abc   ", "x".repeat(201), "line\nbreak here", "bell\u0007here ok"]) {
      expect(reasonProblem(bad)).toBe(KG_MESSAGES.kg_note_reason_required);
    }
  });
});

describe("what is left of an original line", () => {
  it("subtracts the live notes exactly, never below zero", () => {
    expect(remainingQuantity(goods({ usedQuantity: "3.250" }))).toBe("6.750");
    expect(remainingAmount(goods({ usedAmount: "108.88" }))).toBe("226.12");
    expect(remainingQuantity(goods({ usedQuantity: "10.000" }))).toBe("0.000");
    expect(remainingQuantity(goods({ usedQuantity: "12.000" }))).toBe("0.000");
    expect(remainingAmount(goods({ usedAmount: "400.00" }))).toBe("0.00");
    expect(remainingQuantity(service())).toBe("0.000");
    expect(remainingQuantity(goods({ quantity: "x" }))).toBe("0.000");
    expect(remainingAmount(goods({ amount: "x" }))).toBe("0.00");
  });

  it("offers goods by quantity for an item line and an allowance for any line, as long as something is left", () => {
    expect(modesOf("credit_note", goods())).toEqual(["quantity", "amount"]);
    expect(modesOf("credit_note", service())).toEqual(["amount"]);
    expect(modesOf("credit_note", goods({ usedQuantity: "10.000", usedAmount: "335.00" }))).toEqual([]);
    // the amount is used up by an allowance, but the quantity is not: only the amount mode disappears
    expect(modesOf("credit_note", goods({ usedAmount: "335.00" }))).toEqual(["quantity"]);
    expect(isUsedUp("credit_note", goods({ usedQuantity: "10.000", usedAmount: "335.00" }))).toBe(true);
    expect(isUsedUp("credit_note", goods())).toBe(false);
  });

  it("does not offer a debit note by amount for stocked goods (a supplier price reduction), only by quantity", () => {
    expect(modesOf("debit_note", goods())).toEqual(["quantity"]);
    expect(modesOf("debit_note", service())).toEqual(["amount"]);
    expect(modesOf("debit_note", goods({ usedQuantity: "10.000" }))).toEqual([]);
  });
});

describe("checking one typed line against its original", () => {
  it("accepts goods up to what is left, at the original rate", () => {
    expect(lineProblem("credit_note", goods(), draft({ quantity: "4" }))).toBeNull();
    expect(lineProblem("credit_note", goods(), draft({ quantity: "10" }))).toBeNull();
    expect(lineProblem("credit_note", goods(), draft({ quantity: "0.5" }))).toBeNull(); // 0.5 x 33.50 = 16.75
    expect(lineAmountOf(goods(), draft({ quantity: "0.5" }))?.toString()).toBe("16.75");
    expect(lineAmountOf(goods(), draft({ quantity: "4" }))?.toString()).toBe("134.00");
  });

  it("refuses a quantity that is malformed, zero, above what is left, or not exact to the paisa", () => {
    expect(lineProblem("credit_note", goods(), draft({ quantity: "" }))).toBe(KG_MESSAGES.kg_invalid_quantity);
    expect(lineProblem("credit_note", goods(), draft({ quantity: "abc" }))).toBe(KG_MESSAGES.kg_invalid_quantity);
    expect(lineProblem("credit_note", goods(), draft({ quantity: "0" }))).toBe(KG_MESSAGES.kg_invalid_quantity);
    expect(lineProblem("credit_note", goods(), draft({ quantity: "-1" }))).toBe(KG_MESSAGES.kg_invalid_quantity);
    expect(lineProblem("credit_note", goods(), draft({ quantity: "1.2345" }))).toBe(KG_MESSAGES.kg_invalid_quantity);
    expect(lineProblem("credit_note", goods(), draft({ quantity: "11" }))).toBe(KG_MESSAGES.kg_note_exceeds_original);
    expect(lineProblem("credit_note", goods({ usedQuantity: "8.000" }), draft({ quantity: "3" }))).toBe(
      KG_MESSAGES.kg_note_exceeds_original,
    );
    // the exact-amount check comes first, as in the database: 10.001 x 33.50 needs more than two decimals
    expect(lineProblem("credit_note", goods(), draft({ quantity: "10.001" }))).toBe(KG_MESSAGES.kg_line_amount_inexact);
    // 33.50 x 0.001 = 0.0335: more than two decimals, refused and never rounded
    expect(lineProblem("credit_note", goods(), draft({ quantity: "0.001" }))).toBe(KG_MESSAGES.kg_line_amount_inexact);
    expect(lineAmountOf(goods(), draft({ quantity: "0.001" }))).toBeNull();
  });

  it("refuses goods for a line without an item", () => {
    expect(lineProblem("credit_note", service(), draft({ quantity: "1" }))).toBe(KG_MESSAGES.kg_note_lines_invalid);
  });

  it("accepts an allowance up to the amount left, and refuses a malformed, zero or too large one", () => {
    const a = (amount: string) => draft({ mode: "amount", amount });
    expect(lineProblem("credit_note", goods(), a("50.00"))).toBeNull();
    expect(lineProblem("credit_note", goods(), a("335"))).toBeNull();
    expect(lineProblem("credit_note", service(), a("0.01"))).toBeNull();
    expect(lineProblem("credit_note", goods(), a("335.01"))).toBe(KG_MESSAGES.kg_note_exceeds_original);
    expect(lineProblem("credit_note", goods({ usedAmount: "100.00" }), a("235.01"))).toBe(
      KG_MESSAGES.kg_note_exceeds_original,
    );
    expect(lineProblem("credit_note", goods(), a("0"))).toBe(KG_MESSAGES.kg_line_amount_zero);
    expect(lineProblem("credit_note", goods(), a("0.00"))).toBe(KG_MESSAGES.kg_line_amount_zero);
    expect(lineProblem("credit_note", goods(), a("1.234"))).toBe(KG_MESSAGES.kg_invalid_amount);
    expect(lineProblem("credit_note", goods(), a("-5"))).toBe(KG_MESSAGES.kg_invalid_amount);
    expect(lineProblem("credit_note", goods(), a(""))).toBe(KG_MESSAGES.kg_invalid_amount);
    expect(lineAmountOf(goods(), a("50.5"))?.toString()).toBe("50.50");
    expect(lineAmountOf(goods(), a("1.234"))).toBeNull();
  });

  it("refuses a debit note by amount for stocked goods, in the words of the screen", () => {
    const a = draft({ mode: "amount", amount: "10.00" });
    expect(lineProblem("debit_note", goods(), a)).toBe(KG_MESSAGES.kg_note_amount_on_stock_line);
    expect(lineProblem("debit_note", service(), a)).toBeNull();
    expect(lineProblem("debit_note", goods(), draft({ quantity: "2" }))).toBeNull();
  });

  it("counts the amount of goods against what is left of the amount as well", () => {
    // 4 pieces are left by quantity, but an earlier allowance used so much of the amount that 4 x 33.50 = 134.00 no longer fits
    const line = goods({ usedQuantity: "6.000", usedAmount: "300.00" });
    expect(lineProblem("credit_note", line, draft({ quantity: "1" }))).toBeNull(); // 33.50 <= 35.00
    expect(lineProblem("credit_note", line, draft({ quantity: "2" }))).toBe(KG_MESSAGES.kg_note_exceeds_original);
  });
});

describe("what is sent to the server", () => {
  it("drops blank rows and sends only the field of each mode, trimmed", () => {
    const rows: NoteLineDraft[] = [
      draft({ originalLineNo: 1, quantity: " 2.5 ", amount: "ignored" }),
      draft({ originalLineNo: 2, quantity: "" }),
      draft({ originalLineNo: 3, mode: "amount", amount: " 40.00 ", quantity: "ignored" }),
      draft({ originalLineNo: 4, mode: "amount", amount: "  " }),
    ];
    expect(rows.map(isBlankNoteLine)).toEqual([false, true, false, true]);
    expect(toWireLines(rows)).toEqual([
      { originalLineNo: 1, mode: "quantity", quantity: "2.5" },
      { originalLineNo: 3, mode: "amount", amount: "40.00" },
    ]);
  });
});
