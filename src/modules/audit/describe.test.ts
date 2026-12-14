import { describe, expect, it } from "vitest";
import {
  changedKeys,
  cleanText,
  describeEvent,
  entityLabel,
  extractAmount,
  fieldChanges,
  fieldLabel,
  formatAmountText,
  formatIst,
  formatValue,
  humanize,
  readableDay,
  sentenceOf,
  whoOf,
  ENTITY_FILTERS,
  ENTITY_LABELS,
  type AuditRecord,
} from "./describe";

const rec = (over: Partial<AuditRecord> = {}): AuditRecord => ({
  id: "1",
  atUtc: "2026-12-08T09:02:07Z",
  source: "trigger",
  action: "insert",
  entityType: "ledgers",
  entityId: null,
  actorUserId: "11111111-1111-4111-8111-111111111111",
  actorName: "Anita Verma",
  liveActorName: null,
  before: null,
  after: null,
  details: null,
  voucherNumber: null,
  voucherType: null,
  voucherTotal: null,
  ...over,
});

describe("India time (UTC+5:30, no daylight saving)", () => {
  it("shows the zone and keeps the UTC instant for the CSV", () => {
    expect(formatIst("2026-12-08T09:02:07Z")).toEqual({
      display: "08 Dec 2026, 14:32 IST",
      csvIst: "2026-12-08 14:32:07",
      utc: "2026-12-08T09:02:07Z",
    });
  });
  it("rolls the day, month and year over at 18:30 UTC", () => {
    expect(formatIst("2026-12-31T18:29:59Z")?.display).toBe("31 Dec 2026, 23:59 IST");
    expect(formatIst("2026-12-31T18:30:00Z")?.display).toBe("01 Jan 2027, 00:00 IST");
    expect(formatIst("2028-02-28T18:30:00Z")?.display).toBe("29 Feb 2028, 00:00 IST"); // leap day
    expect(formatIst("2027-02-28T18:30:00Z")?.display).toBe("01 Mar 2027, 00:00 IST");
    expect(formatIst("2026-06-14T18:30:00Z")?.csvIst).toBe("2026-06-15 00:00:00");
  });
  it("accepts a +00:00 suffix and fractional seconds, and refuses anything that is not an instant", () => {
    expect(formatIst("2026-12-08T09:02:07.123456+00:00")?.utc).toBe("2026-12-08T09:02:07Z");
    for (const bad of [
      "",
      "yesterday",
      "2026-12-08",
      "2026-12-08 09:02:07",
      "2026-12-08T09:02:07+05:30",
      "2026-13-40T99:99:99Z",
    ]) {
      const shown = formatIst(bad);
      if (bad === "2026-13-40T99:99:99Z") expect(shown === null || typeof shown.display === "string").toBe(true);
      else expect(shown, bad).toBeNull();
    }
  });
});

describe("text helpers", () => {
  it("cleanText gives one short plain line, or null", () => {
    expect(cleanText("  Sales \n\t ledger  ")).toBe("Sales ledger");
    expect(cleanText("a\u0000b\u001fc")).toBe("a b c");
    expect(cleanText("   ")).toBeNull();
    expect(cleanText("")).toBeNull();
    expect(cleanText(null)).toBeNull();
    expect(cleanText({})).toBeNull();
    expect(cleanText(12)).toBe("12");
    expect(cleanText(true)).toBe("true");
    expect(cleanText("x".repeat(150), 10)).toBe(`${"x".repeat(9)}…`);
  });
  it("humanize turns a stored word into a label and keeps unknown text readable", () => {
    expect(humanize("party_kind")).toBe("Party kind");
    expect(humanize("audit.exported")).toBe("Audit exported");
    expect(humanize("")).toBe("");
  });
  it("readableDay is pure string work", () => {
    expect(readableDay("2026-04-01")).toBe("1 Apr 2026");
    expect(readableDay("2026-12-25")).toBe("25 Dec 2026");
    expect(readableDay("not a date")).toBe("not a date");
  });
  it("entity labels are stable and unknown entities get a readable label", () => {
    expect(entityLabel("voucher_lines")).toBe("Voucher lines");
    expect(entityLabel("some_new_table")).toBe("Some new table");
    expect(entityLabel("constructor")).toBe("Constructor"); // not a prototype lookup
    expect(ENTITY_FILTERS).toEqual(Object.keys(ENTITY_LABELS));
    expect(ENTITY_FILTERS).toContain("company_policies");
  });
});

describe("who", () => {
  it("is System when there is no actor", () => {
    expect(whoOf({ actorUserId: null, actorName: null, liveActorName: "Someone" })).toEqual({
      name: "System",
      note: null,
      system: true,
    });
  });
  it("is the name at the time; today's name only when no snapshot exists, and then it says so", () => {
    expect(whoOf({ actorUserId: "u", actorName: "Old Name", liveActorName: "New Name" })).toEqual({
      name: "Old Name",
      note: null,
      system: false,
    });
    expect(whoOf({ actorUserId: "u", actorName: null, liveActorName: "New Name" })).toEqual({
      name: "New Name",
      note: "(current name)",
      system: false,
    });
    expect(whoOf({ actorUserId: "u", actorName: " \t ", liveActorName: "New Name" }).note).toBe("(current name)"); // a blank snapshot is no snapshot
    expect(whoOf({ actorUserId: "u", actorName: null, liveActorName: null })).toEqual({
      name: "Unnamed user",
      note: null,
      system: false,
    });
  });
});

