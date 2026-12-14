import { z } from "zod";
import { KG_MESSAGES, type KgToken } from "@/lib/kg-errors";
import {
  DEFAULT_NOTE_PAGE_SIZE,
  MAX_NOTE_LINES,
  MAX_NOTE_SEARCH_LENGTH,
  MAX_REASON_LENGTH,
  MIN_REASON_LENGTH,
  NOTE_LIST_STATUSES,
  NOTE_MODES,
  NOTE_PAGE_SIZES,
  NOTE_SORT_DIRECTIONS,
  NOTE_SORTS,
} from "./model";

/**
 * Input validation for credit and debit notes. It mirrors `app.save_credit_debit_note_draft` (which stays the authority) so a
 * person gets the right fixed message before a round trip. Quantities and amounts arrive as decimal STRINGS, checked by their
 * exact format here and by `@/lib/money` (BigInt) in the model, never with a JavaScript number; nothing here rounds anything.
 *
 * TENANT INPUT (docs/tenant-input-reviews.md): the browser never sends a company, user or role id. `originalId` is a TARGET (the
 * invoice or bill the note is raised against) and `id` the note being edited: both are resolved inside the verified company by
 * the database ("not found" for anything of another company). `originalLineNo` names a line of that original.
 */
const NO_CONTROL = /^[^\p{Cc}]*$/u;
const emptyToNull = (value: unknown): unknown => (value === "" || value === undefined ? null : value);

const id = z.string().uuid();
const optionalId = z.preprocess(emptyToNull, id.nullable());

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

const idempotencyKey = z.preprocess(
  emptyToNull,
  z
    .string()
    .regex(/^[A-Za-z0-9_-]{8,64}$/)
    .nullable(),
);

/** An optional decimal text: absent or empty is `undefined`, so a line carries only the field of its mode. */
const emptyToUndefined = (value: unknown): unknown => (value === "" || value === null ? undefined : value);

/** One line: `quantity` for goods (up to 3 decimals), `amount` for an allowance (up to 2). The other field must be absent. */
export const noteLineSchema = z
  .object({
    originalLineNo: z.preprocess(
      (v) => (typeof v === "string" && /^\d{1,3}$/.test(v.trim()) ? Number.parseInt(v.trim(), 10) : v),
      z.number().int().min(1).max(100),
    ),
    mode: z.enum(NOTE_MODES),
    quantity: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .trim()
        .regex(/^[0-9]{1,12}(\.[0-9]{1,3})?$/, "kg_invalid_quantity")
        .optional(),
    ),
    amount: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .trim()
        .regex(/^[0-9]{1,16}(\.[0-9]{1,2})?$/, "kg_invalid_amount")
        .optional(),
    ),
  })
  .superRefine((line, ctx) => {
    if (line.mode === "quantity") {
      if (line.quantity === undefined)
        ctx.addIssue({ code: "custom", message: "kg_invalid_quantity", path: ["quantity"] });
      if (line.amount !== undefined)
        ctx.addIssue({ code: "custom", message: "kg_note_lines_invalid", path: ["amount"] });
    } else {
      if (line.amount === undefined) ctx.addIssue({ code: "custom", message: "kg_invalid_amount", path: ["amount"] });
      if (line.quantity !== undefined) {
        ctx.addIssue({ code: "custom", message: "kg_note_lines_invalid", path: ["quantity"] });
      }
    }
  });

/** Create or edit a draft credit or debit note. `id` null = a new draft; `originalId` names the invoice or bill. */
export const saveNoteSchema = z
  .object({
    id: optionalId,
    originalId: id,
    date: isoDate,
    reason: z
      .string()
      .trim()
      .min(MIN_REASON_LENGTH, "kg_note_reason_required")
      .max(MAX_REASON_LENGTH, "kg_note_reason_required")
      .regex(NO_CONTROL, "kg_note_reason_required"),
    lines: z.array(noteLineSchema).min(1).max(MAX_NOTE_LINES),
    idempotencyKey,
  })
  .superRefine((note, ctx) => {
    // One line per (original line, mode): the database refuses a repeat as well.
    const seen = new Set<string>();
    note.lines.forEach((line, index) => {
      const key = `${line.originalLineNo}|${line.mode}`;
      if (seen.has(key)) ctx.addIssue({ code: "custom", message: "kg_note_lines_invalid", path: ["lines", index] });
      seen.add(key);
    });
  });
