/**
 * The worked examples of docs/features/3b-items-and-stock.md section 4, replayed through the independent reference model
 * (`stock-model.ts`, exact BigInt arithmetic). The same numbers are checked against the real PostgreSQL functions in
 * tests/db/stock.test.ts, so the written rules, this model and the database all say the same thing.
 *
 * Every rule here is PROVISIONAL and not CA-verified (D-064).
 */
import { describe, expect, it } from "vitest";
import { centsOf, centsText, milliOf, milliText, scaledCents, StockModel } from "./stock-model";

const ITEM = "rod";
const qty = milliOf;
const money = centsOf;

/** Buy 10 at 100.00 (1,000.00) and 10 at 120.00 (1,200.00). */
function twoPurchases(fifo: boolean, allowNegative = false): StockModel {
  const model = new StockModel(fifo, allowNegative);
  model.receive("p1", ITEM, "purchase", qty("10"), money("1000.00"), null);
  model.receive("p2", ITEM, "purchase", qty("10"), money("1200.00"), null);
  return model;
}

describe("worked example: buy 10 at 100, buy 10 at 120, sell 15", () => {
  it("weighted average costs the sale at 1,650.00 and leaves 5 worth 550.00", () => {
    const model = twoPurchases(false);
    const cost = model.issue("s1", ITEM, "sale", qty("15"), null, null);
    expect(centsText(cost)).toBe("1650.00");
    const position = model.position(ITEM);
    expect(milliText(position.qty)).toBe("5.000");
    expect(centsText(position.cents)).toBe("550.00");
  });

  it("FIFO costs the sale at 1,600.00 (10 at 100 and 5 at 120) and leaves 5 worth 600.00", () => {
    const model = twoPurchases(true);
    const cost = model.issue("s1", ITEM, "sale", qty("15"), null, null);
    expect(centsText(cost)).toBe("1600.00");
    const position = model.position(ITEM);
    expect(milliText(position.qty)).toBe("5.000");
    expect(centsText(position.cents)).toBe("600.00");
  });

  it("both methods agree on the stock ledger: purchases less cost of sale equals the position value", () => {
    for (const fifo of [false, true]) {
      const model = twoPurchases(fifo);
      model.issue("s1", ITEM, "sale", qty("15"), null, null);
      expect(model.ledgerCents(ITEM)).toBe(model.position(ITEM).cents);
    }
  });

  it("selling everything takes everything: nothing is left over or missing", () => {
    for (const fifo of [false, true]) {
      const model = twoPurchases(fifo);
      const cost = model.issue("s1", ITEM, "sale", qty("20"), null, null);
      expect(centsText(cost)).toBe("2200.00");
      expect(model.position(ITEM)).toMatchObject({ qty: 0n, cents: 0n });
    }
  });
});

describe("posting order decides the cost, not the document date", () => {
  it("a sale posted before a later purchase never picks up that purchase", () => {
    const model = new StockModel(false, false);
    model.receive("p1", ITEM, "purchase", qty("10"), money("1000.00"), null);
    const first = model.issue("s1", ITEM, "sale", qty("5"), null, null);
    model.receive("p2", ITEM, "purchase", qty("10"), money("1200.00"), null);
    const second = model.issue("s2", ITEM, "sale", qty("5"), null, null);
    expect(centsText(first)).toBe("500.00");
    // (500 + 1200) / 15 on hand = 113.33 a unit, taken for 5 units.
    expect(centsText(second)).toBe("566.67");
  });
});

describe("rounding to the paisa (half up); the last unit takes whatever is left", () => {
  it("rounds half up", () => {
    expect(scaledCents(5n, 1n, 2n)).toBe(3n); // 0.025 -> 0.03
    expect(scaledCents(100n, 1n, 3n)).toBe(33n);
    expect(scaledCents(200n, 1n, 3n)).toBe(67n);
    expect(scaledCents(0n, 1n, 3n)).toBe(0n);
    expect(scaledCents(100n, 0n, 3n)).toBe(0n);
  });

  it("buy 3 for 100.00, sell 1, 1 and 1: 33.33, 33.34 (66.67 / 2 = 33.335 rounds up) and the 33.33 left; total exactly 100.00", () => {
    const model = new StockModel(false, false);
    model.receive("p1", ITEM, "purchase", qty("3"), money("100.00"), null);
    const costs = [1, 2, 3].map((n) => centsText(model.issue(`s${n}`, ITEM, "sale", qty("1"), null, null)));
    expect(costs).toEqual(["33.33", "33.34", "33.33"]);
    expect(model.position(ITEM)).toMatchObject({ qty: 0n, cents: 0n });
  });
});

