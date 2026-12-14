import { describe, expect, it } from "vitest";
import { toCsv } from "@/lib/csv";
import { KG_MESSAGES } from "@/lib/kg-errors";
import { itemLedgerCsv, itemsCsv, stockCsvFileName, stockSummaryCsv } from "./csv-rows";
import {
  averageCost,
  cleanSearch,
  filterItems,
  isMovementType,
  isStockNotice,
  itemMatches,
  MOVEMENT_LABELS,
  movementHref,
  movementPath,
  openingBefore,
  reconcile,
  showQuantity,
  sumValues,
  type ItemRow,
  type LedgerMovement,
} from "./model";
import {
  createItemSchema,
  createStockLedgersSchema,
  isValidIsoDate,
  saveAdjustmentSchema,
  setItemActiveSchema,
  stockLedgersSchema,
  tokenForInvalid,
  updateItemSchema,
} from "./schemas";

const ID_A = "11111111-2222-4333-8444-555555555555";
const ID_B = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const COMPANY = "99999999-9999-4999-8999-999999999999";

const item = (over: Partial<ItemRow> = {}): ItemRow => ({
  id: ID_A,
  name: "Steel rod",
  code: "SR-10",
  unit: "kg",
  isActive: true,
  saleRate: "120.00",
  purchaseRate: "100.00",
  onHand: "12.500",
  stockValue: "1250.00",
  ...over,
});

const movement = (over: Partial<LedgerMovement> = {}): LedgerMovement => ({
  seq: "7",
  date: "2026-12-01",
  type: "purchase",
  voucherId: ID_B,
  voucherNumber: "PB-1",
  href: "invoice",
  qtyIn: "10.000",
  qtyOut: "0.000",
  valueIn: "1000.00",
  valueOut: "0.00",
  runningQty: "10.000",
  runningValue: "1000.00",
  ...over,
});

describe("item search and filtering", () => {
  it("tidies what a person typed: control characters, spaces, length and an array from the query string", () => {
    expect(cleanSearch("  steel \t  rod\n")).toBe("steel rod");
    expect(cleanSearch(["a", "b"])).toBe("a");
    expect(cleanSearch(undefined)).toBe("");
    expect(cleanSearch(5)).toBe("");
    expect(cleanSearch("x".repeat(300))).toHaveLength(100);
  });

  it("matches name, code or unit ignoring case, and an empty search matches all", () => {
    expect(itemMatches(item(), "")).toBe(true);
    expect(itemMatches(item(), "STEEL")).toBe(true);
    expect(itemMatches(item(), "sr-1")).toBe(true);
    expect(itemMatches(item(), "KG")).toBe(true);
    expect(itemMatches(item({ code: null }), "sr-1")).toBe(false);
    expect(itemMatches(item(), "copper")).toBe(false);
  });

  it("hides inactive items unless asked and keeps the order", () => {
    const items = [
      item({ id: "1", name: "B" }),
      item({ id: "2", name: "A", isActive: false }),
      item({ id: "3", name: "C" }),
    ];
    expect(filterItems(items, { q: "", showInactive: false }).map((i) => i.id)).toEqual(["1", "3"]);
    expect(filterItems(items, { q: "", showInactive: true }).map((i) => i.id)).toEqual(["1", "2", "3"]);
    expect(filterItems(items, { q: "c", showInactive: true }).map((i) => i.id)).toEqual(["3"]);
  });
});

describe("exact figures for display", () => {
  it("average cost is value divided by quantity, half up, or nothing when nothing is on hand", () => {
    expect(averageCost("1650.00", "15.000")).toBe("110.00");
    expect(averageCost("100.00", "3.000")).toBe("33.33");
    expect(averageCost("100.00", "0.000")).toBeNull();
    expect(averageCost("100.00", "-1.000")).toBeNull();
    expect(averageCost("abc", "1.000")).toBeNull();
  });

  it("reconciles stock value with the Inventory ledger to the paisa", () => {
    expect(reconcile("2200.00", "2200.00")).toEqual({ difference: "0.00", agrees: true });
    expect(reconcile("2200.00", "2199.99")).toEqual({ difference: "0.01", agrees: false });
    expect(reconcile("100.00", "250.50")).toEqual({ difference: "-150.50", agrees: false });
    expect(reconcile("100.00", null)).toBeNull();
    expect(reconcile("nope", "1.00")).toBeNull();
  });

  it("adds decimal strings exactly (0.10 + 0.20 is 0.30) and skips what is not a decimal", () => {
    expect(sumValues(["0.10", "0.20"])).toBe("0.30");
    expect(sumValues(["1000.00", "-250.50"])).toBe("749.50");
    expect(sumValues([])).toBe("0.00");
    expect(sumValues(["1.00", "garbage"])).toBe("1.00");
  });

  it("shows a quantity with Indian grouping and no trailing zeros", () => {
    expect(showQuantity("1250000.000")).toBe("12,50,000");
    expect(showQuantity("12.500")).toBe("12.5");
    expect(showQuantity("-3.000")).toBe("−3");
    expect(showQuantity("not a number")).toBe("not a number");
  });

  it("works out the state before the first listed movement exactly", () => {
    expect(
      openingBefore(movement({ qtyIn: "10.000", valueIn: "1000.00", runningQty: "25.000", runningValue: "2600.00" })),
    ).toEqual({ qty: "15.000", value: "1600.00" });
    expect(
      openingBefore(
        movement({
          type: "sale",
          qtyIn: "0.000",
          qtyOut: "15.000",
          valueIn: "0.00",
          valueOut: "1650.00",
          runningQty: "5.000",
          runningValue: "550.00",
        }),
      ),
    ).toEqual({ qty: "20.000", value: "2200.00" });
    expect(openingBefore(movement({ runningQty: "x" }))).toBeNull();
  });
});