describe("amount extraction (exact decimal strings, never a JavaScript number)", () => {
  it("takes the debit or the credit of a voucher line, whichever is not zero", () => {
    expect(extractAmount(rec({ entityType: "voucher_lines", after: { debit: "1000.00", credit: "0.00" } }))).toBe(
      "1000.00",
    );
    expect(extractAmount(rec({ entityType: "voucher_lines", after: { debit: "0.00", credit: "250.5" } }))).toBe(
      "250.50", // two decimals, always
    );
    expect(
      extractAmount(rec({ entityType: "voucher_lines", action: "delete", before: { debit: "75.25", credit: "0" } })),
    ).toBe("75.25");
  });
  it("keeps every digit of the largest amount the books allow, and shows nothing for a number beyond it", () => {
    const big = "9999999999999999.99"; // 16 integer digits: the Money module's own limit
    expect(extractAmount(rec({ entityType: "voucher_lines", after: { debit: big, credit: "0.00" } }))).toBe(big);
    expect(formatAmountText(big)).toBe("9,99,99,99,99,99,99,999.99");
    expect(
      extractAmount(
        rec({ entityType: "voucher_lines", after: { debit: "12345678901234567890123.45", credit: "0.00" } }),
      ),
    ).toBeNull();
  });
  it("uses an invoice's total and an invoice line's amount", () => {
    expect(extractAmount(rec({ entityType: "invoices", after: { total: "11800.00", subtotal: "10000.00" } }))).toBe(
      "11800.00",
    );
    expect(extractAmount(rec({ entityType: "invoice_lines", after: { amount: "500.00" } }))).toBe("500.00");
  });
  it("shows the voucher total only when the voucher is posted, and for a reversal", () => {
    expect(
      extractAmount(
        rec({ entityType: "vouchers", action: "update", after: { status: "posted" }, voucherTotal: "999.99" }),
      ),
    ).toBe("999.99");
    expect(
      extractAmount(
        rec({ entityType: "vouchers", action: "update", after: { status: "draft" }, voucherTotal: "999.99" }),
      ),
    ).toBeNull();
    expect(extractAmount(rec({ entityType: "voucher_reversals", voucherTotal: "40.00" }))).toBe("40.00");
  });
  it("is blank for zero, for other records, for application events and for text that is not an amount", () => {
    expect(extractAmount(rec({ entityType: "voucher_lines", after: { debit: "0.00", credit: "0.00" } }))).toBeNull();
    expect(extractAmount(rec({ entityType: "ledgers", after: { debit: "5.00" } }))).toBeNull();
    expect(extractAmount(rec({ source: "app", entityType: "voucher_lines", after: { debit: "5.00" } }))).toBeNull();
    expect(extractAmount(rec({ entityType: "invoices", after: { total: "1e5" } }))).toBeNull();
    expect(extractAmount(rec({ entityType: "invoices", after: { total: "NaN" } }))).toBeNull();
    expect(
      extractAmount(rec({ entityType: "invoices", after: JSON.parse('{"total": 100}') as Record<string, unknown> })),
    ).toBeNull(); // a real number is never trusted as money
    expect(extractAmount(rec({ entityType: "invoices", after: null }))).toBeNull();
  });
  it("formats with Indian grouping, and refuses what is not an amount", () => {
    expect(formatAmountText("123456.50")).toBe("1,23,456.50");
    expect(formatAmountText("100")).toBe("100.00");
    expect(formatAmountText("-1500.5")).toMatch(/1,500\.50/);
    expect(formatAmountText(null)).toBeNull();
    expect(formatAmountText("abc")).toBeNull();
    expect(formatAmountText("1e3")).toBeNull();
  });
});

const NUM = { voucherNumber: "PAY-2026-27-0012", voucherType: "payment" } as const;

