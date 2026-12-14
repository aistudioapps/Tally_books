import "server-only";
import type { z } from "zod";
import type { VerifiedUser } from "@/lib/auth/verified-user.server";
import { refused, type ActionResult } from "@/lib/kg-errors";
import type { Permission } from "@/lib/permissions";
import { readInCompany, writeInCompany, type CompanyContext } from "@/lib/tenant.server";
import { todayInIndia } from "@/modules/vouchers";
import {
  averageCost,
  isMovementType,
  ITEM_LEDGER_EXPORT_ROWS,
  ITEM_LEDGER_PAGE_ROWS,
  movementHref,
  openingBefore,
  reconcile,
  sumValues,
  type ItemRow,
  type LedgerMovement,
} from "./model";
import {
  createItemSchema,
  createStockLedgersSchema,
  isValidIsoDate,
  saveAdjustmentSchema,
  setItemActiveSchema,
  stockLedgersSchema,
  tokenForInvalid,
  updateItemSchema,
  type SaveAdjustmentInput,
} from "./schemas";

export {
  averageCost,
  cleanSearch,
  EMPTY_ADJUSTMENT_LINE,
  filterItems,
  INITIAL_STOCK_STATE,
  isMovementType,
  isStockNotice,
  ITEM_LEDGER_EXPORT_ROWS,
  ITEM_LEDGER_PAGE_ROWS,
  itemMatches,
  MAX_ADJUSTMENT_LINES,
  MAX_ITEM_CODE_LENGTH,
  MAX_ITEM_NAME_LENGTH,
  MAX_ITEM_SEARCH_LENGTH,
  MAX_NARRATION_LENGTH,
  MAX_REASON_LENGTH,
  MAX_UNIT_LENGTH,
  MOVEMENT_LABELS,
  movementHref,
  movementPath,
  NEGATIVE_STOCK_LABELS,
  openingBefore,
  reconcile,
  showQuantity,
  STOCK_NOTICES,
  sumValues,
  UNIT_SUGGESTIONS,
  VALUATION_LABELS,
  type AdjustmentLineDraft,
  type ItemRow,
  type LedgerMovement,
  type MovementType,
  type StockActionState,
  type StockNotice,
} from "./model";
export { stockCsvFileName, stockSummaryCsv, itemLedgerCsv, itemsCsv } from "./csv-rows";

/**
 * Items and perpetual stock (Phase 3b, D-064). An ITEM is master data (never deleted, only deactivated). Stock quantity
 * and value are DERIVED from `stock_movements`, which the database writes only inside the posting transaction of an
 * invoice, a bill or a stock adjustment, in posting order; nothing here values stock or writes a movement. The valuation
 * rules are PROVISIONAL and not CA-verified (docs/features/3b-items-and-stock.md).
 *
 * `companyIdHint` is only a selection hint (TIR-002 / TIR-003). The id of an item, ledger, group or voucher a person
 * picked is a TARGET that the database resolves inside the verified company (TIR-066): another company's id is "not
 * found". Quantities and values are decimal STRINGS from the database to the screen and back, summed with `Money` and
 * `Quantity` (BigInt), never a JavaScript number. A write validates its input first (a failure is a fixed message, never
 * the validator's text) and the database function re-checks the permission.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The names the one-click ledgers get. */
export const INVENTORY_LEDGER_NAME = "Inventory";
export const COGS_LEDGER_NAME = "Cost of Goods Sold";
export const ADJUSTMENT_LEDGER_NAME = "Stock Adjustments";

type Tx = CompanyContext["tx"];

// ---------------------------------------------------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------------------------------------------------

interface ItemSqlRow {
  id: string;
  name: string;
  code: string | null;
  unit: string;
  is_active: boolean;
  sale_rate: string | null;
  purchase_rate: string | null;
  qty: string | null;
  stock_value: string | null;
}

function toItemRow(r: ItemSqlRow, canSeeStock: boolean): ItemRow {
  return {
    id: r.id,
    name: r.name,
    code: r.code,
    unit: r.unit,
    isActive: r.is_active,
    saleRate: r.sale_rate,
    purchaseRate: r.purchase_rate,
    onHand: canSeeStock ? (r.qty ?? "0.000") : null,
    stockValue: canSeeStock ? (r.stock_value ?? "0.00") : null,
  };
}

