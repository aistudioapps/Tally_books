/**
 * Pure, browser-safe parts of the GST module (Phase 4, D-065; docs/features/4-gst.md). Nothing here touches a database, a
 * session or a company id, so the Settings forms (Client Components) take these labels and limits from here, and the
 * report code takes its sums from here, instead of keeping second copies.
 *
 * EVERYTHING in this module is a working rule, NOT CA-verified. The wording never claims the books are "compliant",
 * "GST-ready" or "filing-ready": the report is a working paper, not a return.
 *
 * MONEY: every amount is a decimal STRING ("1234.50") and every sum is `Money` (BigInt paise); no JavaScript number.
 */
import { gstStateLabel } from "@/lib/gst/states";
import { Money } from "@/lib/money";

/** Printed on the GST report and on every working paper: what the report is and is not. */
export const WORKING_PAPER_LABEL = "Working paper, not a return";
/** The first line of every CSV working paper. */
export const NOT_GSTN_FORMAT_LABEL = "Working paper, not the GSTN upload format";
/** The standing note under every GST setting and report. */
export const NOT_CA_VERIFIED_NOTE =
  "These GST rules are working rules that your Chartered Accountant has not verified. Check them before you rely on a figure.";

export const REGISTRATION_TYPES = ["regular", "composition", "unregistered"] as const;
export type RegistrationType = (typeof REGISTRATION_TYPES)[number];

export const REGISTRATION_LABELS: Readonly<Record<RegistrationType, string>> = {
  regular: "Regular",
  composition: "Composition",
  unregistered: "Unregistered",
};

export function isRegistrationType(value: unknown): value is RegistrationType {
  return typeof value === "string" && (REGISTRATION_TYPES as readonly string[]).includes(value);
}

/** What each registration type means in this application (only Regular charges tax; the others get a plain invoice). */
export const REGISTRATION_HELP: Readonly<Record<RegistrationType, string>> = {
  regular: "Tax invoices show CGST, SGST or IGST. A GSTIN is required before any invoice can carry tax.",
  composition: "Invoices stay plain (no tax is worked out). Composition tax and returns are not built.",
  unregistered: "Invoices stay plain (no tax is worked out).",
};

export const TAX_ROUNDING_LABELS: Readonly<Record<string, string>> = {
  invoice_total_only: "Round the invoice total only",
  per_tax_line: "Round each tax line",
};

export const GST_SCOPE_LABELS: Readonly<Record<string, string>> = {
  tax_invoice_only: "Tax invoices only",
  tax_invoice_plus_returns: "Tax invoices and return working papers",
};

/** The six ledgers GST is posted to. Output = a liability (tax collected), input = an asset (tax paid on purchases). */
export const GST_LEDGER_KEYS = [
  "outputCgst",
  "outputSgst",
  "outputIgst",
  "inputCgst",
  "inputSgst",
  "inputIgst",
] as const;
export type GstLedgerKey = (typeof GST_LEDGER_KEYS)[number];

export interface GstLedgerSpec {
  key: GstLedgerKey;
  label: string;
  /** The class the ledger's group must have (the database refuses anything else). */
  nature: "liability" | "asset";
  /** The name the one-step "create the six ledgers" gives it. */
  suggestedName: string;
}

export const GST_LEDGER_SPECS: readonly GstLedgerSpec[] = [
  { key: "outputCgst", label: "Output CGST", nature: "liability", suggestedName: "Output CGST" },
  { key: "outputSgst", label: "Output SGST", nature: "liability", suggestedName: "Output SGST" },
  { key: "outputIgst", label: "Output IGST", nature: "liability", suggestedName: "Output IGST" },
  { key: "inputCgst", label: "Input CGST", nature: "asset", suggestedName: "Input CGST" },
  { key: "inputSgst", label: "Input SGST", nature: "asset", suggestedName: "Input SGST" },
  { key: "inputIgst", label: "Input IGST", nature: "asset", suggestedName: "Input IGST" },
];

/** The limits of a tax rate's name (the database has the same ones). */
export const MAX_TAX_RATE_NAME_LENGTH = 40;
/** A percentage from 0 to 100 with at most three decimals ("18", "2.5", "0.125"). */
export const TAX_RATE_PATTERN = /^(?:100(?:\.0{1,3})?|(?:[0-9]{1,2})(?:\.[0-9]{1,3})?)$/;
/** An HSN or SAC code: 4, 6 or 8 digits. */
export const HSN_PATTERN = /^(?:[0-9]{4}|[0-9]{6}|[0-9]{8})$/;

/** The company has to be Regular AND have a GSTIN before an invoice can carry tax. */
export function chargesTax(registration: { type: string; gstin: string | null } | null): boolean {
  return registration !== null && registration.type === "regular" && registration.gstin !== null;
}

