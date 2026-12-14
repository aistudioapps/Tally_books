import "server-only";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { LINK_CLASS } from "@/app/auth/form-parts";
import { Alert } from "@/components/ui/alert";
import { Card, CardContent } from "@/components/ui/card";
import { PageContainer } from "@/components/ui/page-container";
import { PageHeader } from "@/components/ui/page-header";
import { getAuthSettings } from "@/lib/auth/auth-settings.server";

export const metadata: Metadata = { title: "Check your e-mail" };

/** The ONE answer to every sign-up, whether or not the address already has an account (no account enumeration). */
export default async function CheckEmailPage() {
  const { signupOpen } = await getAuthSettings();
  if (!signupOpen) notFound();
  return (
    <PageContainer narrow className="space-y-6 sm:py-12">
      <PageHeader title="Check your e-mail" />
      <Card>
        <CardContent className="space-y-4">
          <Alert variant="info" role="status">
            If the address can be registered, a message with a confirmation link is on its way. Open the link, then sign
            in.
          </Alert>
          <p className="text-muted-foreground text-sm">
            Nothing yet? Look in your spam folder and give it a few minutes. If it still does not arrive, you can try
            again from the sign-up page.
          </p>
          <p className="text-[13px]">
            <Link href="/login" className={LINK_CLASS}>
              Back to sign in
            </Link>
          </p>
        </CardContent>
      </Card>
    </PageContainer>
  );
}
