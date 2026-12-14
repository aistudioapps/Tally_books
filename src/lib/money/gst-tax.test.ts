/**
 * GST arithmetic (D-065; docs/features/4-gst.md). NOT CA-verified: these are the brief's rules written as worked examples,
 * checked against an independent big.js oracle (round half up, no shared code with the module), plus the properties that the
 * books balance and the tax reconciles. The shared table tests/support/gst-cases.ts is what the database tests also use.
 */
import Big from "big.js";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { GST_INVOICE_CASES, TAX_AMOUNT_CASES } from "../../../tests/support/gst-cases";
import {
  computeGst,
  displayRate,
  invoiceWithTax,
  Money,
  MoneyError,
  parseRateMilli,
  rateKey,
  taxOn,
  type TaxRounding,
} from "./index";

Big.strict = true;
const M = (s: string) => Money.parse(s);

/** The oracle: taxable x rate% (or half of it), rounded half up to two decimals, in big.js. */
function oracle(taxable: string, rate: string, half: boolean): string {
  const exact = new Big(taxable).times(rate).div(half ? "200" : "100");
  return exact.round(2, Big.roundHalfUp).toFixed(2);
}

describe("parseRateMilli, rateKey and displayRate", () => {
  it.each([
    ["18", 18000n],
    ["18.0", 18000n],
    ["2.5", 2500n],
    ["0.125", 125n],
    ["0", 0n],
    ["100", 100000n],
    ["100.000", 100000n],
    [" 5 ", 5000n],
  ])("reads %s as %s thousandths of a percent", (text, milli) => {
    expect(parseRateMilli(text)).toBe(milli);
  });

  it.each(["", "-1", "100.001", "101", "1000", "18.1234", "abc", "1e2", "5%", ".5", "5.", "1,5"])(
    "refuses %j",
    (text) => {
      expect(parseRateMilli(text)).toBeNull();
    },
  );

  it("one canonical key per value, and a readable form", () => {
    expect(rateKey(18000n)).toBe("18.000");
    expect(rateKey(125n)).toBe("0.125");
    expect(rateKey(0n)).toBe("0.000");
    expect(rateKey(100000n)).toBe("100.000");
    expect(displayRate("18.000")).toBe("18");
    expect(displayRate("2.500")).toBe("2.5");
    expect(displayRate("0.125")).toBe("0.125");
    expect(displayRate("0.000")).toBe("0");
    expect(displayRate("100.000")).toBe("100");
    expect(displayRate("not a rate")).toBe("not a rate");
  });
});

describe("taxOn: each tax amount is rounded HALF UP to the paisa", () => {
  it.each(TAX_AMOUNT_CASES)("%s at %s percent (the CGST/SGST half rate: %s) gives %s", (taxable, rate, half, tax) => {
    expect(taxOn(M(taxable), rate, half).toString()).toBe(tax);
    expect(oracle(taxable, rate, half)).toBe(tax); // the hand-calculated table agrees with the independent oracle
  });

  it("refuses an unreadable rate", () => {
    expect(() => taxOn(M("10.00"), "abc", false)).toThrowError(MoneyError);
    expect(() => taxOn(M("10.00"), "101", false)).toThrowError(MoneyError);
  });

  it("CGST + SGST can differ from the full-rate tax by one paisa (the rule, stated and tested)", () => {
    const full = taxOn(M("0.20"), "5", false); // 0.010 -> 0.01
    const half = taxOn(M("0.20"), "5", true); // 0.005 -> 0.01 each
    expect(full.toString()).toBe("0.01");
    expect(half.add(half).toString()).toBe("0.02");
    expect(half.add(half).sub(full).toString()).toBe("0.01");
    // and the other way round: 0.10 at 5%: full 0.005 -> 0.01, halves 0.0025 -> 0.00 each
    expect(taxOn(M("0.10"), "5", false).toString()).toBe("0.01");
    expect(
      taxOn(M("0.10"), "5", true)
        .add(taxOn(M("0.10"), "5", true))
        .toString(),
    ).toBe("0.00");
  });
});

