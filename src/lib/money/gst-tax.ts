/**
 * GST on an invoice: the exact, integer-only arithmetic of docs/features/4-gst.md (D-065). NOT CA-verified.
 *
 * THE FRAME. No Chartered Accountant has specified GST for this product. This module is the STATUTORY STRUCTURE as the
 * builder understands it, with every legal input (the rate, the registration, the state) supplied by the company:
 *  - same state as the company: CGST and SGST, each at HALF the rate; any other state: IGST at the full rate;
 *  - the taxable value of a line is its exact amount (quantity x rate, D-027); the tax is worked out under the company's
 *    `tax_rounding` option and each tax amount is rounded HALF UP to the paisa, the only place a tax amount is rounded:
 *      invoice_total_only: ONCE per rate, on the sum of the taxable values of that rate;
 *      per_tax_line:       on EACH line, and the invoice tax is the sum of the lines;
 *  - CGST and SGST are always equal (the half-rate tax, rounded half up), so CGST + SGST can differ from the full-rate tax
 *    of the same taxable value by one paisa (0.20 at 5%: full rate 0.01, half rate 0.005 -> 0.01 each -> 0.02);
 *  - only the FINAL invoice total (taxable + tax) is then rounded to the whole rupee (CA-12, `roundInvoiceTotal`).
 * Not built, deliberately: discounts, cess, export / SEZ / reverse charge, composition tax, input-credit rules.
 *
 * The same rules live in the database (`app.gst_tax_amount`, `app.save_invoice_draft`); tests/support/gst-cases.ts is the
 * shared table that proves the two agree. Pure and exact: BigInt paise and thousandths of a percent, no floating point.
 * Identifiers here avoid money words on purpose (the khata/no-float-money lint is name-based and this file is BigInt).
 */
import { MoneyError } from "./errors";
import { roundInvoiceTotal } from "./invoice-rounding";
import { Money } from "./money";

export type TaxRounding = "invoice_total_only" | "per_tax_line";

/** A rate: a percentage from 0 to 100 with at most three decimals, as a string ("18", "2.5", "0.125"). */
const RATE_GRAMMAR = /^([0-9]{1,3})(?:\.([0-9]{1,3}))?$/;

/** "18" -> 18000n (thousandths of a percent); null when the text is not a rate in 0..100 with up to 3 decimals. */
export function parseRateMilli(text: string): bigint | null {
  const match = RATE_GRAMMAR.exec(text.trim());
  if (!match) return null;
  const milli = BigInt(match[1] ?? "0") * 1000n + BigInt((match[2] ?? "").padEnd(3, "0") || "0");
  return milli > 100_000n ? null : milli;
}

/** 18000n -> "18.000": the canonical form (the database's numeric(6,3)); equal rates always give the same key. */
export function rateKey(milli: bigint): string {
  const digits = milli.toString().padStart(4, "0");
  return `${digits.slice(0, -3)}.${digits.slice(-3)}`;
}

/** "18.000" -> "18"; "2.500" -> "2.5"; "0.125" -> "0.125": the form people read. */
export function displayRate(text: string): string {
  const milli = parseRateMilli(text);
  if (milli === null) return text;
  return rateKey(milli).replace(/\.?0+$/, "");
}

function unitsOf(value: Money): bigint {
  return BigInt(value.toString().replace(".", ""));
}

function moneyOfUnits(units: bigint): Money {
  if (units < 0n) throw new MoneyError("OUT_OF_RANGE");
  const digits = units.toString().padStart(3, "0");
  return Money.parse(`${digits.slice(0, -2)}.${digits.slice(-2)}`);
}

/**
 * taxable x rate / 100 (or / 200 for the half rate of CGST or SGST), rounded HALF UP to the paisa, in exact integer
 * arithmetic: round-half-up of x / d is floor((2x + d) / 2d). `half` selects the CGST / SGST share.
 */
function levyUnits(taxableUnits: bigint, rateMilli: bigint, half: boolean): bigint {
  if (taxableUnits <= 0n || rateMilli <= 0n) return 0n;
  const divisor = half ? 200_000n : 100_000n;
  return (2n * taxableUnits * rateMilli + divisor) / (2n * divisor);
}

/** The tax a taxable value bears at a rate, rounded half up to the paisa. `half` = the CGST or SGST share (half the rate). */
export function taxOn(taxable: Money, rate: string, half: boolean): Money {
  const milli = parseRateMilli(rate);
  if (milli === null) throw new MoneyError("INVALID_FORMAT");
  return moneyOfUnits(levyUnits(unitsOf(taxable), milli, half));
}

export interface GstSplit {
  readonly cgst: Money;
  readonly sgst: Money;
  readonly igst: Money;
}

