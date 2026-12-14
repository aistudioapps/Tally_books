"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, useTransition, type FormEvent, type KeyboardEvent } from "react";
import { Icon } from "@/components/icons";
import {
  DOCUMENT_INVOICE_KIND,
  DOCUMENT_KIND_LABELS,
  DOCUMENT_PARTY_LABELS,
  MAX_DOCUMENT_NOTES_LENGTH,
  notTaxInvoiceNote,
  type DocumentKind,
} from "@/components/documents/document-pure";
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
import { InvoiceLinesGrid } from "../invoices/invoice-lines-grid";
import {
  computeInvoiceTotals,
  emptyLine,
  INITIAL_ROWS,
  isBlankLine,
  itemPatch,
  MAX_ROWS,
  MIN_ROWS,
  padRows,
  prepareLines,
  type GstContext,
  type InvoiceLineState,
  type ItemChoice,
  type LineProblemText,
  type PartyChoice,
  type TaxRateChoice,
} from "../invoices/invoice-model";
import { InvoiceTaxSummary } from "../invoices/invoice-tax-summary";
import { InvoiceTotalsBar } from "../invoices/invoice-totals-bar";
import { PartyPicker } from "../invoices/party-picker";
import { yearHint, type YearChoice } from "../vouchers/entry-model";
import { discardDocumentAction, saveDocumentAction } from "./actions";
import { INITIAL_DOCUMENT_STATE, type DocumentActionState } from "./document-model";

/**
 * The quotation / sales order / purchase order entry form: the invoice form's document sheet without anything that posts. The
 * party, the date, the quotation's valid-until date (or an order's delivery date) and notes on top, the same tight grid of
 * lines (description, quantity, rate, and a tax rate and HSN/SAC when the company charges GST) and the live totals with the
 * buttons in view at the bottom. It creates a draft or edits an existing one; an ISSUED document never reaches this component
 * (it has no edit control: it can only be revised, which creates a new draft).
 *
 * THE FRAME: a document is not a tax invoice and changes nothing in the books, so there is no ledger on a line, no stock hint
 * and no Round Off ledger; the amounts, the tax and the whole-rupee total are shown with the same exact arithmetic as an
 * invoice (the database saves the same figures). A line whose quantity x rate is not exact to the paisa is refused INLINE with
 * the exact product; nothing is ever rounded except the final total.
 *
 * Keyboard: Enter moves on (header fields, then description -> quantity -> rate -> next line, a new line from the last one);
 * Ctrl+Enter saves the draft and Ctrl+Shift+Enter saves and issues; Alt+L adds a line, Alt+Backspace/Delete removes the current
 * one, the arrows move between lines. Enter never submits the form by accident.
 *
 * The company is bound by the page (a selection hint re-verified by the database, TIR-003); `documentId` is the TARGET draft
 * being edited; the party, item and tax-rate ids are rows the person picked from lists of their own company. A repeated
 * submission cannot create two drafts: each form instance sends the same idempotency key, which the database de-duplicates.
 */
export interface DocumentFormProps {
  companyId: string;
  /** The draft being edited, or null for a new document. */
  documentId: string | null;
  kind: DocumentKind;
  initial: {
    partyId: string;
    partyName: string;
    date: string;
    /** A quotation's last day ("" = none). */
    validUntil: string;
    /** An order's wanted date ("" = none). */
    deliveryDate: string;
    notes: string;
    /** GST: the place of supply chosen on the saved draft (a two-digit state code); "" = the party's state, else the company's. */
    placeOfSupply: string;
    lines: InvoiceLineState[];
  };
  parties: PartyChoice[];
  /** The active items for the line item picker (empty when the company has none). No stock is checked or reserved. */
  items: ItemChoice[];
  /** GST: `enabled` = the company is Regular with a GSTIN, so a line may carry a tax rate. Not CA-verified. */
  gst: {
    enabled: boolean;
    companyState: string | null;
    taxRounding: TaxRounding;
    rates: TaxRateChoice[];
  };
  years: YearChoice[];
}

type Cell = "party" | "date" | "validUntil" | "deliveryDate" | "notes" | "place" | "description" | "quantity" | "rate";
type Intent = "save" | "issue";

/** The key of the row a focused element belongs to. */
function rowOf(element: EventTarget | null): string | undefined {
  return element instanceof HTMLElement
    ? (element.closest<HTMLElement>("[data-row]")?.dataset.row ?? undefined)
    : undefined;
}

