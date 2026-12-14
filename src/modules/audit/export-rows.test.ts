import { describe, expect, it } from "vitest";
import { toCsv } from "@/lib/csv";
import { auditCsvRow } from "./csv";
import { describeEvent, describeForCsv, type AuditRecord } from "./describe";
import { recordsFromChunk, type AuditLookups } from "./export-rows";

const USER = "11111111-1111-4111-8111-111111111111";
const V1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const V2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const lookups: AuditLookups = {
  voucher: (id) =>
    ({ [V1]: { number: "PAY-2026-27-0012", type: "payment" }, [V2]: { number: null, type: "sales" } })[id],
  total: (id) => ({ [V1]: "1500.00" })[id],
  userName: (id) => (id === USER ? "Asha Rao" : undefined),
};

type Wire = [
  string,
  string,
  string | null,
  string | null,
  string,
  string,
  string,
  Record<string, unknown> | null,
  Record<string, unknown> | null,
  Record<string, unknown> | null,
  string | null,
];
const wire = (over: Record<number, unknown> = {}): Wire => {
  const base: Wire = [
    "7",
    "2026-12-08T09:02:07Z",
    USER,
    "Anita Verma",
    "trigger",
    "insert",
    "ledgers",
    null,
    { name: "Sales" },
    null,
    null,
  ];
  const merged = [...base] as Wire;
  Object.entries(over).forEach(([i, v]) => {
    (merged as unknown[])[Number(i)] = v;
  });
  return merged;
};
const chunk = (...rows: Wire[]): string => JSON.stringify(rows);

describe("recordsFromChunk: the export's audit rows as the audit vocabulary's records", () => {
  it("an empty result (SQL NULL) is no records", () => {
    expect(recordsFromChunk(null, lookups)).toEqual([]);
    expect(recordsFromChunk("[]", lookups)).toEqual([]);
  });

  it("maps every field of a row, newest first as given, and leaves the images as the statement trimmed them", () => {
    const [record] = recordsFromChunk(chunk(wire()), lookups);
    expect(record).toEqual({
      id: "7",
      atUtc: "2026-12-08T09:02:07Z",
      source: "trigger",
      action: "insert",
      entityType: "ledgers",
      entityId: null,
      actorUserId: USER,
      actorName: "Anita Verma",
      liveActorName: "Asha Rao",
      before: null,
      after: { name: "Sales" },
      details: null,
      voucherNumber: null,
      voucherType: null,
      voucherTotal: null,
    } satisfies AuditRecord);
  });

  it("a row with no person has no live name; a person nobody can see has none either", () => {
    const [none, stranger] = recordsFromChunk(
      chunk(wire({ 2: null, 3: null }), wire({ 2: "22222222-2222-4222-8222-222222222222" })),
      lookups,
    );
    expect(none?.liveActorName).toBeNull();
    expect(stranger?.liveActorName).toBeNull();
  });

  it("finds the voucher's number and type by the row's voucher reference, and nothing for an unknown reference", () => {
    const [known, unknown, absent] = recordsFromChunk(
      chunk(
        wire({ 6: "voucher_lines", 8: { debit: "10.00", credit: "0.00" }, 10: V1 }),
        wire({ 6: "voucher_lines", 8: { debit: "10.00", credit: "0.00" }, 10: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }),
        wire({ 6: "voucher_lines", 8: { debit: "10.00", credit: "0.00" }, 10: null }),
      ),
      lookups,
    );
    expect([known?.voucherNumber, known?.voucherType]).toEqual(["PAY-2026-27-0012", "payment"]);
    expect([unknown?.voucherNumber, unknown?.voucherType]).toEqual([null, null]);
    expect([absent?.voucherNumber, absent?.voucherType]).toEqual([null, null]);
  });

  it("reads a voucher's total only where the audit page read it: a posted voucher's row and a reversal", () => {
    const [posted, draft, line, reversal, unknownVoucher] = recordsFromChunk(
      chunk(
        wire({ 4: "trigger", 5: "update", 6: "vouchers", 7: { status: "draft" }, 8: { status: "posted" }, 10: V1 }),
        wire({ 4: "trigger", 5: "update", 6: "vouchers", 7: { status: "draft" }, 8: { status: "draft" }, 10: V1 }),
        wire({ 6: "voucher_lines", 8: { debit: "10.00", credit: "0.00" }, 10: V1 }),
        wire({ 6: "voucher_reversals", 8: null, 10: V1 }),
        wire({ 6: "voucher_reversals", 8: null, 10: V2 }),
      ),
      lookups,
    );
    expect(posted?.voucherTotal).toBe("1500.00");
    expect(draft?.voucherTotal).toBeNull();
    expect(line?.voucherTotal).toBeNull();
    expect(reversal?.voucherTotal).toBe("1500.00");
    expect(unknownVoucher?.voucherTotal).toBeNull(); // V2 has no summed lines
  });

  it("an application event keeps its details (the scope) and has no images", () => {
    const [event] = recordsFromChunk(
      chunk(
        wire({ 4: "app", 5: "audit.exported", 6: "audit_log", 7: null, 8: null, 9: { scope: "company data export" } }),
      ),
      lookups,
    );
    expect(event?.details).toEqual({ scope: "company data export" });
    expect(describeForCsv(event!).sentence).toBe("Exported a copy of the company's books (ZIP of CSV files)");
  });

  it("refuses a row that is not what the statement promises, instead of skipping it", () => {
    expect(() => recordsFromChunk('{"a":1}', lookups)).toThrow("audit_export_chunk_shape");
    expect(() => recordsFromChunk("[[1,2,3]]", lookups)).toThrow("audit_export_row_shape");
    expect(() => recordsFromChunk(chunk(wire({ 4: "other" })), lookups)).toThrow("audit_export_row_shape");
    expect(() =>
      recordsFromChunk('[[7, 1, null, null, "trigger", "insert", "x", null, null, null, null]]', lookups),
    ).toThrow("audit_export_row_shape");
  });
});

