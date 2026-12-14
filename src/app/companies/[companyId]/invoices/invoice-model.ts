import { KG_MESSAGES } from "@/lib/kg-errors";
import {
  checkLine,
  computeGst,
  formatInr,
  invoiceWithTax,
  Money,
  MoneyError,
  previewTotals,
  Quantity,
  type GstComputation,
  type TaxRounding,
  type TotalsPreview,
} from "@/lib/money";
import { MAX_INVOICE_LINES } from "@/components/invoices/invoice-pure";
import type { FormState } from "../../_components/form-ui";

/**
 * Plain, client-safe shapes and helpers for the invoice entry form. The pages (Server Components) pass data down as
 * props; nothing here touches the server or a database.
 *
 * MONEY: quantities, rates and amounts are decimal STRINGS. The exact line amount, the subtotal, the whole-rupee total and
 * the round-off come from `previewTotals` / `checkLine` of `@/lib/money` (BigInt, CA-12: only the final total is rounded; a
 * line amount that is not exact to the paisa is REFUSED, never rounded). The only arithmetic written here is the exact
 * product shown to explain a refusal, done in BigInt.
 */

export interface InvoiceLineState {
  /** A stable identity for React and for moving focus; never sent to the server. */
  key: string;
  description: string;
  quantity: string;
  rate: string;
  ledgerId: string;
  /** Shown when `ledgerId` is not among the active ledgers (a ledger deactivated after the draft was saved). */
  ledgerLabel: string;
  /** Bumped when the FORM (not the person) sets the ledger, so the ledger picker shows the new name. */
  ledgerSync?: number;
  /** The item sold or bought on this line (Phase 3b, D-064); "" or absent = a plain line. */
  itemId?: string;
  /** Shown when `itemId` is not among the active items (an item deactivated after the draft was saved). */
  itemLabel?: string;
  /** GST (Phase 4): the tax rate picked for this line (a rate of the company); "" or absent = an untaxed line. */
  taxRateId?: string;
  /** The percentage saved with the line ("18.000"): a draft whose rate was deactivated since still shows and counts it. */
  taxRatePercent?: string;
  /** The saved rate's name, shown when `taxRateId` is not among the active rates. */
  taxRateLabel?: string;
  /** GST: the HSN/SAC typed for the line ("" = take the item's, or none). Not CA-verified. */
  hsnSac?: string;
}

/** An HSN or SAC code: 4, 6 or 8 digits. */
const HSN_SAC = /^(?:\d{4}|\d{6}|\d{8})$/;

/** An active item for the line's item picker (decimal STRINGS: quantities and rates are never numbers here). */
export interface ItemChoice {
  id: string;
  name: string;
  code: string | null;
  unit: string;
  /** The item's default rates; `null` = none set. */
  saleRate: string | null;
  purchaseRate: string | null;
  /** The quantity on hand now ("12.500"). */
  onHand: string;
  /** GST (Phase 4): the item's HSN/SAC and default tax rate id; a SUGGESTION for a new line, never applied by the database. */
  hsnSac?: string | null;
  defaultTaxRateId?: string | null;
}

/** An active tax rate for the line's rate picker. */
export interface TaxRateChoice {
  id: string;
  name: string;
  /** "18.000". */
  ratePercent: string;
}

/** What the live tax summary needs: the rates by id, the company's rounding option and whether the place of supply is another state. */
export interface GstContext {
  rateById: ReadonlyMap<string, string>;
  rounding: TaxRounding;
  interstate: boolean;
}

/**
 * What choosing an item does to a line: the item is set, and a description or a rate nobody typed yet is filled in with the
 * item's name and its default rate for this kind of document (both stay editable). Nothing is ever overwritten.
 */