export interface ItemsView {
  items: ItemRow[];
  permissions: readonly Permission[];
  /** The company has chosen its stock ledgers (items can be bought and sold only once it has). */
  stockLedgersChosen: boolean;
}

/**
 * Every item of the company, by name (needs `accounts.view`; the quantity on hand and its value also need
 * `vouchers.view` and are `null` without it). Searching and hiding inactive items is done by the page with `filterItems`.
 */
export async function listItems(user: VerifiedUser, companyIdHint: string): Promise<ItemsView | null> {
  return readInCompany(user, companyIdHint, "accounts.view", async ({ tx, permissions }) => {
    const rows = await tx.$queryRaw<ItemSqlRow[]>`
      SELECT i.id::text AS id, i.name, i.code, i.unit, i.is_active,
             i.sale_rate::numeric(18,2)::text AS sale_rate, i.purchase_rate::numeric(18,2)::text AS purchase_rate,
             p.qty::numeric(18,3)::text AS qty, p.value::numeric(18,2)::text AS stock_value
        FROM app.items i
        LEFT JOIN app.stock_positions p ON p.company_id = i.company_id AND p.item_id = i.id
       WHERE i.company_id = app.current_company_id()
       ORDER BY lower(i.name), i.id
       LIMIT 10000`;
    const canSeeStock = permissions.has("vouchers.view");
    const [set] = await tx.$queryRaw<{ chosen: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM app.stock_settings s WHERE s.company_id = app.current_company_id()) AS chosen`;
    return {
      items: rows.map((r) => toItemRow(r, canSeeStock)),
      permissions: [...permissions].sort(),
      stockLedgersChosen: set?.chosen === true && canSeeStock,
    };
  });
}

export interface ItemDetail {
  item: ItemRow;
  /** The average cost of what is on hand (display only); `null` when nothing is on hand or the person may not see stock. */
  averageCost: string | null;
  /** The item has stock history: its unit can no longer be changed. */
  hasMovements: boolean;
  permissions: readonly Permission[];
}

/** One item with its position (needs `accounts.view`); `null` = malformed id, not found, or not allowed. */
export async function getItem(user: VerifiedUser, companyIdHint: string, itemId: string): Promise<ItemDetail | null> {
  if (!UUID.test(itemId)) return null;
  return readInCompany(user, companyIdHint, "accounts.view", async ({ tx, permissions }) => {
    const [row] = await tx.$queryRaw<ItemSqlRow[]>`
      SELECT i.id::text AS id, i.name, i.code, i.unit, i.is_active,
             i.sale_rate::numeric(18,2)::text AS sale_rate, i.purchase_rate::numeric(18,2)::text AS purchase_rate,
             p.qty::numeric(18,3)::text AS qty, p.value::numeric(18,2)::text AS stock_value
        FROM app.items i
        LEFT JOIN app.stock_positions p ON p.company_id = i.company_id AND p.item_id = i.id
       WHERE i.id = ${itemId}::uuid AND i.company_id = app.current_company_id()`;
    if (!row) return null;
    const canSeeStock = permissions.has("vouchers.view");
    const item = toItemRow(row, canSeeStock);
    let hasMovements = false;
    if (canSeeStock) {
      const [m] = await tx.$queryRaw<{ present: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM app.stock_movements sm
                        WHERE sm.company_id = app.current_company_id() AND sm.item_id = ${itemId}::uuid) AS present`;
      hasMovements = m?.present === true;
    }
    return {
      item,
      averageCost: item.onHand !== null && item.stockValue !== null ? averageCost(item.stockValue, item.onHand) : null,
      hasMovements,
      permissions: [...permissions].sort(),
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The item's stock ledger
// ---------------------------------------------------------------------------------------------------------------------

export interface ItemLedger {
  item: ItemRow;
  /** The quantity and value on hand before the first listed movement (the state after all earlier movements). */
  opening: { qty: string; value: string };
  movements: LedgerMovement[];
  /** The ledger is longer than what was loaded: the EARLIEST rows are left out (the opening carries them). */
  truncated: boolean;
  permissions: readonly Permission[];
}

/**
 * Every stock movement of one item in POSTING ORDER with the quantity and value on hand after each one (needs
 * `vouchers.view` and `accounts.view`). Costs were fixed at posting, so the running value is the valuation state at that
 * moment, not a re-computation. The newest `ITEM_LEDGER_PAGE_ROWS` rows are shown (`forExport` raises the cap); an
 * earlier part is summarised by `opening`. `null` = malformed id, not found, or not allowed.
 */
export async function getItemLedger(
  user: VerifiedUser,
  companyIdHint: string,
  itemId: string,
  options: { forExport?: boolean } = {},
): Promise<ItemLedger | null> {
  if (!UUID.test(itemId)) return null;
  const cap = options.forExport ? ITEM_LEDGER_EXPORT_ROWS : ITEM_LEDGER_PAGE_ROWS;
  return readInCompany(user, companyIdHint, "vouchers.view", async ({ tx, permissions }) => {
    if (!permissions.has("accounts.view")) return null;
    const [itemRow] = await tx.$queryRaw<ItemSqlRow[]>`
      SELECT i.id::text AS id, i.name, i.code, i.unit, i.is_active,
             i.sale_rate::numeric(18,2)::text AS sale_rate, i.purchase_rate::numeric(18,2)::text AS purchase_rate,
             p.qty::numeric(18,3)::text AS qty, p.value::numeric(18,2)::text AS stock_value
        FROM app.items i
        LEFT JOIN app.stock_positions p ON p.company_id = i.company_id AND p.item_id = i.id
       WHERE i.id = ${itemId}::uuid AND i.company_id = app.current_company_id()`;
    if (!itemRow) return null;
    // The running figures are summed over EVERY movement of the item in posting order (an exact numeric window); only then
    // are the newest rows picked, so a truncated list still carries the right running figures.
    const rows = await tx.$queryRaw<
      {
        seq: string;
        date: string;
        type: string;
        voucher_id: string;
        voucher_number: string | null;
        voucher_type: string;
        is_reversal: boolean;
        qty_in: string;
        qty_out: string;
        value_in: string;
        value_out: string;
        run_qty: string;
        run_value: string;
      }[]
    >`
      WITH m AS (
        SELECT sm.posting_seq, sm.movement_date, sm.movement_type, sm.voucher_id, sm.qty_in, sm.qty_out, sm.value_in, sm.value_out,
               sum(sm.qty_in - sm.qty_out) OVER w AS run_qty, sum(sm.value_in - sm.value_out) OVER w AS run_value
          FROM app.stock_movements sm
         WHERE sm.company_id = app.current_company_id() AND sm.item_id = ${itemId}::uuid
        WINDOW w AS (ORDER BY sm.posting_seq ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
      )
      SELECT m.posting_seq::text AS seq, m.movement_date::text AS date, m.movement_type AS type, m.voucher_id::text AS voucher_id,
             v.number AS voucher_number, v.voucher_type, (rr.reversal_id IS NOT NULL) AS is_reversal,
             m.qty_in::numeric(18,3)::text AS qty_in, m.qty_out::numeric(18,3)::text AS qty_out,
             m.value_in::numeric(18,2)::text AS value_in, m.value_out::numeric(18,2)::text AS value_out,
             m.run_qty::numeric(18,3)::text AS run_qty, m.run_value::numeric(18,2)::text AS run_value
        FROM m
        JOIN app.vouchers v ON v.company_id = app.current_company_id() AND v.id = m.voucher_id
        LEFT JOIN app.voucher_reversals rr ON rr.reversal_id = v.id
       ORDER BY m.posting_seq DESC
       LIMIT ${cap + 1}::int`;
    const truncated = rows.length > cap;
    const newestFirst = truncated ? rows.slice(0, cap) : rows;
    const movements = newestFirst.reverse().flatMap((r): LedgerMovement[] =>
      isMovementType(r.type)
        ? [
            {
              seq: r.seq,
              date: r.date,
              type: r.type,
              voucherId: r.voucher_id,
              voucherNumber: r.voucher_number,
              href: movementHref(r.voucher_type, r.is_reversal),
              qtyIn: r.qty_in,
              qtyOut: r.qty_out,
              valueIn: r.value_in,
              valueOut: r.value_out,
              runningQty: r.run_qty,
              runningValue: r.run_value,
            },
          ]
        : [],
    );
    const first = movements[0];
    const opening = (first ? openingBefore(first) : null) ?? { qty: "0.000", value: "0.00" };
    return {
      item: toItemRow(itemRow, true),
      opening,
      movements,
      truncated,
      permissions: [...permissions].sort(),
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The stock summary and its reconciliation to the Inventory ledger
// ---------------------------------------------------------------------------------------------------------------------

export interface StockSummaryRow {
  itemId: string;
  name: string;
  code: string | null;
  unit: string;
  isActive: boolean;
  qty: string;
  /** Average cost of what is on hand; `null` when nothing is on hand (display only). */
  averageCost: string | null;
  value: string;
}

export interface StockSummary {
  /** The date the quantities and values are as of ("YYYY-MM-DD"): movements dated on or before it. */
  asOn: string;
  rows: StockSummaryRow[];
  /** The exact sum of the item values. */
  totalValue: string;
  /** The Inventory ledger (chosen in the stock settings); `null` until chosen. */
  inventoryLedger: { id: string; name: string } | null;
  /** The ledger's balance as of the same date (debit minus credit over POSTED lines); `null` until the ledger is chosen. */
  ledgerBalance: string | null;
  /** Stock value minus ledger balance, and whether they agree; `null` until the ledger is chosen. */
  reconciliation: { difference: string; agrees: boolean } | null;
  valuation: string | null;
  negativeStock: string | null;
  permissions: readonly Permission[];
}

/**
 * The stock summary as on `asOn` (default today, India time): every item with a stock movement on or before that date,
 * its quantity on hand, average cost and value, the total and whether it agrees with the Inventory ledger. Needs
 * `vouchers.view` and `accounts.view`. Both sides are exact `numeric` sums over POSTED data: the movements and the
 * Inventory ledger lines of the same vouchers, so the difference is zero unless something outside the posting engine wrote
 * to the ledger (the database refuses that). `null` = not found / not allowed / `asOn` not a date.
 */
export async function getStockSummary(
  user: VerifiedUser,
  companyIdHint: string,
  asOnRaw?: string | null,
): Promise<StockSummary | null> {
  const asOn = asOnRaw ? (isValidIsoDate(asOnRaw) ? asOnRaw : null) : todayInIndia();
  if (asOn === null) return null;
  return readInCompany(user, companyIdHint, "vouchers.view", async ({ tx, permissions }) => {
    if (!permissions.has("accounts.view")) return null;
    const rows = await tx.$queryRaw<
      {
        id: string;
        name: string;
        code: string | null;
        unit: string;
        is_active: boolean;
        qty: string;
        stock_value: string;
      }[]
    >`
      SELECT i.id::text AS id, i.name, i.code, i.unit, i.is_active,
             sum(m.qty_in - m.qty_out)::numeric(18,3)::text AS qty, sum(m.value_in - m.value_out)::numeric(18,2)::text AS stock_value
        FROM app.items i
        JOIN app.stock_movements m ON m.company_id = i.company_id AND m.item_id = i.id
       WHERE i.company_id = app.current_company_id() AND m.movement_date <= ${asOn}::date
       GROUP BY i.id, i.name, i.code, i.unit, i.is_active
       ORDER BY lower(i.name), i.id`;
    const [setting] = await tx.$queryRaw<{ id: string; name: string }[]>`
      SELECT s.inventory_ledger_id::text AS id, g.name
        FROM app.stock_settings s
        JOIN app.ledgers g ON g.company_id = s.company_id AND g.id = s.inventory_ledger_id
       WHERE s.company_id = app.current_company_id()`;
    let ledgerBalance: string | null = null;
    if (setting) {
      const [bal] = await tx.$queryRaw<{ balance: string }[]>`
        SELECT (coalesce(sum(vl.debit), 0) - coalesce(sum(vl.credit), 0))::numeric(18,2)::text AS balance
          FROM app.voucher_lines vl
          JOIN app.vouchers v ON v.company_id = vl.company_id AND v.id = vl.voucher_id
         WHERE vl.company_id = app.current_company_id() AND vl.ledger_id = ${setting.id}::uuid
           AND v.status = 'posted' AND v.voucher_date <= ${asOn}::date`;
      ledgerBalance = bal?.balance ?? "0.00";
    }
    const [policy] = await tx.$queryRaw<{ valuation: string | null; negative: string | null }[]>`
      SELECT p.stock_valuation AS valuation, p.negative_stock AS negative
        FROM app.company_policies p WHERE p.company_id = app.current_company_id()`;
    const summaryRows = rows.map((r): StockSummaryRow => ({
      itemId: r.id,
      name: r.name,
      code: r.code,
      unit: r.unit,
      isActive: r.is_active,
      qty: r.qty,
      averageCost: averageCost(r.stock_value, r.qty),
      value: r.stock_value,
    }));
    const totalValue = sumValues(summaryRows.map((r) => r.value));
    return {
      asOn,
      rows: summaryRows,
      totalValue,
      inventoryLedger: setting ? { id: setting.id, name: setting.name } : null,
      ledgerBalance,
      reconciliation: reconcile(totalValue, ledgerBalance),
      valuation: policy?.valuation ?? null,
      negativeStock: policy?.negative ?? null,
      permissions: [...permissions].sort(),
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The stock ledgers setting
// ---------------------------------------------------------------------------------------------------------------------

export interface StockLedgerChoice {
  id: string;
  name: string;
  active: boolean;
}

export interface StockLedgerOption {
  id: string;
  name: string;
  code: string | null;
  /** The group path, for example "Current Assets / Stock". */
  path: string;
  nature: string;
}

export interface StockGroupOption {
  id: string;
  name: string;
  path: string;
  nature: string;
}

export interface StockSettingsView {
  /** The chosen ledgers; `null` until the company has chosen them (all three are chosen together). */
  chosen: { inventory: StockLedgerChoice; cogs: StockLedgerChoice; adjustment: StockLedgerChoice } | null;
  /** The Inventory ledger can no longer be changed: a posted stock movement exists. */
  locked: boolean;
  /** Active ledgers to pick from. Empty without `accounts.view`. */
  ledgers: StockLedgerOption[];
  /** Active groups the three ledgers can be created in with one click. Empty unless the person holds `accounts.manage`. */
  groups: StockGroupOption[];
  suggestedNames: { inventory: string; cogs: string; adjustment: string };
  valuation: string | null;
  negativeStock: string | null;
  permissions: readonly Permission[];
}

async function loadLedgerOptions(tx: Tx): Promise<StockLedgerOption[]> {
  return tx.$queryRaw<StockLedgerOption[]>`
    WITH RECURSIVE tree AS (
      SELECT g.id, g.name::text AS path, 1 AS depth
        FROM app.account_groups g WHERE g.company_id = app.current_company_id() AND g.parent_id IS NULL
      UNION ALL
      SELECT c.id, t.path || ' / ' || c.name, t.depth + 1
        FROM app.account_groups c JOIN tree t ON c.parent_id = t.id
       WHERE c.company_id = app.current_company_id() AND t.depth < 12
    )
    SELECT l.id::text AS id, l.name, l.code, t.path, g.nature
      FROM app.ledgers l
      JOIN app.account_groups g ON g.company_id = l.company_id AND g.id = l.group_id
      JOIN tree t ON t.id = g.id
     WHERE l.company_id = app.current_company_id() AND l.is_active
     ORDER BY lower(l.name), l.id`;
}

async function loadGroupOptions(tx: Tx): Promise<StockGroupOption[]> {
  return tx.$queryRaw<StockGroupOption[]>`
    WITH RECURSIVE tree AS (
      SELECT g.id, g.name::text AS path, 1 AS depth
        FROM app.account_groups g WHERE g.company_id = app.current_company_id() AND g.parent_id IS NULL
      UNION ALL
      SELECT c.id, t.path || ' / ' || c.name, t.depth + 1
        FROM app.account_groups c JOIN tree t ON c.parent_id = t.id
       WHERE c.company_id = app.current_company_id() AND t.depth < 12
    )
    SELECT g.id::text AS id, g.name, t.path, g.nature
      FROM app.account_groups g JOIN tree t ON t.id = g.id
     WHERE g.company_id = app.current_company_id() AND g.is_active
     ORDER BY t.path, g.id`;
}

/** The company's three stock ledgers and what is needed to change them. Needs `vouchers.view`; changing needs `company.update`. */
export async function getStockSettings(user: VerifiedUser, companyIdHint: string): Promise<StockSettingsView | null> {
  return readInCompany(user, companyIdHint, "vouchers.view", async ({ tx, permissions }) => {
    const [row] = await tx.$queryRaw<
      {
        inv_id: string;
        inv_name: string;
        inv_active: boolean;
        cogs_id: string;
        cogs_name: string;
        cogs_active: boolean;
        adj_id: string;
        adj_name: string;
        adj_active: boolean;
      }[]
    >`
      SELECT s.inventory_ledger_id::text AS inv_id, a.name AS inv_name, a.is_active AS inv_active,
             s.cogs_ledger_id::text AS cogs_id, b.name AS cogs_name, b.is_active AS cogs_active,
             s.adjustment_ledger_id::text AS adj_id, c.name AS adj_name, c.is_active AS adj_active
        FROM app.stock_settings s
        JOIN app.ledgers a ON a.company_id = s.company_id AND a.id = s.inventory_ledger_id
        JOIN app.ledgers b ON b.company_id = s.company_id AND b.id = s.cogs_ledger_id
        JOIN app.ledgers c ON c.company_id = s.company_id AND c.id = s.adjustment_ledger_id
       WHERE s.company_id = app.current_company_id()`;
    const [moved] = await tx.$queryRaw<{ present: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM app.stock_movements m WHERE m.company_id = app.current_company_id()) AS present`;
    const [policy] = await tx.$queryRaw<{ valuation: string | null; negative: string | null }[]>`
      SELECT p.stock_valuation AS valuation, p.negative_stock AS negative
        FROM app.company_policies p WHERE p.company_id = app.current_company_id()`;
    return {
      chosen: row
        ? {
            inventory: { id: row.inv_id, name: row.inv_name, active: row.inv_active },
            cogs: { id: row.cogs_id, name: row.cogs_name, active: row.cogs_active },
            adjustment: { id: row.adj_id, name: row.adj_name, active: row.adj_active },
          }
        : null,
      locked: moved?.present === true,
      ledgers: permissions.has("accounts.view") ? await loadLedgerOptions(tx) : [],
      groups: permissions.has("accounts.manage") ? await loadGroupOptions(tx) : [],
      suggestedNames: { inventory: INVENTORY_LEDGER_NAME, cogs: COGS_LEDGER_NAME, adjustment: ADJUSTMENT_LEDGER_NAME },
      valuation: policy?.valuation ?? null,
      negativeStock: policy?.negative ?? null,
      permissions: [...permissions].sort(),
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Stock adjustments: the form's data and one adjustment's lines
// ---------------------------------------------------------------------------------------------------------------------

export interface AdjustmentItemOption {
  id: string;
  name: string;
  code: string | null;
  unit: string;
  onHand: string;
}

export interface AdjustmentYearOption {
  id: string;
  label: string;
  startDate: string;
  endDate: string;
  status: "open" | "locked";
}

export interface AdjustmentFormData {
  /** Active items with their quantity on hand now. Empty without `accounts.view`. */
  items: AdjustmentItemOption[];
  /** False until the company has chosen its stock ledgers: an adjustment cannot be saved before that. */
  stockLedgersChosen: boolean;
  years: AdjustmentYearOption[];
  permissions: readonly Permission[];
}

/** What the adjustment form needs (needs `vouchers.create`). */
export async function getAdjustmentFormData(
  user: VerifiedUser,
  companyIdHint: string,
): Promise<AdjustmentFormData | null> {
  return readInCompany(user, companyIdHint, "vouchers.create", async ({ tx, permissions }) => {
    const items = await tx.$queryRaw<AdjustmentItemOption[]>`
      SELECT i.id::text AS id, i.name, i.code, i.unit, coalesce(p.qty, 0)::numeric(18,3)::text AS "onHand"
        FROM app.items i
        LEFT JOIN app.stock_positions p ON p.company_id = i.company_id AND p.item_id = i.id
       WHERE i.company_id = app.current_company_id() AND i.is_active
       ORDER BY lower(i.name), i.id
       LIMIT 1000`;
    const [set] = await tx.$queryRaw<{ chosen: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM app.stock_settings s WHERE s.company_id = app.current_company_id()) AS chosen`;
    const years = await tx.$queryRaw<
      { id: string; label: string; start_date: string; end_date: string; status: "open" | "locked" }[]
    >`
      SELECT id::text AS id, label, start_date::text AS start_date, end_date::text AS end_date, status
        FROM app.financial_years WHERE company_id = app.current_company_id() ORDER BY start_date DESC`;
    return {
      items,
      stockLedgersChosen: set?.chosen === true,
      years: years.map((y) => ({
        id: y.id,
        label: y.label,
        startDate: y.start_date,
        endDate: y.end_date,
        status: y.status,
      })),
      permissions: [...permissions].sort(),
    };
  });
}

export interface AdjustmentLineView {
  lineNo: number;
  itemId: string;
  itemName: string;
  itemUnit: string;
  direction: "in" | "out";
  quantity: string;
  /** In: the total value typed. Out: the cost the database took when the adjustment was posted; `null` while a draft. */
  value: string | null;
  reason: string | null;
}

/** The lines of one stock adjustment (needs `vouchers.view`; item names need `accounts.view`); `null` = not found. */
export async function getAdjustmentLines(
  user: VerifiedUser,
  companyIdHint: string,
  voucherId: string,
): Promise<AdjustmentLineView[] | null> {
  if (!UUID.test(voucherId)) return null;
  return readInCompany(user, companyIdHint, "vouchers.view", async ({ tx }) => {
    const rows = await tx.$queryRaw<
      {
        line_no: number;
        item_id: string;
        item_name: string | null;
        item_unit: string | null;
        direction: string;
        quantity: string;
        value: string | null;
        reason: string | null;
        taken: string | null;
      }[]
    >`
      SELECT l.line_no::int AS line_no, l.item_id::text AS item_id, i.name AS item_name, i.unit AS item_unit, l.direction,
             l.quantity::numeric(18,3)::text AS quantity, l.value::numeric(18,2)::text AS value, l.reason,
             (SELECT sum(m.value_out)::numeric(18,2)::text FROM app.stock_movements m
               WHERE m.company_id = l.company_id AND m.voucher_id = l.voucher_id AND m.line_no = l.line_no) AS taken
        FROM app.stock_adjustment_lines l
        LEFT JOIN app.items i ON i.company_id = l.company_id AND i.id = l.item_id
       WHERE l.voucher_id = ${voucherId}::uuid AND l.company_id = app.current_company_id()
       ORDER BY l.line_no`;
    return rows.map((r): AdjustmentLineView => ({
      lineNo: r.line_no,
      itemId: r.item_id,
      itemName: r.item_name ?? "Item",
      itemUnit: r.item_unit ?? "",
      direction: r.direction === "out" ? "out" : "in",
      quantity: r.quantity,
      value: r.direction === "out" ? r.taken : r.value,
      reason: r.reason,
    }));
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Validates `raw` (an action's arguments: unknown on purpose) and runs `fn` in the company as someone holding `needs`.
 * A validation failure is a fixed message, never the validator's text.
 */
async function run<S extends z.ZodType, T>(
  user: VerifiedUser,
  companyIdHint: string,
  needs: Permission,
  schema: S,
  raw: unknown,
  fn: (ctx: CompanyContext, input: z.output<S>) => Promise<T>,
): Promise<ActionResult<T>> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return refused(tokenForInvalid(parsed.error));
  return writeInCompany(user, companyIdHint, needs, (ctx) => fn(ctx, parsed.data));
}

/**
 * Creates an item (needs `accounts.manage`). `raw`: `{ name, code?, unit, saleRate?, purchaseRate? }`; the name and the code
 * are unique in the company ignoring capitals. Rates are decimal strings with at most two decimals. Returns the item's id.
 */
export async function createItem(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult<string>> {
  return run(user, companyIdHint, "accounts.manage", createItemSchema, raw, async ({ tx }, input) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT app.create_item(${input.name}::text, ${input.code}::text, ${input.unit}::text, ${input.saleRate}::text,
                             ${input.purchaseRate}::text)::text AS id`;
    return rows[0]!.id;
  });
}

/** Changes an item (needs `accounts.manage`). The unit cannot change once the item has stock history. `raw`: `{ id, ...fields of createItem }`. */
export async function updateItem(user: VerifiedUser, companyIdHint: string, raw: unknown): Promise<ActionResult> {
  return run(user, companyIdHint, "accounts.manage", updateItemSchema, raw, async ({ tx }, input) => {
    await tx.$executeRaw`
      SELECT app.update_item(${input.id}::uuid, ${input.name}::text, ${input.code}::text, ${input.unit}::text,
                             ${input.saleRate}::text, ${input.purchaseRate}::text)`;
    return undefined;
  });
}

/** Deactivates or re-activates an item (needs `accounts.manage`). Never a delete: its history stays. `raw`: `{ id, active }`. */
export async function setItemActive(user: VerifiedUser, companyIdHint: string, raw: unknown): Promise<ActionResult> {
  return run(user, companyIdHint, "accounts.manage", setItemActiveSchema, raw, async ({ tx }, input) => {
    await tx.$executeRaw`SELECT app.set_item_active(${input.id}::uuid, ${input.active}::boolean)`;
    return undefined;
  });
}

/** Chooses the company's Inventory, cost-of-goods-sold and adjustment ledgers (needs `company.update`). `raw`: `{ inventoryId, cogsId, adjustmentId }`. */
export async function setStockLedgers(user: VerifiedUser, companyIdHint: string, raw: unknown): Promise<ActionResult> {
  return run(user, companyIdHint, "company.update", stockLedgersSchema, raw, async ({ tx }, input) => {
    await tx.$executeRaw`
      SELECT app.set_stock_ledgers(${input.inventoryId}::uuid, ${input.cogsId}::uuid, ${input.adjustmentId}::uuid)`;
    return undefined;
  });
}

/**
 * The one-click path: creates the three ledgers in the groups the person picked and makes them the company's stock ledgers,
 * in ONE transaction. Needs `company.update` and `accounts.manage`. `raw`: `{ inventoryGroupId, cogsGroupId, adjustmentGroupId }`.
 * The database refuses an Inventory ledger outside an asset group and a cost ledger outside an expense group.
 */
export async function createStockLedgers(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult> {
  return run(user, companyIdHint, "company.update", createStockLedgersSchema, raw, async ({ tx }, input) => {
    const make = async (groupId: string, name: string): Promise<string> => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT app.create_ledger(${groupId}::uuid, ${name}::text, NULL::text, NULL::text)::text AS id`;
      return rows[0]!.id;
    };
    const inventory = await make(input.inventoryGroupId, INVENTORY_LEDGER_NAME);
    const cogs = await make(input.cogsGroupId, COGS_LEDGER_NAME);
    const adjustment = await make(input.adjustmentGroupId, ADJUSTMENT_LEDGER_NAME);
    await tx.$executeRaw`SELECT app.set_stock_ledgers(${inventory}::uuid, ${cogs}::uuid, ${adjustment}::uuid)`;
    return undefined;
  });
}

/** The lines in the shape the database function reads: quantities and values stay decimal STRINGS (never JSON numbers). */
function adjustmentLinesJson(input: SaveAdjustmentInput): string {
  return JSON.stringify(
    input.lines.map((l) => ({
      item_id: l.itemId,
      direction: l.direction,
      quantity: l.quantity,
      value: l.direction === "in" ? l.value : null,
      reason: l.reason,
    })),
  );
}

async function saveAdjustmentIn(tx: Tx, input: SaveAdjustmentInput): Promise<string> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT app.save_stock_adjustment_draft(${input.id}::uuid, ${input.date}::date, ${input.narration}::text,
                                           ${adjustmentLinesJson(input)}::jsonb, ${input.idempotencyKey}::text)::text AS id`;
  return rows[0]!.id;
}

/**
 * Creates a draft stock adjustment (`id` null) or replaces the date, narration and lines of an existing draft (needs
 * `vouchers.create`). `raw`: `{ id?, date, narration?, lines: { itemId, direction: "in" | "out", quantity, value?, reason? }[] (1..100),
 * idempotencyKey? }`; an "in" line carries the TOTAL value of the quantity, an "out" line none (the company's method
 * values it when the adjustment is posted). Returns the voucher id.
 */
export async function saveAdjustmentDraft(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult<string>> {
  return run(user, companyIdHint, "vouchers.create", saveAdjustmentSchema, raw, ({ tx }, input) =>
    saveAdjustmentIn(tx, input),
  );
}

/**
 * Saves and posts in ONE transaction: if posting is refused (no open financial year, stock would go negative, ...) nothing is
 * saved and the person's form stays as they typed it. Needs `vouchers.post` (the database re-checks `vouchers.create`).
 */
export async function saveAndPostAdjustment(
  user: VerifiedUser,
  companyIdHint: string,
  raw: unknown,
): Promise<ActionResult<{ id: string; number: string }>> {
  return run(user, companyIdHint, "vouchers.post", saveAdjustmentSchema, raw, async ({ tx }, input) => {
    const id = await saveAdjustmentIn(tx, input);
    const rows = await tx.$queryRaw<{ n: string }[]>`SELECT app.post_voucher(${id}::uuid) AS n`;
    return { id, number: rows[0]!.n };
  });
}
