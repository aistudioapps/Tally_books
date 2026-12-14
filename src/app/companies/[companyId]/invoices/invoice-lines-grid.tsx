"use client";

import { Icon } from "@/components/icons";
import { MAX_DESCRIPTION_LENGTH } from "@/components/invoices/invoice-pure";
import { showQuantity } from "@/components/stock/stock-pure";
import { Button } from "@/components/ui/button";
import { displayRate, formatInr, type Money } from "@/lib/money";
import { cn } from "@/lib/utils";
import type { LedgerChoice } from "../vouchers/entry-model";
import { CELL_INPUT, LedgerPicker } from "../vouchers/ledger-picker";
import {
  canonicalDecimal,
  exceedsOnHand,
  needsNoLedger,
  rowIssues,
  type InvoiceLineState,
  type ItemChoice,
  type RowIssue,
  type TaxRateChoice,
} from "./invoice-model";

/**
 * Column layout once the grid is wide enough to be a table (container query `@2xl`, about 42rem of room): row number,
 * description, quantity, rate, ledger, the exact line amount, actions. Below that every row is a small card with
 * labelled fields.
 */
const ROW_COLUMNS = "@2xl:grid-cols-[2.25rem_minmax(0,2.2fr)_6rem_7.5rem_minmax(0,1.6fr)_8rem_2.75rem]";
/** The same with the tax column (GST, Phase 4): a rate picker and an HSN/SAC field between the rate and the ledger. */
const ROW_COLUMNS_GST = "@2xl:grid-cols-[2.25rem_minmax(0,2fr)_5.5rem_7rem_9.5rem_minmax(0,1.5fr)_7.5rem_2.75rem]";
/** A business document (quotation, order) has no ledger: the same two layouts without the ledger column. */
const ROW_COLUMNS_DOCUMENT = "@2xl:grid-cols-[2.25rem_minmax(0,2.8fr)_6rem_7.5rem_8rem_2.75rem]";
const ROW_COLUMNS_DOCUMENT_GST = "@2xl:grid-cols-[2.25rem_minmax(0,2.4fr)_5.5rem_7rem_9.5rem_7.5rem_2.75rem]";
const CELL = "min-w-0 @2xl:border-l";

/**
 * The lines of an invoice or bill: a tight table of 36px rows with right-aligned numbers. Each row is a labelled group
 * ("Line 1") of a description, a quantity, a rate, a ledger and the exact amount (quantity x rate, shown to the paisa, never
 * rounded), plus a remove button. Every field has a real <label> that includes the line number ("Quantity for line 2"): in
 * the table layout the labels are hidden visually and a header row names the columns instead.
 *
 * Keyboard behaviour (Enter along the row, a new row from the last cell, the shortcuts) is handled by the form that owns
 * this grid.
 */