// ---------------------------------------------------------------------------------------------------------------------
// The report (working paper)
// ---------------------------------------------------------------------------------------------------------------------

/** One row of an invoice-by-rate listing as read from the books: signed (a reversal row is negative). Decimal STRINGS. */
export interface GstEventRow {
  /** "sales" (outward) or "purchase" (inward). */
  kind: "sales" | "purchase";
  /**
   * "invoice" = the invoice itself, dated by its own date; "reversal" = its reversal voucher, negative, dated by the reversal.
   * "note" = a credit note (against a sales invoice) or a debit note (against a purchase bill), negative, dated by the note's own
   * date; "note_reversal" = the reversal voucher of a note, positive, dated by the reversal (Phase 3d, D-068).
   */
  document: GstDocument;
  /** The document's own number (the invoice's, the note's, or the reversal voucher's) and date. */
  number: string | null;
  date: string;
  /** The invoice this row is about (for a reversal row: the invoice that was reversed; for a note row: the invoice the note is against). */
  invoiceNumber: string | null;
  invoiceDate: string;
  partyName: string;
  /** The party's GSTIN and state as SAVED on the invoice (`null` = an unregistered party or none set). */
  partyGstin: string | null;
  partyState: string | null;
  place: string;
  companyState: string;
  /** "18.000". */
  ratePercent: string;
  taxable: string;
  cgst: string;
  sgst: string;
  igst: string;
  /** The whole document's total (signed); only on the first rate row of a document, `null` on the others (so a column adds up). */
  invoiceTotal: string | null;
}

/** What a GST event row is: an invoice, its reversal, a credit or debit note, or the reversal of a note. */
export const GST_DOCUMENTS = ["invoice", "reversal", "note", "note_reversal"] as const;
export type GstDocument = (typeof GST_DOCUMENTS)[number];

export function isGstDocument(value: unknown): value is GstDocument {
  return typeof value === "string" && (GST_DOCUMENTS as readonly string[]).includes(value);
}

/** The rows of one rate, summed. */
export interface GstRateTotals {
  ratePercent: string;
  taxable: string;
  cgst: string;
  sgst: string;
  igst: string;
  /** CGST + SGST + IGST. */
  tax: string;
}

export interface GstSideTotals {
  taxable: string;
  cgst: string;
  sgst: string;
  igst: string;
  tax: string;
}

const ZERO = Money.ZERO;

interface Accumulator {
  taxable: Money;
  cgst: Money;
  sgst: Money;
  igst: Money;
}

const emptyAccumulator = (): Accumulator => ({ taxable: ZERO, cgst: ZERO, sgst: ZERO, igst: ZERO });

function addRow(into: Accumulator, row: Pick<GstEventRow, "taxable" | "cgst" | "sgst" | "igst">): void {
  into.taxable = into.taxable.add(Money.parse(row.taxable));
  into.cgst = into.cgst.add(Money.parse(row.cgst));
  into.sgst = into.sgst.add(Money.parse(row.sgst));
  into.igst = into.igst.add(Money.parse(row.igst));
}

const taxOfAccumulator = (a: Accumulator): Money => a.cgst.add(a.sgst).add(a.igst);

function toTotals(a: Accumulator): GstSideTotals {
  return {
    taxable: a.taxable.toString(),
    cgst: a.cgst.toString(),
    sgst: a.sgst.toString(),
    igst: a.igst.toString(),
    tax: taxOfAccumulator(a).toString(),
  };
}

/** Rate keys compare as numbers: "5.000" before "18.000" (the text is always `digits.3digits`). */
export const compareRates = (a: string, b: string): number => {
  const [aw = "0", af = "000"] = a.split(".");
  const [bw = "0", bf = "000"] = b.split(".");
  const wholeDifference = Number.parseInt(aw, 10) - Number.parseInt(bw, 10);
  return wholeDifference !== 0 ? wholeDifference : Number.parseInt(af, 10) - Number.parseInt(bf, 10);
};

/** The rows of one kind summed by rate (ascending) and in total. Zero rows (an invoice fully reversed) are kept: they show it happened. */
export function summariseByRate(
  rows: readonly Pick<GstEventRow, "ratePercent" | "taxable" | "cgst" | "sgst" | "igst">[],
): { byRate: GstRateTotals[]; total: GstSideTotals } {
  const perRate = new Map<string, Accumulator>();
  const all = emptyAccumulator();
  for (const row of rows) {
    const bucket = perRate.get(row.ratePercent) ?? emptyAccumulator();
    addRow(bucket, row);
    perRate.set(row.ratePercent, bucket);
    addRow(all, row);
  }
  const byRate = [...perRate.entries()]
    .sort(([a], [b]) => compareRates(a, b))
    .map(([ratePercent, a]) => ({ ratePercent, ...toTotals(a) }));
  return { byRate, total: toTotals(all) };
}

