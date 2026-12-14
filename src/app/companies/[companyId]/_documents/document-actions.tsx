"use client";

import { useId, useRef, useState, useTransition, type FormEvent } from "react";
import {
  CANCEL_REASON_MIN_LENGTH,
  DOCUMENT_CONVERT_NOUN,
  DOCUMENT_KIND_LABELS,
  MAX_REASON_LENGTH,
  reasonProblem,
  type DocumentAction,
  type DocumentKind,
} from "@/components/documents/document-pure";
import { Button } from "@/components/ui/button";
import { Input, controlClass } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { Field, FormMessages } from "../../_components/form-ui";
import { convertDocumentAction, reviseDocumentAction, setDocumentStatusAction } from "./actions";
import { INITIAL_DOCUMENT_STATE, type DocumentActionState } from "./document-model";

/*
 * The actions on an issued document's page. Each is bound to the page's company (a selection hint, re-verified by the
 * database, TIR-003) and to the document the person opened (a TARGET, resolved inside the verified company). Hiding a button is
 * convenience: every action re-checks its permission on the server and in the database, and the database refuses a change the
 * document's state does not allow. None of them posts anything or changes stock: a document is not an accounting entry.
 */

type Status = "accepted" | "rejected" | "expired" | "confirmed" | "cancelled";

/**
 * Accept, reject, expire (a quotation), confirm or cancel (an order). Which buttons appear comes from the server
 * (`availableActions`); a reason is optional except for a cancellation, which needs at least `CANCEL_REASON_MIN_LENGTH`
 * characters (kept with the document for the audit trail).
 */