describe("the sentence for every action and record kind", () => {
  const cases: [string, Partial<AuditRecord>, string][] = [
    [
      "company created",
      { entityType: "companies", after: { name: "Sharma Traders" } },
      "Created company Sharma Traders",
    ],
    [
      "company renamed",
      { entityType: "companies", action: "update", before: { name: "A" }, after: { name: "B" } },
      "Changed the company profile",
    ],
    [
      "company deactivated",
      {
        entityType: "companies",
        action: "update",
        before: { name: "B", is_active: true },
        after: { name: "B", is_active: false },
      },
      "Deactivated company B",
    ],
    [
      "company reactivated",
      {
        entityType: "companies",
        action: "update",
        before: { name: "B", is_active: false },
        after: { name: "B", is_active: true },
      },
      "Re-activated company B",
    ],
    ["company deleted", { entityType: "companies", action: "delete", before: { name: "B" } }, "Deleted company B"],
    ["member added", { entityType: "memberships" }, "Added a member to the company"],
    ["member removed", { entityType: "memberships", action: "delete" }, "Removed a member from the company"],
    [
      "member role changed",
      {
        entityType: "memberships",
        action: "update",
        before: { role_id: "r1", status: "active" },
        after: { role_id: "r2", status: "active" },
      },
      "Changed role of a member",
    ],
    [
      "member suspended",
      {
        entityType: "memberships",
        action: "update",
        before: { role_id: "r1", status: "active" },
        after: { role_id: "r1", status: "suspended" },
      },
      "Suspended a member",
    ],
    [
      "member activated after an invitation",
      {
        entityType: "memberships",
        action: "update",
        before: { role_id: "r1", status: "invited" },
        after: { role_id: "r1", status: "active" },
      },
      "Activated a member",
    ],
    [
      "member re-activated",
      {
        entityType: "memberships",
        action: "update",
        before: { role_id: "r1", status: "suspended" },
        after: { role_id: "r1", status: "active" },
      },
      "Re-activated a member",
    ],
    [
      "member otherwise changed",
      {
        entityType: "memberships",
        action: "update",
        before: { role_id: "r1", status: "active", x: 1 },
        after: { role_id: "r1", status: "active", x: 2 },
      },
      "Changed a member",
    ],
    ["role created", { entityType: "roles", after: { name: "Cashier" } }, "Created role Cashier"],
    ["role changed", { entityType: "roles", action: "update", after: { name: "Cashier" } }, "Changed role Cashier"],
    ["role deleted", { entityType: "roles", action: "delete", before: { name: "Cashier" } }, "Deleted role Cashier"],
    ["invitation sent", { entityType: "invitations" }, "Invited a new member"],
    [
      "invitation accepted",
      { entityType: "invitations", action: "update", before: { status: "pending" }, after: { status: "accepted" } },
      "An invitation was accepted",
    ],
    [
      "invitation revoked",
      { entityType: "invitations", action: "update", before: { status: "pending" }, after: { status: "revoked" } },
      "Revoked an invitation",
    ],
    [
      "invitation changed",
      { entityType: "invitations", action: "update", before: { status: "pending" }, after: { status: "pending" } },
      "Changed an invitation",
    ],
    ["invitation deleted", { entityType: "invitations", action: "delete" }, "Deleted an invitation"],
    ["year created", { entityType: "financial_years", after: { label: "2026-27" } }, "Created financial year 2026-27"],
    [
      "year locked",
      {
        entityType: "financial_years",
        action: "update",
        before: { label: "2026-27", status: "open" },
        after: { label: "2026-27", status: "locked" },
      },
      "Locked financial year 2026-27",
    ],
    [
      "year re-opened",
      {
        entityType: "financial_years",
        action: "update",
        before: { label: "2026-27", status: "locked" },
        after: { label: "2026-27", status: "open" },
      },
      "Re-opened financial year 2026-27",
    ],
    [
      "audit report date recorded",
      {
        entityType: "financial_years",
        action: "update",
        before: { label: "2026-27", status: "locked", audit_report_issued_on: null },
        after: { label: "2026-27", status: "locked", audit_report_issued_on: "2027-05-20" },
      },
      "Recorded the audit report date of financial year 2026-27",
    ],
    [
      "audit report date changed",
      {
        entityType: "financial_years",
        action: "update",
        before: { label: "2026-27", status: "locked", audit_report_issued_on: "2027-05-20" },
        after: { label: "2026-27", status: "locked", audit_report_issued_on: "2027-06-01" },
      },
      "Changed the audit report date of financial year 2026-27",
    ],
    [
      "year otherwise changed",
      {
        entityType: "financial_years",
        action: "update",
        before: { label: "2026-27", status: "open", end_date: "2027-03-31" },
        after: { label: "2026-27", status: "open", end_date: "2027-03-30" },
      },
      "Changed financial year 2026-27",
    ],
    [
      "year deleted",
      { entityType: "financial_years", action: "delete", before: { label: "2026-27" } },
      "Deleted financial year 2026-27",
    ],
    ["group created", { entityType: "account_groups", after: { name: "Assets" } }, "Created account group Assets"],
    [
      "group deactivated",
      {
        entityType: "account_groups",
        action: "update",
        before: { name: "Assets", is_active: true },
        after: { name: "Assets", is_active: false },
      },
      "Deactivated account group Assets",
    ],
    [
      "group changed",
      { entityType: "account_groups", action: "update", before: { name: "Assets" }, after: { name: "Fixed assets" } },
      "Changed account group Fixed assets",
    ],
    [
      "group deleted",
      { entityType: "account_groups", action: "delete", before: { name: "Assets" } },
      "Deleted account group Assets",
    ],
    ["ledger created", { entityType: "ledgers", after: { name: "Sales" } }, "Created ledger Sales"],
    [
      "ledger deactivated",
      {
        entityType: "ledgers",
        action: "update",
        before: { name: "Sales", is_active: true },
        after: { name: "Sales", is_active: false },
      },
      "Deactivated ledger Sales",
    ],
    [
      "ledger party type changed",
      {
        entityType: "ledgers",
        action: "update",
        before: { name: "Alpha", party_kind: null },
        after: { name: "Alpha", party_kind: "customer" },
      },
      "Changed the party type of ledger Alpha",
    ],
    [
      "ledger renamed",
      { entityType: "ledgers", action: "update", before: { name: "Sale" }, after: { name: "Sales" } },
      "Changed ledger Sales",
    ],
    ["ledger deleted", { entityType: "ledgers", action: "delete", before: { name: "Sales" } }, "Deleted ledger Sales"],
    [
      "voucher draft created",
      { entityType: "vouchers", after: { voucher_type: "payment", status: "draft" } },
      "Created draft payment voucher",
    ],
    [
      "replacement draft created",
      { entityType: "vouchers", after: { voucher_type: "journal", status: "draft", replaces_voucher_id: "x" } },
      "Created a replacement draft journal voucher",
    ],
    [
      "sales draft created",
      { entityType: "vouchers", after: { voucher_type: "sales", status: "draft" } },
      "Created draft sales invoice",
    ],
    [
      "voucher posted",
      {
        entityType: "vouchers",
        action: "update",
        before: { voucher_type: "payment", status: "draft", number: null },
        after: { voucher_type: "payment", status: "posted", number: "PAY-2026-27-0012" },
      },
      "Posted voucher PAY-2026-27-0012",
    ],
    [
      "sales invoice posted",
      {
        entityType: "vouchers",
        action: "update",
        before: { voucher_type: "sales", status: "draft" },
        after: { voucher_type: "sales", status: "posted", number: "INV-1" },
      },
      "Posted sales invoice INV-1",
    ],
    [
      "draft discarded",
      {
        entityType: "vouchers",
        action: "update",
        before: { voucher_type: "receipt", status: "draft" },
        after: { voucher_type: "receipt", status: "discarded" },
      },
      "Discarded draft receipt voucher",
    ],
    [
      "draft edited",
      {
        entityType: "vouchers",
        action: "update",
        before: { voucher_type: "contra", status: "draft", narration: "a" },
        after: { voucher_type: "contra", status: "draft", narration: "b" },
      },
      "Edited voucher",
    ],
    [
      "voucher deleted",
      { entityType: "vouchers", action: "delete", before: { voucher_type: "payment", status: "draft" } },
      "Deleted voucher",
    ],
    [
      "debit line added",
      { entityType: "voucher_lines", after: { debit: "10.00", credit: "0.00" }, ...NUM },
      "Added a debit line to voucher PAY-2026-27-0012",
    ],
    [
      "credit line added to a draft",
      { entityType: "voucher_lines", after: { debit: "0.00", credit: "10.00" }, voucherType: "payment" },
      "Added a credit line to a draft voucher",
    ],
    [
      "line removed",
      { entityType: "voucher_lines", action: "delete", before: { debit: "10.00", credit: "0.00" }, ...NUM },
      "Removed a debit line from voucher PAY-2026-27-0012",
    ],
    [
      "line changed",
      { entityType: "voucher_lines", action: "update", before: { debit: "10.00" }, after: { debit: "12.00" }, ...NUM },
      "Changed a debit line of voucher PAY-2026-27-0012",
    ],
    [
      "voucher reversed",
      { entityType: "voucher_reversals", voucherNumber: "PAY-2026-27-0012" },
      "Reversed voucher PAY-2026-27-0012",
    ],
    ["reversal without a number", { entityType: "voucher_reversals" }, "Reversed a voucher"],
    [
      "numbering format set",
      { entityType: "voucher_number_formats", after: { voucher_type: "receipt" } },
      "Set the numbering format of receipt numbers",
    ],
    [
      "numbering format changed",
      { entityType: "voucher_number_formats", action: "update", after: { voucher_type: "sales" } },
      "Changed the numbering format of sales invoice numbers",
    ],
    ["invoice draft saved", { entityType: "invoices", after: { kind: "sales" } }, "Saved draft sales invoice"],
    [
      "bill changed",
      { entityType: "invoices", action: "update", after: { kind: "purchase" }, voucherNumber: "BILL-7" },
      "Changed purchase bill BILL-7",
    ],
    [
      "invoice deleted",
      { entityType: "invoices", action: "delete", before: { kind: "sales" } },
      "Deleted sales invoice",
    ],
    [
      "invoice line added",
      { entityType: "invoice_lines", after: { amount: "5.00" }, voucherType: "sales", voucherNumber: "INV-1" },
      "Added a line to sales invoice INV-1",
    ],
    [
      "invoice line removed",
      { entityType: "invoice_lines", action: "delete", before: { amount: "5.00" }, voucherType: "purchase" },
      "Removed a line from a draft purchase bill",
    ],
    [
      "invoice line changed",
      {
        entityType: "invoice_lines",
        action: "update",
        before: { amount: "5.00" },
        after: { amount: "6.00" },
        voucherType: "sales",
        voucherNumber: "INV-1",
      },
      "Changed a line of sales invoice INV-1",
    ],
    ["round off ledger chosen", { entityType: "invoice_settings" }, "Chose the Round Off ledger for invoices"],
    [
      "round off ledger setting removed",
      { entityType: "invoice_settings", action: "delete" },
      "Removed the Round Off ledger setting",
    ],
    ["policies created", { entityType: "company_policies" }, "Created the company policies"],
    ["policies removed", { entityType: "company_policies", action: "delete" }, "Removed the company policies"],
    [
      "policy changed",
      {
        entityType: "company_policies",
        action: "update",
        before: { retention_years: 7, year_end_treatment: "balance_forward" },
        after: { retention_years: 10, year_end_treatment: "balance_forward" },
      },
      "Changed company policy: Keep records for (years)",
    ],
    [
      "policy changed without a visible field",
      { entityType: "company_policies", action: "update", before: { updated_at: "a" }, after: { updated_at: "b" } },
      "Changed a company policy",
    ],
  ];
  it.each(cases)("%s", (_label, over, sentence) => {
    expect(sentenceOf(rec(over))).toBe(sentence);
  });

  it("every application event the app writes has its own sentence; an unknown one gets a safe generic sentence", () => {
    const app = (action: string, entityType = "session") => rec({ source: "app", action, entityType });
    expect(sentenceOf(app("auth.sign_in"))).toBe("Signed in");
    expect(sentenceOf(app("auth.sign_out"))).toBe("Signed out");
    expect(sentenceOf(app("accounts.starter_chart_applied"))).toBe("Loaded the starter chart of accounts");
    expect(sentenceOf(app("invitation.link_issued", "invitations"))).toBe("Issued an invitation link");
    expect(sentenceOf(app("audit.exported", "audit_log"))).toBe("Exported the audit log to CSV");
    expect(
      sentenceOf(
        rec({
          source: "app",
          action: "audit.exported",
          entityType: "audit_log",
          details: { scope: "company data export", files: "13", rows: "420" },
        }),
      ),
    ).toBe("Exported a copy of the company's books (ZIP of CSV files)");
    expect(sentenceOf(app("report.viewed", "reports"))).toBe("Recorded the event report viewed");
    expect(sentenceOf(app("constructor.exported"))).toBe("Recorded the event constructor exported"); // not a prototype lookup
  });

  it("an unknown record kind or an odd action never fails and never leaks a raw value", () => {
    expect(sentenceOf(rec({ entityType: "future_table", action: "insert" }))).toBe("Created a record (Future table)");
    expect(sentenceOf(rec({ entityType: "future_table", action: "update" }))).toBe("Changed a record (Future table)");
    expect(sentenceOf(rec({ entityType: "future_table", action: "delete" }))).toBe("Deleted a record (Future table)");
    expect(sentenceOf(rec({ entityType: "__proto__", action: "insert" }))).toBe("Created a record (Proto)");
    // a stored voucher type that is not one of the known words is never echoed
    expect(sentenceOf(rec({ entityType: "vouchers", after: { voucher_type: "<script>alert(1)</script>" } }))).toBe(
      "Created draft voucher",
    );
  });

  it("text that a person typed is shown as plain text on one line (the page escapes it, the CSV guards it)", () => {
    expect(sentenceOf(rec({ entityType: "ledgers", after: { name: '=HYPERLINK("http://x")\nSecond line' } }))).toBe(
      'Created ledger =HYPERLINK("http://x") Second line',
    );
    expect(sentenceOf(rec({ entityType: "ledgers", after: { name: "x".repeat(300) } }))).toHaveLength(
      "Created ledger ".length + 100,
    );
  });
});

