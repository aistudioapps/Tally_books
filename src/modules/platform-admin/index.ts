import "server-only";
import { getAdminApi, isAdminApiConfigured } from "@/lib/auth/admin-api.server";
import { generateTemporaryPassword } from "@/lib/auth/temp-password";
import { assertVerifiedUser, type VerifiedUser } from "@/lib/auth/verified-user.server";
import { notifyAdmin } from "@/lib/alerts";
import { getServerEnv } from "@/lib/env.server";
import { logger } from "@/lib/logger.server";
import { getMailStatus, sendTestEmail, type MailStatus } from "@/lib/mail";
import { isPlatformAdmin } from "@/lib/platform-admin.server";
import { createPlatformAdminAccounts, MESSAGES } from "./accounts";
import { readSignupStatus, type SignupStatus } from "./overview";

/**
 * Public surface of the platform-administrator module (D-062). The Admin pages and Server Actions call ONLY these
 * functions; each one re-checks that the caller is a platform administrator at that moment (never trust the page guard
 * alone) and uses the one Auth admin module for the four allowed operations.
 */
export { USERS_PER_PAGE, pageNumber, type AccountResult, type CreatedAccount, type ResetAccount } from "./accounts";
export type { AuthUserSummary } from "@/lib/auth/admin-api.server";
export type { SignupStatus } from "./overview";
export type { MailStatus } from "@/lib/mail";

function accounts() {
  return createPlatformAdminAccounts({
    api: getAdminApi(),
    generatePassword: () => generateTemporaryPassword(),
    isAdmin: isPlatformAdmin,
    notify: notifyAdmin,
    log: (event, fields) => logger.info(event, fields), // the target id only
  });
}

export const createAccount = (admin: VerifiedUser, raw: unknown) => accounts().createAccount(admin, raw);
export const issueTemporaryPassword = (admin: VerifiedUser, raw: unknown) =>
  accounts().issueTemporaryPassword(admin, raw);
export const listAccounts = (admin: VerifiedUser, rawPage: unknown) => accounts().listUsers(admin, rawPage);

export interface AdminOverview {
  /** Accounts the Auth server reports, or null when it cannot be read or in-app account creation is off. */
  userCount: number | null;
  /** In-app account creation is on exactly when the administrator key is configured. */
  accountCreation: "on" | "off";
  signup: SignupStatus;
  mail: MailStatus;
}

/** The numbers and switches on `/admin`. `null` when the caller is not a platform administrator. */
export async function getAdminOverview(admin: VerifiedUser): Promise<AdminOverview | null> {
  assertVerifiedUser(admin);
  if (!isPlatformAdmin(admin)) return null;
  const env = getServerEnv();
  const api = getAdminApi();
  let userCount: number | null = null;
  if (api !== null) {
    try {
      userCount = (await api.listAuthUsers({ page: 1, perPage: 1 })).userCount;
    } catch {
      userCount = null; // the page says "could not be read"; the cause is not shown
    }
  }
  return {
    userCount,
    accountCreation: isAdminApiConfigured() ? "on" : "off",
    signup: await readSignupStatus({ baseUrl: env.AUTH_API_URL, apikey: env.SUPABASE_PUBLISHABLE_KEY }),
    mail: getMailStatus(),
  };
}

export type TestEmailOutcome = { ok: true; message: string } | { ok: false; message: string };

/** "Send test e-mail to me": the address is the administrator's own, taken from the verified session (never the browser). */
export async function sendTestEmailToAdmin(admin: VerifiedUser): Promise<TestEmailOutcome> {
  assertVerifiedUser(admin);
  if (!isPlatformAdmin(admin) || !admin.email) return { ok: false, message: MESSAGES.notAllowed };
  const result = await sendTestEmail(admin.email);
  if (result.ok) return { ok: true, message: "A test e-mail was sent to your own address. Check your inbox." };
  return result.reason === "not_configured"
    ? { ok: false, message: "E-mail is not configured on the server, so nothing was sent." }
    : { ok: false, message: "The test e-mail could not be sent. Check the e-mail settings." };
}
