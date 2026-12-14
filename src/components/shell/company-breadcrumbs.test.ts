import { describe, expect, it } from "vitest";
import { companyCrumbs } from "./company-breadcrumbs";

const ID = "0b8c4a7e-3d52-4f0a-9d63-1f2e3a4b5c6d";
const VOUCHER = "11111111-2222-4333-8444-555555555555";
const crumbs = (path: string) => companyCrumbs(`/companies/${ID}${path}`, ID, "Sharma Traders");

describe("companyCrumbs", () => {
  it("shows only the company on the dashboard, as the current page", () => {
    expect(crumbs("")).toEqual([{ label: "Sharma Traders" }]);
  });

  it("links every item but the last", () => {
    expect(crumbs("/vouchers")).toEqual([{ label: "Sharma Traders", href: `/companies/${ID}` }, { label: "Vouchers" }]);
    expect(crumbs("/reports/day-book")).toEqual([
      { label: "Sharma Traders", href: `/companies/${ID}` },
      { label: "Reports", href: `/companies/${ID}/reports` },
      { label: "Day Book" },
    ]);
  });

  it("never shows an id: it reads Details", () => {
    const trail = crumbs(`/vouchers/${VOUCHER}`);
    expect(trail.map((c) => c.label)).toEqual(["Sharma Traders", "Vouchers", "Details"]);
    expect(trail.at(-1)).toEqual({ label: "Details" });
  });

  it("names the new-voucher page", () => {
    expect(crumbs("/vouchers/new").map((c) => c.label)).toEqual(["Sharma Traders", "Vouchers", "New voucher"]);
  });

  it("names the invoice pages", () => {
    expect(crumbs("/invoices").map((c) => c.label)).toEqual(["Sharma Traders", "Invoices"]);
    expect(crumbs("/invoices/new").map((c) => c.label)).toEqual(["Sharma Traders", "Invoices", "New invoice or bill"]);
    expect(crumbs("/invoices/settings").map((c) => c.label)).toEqual([
      "Sharma Traders",
      "Invoices",
      "Invoice settings",
    ]);
    expect(crumbs(`/invoices/${VOUCHER}`).map((c) => c.label)).toEqual(["Sharma Traders", "Invoices", "Details"]);
    expect(crumbs(`/invoices/${VOUCHER}/print`).map((c) => c.label)).toEqual([
      "Sharma Traders",
      "Invoices",
      "Details",
      "Print",
    ]);
    expect(crumbs("/reports/ageing").map((c) => c.label)).toEqual([
      "Sharma Traders",
      "Reports",
      "Receivables and payables ageing",
    ]);
  });

  it("names the credit and debit note pages (D-068)", () => {
    expect(crumbs("/credit-notes").map((c) => c.label)).toEqual(["Sharma Traders", "Credit notes"]);
    expect(crumbs("/credit-notes/new").map((c) => c.label)).toEqual([
      "Sharma Traders",
      "Credit notes",
      "New credit note",
    ]);
    expect(crumbs(`/credit-notes/${VOUCHER}`).map((c) => c.label)).toEqual([
      "Sharma Traders",
      "Credit notes",
      "Details",
    ]);
    expect(crumbs(`/credit-notes/${VOUCHER}/print`).map((c) => c.label)).toEqual([
      "Sharma Traders",
      "Credit notes",
      "Details",
      "Print",
    ]);
    expect(crumbs("/debit-notes").map((c) => c.label)).toEqual(["Sharma Traders", "Debit notes"]);
    expect(crumbs("/debit-notes/new").map((c) => c.label)).toEqual(["Sharma Traders", "Debit notes", "New debit note"]);
    expect(crumbs(`/debit-notes/${VOUCHER}`).map((c) => c.label)).toEqual(["Sharma Traders", "Debit notes", "Details"]);
  });

  it("names the quotation and order pages", () => {
    expect(crumbs("/quotations").map((c) => c.label)).toEqual(["Sharma Traders", "Quotations"]);
    expect(crumbs("/quotations/new").map((c) => c.label)).toEqual(["Sharma Traders", "Quotations", "New quotation"]);
    expect(crumbs(`/quotations/${VOUCHER}`).map((c) => c.label)).toEqual(["Sharma Traders", "Quotations", "Details"]);
    expect(crumbs("/sales-orders").map((c) => c.label)).toEqual(["Sharma Traders", "Sales orders"]);
    expect(crumbs("/sales-orders/new").map((c) => c.label)).toEqual([
      "Sharma Traders",
      "Sales orders",
      "New sales order",
    ]);
    expect(crumbs(`/sales-orders/${VOUCHER}/print`).map((c) => c.label)).toEqual([
      "Sharma Traders",
      "Sales orders",
      "Details",
      "Print",
    ]);
    expect(crumbs("/purchase-orders").map((c) => c.label)).toEqual(["Sharma Traders", "Purchase orders"]);
    expect(crumbs("/purchase-orders/new").map((c) => c.label)).toEqual([
      "Sharma Traders",
      "Purchase orders",
      "New purchase order",
    ]);
  });

  it("names the GST settings and the GST working paper", () => {
    expect(crumbs("/settings/gst").map((c) => c.label)).toEqual(["Sharma Traders", "Settings", "GST"]);
    expect(crumbs("/reports/gst").map((c) => c.label)).toEqual(["Sharma Traders", "Reports", "GST working paper"]);
  });

  it("keeps the plain Settings label outside the invoices and stock sections", () => {
    expect(crumbs("/settings").at(-1)).toEqual({ label: "Settings" });
  });

  it("names the items and stock pages", () => {
    expect(crumbs("/items").map((c) => c.label)).toEqual(["Sharma Traders", "Items"]);
    expect(crumbs(`/items/${VOUCHER}`).map((c) => c.label)).toEqual(["Sharma Traders", "Items", "Details"]);
    expect(crumbs("/stock").map((c) => c.label)).toEqual(["Sharma Traders", "Stock"]);
    expect(crumbs("/stock/settings").map((c) => c.label)).toEqual(["Sharma Traders", "Stock", "Stock settings"]);
    expect(crumbs("/stock/adjustments").map((c) => c.label)).toEqual(["Sharma Traders", "Stock", "Stock adjustments"]);
    expect(crumbs("/stock/adjustments/new").map((c) => c.label)).toEqual([
      "Sharma Traders",
      "Stock",
      "Stock adjustments",
      "New stock adjustment",
    ]);
    expect(crumbs(`/stock/adjustments/${VOUCHER}`).map((c) => c.label)).toEqual([
      "Sharma Traders",
      "Stock",
      "Stock adjustments",
      "Details",
    ]);
  });

  it("falls back to a readable label for an unknown segment", () => {
    expect(crumbs("/some-new-page").at(-1)).toEqual({ label: "Some new page" });
  });
});
