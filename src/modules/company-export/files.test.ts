import { describe, expect, it } from "vitest";
import { toCsv } from "@/lib/csv";
import {
  buildExportFiles,
  gstLedgerRows,
  gstRegistrationRows,
  invoiceLineRows,
  invoiceRows,
  invoiceTaxLineRows,
  noteLineRows,
  noteRows,
  noteTaxLineRows,
  itemRows,
  memberRows,
  partyRows,
  partyTaxRows,
  personName,
  taxRateRows,
  voucherLineRows,
  voucherRows,
} from "./files";
import { sampleData } from "./sample.fixture";

const csvOf = (rows: Parameters<typeof toCsv>[0]): string => toCsv(rows);

describe("personName", () => {
  it("is empty for no person, a fixed phrase for a person without a name, and tidies a real name", () => {
    expect(personName(null)).toBe("");
    expect(personName("")).toBe("(no name recorded)");
    expect(personName("   \t ")).toBe("(no name recorded)");
    expect(personName("  Vera \n  Owner  ")).toBe("Vera Owner");
    expect(personName("अर्जुन शर्मा")).toBe("अर्जुन शर्मा");
  });

  it("never lets an e-mail address through, even when someone typed one as their name", () => {
    for (const name of ["alice@example.test", "Alice <alice@example.test>", "a.b+c@sub.example.co.in"]) {
      expect(personName(name)).toBe("(name hidden: it looks like an e-mail address)");
    }
  });

  it("cuts an absurdly long name at 120 characters", () => {
    expect(Array.from(personName("x".repeat(500))).length).toBe(120);
  });
});

