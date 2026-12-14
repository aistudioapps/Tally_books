import { describe, expect, it } from "vitest";
import {
  clampListLimit,
  DISPLAY_VOUCHER_TYPES,
  INVOICE_VOUCHER_TYPES,
  isDisplayVoucherType,
  isInvoiceVoucherType,
  isNoteVoucherType,
  isStockVoucherType,
  isVoucherNotice,
  isVoucherStatus,
  isVoucherType,
  NOTE_VOUCHER_TYPES,
  numberLabel,
  readableDate,
  readableDateTime,
  todayInIndia,
  TYPE_GUIDANCE,
  VOUCHER_TYPE_LABELS,
  VOUCHER_TYPES,
} from "./model";

describe("voucher vocabulary", () => {
  it("knows exactly the four types and three statuses", () => {
    expect(VOUCHER_TYPES).toEqual(["payment", "receipt", "contra", "journal"]);
    for (const t of VOUCHER_TYPES) {
      expect(isVoucherType(t)).toBe(true);
      expect(VOUCHER_TYPE_LABELS[t]).toMatch(/^[A-Z]/);
      expect(TYPE_GUIDANCE[t].points.length).toBeGreaterThan(0);
    }
    for (const bad of ["Payment", "sales", "", null, undefined, 3, "payment "]) expect(isVoucherType(bad)).toBe(false);
    for (const s of ["draft", "posted", "discarded"]) expect(isVoucherStatus(s)).toBe(true);
    for (const bad of ["all", "Posted", "", null]) expect(isVoucherStatus(bad)).toBe(false);
  });

  it("the generic grid still creates only four types; the invoice types are display-only (Phase 3a)", () => {
    expect(INVOICE_VOUCHER_TYPES).toEqual(["sales", "purchase"]);
    // the stock adjustment (Phase 3b) is display-only too: it is created only by app.save_stock_adjustment_draft
    expect(DISPLAY_VOUCHER_TYPES).toEqual([
      "payment",
      "receipt",
      "contra",
      "journal",
      "sales",
      "purchase",
      "stock_adjustment",
      "credit_note",
      "debit_note",
    ]);
    expect(isStockVoucherType("stock_adjustment")).toBe(true);
    for (const t of VOUCHER_TYPES) expect(isStockVoucherType(t)).toBe(false);
    for (const t of INVOICE_VOUCHER_TYPES) expect(isStockVoucherType(t)).toBe(false);
    // the credit and debit notes (Phase 3d) are display-only too: created only by app.save_credit_debit_note_draft
    expect(NOTE_VOUCHER_TYPES).toEqual(["credit_note", "debit_note"]);
    for (const t of NOTE_VOUCHER_TYPES) {
      expect(isNoteVoucherType(t)).toBe(true);
      expect(isDisplayVoucherType(t)).toBe(true);
      expect(isVoucherType(t)).toBe(false);
      expect(isInvoiceVoucherType(t)).toBe(false);
      expect(isStockVoucherType(t)).toBe(false);
    }
    for (const t of [...VOUCHER_TYPES, ...INVOICE_VOUCHER_TYPES, "stock_adjustment"])
      expect(isNoteVoucherType(t)).toBe(false);
    expect(VOUCHER_TYPE_LABELS.credit_note).toBe("Credit note");
    expect(VOUCHER_TYPE_LABELS.debit_note).toBe("Debit note");
    for (const t of DISPLAY_VOUCHER_TYPES) expect(isDisplayVoucherType(t)).toBe(true);
    for (const t of INVOICE_VOUCHER_TYPES) {
      expect(isInvoiceVoucherType(t)).toBe(true);
      expect(isVoucherType(t)).toBe(false); // creatable only through the invoice functions
    }
    for (const t of VOUCHER_TYPES) expect(isInvoiceVoucherType(t)).toBe(false);
    for (const bad of ["Sales", "credit-note", "Credit_note", "", null, undefined, 3]) {
      expect(isDisplayVoucherType(bad)).toBe(false);
    }
    expect(VOUCHER_TYPE_LABELS.sales).toBe("Sales invoice");
    expect(VOUCHER_TYPE_LABELS.purchase).toBe("Purchase bill");
  });

  it("only recognises its fixed notices", () => {
    for (const n of ["saved", "posted", "reversed", "replacement", "discarded"]) expect(isVoucherNotice(n)).toBe(true);
    for (const bad of ["<script>", "", "kg_forbidden", null, undefined]) expect(isVoucherNotice(bad)).toBe(false);
  });

  it("labels a voucher without a number as a draft", () => {
    expect(numberLabel(null)).toBe("Draft");
    expect(numberLabel("PAY-0007")).toBe("PAY-0007");
  });
});

describe("clampListLimit", () => {
  it("accepts whole numbers from 1 to 200 and falls back to 100 otherwise", () => {
    expect(clampListLimit(25)).toBe(25);
    expect(clampListLimit("25")).toBe(25);
    expect(clampListLimit(200)).toBe(200);
    expect(clampListLimit(5000)).toBe(200);
    expect(clampListLimit("5000")).toBe(200);
    for (const bad of [0, -3, 1.5, Number.NaN, "abc", "1e3", "", "-1", null, undefined, "99999"]) {
      expect(clampListLimit(bad)).toBe(100);
    }
  });
});

describe("dates", () => {
  it("formats an ISO date without a time zone and leaves anything else alone", () => {
    expect(readableDate("2026-04-01")).toBe("1 Apr 2026");
    expect(readableDate("2027-03-31")).toBe("31 Mar 2027");
    expect(readableDate("not a date")).toBe("not a date");
    expect(readableDate("2026-13-01")).toBe("2026-13-01");
  });

  it("formats a posting time as India time", () => {
    expect(readableDateTime("2026-11-30 14:35")).toBe("30 Nov 2026, 14:35 IST");
    expect(readableDateTime("yesterday")).toBe("yesterday");
  });

  it("gives today's date in India, not in UTC", () => {
    // 20:00 UTC on 30 Nov is already 1 Dec in India (UTC+5:30); 17:00 UTC is still 30 Nov (22:30 IST).
    expect(todayInIndia(new Date("2026-11-30T20:00:00Z"))).toBe("2026-12-01");
    expect(todayInIndia(new Date("2026-11-30T17:00:00Z"))).toBe("2026-11-30");
    expect(todayInIndia(new Date("2026-12-31T19:00:00Z"))).toBe("2027-01-01");
  });
});