describe("movements and where their voucher opens", () => {
  it("knows the six kinds (the two note returns of D-068 included)", () => {
    for (const kind of ["purchase", "sale", "adjustment", "reversal", "sale_return", "purchase_return"]) {
      expect(isMovementType(kind)).toBe(true);
    }
    expect(MOVEMENT_LABELS.sale_return).toBe("Sale return");
    expect(MOVEMENT_LABELS.purchase_return).toBe("Purchase return");
    expect(isMovementType("transfer")).toBe(false);
    expect(isMovementType(undefined)).toBe(false);
  });

  it("opens an invoice, an adjustment or, for any reversal, the plain voucher", () => {
    expect(movementHref("sales", false)).toBe("invoice");
    expect(movementHref("purchase", false)).toBe("invoice");
    expect(movementHref("stock_adjustment", false)).toBe("adjustment");
    expect(movementHref("credit_note", false)).toBe("credit-note");
    expect(movementHref("debit_note", false)).toBe("debit-note");
    expect(movementHref("credit_note", true)).toBe("voucher");
    expect(movementPath(COMPANY, { href: "credit-note", voucherId: ID_B })).toBe(
      `/companies/${COMPANY}/credit-notes/${ID_B}`,
    );
    expect(movementPath(COMPANY, { href: "debit-note", voucherId: ID_B })).toBe(
      `/companies/${COMPANY}/debit-notes/${ID_B}`,
    );
    expect(movementHref("sales", true)).toBe("voucher");
    expect(movementHref("journal", false)).toBe("voucher");
    expect(movementPath(COMPANY, { href: "invoice", voucherId: ID_B })).toBe(`/companies/${COMPANY}/invoices/${ID_B}`);
    expect(movementPath(COMPANY, { href: "adjustment", voucherId: ID_B })).toBe(
      `/companies/${COMPANY}/stock/adjustments/${ID_B}`,
    );
    expect(movementPath(COMPANY, { href: "voucher", voucherId: ID_B })).toBe(`/companies/${COMPANY}/vouchers/${ID_B}`);
  });

  it("accepts only the fixed notices", () => {
    for (const notice of ["saved", "posted", "discarded", "reversed", "replacement"])
      expect(isStockNotice(notice)).toBe(true);
    expect(isStockNotice("<script>")).toBe(false);
    expect(isStockNotice(undefined)).toBe(false);
  });
});

