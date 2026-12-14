"use server";

import { revalidatePath } from "next/cache";
import { notFound, redirect } from "next/navigation";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { isNoteKind, NOTE_SLUGS, saveAndPostNote, saveNoteDraft, type NoteKind } from "@/modules/credit-debit-notes";
import { createReplacementDraft, discardDraft, postVoucher, reverseVoucher } from "@/modules/vouchers";
import type { InvoiceActionState } from "../invoices/invoice-model";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* tenant-input review TIR-079: `companyId` is bound by the page and is only a selection HINT, verified by withTenant.
 * `voucherId` names the TARGET note, picked from a page the person could already open: never the actor, never the tenant.
 * In `saveNoteAction` the typed form carries `originalId` (the invoice or bill the note is raised against: a TARGET, resolved
 * inside the verified company by the database, "not found" for anything of another company) and `lines` of `originalLineNo`
 * (a line of that original) with a quantity or an amount as decimal STRINGS, never a number. `kind` is one of two fixed words
 * bound by the page (anything else is a 404): it only chooses the address segment of the redirect; the database decides the
 * kind of the note from the original and re-checks the permission (vouchers.create / .post / .reverse). The reason and the
 * date are validated by Zod in the module. The voucher functions used here are the engine's own, unchanged. */

/** The section of a kind below a company id that is a UUID (it is also verified by the database). */
function sectionPath(companyId: string, kind: NoteKind): string {
  if (!UUID.test(companyId) || !isNoteKind(kind)) notFound();
  return `/companies/${companyId.toLowerCase()}/${NOTE_SLUGS[kind]}`;
}

function refresh(companyId: string, kind: NoteKind, voucherId?: string): void {
  const base = sectionPath(companyId, kind);
  const company = `/companies/${companyId.toLowerCase()}`;
  revalidatePath(base);
  // The invoice pages (the notes card, the payment), and the reports that read notes, change with a note.
  revalidatePath(`${company}/invoices`);
  revalidatePath(`${company}/reports/ageing`);
  revalidatePath(`${company}/reports/gst`);
  if (voucherId && UUID.test(voucherId)) revalidatePath(`${base}/${voucherId.toLowerCase()}`);
}

const fieldsOf = (input: unknown): Record<string, unknown> =>
  typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};

const failure = (result: { token: string; error: string }): InvoiceActionState => ({
  error: result.error,
  token: result.token,
});

/**
 * Save a draft ("save") or save and post it ("post"). `input` is the whole form as typed objects (never a company or user id).
 * A new note goes on to its own page; an existing draft stays in the editor with a confirmation. "Post" is one transaction: if
 * posting is refused nothing is saved and the form stays as the person typed it.
 */
export async function saveNoteAction(
  companyId: string,
  kind: NoteKind,
  intent: "save" | "post",
  input: unknown,
): Promise<InvoiceActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const base = sectionPath(companyId, kind);
  const existed = typeof fieldsOf(input).id === "string" && fieldsOf(input).id !== "";
  if (intent === "post") {
    const result = await saveAndPostNote(user, companyId, input);
    if (!result.ok) return failure(result);
    refresh(companyId, kind, result.value.id);
    redirect(`${base}/${result.value.id}?notice=posted`);
  }
  const result = await saveNoteDraft(user, companyId, input);
  if (!result.ok) return failure(result);
  refresh(companyId, kind, result.value);
  if (existed) return { error: null, message: "Draft saved." };
  redirect(`${base}/${result.value}?notice=saved`);
}

export async function discardNoteAction(
  companyId: string,
  kind: NoteKind,
  voucherId: string,
): Promise<InvoiceActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const base = sectionPath(companyId, kind);
  const result = await discardDraft(user, companyId, { id: voucherId });
  if (!result.ok) return failure(result);
  refresh(companyId, kind, voucherId);
  redirect(`${base}?notice=discarded`);
}

/** Posts a draft as it is (for a person who may post but not edit). The form carries no fields. */
export async function postNoteDraftAction(
  companyId: string,
  kind: NoteKind,
  voucherId: string,
): Promise<InvoiceActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const base = sectionPath(companyId, kind);
  const result = await postVoucher(user, companyId, { id: voucherId });
  if (!result.ok) return failure(result);
  refresh(companyId, kind, voucherId);
  redirect(`${base}/${voucherId.toLowerCase()}?notice=posted`);
}

/** Reverse a posted note: `input` is `{ reason, date }`; the note is the bound target. */
export async function reverseNoteAction(
  companyId: string,
  kind: NoteKind,
  voucherId: string,
  input: unknown,
): Promise<InvoiceActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const base = sectionPath(companyId, kind);
  const fields = fieldsOf(input);
  const result = await reverseVoucher(user, companyId, { id: voucherId, reason: fields.reason, date: fields.date });
  if (!result.ok) return failure(result);
  refresh(companyId, kind, voucherId);
  redirect(`${base}/${voucherId.toLowerCase()}?notice=reversed`);
}

/** The second step of a correction: a note draft carrying the header and lines of the reversed one, opened for editing. */
export async function createNoteReplacementAction(
  companyId: string,
  kind: NoteKind,
  voucherId: string,
): Promise<InvoiceActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const base = sectionPath(companyId, kind);
  const result = await createReplacementDraft(user, companyId, { id: voucherId });
  if (!result.ok) return failure(result);
  refresh(companyId, kind, voucherId);
  redirect(`${base}/${result.value}?notice=replacement`);
}
