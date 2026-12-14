"use server";

import { redirect } from "next/navigation";
import { signInWithPassword } from "@/lib/auth/session.next.server";
import { provisionUser } from "@/lib/db";
import { logger } from "@/lib/logger.server";
import { DEFAULT_AFTER_SIGN_IN, safeNextPath } from "@/lib/safe-next";
import { recordUserEvent } from "@/modules/audit";

export interface LoginState {
  error: string | null;
}

/** ONE message for every failure (unknown account, wrong password, unconfirmed e-mail, rate limit, outage): SD-12. */
const FAILED: LoginState = { error: "Sign-in failed. Check your e-mail address and password, then try again." };

/**
 * Sign in with e-mail + password through the real Auth service. The browser never sees a token: the cookies are
 * httpOnly and set here. Next.js Server Actions also reject cross-origin form posts (Origin / Host check).
 */
export async function signInAction(_previous: LoginState, formData: FormData): Promise<LoginState> {
  const user = await signInWithPassword(formData.get("email"), formData.get("password"));
  if (!user) return FAILED;
  if (user.mustChangePassword) {
    // An administrator-issued temporary password (D-062): nothing else is reachable (the database boundary refuses this
    // user) until they choose their own. Nothing is provisioned or recorded yet; that happens when the change completes.
    const destination = safeNextPath(formData.get("next"));
    redirect(
      destination === DEFAULT_AFTER_SIGN_IN
        ? "/account/password"
        : `/account/password?next=${encodeURIComponent(destination)}`,
    );
  }
  try {
    await provisionUser(user); // first verified sign-in creates the app user (confirmed e-mail only, SD-10)
  } catch {
    return FAILED; // e.g. unconfirmed e-mail or an e-mail already bound to another account: never linked
  }
  try {
    await recordUserEvent(user, "auth.sign_in"); // audit trail (D-041); never blocks signing in
  } catch {
    logger.warn("audit.sign_in_event_failed");
  }
  // `next` is a hint from the form: only a known in-app path is honoured (open-redirect guard).
  redirect(safeNextPath(formData.get("next"))); // throws NEXT_REDIRECT: deliberately outside the try/catch
}
