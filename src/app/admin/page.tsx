import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/page-container";
import { PageHeader } from "@/components/ui/page-header";
import { requirePlatformAdmin } from "@/lib/platform-admin.server";
import { getAdminOverview } from "@/modules/platform-admin";
import { TestEmailForm } from "./test-email-form";

export const metadata: Metadata = { title: "Administration" };

function Panel({ title, status, children }: { title: string; status: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="bg-card space-y-2 rounded-lg border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{title}</h2>
        {status}
      </div>
      <div className="text-muted-foreground space-y-1 text-[13px] leading-5">{children}</div>
    </section>
  );
}

/** `/admin`: the platform switches at a glance. Only the numbers and states are shown, never a secret. */
export default async function AdminOverviewPage() {
  const admin = await requirePlatformAdmin();
  const overview = await getAdminOverview(admin);
  if (!overview) notFound();
  const { accountCreation, mail, signup, userCount } = overview;

  return (
    <PageContainer className="space-y-6 px-0 pt-5 sm:px-0 sm:pt-6">
      <PageHeader
        title="Administration"
        description="Accounts and platform settings. This area is visible only to platform administrators."
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <Panel
          title="Accounts"
          status={
            <Link href="/admin/users" className={buttonVariants({ variant: "outline", size: "sm", className: "h-9" })}>
              Manage accounts
            </Link>
          }
        >
          <p>
            <span className="text-foreground text-2xl font-semibold tabular-nums" data-testid="user-count">
              {userCount === null ? "Unknown" : userCount}
            </span>{" "}
            {userCount === null ? "(the account count could not be read)" : "sign-in accounts"}
          </p>
        </Panel>

        <Panel
          title="Account creation in the app"
          status={
            <Badge variant={accountCreation === "on" ? "success" : "warning"}>
              {accountCreation === "on" ? "ON" : "OFF"}
            </Badge>
          }
        >
          <p>
            {accountCreation === "on"
              ? "Administrators can create accounts here and issue one-time temporary passwords."
              : "The administrator key is not set on the server, so accounts cannot be created from this screen. Create them in the Auth dashboard, or set the key (see the runbook)."}
          </p>
        </Panel>

        <Panel
          title="Sign-up by e-mail"
          status={
            <Badge variant={signup.state === "open" ? "info" : "neutral"}>
              {signup.state === "open" ? "Open" : "Closed"}
            </Badge>
          }
        >
          <p>
            {signup.state === "open"
              ? "Anyone can create an account from the sign-in page."
              : "People can only sign in to an account an administrator created for them."}
            {signup.checked ? "" : " The Auth server could not be asked, so this shows the safe default."}
          </p>
          <p>One switch controls this: the Auth server&apos;s sign-up setting.</p>
        </Panel>

        <Panel
          title="E-mail"
          status={
            <Badge variant={mail.configured ? "success" : "warning"}>
              {mail.configured ? "Configured" : "Not configured"}
            </Badge>
          }
        >
          {mail.configured ? (
            <>
              <p>Sender: {mail.from ?? "not set"}</p>
              <p>Server: {mail.host ?? "not set"}</p>
              <p>Administrator alerts go to: {mail.alertRecipient ?? "no address set"}</p>
            </>
          ) : (
            <p>No e-mail server is set up. Administrator alerts are written to the server log only.</p>
          )}
          <div className="pt-2">
            <TestEmailForm address={admin.email} />
          </div>
        </Panel>
      </div>
    </PageContainer>
  );
}
