import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PERMISSIONS, SYSTEM_ROLES } from "@/lib/permissions";
import { COMPANY_DESTINATION_ENTRIES, companyDestinations } from "./company-destinations";

const COMPANY = "0b8c4a7e-3d52-4f0a-9d63-1f2e3a4b5c6d";
const labelsFor = (permissions: readonly string[]) => companyDestinations(COMPANY, permissions).map((d) => d.label);

describe("companyDestinations", () => {
  it("offers everything to a holder of every permission, in display order", () => {
    expect(labelsFor(PERMISSIONS)).toEqual([
      "Dashboard",
      "Members",
      "Roles",
      "Financial years",
      "Accounts",
      "Parties",
      "Vouchers",
      "Invoices",
      "Credit notes",
      "Debit notes",
      "Quotations",
      "Sales orders",
      "Purchase orders",
      "Items",
      "Stock",
      "Reports",
      "Audit log",
      "Export books",
      "Settings",
      "Day Book",
      "Ledger statement",
      "Trial Balance",
      "Profit and Loss",
      "Balance Sheet",
      "Receivables ageing",
      "Payables ageing",
      "GST working paper",
      "Opening balances",
      "New voucher: Payment",
      "New voucher: Receipt",
      "New voucher: Contra",
      "New voucher: Journal",
      "New sales invoice",
      "New purchase bill",
      "Invoice settings",
      "New quotation",
      "New sales order",
      "New purchase order",
      "Stock adjustments",
      "New stock adjustment",
      "Stock settings",
      "GST settings",
    ]);
  });

  it("offers nothing without permissions", () => {
    expect(companyDestinations(COMPANY, [])).toEqual([]);
  });

  it("hides what a Viewer may not open and offers no voucher creation", () => {
    const labels = labelsFor(SYSTEM_ROLES.Viewer);
    expect(labels).toEqual([
      "Dashboard",
      "Members",
      "Financial years",
      "Accounts",
      "Parties",
      "Vouchers",
      "Invoices",
      "Credit notes",
      "Debit notes",
      "Quotations",
      "Sales orders",
      "Purchase orders",
      "Items",
      "Stock",
      "Reports",
      "Settings",
      "Day Book",
      "Ledger statement",
      "Trial Balance",
      "Profit and Loss",
      "Balance Sheet",
      "Receivables ageing",
      "Payables ageing",
      "GST working paper",
      "Opening balances",
      "Invoice settings",
      "Stock adjustments",
      "Stock settings",
      "GST settings",
    ]);
    expect(labels).not.toContain("New sales invoice");
    expect(labels).not.toContain("New purchase bill");
    expect(labels).not.toContain("New quotation");
    expect(labels).not.toContain("New sales order");
    expect(labels).not.toContain("New purchase order");
    expect(labels).not.toContain("New stock adjustment");
    expect(labels).not.toContain("Roles");
    expect(labels).not.toContain("Audit log");
    expect(labels).not.toContain("Export books");
  });

  it("offers voucher creation to holders of vouchers.create only", () => {
    expect(labelsFor(SYSTEM_ROLES["Data Entry"])).toEqual(
      expect.arrayContaining([
        "New voucher: Payment",
        "New voucher: Receipt",
        "New voucher: Contra",
        "New voucher: Journal",
      ]),
    );
    expect(labelsFor(SYSTEM_ROLES.Auditor).some((l) => l.startsWith("New voucher"))).toBe(false);
    // vouchers.view alone does not allow creating.
    expect(labelsFor(["vouchers.view"]).some((l) => l.startsWith("New voucher"))).toBe(false);
  });

  it("offers invoice creation to holders of vouchers.create only", () => {
    expect(labelsFor(SYSTEM_ROLES["Data Entry"])).toEqual(
      expect.arrayContaining(["New sales invoice", "New purchase bill"]),
    );
    expect(labelsFor(SYSTEM_ROLES.Auditor)).not.toContain("New sales invoice");
    expect(labelsFor(["vouchers.view"])).toEqual([
      "Vouchers",
      "Invoices",
      "Credit notes",
      "Debit notes",
      "Quotations",
      "Sales orders",
      "Purchase orders",
      "Stock",
      "Reports",
      "Day Book",
      "Ledger statement",
      "Trial Balance",
      "Profit and Loss",
      "Balance Sheet",
      "Receivables ageing",
      "Payables ageing",
      "GST working paper",
      "Opening balances",
      "Invoice settings",
      "Stock adjustments",
      "Stock settings",
      "GST settings",
    ]);
  });

  it("offers the quotation and order lists to vouchers.view and creating one to vouchers.create only", () => {
    const creating = ["New quotation", "New sales order", "New purchase order"];
    expect(labelsFor(SYSTEM_ROLES["Data Entry"])).toEqual(expect.arrayContaining(creating));
    for (const label of creating) {
      expect(labelsFor(SYSTEM_ROLES.Auditor)).not.toContain(label);
      expect(labelsFor(["vouchers.view"])).not.toContain(label);
    }
    expect(labelsFor(["accounts.view"])).not.toContain("Quotations");
    const byLabel = new Map(companyDestinations(COMPANY, PERMISSIONS).map((d) => [d.label, d.href]));
    expect(byLabel.get("Quotations")).toBe(`/companies/${COMPANY}/quotations`);
    expect(byLabel.get("Sales orders")).toBe(`/companies/${COMPANY}/sales-orders`);
    expect(byLabel.get("Purchase orders")).toBe(`/companies/${COMPANY}/purchase-orders`);
    expect(byLabel.get("New quotation")).toBe(`/companies/${COMPANY}/quotations/new`);
    expect(byLabel.get("New sales order")).toBe(`/companies/${COMPANY}/sales-orders/new`);
    expect(byLabel.get("New purchase order")).toBe(`/companies/${COMPANY}/purchase-orders/new`);
  });

  it("offers the credit and debit note lists to vouchers.view holders only; a note is raised from its invoice (D-068)", () => {
    for (const label of ["Credit notes", "Debit notes"]) {
      expect(labelsFor(["vouchers.view"])).toContain(label);
      expect(labelsFor(["accounts.view"])).not.toContain(label);
    }
    const byLabel = new Map(companyDestinations(COMPANY, PERMISSIONS).map((d) => [d.label, d.href]));
    expect(byLabel.get("Credit notes")).toBe(`/companies/${COMPANY}/credit-notes`);
    expect(byLabel.get("Debit notes")).toBe(`/companies/${COMPANY}/debit-notes`);
    expect(byLabel.has("New credit note")).toBe(false);
    expect(byLabel.has("New debit note")).toBe(false);
  });

  it("offers items to accounts.view, stock to vouchers.view and a new stock adjustment to vouchers.create only", () => {
    expect(labelsFor(["accounts.view"])).toEqual(["Accounts", "Parties", "Items"]);
    expect(labelsFor(SYSTEM_ROLES["Data Entry"])).toContain("New stock adjustment");
    expect(labelsFor(SYSTEM_ROLES.Auditor)).not.toContain("New stock adjustment");
    const byLabel = new Map(companyDestinations(COMPANY, PERMISSIONS).map((d) => [d.label, d.href]));
    expect(byLabel.get("Items")).toBe(`/companies/${COMPANY}/items`);
    expect(byLabel.get("Stock")).toBe(`/companies/${COMPANY}/stock`);
    expect(byLabel.get("Stock adjustments")).toBe(`/companies/${COMPANY}/stock/adjustments`);
    expect(byLabel.get("New stock adjustment")).toBe(`/companies/${COMPANY}/stock/adjustments/new`);
    expect(byLabel.get("Stock settings")).toBe(`/companies/${COMPANY}/stock/settings`);
  });

  it("shows the audit log only to audit.view and Roles only to roles.view", () => {
    expect(labelsFor(["audit.view"])).toEqual(["Audit log", "Export books"]);
    expect(labelsFor(["roles.view"])).toEqual(["Roles"]);
    expect(labelsFor(["members.manage"])).toEqual([]);
  });

  it("builds paths inside the company, with the voucher type in the query string", () => {
    const byLabel = new Map(companyDestinations(COMPANY, PERMISSIONS).map((d) => [d.label, d.href]));
    expect(byLabel.get("Dashboard")).toBe(`/companies/${COMPANY}`);
    expect(byLabel.get("Members")).toBe(`/companies/${COMPANY}/members`);
    expect(byLabel.get("Export books")).toBe(`/companies/${COMPANY}/export`);
    expect(byLabel.get("Trial Balance")).toBe(`/companies/${COMPANY}/reports/trial-balance`);
    expect(byLabel.get("New voucher: Contra")).toBe(`/companies/${COMPANY}/vouchers/new?type=contra`);
    expect(byLabel.get("Invoices")).toBe(`/companies/${COMPANY}/invoices`);
    expect(byLabel.get("New sales invoice")).toBe(`/companies/${COMPANY}/invoices/new?kind=sales`);
    expect(byLabel.get("New purchase bill")).toBe(`/companies/${COMPANY}/invoices/new?kind=purchase`);
    expect(byLabel.get("Invoice settings")).toBe(`/companies/${COMPANY}/invoices/settings`);
    expect(byLabel.get("Receivables ageing")).toBe(`/companies/${COMPANY}/reports/ageing?kind=receivables`);
    expect(byLabel.get("Payables ageing")).toBe(`/companies/${COMPANY}/reports/ageing?kind=payables`);
    expect(byLabel.get("GST working paper")).toBe(`/companies/${COMPANY}/reports/gst`);
    expect(byLabel.get("GST settings")).toBe(`/companies/${COMPANY}/settings/gst`);
  });

  it("gives every destination a unique id and a safe internal href", () => {
    const all = companyDestinations(COMPANY, PERMISSIONS);
    expect(new Set(all.map((d) => d.id)).size).toBe(all.length);
    for (const d of all) expect(d.href.startsWith(`/companies/${COMPANY}`)).toBe(true);
  });

  it("refuses an id that is not a UUID", () => {
    for (const bad of ["", "new", "../x", "123", `${COMPANY}/../..`, "javascript:alert(1)"]) {
      expect(companyDestinations(bad, PERMISSIONS)).toEqual([]);
    }
  });

  it("accepts the permission list as any iterable (a Set from the server)", () => {
    expect(companyDestinations(COMPANY, new Set(["company.view"])).map((d) => d.label)).toEqual([
      "Dashboard",
      "Settings",
    ]);
  });
});

describe("company-nav drift guard", () => {
  it("offers every section of the company tab bar with the same label, path and permission", () => {
    const source = readFileSync(path.resolve(__dirname, "../../app/companies/_components/company-nav.tsx"), "utf8");
    const sections = [
      ...source.matchAll(/\{\s*href:\s*"([^"]*)",\s*label:\s*"([^"]+)",\s*needs:\s*"([^"]+)"\s*\}/g),
    ].map((m) => ({ path: m[1], label: m[2], needs: m[3] }));
    expect(sections.length).toBeGreaterThanOrEqual(8);
    for (const section of sections) {
      expect(
        COMPANY_DESTINATION_ENTRIES.some(
          (e) => e.path === section.path && e.label === section.label && e.needs === section.needs,
        ),
        `company-nav section "${section.label}" (${section.path || "/"}, ${section.needs}) is missing from the command palette: update src/components/command-palette/company-destinations.ts`,
      ).toBe(true);
    }
  });
});
