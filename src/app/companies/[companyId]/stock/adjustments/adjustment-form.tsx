"use client";

import Link from "next/link";
import { useId, useRef, useState, useTransition, type FormEvent } from "react";
import { Icon } from "@/components/icons";
import {
  averageCost,
  INITIAL_STOCK_STATE,
  MAX_ADJUSTMENT_LINES,
  MAX_NARRATION_LENGTH,
  MAX_REASON_LENGTH,
  showQuantity,
  type StockActionState,
} from "@/components/stock/stock-pure";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { KG_MESSAGES } from "@/lib/kg-errors";
import { Field, FormMessages } from "../../../_components/form-ui";
import { yearHint, type YearChoice } from "../../vouchers/entry-model";
import { discardAdjustmentAction, saveAdjustmentAction } from "../actions";
import {
  emptyAdjustmentLine,
  isBlankAdjustmentLine,
  padAdjustmentRows,
  prepareAdjustmentLines,
  type AdjustmentLineState,
  type AdjustmentProblem,
} from "./adjustment-model";

/**
 * The stock adjustment form: a date, a note and a list of lines. A line either brings stock IN (an item, a quantity and the
 * TOTAL value of that quantity: this is how opening stock is entered) or takes stock OUT (an item and a quantity: a count
 * difference, valued by the company's method when the adjustment is posted). It creates a draft or edits an existing one; a
 * POSTED adjustment never reaches this component (it has no edit control: it can only be reversed).
 *
 * The company is bound by the page (a selection hint re-verified by the database, TIR-003); `voucherId` is the TARGET draft
 * being edited and each line's item is a row the person picked from the company's own list (TIR-066). A repeated submission
 * cannot create two drafts: each form instance sends the same idempotency key, which the database de-duplicates. Nothing
 * here computes money: the quantity and the value are decimal strings checked exactly, and the database decides the cost of
 * every "out" line.
 */
export interface AdjustmentItemChoice {
  id: string;
  name: string;
  code: string | null;
  unit: string;
  onHand: string;
}

