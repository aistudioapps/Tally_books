/**
 * The GST worked examples shared by the TypeScript tests (src/lib/money/gst-tax.test.ts) and the database tests
 * (tests/db/gst.test.ts), so the TypeScript mirror (`taxOn`, `computeGst`) and the SQL (`app.gst_tax_amount`,
 * `app.save_invoice_draft`) are proven to agree on the SAME cases. NOT CA-verified (docs/features/4-gst.md): these are the
 * builder's statement of the rules in the brief, hand-calculated below, not an accountant's figures.
 *
 * The rules: each tax amount is rounded HALF UP to the paisa; CGST = SGST = the HALF-rate tax (so CGST + SGST can differ
 * from the full-rate tax by one paisa); `invoice_total_only` works the tax out ONCE per rate on the sum of that rate's taxable
 * values, `per_tax_line` on EACH line and adds them up; only the final total is rounded, to the whole rupee (.50 up).
 */

/** [taxable, rate %, half?, tax]: `half` is the CGST / SGST share (half the rate). */
export const TAX_AMOUNT_CASES: readonly (readonly [taxable: string, rate: string, half: boolean, tax: string])[] = [
  ["100.00", "18", false, "18.00"],
  ["100.00", "18", true, "9.00"], // 100.00 at 18%: 9.00 CGST + 9.00 SGST
  ["33.33", "18", true, "3.00"], // 2.9997 rounds to 3.00
  ["33.33", "18", false, "6.00"], // 5.9994
  ["66.66", "18", true, "6.00"], // 5.9994
  ["66.66", "18", false, "12.00"], // 11.9988
  ["10.10", "5", false, "0.51"], // 0.505: exactly half a paisa goes up
  ["20.20", "5", false, "1.01"], // 1.010
  ["10.10", "5", true, "0.25"], // 0.2525
  ["20.20", "5", true, "0.51"], // 0.505: exactly half a paisa goes up
  ["0.10", "5", false, "0.01"], // 0.005: exactly half a paisa goes up
  ["0.10", "5", true, "0.00"], // 0.0025
  ["0.09", "5", false, "0.00"], // 0.0045: below half a paisa goes down
  ["0.20", "5", true, "0.01"], // 0.005: CGST 0.01 + SGST 0.01 = 0.02, while the full-rate tax is 0.01
  ["0.20", "5", false, "0.01"],
  ["0.01", "18", false, "0.00"], // 0.0018
  ["1.00", "0.125", false, "0.00"], // 0.00125: a rate may have three decimals
  ["10.00", "0.125", false, "0.01"], // 0.0125
  ["40.00", "0.125", false, "0.05"], // exactly 0.05
  ["0.50", "2.5", false, "0.01"], // 0.0125
  ["100.00", "0", false, "0.00"],
  ["12.34", "100", false, "12.34"],
  ["12.34", "100", true, "6.17"],
  ["0.01", "50", false, "0.01"], // 0.005 goes up
  ["0.01", "50", true, "0.00"], // 0.0025
  ["999999999999.99", "28", false, "280000000000.00"], // 279999999999.9972
];

export interface GstInvoiceCase {
  readonly name: string;
  /** Each line is quantity 1 at `amount` (so its taxable value is exactly `amount`); `rate` null = an untaxed line. */
  readonly lines: readonly { amount: string; rate: string | null }[];
  readonly interstate: boolean;
  readonly rounding: "invoice_total_only" | "per_tax_line";
  /** Per rate, in order of first use: [rate, taxable, cgst, sgst, igst]. */
  readonly rows: readonly (readonly [rate: string, taxable: string, cgst: string, sgst: string, igst: string])[];
  readonly cgst: string;
  readonly sgst: string;
  readonly igst: string;
  readonly tax: string;
  /** The sum of every line (taxed or not). */
  readonly subtotal: string;
  readonly total: string;
  readonly roundOff: string;
}

