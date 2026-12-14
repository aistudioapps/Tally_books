"use server";

import { revalidatePath } from "next/cache";
import { notFound, redirect } from "next/navigation";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import {
  createStockLedgers,
  saveAdjustmentDraft,
  saveAndPostAdjustment,
  setStockLedgers,
  type StockActionState,
} from "@/modules/stock";
import { createReplacementDraft, discardDraft, postVoucher, reverseVoucher } from "@/modules/vouchers";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* tenant-input review TIR-066: `companyId` is bound by the page and is only a selection HINT, verified by withTenant.
 * `voucherId` names the TARGET adjustment, picked from a page the person could already open; `inventoryId`, `cogsId`,
 * `adjustmentId` and the three `...GroupId` values are the ledgers and groups the person picked from lists of their own
 * company; each adjustment line carries the `itemId` of an item picked from the company's own list: never the actor, never
 * the tenant. The database functions resolve every one of them inside the verified company ("not found" for anything of
 * another company) and re-check the permission (company.update, accounts.manage, vouchers.create / .post / .reverse). The form
 * fields (date, narration, lines, reason) are validated by Zod in the module; quantities and values are decimal STRINGS and
 * are never turned into a JavaScript number. */

/** The stock section of a company id that is a UUID (it is also verified by the database). */
function sectionPath(companyId: string): string {
  if (!UUID.test(companyId)) notFound();
  return `/companies/${companyId.toLowerCase()}/stock`;
}

function refresh(companyId: string, voucherId?: string): void {
  const base = sectionPath(companyId);
  revalidatePath(base);
  revalidatePath(`${base}/settings`);
  revalidatePath(`${base}/adjustments`);
  revalidatePath(`/companies/${companyId.toLowerCase()}/items`);
  if (voucherId && UUID.test(voucherId)) revalidatePath(`${base}/adjustments/${voucherId.toLowerCase()}`);
}

const fieldsOf = (input: unknown): Record<string, unknown> =>
  typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};

/** The fixed message for a refusal, with a hint where the bare message does not say what to do. */
function explain(result: { token: string; error: string }): string {
  switch (result.token) {
    case "kg_reason_required":
      return "Enter a reason of at least 5 characters (at most 500) without control characters.";
    case "kg_negative_stock":
      return `${result.error} Reduce the quantity, or enter the stock you bought first.`;
    default:
      return result.error;
  }
}

const failure = (result: { token: string; error: string }): StockActionState => ({
  error: explain(result),
  token: result.token,
});

/** Choose the company's three stock ledgers: `input` is `{ inventoryId, cogsId, adjustmentId }` (needs `company.update`). */
export async function setStockLedgersAction(companyId: string, input: unknown): Promise<StockActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const fields = fieldsOf(input);
  const result = await setStockLedgers(user, companyId, {
    inventoryId: fields.inventoryId,
    cogsId: fields.cogsId,
    adjustmentId: fields.adjustmentId,
  });
  if (!result.ok) return failure(result);
  refresh(companyId);
  return { error: null, message: "Stock ledgers saved. Items can now be bought and sold." };
}

/** Create the three ledgers in the groups the person picked and make them the company's: `input` is `{ inventoryGroupId, cogsGroupId, adjustmentGroupId }`. */
export async function createStockLedgersAction(companyId: string, input: unknown): Promise<StockActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const fields = fieldsOf(input);
  const result = await createStockLedgers(user, companyId, {
    inventoryGroupId: fields.inventoryGroupId,
    cogsGroupId: fields.cogsGroupId,
    adjustmentGroupId: fields.adjustmentGroupId,
  });
  if (!result.ok) return failure(result);
  refresh(companyId);
  return { error: null, message: "The three stock ledgers were created and chosen. Items can now be bought and sold." };
}

/**
 * Save a stock adjustment draft ("save") or save and post it ("post"). `input` is the whole form as typed objects (never a
 * company or user id). A new document goes on to its own page; an existing draft stays in the editor with a confirmation.
 * "Post" is one transaction: if posting is refused nothing is saved and the form stays as the person typed it.
 */
export async function saveAdjustmentAction(
  companyId: string,
  intent: "save" | "post",
  input: unknown,
): Promise<StockActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const existed = typeof fieldsOf(input).id === "string" && fieldsOf(input).id !== "";
  const base = `${sectionPath(companyId)}/adjustments`;
  if (intent === "post") {
    const result = await saveAndPostAdjustment(user, companyId, input);
    if (!result.ok) return failure(result);
    refresh(companyId, result.value.id);
    redirect(`${base}/${result.value.id}?notice=posted`);
  }
  const result = await saveAdjustmentDraft(user, companyId, input);
  if (!result.ok) return failure(result);
  refresh(companyId, result.value);
  if (existed) return { error: null, message: "Draft saved." };
  redirect(`${base}/${result.value}?notice=saved`);
}

export async function discardAdjustmentAction(companyId: string, voucherId: string): Promise<StockActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const result = await discardDraft(user, companyId, { id: voucherId });
  if (!result.ok) return failure(result);
  refresh(companyId, voucherId);
  redirect(`${sectionPath(companyId)}/adjustments?notice=discarded`);
}

/** Posts a draft as it is (for a person who may post but not edit). The form carries no fields. */
export async function postAdjustmentDraftAction(companyId: string, voucherId: string): Promise<StockActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const result = await postVoucher(user, companyId, { id: voucherId });
  if (!result.ok) return failure(result);
  refresh(companyId, voucherId);
  redirect(`${sectionPath(companyId)}/adjustments/${voucherId.toLowerCase()}?notice=posted`);
}

/** Reverse a posted adjustment: `input` is `{ reason, date }`; the adjustment is the bound target. The stock goes back at its original cost. */
export async function reverseAdjustmentAction(
  companyId: string,
  voucherId: string,
  input: unknown,
): Promise<StockActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const fields = fieldsOf(input);
  const result = await reverseVoucher(user, companyId, { id: voucherId, reason: fields.reason, date: fields.date });
  if (!result.ok) return failure(result);
  refresh(companyId, voucherId);
  redirect(`${sectionPath(companyId)}/adjustments/${voucherId.toLowerCase()}?notice=reversed`);
}

/** The second step of a correction: an adjustment draft pre-filled from the reversed one, opened for editing. */
export async function createAdjustmentReplacementAction(
  companyId: string,
  voucherId: string,
): Promise<StockActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const result = await createReplacementDraft(user, companyId, { id: voucherId });
  if (!result.ok) return failure(result);
  refresh(companyId, voucherId);
  redirect(`${sectionPath(companyId)}/adjustments/${result.value}?notice=replacement`);
}
