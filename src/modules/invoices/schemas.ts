import { z } from "zod";
import { KG_MESSAGES, type KgToken } from "@/lib/kg-errors";
import { isGstStateCode } from "@/lib/gst/states";
import { checkLine, type LineProblem } from "@/lib/money";
import {
  INVOICE_KINDS,
  MAX_DESCRIPTION_LENGTH,
  MAX_INVOICE_LINES,
  MAX_NOTES_LENGTH,
  MAX_REFERENCE_LENGTH,
} from "./model";

/**
 * Input validation for invoices. It mirrors `app.save_invoice_draft` (which stays the authority) so a person gets the right
 * fixed message before a round trip. Quantities and rates arrive as decimal STRINGS and are checked with the exact line
 * math of `@/lib/money` (BigInt), never with a JavaScript number; nothing here rounds anything.
 * The browser never sends a company, user or role id: only the ids of rows the person picked (a party, a ledger, an invoice).
 */
const NO_CONTROL = /^[^\p{Cc}]*$/u;
const emptyToNull = (value: unknown): unknown => (value === "" || value === undefined ? null : value);

const id = z.string().uuid();
const optionalId = z.preprocess(emptyToNull, id.nullable());

const optionalText = (max: number) =>
  z.preprocess(
    (v) => (typeof v === "string" ? (v.trim() === "" ? null : v.trim()) : emptyToNull(v)),
    z.string().max(max).regex(NO_CONTROL).nullable(),
  );

const daysInMonth = (year: number, month: number): number =>
  month === 2
    ? year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
      ? 29
      : 28
    : [4, 6, 9, 11].includes(month)
      ? 30
      : 31;

/** A real calendar date "YYYY-MM-DD" between 2000 and 2100 (the database range). */
export function isValidIsoDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return year >= 2000 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

const isoDate = z.string().refine(isValidIsoDate);
const optionalIsoDate = z.preprocess(emptyToNull, isoDate.nullable());

const idempotencyKey = z.preprocess(
  emptyToNull,
  z
    .string()
    .regex(/^[A-Za-z0-9_-]{8,64}$/)
    .nullable(),
);

/** The fixed message for each way a line's quantity and rate can be refused (the same tokens the database raises). */
const LINE_PROBLEM_TOKENS: Readonly<Record<LineProblem, KgToken>> = {
  incomplete: "kg_invalid_quantity",
  invalid_quantity: "kg_invalid_quantity",
  invalid_rate: "kg_invalid_rate",
  inexact: "kg_line_amount_inexact",
  zero: "kg_line_amount_zero",
  out_of_range: "kg_invalid_amount",
};

/**
 * One line. An ITEM line (Phase 3b, D-064) carries the id of an item the person picked; a line without an item behaves exactly
 * as before and needs its ledger. On a purchase bill the ledger of an item line is the company's Inventory ledger, chosen by
 * the database (the browser value, if any, is ignored); on a sales invoice an item line keeps the income ledger the person
 * chose. The browser never sends a company id: `itemId` is a TARGET resolved inside the verified company (TIR-012).
 */
export const invoiceLineSchema = z
  .object({
    description: z.string().trim().min(1).max(MAX_DESCRIPTION_LENGTH).regex(NO_CONTROL),
    quantity: z.string().trim(),
    rate: z.string().trim(),
    ledgerId: optionalId,
    itemId: optionalId,
    /** GST (Phase 4): the tax rate picked for this line (a TARGET resolved inside the verified company); null = untaxed. */
    taxRateId: optionalId,
    /** GST (Phase 4): the line's HSN/SAC (4, 6 or 8 digits); null = take the item's, or none. Not CA-verified. */
    hsnSac: z.preprocess(
      (v) => (typeof v === "string" ? (v.trim() === "" ? null : v.trim()) : emptyToNull(v)),
      z
        .string()
        .regex(/^(\d{4}|\d{6}|\d{8})$/, "kg_invalid_hsn")
        .nullable(),
    ),
  })
  .superRefine((line, ctx) => {
    const checked = checkLine(line.quantity, line.rate);
    if (!checked.ok) {
      // A quantity that is empty is "invalid quantity"; an empty RATE is an invalid rate (`incomplete` names neither).
      const token =
        line.quantity === ""
          ? "kg_invalid_quantity"
          : line.rate === ""
            ? "kg_invalid_rate"
            : LINE_PROBLEM_TOKENS[checked.problem];
      ctx.addIssue({ code: "custom", message: token, path: ["amount"] });
    }
  });