export function AdjustmentForm({
  companyId,
  voucherId,
  initial,
  items,
  years,
  stockLedgersChosen,
  canPost,
}: {
  companyId: string;
  /** The draft being edited, or null for a new adjustment. */
  voucherId: string | null;
  initial: { date: string; narration: string; lines: AdjustmentLineState[] };
  items: AdjustmentItemChoice[];
  years: YearChoice[];
  stockLedgersChosen: boolean;
  canPost: boolean;
}) {
  const uid = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const [date, setDate] = useState(initial.date);
  const [narration, setNarration] = useState(initial.narration);
  const [lines, setLines] = useState<AdjustmentLineState[]>(() => padAdjustmentRows(initial.lines));
  const nextKey = useRef(Math.max(initial.lines.length, 2));
  const idempotencyKey = useRef<string | null>(null);
  const [state, setState] = useState<StockActionState>(INITIAL_STOCK_STATE);
  const [problems, setProblems] = useState<AdjustmentProblem[]>([]);
  const [headerProblem, setHeaderProblem] = useState<string | null>(null);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [intent, setIntent] = useState<"save" | "post" | null>(null);
  const [pending, startTransition] = useTransition();
  const hint = yearHint(date, years);

  function touch() {
    if (state.message || state.error) setState(INITIAL_STOCK_STATE);
  }

  function updateLine(key: string, patch: Partial<AdjustmentLineState>) {
    touch();
    setLines((current) => current.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  }

  function addLine() {
    if (lines.length >= MAX_ADJUSTMENT_LINES) return;
    touch();
    const key = `line-${nextKey.current}`;
    nextKey.current += 1;
    setLines((current) => [...current, emptyAdjustmentLine(key)]);
  }

  function removeLine(key: string) {
    if (lines.length <= 1) return;
    touch();
    setLines((current) => current.filter((l) => l.key !== key));
  }

  function send(which: "save" | "post") {
    if (pending) return;
    const prepared = prepareAdjustmentLines(lines);
    const badDate = !/^\d{4}-\d{2}-\d{2}$/.test(date);
    if (badDate || prepared.problems.length > 0) {
      setHeaderProblem(badDate ? KG_MESSAGES.kg_invalid_date : null);
      setProblems(prepared.problems);
      setState(INITIAL_STOCK_STATE);
      return;
    }
    setHeaderProblem(null);
    setProblems([]);
    setIntent(which);
    // One key per form instance: a double click (or a retry after a refusal) cannot create two drafts.
    idempotencyKey.current ??= globalThis.crypto.randomUUID();
    startTransition(async () => {
      const result = await saveAdjustmentAction(companyId, which, {
        id: voucherId,
        date,
        narration,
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
      setState(await discardAdjustmentAction(companyId, voucherId));
      setConfirmingDiscard(false);
    });
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    send(submitter?.value === "post" ? "post" : "save");
  }

  const saving = pending && intent === "save";
  const posting = pending && intent === "post";
  const filled = lines.filter((l) => !isBlankAdjustmentLine(l)).length;

  return (
    <form ref={formRef} onSubmit={onSubmit} noValidate className="space-y-3" aria-label="Stock adjustment">
      <section aria-label="Stock adjustment sheet" className="bg-card rounded-lg border">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b px-3 py-2 sm:px-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="info">Stock adjustment</Badge>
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

        <div className="grid gap-3 px-3 py-3 sm:px-4 lg:grid-cols-[11rem_minmax(0,1fr)]">
          <Field id={`${uid}-date`} label="Date">
            <Input
              id={`${uid}-date`}
              type="date"
              required
              value={date}
              min="2000-01-01"
              max="2100-12-31"
              aria-describedby={`${uid}-year`}
              aria-invalid={headerProblem ? true : undefined}
              className="h-11 sm:h-9"
              onChange={(event) => {
                touch();
                setDate(event.target.value);
              }}
            />
          </Field>
          <Field id={`${uid}-narration`} label="Note (optional)">
            <Input
              id={`${uid}-narration`}
              value={narration}
              maxLength={MAX_NARRATION_LENGTH}
              autoComplete="off"
              className="h-11 sm:h-9"
              onChange={(event) => {
                touch();
                setNarration(event.target.value);
              }}
            />
          </Field>
          <p id={`${uid}-year`} className="text-muted-foreground text-xs lg:col-span-2">
            <YearNote hint={hint} companyId={companyId} />
          </p>
        </div>

        <ol className="divide-y border-t" aria-label="Adjustment lines">
          {lines.map((line, index) => {
            const n = index + 1;
            const base = `${uid}-${line.key}`;
            const item = items.find((i) => i.id === line.itemId);
            const unit = item?.unit ?? "";
            // A reading aid only (what each unit costs, from what is typed): the database works out nothing from it.
            const perUnit =
              line.direction === "in" && item && line.value.trim() !== ""
                ? averageCost(line.value.trim(), line.quantity.trim())
                : null;
            return (
              <li
                key={line.key}
                role="group"
                aria-label={`Line ${n}`}
                data-row={line.key}
                className="grid gap-x-3 gap-y-2 p-3 sm:grid-cols-2 sm:px-4 lg:grid-cols-[minmax(0,2fr)_7rem_7rem_9rem_minmax(0,1.4fr)_2.75rem]"
              >
                <Field id={`${base}-item`} label={`Item for line ${n}`}>
                  <Select
                    id={`${base}-item`}
                    value={line.itemId}
                    className="h-11 sm:h-9"
                    onChange={(event) => {
                      const chosen = items.find((i) => i.id === event.target.value);
                      updateLine(line.key, { itemId: event.target.value, itemLabel: chosen?.name ?? "" });
                    }}
                  >
                    <option value="">Choose an item…</option>
                    {line.itemId !== "" && !item ? (
                      <option value={line.itemId}>{line.itemLabel} (inactive)</option>
                    ) : null}
                    {items.map((i) => (
                      <option key={i.id} value={i.id}>
                        {i.name}
                        {i.code ? ` (${i.code})` : ""}
                      </option>
                    ))}
                  </Select>
                  {item ? (
                    <p className="text-muted-foreground text-xs" data-testid={`adjustment-on-hand-${n}`}>
                      On hand now: {showQuantity(item.onHand)} {item.unit}
                    </p>
                  ) : null}
                </Field>
                <Field id={`${base}-direction`} label={`Direction for line ${n}`}>
                  <Select
                    id={`${base}-direction`}
                    value={line.direction}
                    className="h-11 sm:h-9"
                    onChange={(event) =>
                      updateLine(line.key, {
                        direction: event.target.value === "out" ? "out" : "in",
                        value: event.target.value === "out" ? "" : line.value,
                      })
                    }
                  >
                    <option value="in">In (add stock)</option>
                    <option value="out">Out (take stock out)</option>
                  </Select>
                </Field>
                <Field id={`${base}-quantity`} label={`Quantity${unit ? ` (${unit})` : ""} for line ${n}`}>
                  <Input
                    id={`${base}-quantity`}
                    type="text"
                    inputMode="decimal"
                    autoComplete="off"
                    spellCheck={false}
                    value={line.quantity}
                    className="h-11 text-right tabular-nums sm:h-9"
                    onChange={(event) => updateLine(line.key, { quantity: event.target.value })}
                  />
                </Field>
                <Field
                  id={`${base}-value`}
                  label={`Total value (₹) for line ${n}`}
                  hint={
                    line.direction === "out"
                      ? "Valued by your method when posted."
                      : perUnit
                        ? `About ₹${perUnit} each.`
                        : "The cost of the whole quantity."
                  }
                >
                  <Input
                    id={`${base}-value`}
                    type="text"
                    inputMode="decimal"
                    autoComplete="off"
                    spellCheck={false}
                    value={line.value}
                    disabled={line.direction === "out"}
                    aria-describedby={`${base}-value-hint`}
                    className="h-11 text-right tabular-nums sm:h-9"
                    onChange={(event) => updateLine(line.key, { value: event.target.value })}
                  />
                </Field>
                <Field id={`${base}-reason`} label={`Reason for line ${n} (optional)`}>
                  <Input
                    id={`${base}-reason`}
                    value={line.reason}
                    maxLength={MAX_REASON_LENGTH}
                    autoComplete="off"
                    placeholder="Opening stock, damaged, count..."
                    className="h-11 sm:h-9"
                    onChange={(event) => updateLine(line.key, { reason: event.target.value })}
                  />
                </Field>
                <div className="flex items-end justify-end">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={lines.length <= 1 || pending}
                    aria-label={`Remove line ${n}`}
                    className="text-muted-foreground hover:text-destructive size-11 p-0 sm:size-9"
                    onClick={() => removeLine(line.key)}
                  >
                    <Icon name="x" className="size-4" />
                  </Button>
                </div>
              </li>
            );
          })}
        </ol>

        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t px-3 py-2 sm:px-4">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pending || lines.length >= MAX_ADJUSTMENT_LINES}
            onClick={addLine}
          >
            <Icon name="plus" className="size-3.5" />
            Add line
          </Button>
          <p className="text-muted-foreground text-xs">
            {filled} {filled === 1 ? "line" : "lines"}. &ldquo;In&rdquo; adds stock at the total value you enter
            (opening stock, found stock). &ldquo;Out&rdquo; takes stock out (damaged, lost, a count difference) at your
            valuation method&apos;s cost.
          </p>
        </div>
      </section>

      <div className="bg-background sticky bottom-0 z-20 -mx-1 space-y-2 px-1 pt-1 pb-2">
        {headerProblem || problems.length > 0 ? (
          <Alert variant="error" role="alert" className="max-h-40 overflow-y-auto py-2">
            <p className="font-medium">Fix these before saving:</p>
            <ul className="list-disc pl-5">
              {headerProblem ? <li>{headerProblem}</li> : null}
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
        {state.token === "kg_stock_ledgers_required" || !stockLedgersChosen ? (
          <p className="text-sm">
            <Link className="text-primary underline underline-offset-4" href={`/companies/${companyId}/stock/settings`}>
              Open Stock settings
            </Link>{" "}
            to choose the Inventory, cost of goods sold and adjustment ledgers. An adjustment cannot be saved until they
            are chosen.
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="submit"
            name="intent"
            value="save"
            variant={canPost ? "outline" : "default"}
            disabled={pending}
            className="h-11 sm:h-9"
          >
            {saving ? "Saving…" : "Save draft"}
          </Button>
          {canPost ? (
            <Button type="submit" name="intent" value="post" disabled={pending} className="h-11 sm:h-9">
              {posting ? "Posting…" : "Save and post"}
            </Button>
          ) : null}
        </div>
        {!canPost ? (
          <p className="text-muted-foreground text-xs">
            You can prepare and save drafts. Someone with permission to post vouchers reviews and posts them.
          </p>
        ) : null}
      </div>
    </form>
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
