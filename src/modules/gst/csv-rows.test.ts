import { describe, expect, it } from "vitest";
import { toCsv } from "@/lib/csv";
import {
  GST_FILES,
  gstFileName,
  hsnSummaryCsv,
  isGstFile,
  purchaseRegisterCsv,
  salesRegisterCsv,
  totalsCsv,
  unregisteredSummaryCsv,
} from "./csv-rows";
import { HSN_TAX_NOTE, NOT_CA_VERIFIED_NOTE, NOT_GSTN_FORMAT_LABEL, type GstEventRow, type HsnRow } from "./model";

const COMPANY = { gstin: "27AAPFU0939F1ZV" };
const PERIOD = { from: "2026-04-01", to: "2027-03-31" };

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

const lines = (rows: Parameters<typeof toCsv>[0]): string[] =>
  toCsv(rows)
    .replace(/^\uFEFF/, "")
    .trim()
    .split("\r\n");

describe("the file list", () => {
  it("is a fixed set; anything else is not a file", () => {
    expect([...GST_FILES]).toEqual([
      "sales-register",
      "purchase-register",
      "unregistered-summary",
      "hsn-summary",
      "totals",
    ]);
    for (const file of GST_FILES) expect(isGstFile(file)).toBe(true);
    for (const bad of ["", "../etc/passwd", "Sales-Register", "sales-register.csv", null, undefined, 5, ["totals"]]) {
      expect(isGstFile(bad)).toBe(false);
    }
  });

  it("names a file from a fixed word and two dates", () => {
    expect(gstFileName("hsn-summary", PERIOD)).toBe("gst-hsn-summary_2026-04-01_to_2027-03-31.csv");
    for (const file of GST_FILES) expect(gstFileName(file, PERIOD)).toMatch(/^[a-z0-9][a-z0-9_-]{0,80}\.csv$/);
  });
});

describe("every working paper", () => {
  const events = [row()];
  const all = {
    "sales-register": salesRegisterCsv(events, COMPANY, PERIOD),
    "purchase-register": purchaseRegisterCsv(events, COMPANY, PERIOD),
    "unregistered-summary": unregisteredSummaryCsv(events, COMPANY, PERIOD),
    "hsn-summary": hsnSummaryCsv([], COMPANY, PERIOD),
    totals: totalsCsv(events, COMPANY, PERIOD),
  };
  it.each(GST_FILES)(
    "%s starts with the not-the-GSTN-format label, the GSTIN, the period and the not-verified note",
    (file) => {
      const text = lines(all[file]);
      expect(text[0]).toBe(`"${NOT_GSTN_FORMAT_LABEL}"`); // it contains a comma, so it is quoted
      expect(text[2]).toBe("Company GSTIN: 27AAPFU0939F1ZV,Period: 2026-04-01 to 2027-03-31");
      expect(text[3]).toContain(NOT_CA_VERIFIED_NOTE.slice(0, 40));
      expect(text.join("\n")).not.toMatch(/compliant|gst-ready|filing-ready/i);
    },
  );

  it("says the GSTIN is not recorded when there is none", () => {
    expect(lines(salesRegisterCsv([], { gstin: null }, PERIOD))[2]).toContain("Company GSTIN: not recorded");
  });
});