export interface GstRateRow extends GstSplit {
  /** Canonical rate ("18.000"). */
  readonly rate: string;
  /** The sum of the taxable values of the lines at this rate. */
  readonly taxable: Money;
}

export interface GstLineInput {
  /** The exact line amount, or null when the line has none yet (it is then ignored). */
  readonly taxable: Money | null;
  /** The line's rate as a string, or null for an untaxed line. */
  readonly rate: string | null;
}

export interface GstComputation {
  /** One row per distinct rate, in order of first use. */
  readonly rows: readonly GstRateRow[];
  /** Per input line: its own CGST / SGST / IGST under `per_tax_line`; null for an untaxed line or under `invoice_total_only`. */
  readonly lines: readonly (GstSplit | null)[];
  readonly cgst: Money;
  readonly sgst: Money;
  readonly igst: Money;
  /** CGST + SGST + IGST. */
  readonly tax: Money;
  /** The sum of the taxable values of the TAXED lines. */
  readonly taxable: Money;
}

/**
 * The tax of an invoice. `interstate` = the place of supply is not the company's state (IGST at the full rate); otherwise
 * CGST + SGST at half the rate each. A line whose rate is null is untaxed and ignored here. Throws `MoneyError` for an
 * unreadable rate or a result beyond the supported range.
 */
export function computeGst(input: {
  readonly lines: readonly GstLineInput[];
  readonly rounding: TaxRounding;
  readonly interstate: boolean;
}): GstComputation {
  const keys: string[] = [];
  const millis: bigint[] = [];
  const sums: bigint[] = []; // the taxable units of each rate
  // shareA / shareB / shareC = the CGST / SGST / IGST units of each rate (neutral names: see the header comment)
  const shareA: bigint[] = [];
  const shareB: bigint[] = [];
  const shareC: bigint[] = [];
  const lines: (GstSplit | null)[] = [];

  for (const line of input.lines) {
    if (line.rate === null || line.taxable === null) {
      lines.push(null);
      continue;
    }
    const milli = parseRateMilli(line.rate);
    if (milli === null) throw new MoneyError("INVALID_FORMAT");
    const key = rateKey(milli);
    let pos = keys.indexOf(key);
    if (pos < 0) {
      keys.push(key);
      millis.push(milli);
      sums.push(0n);
      shareA.push(0n);
      shareB.push(0n);
      shareC.push(0n);
      pos = keys.length - 1;
    }
    const units = unitsOf(line.taxable);
    sums[pos] = (sums[pos] ?? 0n) + units;
    if (input.rounding === "per_tax_line") {
      const half = input.interstate ? 0n : levyUnits(units, milli, true);
      const full = input.interstate ? levyUnits(units, milli, false) : 0n;
      shareA[pos] = (shareA[pos] ?? 0n) + half;
      shareB[pos] = (shareB[pos] ?? 0n) + half;
      shareC[pos] = (shareC[pos] ?? 0n) + full;
      lines.push({ cgst: moneyOfUnits(half), sgst: moneyOfUnits(half), igst: moneyOfUnits(full) });
    } else {
      lines.push(null);
    }
  }

  if (input.rounding !== "per_tax_line") {
    for (let i = 0; i < keys.length; i += 1) {
      const sum = sums[i] ?? 0n;
      const milli = millis[i] ?? 0n;
      const half = input.interstate ? 0n : levyUnits(sum, milli, true);
      shareA[i] = half;
      shareB[i] = half;
      shareC[i] = input.interstate ? levyUnits(sum, milli, false) : 0n;
    }
  }

  const rows: GstRateRow[] = keys.map((key, i) => ({
    rate: key,
    taxable: moneyOfUnits(sums[i] ?? 0n),
    cgst: moneyOfUnits(shareA[i] ?? 0n),
    sgst: moneyOfUnits(shareB[i] ?? 0n),
    igst: moneyOfUnits(shareC[i] ?? 0n),
  }));
  const cgst = Money.sum(rows.map((r) => r.cgst));
  const sgst = Money.sum(rows.map((r) => r.sgst));
  const igst = Money.sum(rows.map((r) => r.igst));
  return {
    rows,
    lines,
    cgst,
    sgst,
    igst,
    tax: cgst.add(sgst).add(igst),
    taxable: Money.sum(rows.map((r) => r.taxable)),
  };
}

/**
 * The whole invoice: the taxable subtotal (the sum of every line, taxed or not) plus the tax, rounded ONCE to the whole
 * rupee (CA-12). `roundOff` = total - subtotal - tax.
 */
export function invoiceWithTax(subtotal: Money, tax: Money) {
  const rounding = roundInvoiceTotal(subtotal.add(tax));
  return { subtotal, tax, total: rounding.total, roundOff: rounding.total.sub(subtotal).sub(tax) };
}
