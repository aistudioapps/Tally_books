import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { PageContainer } from "@/components/ui/page-container";
import { PageHeader } from "@/components/ui/page-header";
import { getVerifiedUser, redirectIfPasswordChangeRequired } from "@/lib/auth/session.next.server";
import { NewCompanyForm } from "./new-company-form";
import { WhatHappensNext } from "./what-happens-next";

export const metadata: Metadata = { title: "New company" };

export default async function NewCompanyPage() {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  redirectIfPasswordChangeRequired(user); // a temporary password must be replaced first (D-062)
  return (
    <PageContainer className="space-y-6">
      <PageHeader
        back={{ href: "/companies", label: "All companies" }}
        title="New company"
        description="Set up a company to keep its own books, with its own people, roles and financial years."
      />
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-start">
        <Card className="rounded-lg">
          <CardHeader>
            <CardTitle>Company details</CardTitle>
            <CardDescription>You can change the names later from the company overview.</CardDescription>
          </CardHeader>
          <CardContent>
            <NewCompanyForm />
          </CardContent>
        </Card>
        <WhatHappensNext />
      </div>
    </PageContainer>
  );
}
