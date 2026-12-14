"use client";

import Link from "next/link";
import { useActionState, useId, useState, type ReactNode } from "react";
import {
  INITIAL_STOCK_STATE,
  MAX_ITEM_CODE_LENGTH,
  MAX_ITEM_NAME_LENGTH,
  MAX_UNIT_LENGTH,
  UNIT_SUGGESTIONS,
  type StockActionState,
} from "@/components/stock/stock-pure";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "../../_components/form-ui";
import { submitByHand } from "../parties/manual-submit";
import { createItemAction, setItemActiveAction, updateItemAction } from "./actions";

/*
 * The forms that add an item, change one, and deactivate or re-activate it. Each is bound to the page's company with
 * `.bind(null, companyId)` (a selection hint, re-verified by the database, TIR-003); no form carries a company, user or role
 * id. The item a form is about is a TARGET the database resolves inside the verified company (TIR-066). They are shown only
 * to people with `accounts.manage` (the page decides), but hiding a control is convenience: every action re-checks the
 * permission in the database. Rates are typed as text and stay decimal strings: they are never turned into a number.
 */

/** 44px controls on a phone, 36px from the tablet width up. */
const CONTROL = "h-11 sm:h-9";

function Messages({ state, children }: { state: StockActionState; children?: ReactNode }) {
  return (
    <>
      {state.error ? (
        <Alert variant="error" role="alert" className="px-3 py-2 text-[13px]">
          {state.error}
        </Alert>
      ) : null}
      {state.message ? (
        <Alert variant="success" role="status" className="px-3 py-2 text-[13px]">
          {state.message} {children}
        </Alert>
      ) : null}
    </>
  );
}

interface ItemValues {
  name: string;
  code: string;
  unit: string;
  saleRate: string;
  purchaseRate: string;
}

/** The fields shared by the add and the edit form. */
function ItemFields({
  uid,
  values,
  onChange,
  unitLocked,
}: {
  uid: string;
  values: ItemValues;
  onChange: (patch: Partial<ItemValues>) => void;
  /** The item has stock history, so its unit can no longer change. */
  unitLocked: boolean;
}) {
  return (
    <>
      <div className="grid items-start gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,0.8fr)_minmax(0,0.8fr)]">
        <Field
          id={`${uid}-name`}
          label="Name"
          hint="Unique in your company; capital letters do not make a name different."
        >
          <Input
            id={`${uid}-name`}
            name="name"
            required
            maxLength={MAX_ITEM_NAME_LENGTH}
            autoComplete="off"
            value={values.name}
            onChange={(event) => onChange({ name: event.target.value })}
            aria-describedby={`${uid}-name-hint`}
            className={CONTROL}
          />
        </Field>
        <Field
          id={`${uid}-code`}
          label="Code (optional)"
          hint="For example SKU-001: up to 20 letters, digits, dots, dashes or slashes."
        >
          <Input
            id={`${uid}-code`}
            name="code"
            maxLength={MAX_ITEM_CODE_LENGTH}
            autoComplete="off"
            value={values.code}
            onChange={(event) => onChange({ code: event.target.value })}
            aria-describedby={`${uid}-code-hint`}
            className={CONTROL}
          />
        </Field>
        <Field
          id={`${uid}-unit`}
          label="Unit"
          hint={
            unitLocked
              ? "The unit cannot change once the item has stock history."
              : "What one quantity means, for example pcs or kg (up to 10 characters)."
          }
        >
          <Input
            id={`${uid}-unit`}
            name="unit"
            required
            maxLength={MAX_UNIT_LENGTH}
            autoComplete="off"
            list={`${uid}-units`}
            value={values.unit}
            readOnly={unitLocked}
            onChange={(event) => onChange({ unit: event.target.value })}
            aria-describedby={`${uid}-unit-hint`}
            className={CONTROL}
          />
          <datalist id={`${uid}-units`}>
            {UNIT_SUGGESTIONS.map((u) => (
              <option key={u} value={u} />
            ))}
          </datalist>
        </Field>
      </div>
      <div className="grid items-start gap-3 sm:grid-cols-2">
        <Field
          id={`${uid}-sale`}
          label="Default sale rate (₹, optional)"
          hint="Filled in on a sales line; you can change it there."
        >
          <Input
            id={`${uid}-sale`}
            name="saleRate"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            value={values.saleRate}
            onChange={(event) => onChange({ saleRate: event.target.value })}
            aria-describedby={`${uid}-sale-hint`}
            className={`${CONTROL} tabular-nums`}
          />
        </Field>
        <Field
          id={`${uid}-purchase`}
          label="Default purchase rate (₹, optional)"
          hint="Filled in on a purchase line; you can change it there."
        >
          <Input
            id={`${uid}-purchase`}
            name="purchaseRate"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            value={values.purchaseRate}
            onChange={(event) => onChange({ purchaseRate: event.target.value })}
            aria-describedby={`${uid}-purchase-hint`}
            className={`${CONTROL} tabular-nums`}
          />
        </Field>
      </div>
    </>
  );
}

