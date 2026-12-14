"use server";

import { redirect } from "next/navigation";
import { getAuthSettings } from "@/lib/auth/auth-settings.server";
import { logger } from "@/lib/logger.server";
import { validateSignUp, signUpWithEmail, type FieldErrors } from "../auth/flows.server";
import { appUrl, flowDeps } from "../auth/next-flows.server";

export interface SignUpState {
  errors: FieldErrors;
  /** A refusal that belongs to no single field. Never says anything about an existing account. */
  message: string | null;
  /** What to put back in the form (never a password). */
  values: { email: string; fullName: string };
}

const NONE: SignUpState = { errors: {}, message: null, values: { email: "", fullName: "" } };

const UNAVAILABLE = "Creating an account is not available here.";

/**
 * Create an account by e-mail (D-062). Allowed ONLY when the Auth server itself has sign-up enabled with e-mail
 * confirmation (re-checked here, not trusted from the page). The answer is the same "check your e-mail" page for a new
 * address and for one that already has an account: nothing here reveals which. Browser-supplied values: e-mail, name and
 * password only (no tenant id, no role, no user id; docs/tenant-input-reviews.md).
 */
export async function signUpAction(_previous: SignUpState, formData: FormData): Promise<SignUpState> {
  const { signupOpen } = await getAuthSettings();
  if (!signupOpen) return { ...NONE, message: UNAVAILABLE };

  const raw = {
    email: formData.get("email"),
    fullName: formData.get("fullName"),
    password: formData.get("password"),
    confirm: formData.get("confirm"),
  };
  const values = {
    email: typeof raw.email === "string" ? raw.email.slice(0, 254) : "",
    fullName: typeof raw.fullName === "string" ? raw.fullName.slice(0, 120) : "",
  };
  const checked = validateSignUp(raw);
  if (!checked.ok) return { errors: checked.errors, message: null, values };

  const outcome = await signUpWithEmail(flowDeps(), checked.value, { emailRedirectTo: appUrl("/login") });
  if (outcome === "closed") return { errors: {}, message: UNAVAILABLE, values };
  if (outcome === "weak_password") {
    return {
      errors: { password: "That password is not accepted. Choose a longer password that is not a common one." },
      message: null,
      values,
    };
  }
  logger.info("auth.signup.submitted");
  redirect("/signup/check-email"); // the same page for every other outcome; throws NEXT_REDIRECT (outside any try)
}
