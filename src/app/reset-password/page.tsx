import "server-only";
import type { Metadata } from "next";
import Link from "next/link";
import { LINK_CLASS } from "@/app/auth/form-parts";
import { recoverySessionToken } from "@/app/auth/next-flows.server";
import { Alert } from "@/components/ui/alert";
import { Card, CardContent } from "@/components/ui/card";
import { PageContainer } from "@/components/ui/page-container";
import { PageHeader } from "@/components/ui/page-header";
import { ResetPasswordForm } from "./reset-password-form";

export const metadata: Metadata = { title: "Choose a new password" };

/**
 * Choose a new password (D-062). Reachable ONLY with a session that came from the e-mailed recovery link in the last
 * 15 minutes. Everybody else (signed out, an ordinary session, an expired link) sees the same generic message, so the page
 * tells a stranger nothing and an ordinary session cannot be used to change a password without knowing it.
 */
export default async function ResetPasswordPage() {
  const allowed = (await recoverySessionToken()) !== null;
  return (
    <PageContainer narrow className="space-y-6 sm:py-12">
      <PageHeader title="Choose a new password" />
      <Card>
        <CardContent className="space-y-4">
          {allowed ? (
            <ResetPasswordForm />
          ) : (
            <>
              <Alert variant="error" role="alert">
                This page is only available from the link in a password-reset e-mail, and the link expires after a short
                time.
              </Alert>
              <p className="text-[13px]">
                <Link href="/forgot-password" className={LINK_CLASS}>
                  Request a new link
                </Link>
                {" or "}
                <Link href="/login" className={LINK_CLASS}>
                  go to sign in
                </Link>
              </p>
            </>
          )}
        </CardContent>
      </Card>
    </PageContainer>
  );
}
