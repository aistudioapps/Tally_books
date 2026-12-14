import type { Metadata } from "next";
import { DocumentNewPage } from "../../_documents/new-page";

export const metadata: Metadata = { title: "New Quotation" };

/** A new quotation: the shared document form (`_documents/new-page.tsx`) for this kind. */
export default function NewQuotationRoute(props: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<{ party?: string | string[] }>;
}) {
  return <DocumentNewPage kind="quotation" {...props} />;
}
