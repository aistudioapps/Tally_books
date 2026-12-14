import type { Permission } from "@/lib/permissions";

/**
 * The company sections of the former tab bar, kept as DATA: the "Go to" palette's drift guard
 * (`src/components/command-palette/company-destinations.test.ts`) reads this list and fails if the palette lacks a
 * section with the same label, path and permission. The sidebar that replaced the tab bar has its own grouped list in
 * `src/components/shell/nav-config.ts` (Overview is "Dashboard" there, and Settings is a new section).
 * Hiding a link is convenience, not security: each page re-checks the permission on the server and the database
 * re-checks every write.
 */
export const SECTIONS: { href: string; label: string; needs: Permission }[] = [
  { href: "", label: "Dashboard", needs: "company.view" },
  { href: "/members", label: "Members", needs: "members.view" },
  { href: "/roles", label: "Roles", needs: "roles.view" },
  { href: "/financial-years", label: "Financial years", needs: "fy.view" },
  { href: "/accounts", label: "Accounts", needs: "accounts.view" },
  { href: "/parties", label: "Parties", needs: "accounts.view" },
  { href: "/vouchers", label: "Vouchers", needs: "vouchers.view" },
  { href: "/invoices", label: "Invoices", needs: "vouchers.view" },
  { href: "/items", label: "Items", needs: "accounts.view" },
  { href: "/stock", label: "Stock", needs: "vouchers.view" },
  { href: "/reports", label: "Reports", needs: "vouchers.view" },
  { href: "/audit", label: "Audit log", needs: "audit.view" },
  { href: "/settings", label: "Settings", needs: "company.view" },
];

/**
 * Retired. The company application shell (`src/app/companies/[companyId]/layout.tsx`) now provides the navigation
 * (sidebar, drawer and breadcrumbs), so this renders nothing. It keeps its props because every company page still
 * calls it; those calls are harmless and can be removed page by page.
 */
export function CompanyNav(props: {
  companyId: string;
  permissions: readonly Permission[];
  current:
    | ""
    | "/members"
    | "/roles"
    | "/financial-years"
    | "/accounts"
    | "/parties"
    | "/vouchers"
    | "/invoices"
    | "/reports"
    | "/audit";
}) {
  void props;
  return null;
}
