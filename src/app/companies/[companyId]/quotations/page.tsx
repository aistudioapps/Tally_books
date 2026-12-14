import type { Metadata } from "next";
import { DocumentListPage } from "../_documents/list-page";

export const metadata: Metadata = { title: "Quotations" };

/** The list of quotations: the shared document list (`_documents/list-page.tsx`) for this kind. */
export default function QuotationListRoute(props: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <DocumentListPage kind="quotation" {...props} />;
}