export type SaveNoteInput = z.output<typeof saveNoteSchema>;

/** A note picked from a list. */
export const noteTargetSchema = z.object({ id });

/* ---------------------------------------------------------------------------------------------------------------
   The note LIST query (search parameters in the address bar). Everything here is untrusted text, so every field is
   TOLERANT: a value that is not valid is ignored and replaced by its default, never an error page. Nothing in it is a
   company, user or role id.
   --------------------------------------------------------------------------------------------------------------- */

const firstOf = (value: unknown): unknown => (Array.isArray(value) ? value[0] : value);

const choice = <const T extends readonly [string, ...string[]]>(values: T) =>
  z.preprocess(firstOf, z.enum(values).nullable()).catch(null);

const searchText = z
  .preprocess((value) => {
    const first = firstOf(value);
    return typeof first === "string" ? first.trim().replace(/\s+/g, " ").slice(0, MAX_NOTE_SEARCH_LENGTH) : first;
  }, z.string().min(1).regex(NO_CONTROL).nullable())
  .catch(null);

const tolerantDate = z.preprocess(firstOf, isoDate.nullable()).catch(null);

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
    z.number().refine((n) => (NOTE_PAGE_SIZES as readonly number[]).includes(n)),
  )
  .catch(DEFAULT_NOTE_PAGE_SIZE);

export const noteListQuerySchema = z.object({
  status: choice(NOTE_LIST_STATUSES),
  /** Note date range, both ends inclusive. */
  from: tolerantDate,
  to: tolerantDate,
  /** Case-insensitive text found in the number, the party's name, the original's number or the reason. */
  q: searchText,
  sort: z.preprocess(firstOf, z.enum(NOTE_SORTS)).catch("date"),
  dir: z.preprocess(firstOf, z.enum(NOTE_SORT_DIRECTIONS)).catch("desc"),
  page: wholeParam(1, 1_000_000),
  size: pageSize,
});
export type NoteListQuery = z.output<typeof noteListQuerySchema>;

/** Reads the search parameters of a note list. Never throws: bad values fall back to their defaults. */
export function parseNoteListQuery(raw: Record<string, unknown> = {}): NoteListQuery {
  return noteListQuerySchema.parse(raw);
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
  originalId: "kg_not_found",
  date: "kg_invalid_date",
  reason: "kg_note_reason_required",
  idempotencyKey: "kg_invalid_argument",
};

const LINE_FIELD_TOKENS: Readonly<Record<string, KgToken>> = {
  originalLineNo: "kg_note_lines_invalid",
  mode: "kg_note_lines_invalid",
  quantity: "kg_invalid_quantity",
  amount: "kg_invalid_amount",
};

const isToken = (message: unknown): message is KgToken =>
  typeof message === "string" && Object.hasOwn(KG_MESSAGES, message);

/** Which fixed message to show for a failed validation: decided by the first offending field. */
export function tokenForInvalid(error: z.ZodError): KgToken {
  const first = error.issues[0];
  // The checks above name their own token in the issue message.
  if (first && isToken(first.message)) return first.message;
  const path = first?.path ?? [];
  const field = path[0];
  if (field === "lines") {
    const inner = path[2];
    return (typeof inner === "string" ? LINE_FIELD_TOKENS[inner] : undefined) ?? "kg_note_lines_invalid";
  }
  return (typeof field === "string" ? FIELD_TOKENS[field] : undefined) ?? "kg_invalid_argument";
}
