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
  DOCUMENT_CONVERT_NOUN,
  DOCUMENT_KIND_LABELS,
  DOCUMENT_KIND_PLURALS,
  DOCUMENT_PARTY_LABELS,
  DOCUMENT_SLUGS,
  DOCUMENT_STATUS_LABELS,
  documentNumberLabel,
  documentTitle,
  getDocument,
  getDocumentFormData,
  isDocumentNotice,
  notTaxInvoiceNote,
  type DocumentDetail,
  type DocumentKind,
  type DocumentNotice,
} from "@/modules/business-documents";
import { one } from "../invoices/format";
import { lineFromSaved, type PartyChoice } from "../invoices/invoice-model";
import { DocumentConvertForm, DocumentReviseButton, DocumentStatusPanel } from "./document-actions";
import { DocumentForm } from "./document-form";
import { DocumentLinks, DocumentSheet } from "./document-view";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const actionLink = cn(buttonVariants({ variant: "outline", size: "sm" }), "h-10 sm:h-8");

/**
 * What a page shows after an action sent the person here: fixed words and the facts of the document, never URL text, with the
 * next things a person usually wants to do.
 */
function noticeContent(
  notice: DocumentNotice,
  doc: DocumentDetail,
  base: string,
  section: string,
  canCreate: boolean,
): { text: ReactNode; actions?: ReactNode } | null {
  const noun = DOCUMENT_KIND_LABELS[doc.kind].toLowerCase();
  switch (notice) {
    case "saved":
      return { text: "Draft saved. Keep editing it, or issue it when it is ready." };
    case "issued":
      return {
        text: (
          <>
            <p className="font-medium">
              Issued as {documentNumberLabel(doc.number)}. It is kept as it is: to change it, revise it.
            </p>
            <p className="text-muted-foreground text-xs">
              Nothing was posted: a {noun} is not a tax invoice and does not change your books.
            </p>
          </>
        ),
        actions: (
          <>
            <Link className={actionLink} href={`${section}/${doc.id}/print`}>
              Print
            </Link>
            {canCreate ? (
              <Link className={actionLink} href={`${section}/new`}>
                <Icon name="plus" className="size-3.5" />
                New {noun}
              </Link>
            ) : null}
          </>
        ),
      };
    case "revised":
      return {
        text: `A new draft was created from the earlier ${noun}. Change what you need, then issue it: it then takes the place of the earlier one, which is kept.`,
      };
    case "converted":
      return {
        text: (
          <>
            A {DOCUMENT_CONVERT_NOUN[doc.kind]} draft was created from this {noun}. Nothing is posted until you review
            and post it.
          </>
        ),
        actions: doc.converted ? (
          <Link className={actionLink} href={`${base}/invoices/${doc.converted.id}`}>
            Open the draft
          </Link>
        ) : null,
      };
    case "accepted":
    case "rejected":
    case "expired":
    case "confirmed":
    case "cancelled":
      return { text: `Marked as ${DOCUMENT_STATUS_LABELS[notice].toLowerCase()}. Nothing in your books changed.` };
    case "discarded":
      return null;
    default:
      return null;
  }
}

/**
 * One quotation, sales order or purchase order. `companyId` and `documentId` are a SELECTION HINT and a TARGET (tenant-input
 * reviews TIR-002 / TIR-076): membership and `vouchers.view` are verified in the database, which resolves the document inside
 * the verified company (anything else, including a document of another kind than this route's, is the same generic 404). A
 * DRAFT opens in the entry form; an issued document is read-only and has no edit control at all: the only way to change it is
 * to revise it, which creates a new draft and keeps the original. Nothing here posts or changes stock.
 */
