"use server";

import { revalidatePath } from "next/cache";
import { requirePlatformAdmin } from "@/lib/platform-admin.server";
import { createAccount, issueTemporaryPassword } from "@/modules/platform-admin";

export interface CreateAccountState {
  error: string | null;
  /** The account that was just created, with its ONE-TIME temporary password. Lives only in this response. */
  created: { email: string; fullName: string; temporaryPassword: string } | null;
}

export interface ResetPasswordState {
  error: string | null;
  /** The new ONE-TIME temporary password. Lives only in this response. */
  issued: { email: string | null; temporaryPassword: string } | null;
}

/**
 * Create an account with a random one-time temporary password (D-062). The administrator is re-verified HERE (the page
 * guard is not relied on); the module re-checks it again. The e-mail address and name are untrusted text: validated by
 * the module with zod. The temporary password is returned in this action's response (Server Action responses are
 * `Cache-Control: no-store`), shown once, and is never stored, logged or put in a URL.
 */
export async function createAccountAction(
  _previous: CreateAccountState,
  formData: FormData,
): Promise<CreateAccountState> {
  const admin = await requirePlatformAdmin("/admin/users");
  const result = await createAccount(admin, { email: formData.get("email"), fullName: formData.get("fullName") });
  if (!result.ok) return { error: result.error, created: null };
  revalidatePath("/admin/users");
  const { email, fullName, temporaryPassword } = result.value;
  return { error: null, created: { email, fullName, temporaryPassword } };
}

/**
 * Issue a new temporary password for an existing account. `targetId` comes from the browser: it is an Auth user id (not a
 * tenant id, registered as TIR-062 in docs/tenant-input-reviews.md); the module requires a UUID that is present in the
 * Auth server's own account list. It is never the actor: the actor is the verified administrator.
 */
export async function issueTemporaryPasswordAction(
  _previous: ResetPasswordState,
  formData: FormData,
): Promise<ResetPasswordState> {
  const admin = await requirePlatformAdmin("/admin/users");
  const result = await issueTemporaryPassword(admin, { targetId: formData.get("targetId") });
  if (!result.ok) return { error: result.error, issued: null };
  revalidatePath("/admin/users");
  return { error: null, issued: { email: result.value.email, temporaryPassword: result.value.temporaryPassword } };
}
