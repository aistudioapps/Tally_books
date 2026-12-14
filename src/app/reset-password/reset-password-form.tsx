"use client";

import { useActionState } from "react";
import { errorAttributes, FieldError } from "@/app/auth/form-parts";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { resetPasswordAction, type ResetPasswordState } from "./actions";

const INITIAL: ResetPasswordState = { errors: {}, message: null };

export function ResetPasswordForm() {
  const [state, formAction, pending] = useActionState(resetPasswordAction, INITIAL);
  const { errors } = state;
  return (
    <form action={formAction} className="space-y-4" noValidate>
      <Field id="password" label="New password" hint="At least 12 characters.">
        <Input
          id="password"
          name="password"
          type="password"
          autoComplete="new-password"
          required
          minLength={12}
          maxLength={256}
          className="h-11 sm:h-10"
          {...errorAttributes("password", errors.password)}
        />
        <FieldError id="password" message={errors.password} />
      </Field>
      <Field id="confirm" label="Confirm new password">
        <Input
          id="confirm"
          name="confirm"
          type="password"
          autoComplete="new-password"
          required
          maxLength={256}
          className="h-11 sm:h-10"
          {...errorAttributes("confirm", errors.confirm)}
        />
        <FieldError id="confirm" message={errors.confirm} />
      </Field>
      {state.message ? (
        <Alert variant="error" role="alert">
          {state.message}
        </Alert>
      ) : null}
      <Button type="submit" size="lg" className="h-11 w-full sm:h-10" disabled={pending}>
        {pending ? "Saving…" : "Save new password"}
      </Button>
    </form>
  );
}
