import Big from "big.js";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Money, Quantity, QuantityError, unitCost } from "./index";

Big.strict = true;

const SEED = Number(process.env.FC_SEED ?? Math.floor(Math.random() * 2 ** 31));
const NUM_RUNS = Number(process.env.FC_RUNS ?? 500);
console.info(`[fast-check] Quantity property tests: seed=${SEED} runs=${NUM_RUNS}`);

const q = (text: string): Quantity => Quantity.parse(text);
const codeOf = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof QuantityError ? error.code : "OTHER";
  }
};

describe("Quantity.parse", () => {
  it("reads whole numbers and up to three decimals exactly", () => {
    expect(q("12").toString()).toBe("12.000");
    expect(q("12.5").toString()).toBe("12.500");
    expect(q("0.001").toString()).toBe("0.001");
    expect(q("  7.250  ").toString()).toBe("7.250");
    expect(q("-3.25").toString()).toBe("-3.250");
    expect(q("0").toString()).toBe("0.000");
    expect(q("-0").toString()).toBe("0.000");
    expect(q("999999999999999.999").toString()).toBe("999999999999999.999");
  });

  it("refuses more than three decimals instead of rounding", () => {
    expect(codeOf(() => q("1.0005"))).toBe("TOO_MANY_DECIMALS");
    expect(codeOf(() => q("-0.0001"))).toBe("TOO_MANY_DECIMALS");
  });

  it("refuses everything that is not a plain decimal", () => {
    for (const bad of [
      "",
      " ",
      "abc",
      "1e3",
      "1,000",
      ".5",
      "5.",
      "+5",
      "--5",
      "1 000",
      "0x10",
      "1.2.3",
      "NaN",
      "Infinity",
    ]) {
      expect(
        codeOf(() => q(bad)),
        bad,
      ).toBe("INVALID_FORMAT");
    }
  });

  it("refuses a value outside the numeric(18,3) range", () => {
    expect(codeOf(() => q("1000000000000000"))).toBe("INVALID_FORMAT"); // 16 integer digits
    expect(codeOf(() => q("-1000000000000000"))).toBe("INVALID_FORMAT");
    expect(codeOf(() => Quantity.fromThousandths(1_000_000_000_000_000_000n))).toBe("OUT_OF_RANGE");
    expect(codeOf(() => q("999999999999999.999").add(q("0.001")))).toBe("OUT_OF_RANGE");
  });

  it("refuses a value that is not a string, and tryParse gives null instead of throwing", () => {
    expect(codeOf(() => Quantity.parse(5 as unknown as string))).toBe("NOT_A_STRING");
    expect(Quantity.tryParse(5)).toBeNull();
    expect(Quantity.tryParse(null)).toBeNull();
    expect(Quantity.tryParse("1.0001")).toBeNull();
    expect(Quantity.tryParse("2.5")?.toString()).toBe("2.500");
  });

  it("never echoes the input in an error message", () => {
    try {
      q("secret-business-data");
    } catch (error) {
      expect((error as Error).message).not.toContain("secret");
    }
  });
});

describe("Quantity arithmetic and ordering", () => {
  it("adds, subtracts and negates exactly (0.1 + 0.2 is exactly 0.3)", () => {
    expect(q("0.1").add(q("0.2")).toString()).toBe("0.300");
    expect(q("10").sub(q("15")).toString()).toBe("-5.000");
    expect(q("1.5").neg().toString()).toBe("-1.500");
    expect(Quantity.sum([q("1.001"), q("2.002"), q("-0.003")]).toString()).toBe("3.000");
    expect(Quantity.sum([]).toString()).toBe("0.000");
  });

  it("compares by value, not by text", () => {
    expect(q("2.5").eq(q("2.500"))).toBe(true);
    expect(q("2.5").lt(q("2.501"))).toBe(true);
    expect(q("-1").lt(q("0"))).toBe(true);
    expect(q("3").gt(q("2.999"))).toBe(true);
    expect(q("3").cmp(q("3.0"))).toBe(0);
    expect(Quantity.ZERO.isZero()).toBe(true);
    expect(q("0.001").isPositive()).toBe(true);
    expect(q("-0.001").isNegative()).toBe(true);
  });

  it("is a BigInt count of thousandths", () => {
    expect(q("12.345").thousandths()).toBe(12345n);
    expect(Quantity.fromThousandths(-7n).toString()).toBe("-0.007");
  });
});

