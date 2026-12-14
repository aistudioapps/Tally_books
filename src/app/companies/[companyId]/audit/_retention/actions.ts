"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { setAuditReportDate } from "@/modules/audit";
import type { FormState } from "../../../_components/form-ui";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* tenant-input review TIR-003 / TIR-004: `companyId` is a bound selection hint (verified by withTenant) and `yearId` names
 * the TARGET year; both are bound from the route by the page, never read from the form. The only form value is the date,
 * validated here and again by the database function (`fy.manage`, a LOCKED year of the verified company, 2000-2100).
 * Recording the date changes nothing but the one column; it is audited by the financial-year trigger. */
export async function setAuditReportDateAction(
  companyId: string,
  yearId: string,
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const date = formData.get("auditReportDate");
  const result = await setAuditReportDate(user, companyId, yearId, typeof date === "string" ? date : "");
  if (!result.ok) return { error: result.error };
  if (UUID.test(companyId) && UUID.test(yearId)) {
    const base = `/companies/${companyId.toLowerCase()}`;
    revalidatePath(`${base}/financial-years`);
    revalidatePath(`${base}/financial-years/${yearId.toLowerCase()}/close`);
    revalidatePath(`${base}/audit`);
  }
  return { error: null, message: "Audit report date saved." };
}