describe("the sales and purchase registers", () => {
  it("list their own kind only, one row per rate, with a total and the invoice value on the first rate row", () => {
    const events = [
      row({ ratePercent: "5.000", taxable: "200.00", cgst: "2.50", sgst: "2.50", invoiceTotal: "1380.00" }),
      row({ invoiceTotal: null }),
      row({ kind: "purchase", number: "B-1", invoiceNumber: "B-1", partyName: "Supplier Co" }),
    ];
    const sales = lines(salesRegisterCsv(events, COMPANY, PERIOD));
    const header = sales.findIndex((l) => l.startsWith("Document,"));
    expect(sales[header]).toContain("Customer GSTIN");
    expect(sales[header + 1]).toBe(
      "Invoice,INV-1,2026-12-01,INV-1,2026-12-01,Mehta Stores,,27 Maharashtra,Intra-State,5.000,200.00,0.00,2.50,2.50,1380.00",
    );
    expect(sales[header + 2]).toContain(",18.000,1000.00,0.00,90.00,90.00,");
    expect(sales[header + 3]).toBe("Total,,,,,,,,,,1200.00,0.00,92.50,92.50,");
    expect(sales.join("\n")).not.toContain("Supplier Co");
    const purchase = lines(purchaseRegisterCsv(events, COMPANY, PERIOD));
    expect(purchase.join("\n")).toContain("Supplier Co");
    expect(purchase.join("\n")).toContain("Supplier GSTIN");
    expect(purchase.join("\n")).not.toContain("Mehta Stores");
  });

  it("shows a reversal as the same figures with the opposite sign, as numbers a spreadsheet can add", () => {
    const events = [
      row(),
      row({
        document: "reversal",
        number: "JV-9",
        taxable: "-1000.00",
        cgst: "-90.00",
        sgst: "-90.00",
        invoiceTotal: "-1180.00",
      }),
    ];
    const sales = lines(salesRegisterCsv(events, COMPANY, PERIOD));
    expect(
      sales.some((l) => l.startsWith("Reversal,JV-9,") && l.includes(",-1000.00,0.00,-90.00,-90.00,-1180.00")),
    ).toBe(true);
    expect(sales.some((l) => l.startsWith("Total,") && l.includes(",0.00,0.00,0.00,0.00,"))).toBe(true);
    expect(toCsv(salesRegisterCsv(events, COMPANY, PERIOD))).not.toContain("'-1000.00");
  });

  it("shows a credit note as a negative, labelled row of the sales register, with the invoice it is against", () => {
    const events = [
      row(),
      row({
        document: "note",
        number: "CN-3",
        date: "2026-12-05",
        taxable: "-400.00",
        cgst: "-36.00",
        sgst: "-36.00",
        invoiceTotal: "-472.00",
      }),
      row({
        document: "note_reversal",
        number: "JV-4",
        date: "2026-12-09",
        taxable: "400.00",
        cgst: "36.00",
        sgst: "36.00",
        invoiceTotal: "472.00",
      }),
    ];
    const sales = lines(salesRegisterCsv(events, COMPANY, PERIOD));
    expect(sales.some((l) => l.startsWith("Credit note,CN-3,2026-12-05,INV-1,2026-12-01,Mehta Stores,"))).toBe(true);
    expect(
      sales.some((l) => l.startsWith("Credit note,CN-3,") && l.includes(",-400.00,0.00,-36.00,-36.00,-472.00")),
    ).toBe(true);
    expect(
      sales.some((l) => l.startsWith("Note reversal,JV-4,") && l.includes(",400.00,0.00,36.00,36.00,472.00")),
    ).toBe(true);
    expect(sales.some((l) => l.startsWith("Total,") && l.includes(",1000.00,0.00,90.00,90.00,"))).toBe(true);
    expect(sales.some((l) => l.includes("A credit note row is negative"))).toBe(true);
  });

  it("labels a debit note in the purchase register, and adds the note line only when a note is there", () => {
    const withNote = lines(
      purchaseRegisterCsv(
        [
          row({ kind: "purchase", partyName: "Supplier Co" }),
          row({ kind: "purchase", document: "note", number: "DN-1", taxable: "-10.00", cgst: "-0.90", sgst: "-0.90" }),
        ],
        COMPANY,
        PERIOD,
      ),
    );
    expect(withNote.some((l) => l.startsWith("Debit note,DN-1,"))).toBe(true);
    expect(withNote.some((l) => l.includes("A debit note row is negative"))).toBe(true);
    const without = lines(purchaseRegisterCsv([row({ kind: "purchase", partyName: "Supplier Co" })], COMPANY, PERIOD));
    expect(without.join("|")).not.toContain("note");
  });

  it("marks inter-state supplies, and guards a party name that a spreadsheet would run as a formula", () => {
    const sales = lines(
      salesRegisterCsv(
        [row({ place: "29", partyName: '=HYPERLINK("http://x")', cgst: "0.00", sgst: "0.00", igst: "180.00" })],
        COMPANY,
        PERIOD,
      ),
    );
    const data = sales.find((l) => l.startsWith("Invoice,")) ?? "";
    expect(data).toContain("Inter-State");
    expect(data).toContain("29 Karnataka");
    expect(data).toContain(`"'=HYPERLINK(""http://x"")"`);
  });
});

