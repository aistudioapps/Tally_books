import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { Table, TableWrap, TBody, Td, Th, THead } from "@/components/ui/table";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { gstStateLabel } from "@/lib/gst/states";
import { Money, formatInr } from "@/lib/money";
import { getPartyTax } from "@/modules/gst";
import {
  balanceLabel,
  getPartyView,
  isDirection,
  PARTY_KIND_LABELS,
  readableDate,
  RECENT_POSTINGS,
  todayInIndia,
} from "@/modules/parties";
import { CompanyNav } from "../../../_components/company-nav";
import { PartyTaxForm } from "../../settings/gst/gst-forms";
import { MoneyPanel } from "../money-form";
import { UnmarkPartyForm } from "../party-forms";
import { partyInitials } from "../party-model";

export const metadata: Metadata = { title: "Party" };

/** An amount from the database (a decimal string) as "₹12,34,567.89"; never goes through a JavaScript number. */
function rupees(text: string): string {
  const parsed = Money.tryParse(text);
  return parsed.ok ? formatInr(parsed.value, { symbol: true }) : text;
}

/** A posting's side: blank when it is zero (a line is a debit OR a credit). */
function side(text: string): string {
  const parsed = Money.tryParse(text);
  return parsed.ok && parsed.value.isZero() ? "" : rupees(text);
}

/** The card that opens the page: who it is, what the balance is in plain words, and (inside it) the money buttons. */
function Hero({ children }: { children: ReactNode }) {
  return <div className="bg-card rounded-lg border p-4 sm:p-5">{children}</div>;
}

/**
 * One party: its balance in plain words, receive / pay buttons and the latest postings (D-054). `companyId` is a
 * SELECTION HINT (TIR-002) and `ledgerId` names the TARGET party (TIR-004): both are resolved inside the verified
 * company by the database, and anything else is the same generic 404. Balances and postings are shown only to people
 * who may view vouchers.
 */