export const GST_INVOICE_CASES: readonly GstInvoiceCase[] = [
  {
    name: "100.00 at 18% inside the state (invoice_total_only)",
    lines: [{ amount: "100.00", rate: "18" }],
    interstate: false,
    rounding: "invoice_total_only",
    rows: [["18.000", "100.00", "9.00", "9.00", "0.00"]],
    cgst: "9.00",
    sgst: "9.00",
    igst: "0.00",
    tax: "18.00",
    subtotal: "100.00",
    total: "118.00",
    roundOff: "0.00",
  },
  {
    name: "100.00 at 18% inside the state (per_tax_line)",
    lines: [{ amount: "100.00", rate: "18" }],
    interstate: false,
    rounding: "per_tax_line",
    rows: [["18.000", "100.00", "9.00", "9.00", "0.00"]],
    cgst: "9.00",
    sgst: "9.00",
    igst: "0.00",
    tax: "18.00",
    subtotal: "100.00",
    total: "118.00",
    roundOff: "0.00",
  },
  {
    name: "100.00 at 18% to another state: IGST at the full rate",
    lines: [{ amount: "100.00", rate: "18" }],
    interstate: true,
    rounding: "invoice_total_only",
    rows: [["18.000", "100.00", "0.00", "0.00", "18.00"]],
    cgst: "0.00",
    sgst: "0.00",
    igst: "18.00",
    tax: "18.00",
    subtotal: "100.00",
    total: "118.00",
    roundOff: "0.00",
  },
  {
    name: "two lines of 33.33 at 18% inside the state (invoice_total_only: 66.66 at 9% = 5.9994 -> 6.00 each)",
    lines: [
      { amount: "33.33", rate: "18" },
      { amount: "33.33", rate: "18" },
    ],
    interstate: false,
    rounding: "invoice_total_only",
    rows: [["18.000", "66.66", "6.00", "6.00", "0.00"]],
    cgst: "6.00",
    sgst: "6.00",
    igst: "0.00",
    tax: "12.00",
    subtotal: "66.66",
    total: "79.00", // 66.66 + 12.00 = 78.66
    roundOff: "0.34",
  },
  {
    name: "two lines of 33.33 at 18% inside the state (per_tax_line: 2.9997 -> 3.00 each line)",
    lines: [
      { amount: "33.33", rate: "18" },
      { amount: "33.33", rate: "18" },
    ],
    interstate: false,
    rounding: "per_tax_line",
    rows: [["18.000", "66.66", "6.00", "6.00", "0.00"]],
    cgst: "6.00",
    sgst: "6.00",
    igst: "0.00",
    tax: "12.00",
    subtotal: "66.66",
    total: "79.00",
    roundOff: "0.34",
  },
  {
    name: "two lines of 33.33 at 18% to another state (invoice_total_only)",
    lines: [
      { amount: "33.33", rate: "18" },
      { amount: "33.33", rate: "18" },
    ],
    interstate: true,
    rounding: "invoice_total_only",
    rows: [["18.000", "66.66", "0.00", "0.00", "12.00"]], // 11.9988
    cgst: "0.00",
    sgst: "0.00",
    igst: "12.00",
    tax: "12.00",
    subtotal: "66.66",
    total: "79.00",
    roundOff: "0.34",
  },
  {
    name: "the two options differ by a paisa: two lines of 10.10 at 5% to another state (invoice_total_only: 1.01)",
    lines: [
      { amount: "10.10", rate: "5" },
      { amount: "10.10", rate: "5" },
    ],
    interstate: true,
    rounding: "invoice_total_only",
    rows: [["5.000", "20.20", "0.00", "0.00", "1.01"]], // 20.20 x 5% = 1.010
    cgst: "0.00",
    sgst: "0.00",
    igst: "1.01",
    tax: "1.01",
    subtotal: "20.20",
    total: "21.00", // 21.21
    roundOff: "-0.21",
  },
  {
    name: "the two options differ by a paisa: two lines of 10.10 at 5% to another state (per_tax_line: 0.51 + 0.51)",
    lines: [
      { amount: "10.10", rate: "5" },
      { amount: "10.10", rate: "5" },
    ],
    interstate: true,
    rounding: "per_tax_line",
    rows: [["5.000", "20.20", "0.00", "0.00", "1.02"]], // each line 0.505: half a paisa goes up
    cgst: "0.00",
    sgst: "0.00",
    igst: "1.02",
    tax: "1.02",
    subtotal: "20.20",
    total: "21.00", // 21.22
    roundOff: "-0.22",
  },
  {
    name: "two lines of 10.10 at 5% inside the state (invoice_total_only: 0.505 -> 0.51 each)",
    lines: [
      { amount: "10.10", rate: "5" },
      { amount: "10.10", rate: "5" },
    ],
    interstate: false,
    rounding: "invoice_total_only",
    rows: [["5.000", "20.20", "0.51", "0.51", "0.00"]],
    cgst: "0.51",
    sgst: "0.51",
    igst: "0.00",
    tax: "1.02",
    subtotal: "20.20",
    total: "21.00", // 21.22
    roundOff: "-0.22",
  },
  {
    name: "two lines of 10.10 at 5% inside the state (per_tax_line: 0.2525 -> 0.25 each line)",
    lines: [
      { amount: "10.10", rate: "5" },
      { amount: "10.10", rate: "5" },
    ],
    interstate: false,
    rounding: "per_tax_line",
    rows: [["5.000", "20.20", "0.50", "0.50", "0.00"]],
    cgst: "0.50",
    sgst: "0.50",
    igst: "0.00",
    tax: "1.00",
    subtotal: "20.20",
    total: "21.00", // 21.20
    roundOff: "-0.20",
  },
  {
    name: "mixed rates and an untaxed line inside the state (invoice_total_only)",
    lines: [
      { amount: "100.00", rate: "5" },
      { amount: "200.00", rate: "18" },
      { amount: "50.00", rate: null },
    ],
    interstate: false,
    rounding: "invoice_total_only",
    rows: [
      ["5.000", "100.00", "2.50", "2.50", "0.00"],
      ["18.000", "200.00", "18.00", "18.00", "0.00"],
    ],
    cgst: "20.50",
    sgst: "20.50",
    igst: "0.00",
    tax: "41.00",
    subtotal: "350.00",
    total: "391.00",
    roundOff: "0.00",
  },
  {
    name: "mixed rates and an untaxed line to another state (per_tax_line)",
    lines: [
      { amount: "100.00", rate: "5" },
      { amount: "200.00", rate: "18" },
      { amount: "50.00", rate: null },
    ],
    interstate: true,
    rounding: "per_tax_line",
    rows: [
      ["5.000", "100.00", "0.00", "0.00", "5.00"],
      ["18.000", "200.00", "0.00", "0.00", "36.00"],
    ],
    cgst: "0.00",
    sgst: "0.00",
    igst: "41.00",
    tax: "41.00",
    subtotal: "350.00",
    total: "391.00",
    roundOff: "0.00",
  },
  {
    name: "the total lands on exactly .50 and goes up: 50.00 at 1% inside the state",
    lines: [{ amount: "50.00", rate: "1" }],
    interstate: false,
    rounding: "invoice_total_only",
    rows: [["1.000", "50.00", "0.25", "0.25", "0.00"]],
    cgst: "0.25",
    sgst: "0.25",
    igst: "0.00",
    tax: "0.50",
    subtotal: "50.00",
    total: "51.00", // 50.50
    roundOff: "0.50",
  },
  {
    name: "CGST + SGST can differ from the full-rate tax by one paisa: 0.20 at 5% (plus a plain line so the total is not zero)",
    lines: [
      { amount: "0.20", rate: "5" },
      { amount: "100.00", rate: null },
    ],
    interstate: false,
    rounding: "invoice_total_only",
    rows: [["5.000", "0.20", "0.01", "0.01", "0.00"]], // full rate 0.01, but 0.005 -> 0.01 twice
    cgst: "0.01",
    sgst: "0.01",
    igst: "0.00",
    tax: "0.02",
    subtotal: "100.20",
    total: "100.00", // 100.22
    roundOff: "-0.22",
  },
  {
    name: "a zero rate is a taxed line with no tax: 100.00 at 0% inside the state",
    lines: [{ amount: "100.00", rate: "0" }],
    interstate: false,
    rounding: "invoice_total_only",
    rows: [["0.000", "100.00", "0.00", "0.00", "0.00"]],
    cgst: "0.00",
    sgst: "0.00",
    igst: "0.00",
    tax: "0.00",
    subtotal: "100.00",
    total: "100.00",
    roundOff: "0.00",
  },
];
