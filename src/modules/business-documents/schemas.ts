import { z } from "zod";
import { isGstStateCode } from "@/lib/gst/states";
import { KG_MESSAGES, type KgToken } from "@/lib/kg-errors";
import { checkLine, type LineProblem } from "@/lib/money";
import {
  CANCEL_REASON_MIN_LENGTH,
  DOCUMENT_KINDS,
  DOCUMENT_LIST_STATUSES,
  MAX_DOCUMENT_LINES,
  MAX_DOCUMENT_NOTES_LENGTH,
  MAX_REASON_LENGTH,
} from "./model";

/**
 * Input validation for quotations, sales orders and purchase orders. It mirrors the database functions (which stay the
 * authority) so a person gets the right fixed message before a round trip. Quantities and rates arrive as decimal STRINGS and
 * are checked with the exact line math of `@/lib/money` (BigInt), never with a JavaScript number; nothing here rounds anything.
 * The browser never sends a company, user or role id: only the ids of rows the person picked (a party, an item, a tax rate, a
 * ledger, a document).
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
 * One line of a document: a description, a quantity, a rate and, optionally, an item, a tax rate and an HSN/SAC. There is no
 * ledger: a document posts nothing. `itemId` and `taxRateId` are TARGETS resolved inside the verified company by the database.
 */
export const documentLineSchema = z
  .object({
    description: z.string().trim().min(1).max(200).regex(NO_CONTROL),
    quantity: z.string().trim(),
    rate: z.string().trim(),
    itemId: optionalId,
    taxRateId: optionalId,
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
      const token =
        line.quantity === ""
          ? "kg_invalid_quantity"
          : line.rate === ""
            ? "kg_invalid_rate"
            : LINE_PROBLEM_TOKENS[checked.problem];
      ctx.addIssue({ code: "custom", message: token, path: ["amount"] });
    }
  });

/** Create or edit a draft document. `id` null = a new draft. */
export const saveDocumentSchema = z
  .object({
    id: optionalId,
    kind: z.enum(DOCUMENT_KINDS),
    partyId: id,
    date: isoDate,
    /** A quotation only: the last day it holds. */
    validUntil: optionalIsoDate,
    /** An order only: when the goods or services are wanted. */
    deliveryDate: optionalIsoDate,
    notes: optionalText(MAX_DOCUMENT_NOTES_LENGTH),
    /** The place of supply, a two-digit state code; null = the party's state, else the company's. */
    placeOfSupply: z.preprocess(emptyToNull, z.string().refine(isGstStateCode, "kg_invalid_state").nullable()),
    lines: z.array(documentLineSchema).min(1).max(MAX_DOCUMENT_LINES),
    idempotencyKey,
  })
  .superRefine((doc, ctx) => {
    if (doc.validUntil !== null && (doc.kind !== "quotation" || doc.validUntil < doc.date)) {
      ctx.addIssue({ code: "custom", message: "kg_invalid_valid_until", path: ["validUntil"] });
    }
    if (doc.deliveryDate !== null && (doc.kind === "quotation" || doc.deliveryDate < doc.date)) {
      ctx.addIssue({ code: "custom", message: "kg_invalid_delivery_date", path: ["deliveryDate"] });
    }
  });
export type SaveDocumentInput = z.output<typeof saveDocumentSchema>;

/** A document picked from a list or opened from its page. */
export const documentTargetSchema = z.object({ id });

/** A status change. A cancellation needs a written reason of at least `CANCEL_REASON_MIN_LENGTH` characters. */
export const documentStatusSchema = z
  .object({
    id,
    status: z.enum(["accepted", "rejected", "expired", "confirmed", "cancelled"]),
    reason: optionalText(MAX_REASON_LENGTH),
  })
  .superRefine((change, ctx) => {
    if (change.status === "cancelled" && (change.reason ?? "").length < CANCEL_REASON_MIN_LENGTH) {
      ctx.addIssue({ code: "custom", message: "kg_document_reason_required", path: ["reason"] });
    }
  });
