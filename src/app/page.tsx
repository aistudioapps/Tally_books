import { redirect } from "next/navigation";
import { getVerifiedUser, redirectIfPasswordChangeRequired } from "@/lib/auth/session.next.server";

/**
 * The home route only routes: signed-in users go to their companies, everyone else to sign-in. An account that must
 * choose a new password first (an administrator-issued temporary password, D-062) goes to the password page.
 */
export default async function HomePage() {
  const user = await getVerifiedUser();
  redirectIfPasswordChangeRequired(user);
  redirect(user ? "/companies" : "/login");
}
