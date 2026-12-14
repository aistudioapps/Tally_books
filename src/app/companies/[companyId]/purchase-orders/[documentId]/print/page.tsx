import type { Metadata } from "next";
import { DocumentPrintPage } from "../../../_documents/print-page";

export const metadata: Metadata = { title: "Print Purchase order" };

/** The printable purchase order: the shared print page (`_documents/print-page.tsx`) for this kind. */
export default function PrintPurchaseOrderRoute(props: { params: Promise<{ companyId: string; documentId: string }> }) {
  return <DocumentPrintPage kind="purchase_order" {...props} />;
}