describe("Quantity never behaves like a JavaScript number", () => {
  it("throws on +q, q + 1, Number(q) and arithmetic", () => {
    const value = q("5");
    expect(() => +(value as unknown as number)).toThrow(QuantityError);
    expect(() => (value as unknown as number) * 2).toThrow(QuantityError);
    expect(() => Number(value)).toThrow(QuantityError);
    expect(() => (value as unknown as number) < 6).toThrow(QuantityError);
  });

  it("is a string in a template and in JSON", () => {
    expect(`${q("1.5")}`).toBe("1.500");
    expect(JSON.stringify({ quantity: q("1.5") })).toBe('{"quantity":"1.500"}');
  });

  it("is frozen", () => {
    expect(Object.isFrozen(q("1"))).toBe(true);
  });
});

describe("Quantity.format (what a person reads)", () => {
  it("groups in the Indian way and drops trailing zeros", () => {
    expect(q("1250000").format()).toBe("12,50,000");
    expect(q("12.5").format()).toBe("12.5");
    expect(q("0").format()).toBe("0");
    expect(q("999").format()).toBe("999");
    expect(q("1000").format()).toBe("1,000");
    expect(q("100000.125").format()).toBe("1,00,000.125");
  });

  it("shows a true minus sign and never a negative zero", () => {
    expect(q("-1250.5").format()).toBe("−1,250.5");
    expect(q("-0").format()).toBe("0");
  });
});

describe("unitCost (display only: value divided by quantity, half up to the paisa)", () => {
  const cost = (value: string, quantity: string): string | null =>
    unitCost(Money.parse(value), q(quantity))?.toString() ?? null;

  it("divides exactly and rounds half up", () => {
    expect(cost("1000.00", "10")).toBe("100.00");
    expect(cost("2200.00", "20")).toBe("110.00");
    expect(cost("100.00", "3")).toBe("33.33");
    expect(cost("200.00", "3")).toBe("66.67");
    expect(cost("0.05", "2")).toBe("0.03"); // 0.025 rounds half up
    expect(cost("0.01", "4")).toBe("0.00");
    expect(cost("1650.00", "10.000")).toBe("165.00");
  });

  it("has no unit cost without stock, or for negative stock or a negative value", () => {
    expect(cost("100.00", "0")).toBeNull();
    expect(cost("100.00", "-2")).toBeNull();
    expect(cost("-100.00", "2")).toBeNull();
  });
});

describe("Quantity against an independent oracle (big.js)", () => {
  const thousandths = fc.bigInt({ min: -999_999_999_999_999_999n, max: 999_999_999_999_999_999n });

  it("prints every value the way big.js does and parses it back", () => {
    fc.assert(
      fc.property(thousandths, (n) => {
        const printed = Quantity.fromThousandths(n).toString();
        expect(printed).toBe(new Big(n.toString()).div("1000").toFixed(3));
        expect(q(printed).thousandths()).toBe(n);
      }),
      { numRuns: NUM_RUNS, seed: SEED },
    );
  });

  it("adds and subtracts like big.js whenever the result is in range", () => {
    const small = fc.bigInt({ min: -400_000_000_000_000_000n, max: 400_000_000_000_000_000n });
    fc.assert(
      fc.property(small, small, (a, b) => {
        const x = Quantity.fromThousandths(a);
        const y = Quantity.fromThousandths(b);
        const oracleSum = new Big(a.toString()).plus(b.toString()).div("1000").toFixed(3);
        const oracleDiff = new Big(a.toString()).minus(b.toString()).div("1000").toFixed(3);
        expect(x.add(y).toString()).toBe(oracleSum);
        expect(x.sub(y).toString()).toBe(oracleDiff);
        expect(x.cmp(y)).toBe(a < b ? -1 : a > b ? 1 : 0);
      }),
      { numRuns: NUM_RUNS, seed: SEED },
    );
  });
});
