"use server";

import { redirect } from "next/navigation";
import { getAdminApi } from "@/lib/auth/admin-api.server";
import { changeOwnPassword, createPasswordClient } from "@/lib/auth/password.server";
import { currentAccessToken, getVerifiedUser, reverifyUser } from "@/lib/auth/session.next.server";
import { provisionUser } from "@/lib/db";
import { getServerEnv } from "@/lib/env.server";
import { logger } from "@/lib/logger.server";
import { safeNextPath } from "@/lib/safe-next";
import { recordUserEvent } from "@/modules/audit";

export interface PasswordState {
  error: string | null;
  /** Set once the password was changed: the form then shows this confirmation and a link to `continueTo`. */
  message: string | null;
  continueTo: string | null;
}

const text = (value: FormDataEntryValue | null): string => (typeof value === "string" ? value : "");

/**
 * Change the signed-in user's OWN password (D-062). Identity comes from the verified session only: the e-mail used to
 * re-verify the current password and the user id used to clear the must-change flag are the VERIFIED user's, never
 * fields of the form. The current password is re-verified with a real sign-in at the Auth server; every failure of that
 * step or of the update is one generic message. A voluntary change works exactly the same way for any signed-in user.
 */
export async function changePasswordAction(_previous: PasswordState, formData: FormData): Promise<PasswordState> {
  const user = await getVerifiedUser();
  const token = await currentAccessToken();
  if (!user || !token) redirect("/login");

  const env = getServerEnv();
  const api = getAdminApi();
  const wasFlagged = user.mustChangePassword;
  const outcome = await changeOwnPassword(
    {
      client: createPasswordClient({ baseUrl: env.AUTH_API_URL, apikey: env.SUPABASE_PUBLISHABLE_KEY }),
      releaseAccount: api === null ? null : (userId) => api.clearMustChangePassword(userId),
      log: (event) => logger.info(event),
    },
    { userId: user.id, email: user.email, mustChangePassword: wasFlagged, accessToken: token },
    {
      current: text(formData.get("currentPassword")),
      next: text(formData.get("newPassword")),
      confirm: text(formData.get("confirmPassword")),
    },
  );

  if (!outcome.ok) {
    const none = { message: null, continueTo: null };
    switch (outcome.reason) {
      case "invalid":
        return { error: outcome.message, ...none };
      case "contact_administrator":
        return {
          error:
            "Your account needs a new password, but this server is not set up to release it. Contact your administrator.",
          ...none,
        };
      case "released_failed":
        return {
          error:
            "Your password was changed, but your account could not be released. Sign out and sign in again with the NEW password, then repeat this step, or contact your administrator.",
          ...none,
        };
      default:
        return { error: "Your password could not be changed. Check your current password and try again.", ...none };
    }
  }

  if (wasFlagged) {
    // The first real sign-in just completed: create the app user and record it, now that the flag is clear. This asks
    // the Auth server AGAIN (the earlier answer said "flagged") and never blocks the person on a bookkeeping failure.
    const fresh = await reverifyUser();
    if (fresh && !fresh.mustChangePassword) {
      try {
        await provisionUser(fresh);
      } catch {
        logger.warn("auth.password.provision_failed");
      }
      try {
        await recordUserEvent(fresh, "auth.sign_in");
      } catch {
        logger.warn("audit.sign_in_event_failed");
      }
    }
  }

  return {
    error: null,
    message: outcome.otherSessionsEnded
      ? "Your password was changed. Any other device you were signed in on has been signed out."
      : "Your password was changed. Other devices could not be signed out right now.",
    continueTo: safeNextPath(formData.get("next")),
  };
}
