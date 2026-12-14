import type { Metadata } from "next";
import { DocumentListPage } from "../_documents/list-page";

export const metadata: Metadata = { title: "Purchase orders" };

/** The list of purchase orders: the shared document list (`_documents/list-page.tsx`) for this kind. */
export default function PurchaseOrderListRoute(props: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <DocumentListPage kind="purchase_order" {...props} />;
}