describe("computeGst and invoiceWithTax: the worked examples", () => {
  it.each(GST_INVOICE_CASES.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const lines = c.lines.map((l) => ({ taxable: M(l.amount), rate: l.rate }));
    const gst = computeGst({ lines, rounding: c.rounding, interstate: c.interstate });
    expect(
      gst.rows.map((r) => [r.rate, r.taxable.toString(), r.cgst.toString(), r.sgst.toString(), r.igst.toString()]),
    ).toEqual(c.rows.map((r) => [...r]));
    expect(gst.cgst.toString()).toBe(c.cgst);
    expect(gst.sgst.toString()).toBe(c.sgst);
    expect(gst.igst.toString()).toBe(c.igst);
    expect(gst.tax.toString()).toBe(c.tax);
    const subtotal = Money.sum(c.lines.map((l) => M(l.amount)));
    const whole = invoiceWithTax(subtotal, gst.tax);
    expect(whole.subtotal.toString()).toBe(c.subtotal);
    expect(whole.total.toString()).toBe(c.total);
    expect(whole.roundOff.toString()).toBe(c.roundOff);
    // the books balance: taxable + tax + round-off = total
    expect(whole.subtotal.add(whole.tax).add(whole.roundOff).eq(whole.total)).toBe(true);
  });

  it("per_tax_line keeps each line's own tax; invoice_total_only keeps none", () => {
    const lines = [
      { taxable: M("10.10"), rate: "5" },
      { taxable: M("10.10"), rate: "5" },
      { taxable: M("7.00"), rate: null },
    ];
    const per = computeGst({ lines, rounding: "per_tax_line", interstate: true });
    expect(per.lines.map((l) => l && l.igst.toString())).toEqual(["0.51", "0.51", null]);
    const once = computeGst({ lines, rounding: "invoice_total_only", interstate: true });
    expect(once.lines).toEqual([null, null, null]);
  });

  it("an untaxed invoice (no rate on any line) has no tax rows and no tax", () => {
    const gst = computeGst({
      lines: [{ taxable: M("100.00"), rate: null }],
      rounding: "invoice_total_only",
      interstate: false,
    });
    expect(gst.rows).toEqual([]);
    expect(gst.tax.toString()).toBe("0.00");
  });

  it("two spellings of one rate are one row", () => {
    const gst = computeGst({
      lines: [
        { taxable: M("10.00"), rate: "18" },
        { taxable: M("10.00"), rate: "18.000" },
      ],
      rounding: "invoice_total_only",
      interstate: true,
    });
    expect(gst.rows).toHaveLength(1);
    expect(gst.rows[0]!.taxable.toString()).toBe("20.00");
    expect(gst.igst.toString()).toBe("3.60");
  });

  it("a line with no exact amount yet is ignored", () => {
    const gst = computeGst({
      lines: [
        { taxable: null, rate: "18" },
        { taxable: M("100.00"), rate: "18" },
      ],
      rounding: "invoice_total_only",
      interstate: true,
    });
    expect(gst.taxable.toString()).toBe("100.00");
    expect(gst.igst.toString()).toBe("18.00");
  });

  it("refuses an unreadable rate on a line", () => {
    expect(() =>
      computeGst({ lines: [{ taxable: M("1.00"), rate: "x" }], rounding: "invoice_total_only", interstate: false }),
    ).toThrowError(MoneyError);
  });
});

describe("properties: the books balance and the tax reconciles (randomised)", () => {
  const amountArb = fc.integer({ min: 1, max: 5_000_000 }).map((n) => {
    const s = n.toString().padStart(3, "0");
    return `${s.slice(0, -2)}.${s.slice(-2)}`;
  });
  const rateArb = fc.constantFrom<string | null>(null, "0", "0.125", "1", "2.5", "5", "12", "18", "28", "0.1");
  const linesArb = fc.array(fc.record({ amount: amountArb, rate: rateArb }), { minLength: 1, maxLength: 12 });
  const roundingArb = fc.constantFrom<TaxRounding>("invoice_total_only", "per_tax_line");

  it("every tax amount equals the oracle; CGST = SGST; IGST or CGST+SGST, never both; the total is a whole rupee that balances", () => {
    fc.assert(
      fc.property(linesArb, roundingArb, fc.boolean(), (lines, rounding, interstate) => {
        const gst = computeGst({
          lines: lines.map((l) => ({ taxable: M(l.amount), rate: l.rate })),
          rounding,
          interstate,
        });
        // the independent oracle, rate by rate
        const byRate = new Map<string, { taxable: Big; parts: Big[] }>();
        for (const l of lines) {
          if (l.rate === null) continue;
          const key = rateKey(parseRateMilli(l.rate)!);
          const entry = byRate.get(key) ?? { taxable: new Big("0"), parts: [] };
          entry.taxable = entry.taxable.plus(l.amount);
          entry.parts.push(new Big(l.amount));
          byRate.set(key, entry);
        }
        expect(gst.rows.map((r) => r.rate)).toEqual([...byRate.keys()]);
        for (const row of gst.rows) {
          const entry = byRate.get(row.rate)!;
          expect(row.taxable.toString()).toBe(entry.taxable.toFixed(2));
          const share = (half: boolean) => {
            const pieces = rounding === "per_tax_line" ? entry.parts : [entry.taxable];
            return pieces.reduce((acc, p) => acc.plus(oracle(p.toFixed(2), row.rate, half)), new Big("0")).toFixed(2);
          };
          expect(row.cgst.toString()).toBe(interstate ? "0.00" : share(true));
          expect(row.sgst.toString()).toBe(row.cgst.toString());
          expect(row.igst.toString()).toBe(interstate ? share(false) : "0.00");
        }
        expect(gst.cgst.add(gst.sgst).add(gst.igst).eq(gst.tax)).toBe(true);
        if (interstate) expect(gst.cgst.isZero() && gst.sgst.isZero()).toBe(true);
        else expect(gst.igst.isZero()).toBe(true);

        const subtotal = Money.sum(lines.map((l) => M(l.amount)));
        const whole = invoiceWithTax(subtotal, gst.tax);
        expect(whole.total.toString().endsWith(".00")).toBe(true);
        expect(whole.subtotal.add(whole.tax).add(whole.roundOff).eq(whole.total)).toBe(true);
        expect(whole.roundOff.gte(M("-0.49")) && whole.roundOff.lte(M("0.50"))).toBe(true);
        // per-line sums reconcile to the invoice rows
        if (rounding === "per_tax_line") {
          const sumLines = Money.sum(gst.lines.flatMap((l) => (l ? [l.cgst.add(l.sgst).add(l.igst)] : [])));
          expect(sumLines.eq(gst.tax)).toBe(true);
        }
      }),
      { numRuns: 400 },
    );
  });
});
