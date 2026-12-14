"use server";

import { redirect } from "next/navigation";
import { getAuthSettings } from "@/lib/auth/auth-settings.server";
import { requestPasswordReset, validateEmail } from "../auth/flows.server";
import { appUrl, flowDeps } from "../auth/next-flows.server";

export interface ForgotPasswordState {
  /** Only a malformed address is reported (it says nothing about any account). */
  error: string | null;
  email: string;
}

/**
 * Ask for a password-reset e-mail (D-062). The answer is ALWAYS the same neutral page, whether or not the address has an
 * account, whether or not the Auth server could send, so nothing here reveals which addresses are registered. The reset
 * e-mail itself is sent by the Auth server through the relay the owner configured there. Browser-supplied value: the
 * e-mail address only (no tenant id, role or user id; docs/tenant-input-reviews.md).
 */
export async function forgotPasswordAction(
  _previous: ForgotPasswordState,
  formData: FormData,
): Promise<ForgotPasswordState> {
  const raw = formData.get("email");
  const email = typeof raw === "string" ? raw.slice(0, 254) : "";
  const checked = validateEmail(raw);
  if (!checked.ok) return { error: checked.errors.email ?? "Enter a valid e-mail address.", email };
  const { emailAuthEnabled } = await getAuthSettings();
  if (emailAuthEnabled) await requestPasswordReset(flowDeps(), checked.value, { redirectTo: appUrl("/login") });
  redirect("/forgot-password/sent"); // throws NEXT_REDIRECT, outside any try
}
