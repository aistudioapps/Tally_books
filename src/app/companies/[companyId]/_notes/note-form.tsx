"use client";

import Link from "next/link";
import { useId, useRef, useState, useTransition, type FormEvent, type KeyboardEvent } from "react";
import {
  CREDIT_NOTE_STOCK_NOTE,
  DEBIT_NOTE_STOCK_NOTE,
  MAX_REASON_LENGTH,
  modesOf,
  NOTE_STRUCTURE_NOTE,
  NOTE_WORDS,
  reasonProblem,
  remainingAmount,
  remainingQuantity,
  SUPPLIER_PRICE_REDUCTION_NOTE,
  toWireLines,
  type NoteKind,
  type NoteSourceLine,
} from "@/components/notes/note-pure";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableWrap, TBody, Td, Th, THead } from "@/components/ui/table";
import { KG_MESSAGES } from "@/lib/kg-errors";
import { displayRate, formatInr } from "@/lib/money";
import { cn } from "@/lib/utils";
import { Field, FormMessages } from "../../_components/form-ui";
import { showAmount, showQuantity } from "../invoices/format";
import { INITIAL_INVOICE_STATE, type InvoiceActionState } from "../invoices/invoice-model";
import { InvoiceTaxSummary } from "../invoices/invoice-tax-summary";
import { InvoiceTotalsBar } from "../invoices/invoice-totals-bar";
import { discardNoteAction, saveNoteAction } from "./actions";
import {
  draftsOf,
  noteBlockerText,
  previewOf,
  rowAmount,
  rowProblems,
  EMPTY_ROW,
  type NoteGstSnapshot,
  type NoteRows,
} from "./note-model";

/**
 * The credit / debit note entry form. A note is raised against ONE original invoice or bill and takes everything but the
 * quantity or the amount from the original line (party, ledger, item, tax rate, HSN/SAC, the GST snapshot and its rounding
 * option): the person types, per original line, how many goods come back (by quantity, at the ORIGINAL rate) and / or an
 * allowance (an amount). It creates a draft or edits an existing one; a POSTED note never reaches this component.
 *
 * Nothing is rounded here except the final total (CA-12, to the whole rupee): goods are exact to the paisa or refused, and an
 * amount with more than two decimals is refused. Every check repeats in the database under a lock on the original; the
 * messages are the database's fixed words. Structure only: the rules are not verified by a Chartered Accountant.
 */