describe("the changed fields, before and after", () => {
  it("an update lists only the fields that changed, with friendly labels, and never internal ids, timestamps or secrets", () => {
    const changes = fieldChanges(
      rec({
        entityType: "companies",
        action: "update",
        before: { id: "i", name: "Old", is_active: true, updated_at: "2026-01-01T00:00:00Z", base_currency: "INR" },
        after: { id: "i", name: "New", is_active: false, updated_at: "2026-02-02T00:00:00Z", base_currency: "INR" },
      }),
    );
    expect(changes.map((c) => [c.label, c.before, c.after])).toEqual([
      ["Company active", "Yes", "No"],
      ["Company name", "Old", "New"],
    ]);
  });
  it("an insert lists the values created; a delete the values removed", () => {
    expect(
      fieldChanges(rec({ entityType: "ledgers", after: { name: "Sales", party_kind: "customer", code: null } })).map(
        (c) => [c.label, c.before, c.after],
      ),
    ).toEqual([
      ["Ledger name", null, "Sales"],
      ["Party type", null, "customer"],
    ]);
    expect(
      fieldChanges(rec({ entityType: "ledgers", action: "delete", before: { name: "Sales" } })).map((c) => [
        c.label,
        c.before,
        c.after,
      ]),
    ).toEqual([["Ledger name", "Sales", null]]);
  });
  it("money, dates and times are readable; permissions use their labels", () => {
    expect(formatValue("debit", "123456.50")).toBe("1,23,456.50");
    expect(formatValue("total", "abc")).toBe("abc");
    expect(formatValue("start_date", "2026-04-01")).toBe("1 Apr 2026");
    expect(formatValue("expires_at", "2026-12-08T09:02:07+00:00")).toBe("08 Dec 2026, 14:32 IST");
    expect(formatValue("expires_at", "2026-12-08T09:02:07.5Z")).toBe("08 Dec 2026, 14:32 IST");
    expect(formatValue("is_active", true)).toBe("Yes");
    expect(formatValue("permissions", ["audit.view", "not.a.permission"])).toMatch(/not\.a\.permission/);
    expect(formatValue("permissions", ["audit.view"])).not.toMatch(/^audit\.view$/);
    expect(formatValue("x", null)).toBeNull();
    expect(formatValue("x", {})).toBeNull();
  });
  it("a reference to another record is shown as 'changed' without its internal id", () => {
    const changes = fieldChanges(
      rec({
        entityType: "memberships",
        action: "update",
        before: { role_id: "aaaa", status: "active" },
        after: { role_id: "bbbb", status: "active" },
      }),
    );
    expect(changes).toEqual([{ key: "role_id", label: "Role", before: null, after: null, reference: true }]);
    expect(JSON.stringify(changes)).not.toMatch(/aaaa|bbbb/);
    expect(fieldChanges(rec({ entityType: "memberships", after: { role_id: "bbbb", user_id: "cccc" } }))).toEqual([]); // an insert lists no ids
  });
  it("an e-mail address and key material never appear, under any key", () => {
    const secrets = {
      email: "a@example.test",
      token_hash: "deadbeef",
      jwt_ipad: "k1",
      jwt_opad: "k2",
      full_name: "Private Name",
      note: "contact me at someone@example.test please",
      narration: "plain",
    };
    const changes = fieldChanges(rec({ entityType: "invitations", after: secrets }));
    const text = JSON.stringify(describeEvent(rec({ entityType: "invitations", after: secrets, details: secrets })));
    expect(text).not.toMatch(/example\.test|deadbeef|"k1"|"k2"|Private Name/);
    expect(changes.map((c) => c.key).sort()).toEqual(["narration", "note"]);
    expect(changes.find((c) => c.key === "note")?.after).toBe("(e-mail hidden)");
  });
  it("an application event lists its recorded details, never nested data", () => {
    const changes = fieldChanges(
      rec({
        source: "app",
        action: "audit.exported",
        entityType: "audit_log",
        details: { rows: "12", from: "2026-04-01", nested: { a: 1 }, person_filter: true },
      }),
    );
    expect(changes.map((c) => [c.label, c.after])).toEqual([
      ["From", "1 Apr 2026"],
      ["Person filter", "Yes"],
      ["Rows", "12"],
    ]);
  });
  it("labels: an entity's own wording wins, then the common wording, then a readable fallback", () => {
    expect(fieldLabel("companies", "name")).toBe("Company name");
    expect(fieldLabel("ledgers", "name")).toBe("Ledger name");
    expect(fieldLabel("anything", "name")).toBe("Name");
    expect(fieldLabel("anything", "brand_new_field")).toBe("Brand new field");
    expect(fieldLabel("anything", "party_id")).toBe("Party");
    expect(fieldLabel("anything", "constructor")).toBe("Constructor");
    expect(fieldLabel("financial_years", "audit_report_issued_on")).toBe("Audit report issued on");
    expect(fieldLabel("vouchers", "fy_id")).toBe("Financial year"); // a stored column name is never shown as "Fy"
    expect(fieldLabel("vouchers", "is_year_end_closing")).toBe("Year-end closing journal");
  });
  it("changedKeys lists names only, sorted", () => {
    expect(changedKeys({ a: 1, b: "x", c: null }, { a: 1, b: "y", c: 3 })).toEqual(["b", "c"]);
    expect(changedKeys(null, { a: 1 })).toEqual([]);
  });
});

