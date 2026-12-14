"use client";

import { useId, useState, useTransition, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { checkGstin, GSTIN_PROBLEM_TEXT } from "@/lib/gst/gstin";
import { GST_STATES } from "@/lib/gst/states";
import { KG_MESSAGES } from "@/lib/kg-errors";
import { displayRate, parseRateMilli } from "@/lib/money";
import { Field, FormMessages, INITIAL_FORM, type FormState } from "../../../_components/form-ui";
import {
  createGstLedgersAction,
  createTaxRateAction,
  setGstLedgersAction,
  setItemTaxAction,
  setPartyTaxAction,
  setRegistrationAction,
  updateTaxRateAction,
} from "./actions";

/*
 * The GST forms (Phase 4; NOT CA-verified): the company's registration, the six GST ledgers, the tax rates, and the GST
 * details of one party and one item. Each is bound to the page's company (a selection hint, re-verified by the database,
 * TIR-003). The ledgers, groups, party, item and rate a person picks are TARGETS the database resolves inside the verified
 * company (TIR-072 to TIR-075). Hiding a form is convenience: every action re-checks the permission in the database.
 * Everything a person types is checked here first with the same rule the module and the database apply (a GSTIN's shape and
 * its first two digits; a percentage with at most three decimals); nothing here rounds or computes an amount.
 */

const CONTROL = "h-11 sm:h-9";

interface Option {
  id: string;
  label: string;
}

const REGISTRATION_CHOICES: { value: "regular" | "composition" | "unregistered"; label: string; help: string }[] = [
  {
    value: "regular",
    label: "Regular",
    help: "Tax invoices show CGST, SGST or IGST. A GSTIN is needed before any invoice can carry tax.",
  },
  {
    value: "composition",
    label: "Composition",
    help: "Invoices stay plain (no tax is worked out). Composition tax and returns are not built.",
  },
  { value: "unregistered", label: "Unregistered", help: "Invoices stay plain (no tax is worked out)." },
];

function StateSelect({
  id,
  value,
  onChange,
  emptyLabel,
  hint,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  emptyLabel: string;
  hint?: string;
}) {
  return (
    <Field id={id} label="State" hint={hint}>
      <Select
        id={id}
        className={CONTROL}
        value={value}
        aria-describedby={hint ? `${id}-hint` : undefined}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{emptyLabel}</option>
        {GST_STATES.map((s) => (
          <option key={s.code} value={s.code}>
            {s.code} {s.name}
          </option>
        ))}
      </Select>
    </Field>
  );
}

/** What is wrong with a GSTIN typed beside a state, in words (never a colour), or `null`. */
function gstinProblem(gstin: string, state: string): string | null {
  const checked = checkGstin(gstin, state);
  return checked.ok ? null : GSTIN_PROBLEM_TEXT[checked.problem];
}

// ---------------------------------------------------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------------------------------------------------

/** The company's GST registration: type, GSTIN (optional) and state. Needs `company.update`. */
export function RegistrationForm({
  companyId,
  current,
}: {
  companyId: string;
  current: { type: "regular" | "composition" | "unregistered"; gstin: string; state: string };
}) {
  const uid = useId();
  const [type, setType] = useState(current.type);
  const [gstin, setGstin] = useState(current.gstin);
  const [state, setState] = useState(current.state);
  const [result, setResult] = useState<FormState>(INITIAL_FORM);
  const [pending, startTransition] = useTransition();

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const typed = gstin.trim();
    const problem = gstinProblem(typed, state);
    if (problem) {
      setResult({ error: problem });
      return;
    }
    if (type === "regular" && typed === "") {
      setResult({ error: "A Regular registration needs a GSTIN before any invoice can carry tax." });
      return;
    }
    setResult(INITIAL_FORM);
    startTransition(async () => {
      setResult(await setRegistrationAction(companyId, { type, gstin: typed, state }));
    });
  }

  const touch = () => setResult(INITIAL_FORM);
  return (
    <form onSubmit={onSubmit} noValidate aria-label="GST registration" className="space-y-4">
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Registration type</legend>
        <div className="grid gap-2 sm:grid-cols-3">
          {REGISTRATION_CHOICES.map((choice) => (
            <label
              key={choice.value}
              className="bg-card has-[:checked]:border-primary flex min-h-11 cursor-pointer items-start gap-2.5 rounded-lg border p-3 text-sm"
            >
              <input
                type="radio"
                name={`${uid}-type`}
                value={choice.value}
                checked={type === choice.value}
                className="mt-0.5 size-4"
                onChange={() => {
                  setType(choice.value);
                  touch();
                }}
              />
              <span className="space-y-0.5">
                <span className="block font-medium">{choice.label}</span>
                <span className="text-muted-foreground block text-xs">{choice.help}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="grid items-start gap-3 sm:grid-cols-2">
        <Field
          id={`${uid}-gstin`}
          label="GSTIN"
          hint="15 characters, for example 27AAAAA0000A1Z5. Only the shape and the state digits are checked, not the check digit, and the number is never looked up."
        >
          <Input
            id={`${uid}-gstin`}
            className={CONTROL}
            value={gstin}
            maxLength={15}
            autoComplete="off"
            spellCheck={false}
            aria-describedby={`${uid}-gstin-hint`}
            onChange={(event) => {
              setGstin(event.target.value.toUpperCase());
              touch();
            }}
          />
        </Field>
        <StateSelect
          id={`${uid}-state`}
          value={state}
          onChange={(v) => {
            setState(v);
            touch();
          }}
          emptyLabel="Choose the state"
          hint="The state the company is registered in. The first two digits of the GSTIN must be its code."
        />
      </div>
      <FormMessages state={result} />
      <Button type="submit" disabled={pending} className={CONTROL}>
        {pending ? "Saving…" : "Save registration"}
      </Button>
    </form>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// The six ledgers
// ---------------------------------------------------------------------------------------------------------------------

function LedgerPick({
  id,
  label,
  value,
  options,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  options: readonly Option[];
  onChange: (value: string) => void;
}) {
  return (
    <Field id={id} label={label}>
      <Select id={id} className={CONTROL} value={value} onChange={(event) => onChange(event.target.value)}>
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

type LedgerValues = {
  outputCgstId: string;
  outputSgstId: string;
  outputIgstId: string;
  inputCgstId: string;
  inputSgstId: string;
  inputIgstId: string;
};

/** Choose six existing ledgers: three output ones (liability class) and three input ones (asset class). Needs `company.update`. */
export function ChooseGstLedgersForm({
  companyId,
  liabilityLedgers,
  assetLedgers,
  current,
}: {
  companyId: string;
  liabilityLedgers: readonly Option[];
  assetLedgers: readonly Option[];
  current: LedgerValues;
}) {
  const uid = useId();
  const [values, setValues] = useState<LedgerValues>(current);
  const [result, setResult] = useState<FormState>(INITIAL_FORM);
  const [pending, startTransition] = useTransition();
  const set = (key: keyof LedgerValues) => (value: string) => {
    setValues((v) => ({ ...v, [key]: value }));
    setResult(INITIAL_FORM);
  };

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const picked = Object.values(values);
    if (picked.some((v) => v === "")) {
      setResult({ error: "Choose all six ledgers from the lists." });
      return;
    }
    if (new Set(picked).size !== picked.length) {
      setResult({ error: KG_MESSAGES.kg_invalid_gst_ledger });
      return;
    }
    setResult(INITIAL_FORM);
    startTransition(async () => {
      setResult(await setGstLedgersAction(companyId, values));
    });
  }

  return (
    <form onSubmit={onSubmit} noValidate aria-label="Choose the GST ledgers" className="space-y-3">
      <div className="grid items-start gap-3 lg:grid-cols-3">
        <LedgerPick
          id={`${uid}-oc`}
          label="Output CGST ledger"
          value={values.outputCgstId}
          options={liabilityLedgers}
          onChange={set("outputCgstId")}
        />
        <LedgerPick
          id={`${uid}-os`}
          label="Output SGST ledger"
          value={values.outputSgstId}
          options={liabilityLedgers}
          onChange={set("outputSgstId")}
        />
        <LedgerPick
          id={`${uid}-oi`}
          label="Output IGST ledger"
          value={values.outputIgstId}
          options={liabilityLedgers}
          onChange={set("outputIgstId")}
        />
        <LedgerPick
          id={`${uid}-ic`}
          label="Input CGST ledger"
          value={values.inputCgstId}
          options={assetLedgers}
          onChange={set("inputCgstId")}
        />
        <LedgerPick
          id={`${uid}-is`}
          label="Input SGST ledger"
          value={values.inputSgstId}
          options={assetLedgers}
          onChange={set("inputSgstId")}
        />
        <LedgerPick
          id={`${uid}-ii`}
          label="Input IGST ledger"
          value={values.inputIgstId}
          options={assetLedgers}
          onChange={set("inputIgstId")}
        />
      </div>
      <FormMessages state={result} />
      <Button type="submit" variant="outline" disabled={pending} className={CONTROL}>
        {pending ? "Saving…" : "Use these ledgers"}
      </Button>
    </form>
  );
}

/** Create the six ledgers in two groups the person picks (a liability group and an asset group) and choose them. */
export function CreateGstLedgersForm({
  companyId,
  liabilityGroups,
  assetGroups,
}: {
  companyId: string;
  liabilityGroups: readonly Option[];
  assetGroups: readonly Option[];
}) {
  const uid = useId();
  const [outputGroup, setOutputGroup] = useState("");
  const [inputGroup, setInputGroup] = useState("");
  const [result, setResult] = useState<FormState>(INITIAL_FORM);
  const [pending, startTransition] = useTransition();

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    if (outputGroup === "" || inputGroup === "") {
      setResult({ error: "Choose a group for the three output ledgers and a group for the three input ledgers." });
      return;
    }
    setResult(INITIAL_FORM);
    startTransition(async () => {
      setResult(await createGstLedgersAction(companyId, { outputGroupId: outputGroup, inputGroupId: inputGroup }));
    });
  }

  return (
    <form onSubmit={onSubmit} noValidate aria-label="Create the GST ledgers" className="space-y-3">
      <div className="grid items-start gap-3 lg:grid-cols-2">
        <LedgerPick
          id={`${uid}-out`}
          label="Group for Output CGST, SGST and IGST"
          value={outputGroup}
          options={liabilityGroups}
          onChange={(v) => {
            setOutputGroup(v);
            setResult(INITIAL_FORM);
          }}
        />
        <LedgerPick
          id={`${uid}-in`}
          label="Group for Input CGST, SGST and IGST"
          value={inputGroup}
          options={assetGroups}
          onChange={(v) => {
            setInputGroup(v);
            setResult(INITIAL_FORM);
          }}
        />
      </div>
      <p className="text-muted-foreground text-xs">
        The output ledgers must go in a liability group (tax you owe), the input ledgers in an asset group (tax you paid
        on purchases). Which group is your company&apos;s choice.
      </p>
      <FormMessages state={result} />
      <Button type="submit" disabled={pending} className={CONTROL}>
        {pending ? "Creating…" : "Create the six ledgers"}
      </Button>
    </form>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Tax rates
// ---------------------------------------------------------------------------------------------------------------------

/** Add a tax rate: a name and a percentage from 0 to 100 with at most three decimals. Nothing is pre-loaded. */
export function AddTaxRateForm({ companyId }: { companyId: string }) {
  const uid = useId();
  const [name, setName] = useState("");
  const [rate, setRate] = useState("");
  const [result, setResult] = useState<FormState>(INITIAL_FORM);
  const [pending, startTransition] = useTransition();

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    if (name.trim() === "" || name.trim().length > 40 || parseRateMilli(rate) === null) {
      setResult({ error: KG_MESSAGES.kg_invalid_tax_rate });
      return;
    }
    setResult(INITIAL_FORM);
    startTransition(async () => {
      const outcome = await createTaxRateAction(companyId, { name: name.trim(), rate: rate.trim() });
      setResult(outcome);
      if (!outcome.error) {
        setName("");
        setRate("");
      }
    });
  }

  return (
    <form onSubmit={onSubmit} noValidate aria-label="Add a tax rate" className="space-y-3">
      <div className="grid items-start gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <Field id={`${uid}-name`} label="Name" hint="For example GST 18% (up to 40 characters).">
          <Input
            id={`${uid}-name`}
            className={CONTROL}
            value={name}
            maxLength={40}
            autoComplete="off"
            aria-describedby={`${uid}-name-hint`}
            onChange={(event) => {
              setName(event.target.value);
              setResult(INITIAL_FORM);
            }}
          />
        </Field>
        <Field id={`${uid}-rate`} label="Rate (%)" hint="0 to 100, up to three decimals.">
          <Input
            id={`${uid}-rate`}
            className={`${CONTROL} text-right tabular-nums`}
            value={rate}
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            aria-describedby={`${uid}-rate-hint`}
            onChange={(event) => {
              setRate(event.target.value);
              setResult(INITIAL_FORM);
            }}
          />
        </Field>
      </div>
      <FormMessages state={result} />
      <Button type="submit" disabled={pending} className={CONTROL}>
        {pending ? "Adding…" : "Add tax rate"}
      </Button>
    </form>
  );
}

/** One tax rate of the list: rename it or switch it off / on. The percentage never changes. */
export function TaxRateRowForm({
  companyId,
  rate,
}: {
  companyId: string;
  rate: { id: string; name: string; ratePercent: string; active: boolean };
}) {
  const uid = useId();
  const [name, setName] = useState(rate.name);
  const [result, setResult] = useState<FormState>(INITIAL_FORM);
  const [pending, startTransition] = useTransition();

  function save(active: boolean) {
    if (pending) return;
    if (name.trim() === "" || name.trim().length > 40) {
      setResult({ error: KG_MESSAGES.kg_invalid_tax_rate });
      return;
    }
    setResult(INITIAL_FORM);
    startTransition(async () => {
      setResult(await updateTaxRateAction(companyId, { id: rate.id, name: name.trim(), active }));
    });
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <label htmlFor={`${uid}-name`} className="block text-xs font-medium">
            Name of the {displayRate(rate.ratePercent)}% rate
          </label>
          <Input
            id={`${uid}-name`}
            className={`${CONTROL} w-56`}
            value={name}
            maxLength={40}
            autoComplete="off"
            onChange={(event) => {
              setName(event.target.value);
              setResult(INITIAL_FORM);
            }}
          />
        </div>
        <Button
          type="button"
          variant="outline"
          disabled={pending || name.trim() === rate.name}
          className={CONTROL}
          aria-label={`Rename the ${displayRate(rate.ratePercent)}% rate`}
          onClick={() => save(rate.active)}
        >
          Rename
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={pending}
          className={CONTROL}
          aria-label={`${rate.active ? "Deactivate" : "Re-activate"} the ${displayRate(rate.ratePercent)}% rate`}
          onClick={() => save(!rate.active)}
        >
          {rate.active ? "Deactivate" : "Re-activate"}
        </Button>
      </div>
      <FormMessages state={result} />
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// A party's and an item's GST details
// ---------------------------------------------------------------------------------------------------------------------

/** The optional GSTIN and state of ONE party. Needs `accounts.manage`. A party with no state counts as being in the company's state. */
export function PartyTaxForm({
  companyId,
  ledgerId,
  current,
  companyState,
}: {
  companyId: string;
  ledgerId: string;
  current: { gstin: string; state: string };
  companyState: string | null;
}) {
  const uid = useId();
  const [gstin, setGstin] = useState(current.gstin);
  const [state, setState] = useState(current.state);
  const [result, setResult] = useState<FormState>(INITIAL_FORM);
  const [pending, startTransition] = useTransition();

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const problem = gstinProblem(gstin, state);
    if (problem) {
      setResult({ error: problem });
      return;
    }
    setResult(INITIAL_FORM);
    startTransition(async () => {
      setResult(await setPartyTaxAction(companyId, { ledgerId, gstin: gstin.trim(), state }));
    });
  }

  const companyStateName = companyState ? GST_STATES.find((s) => s.code === companyState) : undefined;
  return (
    <form onSubmit={onSubmit} noValidate aria-label="GST details of this party" className="space-y-3">
      <div className="grid items-start gap-3 sm:grid-cols-2">
        <Field
          id={`${uid}-gstin`}
          label="GSTIN (optional)"
          hint="Leave empty for a party without one: it is treated as unregistered."
        >
          <Input
            id={`${uid}-gstin`}
            className={CONTROL}
            value={gstin}
            maxLength={15}
            autoComplete="off"
            spellCheck={false}
            aria-describedby={`${uid}-gstin-hint`}
            onChange={(event) => {
              setGstin(event.target.value.toUpperCase());
              setResult(INITIAL_FORM);
            }}
          />
        </Field>
        <StateSelect
          id={`${uid}-state`}
          value={state}
          onChange={(v) => {
            setState(v);
            setResult(INITIAL_FORM);
          }}
          emptyLabel={companyStateName ? `Same as the company (${companyStateName.name})` : "Not set"}
          hint="Decides the place of supply on a new invoice: the same state as the company is CGST + SGST, another state is IGST."
        />
      </div>
      <FormMessages state={result} />
      <Button type="submit" variant="outline" disabled={pending} className={CONTROL}>
        {pending ? "Saving…" : "Save GST details"}
      </Button>
    </form>
  );
}

/** The optional HSN/SAC and default tax rate of ONE item. Needs `accounts.manage`. Both are only suggestions for a new invoice line. */
export function ItemTaxForm({
  companyId,
  itemId,
  current,
  rates,
}: {
  companyId: string;
  itemId: string;
  current: { hsn: string; rateId: string };
  rates: readonly { id: string; name: string; ratePercent: string; active: boolean }[];
}) {
  const uid = useId();
  const [hsn, setHsn] = useState(current.hsn);
  const [rateId, setRateId] = useState(current.rateId);
  const [result, setResult] = useState<FormState>(INITIAL_FORM);
  const [pending, startTransition] = useTransition();

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    if (hsn !== "" && !/^(\d{4}|\d{6}|\d{8})$/.test(hsn)) {
      setResult({ error: KG_MESSAGES.kg_invalid_hsn });
      return;
    }
    setResult(INITIAL_FORM);
    startTransition(async () => {
      setResult(await setItemTaxAction(companyId, { itemId, hsn, rateId }));
    });
  }

  return (
    <form onSubmit={onSubmit} noValidate aria-label="GST details of this item" className="space-y-3">
      <div className="grid items-start gap-3 sm:grid-cols-2">
        <Field
          id={`${uid}-hsn`}
          label="HSN or SAC (optional)"
          hint="4, 6 or 8 digits. It is copied to an invoice line when the line has none of its own."
        >
          <Input
            id={`${uid}-hsn`}
            className={`${CONTROL} tabular-nums`}
            value={hsn}
            maxLength={8}
            inputMode="numeric"
            autoComplete="off"
            spellCheck={false}
            aria-describedby={`${uid}-hsn-hint`}
            onChange={(event) => {
              setHsn(event.target.value.replace(/\D/g, ""));
              setResult(INITIAL_FORM);
            }}
          />
        </Field>
        <Field
          id={`${uid}-rate`}
          label="Default tax rate (optional)"
          hint="Only a suggestion when the item is picked on an invoice line: a line without a rate is not taxed."
        >
          <Select
            id={`${uid}-rate`}
            className={CONTROL}
            value={rateId}
            aria-describedby={`${uid}-rate-hint`}
            onChange={(event) => {
              setRateId(event.target.value);
              setResult(INITIAL_FORM);
            }}
          >
            <option value="">None</option>
            {rates.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} ({displayRate(r.ratePercent)}%){r.active ? "" : " - inactive"}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <FormMessages state={result} />
      <Button type="submit" variant="outline" disabled={pending} className={CONTROL}>
        {pending ? "Saving…" : "Save GST details"}
      </Button>
    </form>
  );
}
