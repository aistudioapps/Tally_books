import type { Permission } from "@/lib/permissions";
import type { Destination } from "./types";

interface Entry {
  /** Appended to `/companies/<id>`. */
  readonly path: string;
  readonly label: string;
  readonly group: string;
  /** The permission the destination needs (the same one the page itself enforces on the server). */
  readonly needs: Permission;
  readonly keywords: readonly string[];
  readonly slug: string;
}

/**
 * The company destinations, each with the permission it needs. The section rows MIRROR `SECTIONS` in
 * `src/app/companies/_components/company-nav.tsx` (a unit test fails if they drift apart); the report pages and
 * "New voucher" rows are palette-only shortcuts. Hiding an entry is a convenience, never security: every page
 * re-checks membership and permission on the server and the database re-checks every write.
 *
 * Tally keys (F4 Contra, F5 Payment, F6 Receipt, F7 Journal) are keywords so a Tally user can type them.
 */
const ENTRIES: readonly Entry[] = [
  {
    slug: "dashboard",
    path: "",
    label: "Dashboard",
    group: "Company",
    needs: "company.view",
    keywords: ["overview", "home", "summary", "gateway", "position", "cash"],
  },
  {
    slug: "members",
    path: "/members",
    label: "Members",
    group: "Company",
    needs: "members.view",
    keywords: ["people", "users", "team", "staff", "invite", "invitations"],
  },
  {
    slug: "roles",
    path: "/roles",
    label: "Roles",
    group: "Company",
    needs: "roles.view",
    keywords: ["permissions", "access", "rights"],
  },
  {
    slug: "financial-years",
    path: "/financial-years",
    label: "Financial years",
    group: "Company",
    needs: "fy.view",
    keywords: ["year", "period", "lock", "close", "fy"],
  },
  {
    slug: "accounts",
    path: "/accounts",
    label: "Accounts",
    group: "Company",
    needs: "accounts.view",
    keywords: ["chart of accounts", "ledgers", "ledger", "groups", "account groups", "masters"],
  },
  {
    slug: "parties",
    path: "/parties",
    label: "Parties",
    group: "Company",
    needs: "accounts.view",
    keywords: ["customers", "customer", "suppliers", "supplier", "debtors", "creditors", "receivable", "payable"],
  },
  {
    slug: "vouchers",
    path: "/vouchers",
    label: "Vouchers",
    group: "Company",
    needs: "vouchers.view",
    keywords: ["entries", "transactions", "payment", "receipt", "journal", "contra", "sales", "purchase", "vendor"],
  },
  {
    slug: "invoices",
    path: "/invoices",
    label: "Invoices",
    group: "Company",
    needs: "vouchers.view",
    keywords: ["sales invoice", "purchase bill", "bills", "billing", "customer", "supplier", "debtors", "creditors"],
  },
  {
    slug: "credit-notes",
    path: "/credit-notes",
    label: "Credit notes",
    group: "Company",
    needs: "vouchers.view",
    keywords: ["credit note", "sales return", "customer return", "reduce an invoice", "allowance", "customer"],
  },
  {
    slug: "debit-notes",
    path: "/debit-notes",
    label: "Debit notes",
    group: "Company",
    needs: "vouchers.view",
    keywords: ["debit note", "purchase return", "return to supplier", "reduce a bill", "supplier", "vendor"],
  },
  {
    slug: "quotations",
    path: "/quotations",
    label: "Quotations",
    group: "Company",
    needs: "vouchers.view",
    keywords: ["quote", "quotation", "estimate", "proforma", "offer", "customer", "price quote"],
  },
  {
    slug: "sales-orders",
    path: "/sales-orders",
    label: "Sales orders",
    group: "Company",
    needs: "vouchers.view",
    keywords: ["sales order", "customer order", "order", "confirm order", "customer"],
  },
  {
    slug: "purchase-orders",
    path: "/purchase-orders",
    label: "Purchase orders",
    group: "Company",
    needs: "vouchers.view",
    keywords: ["purchase order", "po", "supplier order", "order", "supplier", "vendor"],
  },
  {
    slug: "items",
    path: "/items",
    label: "Items",
    group: "Company",
    needs: "accounts.view",
    keywords: ["products", "goods", "inventory", "stock items", "sku", "unit", "item master"],
  },
  {
    slug: "stock",
    path: "/stock",
    label: "Stock",
    group: "Company",
    needs: "vouchers.view",
    keywords: ["inventory", "stock summary", "stock on hand", "quantity", "valuation", "closing stock"],
  },
  {
    slug: "reports",
    path: "/reports",
    label: "Reports",
    group: "Company",
    needs: "vouchers.view",
    keywords: ["statements", "books", "registers"],
  },
  {
    slug: "audit",
    path: "/audit",
    label: "Audit log",
    group: "Company",
    needs: "audit.view",
    keywords: ["history", "changes", "trail", "activity"],
  },
  {
    slug: "export",
    path: "/export",
    label: "Export books",
    group: "Company",
    needs: "audit.view",
    keywords: ["download", "backup", "safekeeping", "copy of the books", "zip", "csv", "archive", "records"],
  },
  {
    slug: "settings",
    path: "/settings",
    label: "Settings",
    group: "Company",
    needs: "company.view",
    keywords: ["company profile", "company name", "legal name", "currency", "preferences"],
  },
  {
    slug: "day-book",
    path: "/reports/day-book",
    label: "Day Book",
    group: "Report",
    needs: "vouchers.view",
    keywords: ["daybook", "daily", "transactions", "register", "vouchers"],
  },
  {
    slug: "ledger",
    path: "/reports/ledger",
    label: "Ledger statement",
    group: "Report",
    needs: "vouchers.view",
    keywords: ["ledger account", "account statement", "statement of account"],
  },
  {
    slug: "trial-balance",
    path: "/reports/trial-balance",
    label: "Trial Balance",
    group: "Report",
    needs: "vouchers.view",
    keywords: ["tb", "balances", "debit", "credit"],
  },
  {
    slug: "profit-loss",
    path: "/reports/profit-loss",
    label: "Profit and Loss",
    group: "Report",
    needs: "vouchers.view",
    keywords: ["p&l", "pnl", "income statement", "profit", "loss", "income", "expenses", "net profit"],
  },
  {
    slug: "balance-sheet",
    path: "/reports/balance-sheet",
    label: "Balance Sheet",
    group: "Report",
    needs: "vouchers.view",
    keywords: ["assets", "liabilities", "capital", "financial position", "net worth"],
  },
  {
    slug: "ageing-receivables",
    path: "/reports/ageing?kind=receivables",
    label: "Receivables ageing",
    group: "Report",
    needs: "vouchers.view",
    keywords: ["ageing", "aging", "outstanding", "overdue", "debtors", "customers owe", "who owes me", "age analysis"],
  },
  {
    slug: "ageing-payables",
    path: "/reports/ageing?kind=payables",
    label: "Payables ageing",
    group: "Report",
    needs: "vouchers.view",
    keywords: ["ageing", "aging", "outstanding", "overdue", "creditors", "suppliers", "what i owe", "age analysis"],
  },
  {
    slug: "gst-report",
    path: "/reports/gst",
    label: "GST working paper",
    group: "Report",
    needs: "vouchers.view",
    keywords: ["gst", "tax", "output tax", "input tax", "cgst", "sgst", "igst", "gstr", "return", "working paper"],
  },
  {
    slug: "opening-balances",
    path: "/vouchers/opening",
    label: "Opening balances",
    group: "Voucher",
    needs: "vouchers.view",
    keywords: ["starting balances", "brought forward", "opening entry", "begin", "set up books"],
  },
  {
    slug: "new-payment",
    path: "/vouchers/new?type=payment",
    label: "New voucher: Payment",
    group: "Voucher",
    needs: "vouchers.create",
    keywords: ["pay", "paid", "expense", "vendor", "F5"],
  },
  {
    slug: "new-receipt",
    path: "/vouchers/new?type=receipt",
    label: "New voucher: Receipt",
    group: "Voucher",
    needs: "vouchers.create",
    keywords: ["received", "income", "customer", "F6"],
  },
  {
    slug: "new-contra",
    path: "/vouchers/new?type=contra",
    label: "New voucher: Contra",
    group: "Voucher",
    needs: "vouchers.create",
    keywords: ["transfer", "bank", "cash", "F4"],
  },
  {
    slug: "new-journal",
    path: "/vouchers/new?type=journal",
    label: "New voucher: Journal",
    group: "Voucher",
    needs: "vouchers.create",
    keywords: ["adjustment", "entry", "F7"],
  },
  {
    slug: "new-sales-invoice",
    path: "/invoices/new?kind=sales",
    label: "New sales invoice",
    group: "Invoice",
    needs: "vouchers.create",
    keywords: ["invoice", "bill a customer", "sale", "sell", "customer", "billing"],
  },
  {
    slug: "new-purchase-bill",
    path: "/invoices/new?kind=purchase",
    label: "New purchase bill",
    group: "Invoice",
    needs: "vouchers.create",
    keywords: ["bill", "supplier bill", "purchase", "buy", "supplier", "vendor"],
  },
  {
    slug: "invoice-settings",
    path: "/invoices/settings",
    label: "Invoice settings",
    group: "Invoice",
    needs: "vouchers.view",
    keywords: ["round off", "rounding", "numbering", "invoice number", "prefix"],
  },
  {
    slug: "new-quotation",
    path: "/quotations/new",
    label: "New quotation",
    group: "Document",
    needs: "vouchers.create",
    keywords: ["quote", "estimate", "proforma", "offer a price", "customer"],
  },
  {
    slug: "new-sales-order",
    path: "/sales-orders/new",
    label: "New sales order",
    group: "Document",
    needs: "vouchers.create",
    keywords: ["customer order", "order", "customer"],
  },
  {
    slug: "new-purchase-order",
    path: "/purchase-orders/new",
    label: "New purchase order",
    group: "Document",
    needs: "vouchers.create",
    keywords: ["po", "supplier order", "order", "supplier", "vendor"],
  },
  {
    slug: "stock-adjustments",
    path: "/stock/adjustments",
    label: "Stock adjustments",
    group: "Stock",
    needs: "vouchers.view",
    keywords: ["opening stock", "stock correction", "write off", "damaged", "count", "physical stock", "inventory"],
  },
  {
    slug: "new-stock-adjustment",
    path: "/stock/adjustments/new",
    label: "New stock adjustment",
    group: "Stock",
    needs: "vouchers.create",
    keywords: ["opening stock", "add stock", "remove stock", "stock count", "write off", "inventory"],
  },
  {
    slug: "stock-settings",
    path: "/stock/settings",
    label: "Stock settings",
    group: "Stock",
    needs: "vouchers.view",
    keywords: ["valuation", "weighted average", "fifo", "negative stock", "inventory ledger", "cost of goods sold"],
  },
  {
    slug: "gst-settings",
    path: "/settings/gst",
    label: "GST settings",
    group: "Invoice",
    needs: "vouchers.view",
    keywords: ["gst", "gstin", "tax rate", "registration", "cgst", "sgst", "igst", "place of supply", "hsn", "sac"],
  },
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The permission each entry needs, for the drift test. */
export const COMPANY_DESTINATION_ENTRIES: readonly Pick<Entry, "path" | "label" | "needs">[] = ENTRIES;

/**
 * The destinations inside one company that a member holding `permissions` may be offered, in display order.
 * `companyId` must be a UUID (anything else yields nothing); `permissions` come from the server-side membership
 * lookup, never from the browser.
 */
export function companyDestinations(companyId: string, permissions: Iterable<string>): Destination[] {
  if (!UUID.test(companyId)) return [];
  const held = new Set(permissions);
  return ENTRIES.filter((e) => held.has(e.needs)).map((e) => ({
    id: `company:${companyId}:${e.slug}`,
    label: e.label,
    href: `/companies/${companyId}${e.path}`,
    group: e.group,
    keywords: e.keywords,
  }));
}
