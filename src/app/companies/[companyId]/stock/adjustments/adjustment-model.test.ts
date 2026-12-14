import { describe, expect, it } from "vitest";
import {
  adjustmentLineFromSaved,
  adjustmentLineProblems,
  emptyAdjustmentLine,
  isBlankAdjustmentLine,
  padAdjustmentRows,
  prepareAdjustmentLines,
  type AdjustmentLineState,
} from "./adjustment-model";

const ITEM = "11111111-2222-4333-8444-555555555555";
const line = (patch: Partial<AdjustmentLineState> = {}): AdjustmentLineState => ({
  ...emptyAdjustmentLine("line-0"),
  ...patch,
});
const inLine = (patch: Partial<AdjustmentLineState> = {}) =>
  line({ itemId: ITEM, direction: "in", quantity: "10", value: "1,000.50", ...patch });
const outLine = (patch: Partial<AdjustmentLineState> = {}) =>
  line({ itemId: ITEM, direction: "out", quantity: "2.5", value: "", ...patch });

describe("blank rows and padding", () => {
  it("a row nobody has started is blank, even if its direction was changed", () => {
    expect(isBlankAdjustmentLine(line())).toBe(true);
    expect(isBlankAdjustmentLine(line({ direction: "out" }))).toBe(true);
    expect(isBlankAdjustmentLine(line({ reason: " x " }))).toBe(false);
    expect(isBlankAdjustmentLine(line({ quantity: "1" }))).toBe(false);
  });

  it("starts with two rows and keeps a longer draft as it is", () => {
    expect(padAdjustmentRows([]).map((l) => l.key)).toEqual(["line-0", "line-1"]);
    expect(padAdjustmentRows([inLine(), outLine({ key: "line-1" }), line({ key: "line-2" })])).toHaveLength(3);
  });
});

describe("adjustmentLineProblems", () => {
  it("accepts an 'in' line with a quantity and a total value, and an 'out' line with no value", () => {
    expect(adjustmentLineProblems(inLine(), 1)).toEqual([]);
    expect(adjustmentLineProblems(outLine(), 2)).toEqual([]);
  });

  it("names the row and what is wrong, in words", () => {
    expect(adjustmentLineProblems(inLine({ itemId: "" }), 3)).toEqual(["Line 3: Choose an item from the list."]);
    expect(adjustmentLineProblems(inLine({ quantity: "0" }), 1)[0]).toMatch(
      /^Line 1: Enter a quantity greater than zero/,
    );
    expect(adjustmentLineProblems(inLine({ quantity: "1.2345" }), 1)[0]).toMatch(/at most three decimals/);
    expect(adjustmentLineProblems(inLine({ quantity: "-1" }), 1)[0]).toMatch(/greater than zero/);
    expect(adjustmentLineProblems(inLine({ value: "" }), 1)[0]).toMatch(/total value/);
    expect(adjustmentLineProblems(inLine({ value: "0" }), 1)[0]).toMatch(/more than zero/);
    expect(adjustmentLineProblems(inLine({ value: "10.123" }), 1)[0]).toMatch(/at most two decimals/);
    expect(adjustmentLineProblems(outLine({ value: "5" }), 1)[0]).toMatch(/Leave the value empty/);
  });

  it("reports every problem of a row, not only the first", () => {
    expect(adjustmentLineProblems(line({ quantity: "x", value: "y" }), 2)).toHaveLength(3);
  });
});

describe("prepareAdjustmentLines", () => {
  it("drops blank rows and sends canonical decimal strings and a trimmed reason", () => {
    const { lines, problems } = prepareAdjustmentLines([
      inLine({ reason: "  Opening stock " }),
      line({ key: "line-1" }),
      outLine({ key: "line-2", quantity: "2.50" }),
    ]);
    expect(problems).toEqual([]);
    expect(lines).toEqual([
      { itemId: ITEM, direction: "in", quantity: "10", value: "1000.50", reason: "Opening stock" },
      { itemId: ITEM, direction: "out", quantity: "2.50", value: "", reason: "" },
    ]);
  });

  it("lists problems with the position the person sees, and sends nothing for a bad row", () => {
    const { lines, problems } = prepareAdjustmentLines([inLine(), outLine({ quantity: "" }), inLine({ value: "" })]);
    expect(lines).toHaveLength(1);
    expect(problems.map((p) => p.row)).toEqual([2, 3]);
    expect(problems[0]?.message).toMatch(/^Line 2: /);
  });

  it("asks for at least one line when everything is blank", () => {
    expect(prepareAdjustmentLines([line(), line({ key: "line-1" })])).toEqual({
      lines: [],
      problems: [{ row: 1, message: "Add at least one line." }],
    });
  });
});

describe("adjustmentLineFromSaved", () => {
  it("edits a saved quantity without its trailing zeros and keeps the value of an 'in' line", () => {
    expect(
      adjustmentLineFromSaved("k", {
        itemId: ITEM,
        itemName: "Steel rod",
        direction: "in",
        quantity: "10.000",
        value: "1000.50",
        reason: null,
      }),
    ).toEqual({
      key: "k",
      itemId: ITEM,
      itemLabel: "Steel rod",
      direction: "in",
      quantity: "10",
      value: "1000.50",
      reason: "",
    });
    expect(
      adjustmentLineFromSaved("k", {
        itemId: ITEM,
        itemName: "Steel rod",
        direction: "in",
        quantity: "2.500",
        value: "10.00",
        reason: "Count",
      }).quantity,
    ).toBe("2.5");
  });

  it("shows no value on an 'out' line: it is valued when posted, whatever the draft held", () => {
    const saved = adjustmentLineFromSaved("k", {
      itemId: ITEM,
      itemName: "Steel rod",
      direction: "out",
      quantity: "4.000",
      value: "400.00",
      reason: "Damaged",
    });
    expect(saved.value).toBe("");
    expect(saved.reason).toBe("Damaged");
  });
});