export type DocumentStatusInput = z.output<typeof documentStatusSchema>;

/** Create the invoice or bill draft: the ledger is the ONE ledger the new lines are posted to (the person picked it). */
export const convertDocumentSchema = z.object({ id, ledgerId: id, idempotencyKey });
export type ConvertDocumentInput = z.output<typeof convertDocumentSchema>;

/* ---------------------------------------------------------------------------------------------------------------
   The LIST query (search parameters in the address bar). Everything here is untrusted text, so every field is TOLERANT: a
   value that is not valid is ignored and replaced by its default, never an error page. Nothing in it is a company, user or
   role id.
   --------------------------------------------------------------------------------------------------------------- */

export const DOCUMENT_SORTS = ["date", "number", "total"] as const;
export type DocumentSort = (typeof DOCUMENT_SORTS)[number];
export const DOCUMENT_SORT_DIRECTIONS = ["asc", "desc"] as const;
export type DocumentSortDirection = (typeof DOCUMENT_SORT_DIRECTIONS)[number];
export const DOCUMENT_PAGE_SIZES = [10, 25, 50, 100] as const;
export const DEFAULT_DOCUMENT_PAGE_SIZE = 50;
export const MAX_DOCUMENT_SEARCH_LENGTH = 100;

const firstOf = (value: unknown): unknown => (Array.isArray(value) ? value[0] : value);

const choice = <const T extends readonly [string, ...string[]]>(values: T) =>
  z.preprocess(firstOf, z.enum(values).nullable()).catch(null);

const searchText = z
  .preprocess((value) => {
    const first = firstOf(value);
    return typeof first === "string" ? first.trim().replace(/\s+/g, " ").slice(0, MAX_DOCUMENT_SEARCH_LENGTH) : first;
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
    z.number().refine((n) => (DOCUMENT_PAGE_SIZES as readonly number[]).includes(n)),
  )
  .catch(DEFAULT_DOCUMENT_PAGE_SIZE);

export const documentListQuerySchema = z.object({
  status: choice(DOCUMENT_LIST_STATUSES),
  /** The party (a customer or supplier ledger) to show; a TARGET resolved inside the verified company. */
  party: tolerantId,
  /** Document date range, both ends inclusive. */
  from: tolerantDate,
  to: tolerantDate,
  /** Case-insensitive text found in the number or the party's name. */
  q: searchText,
  sort: z.preprocess(firstOf, z.enum(DOCUMENT_SORTS)).catch("date"),
  dir: z.preprocess(firstOf, z.enum(DOCUMENT_SORT_DIRECTIONS)).catch("desc"),
  page: wholeParam(1, 1_000_000),
  size: pageSize,
});
export type DocumentListQuery = z.output<typeof documentListQuerySchema>;

/** Reads the search parameters of a document list. Never throws: bad values fall back to their defaults. */
export function parseDocumentListQuery(raw: Record<string, unknown> = {}): DocumentListQuery {
  return documentListQuerySchema.parse(raw);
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
  kind: "kg_invalid_document_kind",
  partyId: "kg_invalid_party",
  date: "kg_invalid_date",
  validUntil: "kg_invalid_valid_until",
  deliveryDate: "kg_invalid_delivery_date",
  notes: "kg_invalid_notes",
  idempotencyKey: "kg_invalid_argument",
  ledgerId: "kg_document_ledger_required",
  status: "kg_invalid_status",
  reason: "kg_invalid_reason",
  placeOfSupply: "kg_invalid_state",
};

const LINE_FIELD_TOKENS: Readonly<Record<string, KgToken>> = {
  description: "kg_invalid_line_description",
  quantity: "kg_invalid_quantity",
  rate: "kg_invalid_rate",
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
    return (typeof inner === "string" ? LINE_FIELD_TOKENS[inner] : undefined) ?? "kg_invalid_document_lines";
  }
  return (typeof field === "string" ? FIELD_TOKENS[field] : undefined) ?? "kg_invalid_argument";
}