/** Create or edit a draft invoice or bill. `id` null = a new draft. */
export const saveInvoiceSchema = z
  .object({
    id: optionalId,
    kind: z.enum(INVOICE_KINDS),
    partyId: id,
    date: isoDate,
    dueDate: optionalIsoDate,
    partyReference: optionalText(MAX_REFERENCE_LENGTH),
    notes: optionalText(MAX_NOTES_LENGTH),
    /** GST (Phase 4): the place of supply, a two-digit state code; null = the party's state, else the company's. */
    placeOfSupply: z.preprocess(emptyToNull, z.string().refine(isGstStateCode, "kg_invalid_state").nullable()),
    lines: z.array(invoiceLineSchema).min(1).max(MAX_INVOICE_LINES),
    idempotencyKey,
  })
  .superRefine((invoice, ctx) => {
    if (invoice.dueDate !== null && invoice.dueDate < invoice.date) {
      ctx.addIssue({ code: "custom", message: "kg_invalid_due_date", path: ["dueDate"] });
    }
    // A line needs its ledger, except the item line of a purchase bill (the database posts it to the Inventory ledger).
    invoice.lines.forEach((line, index) => {
      if (line.ledgerId === null && !(line.itemId !== null && invoice.kind === "purchase")) {
        ctx.addIssue({ code: "custom", message: "kg_invalid_invoice_lines", path: ["lines", index, "ledgerId"] });
      }
    });
  });
export type SaveInvoiceInput = z.output<typeof saveInvoiceSchema>;

/** An invoice picked from a list. */
export const invoiceTargetSchema = z.object({ id });

export const roundOffLedgerSchema = z.object({ ledgerId: id });

/** The group the "Round Off" ledger is created in (one click; the person picks the group, no class is imposed). */
export const createRoundOffSchema = z.object({ groupId: id });

/* ---------------------------------------------------------------------------------------------------------------
   The invoice LIST query (search parameters in the address bar). Everything here is untrusted text, so every field is
   TOLERANT: a value that is not valid is ignored and replaced by its default, never an error page. Nothing in it is a
   company, user or role id.
   --------------------------------------------------------------------------------------------------------------- */

export const INVOICE_LIST_STATUSES = ["draft", "posted", "discarded"] as const;
export const INVOICE_SORTS = ["date", "number", "total"] as const;
export type InvoiceSort = (typeof INVOICE_SORTS)[number];
export const INVOICE_SORT_DIRECTIONS = ["asc", "desc"] as const;
export type InvoiceSortDirection = (typeof INVOICE_SORT_DIRECTIONS)[number];
export const INVOICE_PAGE_SIZES = [10, 25, 50, 100] as const;
export const DEFAULT_INVOICE_PAGE_SIZE = 50;
export const MAX_INVOICE_SEARCH_LENGTH = 100;

const firstOf = (value: unknown): unknown => (Array.isArray(value) ? value[0] : value);

const choice = <const T extends readonly [string, ...string[]]>(values: T) =>
  z.preprocess(firstOf, z.enum(values).nullable()).catch(null);

const searchText = z
  .preprocess((value) => {
    const first = firstOf(value);
    return typeof first === "string" ? first.trim().replace(/\s+/g, " ").slice(0, MAX_INVOICE_SEARCH_LENGTH) : first;
  }, z.string().min(1).regex(NO_CONTROL).nullable())
  .catch(null);

const tolerantDate = z.preprocess(firstOf, isoDate.nullable()).catch(null);
const tolerantId = z.preprocess(firstOf, id.nullable()).catch(null);

