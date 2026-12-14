import { z } from "zod";
import { KG_MESSAGES, type KgToken } from "@/lib/kg-errors";
import { Money, Quantity } from "@/lib/money";
import {
  ITEM_CODE_PATTERN,
  MAX_ADJUSTMENT_LINES,
  MAX_ITEM_NAME_LENGTH,
  MAX_NARRATION_LENGTH,
  MAX_REASON_LENGTH,
  MAX_UNIT_LENGTH,
  RATE_PATTERN,
  VALUE_PATTERN,
} from "./model";

/**
 * Input validation for items and stock. It mirrors the database functions (which stay the authority) so a person gets the
 * right fixed message before a round trip. Quantities and values arrive as decimal STRINGS and are checked exactly (a
 * `Quantity` is a BigInt count of thousandths); nothing here rounds anything. The browser never sends a company, user or
 * role id: only the ids of rows the person picked (an item, a ledger, a group, a voucher) - TARGETS resolved inside the
 * verified company (TIR-066).
 */
const NO_CONTROL = /^[^\p{Cc}]*$/u;
const emptyToNull = (value: unknown): unknown => (value === "" || value === undefined ? null : value);

const id = z.string().uuid();
const optionalId = z.preprocess(emptyToNull, id.nullable());

const trimmed = (value: unknown): unknown => (typeof value === "string" ? value.trim() : value);

const optionalText = (max: number) =>
  z.preprocess(
    (v) => (typeof v === "string" ? (v.trim() === "" ? null : v.trim()) : emptyToNull(v)),
    z.string().max(max).regex(NO_CONTROL).nullable(),
  );

const optionalRate = z.preprocess(
  (v) => (typeof v === "string" ? (v.trim() === "" ? null : v.trim()) : emptyToNull(v)),
  z.string().regex(RATE_PATTERN).nullable(),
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

const idempotencyKey = z.preprocess(
  emptyToNull,
  z
    .string()
    .regex(/^[A-Za-z0-9_-]{8,64}$/)
    .nullable(),
);

/** The fields of an item (create and edit). The unit says what a quantity means: 1 to 10 characters. */
const itemFields = {
  name: z.preprocess(trimmed, z.string().min(1).max(MAX_ITEM_NAME_LENGTH).regex(NO_CONTROL)),
  code: z.preprocess(
    (v) => (typeof v === "string" ? (v.trim() === "" ? null : v.trim()) : emptyToNull(v)),
    z.string().regex(ITEM_CODE_PATTERN).nullable(),
  ),
  unit: z.preprocess(trimmed, z.string().min(1).max(MAX_UNIT_LENGTH).regex(NO_CONTROL)),
  saleRate: optionalRate,
  purchaseRate: optionalRate,
};

export const createItemSchema = z.object(itemFields);
export type CreateItemInput = z.output<typeof createItemSchema>;

export const updateItemSchema = z.object({ id, ...itemFields });
export type UpdateItemInput = z.output<typeof updateItemSchema>;

/** An item picked from a list. */
export const itemTargetSchema = z.object({ id });

export const setItemActiveSchema = z.object({ id, active: z.boolean() });

/** The company's three stock ledgers, chosen together. */
export const stockLedgersSchema = z.object({ inventoryId: id, cogsId: id, adjustmentId: id });

/** The groups the three stock ledgers are created in (one click); the person picks the groups, no class is imposed here. */
export const createStockLedgersSchema = z.object({ inventoryGroupId: id, cogsGroupId: id, adjustmentGroupId: id });

/** One line of a stock adjustment: stock brought IN (with its TOTAL value) or taken OUT (valued by the company's method). */
export const adjustmentLineSchema = z
  .object({
    itemId: id,
    direction: z.enum(["in", "out"]),
    quantity: z.preprocess(trimmed, z.string()),
    value: z.preprocess(
      (v) => (typeof v === "string" ? (v.trim() === "" ? null : v.trim()) : emptyToNull(v)),
      z.string().nullable(),
    ),
    reason: optionalText(MAX_REASON_LENGTH),
  })
  .superRefine((line, ctx) => {
    const quantity = Quantity.tryParse(line.quantity);
    if (quantity === null || !quantity.isPositive()) {
      ctx.addIssue({ code: "custom", message: "kg_invalid_quantity", path: ["quantity"] });
    }
    if (line.direction === "in") {
      const valid = line.value !== null && VALUE_PATTERN.test(line.value) && Money.parse(line.value).isPositive();
      if (!valid) ctx.addIssue({ code: "custom", message: "kg_invalid_amount", path: ["value"] });
    } else if (line.value !== null) {
      // An issue is valued by the company's method when it is posted: a typed value would be ignored, so it is refused.
      ctx.addIssue({ code: "custom", message: "kg_invalid_stock_lines", path: ["value"] });
    }
  });

/** Create or edit a draft stock adjustment. `id` null = a new draft. */
export const saveAdjustmentSchema = z.object({
  id: optionalId,
  date: isoDate,
  narration: optionalText(MAX_NARRATION_LENGTH),
  lines: z.array(adjustmentLineSchema).min(1).max(MAX_ADJUSTMENT_LINES),
  idempotencyKey,
});
export type SaveAdjustmentInput = z.output<typeof saveAdjustmentSchema>;

const FIELD_TOKENS: Readonly<Record<string, KgToken>> = {
  id: "kg_not_found",
  name: "kg_invalid_name",
  code: "kg_invalid_code",
  unit: "kg_invalid_unit",
  saleRate: "kg_invalid_rate",
  purchaseRate: "kg_invalid_rate",
  active: "kg_invalid_status",
  inventoryId: "kg_not_found",
  cogsId: "kg_not_found",
  adjustmentId: "kg_not_found",
  inventoryGroupId: "kg_not_found",
  cogsGroupId: "kg_not_found",
  adjustmentGroupId: "kg_not_found",
  date: "kg_invalid_date",
  narration: "kg_invalid_narration",
  idempotencyKey: "kg_invalid_argument",
};

const LINE_FIELD_TOKENS: Readonly<Record<string, KgToken>> = {
  itemId: "kg_not_found",
  direction: "kg_invalid_stock_lines",
  quantity: "kg_invalid_quantity",
  value: "kg_invalid_amount",
  reason: "kg_invalid_stock_lines",
};

const isToken = (message: unknown): message is KgToken =>
  typeof message === "string" && Object.hasOwn(KG_MESSAGES, message);

/** Which fixed message to show for a failed validation: decided by the first offending field. */
export function tokenForInvalid(error: z.ZodError): KgToken {
  const first = error.issues[0];
  // The line checks above name their own token in the issue message.
  if (first && isToken(first.message)) return first.message;
  const path = first?.path ?? [];
  const field = path[0];
  if (field === "lines") {
    const inner = path[2];
    return (typeof inner === "string" ? LINE_FIELD_TOKENS[inner] : undefined) ?? "kg_invalid_stock_lines";
  }
  return (typeof field === "string" ? FIELD_TOKENS[field] : undefined) ?? "kg_invalid_argument";
}
