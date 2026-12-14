import type { IconName } from "@/components/icons";
import type { Permission } from "@/lib/permissions";

/**
 * The company sidebar: grouped destinations, each with the permission(s) that reveal it. The permission mapping is the
 * same one `src/app/companies/_components/company-nav.tsx` (the old tab bar) and the "Go to" palette use; a unit test
 * (`nav-config.test.ts`) fails when a sidebar item has no palette counterpart with the same path and permission.
 * Hiding an item is convenience, never security: every page re-checks membership and permission on the server and the
 * database re-checks every write.
 */
interface NavItemDef {
  /** Appended to `/companies/<id>`. */
  readonly path: string;
  readonly label: string;
  readonly icon: IconName;
  /** Shown when the member holds ANY of these. */
  readonly needs: readonly Permission[];
}

interface NavGroupDef {
  /** `null`: no heading (the Dashboard sits above the labelled groups). */
  readonly label: string | null;
  readonly items: readonly NavItemDef[];
}

export const NAV_GROUPS: readonly NavGroupDef[] = [
  {
    label: null,
    items: [{ path: "", label: "Dashboard", icon: "dashboard", needs: ["company.view"] }],
  },
  {
    label: "Daily work",
    items: [
      { path: "/vouchers", label: "Vouchers", icon: "receipt", needs: ["vouchers.view"] },
      { path: "/invoices", label: "Invoices", icon: "file-text", needs: ["vouchers.view"] },
      // Phase 3d (D-068): a credit or debit note is raised from a posted invoice or bill; no new permission exists for them.
      { path: "/credit-notes", label: "Credit notes", icon: "trending-down", needs: ["vouchers.view"] },
      { path: "/debit-notes", label: "Debit notes", icon: "trending-up", needs: ["vouchers.view"] },
      { path: "/parties", label: "Parties", icon: "users", needs: ["accounts.view"] },
      { path: "/items", label: "Items", icon: "folder", needs: ["accounts.view"] },
      { path: "/stock", label: "Stock", icon: "landmark", needs: ["vouchers.view"] },
    ],
  },
  {
    // Phase 3c: business documents that never post (a quotation or an order is not a tax invoice and changes no books).
    // They need no new permission: the vouchers.* ones apply.
    label: "Quotes and orders",
    items: [
      { path: "/quotations", label: "Quotations", icon: "file-text", needs: ["vouchers.view"] },
      { path: "/sales-orders", label: "Sales orders", icon: "trending-up", needs: ["vouchers.view"] },
      { path: "/purchase-orders", label: "Purchase orders", icon: "trending-down", needs: ["vouchers.view"] },
    ],
  },
  {
    label: "Books",
    items: [
      { path: "/accounts", label: "Accounts", icon: "book", needs: ["accounts.view"] },
      { path: "/reports", label: "Reports", icon: "chart", needs: ["vouchers.view"] },
    ],
  },
  {
    label: "Company",
    items: [
      { path: "/financial-years", label: "Financial years", icon: "calendar", needs: ["fy.view"] },
      { path: "/members", label: "Members", icon: "user", needs: ["members.view"] },
      { path: "/roles", label: "Roles", icon: "shield", needs: ["roles.view"] },
      { path: "/audit", label: "Audit log", icon: "history", needs: ["audit.view"] },
      { path: "/export", label: "Export books", icon: "download", needs: ["audit.view"] },
      { path: "/settings", label: "Settings", icon: "settings", needs: ["company.update", "company.view"] },
    ],
  },
];

/** Plain, serialisable data for the client sidebar (no functions cross the server/client boundary). */
export interface NavItem {
  path: string;
  label: string;
  icon: IconName;
}
export interface NavGroup {
  label: string | null;
  items: NavItem[];
}

/** The groups and items a member holding `permissions` may be offered, in display order; empty groups are dropped. */
export function visibleNav(permissions: Iterable<string>): NavGroup[] {
  const held = new Set(permissions);
  return NAV_GROUPS.map((group) => ({
    label: group.label,
    items: group.items
      .filter((item) => item.needs.some((p) => held.has(p)))
      .map(({ path, label, icon }) => ({ path, label, icon })),
  })).filter((group) => group.items.length > 0);
}

/**
 * Is the sidebar item at `base + path` the current page? The Dashboard matches its own URL only; every other item
 * stays active for its sub-pages (Reports for /reports/**, Vouchers for /vouchers/**, Parties for /parties/**).
 */
export function isNavItemActive(pathname: string, base: string, path: string): boolean {
  const here = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  const target = `${base}${path}`;
  return path === "" ? here === target : here === target || here.startsWith(`${target}/`);
}
