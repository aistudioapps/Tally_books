"use client";

import { useActionState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { createAccountAction, type CreateAccountState } from "./actions";
import { TemporaryPasswordPanel } from "./temporary-password-panel";

const INITIAL: CreateAccountState = { error: null, created: null };
const CONTROL = "h-11 sm:h-10";

export function CreateAccountForm() {
  const [state, action, pending] = useActionState(createAccountAction, INITIAL);
  return (
    <div className="space-y-4">
      <form
        action={action}
        className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end"
        noValidate
      >
        <Field id="newEmail" label="E-mail address">
          <Input
            id="newEmail"
            name="email"
            type="email"
            required
            maxLength={254}
            autoComplete="off"
            className={CONTROL}
          />
        </Field>
        <Field id="newFullName" label="Full name">
          <Input id="newFullName" name="fullName" required maxLength={120} autoComplete="off" className={CONTROL} />
        </Field>
        <Button type="submit" size="lg" className="h-11 sm:h-10" disabled={pending}>
          {pending ? "Creating…" : "Create account"}
        </Button>
      </form>
      {state.error ? (
        <Alert variant="error" role="alert">
          {state.error}
        </Alert>
      ) : null}
      {state.created ? (
        <TemporaryPasswordPanel
          heading={`Account created for ${state.created.fullName} (${state.created.email}).`}
          password={state.created.temporaryPassword}
        />
      ) : null}
    </div>
  );
}
