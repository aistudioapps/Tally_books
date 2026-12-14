"use server";

import { revalidatePath } from "next/cache";
import { notFound, redirect } from "next/navigation";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import {
  convertDocument,
  discardDocumentDraft,
  DOCUMENT_SLUGS,
  isDocumentKind,
  issueDocument,
  reviseDocument,
  saveAndIssueDocument,
  saveDocumentDraft,
  setDocumentStatus,
  type DocumentKind,
} from "@/modules/business-documents";
import type { DocumentActionState } from "./document-model";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* tenant-input review TIR-076 / TIR-077: `companyId` is bound by the page and is only a selection HINT, verified by
 * withTenant. `documentId` names the TARGET document, picked from a page the person could already open: never the actor,
 * never the tenant. `kind` is one of three fixed words bound by the page (anything else is a 404); it only chooses the address
 * segment of the redirect and is checked again by the database function. `partyId`, line `itemId`s and `taxRateId`s,
 * `placeOfSupply` and `ledgerId` are the rows and the state the person picked from lists of their own company. The database
 * functions resolve every one of them inside the verified company ("not found" for anything of another company) and re-check
 * the permission (`vouchers.create`). The form fields (dates, notes, lines, reason) are validated by Zod in the module;
 * quantities, rates and amounts are decimal STRINGS and are never turned into a JavaScript number. */

/** The section of a kind below a company id that is a UUID (it is also verified by the database). */
function sectionPath(companyId: string, kind: DocumentKind): string {
  if (!UUID.test(companyId) || !isDocumentKind(kind)) notFound();
  return `/companies/${companyId.toLowerCase()}/${DOCUMENT_SLUGS[kind]}`;
}

function refresh(companyId: string, kind: DocumentKind, documentId?: string): void {
  const base = sectionPath(companyId, kind);
  revalidatePath(base);
  if (documentId && UUID.test(documentId)) revalidatePath(`${base}/${documentId.toLowerCase()}`);
}

const fieldsOf = (input: unknown): Record<string, unknown> =>
  typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};

const failure = (result: { token: string; error: string }): DocumentActionState => ({
  error: result.error,
  token: result.token,
});

/**
 * Save a draft ("save") or save and issue it ("issue"). `input` is the whole form as typed objects (never a company or user
 * id). A new document goes on to its own page; an existing draft stays in the editor with a confirmation. "Issue" is one
 * transaction: if issuing is refused nothing is saved and the form stays as the person typed it.
 */
export async function saveDocumentAction(
  companyId: string,
  kind: DocumentKind,
  intent: "save" | "issue",
  input: unknown,
): Promise<DocumentActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const base = sectionPath(companyId, kind);
  const existed = typeof fieldsOf(input).id === "string" && fieldsOf(input).id !== "";
  // The kind the page is for is the kind that is saved: a form of one kind never creates another.
  const body = { ...fieldsOf(input), kind };
  if (intent === "issue") {
    const result = await saveAndIssueDocument(user, companyId, body);
    if (!result.ok) return failure(result);
    refresh(companyId, kind, result.value.id);
    redirect(`${base}/${result.value.id}?notice=issued`);
  }
  const result = await saveDocumentDraft(user, companyId, body);
  if (!result.ok) return failure(result);
  refresh(companyId, kind, result.value);
  if (existed) return { error: null, message: "Draft saved." };
  redirect(`${base}/${result.value}?notice=saved`);
}

export async function discardDocumentAction(
  companyId: string,
  kind: DocumentKind,
  documentId: string,
): Promise<DocumentActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const base = sectionPath(companyId, kind);
  const result = await discardDocumentDraft(user, companyId, { id: documentId });
  if (!result.ok) return failure(result);
  refresh(companyId, kind, documentId);
  redirect(`${base}?notice=discarded`);
}

/** Issues a draft as it is (the form carries no fields). */
export async function issueDocumentAction(
  companyId: string,
  kind: DocumentKind,
  documentId: string,
): Promise<DocumentActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const base = sectionPath(companyId, kind);
  const result = await issueDocument(user, companyId, { id: documentId });
  if (!result.ok) return failure(result);
  refresh(companyId, kind, documentId);
  redirect(`${base}/${documentId.toLowerCase()}?notice=issued`);
}

/** Accept, reject, expire, confirm or cancel: `input` is `{ status, reason }`; the document is the bound target. */
export async function setDocumentStatusAction(
  companyId: string,
  kind: DocumentKind,
  documentId: string,
  input: unknown,
): Promise<DocumentActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const base = sectionPath(companyId, kind);
  const fields = fieldsOf(input);
  const result = await setDocumentStatus(user, companyId, {
    id: documentId,
    status: fields.status,
    reason: fields.reason,
  });
  if (!result.ok) return failure(result);
  refresh(companyId, kind, documentId);
  const notice = typeof fields.status === "string" ? fields.status : "saved";
  redirect(`${base}/${documentId.toLowerCase()}?notice=${encodeURIComponent(notice)}`);
}

/** Revise: a new linked draft carrying the lines of an issued document, opened for editing. */
export async function reviseDocumentAction(
  companyId: string,
  kind: DocumentKind,
  documentId: string,
): Promise<DocumentActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const base = sectionPath(companyId, kind);
  const result = await reviseDocument(user, companyId, { id: documentId });
  if (!result.ok) return failure(result);
  refresh(companyId, kind, documentId);
  redirect(`${base}/${result.value}?notice=revised`);
}

/** Create the invoice or bill draft: `input` is `{ ledgerId, idempotencyKey }`; the document is the bound target. */
export async function convertDocumentAction(
  companyId: string,
  kind: DocumentKind,
  documentId: string,
  input: unknown,
): Promise<DocumentActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const base = sectionPath(companyId, kind);
  const fields = fieldsOf(input);
  const result = await convertDocument(user, companyId, {
    id: documentId,
    ledgerId: fields.ledgerId,
    idempotencyKey: fields.idempotencyKey,
  });
  if (!result.ok) return failure(result);
  refresh(companyId, kind, documentId);
  // The invoice and bill lists show the new draft too.
  revalidatePath(`/companies/${companyId.toLowerCase()}/invoices`);
  redirect(`${base}/${documentId.toLowerCase()}?notice=converted`);
}
