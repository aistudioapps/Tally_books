/**
 * Quotations, sales orders and purchase orders (Phase 3c; docs/features/3c-quotations-and-orders.md): the PURE part of the
 * module. Kinds, statuses, labels, the sentences every screen shows, and which actions a document in a given state offers.
 * No database, no session, no company id: the browser-safe form components take these from `@/components/documents/document-pure`.
 *
 * THE FRAME: these are business documents, not accounting entries. They never post, never change stock and never reach a
 * report. The rules below are structural (which state may follow which); the database enforces the same table in a trigger
 * and in its functions, so a hidden or missing button is only a convenience. NOT CA-verified: no accounting rule is involved.
 */

export const DOCUMENT_KINDS = ["quotation", "sales_order", "purchase_order"] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

export function isDocumentKind(value: unknown): value is DocumentKind {
  return typeof value === "string" && (DOCUMENT_KINDS as readonly string[]).includes(value);
}

export const DOCUMENT_STATUSES = [
  "draft",
  "issued",
  "accepted",
  "rejected",
  "expired",
  "confirmed",
  "cancelled",
  "converted",
  "superseded",
  "discarded",
] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export function isDocumentStatus(value: unknown): value is DocumentStatus {
  return typeof value === "string" && (DOCUMENT_STATUSES as readonly string[]).includes(value);
}

export const DOCUMENT_KIND_LABELS: Readonly<Record<DocumentKind, string>> = {
  quotation: "Quotation",
  sales_order: "Sales order",
  purchase_order: "Purchase order",
};

export const DOCUMENT_KIND_PLURALS: Readonly<Record<DocumentKind, string>> = {
  quotation: "Quotations",
  sales_order: "Sales orders",
  purchase_order: "Purchase orders",
};

/** The address segment of each kind below `/companies/<id>`. */
export const DOCUMENT_SLUGS: Readonly<Record<DocumentKind, string>> = {
  quotation: "quotations",
  sales_order: "sales-orders",
  purchase_order: "purchase-orders",
};

/** The prefix of the number a document gets when it is issued ("QT-1"). Display only; the counter is the database's. */
export const DOCUMENT_NUMBER_PREFIX: Readonly<Record<DocumentKind, string>> = {
  quotation: "QT-",
  sales_order: "SO-",
  purchase_order: "PO-",
};

/** The party of a document: a customer for a quotation or a sales order, a supplier for a purchase order. */
export const DOCUMENT_PARTY_KIND: Readonly<Record<DocumentKind, "customer" | "supplier">> = {
  quotation: "customer",
  sales_order: "customer",
  purchase_order: "supplier",
};

export const DOCUMENT_PARTY_LABELS: Readonly<Record<DocumentKind, string>> = {
  quotation: "Customer",
  sales_order: "Customer",
  purchase_order: "Supplier",
};

/** The kind of invoice a document turns into: a sales invoice (quotation, sales order) or a purchase bill (purchase order). */
export const DOCUMENT_INVOICE_KIND: Readonly<Record<DocumentKind, "sales" | "purchase">> = {
  quotation: "sales",
  sales_order: "sales",
  purchase_order: "purchase",
};

export const DOCUMENT_CONVERT_NOUN: Readonly<Record<DocumentKind, string>> = {
  quotation: "sales invoice",
  sales_order: "sales invoice",
  purchase_order: "purchase bill",
};

/** Limits (the database checks the same ones). */
export const MAX_DOCUMENT_LINES = 100;
export const MAX_DOCUMENT_NOTES_LENGTH = 500;
export const MAX_REASON_LENGTH = 500;
/** Cancelling needs a reason of at least this many characters: a structural proposal (docs/features/3c), not a CA rule. */
export const CANCEL_REASON_MIN_LENGTH = 10;

export function kindFromSlug(slug: string): DocumentKind | null {
  return DOCUMENT_KINDS.find((k) => DOCUMENT_SLUGS[k] === slug) ?? null;
}

/** "A quotation is not a tax invoice and does not change your books." Shown on every screen of every document. */
export function notTaxInvoiceNote(kind: DocumentKind): string {
  return `A ${DOCUMENT_KIND_LABELS[kind].toLowerCase()} is not a tax invoice and does not change your books.`;
}

/** The same sentence for a screen that covers every kind (the sidebar landing, the command palette). */
export const NOT_A_TAX_INVOICE_GENERIC = "A quotation or order is not a tax invoice and does not change your books.";

export const DOCUMENT_STATUS_LABELS: Readonly<Record<DocumentStatus, string>> = {
  draft: "Draft",
  issued: "Issued",
  accepted: "Accepted",
  rejected: "Rejected",
  expired: "Expired",
  confirmed: "Confirmed",
  cancelled: "Cancelled",
  converted: "Converted",
  superseded: "Superseded",
  discarded: "Discarded",
};