describe("the unregistered-buyer summary", () => {
  it("covers outward rows with no GSTIN only, grouped by place of supply and rate", () => {
    const events = [
      row(),
      row({ number: "INV-2", invoiceNumber: "INV-2", taxable: "500.00", cgst: "45.00", sgst: "45.00" }),
      row({ place: "29", cgst: "0.00", sgst: "0.00", igst: "180.00" }),
      row({ partyGstin: "27AAPFU0939F1ZV" }),
      row({ kind: "purchase" }),
    ];
    const text = lines(unregisteredSummaryCsv(events, COMPANY, PERIOD));
    const data = text.filter((l) => /^(27|29) /.test(l));
    expect(data).toEqual([
      "27 Maharashtra,Intra-State,18.000,1500.00,0.00,135.00,135.00,270.00",
      "29 Karnataka,Inter-State,18.000,1000.00,180.00,0.00,0.00,180.00",
    ]);
    expect(text.find((l) => l.startsWith("Total,"))).toBe("Total,,,2500.00,180.00,135.00,135.00,450.00");
  });
});

describe("the unregistered-buyer summary, order", () => {
  it("sorts by place of supply and then by the rate as a number (5 before 18), not as text", () => {
    const events = [row({ ratePercent: "18.000" }), row({ ratePercent: "5.000" }), row({ ratePercent: "12.000" })];
    const rates = lines(unregisteredSummaryCsv(events, COMPANY, PERIOD))
      .filter((l) => l.startsWith("27 "))
      .map((l) => l.split(",")[2]);
    expect(rates).toEqual(["5.000", "12.000", "18.000"]);
  });
});

describe("the HSN summary", () => {
  const hsn: HsnRow[] = [
    {
      hsn: "1001",
      unit: "kg",
      ratePercent: "5.000",
      quantity: "10.000",
      taxable: "500.00",
      cgst: "12.50",
      sgst: "12.50",
      igst: "0.00",
    },
    {
      hsn: "",
      unit: "",
      ratePercent: "18.000",
      quantity: "1.000",
      taxable: "100.00",
      cgst: null,
      sgst: null,
      igst: null,
    },
  ];
  it("leaves the tax columns empty where the tax cannot be split exactly, and says why", () => {
    const text = lines(hsnSummaryCsv(hsn, COMPANY, PERIOD));
    expect(text).toContain("1001,kg,5.000,10.000,500.00,0.00,12.50,12.50");
    expect(text).toContain("(none),,18.000,1.000,100.00,,,");
    expect(text).toContain(`"${HSN_TAX_NOTE}"`); // quoted: the sentence contains commas
  });
});

describe("the totals working paper", () => {
  it("splits outward and inward into taxed and 0% lines and ends with the net, with no input-credit claim", () => {
    const events = [
      row(),
      row({ ratePercent: "0.000", taxable: "300.00", cgst: "0.00", sgst: "0.00" }),
      row({ kind: "purchase", taxable: "400.00", cgst: "36.00", sgst: "36.00" }),
    ];
    const text = lines(totalsCsv(events, COMPANY, PERIOD));
    expect(text).toContain("Outward supplies at a rate above 0%,1000.00,0.00,90.00,90.00,180.00");
    expect(text).toContain("Outward supplies at 0%,300.00,0.00,0.00,0.00,0.00");
    expect(text).toContain("Inward total,400.00,0.00,36.00,36.00,72.00");
    expect(text).toContain("Output tax less input tax (no input-credit rule applied),,0.00,54.00,54.00,108.00");
    expect(text.join("\n")).toContain("no input-credit rule is built");
  });
});
