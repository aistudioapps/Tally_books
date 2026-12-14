"use client";

import Link from "next/link";
import { useActionState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { changePasswordAction, type PasswordState } from "./actions";

const INITIAL: PasswordState = { error: null, message: null, continueTo: null };
const CONTROL = "h-11 sm:h-10";

export function PasswordForm({ next, forced }: { next: string; forced: boolean }) {
  const [state, formAction, pending] = useActionState(changePasswordAction, INITIAL);

  if (state.message !== null) {
    return (
      <div className="space-y-4">
        <Alert variant="success" role="status">
          {state.message}
        </Alert>
        <Link
          href={state.continueTo ?? "/companies"}
          className={buttonVariants({ className: "h-11 w-full sm:h-9", size: "lg" })}
        >
          Continue
        </Link>
      </div>
    );
  }

  return (
    <form action={formAction} className="space-y-4" noValidate>
      <input type="hidden" name="next" value={next} />
      <Field
        id="currentPassword"
        label={forced ? "Temporary password" : "Current password"}
        hint={forced ? "The temporary password your administrator gave you." : undefined}
      >
        <Input
          id="currentPassword"
          name="currentPassword"
          type="password"
          autoComplete="current-password"
          required
          maxLength={256}
          aria-describedby={forced ? "currentPassword-hint" : undefined}
          className={CONTROL}
        />
      </Field>
      <Field id="newPassword" label="New password" hint="12 to 256 characters. Use something only you know.">
        <Input
          id="newPassword"
          name="newPassword"
          type="password"
          autoComplete="new-password"
          required
          minLength={12}
          maxLength={256}
          aria-describedby="newPassword-hint"
          className={CONTROL}
        />
      </Field>
      <Field id="confirmPassword" label="Confirm new password">
        <Input
          id="confirmPassword"
          name="confirmPassword"
          type="password"
          autoComplete="new-password"
          required
          minLength={12}
          maxLength={256}
          className={CONTROL}
        />
      </Field>
      {state.error ? (
        <Alert variant="error" role="alert">
          {state.error}
        </Alert>
      ) : null}
      <Button type="submit" size="lg" className="h-11 w-full sm:h-10" disabled={pending}>
        {pending ? "Changing…" : "Change password"}
      </Button>
    </form>
  );
}
