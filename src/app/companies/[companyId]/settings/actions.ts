"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { CHOICE_POLICIES, isPolicyKey, setCompanyPolicy } from "@/modules/policies";
import type { FormState } from "../../_components/form-ui";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Choose one company policy (D-061). `companyId` is bound by the page (tenant-input review TIR-003): a selection HINT that
 * `withTenant` verifies against an active membership in the database; the database function re-verifies the membership
 * and `company.update` and takes the company from the verified session, never from this argument. The policy `key` and
 * `value` come from the form and are validated by the module (a closed list of keys, a closed list of values per key)
 * and again by the database; neither names a company, a user or a role.
 */
export async function setPolicyAction(companyId: string, _previous: FormState, formData: FormData): Promise<FormState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const key = formData.get("key");
  const result = await setCompanyPolicy(user, companyId, { key, value: formData.get("value") });
  if (!result.ok) return { error: result.error };
  if (UUID.test(companyId)) {
    const base = `/companies/${companyId.toLowerCase()}`;
    revalidatePath(`${base}/settings`);
    // The year-end pages read the treatment and the retention period.
    revalidatePath(`${base}/financial-years`);
  }
  const title = typeof key === "string" && isPolicyKey(key) ? titleOf(key) : "Setting";
  return { error: null, message: `${title} saved.` };
}

function titleOf(key: string): string {
  if (key === "retention_years") return "Retention period";
  return CHOICE_POLICIES.find((p) => p.key === key)?.title ?? "Setting";
}
