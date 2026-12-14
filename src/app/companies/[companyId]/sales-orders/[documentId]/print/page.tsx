import type { Metadata } from "next";
import { DocumentPrintPage } from "../../../_documents/print-page";

export const metadata: Metadata = { title: "Print Sales order" };

/** The printable sales order: the shared print page (`_documents/print-page.tsx`) for this kind. */
export default function PrintSalesOrderRoute(props: { params: Promise<{ companyId: string; documentId: string }> }) {
  return <DocumentPrintPage kind="sales_order" {...props} />;
}
