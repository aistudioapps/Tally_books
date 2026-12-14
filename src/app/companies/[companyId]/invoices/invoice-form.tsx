"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, useTransition, type FormEvent, type KeyboardEvent } from "react";
import { Icon } from "@/components/icons";
import { MAX_NOTES_LENGTH, MAX_REFERENCE_LENGTH, type InvoiceKind } from "@/components/invoices/invoice-pure";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { controlClass } from "@/components/ui/input";
import { decidePlace } from "@/lib/gst/place-of-supply";
import { GST_STATES, gstStateLabel } from "@/lib/gst/states";
import { KG_MESSAGES } from "@/lib/kg-errors";
import type { TaxRounding } from "@/lib/money";
import { cn } from "@/lib/utils";
import { FormMessages } from "../../_components/form-ui";
import { yearHint, type LedgerChoice, type YearChoice } from "../vouchers/entry-model";
import { createRoundOffLedgerAction, discardInvoiceAction, saveInvoiceAction } from "./actions";
import { InvoiceShortcutsHint } from "./invoice-hints";
import { InvoiceLinesGrid } from "./invoice-lines-grid";
import { InvoiceTaxSummary } from "./invoice-tax-summary";
import {
  computeInvoiceTotals,
  emptyLine,
  INITIAL_INVOICE_STATE,
  INITIAL_ROWS,
  isBlankLine,
  itemPatch,
  MAX_ROWS,
  MIN_ROWS,
  needsNoLedger,
  padRows,
  prepareLines,
  signedRoundOff,
  type InvoiceActionState,
  type InvoiceLineState,
  type ItemChoice,
  type GstContext,
  type LineProblemText,
  type PartyChoice,
  type TaxRateChoice,
} from "./invoice-model";
import { InvoiceTotalsBar } from "./invoice-totals-bar";
import { PartyPicker } from "./party-picker";

/**
 * The invoice / bill entry form, laid out as a document sheet: party, date and due date on top, a tight grid of lines
 * (description, quantity, rate, ledger and the exact amount) and the live totals with the buttons kept in view at the
 * bottom. It creates a draft or edits an existing one; a POSTED invoice never reaches this component (it has no edit
 * control: it can only be reversed).
 *
 * Nothing is ever rounded on this screen except the final total (CA-12, to the whole rupee): a line whose quantity x rate
 * is not exact to the paisa is refused INLINE with the exact product, so the person can change the quantity or the rate.
 *
 * Keyboard: Tab goes along the row; Enter moves on (header fields, then description -> quantity -> rate -> ledger -> next
 * line, a new line from the last one); Ctrl+Enter (Cmd+Enter) saves the draft and Ctrl+Shift+Enter saves and posts (the same
 * action as the button, with the same checks); Alt+L adds a line, Alt+Backspace/Delete removes the current one, the arrows
 * move between lines. Enter never submits the form by accident.
 *
 * The company is bound by the page (a selection hint re-verified by the database, TIR-003); `voucherId` is the TARGET
 * draft being edited (TIR-004); the party and ledger ids are rows the person picked from lists of their own company. A
 * repeated submission cannot create two drafts: each form instance sends the same idempotency key, which the database
 * de-duplicates.
 */
