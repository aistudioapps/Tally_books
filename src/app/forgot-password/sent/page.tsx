import "server-only";
import type { Metadata } from "next";
import Link from "next/link";
import { LINK_CLASS } from "@/app/auth/form-parts";
import { Alert } from "@/components/ui/alert";
import { Card, CardContent } from "@/components/ui/card";
import { PageContainer } from "@/components/ui/page-container";
import { PageHeader } from "@/components/ui/page-header";

export const metadata: Metadata = { title: "Check your e-mail" };

/** The ONE answer to every reset request: the same words whether or not the address has an account. */
export default function ResetRequestedPage() {
  return (
    <PageContainer narrow className="space-y-6 sm:py-12">
      <PageHeader title="Check your e-mail" />
      <Card>
        <CardContent className="space-y-4">
          <Alert variant="info" role="status">
            If an account exists for that address, an e-mail with a link to choose a new password is on its way.
          </Alert>
          <p className="text-muted-foreground text-sm">
            The link works once and expires soon. Nothing yet? Look in your spam folder and give it a few minutes.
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