export function itemPatch(
  line: InvoiceLineState,
  item: ItemChoice | undefined,
  kind: "sales" | "purchase",
  /** The ids of the company's ACTIVE tax rates when it charges GST; absent = no GST suggestions. */
  taxRateIds?: ReadonlySet<string>,
): Partial<InvoiceLineState> {
  if (!item) return { itemId: "", itemLabel: "" };
  const rate = kind === "sales" ? item.saleRate : item.purchaseRate;
  const suggestRate =
    taxRateIds !== undefined &&
    (line.taxRateId ?? "") === "" &&
    item.defaultTaxRateId != null &&
    taxRateIds.has(item.defaultTaxRateId);
  return {
    itemId: item.id,
    itemLabel: item.name,
    ...(line.description.trim() === "" ? { description: item.name } : {}),
    ...(line.rate.trim() === "" && rate !== null ? { rate } : {}),
    ...(suggestRate && item.defaultTaxRateId != null ? { taxRateId: item.defaultTaxRateId } : {}),
    ...(taxRateIds !== undefined && (line.hsnSac ?? "").trim() === "" && item.hsnSac ? { hsnSac: item.hsnSac } : {}),
  };
}

/** Is the typed quantity more than what is on hand ("12.500")? A hint beside a sales line; the database decides at posting. */
export function exceedsOnHand(quantity: string, onHand: string): boolean {
  const wanted = Quantity.tryParse(canonicalDecimal(quantity));
  const have = Quantity.tryParse(onHand);
  return wanted !== null && have !== null && wanted.gt(have);
}

/** A purchase line for an item is posted to the Inventory ledger by the database: it needs no ledger of its own. */
export function needsNoLedger(line: InvoiceLineState, kind: "sales" | "purchase" | undefined): boolean {
  return kind === "purchase" && (line.itemId ?? "") !== "";
}

export const INITIAL_ROWS = 3;
export const MIN_ROWS = 1;
export const MAX_ROWS = MAX_INVOICE_LINES;

export function emptyLine(key: string, ledgerId = "", ledgerLabel = ""): InvoiceLineState {
  return { key, description: "", quantity: "", rate: "", ledgerId, ledgerLabel };
}

/** At least `INITIAL_ROWS` rows for a new document, at least one for a saved draft. Keys continue the sequence. */
export function padRows(lines: readonly InvoiceLineState[], minimum = INITIAL_ROWS): InvoiceLineState[] {
  const rows = [...lines];
  while (rows.length < minimum) rows.push(emptyLine(`line-${rows.length}`));
  return rows;
}

/** A row nobody has started: the ledger is ignored because a new row may carry the previous row's ledger. */
export function isBlankLine(line: InvoiceLineState): boolean {
  return line.description.trim() === "" && line.quantity.trim() === "" && line.rate.trim() === "";
}

// ---------------------------------------------------------------------------------------------------------------
// Typing a quantity or a rate
// ---------------------------------------------------------------------------------------------------------------

const INDIAN_GROUPING = /^\d{1,3}(,\d{2})*,\d{3}(\.\d*)?$/;
const WESTERN_GROUPING = /^\d{1,3}(,\d{3})+(\.\d*)?$/;
const QUANTITY = /^([0-9]{1,12})(?:\.([0-9]{1,3}))?$/;
const RATE = /^([0-9]{1,16})(?:\.([0-9]{1,2}))?$/;

/**
 * What a person typed as a plain decimal string: "1,50,000.5" becomes "150000.5", ".5" becomes "0.5", "5." becomes "5".
 * Never rounds and never drops a digit. Text that is not a plain decimal is returned trimmed, unchanged, so the checks
 * below can refuse it.
 */
export function canonicalDecimal(raw: string): string {
  const typed = raw.trim();
  if (typed === "") return "";
  let plain = typed;
  if (plain.includes(",")) {
    if (!INDIAN_GROUPING.test(plain) && !WESTERN_GROUPING.test(plain)) return typed;
    plain = plain.replaceAll(",", "");
  }
  const match = /^(\d*)(?:\.(\d*))?$/.exec(plain);
  const wholePart = match?.[1] ?? "";
  const fractionPart = match?.[2] ?? "";
  if (!match || (wholePart === "" && fractionPart === "")) return typed;
  const whole = wholePart.replace(/^0+(?=\d)/, "") || "0";
  return fractionPart === "" ? whole : `${whole}.${fractionPart}`;
}

/**
 * A quantity from the database ("2.500") as it is shown and edited: trailing zeros of the fraction are dropped ("2.5",
 * "10"). Pure text work on the decimal string; the value is never changed and never goes through a JavaScript number.
 */
export function showQuantity(text: string): string {
  return /^\d+\.\d+$/.test(text) ? text.replace(/\.?0+$/, "") : text;
}

