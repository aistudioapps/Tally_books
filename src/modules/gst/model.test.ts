import { describe, expect, it } from "vitest";
import {
  chargesTax,
  countDocuments,
  countNotes,
  documentLabel,
  GST_DOCUMENTS,
  GST_LEDGER_KEYS,
  GST_LEDGER_SPECS,
  GST_SCOPE_LABELS,
  HSN_PATTERN,
  isGstDocument,
  isRegistrationType,
  lessBy,
  netOf,
  NOT_CA_VERIFIED_NOTE,
  REGISTRATION_LABELS,
  REGISTRATION_TYPES,
  summariseByRate,
  supplyTypeOf,
  TAX_RATE_PATTERN,
  TAX_ROUNDING_LABELS,
  WORKING_PAPER_LABEL,
  type GstEventRow,
} from "./model";

const row = (over: Partial<GstEventRow> = {}): GstEventRow => ({
  kind: "sales",
  document: "invoice",
  number: "INV-1",
  date: "2026-12-01",
  invoiceNumber: "INV-1",
  invoiceDate: "2026-12-01",
  partyName: "Mehta Stores",
  partyGstin: null,
  partyState: null,
  place: "27",
  companyState: "27",
  ratePercent: "18.000",
  taxable: "1000.00",
  cgst: "90.00",
  sgst: "90.00",
  igst: "0.00",
  invoiceTotal: "1180.00",
  ...over,
});

describe("the standing words", () => {
  it("never claim compliance, readiness or filing", () => {
    for (const text of [WORKING_PAPER_LABEL, NOT_CA_VERIFIED_NOTE, ...Object.values(GST_SCOPE_LABELS)]) {
      expect(text).not.toMatch(/compliant|gst-ready|filing-ready/i);
    }
    expect(WORKING_PAPER_LABEL).toBe("Working paper, not a return");
    expect(NOT_CA_VERIFIED_NOTE).toContain("not verified");
  });

  it("name both tax rounding options and both scopes", () => {
    expect(Object.keys(TAX_ROUNDING_LABELS).sort()).toEqual(["invoice_total_only", "per_tax_line"]);
    expect(Object.keys(GST_SCOPE_LABELS).sort()).toEqual(["tax_invoice_only", "tax_invoice_plus_returns"]);
  });
});

describe("registration", () => {
  it("knows exactly three types, each with a label", () => {
    expect([...REGISTRATION_TYPES]).toEqual(["regular", "composition", "unregistered"]);
    for (const type of REGISTRATION_TYPES) expect(REGISTRATION_LABELS[type]).toBeTruthy();
    expect(isRegistrationType("regular")).toBe(true);
    expect(isRegistrationType("Regular")).toBe(false);
    expect(isRegistrationType(null)).toBe(false);
  });

  it("charges tax only when Regular AND a GSTIN is recorded", () => {
    expect(chargesTax({ type: "regular", gstin: "27AAPFU0939F1ZV" })).toBe(true);
    expect(chargesTax({ type: "regular", gstin: null })).toBe(false);
    expect(chargesTax({ type: "composition", gstin: "27AAPFU0939F1ZV" })).toBe(false);
    expect(chargesTax({ type: "unregistered", gstin: "27AAPFU0939F1ZV" })).toBe(false);
    expect(chargesTax(null)).toBe(false);
  });
});

describe("the six ledgers", () => {
  it("are three output (liability) and three input (asset), in a fixed order", () => {
    expect(GST_LEDGER_SPECS.map((s) => s.key)).toEqual([...GST_LEDGER_KEYS]);
    expect(GST_LEDGER_SPECS.map((s) => s.nature)).toEqual([
      "liability",
      "liability",
      "liability",
      "asset",
      "asset",
      "asset",
    ]);
    expect(new Set(GST_LEDGER_SPECS.map((s) => s.suggestedName)).size).toBe(6);
  });
});

describe("the input patterns", () => {
  it.each(["0", "5", "12", "18", "28", "2.5", "0.125", "100", "100.0", "100.000", "00.5"])(
    "accepts a rate of %s",
    (t) => {
      expect(TAX_RATE_PATTERN.test(t)).toBe(true);
    },
  );
  it.each(["", "-1", "100.001", "101", "1000", "18.1234", "1e2", " 18", "18%", "1,5", ".5", "5."])(
    "refuses a rate of %j",
    (t) => {
      expect(TAX_RATE_PATTERN.test(t)).toBe(false);
    },
  );
  it.each(["1001", "123456", "12345678", "0000"])("accepts the HSN/SAC %s", (t) => {
    expect(HSN_PATTERN.test(t)).toBe(true);
  });
  it.each(["", "123", "12345", "1234567", "123456789", "12 34", "ABCD", "1234.5"])("refuses the HSN/SAC %j", (t) => {
    expect(HSN_PATTERN.test(t)).toBe(false);
  });
});