export function DocumentStatusPanel({
  companyId,
  kind,
  documentId,
  actions,
}: {
  companyId: string;
  kind: DocumentKind;
  documentId: string;
  actions: readonly DocumentAction[];
}) {
  const uid = useId();
  const [reason, setReason] = useState("");
  const [state, setState] = useState<DocumentActionState>(INITIAL_DOCUMENT_STATE);
  const [pending, startTransition] = useTransition();
  const noun = DOCUMENT_KIND_LABELS[kind].toLowerCase();
  const can = (a: DocumentAction) => actions.includes(a);
  const quote = kind === "quotation";

  function send(status: Status) {
    if (pending) return;
    const problem = reasonProblem(status, reason);
    if (problem) {
      setState({ error: problem });
      return;
    }
    setState(INITIAL_DOCUMENT_STATE);
    startTransition(async () => {
      setState(await setDocumentStatusAction(companyId, kind, documentId, { status, reason }));
    });
  }

  if (!(can("accept") || can("reject") || can("expire") || can("confirm") || can("cancel"))) return null;

  return (
    <div className="space-y-3">
      <div>
        <h3 className="text-sm font-semibold">{quote ? "Record the customer's answer" : `Move this ${noun} along`}</h3>
        <p className="text-muted-foreground mt-0.5 text-sm">
          {quote
            ? "This only records what happened to the quotation; it changes nothing in your books."
            : "This only records the state of the order; it changes nothing in your books or your stock."}
        </p>
      </div>
      <Field
        id={`${uid}-reason`}
        label="Reason"
        hint={
          can("cancel")
            ? `Optional, except to cancel: at least ${CANCEL_REASON_MIN_LENGTH} characters. It is kept with the document for the audit trail.`
            : `Optional, up to ${MAX_REASON_LENGTH} characters. It is kept with the document for the audit trail.`
        }
      >
        <Input
          id={`${uid}-reason`}
          className="h-11 sm:h-9"
          maxLength={MAX_REASON_LENGTH}
          autoComplete="off"
          value={reason}
          aria-describedby={`${uid}-reason-hint`}
          onChange={(event) => setReason(event.target.value)}
        />
      </Field>
      <FormMessages state={state} />
      <div className="flex flex-wrap items-center gap-2">
        {can("accept") ? (
          <Button type="button" disabled={pending} className="h-11 sm:h-9" onClick={() => send("accepted")}>
            Mark as accepted
          </Button>
        ) : null}
        {can("reject") ? (
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            className="h-11 sm:h-9"
            onClick={() => send("rejected")}
          >
            Mark as rejected
          </Button>
        ) : null}
        {can("expire") ? (
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            className="h-11 sm:h-9"
            onClick={() => send("expired")}
          >
            Mark as expired
          </Button>
        ) : null}
        {can("confirm") ? (
          <Button type="button" disabled={pending} className="h-11 sm:h-9" onClick={() => send("confirmed")}>
            Confirm this {noun}
          </Button>
        ) : null}
        {can("cancel") ? (
          <Button
            type="button"
            variant="destructive"
            disabled={pending}
            className="h-11 sm:h-9"
            onClick={() => send("cancelled")}
          >
            Cancel this {noun}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** "Revise": a new draft that carries the lines of this issued document, linked to it; the original is kept unchanged. */
export function DocumentReviseButton({
  companyId,
  kind,
  documentId,
}: {
  companyId: string;
  kind: DocumentKind;
  documentId: string;
}) {
  const [state, setState] = useState<DocumentActionState>(INITIAL_DOCUMENT_STATE);
  const [pending, startTransition] = useTransition();
  const noun = DOCUMENT_KIND_LABELS[kind].toLowerCase();

  function revise(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setState(INITIAL_DOCUMENT_STATE);
    startTransition(async () => {
      setState(await reviseDocumentAction(companyId, kind, documentId));
    });
  }

  return (
    <form onSubmit={revise} className="space-y-3">
      <div>
        <h3 className="text-sm font-semibold">Revise this {noun}</h3>
        <p className="text-muted-foreground mt-0.5 text-sm">
          An issued {noun} is never edited. Revising creates a new draft with the same lines, linked to this one; when
          you issue the revision it gets its own number and this one is marked superseded. This one is kept as it is.
        </p>
      </div>
      <FormMessages state={state} />
      <Button type="submit" variant="outline" disabled={pending} className="h-11 sm:h-9">
        {pending ? "Creating…" : `Create a revision of this ${noun}`}
      </Button>
    </form>
  );
}

/**
 * "Create a sales invoice draft" or "Create a purchase bill draft": the invoice engine's own draft, filled from this document
 * (party, lines, quantities, rates, tax rates and HSN/SAC codes, place of supply, notes) and dated today. The lines of a
 * document have no ledger, so the person picks the ONE ledger the new lines are posted to (an income ledger for a sale, an
 * expense or asset ledger for a purchase: no class is imposed). No stock is reserved or checked here; the invoice's own checks
 * apply when it is posted. Nothing reaches your books until that draft is posted.
 */
export function DocumentConvertForm({
  companyId,
  kind,
  documentId,
  ledgers,
  again,
}: {
  companyId: string;
  kind: DocumentKind;
  documentId: string;
  ledgers: readonly { id: string; name: string; path: string }[];
  /** The first draft created from this document was discarded: this creates another. */
  again: boolean;
}) {
  const uid = useId();
  const noun = DOCUMENT_CONVERT_NOUN[kind];
  const idempotencyKey = useRef<string | null>(null);
  const [ledgerId, setLedgerId] = useState("");
  const [state, setState] = useState<DocumentActionState>(INITIAL_DOCUMENT_STATE);
  const [pending, startTransition] = useTransition();

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    if (ledgerId === "") {
      setState({ error: "Choose the ledger that the lines of the new " + noun + " are posted to." });
      return;
    }
    setState(INITIAL_DOCUMENT_STATE);
    // One key per form instance: a double click cannot create two drafts.
    idempotencyKey.current ??= globalThis.crypto.randomUUID();
    startTransition(async () => {
      setState(
        await convertDocumentAction(companyId, kind, documentId, { ledgerId, idempotencyKey: idempotencyKey.current }),
      );
    });
  }

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-3">
      <div>
        <h3 className="text-sm font-semibold">{again ? `Create another ${noun} draft` : `Create a ${noun} draft`}</h3>
        <p className="text-muted-foreground mt-0.5 text-sm">
          {again
            ? `The earlier ${noun} draft was discarded, so a new one can be created. `
            : `A draft ${noun} is made from this document's lines. `}
          It is only a draft: nothing is posted and no stock is reserved or checked until you review it and post it.
        </p>
      </div>
      <Field
        id={`${uid}-ledger`}
        label={`Ledger for the lines of the ${noun}`}
        hint="The one ledger the new lines are posted to. You can change it on the draft."
      >
        <select
          id={`${uid}-ledger`}
          value={ledgerId}
          aria-describedby={`${uid}-ledger-hint`}
          className={cn(controlClass, "h-11 sm:h-9")}
          onChange={(event) => {
            setLedgerId(event.target.value);
            if (state.error || state.message) setState(INITIAL_DOCUMENT_STATE);
          }}
        >
          <option value="">Choose a ledger</option>
          {ledgers.map((l) => (
            <option key={l.id} value={l.id}>
              {l.name} ({l.path})
            </option>
          ))}
        </select>
      </Field>
      <FormMessages state={state} />
      <Button type="submit" disabled={pending} className="h-11 sm:h-9">
        {pending ? "Creating…" : `Create ${noun} draft`}
      </Button>
    </form>
  );
}
