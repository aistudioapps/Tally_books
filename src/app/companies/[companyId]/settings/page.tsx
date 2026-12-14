import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { Table, TableWrap, TBody, Td, Th, THead } from "@/components/ui/table";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { getCompanyOverview } from "@/modules/companies";
import { getCompanyPolicies } from "@/modules/policies";
import { ProfileForm } from "../profile-form";
import { PoliciesPanelBody } from "./policies-panel";

export const metadata: Metadata = { title: "Settings" };

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** Membership status as a labelled badge (the word is always shown; colour only reinforces it). */
function StatusBadge({ status }: { status: string }) {
  const variant =
    status === "active" ? "success" : status === "invited" ? "info" : status === "suspended" ? "warning" : "neutral";
  return (
    <Badge variant={variant} className="capitalize">
      {status}
    </Badge>
  );
}

/** One label/value pair of the profile (`div` groups inside `dl` are valid HTML). */
function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground text-xs font-medium">{label}</dt>
      <dd className="mt-1 text-sm font-medium break-words">{children}</dd>
    </div>
  );
}

/** A bordered panel with a title row (one level of nesting, no shadow). */
function Panel({
  id,
  title,
  description,
  action,
  children,
}: {
  id: string;
  title: string;
  description?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="bg-card rounded-lg border">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b px-5 py-3">
        <div className="min-w-0">
          <h2 id={id} className="text-[15px] font-semibold">
            {title}
          </h2>
          {description ? <p className="text-muted-foreground text-[13px]">{description}</p> : null}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

/**
 * The company's settings: what the overview page used to show (profile summary, the profile editor for people who
 * may change it, and a members summary). `companyId` comes from the URL: a SELECTION HINT only (D-006, tenant-input
 * review TIR-001). The membership is verified in the database before anything is read; a company that does not
 * exist and one the user may not open both end in the same `notFound()` (SD-12).
 */
export default async function CompanySettingsPage({ params }: { params: Promise<{ companyId: string }> }) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const overview = await getCompanyOverview(user, companyId);
  if (!overview) notFound();
  const { profile, members, permissions } = overview;
  // The company's accounting policies (D-061); `null` only if the company stopped being readable meanwhile.
  const policies = await getCompanyPolicies(user, companyId);

  return (
    <div className="space-y-6">
      <PageHeader
        title={`Settings · ${profile.name}`}
        description={profile.legalName ?? "Company profile and the people who can open these books."}
      />

      <Panel id="profile-heading" title="Company profile">
        <dl className="grid gap-x-6 gap-y-5 p-5 sm:grid-cols-2 lg:grid-cols-4">
          <Detail label="Currency">{profile.baseCurrency}</Detail>
          <Detail label="Financial year starts">{MONTHS[profile.fyStartMonth - 1] ?? profile.fyStartMonth}</Detail>
          <Detail label="Books begin">{profile.booksBeginDate ?? "Not set"}</Detail>
          <Detail label="Status">
            {profile.isActive ? <Badge variant="success">Active</Badge> : <Badge variant="neutral">Inactive</Badge>}
          </Detail>
        </dl>
      </Panel>

      {permissions.includes("company.update") ? (
        <Panel id="edit-heading" title="Edit profile" description="Change the names shown for this company.">
          <div className="p-5">
            <ProfileForm companyId={profile.id} name={profile.name} legalName={profile.legalName ?? ""} />
          </div>
        </Panel>
      ) : null}

      {policies ? (
        <Panel
          id="policies-heading"
          title="Accounting policies"
          description="Where the Chartered Accountant has not yet chosen between two workable answers, you pick one here. Each setting is saved on its own."
        >
          <PoliciesPanelBody companyId={profile.id} view={policies} />
        </Panel>
      ) : null}

      {permissions.includes("vouchers.view") ? (
        <Panel
          id="gst-heading"
          title="GST"
          description="Your registration, the six ledgers tax is posted to and your tax rates. Not verified by a Chartered Accountant."
          action={
            <Link
              href={`/companies/${profile.id}/settings/gst`}
              className="text-primary focus-visible:ring-ring rounded-sm text-[13px] font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-2"
            >
              Open GST settings
            </Link>
          }
        >
          <p className="text-muted-foreground px-5 py-4 text-[13px]">
            Tax is charged only when the company is a Regular taxpayer with a GSTIN. Until then every invoice is a plain
            invoice with no tax.
          </p>
        </Panel>
      ) : null}

      {members ? (
        <section aria-labelledby="members-heading" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <h2 id="members-heading" className="text-[15px] font-semibold">
              Members
            </h2>
            <Link
              href={`/companies/${profile.id}/members`}
              className="text-primary focus-visible:ring-ring rounded-sm text-[13px] font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-2"
            >
              Open the member list
            </Link>
          </div>
          <TableWrap className="rounded-lg shadow-none">
            <Table aria-labelledby="members-heading" className="text-[13px]">
              <THead>
                <tr>
                  <Th className="py-2">Name</Th>
                  <Th className="py-2">E-mail</Th>
                  <Th className="py-2">Role</Th>
                  <Th className="py-2">Status</Th>
                </tr>
              </THead>
              <TBody>
                {members.map((m) => (
                  <tr key={m.membershipId} className="hover:bg-muted/40">
                    <Td className="py-2.5 font-medium">{m.fullName ?? "—"}</Td>
                    <Td className="text-muted-foreground py-2.5">{m.email}</Td>
                    <Td className="py-2.5">{m.role ? <Badge variant="neutral">{m.role}</Badge> : "—"}</Td>
                    <Td className="py-2.5">
                      <StatusBadge status={m.status} />
                    </Td>
                  </tr>
                ))}
              </TBody>
            </Table>
          </TableWrap>
        </section>
      ) : null}
    </div>
  );
}
