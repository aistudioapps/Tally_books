import type { Metadata } from "next";
import { DocumentPrintPage } from "../../../_documents/print-page";

export const metadata: Metadata = { title: "Print Quotation" };

/** The printable quotation: the shared print page (`_documents/print-page.tsx`) for this kind. */
export default function PrintQuotationRoute(props: { params: Promise<{ companyId: string; documentId: string }> }) {
  return <DocumentPrintPage kind="quotation" {...props} />;
}