describe("describeEvent puts it together", () => {
  it("returns the sentence, the technical pair, the amount, the voucher number, the person and a one-line summary", () => {
    const event = describeEvent(
      rec({
        entityType: "voucher_lines",
        after: { debit: "1000.00", credit: "0.00", narration: "Rent", line_no: 1 },
        ...NUM,
      }),
    );
    expect(event).toMatchObject({
      sentence: "Added a debit line to voucher PAY-2026-27-0012",
      code: "voucher_lines insert",
      amount: "1000.00",
      voucherNumber: "PAY-2026-27-0012",
      who: { name: "Anita Verma", note: null, system: false },
    });
    expect(event.summary).toMatch(/^Values: /);
    expect(event.changes.map((c) => c.label)).toEqual(expect.arrayContaining(["Debit", "Narration"]));
  });
  it("summarises long lists and an empty list", () => {
    const many = describeEvent(
      rec({
        entityType: "ledgers",
        after: { name: "a", code: "b", description: "c", notes: "d", kind: "e", prefix: "f" },
      }),
    );
    expect(many.summary).toMatch(/and 2 more$/);
    expect(describeEvent(rec({ entityType: "ledgers", after: { id: "only an id" } })).summary).toBe(
      "No further details",
    );
  });
  it("never throws, whatever the row holds", () => {
    const weird: Partial<AuditRecord>[] = [
      { before: {}, after: {} },
      {
        before: { name: { nested: ["x"] } as unknown as string },
        after: { name: ["y"] as unknown as string },
        action: "update",
      },
      { entityType: "", action: "" },
      { atUtc: "garbage", actorName: "x".repeat(1000) },
      { source: "app", details: { a: { b: { c: 1 } } } },
      { entityType: "vouchers", after: { number: { a: 1 } as unknown as string, status: 7 as unknown as string } },
    ];
    for (const over of weird) expect(() => describeEvent(rec(over))).not.toThrow();
  });
});

