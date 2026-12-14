"use client";

import { usePathname } from "next/navigation";
import { Breadcrumbs, type Crumb } from "@/components/ui/breadcrumbs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Names of the route segments below a company. Anything that is an id reads "Details"; the id itself is never shown. Some labels depend on the segment before them (see `labelFor`). */
const SEGMENT_LABELS: Readonly<Record<string, string>> = {
  accounts: "Accounts",
  "credit-notes": "Credit notes",
  "debit-notes": "Debit notes",
  adjustments: "Stock adjustments",
  audit: "Audit log",
  "balance-sheet": "Balance Sheet",
  "day-book": "Day Book",
  export: "Export books",
  ageing: "Receivables and payables ageing",
  "financial-years": "Financial years",
  gst: "GST",
  invoices: "Invoices",
  items: "Items",
  ledger: "Ledger statement",
  members: "Members",
  new: "New",
  parties: "Parties",
  print: "Print",
  "profit-loss": "Profit and Loss",
  "purchase-orders": "Purchase orders",
  quotations: "Quotations",
  reports: "Reports",
  "sales-orders": "Sales orders",
  roles: "Roles",
  settings: "Settings",
  stock: "Stock",
  "trial-balance": "Trial Balance",
  vouchers: "Vouchers",
};

function labelFor(segment: string, previous: string | undefined): string {
  if (UUID.test(segment)) return "Details";
  if (segment === "new" && previous === "vouchers") return "New voucher";
  if (segment === "new" && previous === "invoices") return "New invoice or bill";
  if (segment === "new" && previous === "adjustments") return "New stock adjustment";
  if (segment === "new" && previous === "credit-notes") return "New credit note";
  if (segment === "new" && previous === "debit-notes") return "New debit note";
  if (segment === "new" && previous === "quotations") return "New quotation";
  if (segment === "new" && previous === "sales-orders") return "New sales order";
  if (segment === "new" && previous === "purchase-orders") return "New purchase order";
  if (segment === "gst" && previous === "reports") return "GST working paper";
  if (segment === "settings" && previous === "invoices") return "Invoice settings";
  if (segment === "settings" && previous === "stock") return "Stock settings";
  const known = SEGMENT_LABELS[segment];
  if (known) return known;
  const words = segment.replace(/[-_]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Details";
}

/** The trail for a pathname inside a company: "Company name › Section › Detail" (exported for the unit test). */
export function companyCrumbs(pathname: string, companyId: string, companyName: string): Crumb[] {
  const base = `/companies/${companyId}`;
  const rest = pathname.startsWith(base) ? pathname.slice(base.length) : "";
  const segments = rest.split("/").filter(Boolean);
  if (segments.length === 0) return [{ label: companyName }];
  const crumbs: Crumb[] = [{ label: companyName, href: base }];
  let href = base;
  segments.forEach((segment, index) => {
    href += `/${segment}`;
    const last = index === segments.length - 1;
    crumbs.push({ label: labelFor(segment, segments[index - 1]), ...(last ? {} : { href }) });
  });
  return crumbs;
}

/** Automatic breadcrumb trail for the company pages, built from the URL; the company name comes from the server. */
export function CompanyBreadcrumbs({ companyId, companyName }: { companyId: string; companyName: string }) {
  const pathname = usePathname();
  return <Breadcrumbs items={companyCrumbs(pathname, companyId, companyName)} />;
}
