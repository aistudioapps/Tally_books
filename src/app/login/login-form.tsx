"use client";

import Link from "next/link";
import { useActionState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { signInAction, type LoginState } from "./actions";

const INITIAL: LoginState = { error: null };

export function LoginForm({ next, showForgotPassword = false }: { next: string; showForgotPassword?: boolean }) {
  const [state, formAction, pending] = useActionState(signInAction, INITIAL);
  return (
    <form action={formAction} className="space-y-4" noValidate>
      <input type="hidden" name="next" value={next} />
      <Field id="email" label="E-mail address">
        <Input id="email" name="email" type="email" autoComplete="username" required className="h-11 sm:h-10" />
      </Field>
      <Field id="password" label="Password">
        <Input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          className="h-11 sm:h-10"
        />
      </Field>
      {showForgotPassword ? (
        <p className="text-[13px]">
          <Link href="/forgot-password" className="text-primary font-medium underline underline-offset-2">
            Forgot your password?
          </Link>
        </p>
      ) : null}
      {state.error ? (
        <Alert variant="error" role="alert">
          {state.error}
        </Alert>
      ) : null}
      <Button type="submit" size="lg" className="h-11 w-full sm:h-10" disabled={pending}>
        {pending ? "Signing in…" : "Sign in"}
      </Button>
    </form>
  );
}