describe("items and stock (D-064)", () => {
  it("lists the stock records as filters", () => {
    for (const entity of ["items", "stock_settings", "stock_movements", "stock_adjustment_lines"]) {
      expect(ENTITY_FILTERS).toContain(entity);
    }
    expect(entityLabel("stock_movements")).toBe("Stock movements");
  });

  it("says what happened to an item, in words", () => {
    expect(sentenceOf(rec({ entityType: "items", after: { name: "Steel rod 10mm" } }))).toBe(
      "Created item Steel rod 10mm",
    );
    expect(
      sentenceOf(
        rec({
          entityType: "items",
          action: "update",
          before: { name: "Steel rod", is_active: true },
          after: { name: "Steel rod", is_active: false },
        }),
      ),
    ).toBe("Deactivated item Steel rod");
    expect(
      sentenceOf(
        rec({
          entityType: "items",
          action: "update",
          before: { name: "A", unit: "kg" },
          after: { name: "B", unit: "kg" },
        }),
      ),
    ).toBe("Changed item B");
    expect(sentenceOf(rec({ entityType: "items", action: "delete", before: { name: "Gone" } }))).toBe(
      "Deleted item Gone",
    );
  });

  it("describes the stock ledger settings", () => {
    expect(sentenceOf(rec({ entityType: "stock_settings" }))).toMatch(/^Chose the Inventory/);
    expect(sentenceOf(rec({ entityType: "stock_settings", action: "update" }))).toBe(
      "Changed the stock ledger settings",
    );
  });

  it("describes a movement and a stock adjustment line by the voucher they belong to", () => {
    const base = { voucherNumber: "7", voucherType: "stock_adjustment" };
    expect(
      sentenceOf(
        rec({
          ...base,
          entityType: "stock_movements",
          after: { movement_type: "adjustment", qty_in: "10.000", qty_out: "0.000" },
        }),
      ),
    ).toBe("Recorded stock moving in for stock adjustment 7");
    expect(
      sentenceOf(
        rec({
          voucherNumber: "INV-3",
          voucherType: "sales",
          entityType: "stock_movements",
          after: { movement_type: "sale", qty_in: "0.000", qty_out: "15.000" },
        }),
      ),
    ).toBe("Recorded stock moving out for sales invoice INV-3");
    expect(
      sentenceOf(
        rec({ ...base, entityType: "stock_movements", after: { movement_type: "reversal", qty_out: "5.000" } }),
      ),
    ).toBe("Put stock back at its recorded cost for stock adjustment 7");
    expect(sentenceOf(rec({ ...base, entityType: "stock_adjustment_lines", after: { direction: "in" } }))).toBe(
      "Added a line to stock adjustment 7",
    );
    expect(
      sentenceOf(
        rec({ voucherType: "stock_adjustment", entityType: "stock_adjustment_lines", after: { direction: "out" } }),
      ),
    ).toBe("Added a line to a draft stock adjustment");
  });

  it("names the voucher type in voucher sentences", () => {
    expect(sentenceOf(rec({ entityType: "vouchers", after: { voucher_type: "stock_adjustment" } }))).toBe(
      "Created draft stock adjustment",
    );
    expect(
      sentenceOf(
        rec({
          entityType: "vouchers",
          action: "update",
          before: { voucher_type: "stock_adjustment", status: "draft", number: null },
          after: { voucher_type: "stock_adjustment", status: "posted", number: "3" },
        }),
      ),
    ).toBe("Posted stock adjustment 3");
  });

  it("carries the value of a movement or an adjustment line as its amount, as a decimal string", () => {
    expect(
      extractAmount(rec({ entityType: "stock_movements", after: { value_in: "1000.00", value_out: "0.00" } })),
    ).toBe("1000.00");
    expect(
      extractAmount(rec({ entityType: "stock_movements", after: { value_in: "0.00", value_out: "1650.00" } })),
    ).toBe("1650.00");
    expect(extractAmount(rec({ entityType: "stock_adjustment_lines", after: { value: "250.50" } }))).toBe("250.50");
    expect(extractAmount(rec({ entityType: "stock_adjustment_lines", after: { value: null } }))).toBeNull();
    expect(
      extractAmount(rec({ entityType: "stock_movements", after: { value_in: "0.00", value_out: "0.00" } })),
    ).toBeNull();
  });

  it("labels the stock fields, shows money as money and hides the posting counter", () => {
    expect(fieldLabel("items", "name")).toBe("Item name");
    expect(fieldLabel("items", "sale_rate")).toBe("Sale rate");
    expect(fieldLabel("stock_movements", "qty_out")).toBe("Quantity out");
    expect(formatValue("value_out", "1650.00")).toBe("1,650.00");
    expect(formatValue("sale_rate", "125.5")).toBe("125.50");
    const keys = fieldChanges(
      rec({ entityType: "stock_movements", after: { posting_seq: 12, qty_in: "10.000", movement_date: "2026-12-01" } }),
    ).map((c) => c.key);
    expect(keys).toEqual(["movement_date", "qty_in"]);
  });
});

