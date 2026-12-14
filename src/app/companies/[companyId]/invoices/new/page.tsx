import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Icon } from "@/components/icons";
import { Alert } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import {
  getInvoiceFormData,
  getRoundOffSetting,
  INVOICE_KIND_LABELS,
  INVOICE_KINDS,
  INVOICE_PARTY_LABELS,
  isInvoiceKind,
} from "@/modules/invoices";
import { todayInIndia } from "@/modules/vouchers";
import { CompanyNav } from "../../../_components/company-nav";
import { one } from "../../vouchers/format";
import { InvoiceForm } from "../invoice-form";
import type { PartyChoice } from "../invoice-model";

export const metadata: Metadata = { title: "New invoice" };

const KIND_HELP = {
  sales: "Bill a customer for goods or services: the customer owes you the total.",
  purchase: "Record what a supplier billed you: you owe the supplier the total.",
} as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A new sales invoice or purchase bill (`?kind=sales` or `?kind=purchase`). `companyId` is a SELECTION HINT (tenant-input
 * review TIR-002); membership and `vouchers.create` are verified in the database. `party` (from the Parties page) only
 * pre-selects a party and is used only when it is one of the company's own parties the database returned. Nothing is saved
 * until "Save draft".
 */
export default async function NewInvoicePage({
  params,
  searchParams,
}: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<{ kind?: string | string[]; party?: string | string[] }>;
}) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const sp = await searchParams;
  const kindParam = one(sp.kind);
  const base = `/companies/${companyId}/invoices`;

  if (!isInvoiceKind(kindParam)) {
    // Which kind? The same 404 as everywhere for someone who may not create vouchers.
    const gate = await getInvoiceFormData(user, companyId, "sales");
    if (!gate) notFound();
    return (
      <div className="space-y-6">
        <div className="space-y-5">
          <PageHeader
            title="New invoice or bill"
            back={{ href: base, label: "Back to invoices" }}
            description="Choose what to enter."
          />
          <CompanyNav companyId={companyId} permissions={gate.permissions} current="/invoices" />
        </div>
        <ul aria-label="Kinds of document" className="grid gap-3 sm:grid-cols-2">
          {INVOICE_KINDS.map((k) => (
            <li key={k}>
              <Link
                href={`${base}/new?kind=${k}`}
                className="bg-card hover:border-primary/50 hover:bg-accent/40 focus-visible:ring-ring group flex h-full items-start justify-between gap-3 rounded-lg border p-4 outline-none transition-colors focus-visible:ring-2"
              >
                <span className="min-w-0">
                  <span className="block text-[15px] font-semibold">New {INVOICE_KIND_LABELS[k].toLowerCase()}</span>
                  <span className="text-muted-foreground mt-0.5 block text-sm">{KIND_HELP[k]}</span>
                </span>
                <Icon
                  name="arrow-right"
                  className="text-muted-foreground group-hover:text-primary mt-1 size-4 shrink-0 transition-colors"
                />
              </Link>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  const data = await getInvoiceFormData(user, companyId, kindParam);
  if (!data) notFound();
  const canUpdateCompany = data.permissions.includes("company.update");
  const canPost = data.permissions.includes("vouchers.post");
  const needsGroups = data.roundOff === null && canUpdateCompany;
  const setting = needsGroups ? await getRoundOffSetting(user, companyId) : null;
  const partyHint = one(sp.party);
  const preselected =
    partyHint && UUID.test(partyHint) ? data.parties.find((p) => p.id === partyHint.toLowerCase()) : undefined;

  const parties: PartyChoice[] = data.parties.map((p) => ({
    id: p.id,
    name: p.name,
    code: p.code,
    path: INVOICE_PARTY_LABELS[p.kind === "customer" ? "sales" : "purchase"],
    gstState: p.gstState,
  }));
  const kindLabel = INVOICE_KIND_LABELS[kindParam];

  return (
    <div className="space-y-6">
      <div className="space-y-5">
        <PageHeader
          title={`New ${kindLabel.toLowerCase()}`}
          back={{ href: base, label: "Back to invoices" }}
          description="A draft is not part of your books until it is posted. Amounts are exact: nothing is rounded except the final total, to the whole rupee."
        />
        <CompanyNav companyId={companyId} permissions={data.permissions} current="/invoices" />
      </div>
      {data.parties.length === 0 ? (
        <Alert variant="warning" role="status">
          You have no active customers or suppliers yet, so there is nobody to bill.{" "}
          <Link className="font-medium underline underline-offset-4" href={`/companies/${companyId}/parties`}>
            Add a party first
          </Link>
          .
        </Alert>
      ) : null}
      {data.ledgers.length === 0 ? (
        <Alert variant="warning" role="status">
          There are no active ledgers to choose from.{" "}
          <Link className="font-medium underline underline-offset-4" href={`/companies/${companyId}/accounts`}>
            Add ledgers in Accounts first
          </Link>
          .
        </Alert>
      ) : null}
      <InvoiceForm
        companyId={companyId}
        voucherId={null}
        kind={kindParam}
        kindLabel={kindLabel}
        partyLabel={INVOICE_PARTY_LABELS[kindParam]}
        initial={{
          partyId: preselected?.id ?? "",
          partyName: preselected?.name ?? "",
          date: todayInIndia(),
          dueDate: "",
          partyReference: "",
          notes: "",
          placeOfSupply: "",
          lines: [],
        }}
        parties={parties}
        ledgers={data.ledgers}
        items={data.items}
        inventoryLedgerId={data.inventoryLedgerId}
        stockLedgersChosen={data.stockLedgersChosen}
        negativeStockAllowed={data.negativeStockAllowed}
        gst={data.gst}
        years={data.years}
        roundOff={data.roundOff}
        roundOffGroups={(setting?.groups ?? []).map((g) => ({ id: g.id, label: g.path }))}
        canUpdateCompany={canUpdateCompany}
        canPost={canPost}
      />
    </div>
  );
}