export interface InvoiceFormProps {
  companyId: string;
  /** The draft being edited, or null for a new document. */
  voucherId: string | null;
  kind: InvoiceKind;
  /** "Sales invoice" or "Purchase bill". */
  kindLabel: string;
  /** "Customer" or "Supplier". */
  partyLabel: string;
  initial: {
    partyId: string;
    partyName: string;
    date: string;
    dueDate: string;
    partyReference: string;
    notes: string;
    /** GST: the place of supply chosen on the saved draft (a two-digit state code); "" = the party's state, else the company's. */
    placeOfSupply: string;
    lines: InvoiceLineState[];
  };
  parties: PartyChoice[];
  ledgers: LedgerChoice[];
  /**
   * The active items for the line item picker (Phase 3b, D-064; empty when the company has none). An item line of a
   * purchase bill is posted to the Inventory ledger by the database, a sales line keeps its income ledger and gets the cost
   * of goods sold added at posting. A line without an item behaves exactly as before.
   */
  items: ItemChoice[];
  /** The company's Inventory ledger (a plain line may not use it); `null` until the stock ledgers are chosen. */
  inventoryLedgerId: string | null;
  stockLedgersChosen: boolean;
  negativeStockAllowed: boolean;
  /**
   * GST (Phase 4; NOT CA-verified): `enabled` = the company is Regular with a GSTIN, so a line may carry a tax rate and the
   * document a place of supply. Without it the form is exactly what it was before GST existed.
   */
  gst: {
    enabled: boolean;
    companyState: string | null;
    ledgersChosen: boolean;
    taxRounding: TaxRounding;
    rates: TaxRateChoice[];
  };
  years: YearChoice[];
  /** The company's Round Off ledger; `null` until chosen. */
  roundOff: { id: string; name: string; active: boolean } | null;
  /** Groups the Round Off ledger can be created in (empty unless this person may create it). */
  roundOffGroups: { id: string; label: string }[];
  canUpdateCompany: boolean;
  canPost: boolean;
}

type Cell =
  | "party"
  | "date"
  | "dueDate"
  | "reference"
  | "notes"
  | "place"
  | "item"
  | "description"
  | "quantity"
  | "rate"
  | "tax"
  | "hsn"
  | "ledger";
type Intent = "save" | "post";

/** The key of the row a focused element belongs to. */
function rowOf(element: EventTarget | null): string | undefined {
  return element instanceof HTMLElement
    ? (element.closest<HTMLElement>("[data-row]")?.dataset.row ?? undefined)
    : undefined;
}

/** The cell of a row that a failed check is about. */
function cellToFix(line: InvoiceLineState, kind: InvoiceKind): Cell {
  if (line.description.trim() === "") return "description";
  if (line.quantity.trim() === "") return "quantity";
  if (line.rate.trim() === "") return "rate";
  if (line.ledgerId === "" && !needsNoLedger(line, kind)) return "ledger";
  return "quantity";
}

