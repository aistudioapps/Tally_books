import "server-only";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { LINK_CLASS } from "@/app/auth/form-parts";
import { Card, CardContent } from "@/components/ui/card";
import { PageContainer } from "@/components/ui/page-container";
import { PageHeader } from "@/components/ui/page-header";
import { getAuthSettings } from "@/lib/auth/auth-settings.server";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { SignUpForm } from "./signup-form";

export const metadata: Metadata = { title: "Create account" };

/**
 * Self-service sign-up (D-062). A generic 404 unless the Auth server itself has sign-up enabled with e-mail confirmation
 * required (its public `/settings`; one switch, no duplicate flag here), exactly as if the page did not exist.
 */
export default async function SignUpPage() {
  const { signupOpen } = await getAuthSettings();
  if (!signupOpen) notFound();
  if (await getVerifiedUser()) redirect("/companies");
  return (
    <PageContainer narrow className="space-y-6 sm:py-12">
      <PageHeader
        title="Create your account"
        description="We will send a link to confirm your e-mail address. You can sign in once it is confirmed."
      />
      <Card>
        <CardContent>
          <SignUpForm />
        </CardContent>
      </Card>
      <p className="text-muted-foreground text-[13px]">
        Already have an account?{" "}
        <Link href="/login" className={LINK_CLASS}>
          Sign in
        </Link>
      </p>
    </PageContainer>
  );
}