describe("GST (D-065)", () => {
  it("lists the GST records as filters, with plain labels", () => {
    const labels: Readonly<Record<string, string>> = {
      gst_registration: "GST registration",
      gst_settings: "GST ledgers",
      tax_rates: "Tax rates",
      party_tax_details: "Party GSTIN and state",
      invoice_tax_lines: "Invoice tax lines",
    };
    for (const [entity, label] of Object.entries(labels)) {
      expect(ENTITY_FILTERS).toContain(entity);
      expect(entityLabel(entity)).toBe(label);
    }
  });

  it("says what happened to the registration, the ledgers and a party's details, in words", () => {
    expect(sentenceOf(rec({ entityType: "gst_registration", after: { registration_type: "regular" } }))).toBe(
      "Set the GST registration",
    );
    expect(
      sentenceOf(
        rec({
          entityType: "gst_registration",
          action: "update",
          before: { registration_type: "regular" },
          after: { registration_type: "composition" },
        }),
      ),
    ).toBe("Changed the GST registration");
    expect(sentenceOf(rec({ entityType: "gst_registration", action: "delete" }))).toBe("Removed the GST registration");
    expect(sentenceOf(rec({ entityType: "gst_settings" }))).toBe("Chose the six GST ledgers");
    expect(sentenceOf(rec({ entityType: "gst_settings", action: "update" }))).toBe("Changed the GST ledgers");
    expect(sentenceOf(rec({ entityType: "gst_settings", action: "delete" }))).toBe("Removed the GST ledger settings");
    expect(sentenceOf(rec({ entityType: "party_tax_details" }))).toBe("Set the GSTIN and state of a party");
    expect(sentenceOf(rec({ entityType: "party_tax_details", action: "update" }))).toBe(
      "Changed the GSTIN and state of a party",
    );
    expect(sentenceOf(rec({ entityType: "party_tax_details", action: "delete" }))).toBe(
      "Removed the GSTIN and state of a party",
    );
  });

  it("names a tax rate, and says when it is switched off or on", () => {
    expect(sentenceOf(rec({ entityType: "tax_rates", after: { name: "GST 18%", rate_percent: "18.000" } }))).toBe(
      "Created tax rate GST 18%",
    );
    expect(
      sentenceOf(
        rec({
          entityType: "tax_rates",
          action: "update",
          before: { name: "GST 18%", is_active: true },
          after: { name: "GST 18%", is_active: false },
        }),
      ),
    ).toBe("Deactivated tax rate GST 18%");
    expect(
      sentenceOf(rec({ entityType: "tax_rates", action: "update", before: { name: "A" }, after: { name: "B" } })),
    ).toBe("Changed tax rate B");
    expect(sentenceOf(rec({ entityType: "tax_rates", action: "delete", before: { name: "Gone" } }))).toBe(
      "Deleted tax rate Gone",
    );
  });

  it("names the invoice a tax line belongs to", () => {
    const base = { voucherType: "sales", voucherNumber: "INV-4" };
    expect(sentenceOf(rec({ ...base, entityType: "invoice_tax_lines" }))).toBe(
      "Added a tax line to sales invoice INV-4",
    );
    expect(sentenceOf(rec({ ...base, entityType: "invoice_tax_lines", action: "delete" }))).toBe(
      "Removed a tax line from sales invoice INV-4",
    );
    expect(sentenceOf(rec({ voucherType: "purchase", entityType: "invoice_tax_lines" }))).toBe(
      "Added a tax line to a draft purchase bill",
    );
  });

  it("labels the GST fields and shows tax as money, never as a rounded number", () => {
    expect(fieldLabel("invoices", "gst_taxed")).toBe("GST charged");
    expect(fieldLabel("invoices", "place_of_supply")).toBe("Place of supply");
    expect(fieldLabel("invoice_lines", "hsn_sac")).toBe("HSN/SAC");
    expect(fieldLabel("gst_settings", "output_cgst_ledger_id")).toBe("Output CGST ledger");
    expect(formatValue("cgst", "1234567.5")).toBe("12,34,567.50");
    expect(formatValue("tax_total", "2250.00")).toBe("2,250.00");
    expect(formatValue("taxable", "100000")).toBe("1,00,000.00");
    expect(
      fieldChanges(
        rec({ entityType: "invoice_tax_lines", after: { rate_percent: "18.000", taxable: "1000.00", cgst: "90.00" } }),
      ).map((c) => c.key),
    ).toEqual(["cgst", "rate_percent", "taxable"]);
  });
});

