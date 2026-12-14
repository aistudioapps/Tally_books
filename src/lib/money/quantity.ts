/**
 * Exact stock quantities (D-064). A quantity is a decimal STRING on the wire and `numeric(18,3)` in the database; here it
 * is a BigInt count of THOUSANDTHS of a unit, so it is exact and never touches floating point.
 *
 *  - strict grammar: optional minus sign, 1 to 15 integer digits, optionally a dot and 1 to 3 decimals; no exponent, no
 *    separators, no spaces beyond the ends, no `+`, no `.5`. MORE than three decimals is REJECTED, never rounded;
 *  - quantities may be negative (stock below zero is a company choice), so the sign is part of the grammar;
 *  - the same bounds as the database: |quantity| < 10^15 units.
 *
 * Like `Money`, a `Quantity` refuses to behave like a number: `+q`, `q + 1` and `Number(q)` throw.
 * `unitCost` is the one place a value is divided by a quantity (display only: the stock report's average cost), exact and
 * rounded half up to the paisa like the database's valuation function.
 */
import { Money } from "./money";

const GRAMMAR = /^(-)?([0-9]{1,15})(?:\.([0-9]{1,3}))?$/;
/** 10^18 - 1 thousandths: |quantity| < 10^15 units, the `numeric(18,3)` range. */
const MAX_THOUSANDTHS = 999_999_999_999_999_999n;

export type QuantityErrorCode =
  "NOT_A_STRING" | "INVALID_FORMAT" | "TOO_MANY_DECIMALS" | "OUT_OF_RANGE" | "COERCION_FORBIDDEN";

const MESSAGES: Record<QuantityErrorCode, string> = {
  NOT_A_STRING: "A quantity can only be created from a string.",
  INVALID_FORMAT: "Invalid quantity. Use plain digits with at most 3 decimal places (for example 12.5).",
  TOO_MANY_DECIMALS: "A quantity can have at most 3 decimal places; it is never rounded.",
  OUT_OF_RANGE: "The quantity is outside the supported range.",
  COERCION_FORBIDDEN:
    "A Quantity cannot be used as a JavaScript number. Use its methods (add, sub, cmp, ...) or its string form.",
};

/** Messages are constant per code and never echo the input (it may be user-typed business data). */
export class QuantityError extends Error {
  readonly code: QuantityErrorCode;

  constructor(code: QuantityErrorCode) {
    super(MESSAGES[code]);
    this.name = "QuantityError";
    this.code = code;
  }
}

const CREATE = Symbol("Quantity.create");

export class Quantity {
  readonly #thousandths: bigint;

  private constructor(token: typeof CREATE, thousandths: bigint) {
    if (token !== CREATE) throw new QuantityError("INVALID_FORMAT");
    this.#thousandths = thousandths;
    Object.freeze(this);
  }

  static readonly ZERO: Quantity = new Quantity(CREATE, 0n);

  /** Parse a decimal string exactly; throws `QuantityError` (never rounds, never echoes the input). */
  static parse(input: string): Quantity {
    if (typeof input !== "string") throw new QuantityError("NOT_A_STRING");
    const text = input.trim();
    const match = GRAMMAR.exec(text);
    if (!match) {
      // A well-formed number with too many decimals gets its own, more helpful, code.
      if (/^-?[0-9]{1,15}\.[0-9]{4,}$/.test(text)) throw new QuantityError("TOO_MANY_DECIMALS");
      throw new QuantityError("INVALID_FORMAT");
    }
    const [, sign, whole, fraction] = match;
    const magnitude = BigInt(whole ?? "0") * 1000n + BigInt((fraction ?? "").padEnd(3, "0") || "0");
    if (magnitude > MAX_THOUSANDTHS) throw new QuantityError("OUT_OF_RANGE");
    return new Quantity(CREATE, sign ? -magnitude : magnitude);
  }

  /** `null` instead of an exception. */
  static tryParse(input: unknown): Quantity | null {
    if (typeof input !== "string") return null;
    try {
      return Quantity.parse(input);
    } catch (error) {
      if (error instanceof QuantityError) return null;
      throw error;
    }
  }

