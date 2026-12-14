import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import {
  DOCUMENT_KIND_LABELS,
  DOCUMENT_KIND_PLURALS,
  DOCUMENT_PARTY_KIND,
  DOCUMENT_PARTY_LABELS,
  DOCUMENT_SLUGS,
  getDocumentFormData,
  notTaxInvoiceNote,
  type DocumentKind,
} from "@/modules/business-documents";
import { todayInIndia } from "@/modules/vouchers";
import { one } from "../invoices/format";
import type { PartyChoice } from "../invoices/invoice-model";
import { DocumentForm } from "./document-form";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A new quotation, sales order or purchase order. `companyId` is a SELECTION HINT (tenant-input reviews TIR-002 / TIR-076);
 * membership and `vouchers.create` are verified in the database. `party` (from the Parties page) only pre-selects a party and is
 * used only when it is one of the company's own parties the database returned. Nothing is saved until "Save draft".
 */
export async function DocumentNewPage({
  kind,
  params,
  searchParams,
}: {
  kind: DocumentKind;
  params: Promise<{ companyId: string }>;
  searchParams: Promise<{ party?: string | string[] }>;
}) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const sp = await searchParams;
  const base = `/companies/${companyId}/${DOCUMENT_SLUGS[kind]}`;

  const data = await getDocumentFormData(user, companyId, kind);
  if (!data) notFound();
  const label = DOCUMENT_KIND_LABELS[kind];
  const party = DOCUMENT_PARTY_KIND[kind];
  const partyHint = one(sp.party);
  const preselected =
    partyHint && UUID.test(partyHint) ? data.parties.find((p) => p.id === partyHint.toLowerCase()) : undefined;
  const parties: PartyChoice[] = data.parties.map((p) => ({
    id: p.id,
    name: p.name,
    code: p.code,
    path: DOCUMENT_PARTY_LABELS[kind],
    gstState: p.gstState,
  }));

  return (
    <div className="space-y-6">
      <div className="space-y-5">
        <PageHeader
          title={`New ${label.toLowerCase()}`}
          back={{ href: base, label: `Back to ${DOCUMENT_KIND_PLURALS[kind].toLowerCase()}` }}
          description={`${notTaxInvoiceNote(kind)} A draft can be changed freely; issuing it gives it a number and locks it. Amounts are exact: nothing is rounded except the final total, to the whole rupee.`}
        />
      </div>
      {data.parties.length === 0 ? (
        <Alert variant="warning" role="status">
          You have no active {party}s yet, so there is nobody to prepare this for.{" "}
          <Link className="font-medium underline underline-offset-4" href={`/companies/${companyId}/parties`}>
            Add a {party} first
          </Link>
          .
        </Alert>
      ) : null}
      <DocumentForm
        companyId={companyId}
        documentId={null}
        kind={kind}
        initial={{
          partyId: preselected?.id ?? "",
          partyName: preselected?.name ?? "",
          date: todayInIndia(),
          validUntil: "",
          deliveryDate: "",
          notes: "",
          placeOfSupply: "",
          lines: [],
        }}
        parties={parties}
        items={data.items}
        gst={data.gst}
        years={data.years}
      />
    </div>
  );
}
