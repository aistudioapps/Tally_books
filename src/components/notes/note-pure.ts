/**
 * The PURE, browser-safe part of the credit-debit-notes module, for the note entry form (a Client Component).
 *
 * `@/modules/credit-debit-notes` (the module's public index) is `server-only` because it reads the database, and an app route may
 * not import a module's internals (`@/modules/credit-debit-notes/model`). The model file itself has no server API at all (exact
 * BigInt text work, labels, limits), so the form takes the very same functions from here instead of keeping a second copy that
 * could drift: the line checks, the remaining quantities and the wire shape are produced by ONE implementation.
 * Nothing here touches the database, a session or a company id.
 */
export {
  CREDIT_NOTE_STOCK_NOTE,
  DEBIT_NOTE_STOCK_NOTE,
  isBlankNoteLine,
  isNoteKind,
  isUsedUp,
  lineAmountOf,
  lineProblem,
  MAX_NOTE_LINES,
  MAX_REASON_LENGTH,
  MIN_REASON_LENGTH,
  modesOf,
  noteHeading,
  NOTE_MODE_LABELS,
  NOTE_SLUGS,
  NOTE_STRUCTURE_NOTE,
  NOTE_WORDS,
  reasonProblem,
  remainingAmount,
  remainingQuantity,
  SUPPLIER_PRICE_REDUCTION_NOTE,
  toWireLines,
  type NoteKind,
  type NoteLineDraft,
  type NoteMode,
  type NoteSourceLine,
  type NoteWords,
  type WireNoteLine,
} from "@/modules/credit-debit-notes/model";