export default async function PartyPage({
  params,
  searchParams,
}: {
  params: Promise<{ companyId: string; ledgerId: string }>;
  searchParams: Promise<{ action?: string | string[] }>;
}) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId, ledgerId } = await params;
  const sp = await searchParams;
  const view = await getPartyView(user, companyId, ledgerId);
  if (!view) notFound();

  const { party, balance, postings } = view;
  const canManage = view.permissions.includes("accounts.manage");
  const canCreate = view.permissions.includes("vouchers.create");
  const canPost = view.permissions.includes("vouchers.post");
  const canViewVouchers = view.permissions.includes("vouchers.view");
  const base = `/companies/${companyId}`;
  // GST details (Phase 4): shown when the company charges tax, or when the party already has some. Needs accounts.view.
  const tax = await getPartyTax(user, companyId, ledgerId);
  const showTax = tax !== null && (tax.companyCharges || tax.gstin !== null || tax.stateCode !== null);
  const action = Array.isArray(sp.action) ? sp.action[0] : sp.action;
  const initial = isDirection(action) ? action : null;
  // The type and code are in the card below; the header says where the ledger sits in the chart.
  const subtitle = party.groupPath;

  const heroContent = (
    <div className="flex min-w-0 items-center gap-4">
      <span
        aria-hidden="true"
        className="bg-accent text-accent-foreground grid size-12 shrink-0 place-items-center rounded-full text-base font-semibold"
      >
        {partyInitials(party.name)}
      </span>
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Badge variant={party.kind === "customer" ? "info" : "neutral"}>{PARTY_KIND_LABELS[party.kind]}</Badge>
          {party.isActive ? null : <Badge variant="warning">Inactive</Badge>}
          {party.code ? <span className="text-muted-foreground font-mono text-xs">{party.code}</span> : null}
        </div>
        {balance ? (
          <dl>
            <dt className="text-muted-foreground text-xs">Balance</dt>
            <dd className="flex flex-wrap items-baseline gap-x-2.5">
              <span
                className={
                  balance.side === "debit"
                    ? "text-success text-sm font-medium"
                    : balance.side === "credit"
                      ? "text-destructive text-sm font-medium"
                      : "text-muted-foreground text-lg font-semibold"
                }
              >
                {balanceLabel(party.kind, balance.side)}
              </span>
              {balance.side === "zero" ? null : (
                <span className="text-2xl font-semibold tabular-nums">{rupees(balance.amount)}</span>
              )}
            </dd>
          </dl>
        ) : (
          <p className="text-muted-foreground text-sm">Balances are shown to people who may view vouchers.</p>
        )}
        {party.description ? <p className="text-muted-foreground text-[13px]">{party.description}</p> : null}
      </div>
    </div>
  );

  return (
    <div className="space-y-4">
      <div className="space-y-4">
        <PageHeader
          title={party.name}
          back={{ href: `${base}/parties`, label: "All parties" }}
          description={subtitle}
          actions={
            canViewVouchers ? (
              <>
                {canCreate && party.isActive ? (
                  <Button asChild className="h-11 sm:h-9">
                    <Link
                      href={`${base}/invoices/new?kind=${party.kind === "customer" ? "sales" : "purchase"}&party=${party.id}`}
                    >
                      {party.kind === "customer" ? "New sales invoice" : "New purchase bill"}
                    </Link>
                  </Button>
                ) : null}
                <Button asChild variant="outline" className="h-11 sm:h-9">
                  <Link href={`${base}/invoices?party=${party.id}`}>Invoices</Link>
                </Button>
                <Button asChild variant="outline" className="h-11 sm:h-9">
                  <Link href={`${base}/reports/ledger?ledgerId=${party.id}`}>Full statement</Link>
                </Button>
              </>
            ) : null
          }
        />
        <CompanyNav companyId={companyId} permissions={view.permissions} current="/parties" />
      </div>

      {canCreate && party.isActive ? (
        <MoneyPanel
          companyId={companyId}
          partyId={party.id}
          partyName={party.name}
          accounts={view.cashOrBank.map((a) => ({ id: a.id, label: a.name, hint: a.groupPath }))}
          defaultDate={todayInIndia()}
          initial={initial}
          initialKey={crypto.randomUUID()}
          canPost={canPost}
          canViewVouchers={canViewVouchers}
          canOpenYears={view.permissions.includes("fy.view")}
          accountsHref={`${base}/accounts`}
          hero={heroContent}
        />
      ) : (
        <>
          <Hero>{heroContent}</Hero>
          {canCreate ? (
            <Alert variant="info" className="px-3 py-2 text-[13px]">
              This party&apos;s ledger is inactive, so money cannot be recorded against it. Re-activate it under
              Accounts first.
            </Alert>
          ) : null}
        </>
      )}

      {postings ? (
        <section aria-labelledby="postings-heading" className="space-y-2">
          <div className="space-y-0.5">
            <h2 id="postings-heading" className="text-[15px] font-semibold">
              Recent postings
            </h2>
            <p className="text-muted-foreground text-[13px]">
              The latest {RECENT_POSTINGS} posted entries for this party, newest first. Drafts are not included.
            </p>
          </div>
          {postings.length === 0 ? (
            <div className="bg-card rounded-lg border border-dashed px-6 py-8 text-center">
              <p className="text-sm font-semibold">Nothing has been posted for this party yet.</p>
            </div>
          ) : (
            <TableWrap className="rounded-lg shadow-none">
              <Table aria-label={`Recent postings for ${party.name}`} className="text-[13px]">
                <THead>
                  <tr>
                    <Th className="px-3 py-2 text-xs">Date</Th>
                    <Th className="px-3 py-2 text-xs">Voucher</Th>
                    <Th className="px-3 py-2 text-xs">Narration</Th>
                    <Th className="px-3 py-2 text-right text-xs">Debit</Th>
                    <Th className="px-3 py-2 text-right text-xs">Credit</Th>
                  </tr>
                </THead>
                <TBody>
                  {postings.map((p, index) => (
                    <tr key={`${p.voucherId}-${index}`} className="hover:bg-muted/40">
                      <Td className="px-3 py-2 align-middle whitespace-nowrap">{readableDate(p.date)}</Td>
                      <Td className="px-3 py-2 align-middle whitespace-nowrap">
                        <Link
                          href={`${base}/vouchers/${p.voucherId}`}
                          className="focus-visible:ring-ring rounded-sm font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-2"
                        >
                          {p.typeLabel} {p.number}
                        </Link>
                      </Td>
                      <Td className="text-muted-foreground min-w-48 px-3 py-2 align-middle whitespace-normal">
                        {p.narration ?? ""}
                      </Td>
                      <Td className="px-3 py-2 text-right align-middle tabular-nums">{side(p.debit)}</Td>
                      <Td className="px-3 py-2 text-right align-middle tabular-nums">{side(p.credit)}</Td>
                    </tr>
                  ))}
                </TBody>
              </Table>
            </TableWrap>
          )}
        </section>
      ) : null}

      {tax && showTax ? (
        <section aria-labelledby="party-gst-heading" className="bg-card space-y-3 rounded-lg border p-4 sm:p-5">
          <div className="space-y-0.5">
            <h2 id="party-gst-heading" className="text-[15px] font-semibold">
              GST details
            </h2>
            <p className="text-muted-foreground max-w-3xl text-[13px]">
              Optional. The GSTIN is printed on a Tax Invoice. The state decides whether an invoice charges CGST and
              SGST (same state as your company) or IGST (another state); a party with no state is treated as being in
              your company&apos;s state. Not verified by a Chartered Accountant.
            </p>
          </div>
          {canManage ? (
            <PartyTaxForm
              companyId={companyId}
              ledgerId={party.id}
              current={{ gstin: tax.gstin ?? "", state: tax.stateCode ?? "" }}
              companyState={tax.companyState}
            />
          ) : (
            <dl className="grid gap-x-8 gap-y-2 text-sm sm:grid-cols-2" data-testid="party-gst-current">
              <div>
                <dt className="text-muted-foreground text-xs font-medium">GSTIN</dt>
                <dd className="font-medium tabular-nums">{tax.gstin ?? "None"}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground text-xs font-medium">State</dt>
                <dd className="font-medium">{tax.stateCode ? gstStateLabel(tax.stateCode) : "Not set"}</dd>
              </div>
            </dl>
          )}
        </section>
      ) : null}

      {canManage ? (
        <div className="bg-card rounded-lg border p-4 sm:p-5">
          <UnmarkPartyForm companyId={companyId} ledgerId={party.id} />
        </div>
      ) : null}
    </div>
  );
}
