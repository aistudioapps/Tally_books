"use client";

import { useActionState, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { Field, FormMessages, INITIAL_FORM } from "../../_components/form-ui";
import { setPolicyAction } from "./actions";

/** What a form needs to draw one two-option setting (plain data from the policy catalogue; nothing here decides a rule). */
export interface PolicyChoiceProps {
  policyKey: string;
  title: string;
  question: string;
  /** "Not active yet: ..." for a setting nothing reads yet; `null` for the active one. */
  inactiveNote: string | null;
  options: readonly { value: string; label: string; summary: string; isDefault: boolean }[];
  /** The stored value. */
  current: string;
  notVerifiedNote: string;
}

function OptionBadges({
  isDefault,
  notVerifiedNote,
  id,
}: {
  isDefault: boolean;
  notVerifiedNote: string;
  id?: string;
}) {
  return isDefault ? (
    <Badge variant="success">Default</Badge>
  ) : (
    <Badge variant="warning" id={id}>
      {notVerifiedNote}
    </Badge>
  );
}

/**
 * One setting with two options as a radio group and its own Save button (D-061). `lockedReason` (the year-end treatment
 * once a year is locked) turns the radios off and explains why: the database refuses the change as well, so this is
 * explanation, not the control.
 */
export function PolicyChoiceForm({
  companyId,
  policy,
  lockedReason,
}: {
  companyId: string;
  policy: PolicyChoiceProps;
  lockedReason: string | null;
}) {
  const [state, action, pending] = useActionState(setPolicyAction.bind(null, companyId), INITIAL_FORM);
  const [selected, setSelected] = useState(policy.current);
  const base = `policy-${policy.policyKey}`;
  const locked = lockedReason !== null;
  return (
    <form action={action} className="space-y-3" noValidate>
      <input type="hidden" name="key" value={policy.policyKey} />
      <fieldset className="space-y-3">
        <legend className="text-sm font-semibold">{policy.title}</legend>
        <p className="text-muted-foreground -mt-1 text-[13px]">{policy.question}</p>
        {policy.inactiveNote ? (
          <div>
            <Badge variant="neutral">{policy.inactiveNote}</Badge>
          </div>
        ) : null}
        <div className="grid gap-3 lg:grid-cols-2">
          {policy.options.map((option) => {
            const id = `${base}-${option.value}`;
            return (
              <label
                key={option.value}
                htmlFor={id}
                className={cn(
                  "bg-card flex items-start gap-3 rounded-lg border p-3",
                  "has-[:checked]:border-primary has-[:checked]:bg-primary/5",
                  locked ? "cursor-default" : "cursor-pointer",
                )}
              >
                <input
                  type="radio"
                  id={id}
                  name="value"
                  value={option.value}
                  checked={selected === option.value}
                  onChange={() => setSelected(option.value)}
                  disabled={locked}
                  aria-labelledby={`${id}-label`}
                  aria-describedby={`${id}-summary${option.isDefault ? "" : ` ${id}-note`}`}
                  className="accent-primary mt-0.5 size-4 shrink-0"
                />
                <span className="min-w-0 space-y-1.5">
                  <span className="flex flex-wrap items-center gap-2">
                    <span id={`${id}-label`} className="text-sm font-medium">
                      {option.label}
                    </span>
                    <OptionBadges
                      isDefault={option.isDefault}
                      notVerifiedNote={policy.notVerifiedNote}
                      id={`${id}-note`}
                    />
                  </span>
                  <span id={`${id}-summary`} className="text-muted-foreground block text-[13px] leading-5">
                    {option.summary}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
      {locked ? (
        <p className="text-muted-foreground text-[13px]" id={`${base}-locked`}>
          {lockedReason}
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="submit"
            variant="outline"
            disabled={pending || selected === policy.current}
            className="h-11 sm:h-9"
          >
            {pending ? "Saving…" : `Save ${policy.title.toLowerCase()}`}
          </Button>
        </div>
      )}
      <FormMessages state={state} />
    </form>
  );
}

/** The retention period: a whole number of years, at least the minimum. A recorded value; nothing is deleted. */
export function RetentionForm({
  companyId,
  current,
  min,
  max,
  sentence,
}: {
  companyId: string;
  current: number;
  min: number;
  max: number;
  sentence: string;
}) {
  const [state, action, pending] = useActionState(setPolicyAction.bind(null, companyId), INITIAL_FORM);
  const [years, setYears] = useState(String(current));
  return (
    <form action={action} className="space-y-3" noValidate>
      <input type="hidden" name="key" value="retention_years" />
      <div className="space-y-1">
        <h3 className="text-sm font-semibold">Retention period</h3>
        <p id="retention-sentence" className="text-muted-foreground max-w-3xl text-[13px] leading-5">
          {sentence}
        </p>
      </div>
      <div className="max-w-56">
        <Field id="retention-years" label={`Keep records for (years, ${min} or more)`}>
          <Input
            id="retention-years"
            name="value"
            type="number"
            inputMode="numeric"
            min={min}
            max={max}
            step={1}
            value={years}
            onChange={(event) => setYears(event.target.value)}
            aria-describedby="retention-sentence"
            required
          />
        </Field>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="outline" disabled={pending || years === String(current)} className="h-11 sm:h-9">
          {pending ? "Saving…" : "Save retention period"}
        </Button>
      </div>
      <FormMessages state={state} />
    </form>
  );
}
