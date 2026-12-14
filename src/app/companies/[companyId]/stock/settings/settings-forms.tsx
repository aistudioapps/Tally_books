"use client";

import { useId, useState, useTransition, type FormEvent } from "react";
import { INITIAL_STOCK_STATE, type StockActionState } from "@/components/stock/stock-pure";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/input";
import { Field, FormMessages } from "../../../_components/form-ui";
import { createStockLedgersAction, setStockLedgersAction } from "../actions";

/*
 * The stock ledger forms. Each is bound to the page's company (a selection hint, re-verified by the database, TIR-003); the
 * ledgers and groups are rows the person picked from lists of their own company (TIR-066), resolved inside the verified
 * company by the database function, which also re-checks `company.update` (and `accounts.manage` to create ledgers) and
 * refuses an Inventory ledger that is not an asset or a cost ledger that is not an expense. Hiding a form is convenience,
 * never security.
 */

interface Option {
  id: string;
  label: string;
}

const CONTROL = "h-11 sm:h-9";

function Picker({
  id,
  label,
  hint,
  value,
  options,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  hint: string;
  value: string;
  options: readonly Option[];
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <Field id={id} label={label} hint={hint}>
      <Select
        id={id}
        className={CONTROL}
        value={value}
        disabled={disabled}
        aria-describedby={`${id}-hint`}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">Choose…</option>
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </Select>
    </Field>
  );
}

/** Choose three existing ledgers as the company's Inventory, cost of goods sold and adjustment ledgers. */
export function ChooseStockLedgersForm({
  companyId,
  assetLedgers,
  expenseLedgers,
  allLedgers,
  current,
  inventoryLocked,
}: {
  companyId: string;
  assetLedgers: readonly Option[];
  expenseLedgers: readonly Option[];
  allLedgers: readonly Option[];
  current: { inventory: string; cogs: string; adjustment: string };
  /** A posted stock movement exists: the Inventory ledger can no longer change. */
  inventoryLocked: boolean;
}) {
  const uid = useId();
  const [inventory, setInventory] = useState(current.inventory);
  const [cogs, setCogs] = useState(current.cogs);
  const [adjustment, setAdjustment] = useState(current.adjustment);
  const [state, setState] = useState<StockActionState>(INITIAL_STOCK_STATE);
  const [pending, startTransition] = useTransition();

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    if (inventory === "" || cogs === "" || adjustment === "") {
      setState({ error: "Choose all three ledgers from the lists." });
      return;
    }
    setState(INITIAL_STOCK_STATE);
    startTransition(async () => {
      setState(
        await setStockLedgersAction(companyId, { inventoryId: inventory, cogsId: cogs, adjustmentId: adjustment }),
      );
    });
  }

  const touch = () => setState(INITIAL_STOCK_STATE);
  return (
    <form onSubmit={onSubmit} noValidate aria-label="Choose the stock ledgers" className="space-y-3">
      <div className="grid items-start gap-3 lg:grid-cols-3">
        <Picker
          id={`${uid}-inventory`}
          label="Inventory ledger"
          hint={
            inventoryLocked
              ? "Stock has moved, so the Inventory ledger can no longer be changed."
              : "An asset ledger that holds the value of your stock. Only stock postings may use it."
          }
          value={inventory}
          options={assetLedgers}
          disabled={inventoryLocked}
          onChange={(v) => {
            setInventory(v);
            touch();
          }}
        />
        <Picker
          id={`${uid}-cogs`}
          label="Cost of goods sold ledger"
          hint="An expense ledger that receives the cost of what you sell."
          value={cogs}
          options={expenseLedgers}
          onChange={(v) => {
            setCogs(v);
            touch();
          }}
        />
        <Picker
          id={`${uid}-adjustment`}
          label="Stock adjustment ledger"
          hint="The other side of opening stock and count differences. Choose what your Chartered Accountant advises."
          value={adjustment}
          options={allLedgers}
          onChange={(v) => {
            setAdjustment(v);
            touch();
          }}
        />
      </div>
      <FormMessages state={state} />
      <Button type="submit" variant="outline" disabled={pending} className={CONTROL}>
        {pending ? "Saving…" : "Use these ledgers"}
      </Button>
    </form>
  );
}

/** Create the three ledgers in groups the person picks, and make them the company's stock ledgers. */
export function CreateStockLedgersForm({
  companyId,
  assetGroups,
  expenseGroups,
  allGroups,
  suggestedNames,
}: {
  companyId: string;
  assetGroups: readonly Option[];
  expenseGroups: readonly Option[];
  allGroups: readonly Option[];
  suggestedNames: { inventory: string; cogs: string; adjustment: string };
}) {
  const uid = useId();
  const [inventoryGroup, setInventoryGroup] = useState("");
  const [cogsGroup, setCogsGroup] = useState("");
  const [adjustmentGroup, setAdjustmentGroup] = useState("");
  const [state, setState] = useState<StockActionState>(INITIAL_STOCK_STATE);
  const [pending, startTransition] = useTransition();

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    if (inventoryGroup === "" || cogsGroup === "" || adjustmentGroup === "") {
      setState({ error: "Choose a group for each of the three ledgers." });
      return;
    }
    setState(INITIAL_STOCK_STATE);
    startTransition(async () => {
      setState(
        await createStockLedgersAction(companyId, {
          inventoryGroupId: inventoryGroup,
          cogsGroupId: cogsGroup,
          adjustmentGroupId: adjustmentGroup,
        }),
      );
    });
  }

  const touch = () => setState(INITIAL_STOCK_STATE);
  return (
    <form onSubmit={onSubmit} noValidate aria-label="Create the stock ledgers" className="space-y-3">
      <div className="grid items-start gap-3 lg:grid-cols-3">
        <Picker
          id={`${uid}-inventory-group`}
          label={`Group for "${suggestedNames.inventory}"`}
          hint="An asset group, for example Current Assets."
          value={inventoryGroup}
          options={assetGroups}
          onChange={(v) => {
            setInventoryGroup(v);
            touch();
          }}
        />
        <Picker
          id={`${uid}-cogs-group`}
          label={`Group for "${suggestedNames.cogs}"`}
          hint="An expense group, for example Direct Expenses."
          value={cogsGroup}
          options={expenseGroups}
          onChange={(v) => {
            setCogsGroup(v);
            touch();
          }}
        />
        <Picker
          id={`${uid}-adjustment-group`}
          label={`Group for "${suggestedNames.adjustment}"`}
          hint="Any group: the group decides where the ledger appears in your reports."
          value={adjustmentGroup}
          options={allGroups}
          onChange={(v) => {
            setAdjustmentGroup(v);
            touch();
          }}
        />
      </div>
      <FormMessages state={state} />
      <Button type="submit" disabled={pending} className={CONTROL}>
        {pending ? "Creating…" : "Create the three ledgers"}
      </Button>
    </form>
  );
}