export async function DocumentDetailPage({
  kind,
  params,
  searchParams,
}: {
  kind: DocumentKind;
  params: Promise<{ companyId: string; documentId: string }>;
  searchParams: Promise<{ notice?: string | string[] }>;
}) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId, documentId } = await params;
  if (!UUID.test(documentId)) notFound();
  const noticeParam = one((await searchParams).notice);
  const view = await getDocument(user, companyId, documentId);
  if (!view || view.document.kind !== kind) notFound();
  const { document: doc, permissions, actions } = view;
  const canCreate = permissions.includes("vouchers.create");
  const canViewChart = permissions.includes("accounts.view");
  const base = `/companies/${companyId}`;
  const section = `${base}/${DOCUMENT_SLUGS[kind]}`;
  const label = DOCUMENT_KIND_LABELS[kind];
  const noun = label.toLowerCase();

  const needsForm = (doc.status === "draft" && canCreate) || actions.includes("convert");
  const form = needsForm ? await getDocumentFormData(user, companyId, kind) : null;
  const editing = doc.status === "draft" && canCreate && form !== null;
  const parties: PartyChoice[] =
    editing && form
      ? form.parties.map((p) => ({
          id: p.id,
          name: p.name,
          code: p.code,
          path: DOCUMENT_PARTY_LABELS[kind],
          gstState: p.gstState,
        }))
      : [];
  // GST: the saved place of supply counts as "chosen" only when it differs from what the default would be now.
  const defaultPlace =
    editing && form ? (form.parties.find((p) => p.id === doc.party.id)?.gstState ?? form.gst.companyState) : null;
  const chosenPlace = doc.gst && doc.gst.place !== defaultPlace ? doc.gst.place : "";
  const convertLedgers = (form?.ledgers ?? [])
    .filter((l) => l.id !== form?.inventoryLedgerId)
    .map((l) => ({ id: l.id, name: l.name, path: l.path }));

  const description =
    doc.status === "discarded"
      ? "This draft was discarded. It was never numbered and it stays in the audit history."
      : doc.status === "draft"
        ? `${notTaxInvoiceNote(kind)} A draft can be changed freely until it is issued.`
        : `${notTaxInvoiceNote(kind)} An issued ${noun} is never edited: revise it to change it; the original is kept.`;
  const notice = isDocumentNotice(noticeParam) ? noticeContent(noticeParam, doc, base, section, canCreate) : null;

  const canStatus = ["accept", "reject", "expire", "confirm", "cancel"].some((a) =>
    (actions as readonly string[]).includes(a),
  );
  const canRevise = actions.includes("revise");
  const canConvert = actions.includes("convert") && form !== null;
  const showActions = canStatus || canRevise || canConvert;

  return (
    <div className="space-y-5">
      <div className="space-y-5">
        <PageHeader
          title={doc.status === "discarded" ? `${label} (discarded draft)` : documentTitle(kind, doc.number)}
          back={{ href: section, label: `Back to ${DOCUMENT_KIND_PLURALS[kind].toLowerCase()}` }}
          description={description}
          actions={
            <>
              <Link className={actionLink} href={`${section}/${doc.id}/print`}>
                Print
              </Link>
              {!notice && canCreate && doc.status !== "draft" && doc.status !== "discarded" ? (
                <Link className={actionLink} href={`${section}/new`}>
                  <Icon name="plus" className="size-3.5" />
                  New {noun}
                </Link>
              ) : null}
            </>
          }
        />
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

      {doc.status === "draft" && doc.revises ? (
        <Alert variant="info">
          This draft revises{" "}
          <Link className="font-medium underline underline-offset-4" href={`${section}/${doc.revises.id}`}>
            {noun} {documentNumberLabel(doc.revises.number)}
          </Link>
          . Issuing it gives it a new number and marks that one superseded; that one is kept as it is.
        </Alert>
      ) : null}

      {doc.status === "superseded" && doc.revisedBy ? (
        <Alert variant="info">
          This {noun} was superseded by{" "}
          <Link className="font-medium underline underline-offset-4" href={`${section}/${doc.revisedBy.id}`}>
            {doc.revisedBy.number ?? "its revision"}
          </Link>
          . It is kept exactly as it was issued.
        </Alert>
      ) : null}

      {editing && form ? (
        <DocumentForm
          companyId={companyId}
          documentId={doc.id}
          kind={kind}
          initial={{
            partyId: doc.party.id,
            partyName: doc.party.name,
            date: doc.date,
            validUntil: doc.validUntil ?? "",
            deliveryDate: doc.deliveryDate ?? "",
            notes: doc.notes ?? "",
            placeOfSupply: chosenPlace,
            lines: doc.lines.map((l, i) =>
              lineFromSaved(`line-${i}`, {
                description: l.description,
                quantity: l.quantity,
                rate: l.rate,
                ledgerId: "",
                ledgerName: "",
                itemId: l.itemId,
                itemName: l.itemName,
                taxRateId: l.taxRateId,
                taxRatePercent: l.taxRatePercent,
                taxRateName: l.taxRateName,
                hsnSac: l.hsnSac,
              }),
            ),
          }}
          parties={parties}
          items={form.items}
          gst={form.gst}
          years={form.years}
        />
      ) : (
        <DocumentSheet document={doc} base={base} canViewParty={canViewChart} />
      )}

      {showActions ? (
        <section aria-labelledby="actions-heading" className="bg-card rounded-lg border">
          <div className="border-b px-4 py-3 sm:px-5">
            <h2 id="actions-heading" className="text-[15px] font-semibold">
              What you can do with this {noun}
            </h2>
            <p className="text-muted-foreground mt-0.5 text-sm">
              Nothing here posts to your books or changes your stock. Creating an invoice or bill only makes a draft for
              you to review.
            </p>
          </div>
          <div className="space-y-6 divide-y px-4 py-4 sm:px-5 [&>*:not(:first-child)]:pt-5">
            {canStatus ? (
              <DocumentStatusPanel companyId={companyId} kind={kind} documentId={doc.id} actions={actions} />
            ) : null}
            {canConvert ? (
              <DocumentConvertForm
                companyId={companyId}
                kind={kind}
                documentId={doc.id}
                ledgers={convertLedgers}
                again={doc.status === "converted"}
              />
            ) : null}
            {canRevise ? <DocumentReviseButton companyId={companyId} kind={kind} documentId={doc.id} /> : null}
          </div>
        </section>
      ) : null}

      <div className="grid items-start gap-4 empty:hidden lg:grid-cols-2 lg:[&>*:only-child]:col-span-2 [&>*]:min-w-0">
        <DocumentLinks document={doc} base={base} kind={kind} />
      </div>
    </div>
  );
}