export function InvoiceLinesGrid({
  idPrefix,
  kind,
  lines,
  ledgers,
  items,
  negativeStockAllowed,
  showGst,
  taxRates,
  documentMode = false,
  amounts,
  showErrors,
  canRemove,
  onChange,
  onLedger,
  onItem,
  onRemove,
  onPicked,
  onItemPicked,
}: {
  idPrefix: string;
  kind: "sales" | "purchase";
  lines: readonly InvoiceLineState[];
  ledgers: readonly LedgerChoice[];
  /**
   * The active items for the optional item picker of each line (Phase 3b, D-064). With no items (and no line that has one)
   * the grid is exactly what it was before items existed.
   */
  items: readonly ItemChoice[];
  /** The company lets stock go below zero: no "more than on hand" hint then (the database decides either way). */
  negativeStockAllowed: boolean;
  /**
   * GST (Phase 4): the company is Regular with a GSTIN, so every line may carry a tax rate and an HSN/SAC. Without it the
   * grid has no tax column and is exactly what it was before GST existed.
   */
  showGst: boolean;
  /** The active tax rates for the picker. */
  taxRates: readonly TaxRateChoice[];
  /**
   * Quotations, sales orders and purchase orders (Phase 3c) reuse this grid: their lines have no ledger (nothing is posted)
   * and no stock hint (nothing is checked), so the ledger column, the ledger picker and the on-hand note are left out.
   */
  documentMode?: boolean;
  /** The exact amount of each started row by its key (`null` = none yet or a problem). */
  amounts: ReadonlyMap<string, Money | null>;
  /** After a failed save, rows with something missing are marked as invalid. */
  showErrors: boolean;
  canRemove: boolean;
  onChange: (key: string, patch: Partial<InvoiceLineState>) => void;
  /** A ledger was chosen (or cleared) on a row. */
  onLedger: (key: string, ledgerId: string) => void;
  /** An item was chosen (or cleared) on a row. */
  onItem: (key: string, itemId: string) => void;
  onRemove: (key: string) => void;
  onPicked: (key: string) => void;
  /** An item was picked from the list: the form moves on to the quantity. */
  onItemPicked: (key: string) => void;
}) {
  const showItems = items.length > 0 || lines.some((l) => (l.itemId ?? "") !== "");
  const columns = documentMode
    ? showGst
      ? ROW_COLUMNS_DOCUMENT_GST
      : ROW_COLUMNS_DOCUMENT
    : showGst
      ? ROW_COLUMNS_GST
      : ROW_COLUMNS;
  const itemChoices = items.map((i) => ({
    id: i.id,
    name: i.name,
    code: i.code,
    path: kind === "sales" && !documentMode ? `${i.unit}, ${showQuantity(i.onHand)} on hand` : i.unit,
  }));
  return (
    <div className="@container">
      <div
        aria-hidden="true"
        className={cn(
          "text-muted-foreground bg-muted/50 hidden h-8 items-center border-y text-xs font-medium @2xl:grid",
          columns,
        )}
      >
        <span className="text-center">#</span>
        <span className="px-2.5">Description</span>
        <span className="px-2.5 text-right">Quantity</span>
        <span className="px-2.5 text-right">Rate (₹)</span>
        {showGst ? <span className="px-2.5">Tax rate, HSN/SAC</span> : null}
        {documentMode ? null : <span className="px-2.5">Ledger</span>}
        <span className="px-2.5 text-right">Amount (₹)</span>
        <span />
      </div>
      <ol className="flex flex-col gap-3 p-3 @2xl:gap-0 @2xl:p-0">
        {lines.map((line, index) => {
          const n = index + 1;
          const base = `${idPrefix}-${line.key}`;
          const issues = rowIssues(line, showErrors, kind, !documentMode);
          const issueId = `${base}-issues`;
          const has = (field: RowIssue["field"]) => issues.some((i) => i.field === field);
          const describedFor = (...fields: RowIssue["field"][]) =>
            issues.some((i) => fields.includes(i.field)) ? issueId : undefined;
          const amount = amounts.get(line.key) ?? null;
          const item = items.find((i) => i.id === line.itemId);
          const itemSet = (line.itemId ?? "") !== "";
          const noLedger = needsNoLedger(line, kind);
          return (
            <li
              key={line.key}
              role="group"
              aria-label={`Line ${n}`}
              data-row={line.key}
              className={cn(
                "group/row bg-card grid grid-cols-2 gap-x-3 gap-y-2 rounded-lg border p-3",
                "@2xl:items-stretch @2xl:gap-0 @2xl:rounded-none @2xl:border-0 @2xl:border-b @2xl:bg-transparent @2xl:p-0",
                "@2xl:hover:bg-muted/40 @2xl:focus-within:bg-accent/50",
                columns,
              )}
            >
              <div
                aria-hidden="true"
                className="text-muted-foreground order-1 flex items-center text-xs font-semibold @2xl:order-none @2xl:justify-center @2xl:font-normal @2xl:tabular-nums"
              >
                <span className="@2xl:hidden">Line {n}</span>
                <span className="hidden @2xl:inline">{n}</span>
              </div>

              <div className={cn(CELL, "order-3 col-span-2 @2xl:order-none @2xl:col-span-1")}>
                {showItems ? (
                  <div className="@2xl:border-b">
                    <label htmlFor={`${base}-item`} className="sr-only">
                      Item for line {n} (optional)
                    </label>
                    <LedgerPicker
                      id={`${base}-item`}
                      options={itemChoices}
                      value={line.itemId ?? ""}
                      fallbackLabel={line.itemLabel ?? ""}
                      invalid={false}
                      dataLine={line.key}
                      cell="item"
                      noun="item"
                      placeholder="Item (optional)"
                      emptyHint="New items are added on the Items page."
                      onSelect={(itemId) => onItem(line.key, itemId)}
                      onPicked={() => onItemPicked(line.key)}
                    />
                    {itemSet && item && kind === "sales" && !documentMode ? (
                      <p
                        className="text-muted-foreground px-1 pt-1 text-xs @2xl:px-2.5 @2xl:pt-0"
                        data-testid={`line-on-hand-${n}`}
                      >
                        On hand: {showQuantity(item.onHand)} {item.unit}
                        {!negativeStockAllowed && exceedsOnHand(line.quantity, item.onHand)
                          ? ". The quantity is more than what is on hand."
                          : ""}
                      </p>
                    ) : null}
                  </div>
                ) : null}
                <label htmlFor={`${base}-description`} className="sr-only">
                  Description for line {n}
                </label>
                <input
                  id={`${base}-description`}
                  data-line={line.key}
                  data-cell="description"
                  value={line.description}
                  maxLength={MAX_DESCRIPTION_LENGTH}
                  autoComplete="off"
                  placeholder="Description"
                  aria-invalid={has("description") ? true : undefined}
                  aria-describedby={describedFor("description")}
                  className={cn(CELL_INPUT, "@2xl:placeholder:text-muted-foreground/60")}
                  onChange={(event) => onChange(line.key, { description: event.target.value })}
                />
              </div>

              <NumberCell
                id={`${base}-quantity`}
                label="Quantity"
                line={n}
                cell="quantity"
                lineKey={line.key}
                value={line.quantity}
                order="order-4"
                invalid={has("quantity") || has("amount")}
                describedBy={describedFor("quantity", "amount")}
                onChange={(value) => onChange(line.key, { quantity: value })}
              />
              <NumberCell
                id={`${base}-rate`}
                label="Rate"
                line={n}
                cell="rate"
                lineKey={line.key}
                value={line.rate}
                order="order-5"
                invalid={has("rate") || has("amount")}
                describedBy={describedFor("rate", "amount")}
                onChange={(value) => onChange(line.key, { rate: value })}
              />

              {showGst ? (
                <TaxCell
                  base={base}
                  n={n}
                  line={line}
                  rates={taxRates}
                  invalid={has("hsn")}
                  describedBy={describedFor("hsn")}
                  onChange={(patch) => onChange(line.key, patch)}
                />
              ) : null}

              {documentMode ? null : (
                <div className={cn(CELL, "order-6 col-span-2 @2xl:order-none @2xl:col-span-1")}>
                  <label htmlFor={`${base}-ledger`} className="sr-only">
                    Ledger for line {n}
                  </label>
                  {noLedger ? (
                    <p
                      className="text-muted-foreground flex h-9 items-center px-1 text-[13px] @2xl:px-2.5"
                      data-testid={`line-inventory-${n}`}
                    >
                      Inventory (set automatically)
                    </p>
                  ) : (
                    <LedgerPicker
                      // A ledger the FORM filled in (a later blank line inherits the one just picked) bumps `ledgerSync`, which
                      // remounts the picker so it shows the new name; a ledger the person picks never changes the key.
                      key={line.ledgerSync ?? 0}
                      id={`${base}-ledger`}
                      options={ledgers}
                      value={line.ledgerId}
                      fallbackLabel={line.ledgerLabel}
                      invalid={has("ledger")}
                      describedBy={describedFor("ledger")}
                      dataLine={line.key}
                      onSelect={(ledgerId) => onLedger(line.key, ledgerId)}
                      onPicked={() => onPicked(line.key)}
                    />
                  )}
                </div>
              )}

              <div
                className={cn(
                  CELL,
                  "order-7 col-span-2 flex items-center justify-between gap-2 px-1 @2xl:order-none @2xl:col-span-1 @2xl:justify-end @2xl:px-2.5",
                )}
              >
                <span className="text-muted-foreground text-xs @2xl:sr-only">Amount (₹) for line {n}</span>
                <output
                  data-testid={`line-amount-${n}`}
                  aria-label={`Amount for line ${n}`}
                  className={cn(
                    "text-[13px] font-medium tabular-nums",
                    amount === null && "text-muted-foreground font-normal",
                  )}
                >
                  {amount === null ? "—" : formatInr(amount)}
                </output>
              </div>

              <div className={cn(CELL, "order-2 flex items-center justify-end @2xl:order-none @2xl:px-1")}>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={!canRemove}
                  aria-label={`Remove line ${n}`}
                  aria-keyshortcuts="Alt+Backspace"
                  title="Remove this line. Alt+Backspace"
                  className="text-muted-foreground hover:text-destructive size-11 scroll-mb-40 p-0 @2xl:size-7"
                  onClick={() => onRemove(line.key)}
                >
                  <Icon name="x" className="size-4" />
                </Button>
              </div>

              {issues.length > 0 ? (
                <p
                  id={issueId}
                  className="text-destructive order-8 col-span-2 flex items-start gap-1.5 text-xs @2xl:order-none @2xl:col-span-full @2xl:border-l-2 @2xl:border-destructive @2xl:bg-danger-soft @2xl:px-3 @2xl:py-1"
                >
                  <Icon name="alert" className="mt-px size-3.5 shrink-0" />
                  <span>{issues.map((i) => i.message).join(" ")}</span>
                </p>
              ) : null}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/**
 * GST (Phase 4): the tax rate of one line (a picker of the company's active rates; "No tax" = an untaxed line) and the line's
 * HSN/SAC (optional; 4, 6 or 8 digits; when empty the database takes the item's). A rate that was deactivated after the draft
 * was saved stays in the list, marked inactive, so the draft can still be read; the database refuses to save it again.
 * Not CA-verified.
 */
function TaxCell({
  base,
  n,
  line,
  rates,
  invalid,
  describedBy,
  onChange,
}: {
  base: string;
  n: number;
  line: InvoiceLineState;
  rates: readonly TaxRateChoice[];
  invalid: boolean;
  describedBy: string | undefined;
  onChange: (patch: Partial<InvoiceLineState>) => void;
}) {
  const chosen = line.taxRateId ?? "";
  const known = rates.some((r) => r.id === chosen);
  return (
    <div
      className={cn(
        CELL,
        "order-5 col-span-2 @2xl:order-none @2xl:col-span-1 @2xl:flex @2xl:flex-col @2xl:justify-center",
      )}
    >
      <label htmlFor={`${base}-tax`} className="mb-1 block text-xs font-medium @2xl:sr-only">
        Tax rate<span className="sr-only"> for line {n}</span>
      </label>
      <select
        id={`${base}-tax`}
        data-line={line.key}
        data-cell="tax"
        value={chosen}
        className={cn(CELL_INPUT, "pr-1")}
        onChange={(event) => {
          const id = event.target.value;
          const picked = rates.find((r) => r.id === id);
          onChange({
            taxRateId: id,
            taxRatePercent: picked ? picked.ratePercent : "",
            taxRateLabel: picked ? picked.name : "",
          });
        }}
      >
        <option value="">No tax</option>
        {rates.map((r) => (
          <option key={r.id} value={r.id}>
            {r.name} ({displayRate(r.ratePercent)}%)
          </option>
        ))}
        {chosen !== "" && !known ? (
          <option value={chosen}>
            {line.taxRateLabel ?? "Saved rate"}
            {line.taxRatePercent ? ` (${displayRate(line.taxRatePercent)}%)` : ""} - inactive
          </option>
        ) : null}
      </select>
      <label htmlFor={`${base}-hsn`} className="mt-1 mb-1 block text-xs font-medium @2xl:sr-only">
        HSN/SAC<span className="sr-only"> for line {n}</span>
      </label>
      <input
        id={`${base}-hsn`}
        data-line={line.key}
        data-cell="hsn"
        type="text"
        inputMode="numeric"
        autoComplete="off"
        spellCheck={false}
        maxLength={8}
        placeholder="HSN/SAC"
        value={line.hsnSac ?? ""}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={describedBy}
        className={cn(CELL_INPUT, "tabular-nums")}
        onChange={(event) => onChange({ hsnSac: event.target.value.replace(/\D/g, "") })}
      />
    </div>
  );
}

function NumberCell({
  id,
  label,
  line,
  cell,
  lineKey,
  value,
  order,
  invalid,
  describedBy,
  onChange,
}: {
  id: string;
  label: string;
  line: number;
  cell: "quantity" | "rate";
  lineKey: string;
  value: string;
  order: string;
  invalid: boolean;
  describedBy: string | undefined;
  onChange: (value: string) => void;
}) {
  return (
    <div className={cn(CELL, order, "@2xl:order-none")}>
      <label htmlFor={id} className="mb-1 block text-xs font-medium @2xl:sr-only">
        {label}
        <span className="sr-only"> for line {line}</span>
      </label>
      <input
        id={id}
        data-line={lineKey}
        data-cell={cell}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        spellCheck={false}
        value={value}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={describedBy}
        className={cn(CELL_INPUT, "text-right tabular-nums")}
        onChange={(event) => onChange(event.target.value)}
        onBlur={(event) => {
          const text = canonicalDecimal(event.target.value);
          if (text !== event.target.value) onChange(text);
        }}
      />
    </div>
  );
}
