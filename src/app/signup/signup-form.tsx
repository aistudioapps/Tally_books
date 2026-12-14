"use client";

import { useActionState } from "react";
import { errorAttributes, FieldError } from "@/app/auth/form-parts";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { signUpAction, type SignUpState } from "./actions";

const INITIAL: SignUpState = { errors: {}, message: null, values: { email: "", fullName: "" } };

export function SignUpForm() {
  const [state, formAction, pending] = useActionState(signUpAction, INITIAL);
  const { errors } = state;
  return (
    <form action={formAction} className="space-y-4" noValidate>
      <Field id="email" label="E-mail address">
        <Input
          id="email"
          name="email"
          type="email"
          autoComplete="email"
          required
          defaultValue={state.values.email}
          className="h-11 sm:h-10"
          {...errorAttributes("email", errors.email)}
        />
        <FieldError id="email" message={errors.email} />
      </Field>
      <Field id="fullName" label="Full name">
        <Input
          id="fullName"
          name="fullName"
          type="text"
          autoComplete="name"
          required
          maxLength={120}
          defaultValue={state.values.fullName}
          className="h-11 sm:h-10"
          {...errorAttributes("fullName", errors.fullName)}
        />
        <FieldError id="fullName" message={errors.fullName} />
      </Field>
      <Field id="password" label="Password" hint="At least 12 characters.">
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
      <Field id="confirm" label="Confirm password">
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
        {pending ? "Creating account…" : "Create account"}
      </Button>
    </form>
  );
}
