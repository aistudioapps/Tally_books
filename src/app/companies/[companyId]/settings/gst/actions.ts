"use server";

import { revalidatePath } from "next/cache";
import { notFound, redirect } from "next/navigation";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import {
  createGstLedgers,
  createTaxRate,
  setGstLedgers,
  setGstRegistration,
  setItemTax,
  setPartyTax,
  updateTaxRate,
} from "@/modules/gst";
import type { FormState } from "../../../_components/form-ui";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* tenant-input review TIR-072 to TIR-075: `companyId` is bound by the page and is only a selection HINT, verified by
 * withTenant. `ledgerId` (a party), `itemId`, `rateId`, `id` (a tax rate) and the six ledger ids and two group ids are TARGETS
 * the person picked from lists of their own company: never the actor, never the tenant. The database functions resolve every
 * one of them inside the verified company ("not found" for anything of another company) and re-check the permission
 * (`company.update` for the registration, the ledgers and the rates; `accounts.manage` for a party's and an item's GST
 * details). The GSTIN, the state, the HSN/SAC, the name and the percentage are text validated by Zod in the module (a
 * percentage is a decimal STRING, never a JavaScript number) and again by the database. */

const fieldsOf = (input: unknown): Record<string, unknown> =>
  typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};

const failure = (result: { error: string }): FormState => ({ error: result.error });

/** The settings page and the pages that show GST details of a party or an item. */
function refresh(companyId: string, extra?: { partyId?: string; itemId?: string }): void {
  if (!UUID.test(companyId)) notFound();
  const base = `/companies/${companyId.toLowerCase()}`;
  revalidatePath(`${base}/settings/gst`);
  revalidatePath(`${base}/invoices/new`);
  if (extra?.partyId && UUID.test(extra.partyId)) revalidatePath(`${base}/parties/${extra.partyId.toLowerCase()}`);
  if (extra?.itemId && UUID.test(extra.itemId)) revalidatePath(`${base}/items/${extra.itemId.toLowerCase()}`);
}

/** The company's registration: `input` is `{ type, gstin, state }` (needs `company.update`). */
export async function setRegistrationAction(companyId: string, input: unknown): Promise<FormState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const fields = fieldsOf(input);
  const result = await setGstRegistration(user, companyId, {
    type: fields.type,
    gstin: fields.gstin,
    state: fields.state,
  });
  if (!result.ok) return failure(result);
  refresh(companyId);
  return { error: null, message: "GST registration saved." };
}

/** Choose the six GST ledgers: `input` is `{ outputCgstId ... inputIgstId }` (needs `company.update`). */
export async function setGstLedgersAction(companyId: string, input: unknown): Promise<FormState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const fields = fieldsOf(input);
  const result = await setGstLedgers(user, companyId, {
    outputCgstId: fields.outputCgstId,
    outputSgstId: fields.outputSgstId,
    outputIgstId: fields.outputIgstId,
    inputCgstId: fields.inputCgstId,
    inputSgstId: fields.inputSgstId,
    inputIgstId: fields.inputIgstId,
  });
  if (!result.ok) return failure(result);
  refresh(companyId);
  return { error: null, message: "GST ledgers saved." };
}

/** Create the six ledgers in the two groups the person picked and make them the company's: `input` is `{ outputGroupId, inputGroupId }`. */
export async function createGstLedgersAction(companyId: string, input: unknown): Promise<FormState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const fields = fieldsOf(input);
  const result = await createGstLedgers(user, companyId, {
    outputGroupId: fields.outputGroupId,
    inputGroupId: fields.inputGroupId,
  });
  if (!result.ok) {
    return result.token === "kg_conflict"
      ? {
          error: `${result.error} A ledger with one of these names already exists: choose your existing ledgers instead.`,
        }
      : failure(result);
  }
  refresh(companyId);
  return { error: null, message: "The six GST ledgers were created and chosen." };
}

/** Create a tax rate: `input` is `{ name, rate }` (needs `company.update`). */
export async function createTaxRateAction(companyId: string, input: unknown): Promise<FormState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const fields = fieldsOf(input);
  const result = await createTaxRate(user, companyId, { name: fields.name, rate: fields.rate });
  if (!result.ok) {
    return result.token === "kg_conflict"
      ? { error: `${result.error} A tax rate with that name or that percentage already exists.` }
      : failure(result);
  }
  refresh(companyId);
  return { error: null, message: "Tax rate added." };
}

/** Rename or (de)activate a tax rate: `input` is `{ id, name, active }` (needs `company.update`). */
export async function updateTaxRateAction(companyId: string, input: unknown): Promise<FormState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const fields = fieldsOf(input);
  const result = await updateTaxRate(user, companyId, { id: fields.id, name: fields.name, active: fields.active });
  if (!result.ok) {
    return result.token === "kg_conflict"
      ? { error: `${result.error} Another tax rate already has that name.` }
      : failure(result);
  }
  refresh(companyId);
  return { error: null, message: "Tax rate saved." };
}

/** A party's GSTIN and state: `input` is `{ ledgerId, gstin, state }` (needs `accounts.manage`). */
export async function setPartyTaxAction(companyId: string, input: unknown): Promise<FormState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const fields = fieldsOf(input);
  const result = await setPartyTax(user, companyId, {
    ledgerId: fields.ledgerId,
    gstin: fields.gstin,
    state: fields.state,
  });
  if (!result.ok) return failure(result);
  refresh(companyId, { partyId: typeof fields.ledgerId === "string" ? fields.ledgerId : undefined });
  return { error: null, message: "GST details saved." };
}

/** An item's HSN/SAC and default tax rate: `input` is `{ itemId, hsn, rateId }` (needs `accounts.manage`). */
export async function setItemTaxAction(companyId: string, input: unknown): Promise<FormState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const fields = fieldsOf(input);
  const result = await setItemTax(user, companyId, { itemId: fields.itemId, hsn: fields.hsn, rateId: fields.rateId });
  if (!result.ok) return failure(result);
  refresh(companyId, { itemId: typeof fields.itemId === "string" ? fields.itemId : undefined });
  return { error: null, message: "GST details saved." };
}