describe("the trimmed images say exactly what the full images say", () => {
  /** What the page's statement sent (every column of the row) and what the export's sends (only the keys the four facts need). */
  const cases: {
    name: string;
    full: Omit<AuditRecord, "voucherNumber" | "voucherType" | "voucherTotal">;
    lean: Partial<AuditRecord>;
  }[] = [
    {
      name: "a voucher line (debit)",
      full: {
        id: "1",
        atUtc: "2026-12-08T09:02:07Z",
        source: "trigger",
        action: "insert",
        entityType: "voucher_lines",
        entityId: "L1",
        actorUserId: USER,
        actorName: "A",
        liveActorName: null,
        before: null,
        details: null,
        after: {
          debit: "250.00",
          credit: "0.00",
          line_no: "1",
          ledger_id: V1,
          voucher_id: V1,
          narration: "=cmd",
          company_id: V2,
        },
      },
      lean: { after: { debit: "250.00", credit: "0.00" } },
    },
    {
      name: "a voucher line (credit)",
      full: {
        id: "2",
        atUtc: "2026-12-08T09:02:07Z",
        source: "trigger",
        action: "delete",
        entityType: "voucher_lines",
        entityId: "L2",
        actorUserId: USER,
        actorName: "A",
        liveActorName: null,
        after: null,
        details: null,
        before: { debit: "0.00", credit: "99.50", line_no: "2", voucher_id: V1 },
      },
      lean: { before: { debit: "0.00", credit: "99.50" } },
    },
    {
      name: "an invoice total",
      full: {
        id: "3",
        atUtc: "2026-12-08T09:02:07Z",
        source: "trigger",
        action: "insert",
        entityType: "invoices",
        entityId: V1,
        actorUserId: USER,
        actorName: "A",
        liveActorName: null,
        before: null,
        details: null,
        after: {
          kind: "sales",
          total: "1180.00",
          subtotal: "1000.00",
          party_ledger_id: V2,
          notes: "n",
          voucher_id: V1,
        },
      },
      lean: { after: { kind: "sales", total: "1180.00" } },
    },
    {
      name: "a stock movement",
      full: {
        id: "4",
        atUtc: "2026-12-08T09:02:07Z",
        source: "trigger",
        action: "insert",
        entityType: "stock_movements",
        entityId: "M1",
        actorUserId: USER,
        actorName: "A",
        liveActorName: null,
        before: null,
        details: null,
        after: {
          movement_type: "sale",
          qty_in: "0.000",
          qty_out: "4.000",
          value_in: "0.00",
          value_out: "480.00",
          item_id: V1,
          voucher_id: V1,
        },
      },
      lean: { after: { movement_type: "sale", qty_in: "0.000", value_in: "0.00", value_out: "480.00" } },
    },
    {
      name: "a ledger being deactivated",
      full: {
        id: "5",
        atUtc: "2026-12-08T09:02:07Z",
        source: "trigger",
        action: "update",
        entityType: "ledgers",
        entityId: V1,
        actorUserId: USER,
        actorName: "A",
        liveActorName: null,
        details: null,
        before: { name: "Cash", is_active: true, party_kind: null, code: "C1", description: "d" },
        after: { name: "Cash", is_active: false, party_kind: null, code: "C1", description: "d" },
      },
      lean: {
        before: { name: "Cash", is_active: true, party_kind: null },
        after: { name: "Cash", is_active: false, party_kind: null },
      },
    },
    {
      name: "a financial year locked",
      full: {
        id: "6",
        atUtc: "2026-12-08T09:02:07Z",
        source: "trigger",
        action: "update",
        entityType: "financial_years",
        entityId: V1,
        actorUserId: USER,
        actorName: "A",
        liveActorName: null,
        details: null,
        before: { label: "2025-26", status: "open", audit_report_issued_on: null, start_date: "2025-04-01" },
        after: { label: "2025-26", status: "locked", audit_report_issued_on: null, start_date: "2025-04-01" },
      },
      lean: {
        before: { label: "2025-26", status: "open", audit_report_issued_on: null },
        after: { label: "2025-26", status: "locked", audit_report_issued_on: null },
      },
    },
    {
      name: "a member's role changed",
      full: {
        id: "7",
        atUtc: "2026-12-08T09:02:07Z",
        source: "trigger",
        action: "update",
        entityType: "memberships",
        entityId: V1,
        actorUserId: USER,
        actorName: "A",
        liveActorName: null,
        details: null,
        before: { role_id: V1, status: "active", user_id: V2 },
        after: { role_id: V2, status: "active", user_id: V2 },
      },
      lean: { before: { role_id: V1, status: "active" }, after: { role_id: V2, status: "active" } },
    },
    {
      name: "a company policy (the whole image, its sentence lists the fields)",
      full: {
        id: "8",
        atUtc: "2026-12-08T09:02:07Z",
        source: "trigger",
        action: "update",
        entityType: "company_policies",
        entityId: V1,
        actorUserId: USER,
        actorName: "A",
        liveActorName: null,
        details: null,
        before: { stock_valuation: "weighted_average", year_end_treatment: "balance_forward" },
        after: { stock_valuation: "fifo", year_end_treatment: "balance_forward" },
      },
      lean: {
        before: { stock_valuation: "weighted_average", year_end_treatment: "balance_forward" },
        after: { stock_valuation: "fifo", year_end_treatment: "balance_forward" },
      },
    },
    {
      name: "a table nothing in the sentence reads from",
      full: {
        id: "9",
        atUtc: "2026-12-08T09:02:07Z",
        source: "trigger",
        action: "insert",
        entityType: "invoice_tax_lines",
        entityId: "T1",
        actorUserId: USER,
        actorName: "A",
        liveActorName: null,
        before: null,
        details: null,
        after: { rate_percent: "18.000", taxable: "1000.00", cgst: "90.00", voucher_id: V1 },
      },
      lean: { after: null },
    },
  ];
  for (const c of cases) {
    it(`${c.name}: the same CSV row, with the voucher facts the page joined`, () => {
      const joined = { voucherNumber: "PAY-2026-27-0012", voucherType: "payment", voucherTotal: null };
      const full: AuditRecord = { ...c.full, ...joined };
      const lean: AuditRecord = { ...c.full, ...joined, ...c.lean };
      expect(toCsv([auditCsvRow(lean)])).toBe(toCsv([auditCsvRow(full)]));
      const a = describeForCsv(lean);
      const b = describeForCsv(full);
      expect(a).toEqual(b);
    });
  }
});

describe("describeForCsv", () => {
  it("is exactly the four facts describeEvent reports, without the field-by-field changes the page's details show", () => {
    const rec: AuditRecord = {
      id: "1",
      atUtc: "2026-12-08T09:02:07Z",
      source: "trigger",
      action: "update",
      entityType: "ledgers",
      entityId: V1,
      actorUserId: USER,
      actorName: "A",
      liveActorName: null,
      details: null,
      before: { name: "Cash", is_active: true },
      after: { name: "Cash in hand", is_active: true },
      voucherNumber: null,
      voucherType: null,
      voucherTotal: null,
    };
    const full = describeEvent(rec);
    expect(describeForCsv(rec)).toEqual({
      sentence: full.sentence,
      amount: full.amount,
      voucherNumber: full.voucherNumber,
      who: full.who,
    });
    expect(Object.keys(describeForCsv(rec)).sort()).toEqual(["amount", "sentence", "voucherNumber", "who"]);
    expect(full.changes.length).toBeGreaterThan(0);
  });
});