describe("negative stock", () => {
  it("not allowed: a sale above the stock on hand is refused and nothing changes", () => {
    for (const fifo of [false, true]) {
      const model = twoPurchases(fifo, false);
      expect(() => model.issue("s1", ITEM, "sale", qty("20.001"), null, null)).toThrow("kg_negative_stock");
      expect(milliText(model.position(ITEM).qty)).toBe("20.000");
      expect(model.movements).toHaveLength(2);
    }
  });

  it("allowed: the short part is costed at the last known unit cost (120.00 here)", () => {
    for (const fifo of [false, true]) {
      const model = twoPurchases(fifo, true);
      const cost = model.issue("s1", ITEM, "sale", qty("25"), null, null);
      // All 20 on hand (2,200.00) plus 5 short at 120.00 = 600.00.
      expect(centsText(cost)).toBe("2800.00");
      expect(milliText(model.position(ITEM).qty)).toBe("-5.000");
      expect(centsText(model.position(ITEM).cents)).toBe("-600.00");
    }
  });

  it("allowed with no purchase ever: the short part costs nothing", () => {
    const model = new StockModel(false, true);
    const cost = model.issue("s1", ITEM, "sale", qty("4"), null, null);
    expect(cost).toBe(0n);
    expect(milliText(model.position(ITEM).qty)).toBe("-4.000");
  });
});

describe("reversal puts stock back at the ORIGINAL cost", () => {
  it("a reversed sale returns the quantity and the cost it was recorded at, not today's average", () => {
    for (const fifo of [false, true]) {
      const model = twoPurchases(fifo);
      const original = model.issue("s1", ITEM, "sale", qty("15"), null, null);
      // Prices move afterwards: the purchase below changes the average, never the reversal.
      model.receive("p3", ITEM, "purchase", qty("10"), money("2000.00"), null);
      model.receive("r1", ITEM, "reversal", qty("15"), original, "s1");
      expect(model.ledgerCents(ITEM)).toBe(model.position(ITEM).cents);
      expect(milliText(model.position(ITEM).qty)).toBe("30.000");
      // Purchases 1,200 + 1,000 + 2,000 less nothing: the sale and its reversal cancel exactly, whatever the method.
      expect(centsText(model.position(ITEM).cents)).toBe("4200.00");
    }
  });

  it("a reversed purchase takes the quantity out at exactly the value it came in at", () => {
    const model = twoPurchases(false);
    const out = model.issue("r1", ITEM, "reversal", qty("10"), "p1", money("1000.00"));
    expect(centsText(out)).toBe("1000.00");
    expect(milliText(model.position(ITEM).qty)).toBe("10.000");
    expect(centsText(model.position(ITEM).cents)).toBe("1200.00");
  });
});

describe("FIFO layers can always be rebuilt from the movements", () => {
  it("replaying the same movements gives the same position and the same costs", () => {
    const build = (): { model: StockModel; costs: bigint[] } => {
      const model = new StockModel(true, true);
      const costs: bigint[] = [];
      model.receive("p1", ITEM, "purchase", qty("7"), money("700.00"), null);
      costs.push(model.issue("s1", ITEM, "sale", qty("3.5"), null, null));
      model.receive("p2", ITEM, "purchase", qty("2.25"), money("301.37"), null);
      costs.push(model.issue("s2", ITEM, "sale", qty("6"), null, null));
      return { model, costs };
    };
    const a = build();
    const b = build();
    expect(a.costs).toEqual(b.costs);
    expect(a.model.position(ITEM)).toEqual(b.model.position(ITEM));
    expect(a.model.ledgerCents(ITEM)).toBe(a.model.position(ITEM).cents);
  });
});
