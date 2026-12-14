"use client";

import { useActionState, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { issueTemporaryPasswordAction, type ResetPasswordState } from "./actions";
import { TemporaryPasswordPanel } from "./temporary-password-panel";

const INITIAL: ResetPasswordState = { error: null, issued: null };

/**
 * Per-row "Issue new temporary password" with an explicit confirm step: it replaces the person's password at once, so
 * it is never a single click. The target id is a hidden field (a browser-supplied Auth user id: the server requires it
 * to be a UUID found in the Auth server's own list, TIR-062).
 */
export function ResetPasswordControl({ targetId, label }: { targetId: string; label: string }) {
  const [confirming, setConfirming] = useState(false);
  const [state, action, pending] = useActionState(issueTemporaryPasswordAction, INITIAL);

  if (state.issued) {
    return (
      <TemporaryPasswordPanel
        heading={`New temporary password for ${state.issued.email ?? "this account"}.`}
        password={state.issued.temporaryPassword}
      />
    );
  }

  if (!confirming) {
    return (
      <div className="space-y-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-11 sm:h-8"
          aria-label={`Issue new temporary password for ${label}`}
          onClick={() => setConfirming(true)}
        >
          Issue new temporary password
        </Button>
        {state.error ? (
          <Alert variant="error" role="alert">
            {state.error}
          </Alert>
        ) : null}
      </div>
    );
  }

  return (
    <form action={action} className="space-y-2" aria-label={`Confirm new temporary password for ${label}`}>
      <input type="hidden" name="targetId" value={targetId} />
      <p className="text-[13px] leading-5">
        Replace the password of <strong>{label}</strong>? Their current password stops working and they must choose a
        new one at the next sign-in.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="destructive" size="sm" className="h-11 sm:h-8" disabled={pending}>
          {pending ? "Issuing…" : "Confirm: issue new password"}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-11 sm:h-8"
          disabled={pending}
          onClick={() => setConfirming(false)}
        >
          Cancel
        </Button>
      </div>
      {state.error ? (
        <Alert variant="error" role="alert">
          {state.error}
        </Alert>
      ) : null}
    </form>
  );
}
