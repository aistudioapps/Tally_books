import { describe, expect, it } from "vitest";
import { toCsv } from "@/lib/csv";
import { AUDIT_CSV_HEADER, auditCsvRows } from "./csv";
import type { AuditRecord } from "./describe";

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
  after: { name: "Sales" },
  details: null,
  voucherNumber: null,
  voucherType: null,
  voucherTotal: null,
  ...over,
});

const lines = (records: AuditRecord[]): string[] => toCsv(auditCsvRows(records)).replace(/^﻿/, "").split("\r\n");

describe("the audit CSV", () => {
  it("has the agreed header and one row per event, with the IST time, the UTC instant, the person, the sentence, the entity, the amount and the voucher number", () => {
    expect(AUDIT_CSV_HEADER).toEqual(["When (IST)", "When (UTC)", "Who", "What", "Entity", "Amount", "Voucher number"]);
    const [header, row, end] = lines([
      rec({
        entityType: "voucher_lines",
        after: { debit: "123456.50", credit: "0.00" },
        voucherNumber: "PAY-2026-27-0012",
        voucherType: "payment",
      }),
    ]);
    expect(header).toBe("When (IST),When (UTC),Who,What,Entity,Amount,Voucher number");
    expect(row).toBe(
      "2026-12-08 14:32:07,2026-12-08T09:02:07Z,Anita Verma,Added a debit line to voucher PAY-2026-27-0012,voucher_lines,123456.50,PAY-2026-27-0012",
    );
    expect(end).toBe(""); // the file ends with a line break
  });
  it("starts with the byte-order mark and uses CRLF line endings", () => {
    const text = toCsv(auditCsvRows([rec()]));
    expect(text.startsWith("﻿")).toBe(true);
    expect(text.split("\r\n")).toHaveLength(3);
  });
  it("says System for no person, and marks a name taken from today's record", () => {
    const [, system, current] = lines([
      rec({ actorUserId: null, actorName: null }),
      rec({ actorName: null, liveActorName: "Asha Rao" }),
    ]);
    expect(system).toContain(",System,");
    expect(current).toContain(",Asha Rao (current name),");
  });
  it("the amount is a plain number cell, blank when the event has none", () => {
    const [, none] = lines([rec()]);
    expect(none?.endsWith("Created ledger Sales,ledgers,,")).toBe(true);
  });
  it("neutralises a spreadsheet formula typed into a name (the cell starts with a quote) and quotes commas", () => {
    const [, row] = lines([rec({ actorName: '=cmd|" /C calc"!A0', after: { name: '+SUM(A1:A9), "x"' } })]);
    expect(row).toContain(`"'=cmd|"" /C calc""!A0"`);
    expect(row).toContain(`"Created ledger +SUM(A1:A9), ""x"""`); // sentence starts with a letter: quoted, not guarded
    expect(row).not.toMatch(/,=cmd/);
  });
  it("a name that starts with a formula character is guarded", () => {
    const [, row] = lines([rec({ actorName: "-2+3" })]);
    expect(row).toContain(",'-2+3,");
  });
  it("keeps the order it is given (newest first) and an empty list is just the header", () => {
    const body = lines([rec({ id: "9", after: { name: "Newer" } }), rec({ id: "8", after: { name: "Older" } })]);
    expect(body[1]).toContain("Newer");
    expect(body[2]).toContain("Older");
    expect(lines([])).toEqual(["When (IST),When (UTC),Who,What,Entity,Amount,Voucher number", ""]);
  });
  it("shows the raw text of a time it cannot read instead of failing", () => {
    const [, row] = lines([rec({ atUtc: "garbage" })]);
    expect(row?.startsWith("garbage,garbage,")).toBe(true);
  });
});