describe("summariseByRate", () => {
  it("sums per rate, ascending by the number (5 before 18), and in total, as exact decimals", () => {
    const { byRate, total } = summariseByRate([
      row({ ratePercent: "18.000" }),
      row({ ratePercent: "5.000", taxable: "200.00", cgst: "2.50", sgst: "2.50" }),
      row({ ratePercent: "18.000", taxable: "0.10", cgst: "0.01", sgst: "0.01" }),
    ]);
    expect(byRate.map((r) => r.ratePercent)).toEqual(["5.000", "18.000"]);
    expect(byRate[1]).toEqual({
      ratePercent: "18.000",
      taxable: "1000.10",
      cgst: "90.01",
      sgst: "90.01",
      igst: "0.00",
      tax: "180.02",
    });
    expect(total).toEqual({ taxable: "1200.10", cgst: "92.51", sgst: "92.51", igst: "0.00", tax: "185.02" });
  });

  it("lets a reversal row (negative) cancel the invoice and keeps the zero row", () => {
    const { byRate, total } = summariseByRate([
      row(),
      row({ document: "reversal", taxable: "-1000.00", cgst: "-90.00", sgst: "-90.00", invoiceTotal: "-1180.00" }),
    ]);
    expect(byRate).toHaveLength(1);
    expect(byRate[0]?.tax).toBe("0.00");
    expect(total.taxable).toBe("0.00");
  });

  it("is empty for no rows", () => {
    expect(summariseByRate([])).toEqual({
      byRate: [],
      total: { taxable: "0.00", cgst: "0.00", sgst: "0.00", igst: "0.00", tax: "0.00" },
    });
  });

  it("does not lose a paisa over many small rows (a float would)", () => {
    const rows = Array.from({ length: 1000 }, () => row({ taxable: "0.10", cgst: "0.01", sgst: "0.01" }));
    const { total } = summariseByRate(rows);
    expect(total.taxable).toBe("100.00");
    expect(total.cgst).toBe("10.00");
    expect(total.tax).toBe("20.00");
  });
});

describe("netOf and lessBy", () => {
  it("is output less input per head and in total, and can be negative", () => {
    expect(
      netOf({ cgst: "90.00", sgst: "90.00", igst: "0.00" }, { cgst: "100.00", sgst: "100.00", igst: "5.00" }),
    ).toEqual({ cgst: "-10.00", sgst: "-10.00", igst: "-5.00", tax: "-25.00" });
  });
  it("subtracts exact decimals", () => {
    expect(lessBy("12.50", "20.00")).toBe("-7.50");
    expect(lessBy("0.30", "0.10")).toBe("0.20");
  });
});

describe("countDocuments", () => {
  it("counts a document once however many rate rows it has, and keeps kinds and reversals apart", () => {
    const rows = [
      row({ ratePercent: "5.000" }),
      row({ ratePercent: "18.000", invoiceTotal: null }),
      row({ number: "INV-2", invoiceNumber: "INV-2" }),
      row({ document: "reversal", number: "JV-1" }),
      row({ kind: "purchase", number: "B-1", invoiceNumber: "B-1" }),
    ];
    expect(countDocuments(rows, "sales")).toEqual({ invoices: 2, reversals: 1 });
    expect(countDocuments(rows, "purchase")).toEqual({ invoices: 1, reversals: 0 });
  });
});

describe("credit and debit notes in the event rows (D-068)", () => {
  const rows = [
    row({ ratePercent: "5.000" }),
    row({ document: "reversal", number: "JV-1" }),
    // a credit note against INV-1, with two rates, and the reversal of another note
    row({ document: "note", number: "CN-1", date: "2026-12-05", taxable: "-100.00", cgst: "-9.00", sgst: "-9.00" }),
    row({ document: "note", number: "CN-1", date: "2026-12-05", ratePercent: "5.000", invoiceTotal: null }),
    row({ document: "note_reversal", number: "JV-2", date: "2026-12-07", taxable: "100.00" }),
    // a debit note against a bill
    row({ kind: "purchase", document: "note", number: "DN-1", invoiceNumber: "B-1", date: "2026-12-06" }),
  ];

  it("does not mistake a note row for an invoice or for the reversal of one", () => {
    expect(countDocuments(rows, "sales")).toEqual({ invoices: 1, reversals: 1 });
    expect(countDocuments(rows, "purchase")).toEqual({ invoices: 0, reversals: 0 });
  });

  it("counts a note once however many rate rows it has, apart from its reversals and by kind", () => {
    expect(countNotes(rows, "sales")).toEqual({ notes: 1, noteReversals: 1 });
    expect(countNotes(rows, "purchase")).toEqual({ notes: 1, noteReversals: 0 });
    expect(countNotes([row()], "sales")).toEqual({ notes: 0, noteReversals: 0 });
  });

  it("knows the four documents and labels a note by the kind of its invoice", () => {
    expect([...GST_DOCUMENTS]).toEqual(["invoice", "reversal", "note", "note_reversal"]);
    for (const d of GST_DOCUMENTS) expect(isGstDocument(d)).toBe(true);
    for (const bad of ["Invoice", "credit_note", "", null, undefined, 3]) expect(isGstDocument(bad)).toBe(false);
    expect(documentLabel({ document: "invoice", kind: "sales" })).toBe("Invoice");
    expect(documentLabel({ document: "reversal", kind: "purchase" })).toBe("Reversal");
    expect(documentLabel({ document: "note", kind: "sales" })).toBe("Credit note");
    expect(documentLabel({ document: "note", kind: "purchase" })).toBe("Debit note");
    expect(documentLabel({ document: "note_reversal", kind: "sales" })).toBe("Note reversal");
  });

  it("sums a note against its invoice: the signed rows net to the invoice less the note", () => {
    const sales = summariseByRate([
      row({ taxable: "1000.00", cgst: "90.00", sgst: "90.00" }),
      row({ document: "note", taxable: "-400.00", cgst: "-36.00", sgst: "-36.00" }),
    ]);
    expect(sales.total).toEqual({ taxable: "600.00", cgst: "54.00", sgst: "54.00", igst: "0.00", tax: "108.00" });
  });
});

describe("supplyTypeOf", () => {
  it("is intra-state when the place of supply is the company's state, else inter-state", () => {
    expect(supplyTypeOf({ place: "27", companyState: "27" })).toBe("Intra-State");
    expect(supplyTypeOf({ place: "29", companyState: "27" })).toBe("Inter-State");
  });
});
