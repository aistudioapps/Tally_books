"use client";

import { useActionState, useState } from "react";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/input";
import { Field, FormMessages, INITIAL_FORM } from "../../../../_components/form-ui";
import { closeYearAction } from "./actions";

export interface ReservesChoice {
  ledgerId: string;
  name: string;
  groupPath: string;
}

/**
 * The reserves-ledger picker and the one button of the year-end page when the company closes years to reserves (D-061).
 * The button is enabled only when every check passes, something can be closed and a ledger is chosen (the server and the
 * database check again). `idempotencyKey` comes from the server for this page load: a double click or a retry returns the
 * journal the first press posted, never a second one. The page keeps this component mounted after a successful close so
 * the confirmation stays on screen.
 */
export function CloseYearForm({
  companyId,
  yearId,
  canClose,
  locked,
  reserves,
  defaultReservesLedgerId,
  idempotencyKey,
  blockedReason,
}: {
  companyId: string;
  yearId: string;
  canClose: boolean;
  locked: boolean;
  reserves: readonly ReservesChoice[];
  defaultReservesLedgerId: string | null;
  idempotencyKey: string;
  /** Why the button cannot be used besides an unfinished checklist (nothing to close, too many ledgers); else `null`. */
  blockedReason: string | null;
}) {
  const [state, action, pending] = useActionState(closeYearAction.bind(null, companyId, yearId), INITIAL_FORM);
  const [ledger, setLedger] = useState(defaultReservesLedgerId ?? "");
  return (
    <form action={action} className="space-y-3">
      {locked ? (
        <p className="text-[13px]">This year is locked. No voucher can be posted into it until it is re-opened.</p>
      ) : (
        <>
          <input type="hidden" name="key" value={idempotencyKey} />
          <div className="max-w-md">
            <Field
              id="reserves-ledger"
              label="Reserves ledger"
              hint="The result of the year (profit or loss) is posted to this ledger. Only active ledgers in a liability or capital group are listed."
            >
              <Select
                id="reserves-ledger"
                name="reservesLedgerId"
                value={ledger}
                onChange={(event) => setLedger(event.target.value)}
                aria-describedby="reserves-ledger-hint"
                disabled={reserves.length === 0}
              >
                <option value="">{reserves.length === 0 ? "No ledger available" : "Choose a ledger"}</option>
                {reserves.map((r) => (
                  <option key={r.ledgerId} value={r.ledgerId}>
                    {r.name} ({r.groupPath})
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          {reserves.length === 0 ? (
            <p className="text-muted-foreground text-[13px]">
              There is no active ledger in a liability or capital group. Create one (for example &quot;Reserves and
              surplus&quot;) in the chart of accounts first.
            </p>
          ) : null}
          <Button
            type="submit"
            disabled={!canClose || ledger === "" || pending}
            aria-describedby="close-help"
            className="h-11 sm:h-9"
          >
            {pending ? "Posting…" : "Post closing journal and lock this year"}
          </Button>
          <p id="close-help" className="text-muted-foreground text-[13px]">
            {!canClose
              ? (blockedReason ??
                "The button is available when every check above is done and a reserves ledger is chosen.")
              : ledger === ""
                ? "Choose the reserves ledger to enable the button."
                : "Every check is done. This posts one journal dated the last day of the year and locks the year in one step."}
          </p>
        </>
      )}
      <FormMessages state={state} />
    </form>
  );
}