/** The cell of a row that a failed check is about. */
function cellToFix(line: InvoiceLineState): Cell {
  if (line.description.trim() === "") return "description";
  if (line.quantity.trim() === "") return "quantity";
  if (line.rate.trim() === "") return "rate";
  return "quantity";
}

const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

export function DocumentForm({ companyId, documentId, kind, initial, parties, items, gst, years }: DocumentFormProps) {
  const uid = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const issueRef = useRef<HTMLButtonElement>(null);
  const isQuote = kind === "quotation";
  const invoiceKind = DOCUMENT_INVOICE_KIND[kind];
  const kindLabel = DOCUMENT_KIND_LABELS[kind];
  const partyLabel = DOCUMENT_PARTY_LABELS[kind];
  const [partyId, setPartyId] = useState(initial.partyId);
  const [date, setDate] = useState(initial.date);
  const [validUntil, setValidUntil] = useState(initial.validUntil);
  const [deliveryDate, setDeliveryDate] = useState(initial.deliveryDate);
  const [notes, setNotes] = useState(initial.notes);
  const [placeOfSupply, setPlaceOfSupply] = useState(initial.placeOfSupply);
  const [lines, setLines] = useState<InvoiceLineState[]>(() => padRows(initial.lines, INITIAL_ROWS));
  const nextKey = useRef(Math.max(initial.lines.length, INITIAL_ROWS));
  const idempotencyKey = useRef<string | null>(null);
  const pendingFocus = useRef<{ key: string; cell: Cell } | null>(null);
  const [state, setState] = useState<DocumentActionState>(INITIAL_DOCUMENT_STATE);
  const [problems, setProblems] = useState<LineProblemText[]>([]);
  const [headerProblems, setHeaderProblems] = useState<string[]>([]);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [intent, setIntent] = useState<Intent | null>(null);
  const [pending, startTransition] = useTransition();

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
  const hint = yearHint(date, years);

  // Move the focus once the row it belongs to has been rendered (a new row, or the row left after a removal).
  useEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    pendingFocus.current = null;
    focusCell(target.key, target.cell);
  });

  // A new document starts on its party: the date is already today.
  useEffect(() => {
    if (documentId === null && !formRef.current?.contains(document.activeElement)) {
      formRef.current?.querySelector<HTMLElement>('[data-cell="party"]')?.focus({ preventScroll: true });
    }
  }, [documentId]);

  function focusCell(key: string, cell: Cell) {
    formRef.current?.querySelector<HTMLElement>(`[data-line="${key}"][data-cell="${cell}"]`)?.focus();
  }

  function focusHeader(cell: Cell) {
    formRef.current?.querySelector<HTMLElement>(`[data-cell="${cell}"]:not([data-line])`)?.focus();
  }

  /** Any edit makes the last result (a confirmation or a refusal about the previous attempt) out of date. */
  function touch() {
    if (state.message || state.error) setState(INITIAL_DOCUMENT_STATE);
  }

  function updateLine(key: string, patch: Partial<InvoiceLineState>) {
    touch();
    setLines((current) => current.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  }

  /** An item was chosen on a line: its name and default rate fill what nobody typed yet; the person can still change both. */
  function selectItem(key: string, itemId: string) {
    touch();
    const item = items.find((i) => i.id === itemId);
    const activeRates = gst.enabled ? new Set(gst.rates.map((r) => r.id)) : undefined;
    setLines((current) =>
      current.map((l) => (l.key === key ? { ...l, ...itemPatch(l, item, invoiceKind, activeRates) } : l)),
    );
  }

  function addRow(): string | null {
    if (lines.length >= MAX_ROWS) return null;
    const key = `line-${nextKey.current}`;
    nextKey.current += 1;
    setLines((current) => [...current, emptyLine(key)]);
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
      if (cell === "date") return focusHeader(isQuote ? "validUntil" : "deliveryDate");
      if (cell === "validUntil" || cell === "deliveryDate") return focusHeader("notes");
      if (cell === "notes") return focusCell(lines[0]?.key ?? "", "description");
      return;
    }
    if (cell === "item") return focusCell(key, "description");
    if (cell === "description") return focusCell(key, "quantity");
    if (cell === "quantity") return focusCell(key, "rate");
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
        if (issueRef.current) formRef.current?.requestSubmit(issueRef.current);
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

    // Up and down move to the same cell of the neighbouring row.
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
    if (!DATE_SHAPE.test(date)) found.push(KG_MESSAGES.kg_invalid_date);
    else if (isQuote && validUntil !== "" && validUntil < date) found.push(KG_MESSAGES.kg_invalid_valid_until);
    else if (!isQuote && deliveryDate !== "" && deliveryDate < date) found.push(KG_MESSAGES.kg_invalid_delivery_date);
    return found;
  }

  function send(which: Intent) {
    if (pending) return;
    const header = checkHeader();
    const prepared = prepareLines(lines, invoiceKind, false);
    if (header.length > 0 || prepared.problems.length > 0) {
      setHeaderProblems(header);
      setProblems(prepared.problems);
      setState(INITIAL_DOCUMENT_STATE);
      // Take the keyboard to the first thing that needs attention.
      if (header.length > 0) {
        focusHeader(
          partyId === "" ? "party" : !DATE_SHAPE.test(date) ? "date" : isQuote ? "validUntil" : "deliveryDate",
        );
      } else {
        const bad = lines[(prepared.problems[0]?.row ?? 1) - 1];
        if (bad) pendingFocus.current = { key: bad.key, cell: cellToFix(bad) };
      }
      return;
    }
    setHeaderProblems([]);
    setProblems([]);
    setIntent(which);
    // One key per form instance: a double click (or a retry after a refusal) cannot create two drafts.
    idempotencyKey.current ??= globalThis.crypto.randomUUID();
    startTransition(async () => {
      const result = await saveDocumentAction(companyId, kind, which, {
        id: documentId,
        partyId,
        date,
        validUntil: isQuote ? validUntil : "",
        deliveryDate: isQuote ? "" : deliveryDate,
        notes,
        placeOfSupply: gst.enabled ? placeOfSupply : "",
        // A document has no ledger on a line: the line carries only what the database function reads.
        lines: prepared.lines.map((l) => ({
          description: l.description,
          quantity: l.quantity,
          rate: l.rate,
          itemId: l.itemId,
          taxRateId: l.taxRateId,
          hsnSac: l.hsnSac,
        })),
        idempotencyKey: documentId ? null : idempotencyKey.current,
      });
      setState(result);
      setIntent(null);
    });
  }

  function discard() {
    if (pending || !documentId) return;
    startTransition(async () => {
      setState(await discardDocumentAction(companyId, kind, documentId));
      setConfirmingDiscard(false);
    });
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    send(submitter?.value === "issue" ? "issue" : "save");
  }

  const headerControl = cn(controlClass, "h-11 sm:h-9");
  const partyFieldId = `${uid}-party`;
  const dateId = `${uid}-date`;
  const extraDateId = `${uid}-extra-date`;
  const notesId = `${uid}-notes`;
  const placeId = `${uid}-place`;
  const saving = pending && intent === "save";
  const issuing = pending && intent === "issue";

  return (
    <form ref={formRef} onSubmit={onSubmit} onKeyDown={onKeyDown} noValidate className="space-y-3">
      <section aria-label={`${kindLabel} sheet`} className="bg-card @container rounded-lg border">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b px-3 py-2 sm:px-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="info">{kindLabel}</Badge>
            <Badge variant="warning">Draft</Badge>
            <span className="text-muted-foreground text-xs">Number given when issued</span>
          </div>
          {documentId ? (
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
        <p className="text-muted-foreground border-b px-3 py-2 text-xs sm:px-4" data-testid="document-frame-note">
          {notTaxInvoiceNote(kind)}
        </p>

        {confirmingDiscard && documentId ? (
          <div
            role="group"
            aria-label="Confirm discarding this draft"
            className="bg-danger-soft flex flex-wrap items-center justify-between gap-3 border-b px-3 py-2.5 sm:px-4"
          >
            <p className="text-sm">Discard this draft? It stays in the audit history but cannot be restored.</p>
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
            <label htmlFor={extraDateId} className="block text-xs font-medium">
              {isQuote ? "Valid until (optional)" : "Delivery date (optional)"}
            </label>
            <input
              id={extraDateId}
              data-cell={isQuote ? "validUntil" : "deliveryDate"}
              type="date"
              value={isQuote ? validUntil : deliveryDate}
              min="2000-01-01"
              max="2100-12-31"
              className={headerControl}
              onChange={(event) => {
                touch();
                if (isQuote) setValidUntil(event.target.value);
                else setDeliveryDate(event.target.value);
              }}
            />
          </div>
          <p id={`${dateId}-year`} className="text-muted-foreground text-xs sm:col-span-2 lg:col-span-3 sm:-mt-1.5">
            <YearNote hint={hint} companyId={companyId} />
          </p>
          <div className="space-y-1 sm:col-span-2 lg:col-span-3">
            <label htmlFor={notesId} className="block text-xs font-medium">
              Notes (optional)
            </label>
            <input
              id={notesId}
              data-cell="notes"
              value={notes}
              maxLength={MAX_DOCUMENT_NOTES_LENGTH}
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
                ? `${gstStateLabel(decision.place)} is not your company's state: tax lines are shown as IGST at the full rate.`
                : `${gstStateLabel(decision.place)} is your company's state: tax lines are shown as CGST and SGST at half the rate each.`}
            </p>
          </div>
        ) : null}

        <InvoiceLinesGrid
          idPrefix={uid}
          kind={invoiceKind}
          lines={lines}
          ledgers={[]}
          items={items}
          negativeStockAllowed
          showGst={gst.enabled}
          taxRates={gst.rates}
          documentMode
          amounts={totals.amountByKey}
          showErrors={problems.length > 0}
          canRemove={lines.length > MIN_ROWS && !pending}
          onChange={updateLine}
          onLedger={() => undefined}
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
          <p className="text-muted-foreground hidden text-xs @2xl:block">
            Enter moves to the next cell. Ctrl+Enter saves the draft, Ctrl+Shift+Enter saves and issues, Alt+L adds a
            line.
          </p>
        </div>

        {gst.enabled && decision ? (
          <InvoiceTaxSummary
            companyId={companyId}
            tax={totals.tax}
            interstate={decision.interstate}
            place={decision.place}
            rounding={gst.taxRounding}
            ledgersMissing={false}
            noun={kindLabel.toLowerCase()}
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
        {state.token === "kg_no_financial_year" ? (
          <p className="text-sm">
            <Link
              className="text-primary underline underline-offset-4"
              href={`/companies/${companyId}/financial-years`}
            >
              Open Financial years
            </Link>{" "}
            to create a year for this date. A draft can be saved without one; the number is given when it is issued.
          </p>
        ) : null}
        {state.token === "kg_gst_not_registered" || state.token === "kg_tax_rate_inactive" ? (
          <p className="text-sm">
            <Link className="text-primary underline underline-offset-4" href={`/companies/${companyId}/settings/gst`}>
              Open GST settings
            </Link>{" "}
            to set up the registration and the tax rates.
          </p>
        ) : null}
        <InvoiceTotalsBar
          totals={totals}
          noun={kindLabel}
          actions={
            <>
              <Button
                ref={saveRef}
                type="submit"
                name="intent"
                value="save"
                variant="outline"
                disabled={pending}
                aria-keyshortcuts="Control+Enter"
                title="Save draft (Ctrl+Enter)"
                className="h-11 sm:h-9"
              >
                {saving ? "Saving…" : "Save draft"}
              </Button>
              <Button
                ref={issueRef}
                type="submit"
                name="intent"
                value="issue"
                disabled={pending}
                aria-keyshortcuts="Control+Shift+Enter"
                title="Save and issue (Ctrl+Shift+Enter)"
                className="h-11 sm:h-9"
              >
                {issuing ? "Issuing…" : "Save and issue"}
              </Button>
            </>
          }
        />
        <p className="text-muted-foreground text-xs">
          Issuing gives the {kindLabel.toLowerCase()} its number and locks it: change it later by revising it. The
          totals are shown for your reference; nothing here is posted.
        </p>
      </div>
    </form>
  );
}

/** What the date means for numbering. Words, not colour; a hint only (issuing re-checks in the database). */
function YearNote({ hint, companyId }: { hint: ReturnType<typeof yearHint>; companyId: string }) {
  switch (hint.kind) {
    case "open":
    case "locked":
      return <>Numbered in financial year {hint.label} when it is issued.</>;
    case "missing":
      return (
        <>
          No financial year covers this date, so it cannot be issued yet.{" "}
          <Link className="text-primary underline underline-offset-4" href={`/companies/${companyId}/financial-years`}>
            Financial years
          </Link>
        </>
      );
    default:
      return <>Enter the date.</>;
  }
}