export function NoteForm({
  companyId,
  kind,
  noteId,
  original,
  lines,
  gst,
  initial,
  canPost,
}: {
  companyId: string;
  kind: NoteKind;
  /** The draft being edited; `null` for a new note. */
  noteId: string | null;
  original: { id: string; number: string | null; date: string; total: string; partyName: string };
  lines: NoteSourceLine[];
  gst: NoteGstSnapshot | null;
  initial: { date: string; reason: string; rows: NoteRows };
  canPost: boolean;
}) {
  const uid = useId();
  const words = NOTE_WORDS[kind];
  const idempotencyKey = useRef<string | null>(null);
  const [date, setDate] = useState(initial.date);
  const [reason, setReason] = useState(initial.reason);
  const [rows, setRows] = useState<NoteRows>(initial.rows);
  const [state, setState] = useState<InvoiceActionState>(INITIAL_INVOICE_STATE);
  const [headerProblems, setHeaderProblems] = useState<string[]>([]);
  const [intent, setIntent] = useState<"save" | "post" | null>(null);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [pending, startTransition] = useTransition();

  const preview = previewOf(kind, lines, rows, gst);
  const originalLabel = `${words.originalTitle} ${original.number ?? ""}`.trim();
  const hasStocked = lines.some((l) => l.itemId !== null);
  const stockNote = kind === "credit_note" ? CREDIT_NOTE_STOCK_NOTE : DEBIT_NOTE_STOCK_NOTE;

  function touch() {
    if (state.message || state.error) setState(INITIAL_INVOICE_STATE);
    if (headerProblems.length > 0) setHeaderProblems([]);
  }

  function setField(lineNo: number, field: "quantity" | "amount", value: string) {
    touch();
    setRows((current) => ({ ...current, [lineNo]: { ...(current[lineNo] ?? EMPTY_ROW), [field]: value } }));
  }

  function checkHeader(): string[] {
    const found: string[] = [];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) found.push(KG_MESSAGES.kg_invalid_date);
    else if (date < original.date) found.push(KG_MESSAGES.kg_note_date_before_original);
    const why = reasonProblem(reason);
    if (why) found.push(why);
    const blocker = noteBlockerText(preview);
    if (blocker) found.push(blocker);
    return found;
  }

  function send(which: "save" | "post") {
    if (pending) return;
    const found = checkHeader();
    if (found.length > 0) {
      setHeaderProblems(found);
      setState(INITIAL_INVOICE_STATE);
      return;
    }
    setHeaderProblems([]);
    setIntent(which);
    // One key per form instance: a double click (or a retry after a refusal) cannot create two drafts.
    idempotencyKey.current ??= globalThis.crypto.randomUUID();
    startTransition(async () => {
      const result = await saveNoteAction(companyId, kind, which, {
        id: noteId,
        originalId: original.id,
        date,
        reason: reason.trim(),
        lines: toWireLines(draftsOf(lines, rows)),
        idempotencyKey: noteId ? null : idempotencyKey.current,
      });
      setState(result);
      setIntent(null);
    });
  }

  function discard() {
    if (pending || !noteId) return;
    startTransition(async () => {
      setState(await discardNoteAction(companyId, kind, noteId));
      setConfirmingDiscard(false);
    });
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    send(submitter?.value === "post" ? "post" : "save");
  }

  /** Enter inside a field never submits the form by accident: the buttons do. */
  function onKeyDown(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key === "Enter" && event.target instanceof HTMLInputElement) event.preventDefault();
  }

  const dateId = `${uid}-date`;
  const reasonId = `${uid}-reason`;
  const saving = pending && intent === "save";
  const posting = pending && intent === "post";
  const cellInput = "h-9 w-28 text-right tabular-nums";

  return (
    <form onSubmit={onSubmit} onKeyDown={onKeyDown} noValidate className="space-y-3">
      <section aria-label={`${words.title} sheet`} className="bg-card rounded-lg border">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b px-3 py-2 sm:px-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="info">{words.title}</Badge>
            <Badge variant="warning">Draft</Badge>
            <span className="text-muted-foreground text-xs">Number given when posted</span>
          </div>
          {noteId ? (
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

        {confirmingDiscard && noteId ? (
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

        <dl className="grid gap-x-8 gap-y-3 border-b px-3 py-3 sm:grid-cols-2 sm:px-4 lg:grid-cols-4">
          <div className="min-w-0">
            <dt className="text-muted-foreground text-xs font-medium">Against</dt>
            <dd className="mt-1 text-sm font-medium break-words" data-testid="note-original">
              <Link
                className="text-primary rounded-sm underline underline-offset-4"
                href={`/companies/${companyId}/${words.originalSlug}/${original.id}`}
              >
                {originalLabel}
              </Link>
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-muted-foreground text-xs font-medium">{words.party}</dt>
            <dd className="mt-1 text-sm font-medium break-words">{original.partyName}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-muted-foreground text-xs font-medium">{words.originalTitle} date</dt>
            <dd className="mt-1 text-sm font-medium">{original.date}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-muted-foreground text-xs font-medium">{words.originalTitle} total</dt>
            <dd className="mt-1 text-sm font-medium tabular-nums">{showAmount(original.total, true)}</dd>
          </div>
        </dl>

        <div className="grid gap-3 px-3 py-3 sm:px-4 lg:grid-cols-[12rem_minmax(0,1fr)]">
          <Field id={dateId} label={`${words.title} date`} hint="Not before the date above.">
            <Input
              id={dateId}
              className="h-11 sm:h-9"
              type="date"
              required
              value={date}
              min={original.date}
              max="2100-12-31"
              aria-describedby={`${dateId}-hint`}
              onChange={(event) => {
                touch();
                setDate(event.target.value);
              }}
            />
          </Field>
          <Field
            id={reasonId}
            label="Reason"
            hint={`Required, 5 to ${MAX_REASON_LENGTH} characters. It is kept with the ${words.noun}.`}
          >
            <Input
              id={reasonId}
              className="h-11 sm:h-9"
              required
              maxLength={MAX_REASON_LENGTH}
              autoComplete="off"
              value={reason}
              aria-describedby={`${reasonId}-hint`}
              onChange={(event) => {
                touch();
                setReason(event.target.value);
              }}
            />
          </Field>
        </div>

        <div className="border-t px-3 pt-3 sm:px-4">
          <h2 className="text-[13px] font-semibold">Lines of the {words.original}</h2>
          <p className="text-muted-foreground mt-0.5 max-w-3xl text-xs leading-5">
            Type, against each line, the quantity of goods {kind === "credit_note" ? "returned" : "sent back"} (worked
            out at the ORIGINAL rate) and / or an allowance amount. Leave a line empty to leave it alone. A line cannot
            be used for more than the original has left.
          </p>
        </div>

        <TableWrap className="m-3 rounded-md shadow-none sm:mx-4" role="region" aria-label="Lines of the original">
          <Table aria-label={`Lines of the ${words.original}`} className="min-w-[56rem] text-[13px]">
            <THead>
              <tr>
                <Th className="w-12 py-1.5 text-center">Line</Th>
                <Th className="py-1.5">Description</Th>
                <Th className="py-1.5 text-right">On the {words.originalShort}</Th>
                <Th className="py-1.5 text-right">Left to use</Th>
                <Th className="py-1.5 text-right">{kind === "credit_note" ? "Goods returned" : "Goods sent back"}</Th>
                <Th className="py-1.5 text-right">Allowance (₹)</Th>
                <Th className="py-1.5 text-right">Amount (₹)</Th>
              </tr>
            </THead>
            <TBody>
              {lines.map((s) => {
                const row = rows[s.lineNo] ?? EMPTY_ROW;
                const modes = modesOf(kind, s);
                const problems = rowProblems(kind, s, row);
                const amount = rowAmount(s, row);
                const goodsId = `${uid}-q-${s.lineNo}`;
                const allowanceId = `${uid}-a-${s.lineNo}`;
                return (
                  <tr key={s.lineNo} data-testid={`note-line-${s.lineNo}`}>
                    <Td className="text-muted-foreground py-2 text-center tabular-nums">{s.lineNo}</Td>
                    <Th scope="row" className="py-2 align-top font-medium break-words whitespace-normal">
                      {s.description}
                      {s.itemName ? (
                        <span className="text-muted-foreground block text-xs font-normal">
                          Item: {s.itemName}
                          {s.itemUnit ? ` (${s.itemUnit})` : ""}
                        </span>
                      ) : null}
                      {s.taxRatePercent ? (
                        <span className="text-muted-foreground block text-xs font-normal">
                          GST {displayRate(s.taxRatePercent)}%{s.hsnSac ? `, HSN/SAC ${s.hsnSac}` : ""}
                        </span>
                      ) : null}
                    </Th>
                    <Td className="py-2 text-right whitespace-nowrap tabular-nums">
                      {s.itemId ? (
                        <>
                          {showQuantity(s.quantity)} × {showAmount(s.rate)}
                          <span className="text-muted-foreground block text-xs">= {showAmount(s.amount, true)}</span>
                        </>
                      ) : (
                        showAmount(s.amount, true)
                      )}
                    </Td>
                    <Td
                      className="py-2 text-right whitespace-nowrap tabular-nums"
                      data-testid={`note-left-${s.lineNo}`}
                    >
                      {s.itemId ? <span className="block">{showQuantity(remainingQuantity(s))} goods</span> : null}
                      <span className="block">{showAmount(remainingAmount(s), true)}</span>
                      {modes.length === 0 ? (
                        <Badge variant="neutral" className="mt-1">
                          Used up
                        </Badge>
                      ) : null}
                    </Td>
                    <Td className="py-2 text-right">
                      {modes.includes("quantity") ? (
                        <>
                          <label htmlFor={goodsId} className="sr-only">
                            {kind === "credit_note" ? "Quantity returned" : "Quantity sent back"} for line {s.lineNo}
                          </label>
                          <Input
                            id={goodsId}
                            className={cn(cellInput, "ml-auto")}
                            inputMode="decimal"
                            autoComplete="off"
                            placeholder="0"
                            value={row.quantity}
                            aria-invalid={problems.quantity !== null}
                            aria-describedby={problems.quantity ? `${goodsId}-err` : undefined}
                            onChange={(event) => setField(s.lineNo, "quantity", event.target.value)}
                          />
                          {problems.quantity ? (
                            <p id={`${goodsId}-err`} className="text-destructive mt-1 max-w-[16rem] text-xs">
                              {problems.quantity}
                            </p>
                          ) : null}
                        </>
                      ) : (
                        <span className="text-muted-foreground text-xs">{s.itemId ? "Used up" : "No goods"}</span>
                      )}
                    </Td>
                    <Td className="py-2 text-right">
                      {modes.includes("amount") ? (
                        <>
                          <label htmlFor={allowanceId} className="sr-only">
                            Allowance amount for line {s.lineNo}
                          </label>
                          <Input
                            id={allowanceId}
                            className={cn(cellInput, "ml-auto")}
                            inputMode="decimal"
                            autoComplete="off"
                            placeholder="0.00"
                            value={row.amount}
                            aria-invalid={problems.amount !== null}
                            aria-describedby={problems.amount ? `${allowanceId}-err` : undefined}
                            onChange={(event) => setField(s.lineNo, "amount", event.target.value)}
                          />
                          {problems.amount ? (
                            <p id={`${allowanceId}-err`} className="text-destructive mt-1 max-w-[16rem] text-xs">
                              {problems.amount}
                            </p>
                          ) : null}
                        </>
                      ) : (
                        <span className="text-muted-foreground text-xs">
                          {kind === "debit_note" && s.itemId ? "Not available for stocked goods" : "Used up"}
                        </span>
                      )}
                    </Td>
                    <Td
                      className="py-2 text-right whitespace-nowrap tabular-nums"
                      data-testid={`note-line-amount-${s.lineNo}`}
                    >
                      {amount ? formatInr(amount) : <span className="text-muted-foreground">—</span>}
                    </Td>
                  </tr>
                );
              })}
            </TBody>
          </Table>
        </TableWrap>

        {gst ? (
          <InvoiceTaxSummary
            companyId={companyId}
            tax={preview.totals.tax}
            interstate={gst.interstate}
            place={gst.place}
            rounding={gst.taxRounding}
            ledgersMissing={false}
            noun={words.noun}
          />
        ) : (
          <p className="text-muted-foreground border-t px-3 py-2 text-xs sm:px-4" data-testid="note-untaxed">
            The {words.original} has no GST, so this {words.noun} has none.
          </p>
        )}
      </section>

      {headerProblems.length > 0 ? (
        <Alert variant="error" role="alert">
          <p className="font-medium">This {words.noun} cannot be saved yet:</p>
          <ul className="mt-1 list-disc pl-5">
            {headerProblems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        </Alert>
      ) : null}
      <FormMessages state={state} />

      <InvoiceTotalsBar
        totals={preview.totals}
        noun={words.title}
        actions={
          <>
            <Button
              type="submit"
              value="save"
              variant={canPost ? "outline" : "default"}
              disabled={pending}
              className="h-11 sm:h-9"
            >
              {saving ? "Saving…" : "Save draft"}
            </Button>
            {canPost ? (
              <Button type="submit" value="post" disabled={pending} className="h-11 sm:h-9">
                {posting ? "Posting…" : "Save and post"}
              </Button>
            ) : null}
          </>
        }
      />

      <div className="text-muted-foreground max-w-4xl space-y-1 text-xs leading-5">
        {hasStocked ? <p data-testid="note-stock-note">{stockNote}</p> : null}
        {hasStocked && kind === "debit_note" ? (
          <p data-testid="note-price-reduction-note">{SUPPLIER_PRICE_REDUCTION_NOTE}</p>
        ) : null}
        <p>{NOTE_STRUCTURE_NOTE}</p>
      </div>
    </form>
  );
}
