"use client";

import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FormMessages, INITIAL_FORM } from "../../_components/form-ui";
import { createYearAction, setStatusAction } from "./actions";

export function CreateYearForm({
  companyId,
  suggestion,
}: {
  companyId: string;
  suggestion: { label: string; startDate: string; endDate: string };
}) {
  const [state, action, pending] = useActionState(createYearAction.bind(null, companyId), INITIAL_FORM);
  return (
    <form action={action} noValidate className="space-y-4 p-4">
      <Field id="fy-label" label="Label">
        <Input id="fy-label" name="label" defaultValue={suggestion.label} required maxLength={30} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
        <Field id="fy-start" label="First day">
          <Input id="fy-start" name="startDate" type="date" defaultValue={suggestion.startDate} required />
        </Field>
        <Field id="fy-end" label="Last day (inclusive)">
          <Input
            id="fy-end"
            name="endDate"
            type="date"
            defaultValue={suggestion.endDate}
            required
            aria-describedby="fy-end-hint"
          />
        </Field>
      </div>
      <p id="fy-end-hint" className="text-muted-foreground text-xs">
        Suggested from the company&apos;s start month. You may choose different dates, for example for a first year that
        is shorter or longer. Dates cannot be changed afterwards and years of one company cannot overlap.
      </p>
      <FormMessages state={state} />
      <Button type="submit" disabled={pending}>
        {pending ? "Creating…" : "Create financial year"}
      </Button>
    </form>
  );
}

export function LockButton({ companyId, yearId, label }: { companyId: string; yearId: string; label: string }) {
  const [state, action, pending] = useActionState(setStatusAction.bind(null, companyId), INITIAL_FORM);
  return (
    <form action={action} className="flex flex-wrap items-center gap-3">
      <input type="hidden" name="yearId" value={yearId} />
      <input type="hidden" name="status" value="locked" />
      <Button type="submit" variant="outline" disabled={pending} className="h-11 sm:h-9">
        Lock {label}
      </Button>
      <FormMessages state={state} />
    </form>
  );
}

export function ReopenForm({
  companyId,
  yearId,
  label,
  reversesClosing = false,
}: {
  companyId: string;
  yearId: string;
  label: string;
  /** The company closes years to reserves: re-opening also reverses the year-end closing journal (D-061). */
  reversesClosing?: boolean;
}) {
  const [state, action, pending] = useActionState(setStatusAction.bind(null, companyId), INITIAL_FORM);
  return (
    <form action={action} className="bg-muted/40 space-y-3 rounded-md border p-3">
      <input type="hidden" name="yearId" value={yearId} />
      <input type="hidden" name="status" value="open" />
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-56 flex-1">
          <Field id={`reason-${yearId}`} label={`Reason for re-opening ${label} (required)`}>
            <Input id={`reason-${yearId}`} name="reason" required minLength={30} maxLength={500} />
          </Field>
        </div>
        <Button type="submit" variant="outline" disabled={pending} className="h-11 w-full sm:h-9 sm:w-auto">
          Re-open {label}
        </Button>
      </div>
      {reversesClosing ? (
        <p className="text-muted-foreground text-[13px]">
          Re-opening also reverses this year&apos;s closing journal: a reversal voucher is posted and the original is
          kept. The year&apos;s income and expense figures come back and you can close it again.
        </p>
      ) : null}
      <FormMessages state={state} />
    </form>
  );
}
