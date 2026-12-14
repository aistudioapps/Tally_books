import type { Metadata } from "next";
import { DocumentListPage } from "../_documents/list-page";

export const metadata: Metadata = { title: "Sales orders" };

/** The list of sales orders: the shared document list (`_documents/list-page.tsx`) for this kind. */
export default function SalesOrderListRoute(props: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <DocumentListPage kind="sales_order" {...props} />;
}