describe("the files", () => {
  const files = buildExportFiles(sampleData());
  const byName = (name: string) => files.find((f) => f.name === name)!;

  it("lists every file the brief asks for, once, in a fixed order, with a description and a header row", () => {
    expect(files.map((f) => f.name)).toEqual([
      "company.csv",
      "financial_years.csv",
      "ledger_groups.csv",
      "ledgers.csv",
      "parties.csv",
      "opening_balances.csv",
      "vouchers.csv",
      "voucher_lines.csv",
      "invoices.csv",
      "invoice_lines.csv",
      "invoice_tax_lines.csv",
      "credit_debit_notes.csv",
      "credit_debit_note_lines.csv",
      "credit_debit_note_tax_lines.csv",
      "items.csv",
      "stock_movements.csv",
      "stock_adjustment_lines.csv",
      "gst_registration.csv",
      "gst_ledgers.csv",
      "tax_rates.csv",
      "party_tax_details.csv",
      "trial_balance_2026-27.csv",
      "audit_log.csv",
      "members.csv",
    ]);
    expect(new Set(files.map((f) => f.name)).size).toBe(files.length);
    for (const file of files) {
      expect(file.description.length, file.name).toBeGreaterThan(20);
      expect(file.rows.length, file.name).toBeGreaterThanOrEqual(1); // the header
      expect(
        file.rows[0]!.every((cell) => typeof cell === "string" && cell !== ""),
        file.name,
      ).toBe(true);
    }
  });

  it("writes one row per record and the header's width on every row", () => {
    for (const file of files) {
      const width = file.rows[0]!.length;
      file.rows.forEach((row, i) => expect(row.length, `${file.name} row ${i}`).toBe(width));
    }
    expect(byName("vouchers.csv").rows).toHaveLength(1 + 2);
    expect(byName("voucher_lines.csv").rows).toHaveLength(1 + 2);
    expect(byName("ledgers.csv").rows).toHaveLength(1 + 2);
    expect(byName("financial_years.csv").rows).toHaveLength(1 + 2);
  });

  it("marks drafts by their status and keeps their lines", () => {
    const vouchers = csvOf(voucherRows(sampleData()));
    expect(vouchers).toContain(",payment,,2026-06-15,2026-27,draft,"); // no number yet, status draft
    expect(csvOf(voucherLineRows(sampleData()))).toContain(",draft,1,");
  });

  it("puts the parties in their own file: ledgers marked as a customer or a supplier", () => {
    const rows = partyRows(sampleData());
    expect(rows).toHaveLength(2);
    expect(rows[1]![2]).toBe("customer");
  });

  it("writes amounts as plain numbers exactly as given (negative and two decimals) and quantities with three", () => {
    const text = csvOf(buildExportFiles(sampleData()).find((f) => f.name === "invoices.csv")!.rows);
    // a negative round-off is NOT quote-guarded; an invoice without tax ends in "0.00,No" and seven empty GST cells
    expect(text).toContain(",1000.40,-0.40,1000.00,0.00,No,,,,,,,\r\n");
    // a taxed invoice: tax total, rounding option, place of supply (code and name), both GSTINs and states
    expect(text).toContain(
      ",1000.00,0.00,1180.00,180.00,Yes,invoice_total_only,29,Karnataka,27AAAAA0000A1Z5,27,29AAAAA0000A1Z5,29\r\n",
    );
    expect(csvOf(byName("invoice_lines.csv").rows)).toContain(",10.000,100.04,1000.40,");
    expect(csvOf(byName("items.csv").rows)).toContain(",20.000,2200.00,");
    expect(csvOf(byName("voucher_lines.csv").rows)).toContain(",0.00,123456.50,normal,");
  });

  it("guards every typed text cell against spreadsheet formulas, and only those", () => {
    const vouchers = csvOf(byName("vouchers.csv").rows);
    expect(vouchers).toContain(`"'=HYPERLINK(""http://evil.example"",""click"")"`); // quoted (comma, quotes) and apostrophe-prefixed
    expect(csvOf(byName("ledgers.csv").rows)).toContain("'@SUM(A1:A9) Traders");
    expect(csvOf(byName("voucher_lines.csv").rows)).toContain("'-5 starting float");
    expect(csvOf(byName("invoices.csv").rows)).toContain("'+91 98765 43210");
    expect(csvOf(byName("company.csv").rows)).toContain("'=1+1 Private Limited");
    // a real amount keeps its minus sign
    expect(csvOf(byName("invoices.csv").rows)).not.toContain("'-0.40");
  });

  it("quotes commas, quotes and line breaks and keeps non-Latin text", () => {
    expect(csvOf(byName("ledgers.csv").rows)).toContain('"line one\nline two, with a ""quote"""');
    expect(csvOf(byName("company.csv").rows)).toContain('"Sharma Traders, “North”"');
    expect(csvOf(byName("invoice_lines.csv").rows)).toContain("Steel rod स्टील");
  });

  it("writes the company profile and every policy with its plain label and the retention sentence", () => {
    const text = csvOf(byName("company.csv").rows);
    expect(text).toContain("Policy,Year-end treatment,balance_forward,Balance forward");
    expect(text).toContain(
      'Policy,Stock valuation,fifo,"First in, first out (FIFO). Not verified by a Chartered Accountant',
    );
    expect(text).toContain("Not verified by a Chartered Accountant"); // the non-default option says so
    expect(text).toContain("Policy,Retention period (years),10,");
    expect(text).toContain("at least 7 years from the date the audit report is issued");
  });

  it("gives the retention dates of every year as recorded, and blank where none was recorded", () => {
    const text = csvOf(byName("financial_years.csv").rows);
    expect(text).toContain(
      "2025-26,2025-04-01,2026-03-31,locked,Year closed,2026-04-10T11:00:00+05:30,Vera Owner,2026-06-30,2036-06-30",
    );
    expect(text).toMatch(/2026-27,2026-04-01,2027-03-31,open,,,,,\r\n/);
  });

  it("never writes an e-mail address or a user id: members are a name, a role and a state", () => {
    const rows = memberRows(sampleData());
    expect(rows[0]).toEqual(["Name", "Role", "Status", "Added on (IST)"]);
    expect(rows.slice(1).map((r) => r[0])).toEqual([
      "Vera Owner",
      "(name hidden: it looks like an e-mail address)",
      "(no name recorded)",
    ]);
    const everything = files.map((f) => csvOf(f.rows)).join("\n");
    expect(everything).not.toMatch(/alice@example\.test/);
    expect(everything).not.toMatch(/owner@example\.test/);
    // the only UUID-shaped values are record ids (the fixture's), never a user id
    expect(csvOf(rows)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  });

  it("names a repeated year label once each, and gives a year with no usable label a name", () => {
    const data = sampleData();
    const report = data.trialBalances[0]!.report;
    const many = buildExportFiles({
      ...data,
      trialBalances: [
        { yearLabel: "2026-27", startDate: "2026-04-01", endDate: "2027-03-31", report },
        { yearLabel: "2026/27", startDate: "2027-04-01", endDate: "2028-03-31", report },
        { yearLabel: "साल", startDate: "2028-04-01", endDate: "2029-03-31", report },
      ],
    })
      .map((f) => f.name)
      .filter((n) => n.startsWith("trial_balance_"));
    expect(many).toEqual(["trial_balance_2026-27.csv", "trial_balance_2026-27_2.csv", "trial_balance_year.csv"]);
  });

  it("has a trial balance per financial year that says posted vouchers only", () => {
    const tb = byName("trial_balance_2026-27.csv");
    expect(tb.description).toMatch(/Posted vouchers only/);
    expect(tb.rows[1]).toEqual(expect.arrayContaining(["Assets", "Cash"]));
  });
});

describe("the GST records (workstream H)", () => {
  const data = sampleData();
  const cell = (rows: ReturnType<typeof invoiceRows>, row: number, column: string): unknown =>
    rows[row]![rows[0]!.indexOf(column)];

  it("writes the registration as one row, with the state's name beside its code, and the person as a name", () => {
    const rows = gstRegistrationRows(data);
    expect(rows[0]).toEqual([
      "Registration type",
      "GSTIN",
      "State code",
      "State",
      "Last changed at (IST)",
      "Last changed by",
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual([
      "regular",
      "27AAAAA0000A1Z5",
      "27",
      "Maharashtra",
      "2026-04-02T09:00:00+05:30",
      "Vera Owner",
    ]);
  });

  it("writes the six ledgers in the order of the heads, guarding a typed name", () => {
    const rows = gstLedgerRows(data);
    expect(rows.slice(1).map((r) => r[0])).toEqual([
      "Output CGST",
      "Output SGST",
      "Output IGST",
      "Input CGST",
      "Input SGST",
      "Input IGST",
    ]);
    expect(csvOf(rows)).toContain("'=Output IGST"); // the formula guard
    expect(rows[6]![3]).toBe("No"); // the inactive one says so
  });

  it("writes every tax rate with its percentage as a number cell with three decimals, and guards a typed name", () => {
    const rows = taxRateRows(data);
    expect(rows).toHaveLength(1 + 3);
    const text = csvOf(rows);
    expect(text).toContain(",GST 5%,5.000,Yes,");
    expect(text).toContain(",GST 18%,18.000,Yes,");
    expect(text).toContain(",'-12 special,12.500,No,"); // a name that starts with a minus is guarded; the percentage is not
    expect(text).not.toContain("'12.500");
    expect(rows[3]![5]).toBe(""); // created by nobody recorded: empty, not a made-up name
  });

  it("writes the GSTIN and state of a party, and never an e-mail address typed as a person's name", () => {
    const rows = partyTaxRows(data);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual([
      "00000000-0000-4000-8000-000000000021",
      "@SUM(A1:A9) Traders",
      "customer",
      "29AAAAA0000A1Z5",
      "29",
      "Karnataka",
      "2026-04-02T09:10:00+05:30",
      "(name hidden: it looks like an e-mail address)",
    ]);
    expect(csvOf(rows)).toContain("'@SUM(A1:A9) Traders");
    expect(csvOf(rows)).not.toContain("owner@example.test");
  });

  it("writes one row per invoice and rate, the tax kinds as columns, all amounts as exact decimal text", () => {
    const rows = invoiceTaxLineRows(data);
    expect(rows[0]).toEqual([
      "Voucher id",
      "Invoice number",
      "Kind",
      "Status",
      "Date",
      "Tax rate (%)",
      "Taxable value",
      "CGST",
      "SGST",
      "IGST",
    ]);
    expect(rows).toHaveLength(2);
    expect(csvOf(rows)).toContain(",INV-2,sales,posted,2026-07-02,18.000,1000.00,0.00,0.00,180.00\r\n");
  });

  it("puts the GST snapshot on the invoice row and leaves an untaxed invoice blank", () => {
    const rows = invoiceRows(data);
    expect(cell(rows, 1, "GST taxed")).toBe("No");
    expect(cell(rows, 1, "Place of supply (state code)")).toBeNull();
    expect(cell(rows, 2, "GST taxed")).toBe("Yes");
    expect(cell(rows, 2, "Tax rounding option")).toBe("invoice_total_only");
    expect(cell(rows, 2, "Place of supply (state code)")).toBe("29");
    expect(cell(rows, 2, "Place of supply (state)")).toBe("Karnataka");
    expect(cell(rows, 2, "Company state code")).toBe("27");
    expect(cell(rows, 2, "Party GSTIN")).toBe("29AAAAA0000A1Z5");
  });

  it("puts HSN/SAC, the tax rate and the taxable value on the invoice line; a leading zero stays; the line's own tax stays empty when none is stored", () => {
    const rows = invoiceLineRows(data);
    expect(rows[0]!.slice(-8)).toEqual([
      "HSN/SAC",
      "Tax rate id",
      "Tax rate",
      "Tax rate (%)",
      "Taxable value",
      "CGST",
      "SGST",
      "IGST",
    ]);
    const text = csvOf(rows);
    expect(text).toContain(",0101,00000000-0000-4000-8000-000000000081,GST 18%,18.000,1000.00,,,\r\n");
    // the untaxed line has eight empty cells at the end
    expect(text).toContain(",1000.40,00000000-0000-4000-8000-000000000022,Sales,,,,,,,,\r\n");
  });

  it("writes the credit and debit notes: the invoice they are against, the reason as text, the exact amounts", () => {
    const header = noteRows(data)[0]!;
    expect(header.slice(0, 10)).toEqual([
      "Voucher id",
      "Kind",
      "Number",
      "Date",
      "Status",
      "Against voucher id",
      "Against number",
      "Party ledger id",
      "Party",
      "Reason",
    ]);
    const text = csvOf(noteRows(data));
    expect(text).toContain(",credit_note,CN-1,2026-07-10,posted,");
    expect(text).toContain(",INV-2,"); // the invoice the note is against
    expect(text).toContain("'=Price allowance"); // a typed reason that starts with = is guarded
    expect(text).toContain(
      ",100.00,0.00,118.00,18.00,Yes,invoice_total_only,29,Karnataka,27AAAAA0000A1Z5,27,29AAAAA0000A1Z5,29\r\n",
    );
  });

  it("writes an allowance line with no quantity and no rate, and the tax of the note by rate", () => {
    const lines = noteLineRows(data);
    expect(lines[0]!.slice(3, 6)).toEqual(["Line", "Against line", "Mode"]);
    const text = csvOf(lines);
    expect(text).toContain(",1,1,amount,Wire 0101,,,,,100.00,"); // no item, no quantity, no rate
    expect(text).toContain(",0101,00000000-0000-4000-8000-000000000081,GST 18%,18.000,100.00,,,\r\n");
    const tax = csvOf(noteTaxLineRows(data));
    expect(tax).toContain(",credit_note,posted,2026-07-10,18.000,100.00,0.00,0.00,18.00\r\n");
  });

  it("puts the HSN/SAC code and the default tax rate on the item", () => {
    const rows = itemRows(data);
    expect(rows[0]!.slice(-3)).toEqual(["HSN/SAC", "Default tax rate id", "Default tax rate"]);
    expect(csvOf(rows)).toContain(",7214,00000000-0000-4000-8000-000000000080,GST 5%\r\n");
  });

  it("a company that never recorded GST gets the five GST files with only their header, and no error", () => {
    const none = sampleData({
      gstRegistration: null,
      gstLedgers: [],
      taxRates: [],
      partyTax: [],
      invoiceTaxLines: [],
      notes: [],
      noteLines: [],
      noteTaxLines: [],
    });
    const files = buildExportFiles(none);
    for (const name of [
      "credit_debit_notes.csv",
      "credit_debit_note_lines.csv",
      "credit_debit_note_tax_lines.csv",
      "gst_registration.csv",
      "gst_ledgers.csv",
      "tax_rates.csv",
      "party_tax_details.csv",
      "invoice_tax_lines.csv",
    ]) {
      const file = files.find((f) => f.name === name);
      expect(file, name).toBeDefined();
      expect(file!.rows, name).toHaveLength(1);
    }
  });

  it("never turns a state code into a guess: an unknown code has an empty name", () => {
    const odd = sampleData({
      gstRegistration: { type: "regular", gstin: null, stateCode: "28", updatedAtIst: "x", updatedBy: null },
    });
    expect(gstRegistrationRows(odd)[1]!.slice(2, 4)).toEqual(["28", ""]);
  });

  it("says in the descriptions what is stored where, without any claim about the law", () => {
    const files = buildExportFiles(data);
    const words = files.map((f) => `${f.name} ${f.description}`).join("\n");
    expect(words).toContain("Round each tax line");
    expect(words).not.toMatch(/compliant|compliance|legally sufficient|filing-ready|GST-ready/i);
  });
});
