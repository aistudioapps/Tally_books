"use client";

import { useActionState } from "react";
import { errorAttributes, FieldError } from "@/app/auth/form-parts";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { forgotPasswordAction, type ForgotPasswordState } from "./actions";

const INITIAL: ForgotPasswordState = { error: null, email: "" };

export function ForgotPasswordForm() {
  const [state, formAction, pending] = useActionState(forgotPasswordAction, INITIAL);
  return (
    <form action={formAction} className="space-y-4" noValidate>
      <Field id="email" label="E-mail address">
        <Input
          id="email"
          name="email"
          type="email"
          autoComplete="email"
          required
          defaultValue={state.email}
          className="h-11 sm:h-10"
          {...errorAttributes("email", state.error ?? undefined)}
        />
        <FieldError id="email" message={state.error ?? undefined} />
      </Field>
      <Button type="submit" size="lg" className="h-11 w-full sm:h-10" disabled={pending}>
        {pending ? "Sending…" : "Send reset link"}
      </Button>
    </form>
  );
}
