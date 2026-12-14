"use client";

import { useActionState, useId, useState, useTransition, type FormEvent } from "react";
import { INITIAL_STOCK_STATE, type StockActionState } from "@/components/stock/stock-pure";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FormMessages } from "../../../_components/form-ui";
import { createAdjustmentReplacementAction, postAdjustmentDraftAction, reverseAdjustmentAction } from "../actions";

/*
 * The actions on a stock adjustment's page. Each is bound to the page's company (a selection hint, re-verified by the
 * database, TIR-003) and to the adjustment the person opened (a TARGET, resolved inside the verified company, TIR-066).
 * Hiding a button is convenience: every action re-checks its permission on the server and in the database. They wrap the
 * voucher functions, so a reversal and a replacement are exactly the voucher engine's: the stock goes back at the cost it
 * was recorded at, never re-valued.
 */

/** "Reverse this adjustment": a reason of at least 5 characters and a date (today by default) inside an open year. */
export function AdjustmentReverseForm({
  companyId,
  voucherId,
  today,
}: {
  companyId: string;
  voucherId: string;
  /** Today's date, "YYYY-MM-DD" (decided on the server so the first render matches). */
  today: string;
}) {
  const uid = useId();
  const [reason, setReason] = useState("");
  const [date, setDate] = useState(today);
  const [state, setState] = useState<StockActionState>(INITIAL_STOCK_STATE);
  const [pending, startTransition] = useTransition();

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    if (reason.trim().length < 5) {
      setState({ error: "Enter a reason of at least 5 characters." });
      return;
    }
    setState(INITIAL_STOCK_STATE);
    startTransition(async () => {
      setState(await reverseAdjustmentAction(companyId, voucherId, { reason, date }));
    });
  }

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_12rem]">
        <Field
          id={`${uid}-reason`}
          label="Reason for reversal"
          hint="At least 5 characters. It is kept with the reversal for the audit trail."
        >
          <Input
            id={`${uid}-reason`}
            className="h-11 sm:h-9"
            required
            maxLength={500}
            autoComplete="off"
            value={reason}
            aria-describedby={`${uid}-reason-hint`}
            onChange={(event) => setReason(event.target.value)}
          />
        </Field>
        <Field id={`${uid}-date`} label="Reversal date" hint="Must be inside an open financial year.">
          <Input
            id={`${uid}-date`}
            className="h-11 sm:h-9"
            type="date"
            required
            value={date}
            min="2000-01-01"
            max="2100-12-31"
            aria-describedby={`${uid}-date-hint`}
            onChange={(event) => setDate(event.target.value)}
          />
        </Field>
      </div>
      <FormMessages state={state} />
      <Button type="submit" variant="destructive" disabled={pending} className="h-11 sm:h-9">
        {pending ? "Reversing…" : "Reverse this adjustment"}
      </Button>
    </form>
  );
}

/** "Create replacement draft": an adjustment draft pre-filled from a reversed one; it opens for editing. */
export function AdjustmentReplacementButton({ companyId, voucherId }: { companyId: string; voucherId: string }) {
  const [state, formAction, pending] = useActionState(
    createAdjustmentReplacementAction.bind(null, companyId, voucherId),
    INITIAL_STOCK_STATE,
  );
  return (
    <form action={formAction} className="space-y-3">
      <FormMessages state={state} />
      <Button type="submit" disabled={pending} className="h-11 sm:h-9">
        {pending ? "Creating…" : "Create replacement draft"}
      </Button>
    </form>
  );
}

/** "Post this draft": for a person who may post vouchers but not edit them. */
export function AdjustmentPostButton({ companyId, voucherId }: { companyId: string; voucherId: string }) {
  const [state, formAction, pending] = useActionState(
    postAdjustmentDraftAction.bind(null, companyId, voucherId),
    INITIAL_STOCK_STATE,
  );
  return (
    <form action={formAction} className="space-y-3">
      <FormMessages state={state} />
      <Button type="submit" disabled={pending} className="h-11 sm:h-9">
        {pending ? "Posting…" : "Post this draft"}
      </Button>
    </form>
  );
}
