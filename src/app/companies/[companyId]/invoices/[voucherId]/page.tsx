import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { Alert } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { cn } from "@/lib/utils";
import {
  getInvoice,
  getInvoiceFormData,
  getRoundOffSetting,
  INVOICE_DOCUMENT_TITLES,
  INVOICE_KIND_LABELS,
  INVOICE_PARTY_LABELS,
  invoiceNumberLabel,
  invoiceTitle,
  isInvoiceNotice,
  type InvoiceDetail,
  type InvoiceNotice,
} from "@/modules/invoices";
import { listNotesOfInvoice } from "@/modules/credit-debit-notes";
import { todayInIndia } from "@/modules/vouchers";
import { CompanyNav } from "../../../_components/company-nav";
import { InvoiceNotesCard } from "../../_notes/invoice-notes-card";
import { one } from "../format";
import { InvoicePostButton } from "../invoice-detail-actions";
import { InvoiceForm } from "../invoice-form";
import { lineFromSaved, type PartyChoice } from "../invoice-model";
import { InvoiceCorrections, InvoiceDocument, PaymentCard, PostingsCard, RelatedInvoices } from "../invoice-view";

export const metadata: Metadata = { title: "Invoice" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const actionLink = cn(buttonVariants({ variant: "outline", size: "sm" }), "h-10 sm:h-8");

/**
 * What a page shows after an action sent the person here: fixed words and the facts of the invoice, never URL text, with
 * the next things a person usually wants to do (only what this person may do).
 */
function noticeContent(
  notice: InvoiceNotice,
  invoice: InvoiceDetail,
  base: string,
  can: { create: boolean; reverse: boolean },
): { text: ReactNode; actions?: ReactNode } | null {
  const noun = INVOICE_DOCUMENT_TITLES[invoice.kind].toLowerCase();
  switch (notice) {
    case "saved":
      return { text: "Draft saved. Keep editing it, or post it when it is ready." };
    case "posted":
      return {
        text: (
          <>
            <p className="font-medium">Posted as {invoiceNumberLabel(invoice.number)}. It is now part of your books.</p>
            <p className="text-muted-foreground text-xs">
              It can no longer be edited; a mistake is corrected by reversing it.
            </p>
          </>
        ),
        actions: (
          <>
            {can.create ? (
              <Link className={actionLink} href={`${base}/invoices/new?kind=${invoice.kind}`}>
                <Icon name="plus" className="size-3.5" />
                New {INVOICE_KIND_LABELS[invoice.kind].toLowerCase()}
              </Link>
            ) : null}
            <Link className={actionLink} href={`${base}/invoices/${invoice.id}/print`}>
              Print
            </Link>
            <Link className={actionLink} href={`${base}/invoices`}>
              All invoices
            </Link>
            {can.reverse && !invoice.reversedBy ? (
              <Link className={actionLink} href="#corrections">
                <Icon name="undo" className="size-3.5" />
                Reverse
              </Link>
            ) : null}
          </>
        ),
      };
    case "reversed":
      return {
        text: (
          <>
            {noun.charAt(0).toUpperCase() + noun.slice(1)} reversed.
            {invoice.reversedBy ? (
              <>
                {" "}
                The reversal is{" "}
                <Link
                  className="font-medium underline underline-offset-4"
                  href={`${base}/vouchers/${invoice.reversedBy.id}`}
                >
                  voucher {invoiceNumberLabel(invoice.reversedBy.number)}
                </Link>
                .
              </>
            ) : null}{" "}
            The original is kept unchanged.
          </>
        ),
        actions:
          can.create && invoice.reversedBy && !invoice.replacedBy ? (
            <Link className={actionLink} href="#corrections">
              Replace it
            </Link>
          ) : null,
      };
    case "replacement":
      return { text: `Replacement draft created from the reversed ${noun}. Fix what was wrong, then post it.` };
    default:
      return null;
  }
}

/**
 * One sales invoice or purchase bill. `companyId` and `voucherId` are a SELECTION HINT and a TARGET (tenant-input reviews
 * TIR-002 / TIR-004): membership and `vouchers.view` are verified in the database, which resolves the invoice inside the
 * verified company (anything else, including a reversal voucher, which has no invoice header, is the same generic 404). A
 * DRAFT opens in the entry form; a POSTED invoice is read-only and has no edit control at all: the only way to correct it
 * is to reverse it and post a replacement.
 */
export default async function InvoicePage({
  params,
  searchParams,
}: {
  params: Promise<{ companyId: string; voucherId: string }>;
  searchParams: Promise<{ notice?: string | string[] }>;
}) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId, voucherId } = await params;
  if (!UUID.test(voucherId)) notFound();
  const noticeParam = one((await searchParams).notice);
  const view = await getInvoice(user, companyId, voucherId);
  if (!view) notFound();
  const { invoice, permissions } = view;
  const canCreate = permissions.includes("vouchers.create");
  const canPost = permissions.includes("vouchers.post");
  const canReverse = permissions.includes("vouchers.reverse");
  const canUpdateCompany = permissions.includes("company.update");
  const canViewChart = permissions.includes("accounts.view");
  const base = `/companies/${companyId}`;
  const section = `${base}/invoices`;

  const form = invoice.status === "draft" && canCreate ? await getInvoiceFormData(user, companyId, invoice.kind) : null;
  const setting = form && form.roundOff === null && canUpdateCompany ? await getRoundOffSetting(user, companyId) : null;
  const parties: PartyChoice[] = form
    ? form.parties.map((p) => ({
        id: p.id,
        name: p.name,
        code: p.code,
        path: INVOICE_PARTY_LABELS[p.kind === "customer" ? "sales" : "purchase"],
        gstState: p.gstState,
      }))
    : [];
  // GST (Phase 4): the saved place of supply counts as "chosen" only when it differs from what the default would be now.
  const defaultPlace = form
    ? (form.parties.find((p) => p.id === invoice.party.id)?.gstState ?? form.gst.companyState)
    : null;
  const chosenPlace = invoice.gst && invoice.gst.place !== defaultPlace ? invoice.gst.place : "";

  // Credit / debit notes (Phase 3d): the notes raised against a POSTED invoice or bill (a draft has none).
  const notes = invoice.status === "posted" ? await listNotesOfInvoice(user, companyId, invoice.id) : null;

  const title = invoiceTitle(invoice.kind, invoice.number);
  const noun = INVOICE_DOCUMENT_TITLES[invoice.kind].toLowerCase();
  const description =
    invoice.status === "posted"
      ? `A posted ${noun} is never edited. To correct it, reverse it and post a replacement; the original and its history are kept.`
      : invoice.status === "discarded"
        ? "This draft was discarded. It never reached your books."
        : "A draft is not part of your books until it is posted. You can change it freely until then.";
  const notice = isInvoiceNotice(noticeParam)
    ? noticeContent(noticeParam, invoice, base, { create: canCreate, reverse: canReverse })
    : null;
  const ageingHref =
    canViewChart && invoice.payment
      ? `${base}/reports/ageing?kind=${invoice.kind === "sales" ? "receivables" : "payables"}`
      : null;

  return (
    <div className="space-y-5">
      <div className="space-y-5">
        <PageHeader
          title={invoice.status === "discarded" ? `${INVOICE_DOCUMENT_TITLES[invoice.kind]} (discarded draft)` : title}
          back={{ href: section, label: "Back to invoices" }}
          description={description}
          actions={
            <>
              <Link className={actionLink} href={`${section}/${invoice.id}/print`}>
                Print
              </Link>
              {!notice && invoice.status === "posted" && canCreate ? (
                <Link className={actionLink} href={`${section}/new?kind=${invoice.kind}`}>
                  <Icon name="plus" className="size-3.5" />
                  New {INVOICE_KIND_LABELS[invoice.kind].toLowerCase()}
                </Link>
              ) : null}
            </>
          }
        />
        <CompanyNav companyId={companyId} permissions={permissions} current="/invoices" />
      </div>

      {notice ? (
        <Alert variant="success" role="status" className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 items-start gap-2.5">
            <Icon name="check" className="text-success mt-0.5 size-4 shrink-0" />
            <div className="min-w-0">{notice.text}</div>
          </div>
          {notice.actions ? <div className="flex flex-wrap items-center gap-2">{notice.actions}</div> : null}
        </Alert>
      ) : null}

      {invoice.status === "draft" && invoice.replaces ? (
        <Alert variant="info">
          This draft replaces{" "}
          <Link className="font-medium underline underline-offset-4" href={`${section}/${invoice.replaces.id}`}>
            {noun} {invoiceNumberLabel(invoice.replaces.number)}
          </Link>
          , which has been reversed. Posting it completes the correction.
        </Alert>
      ) : null}

      {form ? (
        <InvoiceForm
          companyId={companyId}
          voucherId={invoice.id}
          kind={invoice.kind}
          kindLabel={INVOICE_KIND_LABELS[invoice.kind]}
          partyLabel={INVOICE_PARTY_LABELS[invoice.kind]}
          initial={{
            partyId: invoice.party.id,
            partyName: invoice.party.name,
            date: invoice.date,
            dueDate: invoice.dueDate ?? "",
            partyReference: invoice.partyReference ?? "",
            notes: invoice.notes ?? "",
            placeOfSupply: chosenPlace,
            lines: invoice.lines.map((l, i) => lineFromSaved(`line-${i}`, l)),
          }}
          parties={parties}
          ledgers={form.ledgers}
          items={form.items}
          inventoryLedgerId={form.inventoryLedgerId}
          stockLedgersChosen={form.stockLedgersChosen}
          negativeStockAllowed={form.negativeStockAllowed}
          gst={form.gst}
          years={form.years}
          roundOff={form.roundOff}
          roundOffGroups={(setting?.groups ?? []).map((g) => ({ id: g.id, label: g.path }))}
          canUpdateCompany={canUpdateCompany}
          canPost={canPost}
        />
      ) : (
        <InvoiceDocument invoice={invoice} base={base} canViewParty={canViewChart} />
      )}

      {invoice.status === "draft" && !form && canPost ? (
        <section aria-labelledby="post-heading" className="bg-card space-y-2 rounded-lg border p-4 sm:p-5">
          <h2 id="post-heading" className="text-[15px] font-semibold">
            Post this draft
          </h2>
          <p className="text-muted-foreground text-sm">
            Posting gives the {noun} its number and adds it to your books. It must fall in an open financial year.
          </p>
          <InvoicePostButton companyId={companyId} voucherId={invoice.id} />
        </section>
      ) : null}

      {invoice.status === "discarded" ? null : (
        <div className="grid items-start gap-4 lg:grid-cols-2 [&>*]:min-w-0">
          <PostingsCard
            invoice={invoice}
            voucherHref={invoice.status === "posted" ? `${base}/vouchers/${invoice.id}` : null}
          />
          <div className="space-y-4">
            <PaymentCard invoice={invoice} ageingHref={ageingHref} />
          </div>
        </div>
      )}

      {notes ? (
        <InvoiceNotesCard
          notes={notes}
          base={base}
          invoiceId={invoice.id}
          canCreate={canCreate}
          invoiceReversed={invoice.reversedBy !== null}
        />
      ) : null}

      <div className="grid items-start gap-4 empty:hidden lg:grid-cols-2 lg:[&>*:only-child]:col-span-2 [&>*]:min-w-0">
        <RelatedInvoices invoice={invoice} base={base} />
        <InvoiceCorrections
          invoice={invoice}
          companyId={companyId}
          today={todayInIndia()}
          canReverse={canReverse}
          canCreate={canCreate}
        />
      </div>
    </div>
  );
}
