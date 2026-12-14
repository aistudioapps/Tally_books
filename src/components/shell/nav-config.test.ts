import { describe, expect, it } from "vitest";
import { PERMISSIONS, SYSTEM_ROLES } from "@/lib/permissions";
import { COMPANY_DESTINATION_ENTRIES } from "../command-palette/company-destinations";
import { isNavItemActive, NAV_GROUPS, visibleNav } from "./nav-config";

const labels = (permissions: Iterable<string>) => visibleNav(permissions).flatMap((g) => g.items.map((i) => i.label));

describe("visibleNav", () => {
  it("offers everything to a holder of every permission, grouped in display order", () => {
    expect(visibleNav(PERMISSIONS).map((g) => [g.label, g.items.map((i) => i.label)])).toEqual([
      [null, ["Dashboard"]],
      ["Daily work", ["Vouchers", "Invoices", "Credit notes", "Debit notes", "Parties", "Items", "Stock"]],
      ["Quotes and orders", ["Quotations", "Sales orders", "Purchase orders"]],
      ["Books", ["Accounts", "Reports"]],
      ["Company", ["Financial years", "Members", "Roles", "Audit log", "Export books", "Settings"]],
    ]);
  });

  it("offers nothing without permissions and drops empty groups", () => {
    expect(visibleNav([])).toEqual([]);
    expect(visibleNav(["audit.view"]).map((g) => g.label)).toEqual(["Company"]);
  });

  it("hides what a Viewer may not open", () => {
    const viewer = labels(SYSTEM_ROLES.Viewer);
    expect(viewer).toEqual([
      "Dashboard",
      "Vouchers",
      "Invoices",
      "Credit notes",
      "Debit notes",
      "Parties",
      "Items",
      "Stock",
      "Quotations",
      "Sales orders",
      "Purchase orders",
      "Accounts",
      "Reports",
      "Financial years",
      "Members",
      "Settings",
    ]);
    expect(viewer).not.toContain("Roles");
    expect(viewer).not.toContain("Audit log");
    expect(viewer).not.toContain("Export books");
  });

  it("offers the books export to audit.view holders only (Owner, Admin and Auditor)", () => {
    expect(labels(["audit.view"])).toEqual(["Audit log", "Export books"]);
    for (const role of ["Owner", "Admin", "Auditor"] as const)
      expect(labels(SYSTEM_ROLES[role])).toContain("Export books");
    for (const role of ["Viewer", "Data Entry"] as const)
      expect(labels(SYSTEM_ROLES[role])).not.toContain("Export books");
  });

  it("shows Settings to company.update or company.view, and nothing else of the company group to them", () => {
    expect(labels(["company.update"])).toEqual(["Settings"]);
    expect(labels(["company.view"])).toEqual(["Dashboard", "Settings"]);
  });

  it("accepts the permissions as any iterable (a Set from the server)", () => {
    expect(labels(new Set(["vouchers.view"]))).toEqual([
      "Vouchers",
      "Invoices",
      "Credit notes",
      "Debit notes",
      "Stock",
      "Quotations",
      "Sales orders",
      "Purchase orders",
      "Reports",
    ]);
  });

  it("offers the credit and debit note lists to vouchers.view holders: no new permission exists for them (D-068)", () => {
    for (const label of ["Credit notes", "Debit notes"]) {
      expect(labels(["vouchers.view"])).toContain(label);
      expect(labels(["accounts.view"])).not.toContain(label);
    }
  });

  it("offers the quotation and order screens to vouchers.view holders: no new permission exists for them", () => {
    for (const label of ["Quotations", "Sales orders", "Purchase orders"]) {
      expect(labels(["vouchers.view"])).toContain(label);
      expect(labels(["accounts.view"])).not.toContain(label);
    }
  });
});

describe("isNavItemActive", () => {
  const base = "/companies/abc";
  it("matches the Dashboard on its own URL only", () => {
    expect(isNavItemActive(base, base, "")).toBe(true);
    expect(isNavItemActive(`${base}/`, base, "")).toBe(true);
    expect(isNavItemActive(`${base}/vouchers`, base, "")).toBe(false);
  });
  it("keeps a section active for its sub-pages but not for a sibling with the same prefix", () => {
    expect(isNavItemActive(`${base}/reports`, base, "/reports")).toBe(true);
    expect(isNavItemActive(`${base}/reports/day-book`, base, "/reports")).toBe(true);
    expect(isNavItemActive(`${base}/vouchers/new`, base, "/vouchers")).toBe(true);
    expect(isNavItemActive(`${base}/invoices/new`, base, "/invoices")).toBe(true);
    expect(isNavItemActive(`${base}/invoices/settings`, base, "/invoices")).toBe(true);
    expect(isNavItemActive(`${base}/credit-notes/xyz/print`, base, "/credit-notes")).toBe(true);
    expect(isNavItemActive(`${base}/debit-notes/xyz`, base, "/debit-notes")).toBe(true);
    expect(isNavItemActive(`${base}/debit-notes`, base, "/credit-notes")).toBe(false);
    expect(isNavItemActive(`${base}/quotations/new`, base, "/quotations")).toBe(true);
    expect(isNavItemActive(`${base}/sales-orders/xyz/print`, base, "/sales-orders")).toBe(true);
    expect(isNavItemActive(`${base}/purchase-orders/xyz`, base, "/purchase-orders")).toBe(true);
    expect(isNavItemActive(`${base}/sales-orders`, base, "/quotations")).toBe(false);
    expect(isNavItemActive(`${base}/parties/xyz`, base, "/parties")).toBe(true);
    expect(isNavItemActive(`${base}/items/xyz`, base, "/items")).toBe(true);
    expect(isNavItemActive(`${base}/stock/adjustments/new`, base, "/stock")).toBe(true);
    expect(isNavItemActive(`${base}/reports-archive`, base, "/reports")).toBe(false);
    expect(isNavItemActive(`${base}/settings`, base, "/members")).toBe(false);
  });
});

describe("sidebar / palette drift guard", () => {
  it("every sidebar item has a palette destination with the same path and permission (Dashboard is the palette's Overview)", () => {
    for (const item of NAV_GROUPS.flatMap((g) => g.items)) {
      const sameTarget = COMPANY_DESTINATION_ENTRIES.filter((e) => e.path === item.path);
      if (item.path === "/settings") continue; // not offered by the palette yet (palette file is owned elsewhere)
      expect(
        sameTarget.length,
        `sidebar item "${item.label}" (${item.path || "/"}) has no palette destination`,
      ).toBeGreaterThan(0);
      expect(
        sameTarget.some((e) => item.needs.includes(e.needs)),
        `sidebar item "${item.label}" needs ${item.needs.join(" or ")} but the palette asks for ${sameTarget.map((e) => e.needs).join(", ")}`,
      ).toBe(true);
    }
  });
});