const EMPTY: ItemValues = { name: "", code: "", unit: "", saleRate: "", purchaseRate: "" };

/** A new item. After a success the next item starts empty; a refusal keeps everything typed. */
export function AddItemForm({ companyId, onClose }: { companyId: string; onClose: () => void }) {
  const uid = useId();
  const [state, formAction, pending] = useActionState(createItemAction.bind(null, companyId), INITIAL_STOCK_STATE);
  const [values, setValues] = useState<ItemValues>(EMPTY);
  const [seen, setSeen] = useState(state);
  if (seen !== state) {
    setSeen(state);
    if (state.createdId) setValues((current) => ({ ...EMPTY, unit: current.unit }));
  }
  return (
    <form action={formAction} onSubmit={submitByHand(formAction)} className="space-y-3" noValidate>
      <ItemFields
        uid={uid}
        values={values}
        onChange={(patch) => setValues((c) => ({ ...c, ...patch }))}
        unitLocked={false}
      />
      <Messages state={state}>
        {state.createdId ? (
          <Link
            href={`/companies/${companyId}/items/${state.createdId}`}
            className="font-medium underline underline-offset-4"
          >
            Open it
          </Link>
        ) : null}
      </Messages>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={pending} className={CONTROL}>
          {pending ? "Saving…" : "Save item"}
        </Button>
        <Button type="button" variant="ghost" onClick={onClose} className={CONTROL}>
          {state.message ? "Close" : "Cancel"}
        </Button>
      </div>
    </form>
  );
}

/** Change an existing item's name, code, unit and default rates. */
export function EditItemForm({
  companyId,
  itemId,
  initial,
  unitLocked,
}: {
  companyId: string;
  itemId: string;
  initial: ItemValues;
  unitLocked: boolean;
}) {
  const uid = useId();
  const [state, formAction, pending] = useActionState(
    updateItemAction.bind(null, companyId, itemId),
    INITIAL_STOCK_STATE,
  );
  const [values, setValues] = useState<ItemValues>(initial);
  return (
    <form action={formAction} onSubmit={submitByHand(formAction)} className="space-y-3" noValidate>
      <ItemFields
        uid={uid}
        values={values}
        onChange={(patch) => setValues((c) => ({ ...c, ...patch }))}
        unitLocked={unitLocked}
      />
      <Messages state={state} />
      <Button type="submit" disabled={pending} className={CONTROL}>
        {pending ? "Saving…" : "Save changes"}
      </Button>
    </form>
  );
}

/** Deactivate (or re-activate) an item: it leaves the pickers, its history and its stock stay. */
export function ItemActiveForm({ companyId, itemId, active }: { companyId: string; itemId: string; active: boolean }) {
  const noteId = useId();
  const [state, formAction, pending] = useActionState(
    setItemActiveAction.bind(null, companyId, itemId, !active),
    INITIAL_STOCK_STATE,
  );
  return (
    <form action={formAction} className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="max-w-2xl space-y-0.5">
          <h2 className="text-[15px] font-semibold">{active ? "Deactivate this item" : "Re-activate this item"}</h2>
          <p id={noteId} className="text-muted-foreground text-[13px]">
            {active
              ? "An inactive item no longer appears when you write an invoice, a bill or a stock adjustment. Nothing is deleted: its stock and its history stay, and you can activate it again later."
              : "The item is inactive. Activate it to use it on invoices, bills and stock adjustments again."}
          </p>
        </div>
        <Button
          type="submit"
          variant={active ? "outline" : "default"}
          disabled={pending}
          aria-describedby={noteId}
          className={CONTROL}
        >
          {pending ? "Saving…" : active ? "Deactivate" : "Activate"}
        </Button>
      </div>
      <Messages state={state} />
    </form>
  );
}

/** The "Add an item" button on the Items page, which opens the form under it. */
export function AddItemPanel({ companyId }: { companyId: string }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  return (
    <div className="space-y-3">
      {open ? null : (
        <Button
          type="button"
          aria-expanded={false}
          aria-controls={panelId}
          onClick={() => setOpen(true)}
          className={CONTROL}
        >
          Add an item
        </Button>
      )}
      {open ? (
        <div
          id={panelId}
          role="group"
          aria-label="Add an item"
          className="bg-muted/40 space-y-3 rounded-lg border p-3 sm:p-4"
        >
          <p aria-hidden="true" className="text-[13px] font-semibold">
            Add an item
          </p>
          <AddItemForm companyId={companyId} onClose={() => setOpen(false)} />
        </div>
      ) : null}
    </div>
  );
}
