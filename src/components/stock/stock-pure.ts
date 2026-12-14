/**
 * The PURE, browser-safe part of the stock module, for the stock forms and the invoice line grid (Client Components).
 *
 * `@/modules/stock` (the module's public index) is `server-only` because it reads the database, and an app route may not
 * import a module's internals (`@/modules/stock/model`). The model file itself has no server API at all (exact BigInt
 * quantity text work, labels, limits), so the forms take the very same functions from here instead of keeping a second copy
 * that could drift. Nothing here touches the database, a session or a company id.
 */
export {
  averageCost,
  EMPTY_ADJUSTMENT_LINE,
  INITIAL_STOCK_STATE,
  MAX_ADJUSTMENT_LINES,
  MAX_ITEM_CODE_LENGTH,
  MAX_ITEM_NAME_LENGTH,
  MAX_NARRATION_LENGTH,
  MAX_REASON_LENGTH,
  MAX_UNIT_LENGTH,
  showQuantity,
  UNIT_SUGGESTIONS,
  type AdjustmentLineDraft,
  type StockActionState,
} from "@/modules/stock/model";
