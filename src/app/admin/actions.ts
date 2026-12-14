"use server";

import { requirePlatformAdmin } from "@/lib/platform-admin.server";
import { sendTestEmailToAdmin } from "@/modules/platform-admin";

export interface TestEmailState {
  ok: boolean | null;
  message: string | null;
}

/**
 * "Send test e-mail to me". The recipient is the verified administrator's OWN address (from the session, never a form
 * field). The administrator is re-verified here: the page guard is not relied on.
 */
export async function sendTestEmailAction(): Promise<TestEmailState> {
  const admin = await requirePlatformAdmin();
  const outcome = await sendTestEmailToAdmin(admin);
  return { ok: outcome.ok, message: outcome.message };
}
