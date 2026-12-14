import type { Metadata } from "next";
import { DocumentNewPage } from "../../_documents/new-page";

export const metadata: Metadata = { title: "New Sales order" };

/** A new sales order: the shared document form (`_documents/new-page.tsx`) for this kind. */
export default function NewSalesOrderRoute(props: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<{ party?: string | string[] }>;
}) {
  return <DocumentNewPage kind="sales_order" {...props} />;
}