describe("item schemas", () => {
  const good = { name: "  Steel rod ", code: " SR-10 ", unit: " kg ", saleRate: "120", purchaseRate: "" };

  it("trims, turns empty optional fields into null and keeps rates as text", () => {
    expect(createItemSchema.parse(good)).toEqual({
      name: "Steel rod",
      code: "SR-10",
      unit: "kg",
      saleRate: "120",
      purchaseRate: null,
    });
    expect(createItemSchema.parse({ name: "A", unit: "pcs", code: "", saleRate: undefined }).code).toBeNull();
  });

  it("refuses a missing name or unit, a long name, control characters, a bad code and a bad rate", () => {
    const bad = (over: Record<string, unknown>) => createItemSchema.safeParse({ ...good, ...over }).success;
    expect(bad({ name: "   " })).toBe(false);
    expect(bad({ name: "x".repeat(101) })).toBe(false);
    expect(bad({ name: "a\u0000b" })).toBe(false);
    expect(bad({ unit: "" })).toBe(false);
    expect(bad({ unit: "x".repeat(11) })).toBe(false);
    expect(bad({ code: "-bad" })).toBe(false);
    expect(bad({ code: "x".repeat(21) })).toBe(false);
    expect(bad({ saleRate: "1.234" })).toBe(false);
    expect(bad({ saleRate: "-5" })).toBe(false);
    expect(bad({ saleRate: "1e3" })).toBe(false);
    expect(bad({ purchaseRate: "12,5" })).toBe(false);
  });

  it("needs a real id to change an item and a boolean to switch it", () => {
    expect(updateItemSchema.safeParse({ ...good, id: ID_A }).success).toBe(true);
    expect(updateItemSchema.safeParse({ ...good, id: "1; DROP TABLE" }).success).toBe(false);
    expect(setItemActiveSchema.safeParse({ id: ID_A, active: false }).success).toBe(true);
    expect(setItemActiveSchema.safeParse({ id: ID_A, active: "no" }).success).toBe(false);
  });

  it("carries no company, user or role id: unknown keys are dropped", () => {
    const parsed = createItemSchema.parse({ ...good, companyId: COMPANY, createdBy: ID_A, role: "owner" });
    expect(Object.keys(parsed).sort()).toEqual(["code", "name", "purchaseRate", "saleRate", "unit"]);
  });

  it("takes three ledgers, or three groups, as ids", () => {
    expect(stockLedgersSchema.safeParse({ inventoryId: ID_A, cogsId: ID_B, adjustmentId: ID_A }).success).toBe(true);
    expect(stockLedgersSchema.safeParse({ inventoryId: ID_A, cogsId: ID_B }).success).toBe(false);
    expect(
      createStockLedgersSchema.safeParse({ inventoryGroupId: ID_A, cogsGroupId: ID_B, adjustmentGroupId: ID_A })
        .success,
    ).toBe(true);
    expect(
      createStockLedgersSchema.safeParse({ inventoryGroupId: "x", cogsGroupId: ID_B, adjustmentGroupId: ID_A }).success,
    ).toBe(false);
  });
});

describe("stock adjustment schema", () => {
  const inLine = { itemId: ID_A, direction: "in", quantity: "10", value: "1000.00", reason: "Opening stock" };
  const outLine = { itemId: ID_A, direction: "out", quantity: "2.5", value: "", reason: "" };
  const draft = (lines: unknown[], over: Record<string, unknown> = {}) => ({
    id: "",
    date: "2026-12-01",
    narration: "",
    lines,
    idempotencyKey: "",
    ...over,
  });

  it("accepts an 'in' line with its total value and an 'out' line without one", () => {
    const parsed = saveAdjustmentSchema.parse(draft([inLine, outLine]));
    expect(parsed.id).toBeNull();
    expect(parsed.narration).toBeNull();
    expect(parsed.lines[0]).toMatchObject({ direction: "in", quantity: "10", value: "1000.00" });
    expect(parsed.lines[1]).toMatchObject({ direction: "out", value: null, reason: null });
  });

  const tokenOf = (lines: unknown[], over: Record<string, unknown> = {}) => {
    const result = saveAdjustmentSchema.safeParse(draft(lines, over));
    return result.success ? null : tokenForInvalid(result.error);
  };

  it("names the fixed message of the first problem", () => {
    expect(tokenOf([])).toBe("kg_invalid_stock_lines");
    expect(tokenOf([{ ...inLine, quantity: "0" }])).toBe("kg_invalid_quantity");
    expect(tokenOf([{ ...inLine, quantity: "1.0005" }])).toBe("kg_invalid_quantity");
    expect(tokenOf([{ ...inLine, quantity: "abc" }])).toBe("kg_invalid_quantity");
    expect(tokenOf([{ ...inLine, quantity: "-1" }])).toBe("kg_invalid_quantity");
    expect(tokenOf([{ ...inLine, value: "" }])).toBe("kg_invalid_amount");
    expect(tokenOf([{ ...inLine, value: "0.00" }])).toBe("kg_invalid_amount");
    expect(tokenOf([{ ...inLine, value: "12.345" }])).toBe("kg_invalid_amount");
    expect(tokenOf([{ ...outLine, value: "5.00" }])).toBe("kg_invalid_stock_lines");
    expect(tokenOf([{ ...inLine, itemId: "nope" }])).toBe("kg_not_found");
    expect(tokenOf([{ ...inLine, direction: "sideways" }])).toBe("kg_invalid_stock_lines");
    expect(tokenOf([inLine], { date: "2026-02-30" })).toBe("kg_invalid_date");
    expect(tokenOf([inLine], { id: "not-a-uuid" })).toBe("kg_not_found");
    expect(tokenOf([inLine], { narration: "x".repeat(501) })).toBe("kg_invalid_narration");
    expect(tokenOf([inLine], { idempotencyKey: "short" })).toBe("kg_invalid_argument");
  });

  it("every token it can name has a fixed message", () => {
    for (const token of [
      "kg_invalid_stock_lines",
      "kg_invalid_quantity",
      "kg_invalid_amount",
      "kg_not_found",
      "kg_negative_stock",
      "kg_policy_locked",
      "kg_stock_ledger_reserved",
    ]) {
      expect(Object.hasOwn(KG_MESSAGES, token), token).toBe(true);
    }
  });

  it("allows at most a hundred lines", () => {
    expect(saveAdjustmentSchema.safeParse(draft(Array.from({ length: 100 }, () => inLine))).success).toBe(true);
    expect(saveAdjustmentSchema.safeParse(draft(Array.from({ length: 101 }, () => inLine))).success).toBe(false);
  });

  it("checks the date against the calendar, leap years included", () => {
    expect(isValidIsoDate("2028-02-29")).toBe(true);
    expect(isValidIsoDate("2027-02-29")).toBe(false);
    expect(isValidIsoDate("2026-13-01")).toBe(false);
    expect(isValidIsoDate("1999-12-31")).toBe(false);
    expect(isValidIsoDate("2026-1-1")).toBe(false);
  });
});

