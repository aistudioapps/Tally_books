"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { createItem, setItemActive, updateItem, type StockActionState } from "@/modules/stock";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* tenant-input review TIR-066: `companyId` is bound by the page and is only a selection HINT, verified by withTenant.
 * `itemId` names the TARGET item, picked from a list of the company's own items: never the actor, never the tenant. The
 * database functions resolve it inside the verified company ("not found" for another company's item) and re-check
 * `accounts.manage`. Names, codes, units and rates are read as TEXT and validated by Zod in the module; a rate is a decimal
 * string and is never turned into a JavaScript number. */

const text = (formData: FormData, key: string): string => {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
};

function refresh(companyId: string, itemId?: string): void {
  if (!UUID.test(companyId)) return;
  const base = `/companies/${companyId.toLowerCase()}`;
  revalidatePath(`${base}/items`);
  revalidatePath(`${base}/stock`);
  if (itemId && UUID.test(itemId)) revalidatePath(`${base}/items/${itemId.toLowerCase()}`);
}

/** The fixed message for a refusal; a name or code clash gets a hint, because "conflicts" alone does not say what to do. */
function explain(result: { token: string; error: string }): string {
  switch (result.token) {
    case "kg_conflict":
      return `${result.error} Use a name or code that is not taken yet (capital letters do not make a name different).`;
    case "kg_item_in_use":
      return `${result.error} Add a new item with the other unit instead.`;
    default:
      return result.error;
  }
}

const fieldsOf = (formData: FormData) => ({
  name: text(formData, "name"),
  code: text(formData, "code"),
  unit: text(formData, "unit"),
  saleRate: text(formData, "saleRate"),
  purchaseRate: text(formData, "purchaseRate"),
});

export async function createItemAction(
  companyId: string,
  _previous: StockActionState,
  formData: FormData,
): Promise<StockActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const values = fieldsOf(formData);
  const result = await createItem(user, companyId, values);
  if (!result.ok) return { error: explain(result), token: result.token };
  refresh(companyId);
  return { error: null, message: `Item added: ${values.name.trim()}.`, createdId: result.value };
}

export async function updateItemAction(
  companyId: string,
  itemId: string,
  _previous: StockActionState,
  formData: FormData,
): Promise<StockActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const result = await updateItem(user, companyId, { id: itemId, ...fieldsOf(formData) });
  if (!result.ok) return { error: explain(result), token: result.token };
  refresh(companyId, itemId);
  return { error: null, message: "Item saved." };
}

/**
 * Deactivates or re-activates an item (never a delete): its stock history stays. Bound to the
 * company, item and target state, it ignores the form-state arguments React passes in.
 */
export async function setItemActiveAction(
  companyId: string,
  itemId: string,
  active: boolean,
): Promise<StockActionState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const result = await setItemActive(user, companyId, { id: itemId, active });
  if (!result.ok) return { error: explain(result), token: result.token };
  refresh(companyId, itemId);
  return {
    error: null,
    message: active
      ? "The item is active again."
      : "The item is inactive: it no longer appears in pickers. Its history is kept.",
  };
}
