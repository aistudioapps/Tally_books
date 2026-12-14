"use server";

import { redirect } from "next/navigation";
import { completePasswordReset, validateNewPassword, type FieldErrors } from "../auth/flows.server";
import { dropSessionCookies, flowDeps, recoverySessionToken } from "../auth/next-flows.server";

export interface ResetPasswordState {
  errors: FieldErrors;
  /** One generic message for every failure that is not a field problem. */
  message: string | null;
}

/** The ONE message for everything that goes wrong after the link was opened (expired, not from a link, refused, down). */
const RESET_FAILED = "We could not change your password. The link may have expired: request a new one.";

/**
 * Choose a new password after opening the e-mailed recovery link (D-062). Allowed ONLY for a session that came from such
 * a link in the last 15 minutes (re-checked here, not trusted from the page): an ordinary signed-in session cannot change
 * the password this way without knowing it. The new password goes straight to the Auth server with the user's OWN token;
 * every other session is revoked and so is this one, and the person signs in with the new password. Browser-supplied
 * values: the two password fields only (no tenant id, role or user id; docs/tenant-input-reviews.md).
 */
export async function resetPasswordAction(
  _previous: ResetPasswordState,
  formData: FormData,
): Promise<ResetPasswordState> {
  const token = await recoverySessionToken();
  if (!token) return { errors: {}, message: RESET_FAILED };
  const checked = validateNewPassword(formData.get("password"), formData.get("confirm"));
  if (!checked.ok) return { errors: checked.errors, message: null };
  if (!(await completePasswordReset(flowDeps(), token, checked.value))) return { errors: {}, message: RESET_FAILED };
  await dropSessionCookies();
  redirect("/login?reset=1"); // throws NEXT_REDIRECT, outside any try
}