/** `first` less `second` as an exact decimal string ("12.50" less "20.00" is "-7.50"): a decimal helper, never a JavaScript number. */
export function lessBy(first: string, second: string): string {
  return Money.parse(first).sub(Money.parse(second)).toString();
}

/** Output minus input, per head and in total: what the period's tax comes to before any input-credit rule (none is built). */
export function netOf(
  output: Pick<GstSideTotals, "cgst" | "sgst" | "igst">,
  input: Pick<GstSideTotals, "cgst" | "sgst" | "igst">,
): { cgst: string; sgst: string; igst: string; tax: string } {
  const cgst = Money.parse(output.cgst).sub(Money.parse(input.cgst));
  const sgst = Money.parse(output.sgst).sub(Money.parse(input.sgst));
  const igst = Money.parse(output.igst).sub(Money.parse(input.igst));
  return {
    cgst: cgst.toString(),
    sgst: sgst.toString(),
    igst: igst.toString(),
    tax: cgst.add(sgst).add(igst).toString(),
  };
}

/** Counts of the documents behind the rows (an invoice with several rates is still one document). */
export function countDocuments(
  rows: readonly GstEventRow[],
  kind: "sales" | "purchase",
): { invoices: number; reversals: number } {
  const seenInvoices = new Set<string>();
  const seenReversals = new Set<string>();
  for (const row of rows) {
    if (row.kind !== kind) continue;
    // A note row belongs to `countNotes`: it is neither an invoice nor the reversal of one.
    if (row.document !== "invoice" && row.document !== "reversal") continue;
    const key = `${row.invoiceDate}|${row.invoiceNumber ?? ""}|${row.number ?? ""}`;
    (row.document === "invoice" ? seenInvoices : seenReversals).add(key);
  }
  return { invoices: seenInvoices.size, reversals: seenReversals.size };
}

/**
 * Counts of the credit/debit notes behind the rows and of the reversals of notes (a note with several rates is still one document).
 * Kept apart from `countDocuments`, whose result is unchanged by notes.
 */
export function countNotes(
  rows: readonly GstEventRow[],
  kind: "sales" | "purchase",
): { notes: number; noteReversals: number } {
  const seenNotes = new Set<string>();
  const seenReversals = new Set<string>();
  for (const row of rows) {
    if (row.kind !== kind) continue;
    if (row.document !== "note" && row.document !== "note_reversal") continue;
    const key = `${row.date}|${row.invoiceNumber ?? ""}|${row.number ?? ""}`;
    (row.document === "note" ? seenNotes : seenReversals).add(key);
  }
  return { notes: seenNotes.size, noteReversals: seenReversals.size };
}

/** The label of a row's document in a register: an invoice, a reversal, a credit note (outward), a debit note (inward). */
export function documentLabel(row: Pick<GstEventRow, "document" | "kind">): string {
  switch (row.document) {
    case "invoice":
      return "Invoice";
    case "reversal":
      return "Reversal";
    case "note":
      return row.kind === "sales" ? "Credit note" : "Debit note";
    case "note_reversal":
      return "Note reversal";
  }
}

/** "Intra-State" or "Inter-State": the place of supply against the company's state, in the words of the register. */
export const supplyTypeOf = (row: Pick<GstEventRow, "place" | "companyState">): string =>
  row.place === row.companyState ? "Intra-State" : "Inter-State";

/** "27 Maharashtra", for a state column. */
export const stateText = (code: string | null): string => gstStateLabel(code);

// ---------------------------------------------------------------------------------------------------------------------
// The HSN summary
// ---------------------------------------------------------------------------------------------------------------------

/** One row of the HSN summary of outward supplies: signed values, a reversal row is negative. Decimal STRINGS. */
export interface HsnRow {
  /** "" = the line had no HSN/SAC. */
  hsn: string;
  /** The item's unit, "" = a plain line without an item. */
  unit: string;
  ratePercent: string;
  quantity: string;
  taxable: string;
  /**
   * The tax of these lines. Known EXACTLY only when every invoice behind the row was saved under "round each tax line"
   * (each line then carries its own tax); under "round the invoice total only" the tax is worked out once per rate, not per
   * line, so a per-HSN figure would be a guess. `null` = not known exactly.
   */
  cgst: string | null;
  sgst: string | null;
  igst: string | null;
}

/** Why the tax columns of an HSN row can be empty (printed under the working paper). */
export const HSN_TAX_NOTE =
  "The tax of a line is stored only for invoices saved under the option to round each tax line. For other invoices the tax is worked out once per rate, so it cannot be split exactly by HSN or SAC and its columns are left empty.";