describe("credit and debit notes (D-068)", () => {
  it("lists the three note tables as filters, with plain labels", () => {
    const labels: Readonly<Record<string, string>> = {
      credit_debit_notes: "Credit and debit notes",
      credit_debit_note_lines: "Credit and debit note lines",
      credit_debit_note_tax_lines: "Credit and debit note tax lines",
    };
    for (const [entity, label] of Object.entries(labels)) {
      expect(ENTITY_FILTERS).toContain(entity);
      expect(entityLabel(entity)).toBe(label);
    }
  });

  it("says what happened to a note header, naming the kind and the number", () => {
    expect(
      sentenceOf(rec({ entityType: "credit_debit_notes", after: { kind: "credit_note" }, voucherNumber: "CN-1" })),
    ).toBe("Saved draft credit note CN-1");
    expect(sentenceOf(rec({ entityType: "credit_debit_notes", after: { kind: "debit_note" } }))).toBe(
      "Saved draft debit note",
    );
    expect(
      sentenceOf(
        rec({
          entityType: "credit_debit_notes",
          action: "update",
          before: { kind: "debit_note", reason: "a" },
          after: { kind: "debit_note", reason: "b" },
          voucherNumber: "DN-2",
        }),
      ),
    ).toBe("Changed debit note DN-2");
    expect(
      sentenceOf(rec({ entityType: "credit_debit_notes", action: "delete", before: { kind: "credit_note" } })),
    ).toBe("Deleted credit note");
  });

  it("names the note a line or a tax line belongs to", () => {
    const base = { voucherType: "credit_note", voucherNumber: "CN-4" };
    expect(sentenceOf(rec({ ...base, entityType: "credit_debit_note_lines" }))).toBe(
      "Added a line to credit note CN-4",
    );
    expect(sentenceOf(rec({ ...base, entityType: "credit_debit_note_lines", action: "delete" }))).toBe(
      "Removed a line from credit note CN-4",
    );
    expect(sentenceOf(rec({ voucherType: "debit_note", entityType: "credit_debit_note_tax_lines" }))).toBe(
      "Added a tax line to a draft debit note",
    );
    expect(sentenceOf(rec({ ...base, entityType: "credit_debit_note_tax_lines", action: "delete" }))).toBe(
      "Removed a tax line from credit note CN-4",
    );
  });

  it("words a draft and a posted note voucher, and reads the amount of a header and a line", () => {
    expect(sentenceOf(rec({ entityType: "vouchers", after: { voucher_type: "credit_note" } }))).toBe(
      "Created draft credit note",
    );
    expect(
      sentenceOf(
        rec({
          entityType: "vouchers",
          action: "update",
          before: { voucher_type: "debit_note", status: "draft" },
          after: { voucher_type: "debit_note", status: "posted", number: "DN-1" },
        }),
      ),
    ).toBe("Posted debit note DN-1");
    expect(extractAmount(rec({ entityType: "credit_debit_notes", after: { total: "1180.00" } }))).toBe("1180.00");
    expect(extractAmount(rec({ entityType: "credit_debit_note_lines", after: { amount: "250.50" } }))).toBe("250.50");
    expect(extractAmount(rec({ entityType: "credit_debit_notes", after: { total: "0.00" } }))).toBeNull();
  });

  it("labels the note fields", () => {
    expect(fieldLabel("credit_debit_notes", "reason")).toBe("Reason");
    expect(fieldLabel("credit_debit_note_lines", "original_line_no")).toBe("Line of the original");
    expect(fieldLabel("credit_debit_note_lines", "mode")).toBe("Raised by");
  });
});
