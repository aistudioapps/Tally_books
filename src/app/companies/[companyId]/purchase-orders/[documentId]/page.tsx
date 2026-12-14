import type { Metadata } from "next";
import { DocumentDetailPage } from "../../_documents/detail-page";

export const metadata: Metadata = { title: "Purchase order" };

/** One purchase order: the shared document page (`_documents/detail-page.tsx`) for this kind. */
export default function PurchaseOrderDetailRoute(props: {
  params: Promise<{ companyId: string; documentId: string }>;
  searchParams: Promise<{ notice?: string | string[] }>;
}) {
  return <DocumentDetailPage kind="purchase_order" {...props} />;
}
