import type { Metadata } from "next";
import { DocumentNewPage } from "../../_documents/new-page";

export const metadata: Metadata = { title: "New Purchase order" };

/** A new purchase order: the shared document form (`_documents/new-page.tsx`) for this kind. */
export default function NewPurchaseOrderRoute(props: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<{ party?: string | string[] }>;
}) {
  return <DocumentNewPage kind="purchase_order" {...props} />;
}
