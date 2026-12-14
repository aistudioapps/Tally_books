import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Icon } from "@/components/icons";
import { buttonVariants } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/page-container";
import { PageHeader } from "@/components/ui/page-header";
import { getVerifiedUser, redirectIfPasswordChangeRequired } from "@/lib/auth/session.next.server";
import { listMyCompanies } from "@/modules/companies";
import { sortCompanies } from "./company-filter";
import { CompanyList } from "./company-list";

export const metadata: Metadata = { title: "Your companies" };

export default async function CompaniesPage() {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  redirectIfPasswordChangeRequired(user); // a temporary password must be replaced first (D-062)
  const companies = await listMyCompanies(user);
  // Two-step verification is required for Owner/Admin-grade roles (D-048): send the user to complete it first.
  if (user.aal !== "aal2" && companies.some((c) => c.requiresMfa)) redirect("/account/mfa?next=/companies");

  return (
    <PageContainer className="space-y-6">
      <PageHeader
        title="Your companies"
        description="Open a company to work in its books, or start a new one."
        actions={
          <Link href="/companies/new" className={buttonVariants({ className: "h-11 sm:h-9" })}>
            <Icon name="plus" />
            New company
          </Link>
        }
      />
      {companies.length === 0 ? (
        <section
          aria-labelledby="no-companies"
          className="bg-card flex flex-col items-center gap-3 rounded-lg border border-dashed px-6 py-14 text-center"
        >
          <span
            aria-hidden="true"
            className="bg-accent text-accent-foreground grid size-11 place-items-center rounded-lg"
          >
            <Icon name="building" className="size-5" />
          </span>
          <h2 id="no-companies" className="text-[15px] font-semibold">
            No companies yet
          </h2>
          <p className="text-muted-foreground max-w-md text-sm">
            You are not an active member of any company yet. Create one, or ask a company Owner to send you an
            invitation link.
          </p>
          <Link href="/companies/new" className={buttonVariants({ variant: "outline", className: "mt-1 h-11 sm:h-9" })}>
            Create your first company
          </Link>
        </section>
      ) : (
        <>
          <CompanyList companies={sortCompanies(companies)} />
          <p className="text-muted-foreground text-[13px]">
            Looking for another company? Ask its Owner to send you an invitation link.
          </p>
        </>
      )}
    </PageContainer>
  );
}