describe("CSV exports", () => {
  it("writes quantities and values as numbers and everything typed as guarded text", () => {
    const evil = item({ name: '=HYPERLINK("http://x")', code: "+SUM(A1)", unit: "@kg" });
    const csv = toCsv(itemsCsv([evil, item({ isActive: false, saleRate: null, onHand: null, stockValue: null })]));
    expect(csv).toContain("'=HYPERLINK");
    expect(csv).toContain("'+SUM(A1)");
    expect(csv).toContain("'@kg");
    expect(csv).toContain("Inactive");
    // The decimals are plain numbers, not guarded text.
    expect(csv).toContain(",120.00,100.00,12.500,1250.00");
  });

  it("keeps a negative on-hand quantity a number (it is not a formula)", () => {
    const csv = toCsv(itemsCsv([item({ onHand: "-4.000", stockValue: "-480.00" })]));
    expect(csv).toContain(",-4.000,-480.00");
    expect(csv).not.toContain("'-4.000");
  });

  it("writes the summary with its total and the difference from the Inventory ledger", () => {
    const rows = stockSummaryCsv({
      asOn: "2026-12-08",
      rows: [{ name: "Steel rod", code: null, unit: "kg", qty: "5.000", averageCost: "110.00", value: "550.00" }],
      totalValue: "550.00",
      inventoryLedgerName: "=Inventory",
      ledgerBalance: "550.00",
      difference: "0.00",
    });
    const csv = toCsv(rows);
    expect(csv).toContain("Total stock value");
    // The typed name sits inside a label that starts with a fixed word, so no cell begins with a formula character.
    expect(csv).toContain("Inventory ledger balance (=Inventory)");
    expect(csv).toContain("Difference (stock value minus ledger balance)");
    expect(
      toCsv(
        stockSummaryCsv({
          asOn: "2026-12-08",
          rows: [],
          totalValue: "0.00",
          inventoryLedgerName: null,
          ledgerBalance: null,
          difference: null,
        }),
      ),
    ).not.toContain("Inventory ledger balance");
  });

  it("writes an item ledger in posting order with an opening row and an empty cell for the unused side", () => {
    const rows = itemLedgerCsv({
      item: { name: "Steel rod", unit: "kg" },
      opening: { qty: "0.000", value: "0.00" },
      movements: [
        movement(),
        movement({
          seq: "8",
          type: "sale",
          voucherNumber: "=1+1",
          qtyIn: "0.000",
          qtyOut: "4.000",
          valueIn: "0.00",
          valueOut: "400.00",
          runningQty: "6.000",
          runningValue: "600.00",
        }),
      ],
    });
    expect(rows).toHaveLength(4);
    const csv = toCsv(rows);
    expect(csv).toContain("Opening (before the first row)");
    expect(csv).toContain("'=1+1");
    const lines = csv.split("\r\n");
    expect(lines[2]).toBe("7,2026-12-01,Purchase,PB-1,10.000,,1000.00,,10.000,1000.00,kg");
    expect(lines[3]).toBe("8,2026-12-01,Sale,'=1+1,,4.000,,400.00,6.000,600.00,kg");
  });

  it("builds file names from a fixed word and a checked date only", () => {
    expect(stockCsvFileName("items", "2026-12-08")).toBe("items_2026-12-08.csv");
    expect(stockCsvFileName("item-ledger", "../../etc/passwd")).toBe("item-ledger_export.csv");
    expect(stockCsvFileName("stock", "2026-12-08\r\nX: y")).toBe("stock_export.csv");
  });
});
