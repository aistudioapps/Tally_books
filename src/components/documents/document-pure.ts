/**
 * The PURE, browser-safe part of the business-documents module (quotations, sales orders, purchase orders), for the document
 * entry form and the status controls (Client Components).
 *
 * `@/modules/business-documents` (the module's public index) is `server-only` because it reads the database, and an app route
 * may not import a module's internals. The model file has no server API at all (labels, limits, which actions a state
 * offers), so the forms take the very same values from here instead of keeping a second copy that could drift.
 * Nothing here touches the database, a session or a company id.
 */
export {
  CANCEL_REASON_MIN_LENGTH,
  DOCUMENT_CONVERT_NOUN,
  DOCUMENT_INVOICE_KIND,
  DOCUMENT_KIND_LABELS,
  DOCUMENT_PARTY_LABELS,
  DOCUMENT_SLUGS,
  DOCUMENT_STATUS_LABELS,
  DOCUMENT_STATUS_TONES,
  MAX_DOCUMENT_LINES,
  MAX_DOCUMENT_NOTES_LENGTH,
  MAX_REASON_LENGTH,
  notTaxInvoiceNote,
  reasonProblem,
  type DocumentAction,
  type DocumentKind,
  type DocumentStatus,
} from "@/modules/business-documents/model";