/** Quantity x rate written out EXACTLY ("16.665"), for explaining a refusal. `null` when either text is not valid. */
export function exactProduct(quantity: string, rate: string): string | null {
  const q = QUANTITY.exec(canonicalDecimal(quantity));
  const r = RATE.exec(canonicalDecimal(rate));
  if (!q || !r) return null;
  const thousandths = BigInt(`${q[1]}${(q[2] ?? "").padEnd(3, "0")}`);
  const hundredths = BigInt(`${r[1]}${(r[2] ?? "").padEnd(2, "0")}`);
  const product = (thousandths * hundredths).toString().padStart(6, "0"); // hundred-thousandths of a rupee
  const whole = product.slice(0, -5);
  const fraction = product.slice(-5).replace(/0+$/, "").padEnd(2, "0");
  return `${whole}.${fraction}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Problems of one row
// ---------------------------------------------------------------------------------------------------------------

export interface RowIssue {
  field: "description" | "quantity" | "rate" | "ledger" | "amount" | "hsn";
  message: string;
}

const QUANTITY_MESSAGE = KG_MESSAGES.kg_invalid_quantity;
const RATE_MESSAGE = KG_MESSAGES.kg_invalid_rate;

function quantityValid(raw: string): boolean {
  const text = canonicalDecimal(raw);
  const match = QUANTITY.exec(text);
  return match !== null && /[1-9]/.test(`${match[1]}${match[2] ?? ""}`);
}

function rateValid(raw: string): boolean {
  return RATE.test(canonicalDecimal(raw));
}

/**
 * Problems of one row. Something unreadable is always reported (it can never be saved), and so is a product that is not
 * exact to the paisa (with the exact product, so the person can change the quantity or the rate). With `strict` (after a
 * failed save) what is merely missing is reported too: a description, a quantity, a rate or a ledger.
 */
export function rowIssues(
  line: InvoiceLineState,
  strict: boolean,
  kind?: "sales" | "purchase",
  /** A business document (quotation, order) has no ledger on its lines: pass `false` and none is asked for. */
  ledgerRequired = true,
): RowIssue[] {
  if (isBlankLine(line)) return [];
  const issues: RowIssue[] = [];
  if (strict && line.description.trim() === "") {
    issues.push({ field: "description", message: KG_MESSAGES.kg_invalid_line_description });
  }
  const hasQuantity = line.quantity.trim() !== "";
  const hasRate = line.rate.trim() !== "";
  if (hasQuantity ? !quantityValid(line.quantity) : strict)
    issues.push({ field: "quantity", message: QUANTITY_MESSAGE });
  if (hasRate ? !rateValid(line.rate) : strict) issues.push({ field: "rate", message: RATE_MESSAGE });
  if (hasQuantity && hasRate && quantityValid(line.quantity) && rateValid(line.rate)) {
    const checked = checkLine(canonicalDecimal(line.quantity), canonicalDecimal(line.rate));
    if (!checked.ok) {
      if (checked.problem === "inexact") {
        const exact = exactProduct(line.quantity, line.rate);
        issues.push({
          field: "amount",
          message: `${KG_MESSAGES.kg_line_amount_inexact}${exact ? ` The exact product is ${exact}.` : ""}`,
        });
      } else if (checked.problem === "zero") {
        issues.push({ field: "amount", message: KG_MESSAGES.kg_line_amount_zero });
      } else if (checked.problem === "out_of_range") {
        issues.push({ field: "amount", message: "That amount is too large." });
      }
    }
  }
  if (ledgerRequired && strict && line.ledgerId === "" && !needsNoLedger(line, kind)) {
    issues.push({ field: "ledger", message: "Choose a ledger from the list." });
  }
  // The HSN/SAC is optional, but when typed it must be 4, 6 or 8 digits (the database refuses anything else).
  const hsn = (line.hsnSac ?? "").trim();
  if (hsn !== "" && !HSN_SAC.test(hsn)) issues.push({ field: "hsn", message: KG_MESSAGES.kg_invalid_hsn });
  return issues;
}

// ---------------------------------------------------------------------------------------------------------------
// Totals (live)
// ---------------------------------------------------------------------------------------------------------------

export interface InvoiceTotals {
  /**
   * The exact line amounts, the subtotal (the taxable value of every line), and the TOTAL: with GST the total is the subtotal
   * plus the tax, rounded once to the whole rupee (CA-12), and `roundOff` is total less subtotal less tax.
   */
  preview: TotalsPreview;
  /** GST (Phase 4): the tax of the lines that carry a rate; `null` for an untaxed document (no line has a rate). */
  tax: GstComputation | null;
  /** Rows the person has started (blank rows are left out of every total). */
  filledLines: number;
  /** The exact amount of each started row by its key; `null` where the row has a problem or is incomplete. */
  amountByKey: ReadonlyMap<string, Money | null>;
}

/** The percentage of a line's tax rate ("18.000"), or `null` for an untaxed line. */
export function lineRatePercent(line: InvoiceLineState, rateById: ReadonlyMap<string, string>): string | null {
  const id = line.taxRateId ?? "";
  if (id === "") return null;
  return rateById.get(id) ?? line.taxRatePercent ?? null;
}

/**
 * The exact line amounts, the subtotal, the whole-rupee total and the round-off of what is typed so far. With a `gst` context
 * (the company is Regular with a GSTIN) and at least one line carrying a rate, the tax is worked out EXACTLY as the database
 * does (`computeGst`: per rate on the summed taxable value, or per line, under the company's option) and the total becomes
 * subtotal plus tax rounded ONCE to the whole rupee. Without a rate on any line this is exactly the untaxed totals.
 */
export function computeInvoiceTotals(lines: readonly InvoiceLineState[], gst?: GstContext | null): InvoiceTotals {
  const filled = lines.filter((l) => !isBlankLine(l));
  const preview = previewTotals(
    filled.map((l) => ({ quantity: canonicalDecimal(l.quantity), rate: canonicalDecimal(l.rate) })),
  );
  const amountByKey = new Map<string, Money | null>();
  filled.forEach((l, index) => amountByKey.set(l.key, preview.amounts[index] ?? null));
  const rates = gst ? filled.map((l) => lineRatePercent(l, gst.rateById)) : [];
  if (!gst || rates.every((r) => r === null)) return { preview, tax: null, filledLines: filled.length, amountByKey };
  try {
    const tax = computeGst({
      lines: filled.map((_, index) => ({ taxable: preview.amounts[index] ?? null, rate: rates[index] ?? null })),
      rounding: gst.rounding,
      interstate: gst.interstate,
    });
    if (preview.blocker === "out_of_range") return { preview, tax, filledLines: filled.length, amountByKey };
    const whole = invoiceWithTax(preview.subtotal, tax.tax);
    const blocker = preview.blocker === null && whole.total.isZero() ? "total_zero" : preview.blocker;
    return {
      preview: { ...preview, total: whole.total, roundOff: whole.roundOff, blocker },
      tax,
      filledLines: filled.length,
      amountByKey,
    };
  } catch (error) {
    if (!(error instanceof MoneyError)) throw error;
    // The tax or the total is beyond the supported range: nothing can be promised.
    return {
      preview: { ...preview, total: Money.ZERO, roundOff: Money.ZERO, blocker: "out_of_range" },
      tax: null,
      filledLines: filled.length,
      amountByKey,
    };
  }
}

/** "+0.50", "-0.49" or "0.00": the round-off with its sign, in plain words-free notation (no Dr / Cr). */
export function signedRoundOff(roundOff: Money): string {
  if (roundOff.isZero()) return formatInr(roundOff);
  return `${roundOff.isNegative() ? "-" : "+"}${formatInr(roundOff.abs())}`;
}

/** The one sentence under the totals that says whether the document can be saved, from the first blocker. */
export function blockerText(totals: InvoiceTotals): string {
  if (totals.filledLines === 0) return "Add at least one line.";
  switch (totals.preview.blocker) {
    case "line_problem":
      return "Fix the lines marked above before saving.";
    case "total_zero":
      return KG_MESSAGES.kg_invoice_total_zero;
    case "out_of_range":
      return "The total is too large.";
    case "no_lines":
      return "Add at least one line.";
    default:
      return "";
  }
}

// ---------------------------------------------------------------------------------------------------------------
// What is sent to the server
// ---------------------------------------------------------------------------------------------------------------

/** A line as the server action reads it: trimmed text, canonical decimal strings. */
export interface WireInvoiceLine {
  description: string;
  quantity: string;
  rate: string;
  ledgerId: string;
  /** Present only on an item line. */
  itemId?: string;
  /** GST: present only on a taxed line (the picked rate) and when an HSN/SAC was typed. */
  taxRateId?: string;
  hsnSac?: string;
}

export interface LineProblemText {
  /** The row position the person sees (1-based). */
  row: number;
  message: string;
}

/**
 * Turns the grid into what is saved: blank rows are dropped, every other row must be complete and exact. Problems are
 * listed per row so the person can fix them before anything is sent. The database stays the authority.
 */
export function prepareLines(
  lines: readonly InvoiceLineState[],
  kind?: "sales" | "purchase",
  /** `false` for a business document: its lines have no ledger (the wire line then carries an empty `ledgerId` to drop). */
  ledgerRequired = true,
): {
  lines: WireInvoiceLine[];
  problems: LineProblemText[];
} {
  const wire: WireInvoiceLine[] = [];
  const problems: LineProblemText[] = [];
  lines.forEach((line, index) => {
    if (isBlankLine(line)) return;
    const row = index + 1;
    const issues = rowIssues(line, true, kind, ledgerRequired);
    if (issues.length > 0) {
      for (const issue of issues) problems.push({ row, message: `Line ${row}: ${issue.message}` });
      return;
    }
    wire.push({
      description: line.description.trim(),
      quantity: canonicalDecimal(line.quantity),
      rate: canonicalDecimal(line.rate),
      // The database posts a purchase item line to the Inventory ledger: no ledger is sent for it.
      ledgerId: !ledgerRequired || needsNoLedger(line, kind) ? "" : line.ledgerId,
      ...((line.itemId ?? "") !== "" ? { itemId: line.itemId } : {}),
      ...((line.taxRateId ?? "") !== "" ? { taxRateId: line.taxRateId } : {}),
      ...((line.hsnSac ?? "").trim() !== "" ? { hsnSac: (line.hsnSac ?? "").trim() } : {}),
    });
  });
  if (wire.length === 0 && problems.length === 0) problems.push({ row: 1, message: "Add at least one line." });
  return { lines: wire, problems };
}

// ---------------------------------------------------------------------------------------------------------------
// Form state returned by the server actions
// ---------------------------------------------------------------------------------------------------------------

/** What an action returns to a form. `token` lets the form add a helpful link (for example to Financial years). */
export interface InvoiceActionState extends FormState {
  token?: string | null;
}
export const INITIAL_INVOICE_STATE: InvoiceActionState = { error: null };

/** A saved line as the server returns it for editing. */
export function lineFromSaved(
  key: string,
  saved: {
    description: string;
    quantity: string;
    rate: string;
    ledgerId: string;
    ledgerName: string;
    itemId?: string | null;
    itemName?: string | null;
    taxRateId?: string | null;
    taxRatePercent?: string | null;
    taxRateName?: string | null;
    hsnSac?: string | null;
  },
): InvoiceLineState {
  return {
    key,
    description: saved.description,
    quantity: showQuantity(saved.quantity),
    rate: saved.rate,
    ledgerId: saved.ledgerId,
    ledgerLabel: saved.ledgerName,
    ...(saved.itemId ? { itemId: saved.itemId, itemLabel: saved.itemName ?? "Item" } : {}),
    ...(saved.taxRateId
      ? {
          taxRateId: saved.taxRateId,
          ...(saved.taxRatePercent ? { taxRatePercent: saved.taxRatePercent } : {}),
          ...(saved.taxRateName ? { taxRateLabel: saved.taxRateName } : {}),
        }
      : {}),
    ...(saved.hsnSac ? { hsnSac: saved.hsnSac } : {}),
  };
}

/** The party as a picker option (a party is a ledger with a label; the label says whether it is a customer or a supplier). */
export interface PartyChoice {
  id: string;
  name: string;
  code: string | null;
  /** "Customer" or "Supplier". */
  path: string;
  /** GST (Phase 4): the party's state code, when it has one (a hint for the place of supply; the database decides). */
  gstState?: string | null;
}
