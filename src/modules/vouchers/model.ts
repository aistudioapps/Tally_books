/**
 * Vouchers: shapes, labels and small pure helpers (no database, no server-only API: unit-testable).
 *
 * Nothing here computes or rounds an amount: amounts are decimal STRINGS everywhere (Q-006b is open), and the four
 * voucher types are structurally identical for now (no rule ties a type to a kind of ledger: CA-14 is open).
 */
/** The types the generic entry grid can CREATE (`save_voucher_draft` refuses every other type). */
export const VOUCHER_TYPES = ["payment", "receipt", "contra", "journal"] as const;
export type VoucherType = (typeof VOUCHER_TYPES)[number];

/**
 * The two invoice types (Phase 3a, D-058): a sales invoice and a purchase bill are vouchers too, but they are created and
 * edited ONLY through `app.save_invoice_draft` (module `@/modules/invoices`). Lists, details, the Day Book and numbering
 * show them; the generic grid never creates them.
 */
export const INVOICE_VOUCHER_TYPES = ["sales", "purchase"] as const;
export type InvoiceVoucherType = (typeof INVOICE_VOUCHER_TYPES)[number];

/**
 * The stock adjustment (Phase 3b, D-064): opening stock and count differences. It is a voucher too, created and edited ONLY
 * through `app.save_stock_adjustment_draft` (module `@/modules/stock`).
 */
export const STOCK_VOUCHER_TYPES = ["stock_adjustment"] as const;
export type StockVoucherType = (typeof STOCK_VOUCHER_TYPES)[number];

/**
 * The credit note and the debit note (Phase 3d, D-068): a note against ONE posted sales invoice (credit note) or purchase
 * bill (debit note). They are vouchers too, created and edited ONLY through `app.save_credit_debit_note_draft` (module
 * `@/modules/credit-debit-notes`). Structure only: not verified by a Chartered Accountant.
 */
export const NOTE_VOUCHER_TYPES = ["credit_note", "debit_note"] as const;
export type NoteVoucherType = (typeof NOTE_VOUCHER_TYPES)[number];

/**
 * Every type a voucher READ can return: the four creatable ones, the two invoice types, the stock adjustment and the two
 * note types.
 */
export const DISPLAY_VOUCHER_TYPES = [
  ...VOUCHER_TYPES,
  ...INVOICE_VOUCHER_TYPES,
  ...STOCK_VOUCHER_TYPES,
  ...NOTE_VOUCHER_TYPES,
] as const;
export type DisplayVoucherType = (typeof DISPLAY_VOUCHER_TYPES)[number];

/** Labels for every displayable type (a `VoucherType` is also a `DisplayVoucherType`, so one table serves both). */
export const VOUCHER_TYPE_LABELS: Readonly<Record<DisplayVoucherType, string>> = {
  payment: "Payment",
  receipt: "Receipt",
  contra: "Contra",
  journal: "Journal",
  sales: "Sales invoice",
  purchase: "Purchase bill",
  stock_adjustment: "Stock adjustment",
  credit_note: "Credit note",
  debit_note: "Debit note",
};

export const VOUCHER_STATUSES = ["draft", "posted", "discarded"] as const;
export type VoucherStatus = (typeof VOUCHER_STATUSES)[number];

export const VOUCHER_STATUS_LABELS: Readonly<Record<VoucherStatus, string>> = {
  draft: "Draft",
  posted: "Posted",
  discarded: "Discarded",
};

/** One of the four types the generic grid creates (NOT true for "sales" and "purchase"). */
export function isVoucherType(value: unknown): value is VoucherType {
  return typeof value === "string" && (VOUCHER_TYPES as readonly string[]).includes(value);
}

export function isInvoiceVoucherType(value: unknown): value is InvoiceVoucherType {
  return typeof value === "string" && (INVOICE_VOUCHER_TYPES as readonly string[]).includes(value);
}

export function isStockVoucherType(value: unknown): value is StockVoucherType {
  return typeof value === "string" && (STOCK_VOUCHER_TYPES as readonly string[]).includes(value);
}

export function isNoteVoucherType(value: unknown): value is NoteVoucherType {
  return typeof value === "string" && (NOTE_VOUCHER_TYPES as readonly string[]).includes(value);
}

