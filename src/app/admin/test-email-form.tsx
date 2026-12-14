"use client";

import { useActionState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { sendTestEmailAction, type TestEmailState } from "./actions";

const INITIAL: TestEmailState = { ok: null, message: null };

/** One button: no field, because the recipient is always the signed-in administrator's own address. */
export function TestEmailForm({ address }: { address: string | null }) {
  const [state, action, pending] = useActionState(sendTestEmailAction, INITIAL);
  return (
    <form action={action} className="space-y-3">
      <Button type="submit" variant="outline" className="h-11 sm:h-9" disabled={pending || address === null}>
        {pending ? "Sending…" : "Send test e-mail to me"}
      </Button>
      {address ? <p className="text-muted-foreground text-xs">It is sent to {address}.</p> : null}
      {state.message ? (
        state.ok ? (
          <Alert variant="success" role="status">
            {state.message}
          </Alert>
        ) : (
          <Alert variant="error" role="alert">
            {state.message}
          </Alert>
        )
      ) : null}
    </form>
  );
}
