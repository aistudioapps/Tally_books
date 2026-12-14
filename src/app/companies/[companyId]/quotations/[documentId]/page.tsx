import type { Metadata } from "next";
import { DocumentDetailPage } from "../../_documents/detail-page";

export const metadata: Metadata = { title: "Quotation" };

/** One quotation: the shared document page (`_documents/detail-page.tsx`) for this kind. */
export default function QuotationDetailRoute(props: {
  params: Promise<{ companyId: string; documentId: string }>;
  searchParams: Promise<{ notice?: string | string[] }>;
}) {
  return <DocumentDetailPage kind="quotation" {...props} />;
}