export function InvoiceForm({
  companyId,
  voucherId,
  kind,
  kindLabel,
  partyLabel,
  initial,
  parties,
  ledgers,
  items,
  inventoryLedgerId,
  stockLedgersChosen,
  negativeStockAllowed,
  gst,
  years,
  roundOff,
  roundOffGroups,
  canUpdateCompany,
  canPost,
}: InvoiceFormProps) {
  const uid = useId();
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const postRef = useRef<HTMLButtonElement>(null);
  const [partyId, setPartyId] = useState(initial.partyId);
  const [date, setDate] = useState(initial.date);
  const [dueDate, setDueDate] = useState(initial.dueDate);
  const [partyReference, setPartyReference] = useState(initial.partyReference);
  const [notes, setNotes] = useState(initial.notes);
  const [placeOfSupply, setPlaceOfSupply] = useState(initial.placeOfSupply);
  const [lines, setLines] = useState<InvoiceLineState[]>(() => padRows(initial.lines, INITIAL_ROWS));
  const nextKey = useRef(Math.max(initial.lines.length, INITIAL_ROWS));
  const idempotencyKey = useRef<string | null>(null);
  const pendingFocus = useRef<{ key: string; cell: Cell } | null>(null);
  const [state, setState] = useState<InvoiceActionState>(INITIAL_INVOICE_STATE);
  const [problems, setProblems] = useState<LineProblemText[]>([]);
  const [headerProblems, setHeaderProblems] = useState<string[]>([]);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [intent, setIntent] = useState<Intent | null>(null);
  const [pending, startTransition] = useTransition();
  const [roundOffReady, setRoundOffReady] = useState(false);

  // GST: the place of supply (the one chosen, else the party's state, else the company's) decides CGST + SGST or IGST.
  const partyState = parties.find((p) => p.id === partyId)?.gstState ?? null;
  const decision =
    gst.enabled && gst.companyState
      ? decidePlace({ chosen: placeOfSupply, partyState, companyState: gst.companyState })
      : null;
  const gstContext: GstContext | null = decision
    ? {
        rateById: new Map(gst.rates.map((r) => [r.id, r.ratePercent])),
        rounding: gst.taxRounding,
        interstate: decision.interstate,
      }
    : null;
  const totals = computeInvoiceTotals(lines, gstContext);
  // The Inventory ledger carries stock postings only: a plain line cannot use it (the database refuses it too).
  const lineLedgers = inventoryLedgerId ? ledgers.filter((l) => l.id !== inventoryLedgerId) : ledgers;
  const itemLineCount = lines.filter((l) => (l.itemId ?? "") !== "").length;
  const hint = yearHint(date, years);
  const needsRoundOff = !totals.preview.roundOff.isZero();
  const roundOffMissing = needsRoundOff && !roundOffReady && roundOff === null;
  const roundOffInactive = needsRoundOff && !roundOffReady && roundOff !== null && !roundOff.active;

  // Move the focus once the row it belongs to has been rendered (a new row, or the row left after a removal).
  useEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    pendingFocus.current = null;
    focusCell(target.key, target.cell);
  });

  // A new document starts on its party: the date is already today and the due date is optional.
  useEffect(() => {
    if (voucherId === null && !formRef.current?.contains(document.activeElement)) {
      formRef.current?.querySelector<HTMLElement>('[data-cell="party"]')?.focus({ preventScroll: true });
    }
  }, [voucherId]);

  function focusCell(key: string, cell: Cell) {
    formRef.current?.querySelector<HTMLElement>(`[data-line="${key}"][data-cell="${cell}"]`)?.focus();
  }

  function focusHeader(cell: Cell) {
    formRef.current?.querySelector<HTMLElement>(`[data-cell="${cell}"]:not([data-line])`)?.focus();
  }

  /** Any edit makes the last result (a confirmation or a refusal about the previous attempt) out of date. */
  function touch() {
    if (state.message || state.error) setState(INITIAL_INVOICE_STATE);
  }

  function updateLine(key: string, patch: Partial<InvoiceLineState>) {
    touch();
    setLines((current) => current.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  }

  /** A ledger was chosen on a line: later lines nobody has started yet, and that have no ledger, start on the same one. */
  function selectLedger(key: string, ledgerId: string) {
    touch();
    setLines((current) => {
      const at = current.findIndex((l) => l.key === key);
      return current.map((l, i) => {
        if (l.key === key) return { ...l, ledgerId };
        if (ledgerId !== "" && i > at && isBlankLine(l) && l.ledgerId === "") {
          return { ...l, ledgerId, ledgerSync: (l.ledgerSync ?? 0) + 1 };
        }
        return l;
      });
    });
  }

  /** An item was chosen on a line: its name and default rate fill what nobody typed yet; the person can still change both. */
  function selectItem(key: string, itemId: string) {
    touch();
    const item = items.find((i) => i.id === itemId);
    const activeRates = gst.enabled ? new Set(gst.rates.map((r) => r.id)) : undefined;
    setLines((current) => current.map((l) => (l.key === key ? { ...l, ...itemPatch(l, item, kind, activeRates) } : l)));
  }

  function addRow(): string | null {
    if (lines.length >= MAX_ROWS) return null;
    const key = `line-${nextKey.current}`;
    nextKey.current += 1;
    // A new line starts on the ledger of the line above it (still shown, still changeable). It is worked out from the
    // LATEST state, so a ledger picked a moment ago (in the same keystroke) is already counted.
    setLines((current) => {
      const last = [...current].reverse().find((l) => l.ledgerId !== "");
      return [...current, emptyLine(key, last?.ledgerId ?? "", last?.ledgerLabel ?? "")];
    });
    return key;
  }

  function addRowAndFocus() {
    touch();
    const created = addRow();
    if (created) pendingFocus.current = { key: created, cell: "description" };
  }

  function removeRow(key: string) {
    if (lines.length <= MIN_ROWS) return;
    touch();
    const at = lines.findIndex((l) => l.key === key);
    const neighbour = lines[at > 0 ? at - 1 : at + 1];
    if (neighbour) pendingFocus.current = { key: neighbour.key, cell: "description" };
    setLines((current) => current.filter((l) => l.key !== key));
  }

  /** Focus the description of the row after `key`; from the last row, add a row (unless it is blank). */
  function goToNextRow(key: string) {
    const at = lines.findIndex((l) => l.key === key);
    const next = lines[at + 1];
    if (next) return focusCell(next.key, "description");
    const current = lines[at];
    if (current && isBlankLine(current)) return saveRef.current?.focus();
    addRowAndFocus();
  }

  /** Enter inside a text field: go to the next sensible cell instead of submitting the form. */
  function advance(target: HTMLInputElement) {
    const cell = target.dataset.cell;
    const key = target.dataset.line;
    if (!key) {
      if (cell === "party") return focusHeader("date");
      if (cell === "date") return focusHeader("dueDate");
      if (cell === "dueDate") return focusHeader(kind === "purchase" ? "reference" : "notes");
      if (cell === "reference") return focusHeader("notes");
      if (cell === "notes") return focusCell(lines[0]?.key ?? "", "description");
      return;
    }
    if (cell === "item") return focusCell(key, "description");
    if (cell === "description") return focusCell(key, "quantity");
    if (cell === "quantity") return focusCell(key, "rate");
    if (cell === "hsn") {
      const hasLedger = formRef.current?.querySelector(`[data-line="${key}"][data-cell="ledger"]`) != null;
      return hasLedger ? focusCell(key, "ledger") : goToNextRow(key);
    }
    if (cell === "rate") {
      // A purchase line for an item has no ledger cell (the database posts it to Inventory): move on to the next row.
      const hasLedgerCell = formRef.current?.querySelector(`[data-line="${key}"][data-cell="ledger"]`) != null;
      return hasLedgerCell ? focusCell(key, "ledger") : goToNextRow(key);
    }
    return goToNextRow(key);
  }

  function onKeyDown(event: KeyboardEvent<HTMLFormElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    const target = event.target;
    const cell = target instanceof HTMLElement ? target.dataset.cell : undefined;
    const row = rowOf(target);

    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      if (event.repeat || pending) return;
      // The same buttons, the same checks and the same server action as a click.
      if (event.shiftKey) {
        if (canPost && postRef.current) formRef.current?.requestSubmit(postRef.current);
      } else if (saveRef.current) {
        formRef.current?.requestSubmit(saveRef.current);
      }
      return;
    }

    // Alt shortcuts use the physical key (`code`), so they also work where Alt types a symbol.
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      if (event.code === "KeyL") {
        event.preventDefault();
        if (!pending) addRowAndFocus();
        return;
      }
      if (row && (event.code === "Backspace" || event.code === "Delete")) {
        event.preventDefault();
        if (!pending) removeRow(row);
        return;
      }
    }

    if (event.altKey || event.ctrlKey || event.metaKey) return;

    // Up and down move to the same cell of the neighbouring row (the ledger list uses the arrows itself).
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !event.shiftKey && row) {
      if (cell === "description" || cell === "quantity" || cell === "rate") {
        const at = lines.findIndex((l) => l.key === row);
        const neighbour = lines[at + (event.key === "ArrowDown" ? 1 : -1)];
        if (neighbour) {
          event.preventDefault();
          focusCell(neighbour.key, cell);
        }
        return;
      }
    }

    // Buttons keep their own Enter behaviour; only text fields are redirected.
    if (event.key === "Enter" && target instanceof HTMLInputElement) {
      event.preventDefault();
      advance(target);
    }
  }

  function checkHeader(): string[] {
    const found: string[] = [];
    if (partyId === "") found.push(`Choose a ${partyLabel.toLowerCase()} from the list.`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) found.push(KG_MESSAGES.kg_invalid_date);
    else if (dueDate !== "" && dueDate < date) found.push(KG_MESSAGES.kg_invalid_due_date);
    return found;
  }

  function send(which: Intent) {
    if (pending) return;
    const header = checkHeader();
    const prepared = prepareLines(lines, kind);
    if (header.length > 0 || prepared.problems.length > 0) {
      setHeaderProblems(header);
      setProblems(prepared.problems);
      setState(INITIAL_INVOICE_STATE);
      // Take the keyboard to the first thing that needs attention.
      if (header.length > 0) {
        focusHeader(partyId === "" ? "party" : !/^\d{4}-\d{2}-\d{2}$/.test(date) ? "date" : "dueDate");
      } else {
        const bad = lines[(prepared.problems[0]?.row ?? 1) - 1];
        if (bad) pendingFocus.current = { key: bad.key, cell: cellToFix(bad, kind) };
      }
      return;
    }
    setHeaderProblems([]);
    setProblems([]);
    setIntent(which);
    // One key per form instance: a double click (or a retry after a refusal) cannot create two drafts.
    idempotencyKey.current ??= globalThis.crypto.randomUUID();
    startTransition(async () => {
      const result = await saveInvoiceAction(companyId, which, {
        id: voucherId,
        kind,
        partyId,
        date,
        dueDate,
        partyReference,
        notes,
        placeOfSupply: gst.enabled ? placeOfSupply : "",
        lines: prepared.lines,
        idempotencyKey: voucherId ? null : idempotencyKey.current,
      });
      setState(result);
      setIntent(null);
    });
  }

  function discard() {
    if (pending || !voucherId) return;
    startTransition(async () => {
      setState(await discardInvoiceAction(companyId, voucherId));
      setConfirmingDiscard(false);
    });
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    send(submitter?.value === "post" ? "post" : "save");
  }

  const headerControl = cn(controlClass, "h-11 sm:h-9");
  const partyFieldId = `${uid}-party`;
  const dateId = `${uid}-date`;
  const dueId = `${uid}-due`;
  const referenceId = `${uid}-reference`;
  const notesId = `${uid}-notes`;
  const placeId = `${uid}-place`;
  const saving = pending && intent === "save";
  const posting = pending && intent === "post";
  const noun = kind === "sales" ? "invoice" : "bill";

  return (
    <form ref={formRef} onSubmit={onSubmit} onKeyDown={onKeyDown} noValidate className="space-y-3">
      <section
        aria-label={`${kind === "sales" ? "Invoice" : "Bill"} sheet`}
        className="bg-card @container rounded-lg border"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b px-3 py-2 sm:px-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="info">{kindLabel}</Badge>
            <Badge variant="warning">Draft</Badge>
            <span className="text-muted-foreground text-xs">Number given when posted</span>
          </div>
          {voucherId ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={pending}
              aria-expanded={confirmingDiscard}
              className="text-destructive hover:bg-danger-soft hover:text-destructive h-9 sm:h-8"
              onClick={() => setConfirmingDiscard((v) => !v)}
            >
              Discard draft
            </Button>
          ) : null}
        </div>

        {confirmingDiscard && voucherId ? (
          <div
            role="group"
            aria-label="Confirm discarding this draft"
            className="bg-danger-soft flex flex-wrap items-center justify-between gap-3 border-b px-3 py-2.5 sm:px-4"
          >
            <p className="text-sm">
              Discard this draft? It never reaches your books and cannot be restored, but it stays in the audit history.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="destructive" size="sm" disabled={pending} onClick={discard}>
                Confirm discard
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmingDiscard(false)}>
                Keep editing
              </Button>
            </div>
          </div>
        ) : null}

        <div className="grid gap-3 px-3 py-3 sm:grid-cols-2 sm:px-4 lg:grid-cols-[minmax(0,2fr)_11rem_11rem]">
          <div className="space-y-1 sm:col-span-2 lg:col-span-1">
            <label htmlFor={partyFieldId} className="block text-xs font-medium">
              {partyLabel}
            </label>
            <PartyPicker
              id={partyFieldId}
              options={parties}
              value={partyId}
              fallbackLabel={initial.partyName}
              noun={partyLabel.toLowerCase()}
              invalid={headerProblems.length > 0 && partyId === ""}
              onSelect={(id) => {
                touch();
                setPartyId(id);
              }}
              onPicked={() => focusHeader("date")}
            />
          </div>
          <div className="space-y-1">
            <label htmlFor={dateId} className="block text-xs font-medium">
              Date
            </label>
            <input
              id={dateId}
              data-cell="date"
              type="date"
              required
              value={date}
              min="2000-01-01"
              max="2100-12-31"
              aria-describedby={`${dateId}-year`}
              className={headerControl}
              onChange={(event) => {
                touch();
                setDate(event.target.value);
              }}
            />
          </div>
          <div className="space-y-1">
            <label htmlFor={dueId} className="block text-xs font-medium">
              Due date (optional)
            </label>
            <input
              id={dueId}
              data-cell="dueDate"
              type="date"
              value={dueDate}
              min="2000-01-01"
              max="2100-12-31"
              className={headerControl}
              onChange={(event) => {
                touch();
                setDueDate(event.target.value);
              }}
            />
          </div>
          <p id={`${dateId}-year`} className="text-muted-foreground text-xs sm:col-span-2 lg:col-span-3 sm:-mt-1.5">
            <YearNote hint={hint} companyId={companyId} />
          </p>
          {kind === "purchase" ? (
            <div className="space-y-1 lg:col-span-1">
              <label htmlFor={referenceId} className="block text-xs font-medium">
                Supplier bill number (optional)
              </label>
              <input
                id={referenceId}
                data-cell="reference"
                value={partyReference}
                maxLength={MAX_REFERENCE_LENGTH}
                autoComplete="off"
                className={headerControl}
                onChange={(event) => {
                  touch();
                  setPartyReference(event.target.value);
                }}
              />
            </div>
          ) : null}
          <div className={cn("space-y-1", kind === "purchase" ? "sm:col-span-2" : "sm:col-span-2 lg:col-span-3")}>
            <label htmlFor={notesId} className="block text-xs font-medium">
              Notes (optional)
            </label>
            <input
              id={notesId}
              data-cell="notes"
              value={notes}
              maxLength={MAX_NOTES_LENGTH}
              autoComplete="off"
              className={headerControl}
              onChange={(event) => {
                touch();
                setNotes(event.target.value);
              }}
            />
          </div>
        </div>

        {gst.enabled && decision ? (
          <div className="grid gap-1 border-t px-3 py-3 sm:px-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] lg:items-end lg:gap-3">
            <div className="space-y-1">
              <label htmlFor={placeId} className="block text-xs font-medium">
                Place of supply (GST)
              </label>
              <select
                id={placeId}
                data-cell="place"
                value={placeOfSupply}
                className={headerControl}
                onChange={(event) => {
                  touch();
                  setPlaceOfSupply(event.target.value);
                }}
              >
                <option value="">
                  {partyState
                    ? `The ${partyLabel.toLowerCase()}'s state (${gstStateLabel(partyState)})`
                    : `Your company's state (${gstStateLabel(gst.companyState)})`}
                </option>
                {GST_STATES.map((s) => (
                  <option key={s.code} value={s.code}>
                    {s.code} {s.name}
                  </option>
                ))}
              </select>
            </div>
            <p className="text-muted-foreground text-xs" data-testid="place-of-supply-note">
              {decision.interstate
                ? `${gstStateLabel(decision.place)} is not your company's state: tax lines are charged as IGST at the full rate.`
                : `${gstStateLabel(decision.place)} is your company's state: tax lines are charged as CGST and SGST at half the rate each.`}
            </p>
          </div>
        ) : null}

        <InvoiceLinesGrid
          idPrefix={uid}
          kind={kind}
          lines={lines}
          ledgers={lineLedgers}
          items={items}
          negativeStockAllowed={negativeStockAllowed}
          showGst={gst.enabled}
          taxRates={gst.rates}
          amounts={totals.amountByKey}
          showErrors={problems.length > 0}
          canRemove={lines.length > MIN_ROWS && !pending}
          onChange={updateLine}
          onLedger={selectLedger}
          onItem={selectItem}
          onRemove={removeRow}
          onPicked={goToNextRow}
          onItemPicked={(key) => focusCell(key, "quantity")}
        />

        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-2 sm:px-4">
          <Button type="button" variant="outline" size="sm" disabled={pending} onClick={addRowAndFocus}>
            <Icon name="plus" className="size-3.5" />
            Add line
          </Button>
          <InvoiceShortcutsHint canPost={canPost} />
        </div>

        {gst.enabled && decision ? (
          <InvoiceTaxSummary
            companyId={companyId}
            tax={totals.tax}
            interstate={decision.interstate}
            place={decision.place}
            rounding={gst.taxRounding}
            ledgersMissing={totals.tax !== null && !gst.ledgersChosen}
          />
        ) : null}
      </section>

      <div className="bg-background sticky bottom-0 z-20 -mx-1 space-y-2 px-1 pt-1 pb-2">
        {headerProblems.length > 0 || problems.length > 0 ? (
          <Alert variant="error" role="alert" className="max-h-40 overflow-y-auto py-2">
            <p className="font-medium">Fix these before saving:</p>
            <ul className="list-disc pl-5">
              {headerProblems.map((p) => (
                <li key={p}>{p}</li>
              ))}
              {problems.map((p) => (
                <li key={p.message}>{p.message}</li>
              ))}
            </ul>
          </Alert>
        ) : null}
        <FormMessages state={state} />
        {state.token === "kg_no_financial_year" || state.token === "kg_fy_locked" ? (
          <p className="text-sm">
            <Link
              className="text-primary underline underline-offset-4"
              href={`/companies/${companyId}/financial-years`}
            >
              Open Financial years
            </Link>{" "}
            to create a year for this date or to re-open a locked one.
          </p>
        ) : null}
        {state.token === "kg_stock_ledgers_required" || (itemLineCount > 0 && !stockLedgersChosen) ? (
          <p className="text-sm">
            <Link className="text-primary underline underline-offset-4" href={`/companies/${companyId}/stock/settings`}>
              Open Stock settings
            </Link>{" "}
            to choose the Inventory, cost of goods sold and adjustment ledgers. Lines with an item cannot be posted
            until they are chosen.
          </p>
        ) : null}
        {state.token === "kg_gst_not_registered" ||
        state.token === "kg_gst_ledgers_required" ||
        state.token === "kg_tax_rate_inactive" ||
        state.token === "kg_invalid_gst_ledger" ? (
          <p className="text-sm">
            <Link className="text-primary underline underline-offset-4" href={`/companies/${companyId}/settings/gst`}>
              Open GST settings
            </Link>{" "}
            to set up the registration, the GST ledgers and the tax rates.
          </p>
        ) : null}
        {state.token === "kg_round_off_ledger_required" ? (
          <p className="text-sm">
            <Link
              className="text-primary underline underline-offset-4"
              href={`/companies/${companyId}/invoices/settings`}
            >
              Open Invoice settings
            </Link>{" "}
            to choose the Round Off ledger.
          </p>
        ) : null}
        {roundOffMissing || roundOffInactive ? (
          <RoundOffPrompt
            companyId={companyId}
            noun={noun}
            roundOffText={signedRoundOff(totals.preview.roundOff)}
            inactiveName={roundOffInactive ? (roundOff?.name ?? null) : null}
            groups={roundOffGroups}
            canCreate={canUpdateCompany && !roundOffInactive}
            onCreated={(message) => {
              // The prompt goes away, so the confirmation (and the end of the earlier refusal) lives in the form's own messages.
              setRoundOffReady(true);
              setState({ error: null, message });
              router.refresh();
            }}
          />
        ) : null}
        <InvoiceTotalsBar
          totals={totals}
          actions={
            <>
              <Button
                ref={saveRef}
                type="submit"
                name="intent"
                value="save"
                variant={canPost ? "outline" : "default"}
                disabled={pending}
                aria-keyshortcuts="Control+Enter"
                title="Save draft (Ctrl+Enter)"
                className="h-11 sm:h-9"
              >
                {saving ? "Saving…" : "Save draft"}
              </Button>
              {canPost ? (
                <Button
                  ref={postRef}
                  type="submit"
                  name="intent"
                  value="post"
                  disabled={pending}
                  aria-keyshortcuts="Control+Shift+Enter"
                  title="Save and post (Ctrl+Shift+Enter)"
                  className="h-11 sm:h-9"
                >
                  {posting ? "Posting…" : "Save and post"}
                </Button>
              ) : null}
            </>
          }
        />
        {!canPost ? (
          <p className="text-muted-foreground text-xs">
            You can prepare and save drafts. Someone with permission to post vouchers reviews and posts them.
          </p>
        ) : null}
      </div>
    </form>
  );
}