/** Any type a stored voucher can have (the four, the two invoice types, the stock adjustment and the two note types). */
export function isDisplayVoucherType(value: unknown): value is DisplayVoucherType {
  return typeof value === "string" && (DISPLAY_VOUCHER_TYPES as readonly string[]).includes(value);
}

export function isVoucherStatus(value: unknown): value is VoucherStatus {
  return typeof value === "string" && (VOUCHER_STATUSES as readonly string[]).includes(value);
}

export const DEFAULT_LIST_LIMIT = 100;
export const MAX_LIST_LIMIT = 200;

/** A page size from untrusted input: a whole number from 1 to 200, otherwise the default. */
export function clampListLimit(value: unknown): number {
  const n =
    typeof value === "number" ? value : typeof value === "string" && /^\d{1,4}$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < 1) return DEFAULT_LIST_LIMIT;
  return Math.min(n, MAX_LIST_LIMIT);
}

/**
 * Plain-language help for filling in each type. GUIDANCE ONLY: the database treats the four types identically, because
 * a rule such as "a payment needs a cash or bank ledger" needs a Chartered-Accountant-approved ledger classification
 * (CA-14). Nothing below is checked.
 */
export const TYPE_GUIDANCE: Readonly<Record<VoucherType, { summary: string; points: readonly string[] }>> = {
  payment: {
    summary: "Money going out.",
    points: [
      "Paid to (debit side): the expense, supplier or other ledger that received the money.",
      "Paid from (credit side): the cash or bank ledger the money came out of.",
    ],
  },
  receipt: {
    summary: "Money coming in.",
    points: [
      "Received in (debit side): the cash or bank ledger the money went into.",
      "Received from (credit side): the customer, income or other ledger the money came from.",
    ],
  },
  contra: {
    summary: "Money moving between your own cash and bank accounts.",
    points: ["Debit the cash or bank ledger that receives the money.", "Credit the cash or bank ledger that gives it."],
  },
  journal: {
    summary: "An adjustment between any ledgers.",
    points: ["Use any ledgers on either side. The only rule is that total debits equal total credits."],
  },
};

export const GUIDANCE_NOTE =
  "This is guidance only: Khata Grid does not check which ledgers you pick until your Chartered Accountant confirms the rules.";

/** Which message a page shows after an action sent the person here (fixed words only, never text from the URL). */
export const VOUCHER_NOTICES = ["saved", "posted", "reversed", "replacement", "discarded"] as const;
export type VoucherNotice = (typeof VOUCHER_NOTICES)[number];

export function isVoucherNotice(value: unknown): value is VoucherNotice {
  return typeof value === "string" && (VOUCHER_NOTICES as readonly string[]).includes(value);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-04-01" -> "1 Apr 2026". Pure string work (no Date, so no time-zone surprises); anything else is shown as is. */
export function readableDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  const month = m ? MONTHS[Number(m[2]) - 1] : undefined;
  return m && month ? `${Number(m[3])} ${month} ${m[1]}` : iso;
}

/** "2026-11-30 14:35" (as stored by the query, India time) -> "30 Nov 2026, 14:35 IST". Anything else is shown as is. */
export function readableDateTime(text: string): string {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})$/.exec(text);
  return m && m[1] && m[2] ? `${readableDate(m[1])}, ${m[2]} IST` : text;
}

/**
 * Today's date in India as "YYYY-MM-DD": the default for a reversal date. Khata Grid is rupee-only and has no
 * company time zone yet, so India time is assumed (a server running in UTC would otherwise show yesterday's date
 * to a person using the app in the early morning).
 */
export function todayInIndia(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export interface NumberFormat {
  type: DisplayVoucherType;
  prefix: string;
  minDigits: number;
}

/** Numbering used when a company has not chosen one: no prefix, one digit ("1", "2", ...). */
export const DEFAULT_NUMBER_FORMAT = { prefix: "", minDigits: 1 } as const;

/** Presentation of the number of a voucher: "Draft" until the voucher is posted. */
export function numberLabel(number: string | null): string {
  return number ?? "Draft";
}