const wholeParam = (fallback: number, max: number) =>
  z
    .preprocess((value) => {
      const first = firstOf(value);
      return typeof first === "string" && /^\d{1,9}$/.test(first) ? Number.parseInt(first, 10) : first;
    }, z.number().int().min(1).max(max))
    .catch(fallback);

const pageSize = z
  .preprocess(
    (value) => {
      const first = firstOf(value);
      return typeof first === "string" && /^\d{1,3}$/.test(first) ? Number.parseInt(first, 10) : first;
    },
    z.number().refine((n) => (INVOICE_PAGE_SIZES as readonly number[]).includes(n)),
  )
  .catch(DEFAULT_INVOICE_PAGE_SIZE);

export const invoiceListQuerySchema = z.object({
  kind: choice(INVOICE_KINDS),
  status: choice(INVOICE_LIST_STATUSES),
  /** The party (a customer or supplier ledger) to show; a TARGET resolved inside the verified company. */
  party: tolerantId,
  /** Invoice date range, both ends inclusive. */
  from: tolerantDate,
  to: tolerantDate,
  /** Case-insensitive text found in the number, the party's name or the party reference. */
  q: searchText,
  sort: z.preprocess(firstOf, z.enum(INVOICE_SORTS)).catch("date"),
  dir: z.preprocess(firstOf, z.enum(INVOICE_SORT_DIRECTIONS)).catch("desc"),
  page: wholeParam(1, 1_000_000),
  size: pageSize,
});
export type InvoiceListQuery = z.output<typeof invoiceListQuerySchema>;

/** Reads the search parameters of the invoice list. Never throws: bad values fall back to their defaults. */
export function parseInvoiceListQuery(raw: Record<string, unknown> = {}): InvoiceListQuery {
  return invoiceListQuerySchema.parse(raw);
}

/** Escapes `!`, `%` and `_` (with `!` as the escape character) so typed text is matched literally by ILIKE. */
export function escapeLike(text: string): string {
  return text.replace(/[!%_]/g, (character) => `!${character}`);
}

/** "%text%" for `ILIKE ... ESCAPE '!'`; `null` when there is nothing to search for. */
export function likePattern(text: string | null | undefined): string | null {
  return text ? `%${escapeLike(text)}%` : null;
}

const FIELD_TOKENS: Readonly<Record<string, KgToken>> = {
  id: "kg_not_found",
  kind: "kg_invalid_invoice_kind",
  partyId: "kg_invalid_party",
  date: "kg_invalid_date",
  dueDate: "kg_invalid_due_date",
  partyReference: "kg_invalid_reference",
  notes: "kg_invalid_notes",
  idempotencyKey: "kg_invalid_argument",
  ledgerId: "kg_not_found",
  groupId: "kg_not_found",
  itemId: "kg_not_found",
  placeOfSupply: "kg_invalid_state",
};

const LINE_FIELD_TOKENS: Readonly<Record<string, KgToken>> = {
  description: "kg_invalid_line_description",
  quantity: "kg_invalid_quantity",
  rate: "kg_invalid_rate",
  ledgerId: "kg_invalid_invoice_lines",
  itemId: "kg_not_found",
  taxRateId: "kg_not_found",
  hsnSac: "kg_invalid_hsn",
};

const isToken = (message: unknown): message is KgToken =>
  typeof message === "string" && Object.hasOwn(KG_MESSAGES, message);

/** Which fixed message to show for a failed validation: decided by the first offending field. */
export function tokenForInvalid(error: z.ZodError): KgToken {
  const first = error.issues[0];
  // The line and header checks above name their own token in the issue message.
  if (first && isToken(first.message)) return first.message;
  const path = first?.path ?? [];
  const field = path[0];
  if (field === "lines") {
    const inner = path[2];
    return (typeof inner === "string" ? LINE_FIELD_TOKENS[inner] : undefined) ?? "kg_invalid_invoice_lines";
  }
  return (typeof field === "string" ? FIELD_TOKENS[field] : undefined) ?? "kg_invalid_argument";
}