/**
 * The Round Off prompt: shown only while the lines need a rounding adjustment and the company has no (active) Round Off
 * ledger. Not a form (it sits inside the invoice form): its buttons are plain buttons. The group is the company's choice,
 * no classification is imposed; the action is `createRoundOffLedger` (needs `company.update` and `accounts.manage`).
 */
function RoundOffPrompt({
  companyId,
  noun,
  roundOffText,
  inactiveName,
  groups,
  canCreate,
  onCreated,
}: {
  companyId: string;
  noun: string;
  roundOffText: string;
  inactiveName: string | null;
  groups: { id: string; label: string }[];
  canCreate: boolean;
  onCreated: (message: string) => void;
}) {
  const uid = useId();
  const [groupId, setGroupId] = useState("");
  const [result, setResult] = useState<InvoiceActionState>(INITIAL_INVOICE_STATE);
  const [pending, startTransition] = useTransition();
  const offered = canCreate && groups.length > 0;

  function create() {
    if (pending || groupId === "") return;
    startTransition(async () => {
      const outcome = await createRoundOffLedgerAction(companyId, { groupId });
      setResult(outcome);
      if (!outcome.error) onCreated(outcome.message ?? "Round Off ledger created and chosen.");
    });
  }

  return (
    <Alert variant="warning" role="group" aria-label="Round Off ledger needed" className="space-y-2 py-2.5">
      <p className="font-medium">
        {inactiveName
          ? `The Round Off ledger "${inactiveName}" is inactive.`
          : `This ${noun} needs a rounding adjustment of ${roundOffText}, and your company has no Round Off ledger yet.`}
      </p>
      <p className="text-[13px]">
        The total is rounded to the whole rupee, and the difference is posted to a Round Off ledger so your books still
        balance. The group you put it in is your company&apos;s choice.{" "}
        <Link
          className="text-primary font-medium underline underline-offset-4"
          href={`/companies/${companyId}/invoices/settings`}
        >
          Open Invoice settings
        </Link>
        {offered ? " or create it here." : "."}
      </p>
      {offered ? (
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <label htmlFor={`${uid}-group`} className="block text-xs font-medium">
              Group for the new Round Off ledger
            </label>
            <select
              id={`${uid}-group`}
              value={groupId}
              onChange={(event) => setGroupId(event.target.value)}
              className={cn(controlClass, "h-11 w-auto min-w-64 sm:h-9")}
            >
              <option value="">Choose a group</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.label}
                </option>
              ))}
            </select>
          </div>
          <Button
            type="button"
            variant="outline"
            disabled={pending || groupId === ""}
            className="h-11 sm:h-9"
            onClick={create}
          >
            {pending ? "Creating…" : "Create Round Off ledger"}
          </Button>
        </div>
      ) : null}
      <FormMessages state={result} />
    </Alert>
  );
}

/** What the date means for posting. Words, not colour; a hint only (posting re-checks in the database). */
function YearNote({ hint, companyId }: { hint: ReturnType<typeof yearHint>; companyId: string }) {
  switch (hint.kind) {
    case "open":
      return <>Financial year {hint.label} (open).</>;
    case "locked":
      return <>Financial year {hint.label} is locked: this date cannot be posted until the year is re-opened.</>;
    case "missing":
      return (
        <>
          No financial year covers this date, so it cannot be posted yet.{" "}
          <Link className="text-primary underline underline-offset-4" href={`/companies/${companyId}/financial-years`}>
            Financial years
          </Link>
        </>
      );
    default:
      return <>Enter the date.</>;
  }
}
