import "server-only";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { LINK_CLASS } from "@/app/auth/form-parts";
import { Card, CardContent } from "@/components/ui/card";
import { PageContainer } from "@/components/ui/page-container";
import { PageHeader } from "@/components/ui/page-header";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { ForgotPasswordForm } from "./forgot-password-form";

export const metadata: Metadata = { title: "Reset your password" };

/**
 * Password reset by e-mail (D-062). The page itself is always reachable and always answers the same way (see the action):
 * it is the sign-in page that shows the link, and only when an e-mail relay is configured.
 */
export default async function ForgotPasswordPage() {
  if (await getVerifiedUser()) redirect("/companies");
  return (
    <PageContainer narrow className="space-y-6 sm:py-12">
      <PageHeader
        title="Reset your password"
        description="Enter your e-mail address. If an account exists for it, we will send a link to choose a new password."
      />
      <Card>
        <CardContent>
          <ForgotPasswordForm />
        </CardContent>
      </Card>
      <p className="text-muted-foreground text-[13px]">
        <Link href="/login" className={LINK_CLASS}>
          Back to sign in
        </Link>
      </p>
    </PageContainer>
  );
}
