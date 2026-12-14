import "server-only";
import { notFound, redirect } from "next/navigation";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import type { VerifiedUser } from "@/lib/auth/verified-user.server";
import { getServerEnv } from "@/lib/env.server";

/**
 * Who is a PLATFORM administrator (D-062)? A verified user (identity from the Auth server's `getUser`, never from the
 * browser) whose CONFIRMED e-mail address is listed in the server variable `PLATFORM_ADMIN_EMAILS` AND whose session is
 * two-step verified (`aal2`). There is no database role and no client-supplied flag: nothing a browser sends can make
 * anyone an administrator. A flagged account (an administrator-issued temporary password not yet replaced) is not an
 * administrator either: it may only choose its own password.
 *
 * Every refusal is the SAME generic `notFound()` as a missing page (SD-12), so the Admin area does not reveal that it
 * exists. The one exception is deliberate friendliness to a person who IS listed: at `aal1` they are sent to
 * two-step verification and back; a listed administrator with a flagged account is sent to the password page. Those two
 * redirects reveal nothing to anyone who is not already a listed, signed-in administrator.
 *
 * Every Admin Server Action calls `requirePlatformAdmin()` itself: the page guard is for rendering only.
 */
export type PlatformAdminDecision = "admin" | "not_admin" | "needs_two_step" | "must_change_password";

/** Pure truth table, so every combination can be tested without a session. */
export function decidePlatformAdmin(
  user: Pick<VerifiedUser, "email" | "emailConfirmed" | "aal" | "mustChangePassword"> | null,
  adminEmails: readonly string[],
): PlatformAdminDecision {
  if (!user || !user.emailConfirmed || !user.email) return "not_admin";
  if (!adminEmails.includes(user.email.trim().toLowerCase())) return "not_admin";
  if (user.mustChangePassword) return "must_change_password";
  if (user.aal !== "aal2") return "needs_two_step";
  return "admin";
}

/** Is this verified user a platform administrator right now? (Synchronous: no network call.) */
export function isPlatformAdmin(user: VerifiedUser | null): boolean {
  return decidePlatformAdmin(user, getServerEnv().PLATFORM_ADMIN_EMAILS) === "admin";
}

/**
 * For Admin pages and Server Actions: returns the verified administrator or ends the request (404 / redirect).
 * `next` is the path to return to after two-step verification (a known in-app path only, see `safeNextPath`).
 */
export async function requirePlatformAdmin(next = "/admin"): Promise<VerifiedUser> {
  const user = await getVerifiedUser();
  switch (decidePlatformAdmin(user, getServerEnv().PLATFORM_ADMIN_EMAILS)) {
    case "admin":
      return user!;
    case "needs_two_step":
      redirect(`/account/mfa?next=${encodeURIComponent(next)}`);
    case "must_change_password":
      redirect("/account/password");
    default:
      notFound();
  }
}