  static fromThousandths(thousandths: bigint): Quantity {
    if (typeof thousandths !== "bigint") throw new QuantityError("INVALID_FORMAT");
    if (thousandths > MAX_THOUSANDTHS || thousandths < -MAX_THOUSANDTHS) throw new QuantityError("OUT_OF_RANGE");
    return new Quantity(CREATE, thousandths);
  }

  static sum(values: Iterable<Quantity>): Quantity {
    let running = 0n;
    for (const value of values) running += value.#thousandths;
    return Quantity.fromThousandths(running);
  }

  /** The exact count of thousandths (for exact arithmetic in the valuation code and its tests). */
  thousandths(): bigint {
    return this.#thousandths;
  }

  add(other: Quantity): Quantity {
    return Quantity.fromThousandths(this.#thousandths + other.#thousandths);
  }

  sub(other: Quantity): Quantity {
    return Quantity.fromThousandths(this.#thousandths - other.#thousandths);
  }

  neg(): Quantity {
    return new Quantity(CREATE, -this.#thousandths);
  }

  cmp(other: Quantity): -1 | 0 | 1 {
    return this.#thousandths < other.#thousandths ? -1 : this.#thousandths > other.#thousandths ? 1 : 0;
  }

  eq(other: Quantity): boolean {
    return this.cmp(other) === 0;
  }

  lt(other: Quantity): boolean {
    return this.cmp(other) < 0;
  }

  gt(other: Quantity): boolean {
    return this.cmp(other) > 0;
  }

  isZero(): boolean {
    return this.#thousandths === 0n;
  }

  isPositive(): boolean {
    return this.#thousandths > 0n;
  }

  isNegative(): boolean {
    return this.#thousandths < 0n;
  }

  /** The canonical wire form: always three decimals, for example "12.500", "0.000", "-3.250" (what Postgres returns). */
  toString(): string {
    const negative = this.#thousandths < 0n;
    const magnitude = negative ? -this.#thousandths : this.#thousandths;
    const whole = (magnitude / 1000n).toString();
    const fraction = (magnitude % 1000n).toString().padStart(3, "0");
    return `${negative ? "-" : ""}${whole}.${fraction}`;
  }

  toJSON(): string {
    return this.toString();
  }

  /** The reading form: Indian digit grouping, trailing zeros dropped ("12,50,000", "12.5", "0"), a true minus sign. */
  format(): string {
    const negative = this.#thousandths < 0n;
    const magnitude = negative ? -this.#thousandths : this.#thousandths;
    const whole = (magnitude / 1000n).toString();
    const fraction = (magnitude % 1000n).toString().padStart(3, "0").replace(/0+$/, "");
    const head = whole.slice(0, -3);
    const tail = whole.slice(-3);
    const grouped = head === "" ? tail : `${head.replace(/\B(?=(\d{2})+(?!\d))/g, ",")},${tail}`;
    return `${negative && magnitude !== 0n ? "−" : ""}${grouped}${fraction === "" ? "" : `.${fraction}`}`;
  }

  // Money-style guard: a Quantity is never silently turned into a JavaScript number.
  valueOf(): never {
    throw new QuantityError("COERCION_FORBIDDEN");
  }

  [Symbol.toPrimitive](hint: string): string {
    if (hint === "number") throw new QuantityError("COERCION_FORBIDDEN");
    return this.toString();
  }
}

/**
 * Value divided by quantity: the average cost shown on the stock report. Exact integer arithmetic, rounded HALF UP to the
 * paisa; `null` when the quantity is not positive or the value is negative (no meaningful unit cost). Display only: no
 * posting ever uses this number.
 */
export function unitCost(value: Money, quantity: Quantity): Money | null {
  if (!quantity.isPositive() || value.isNegative()) return null;
  const hundredths = BigInt(value.toString().replace(".", ""));
  const per = quantity.thousandths();
  const rounded = (2n * hundredths * 1000n + per) / (2n * per);
  const whole = (rounded / 100n).toString();
  const cents = (rounded % 100n).toString().padStart(2, "0");
  return Money.parse(`${whole}.${cents}`);
}