/** The badge tone of a state. Always shown WITH its word, never as a colour alone. */
export const DOCUMENT_STATUS_TONES: Readonly<
  Record<DocumentStatus, "neutral" | "info" | "success" | "warning" | "danger">
> = {
  draft: "warning",
  issued: "info",
  accepted: "success",
  rejected: "danger",
  expired: "neutral",
  confirmed: "success",
  cancelled: "danger",
  converted: "success",
  superseded: "neutral",
  discarded: "neutral",
};

/** The states a kind can be in (accepted, rejected and expired belong to a quotation; confirmed and cancelled to an order). */
export function statusesForKind(kind: DocumentKind): DocumentStatus[] {
  return DOCUMENT_STATUSES.filter((s) =>
    kind === "quotation"
      ? s !== "confirmed" && s !== "cancelled"
      : s !== "accepted" && s !== "rejected" && s !== "expired",
  );
}

/** What a person can ask of a document in a given state. */
export const DOCUMENT_ACTIONS = [
  "edit",
  "issue",
  "discard",
  "accept",
  "reject",
  "expire",
  "confirm",
  "cancel",
  "revise",
  "convert",
] as const;
export type DocumentAction = (typeof DOCUMENT_ACTIONS)[number];

/** A document that may still be revised (a new linked draft is made from it). */
export function isRevisable(kind: DocumentKind, status: DocumentStatus): boolean {
  return kind === "quotation"
    ? status === "issued" || status === "accepted" || status === "rejected" || status === "expired"
    : status === "issued" || status === "confirmed";
}

/**
 * The actions a document in this state offers, in display order. `today` is the India date; `validUntil` is a quotation's
 * last day. `linkDiscarded` = the invoice or bill draft this document was converted into has since been discarded (the
 * document may then be converted again). The database allows exactly these and refuses everything else.
 */
export function availableActions(input: {
  kind: DocumentKind;
  status: DocumentStatus;
  validUntil: string | null;
  today: string;
  linkDiscarded?: boolean;
  hasLiveRevision?: boolean;
}): DocumentAction[] {
  const { kind, status, validUntil, today } = input;
  const quote = kind === "quotation";
  const out: DocumentAction[] = [];
  switch (status) {
    case "draft":
      return ["edit", "issue", "discard"];
    case "issued":
      if (quote) {
        out.push("accept", "reject");
        if (validUntil !== null && validUntil < today) out.push("expire");
        out.push("convert");
      } else {
        out.push("confirm", "cancel");
      }
      break;
    case "accepted":
      out.push("convert");
      break;
    case "confirmed":
      out.push("cancel", "convert");
      break;
    case "converted":
      if (input.linkDiscarded) out.push("convert");
      return out;
    default:
      break;
  }
  if (isRevisable(kind, status) && !input.hasLiveRevision) out.push("revise");
  return out;
}

/** "QT-3", or "Draft" for a document that has no number yet. */
export function documentNumberLabel(number: string | null): string {
  return number ?? "Draft";
}

/** "Quotation QT-3" or "Quotation (draft)". */
export function documentTitle(kind: DocumentKind, number: string | null): string {
  return number ? `${DOCUMENT_KIND_LABELS[kind]} ${number}` : `${DOCUMENT_KIND_LABELS[kind]} (draft)`;
}

/** The statuses a list can be filtered to. */
export const DOCUMENT_LIST_STATUSES = DOCUMENT_STATUSES;

/** The notices a page may be sent to after an action (fixed words only; the address never supplies text). */
export const DOCUMENT_NOTICES = [
  "saved",
  "issued",
  "revised",
  "converted",
  "discarded",
  "accepted",
  "rejected",
  "expired",
  "confirmed",
  "cancelled",
] as const;
export type DocumentNotice = (typeof DOCUMENT_NOTICES)[number];

export function isDocumentNotice(value: unknown): value is DocumentNotice {
  return typeof value === "string" && (DOCUMENT_NOTICES as readonly string[]).includes(value);
}

/**
 * Checks a note's reason the way the database does: cancelling needs at least `CANCEL_REASON_MIN_LENGTH` characters; any
 * reason is at most `MAX_REASON_LENGTH` without control characters.
 */
export function reasonProblem(
  status: "accepted" | "rejected" | "expired" | "confirmed" | "cancelled",
  reason: string,
): string | null {
  const text = reason.trim();
  if (/[\u0000-\u001f\u007f-\u009f]/.test(text)) return "A reason cannot contain control characters.";
  if (text.length > MAX_REASON_LENGTH) return `A reason is at most ${MAX_REASON_LENGTH} characters.`;
  if (status === "cancelled" && text.length < CANCEL_REASON_MIN_LENGTH) {
    return `Enter a reason of at least ${CANCEL_REASON_MIN_LENGTH} characters.`;
  }
  return null;
}
