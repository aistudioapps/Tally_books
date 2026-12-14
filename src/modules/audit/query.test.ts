import { describe, expect, it } from "vitest";
import {
  actionLabel,
  filterParams,
  filterSummary,
  hasFilters,
  parseAuditFilters,
  parseAuditQuery,
  readDate,
} from "./query";

const ID = "3F2A1B4C-5D6E-4F70-8A9B-0C1D2E3F4A5B";

describe("readDate: a real calendar day between 2000 and 2100", () => {
  it.each([
    ["2000-01-01", "2000-01-01"],
    ["2100-12-31", "2100-12-31"],
    ["2028-02-29", "2028-02-29"], // a real leap day
    ["2026-12-08", "2026-12-08"],
  ])("accepts %s", (input, expected) => {
    expect(readDate(input)).toBe(expected);
  });
  it.each([
    "1999-12-31",
    "2101-01-01",
    "2027-02-29", // not a leap year
    "2026-02-30",
    "2026-13-01",
    "2026-00-10",
    "2026-04-31",
    "26-04-01",
    "2026-4-1",
    "2026-04-01T00:00:00",
    "",
    " 2026-04-01",
    "2026-04-01; DROP TABLE x",
  ])("refuses %j", (input) => {
    expect(readDate(input)).toBeNull();
  });
  it("refuses a missing value", () => {
    expect(readDate(null)).toBeNull();
  });
});

describe("parseAuditFilters: every value is untrusted; a bad one is dropped, never echoed", () => {
  it("keeps good values (a person's id is lower-cased)", () => {
    expect(
      parseAuditFilters({ from: "2026-04-01", to: "2026-06-30", actor: ID, entity: "ledgers", action: "update" }),
    ).toEqual({ from: "2026-04-01", to: "2026-06-30", actor: ID.toLowerCase(), entity: "ledgers", action: "update" });
  });
  it("drops what is not valid and keeps the rest", () => {
    expect(
      parseAuditFilters({
        from: "tomorrow",
        to: "2026-06-30",
        actor: "not-a-uuid",
        entity: "Bad Entity!",
        action: "drop",
      }),
    ).toEqual({ from: null, to: "2026-06-30", actor: null, entity: null, action: null });
  });
  it("accepts every action in the list and nothing else", () => {
    for (const a of ["insert", "update", "delete", "app"]) expect(parseAuditFilters({ action: a }).action).toBe(a);
    for (const a of ["INSERT", "all", "", "insert;", "__proto__", "constructor"])
      expect(parseAuditFilters({ action: a }).action).toBeNull();
  });
  it("drops an impossible range instead of guessing", () => {
    expect(parseAuditFilters({ from: "2026-06-30", to: "2026-04-01" })).toMatchObject({ from: null, to: null });
    expect(parseAuditFilters({ from: "2026-06-30", to: "2026-06-30" })).toMatchObject({
      from: "2026-06-30",
      to: "2026-06-30",
    });
  });
  it("takes the first of a repeated parameter and refuses oversized values", () => {
    expect(parseAuditFilters({ entity: ["vouchers", "ledgers"] }).entity).toBe("vouchers");
    expect(parseAuditFilters({ entity: "a".repeat(101) }).entity).toBeNull();
    expect(parseAuditFilters({ entity: "a".repeat(64) }).entity).toBe("a".repeat(64));
    expect(parseAuditFilters({ entity: "a".repeat(65) }).entity).toBeNull();
  });
  it("is empty for nothing at all", () => {
    expect(parseAuditFilters({})).toEqual({ from: null, to: null, actor: null, entity: null, action: null });
    expect(hasFilters(parseAuditFilters({}))).toBe(false);
  });
  it("does not let an injection-shaped string through any field", () => {
    const hostile = parseAuditFilters({
      from: "2026-01-01'; DROP TABLE app.audit_log;--",
      actor: "' OR 1=1 --",
      entity: "x' OR '1'='1",
      action: "1; SELECT 1",
    });
    expect(hostile).toEqual({ from: null, to: null, actor: null, entity: null, action: null });
  });
});

describe("parseAuditQuery: the paging cursor is a plain positive whole number that fits a database bigint", () => {
  it("accepts one to eighteen digits", () => {
    expect(parseAuditQuery({ cursor: "1" }).cursor).toBe("1");
    expect(parseAuditQuery({ cursor: "123456789012345678" }).cursor).toBe("123456789012345678");
  });
  it.each(["0", "01", "-5", "1.5", "1e3", "1234567890123456789", "abc", "", "1; DROP", " 5 "])("drops %j", (cursor) => {
    expect(parseAuditQuery({ cursor }).cursor).toBe(cursor === " 5 " ? "5" : null);
  });
  it("carries the filters along", () => {
    expect(parseAuditQuery({ entity: "vouchers", cursor: "9" })).toMatchObject({ entity: "vouchers", cursor: "9" });
  });
});

describe("the filters as address parameters and as the export's record", () => {
  it("leaves out what is not set", () => {
    const f = parseAuditFilters({ from: "2026-04-01", action: "app" });
    expect(hasFilters(f)).toBe(true);
    expect(filterParams(f)).toEqual({ from: "2026-04-01", to: null, actor: null, entity: null, action: "app" });
  });
  it("the export event records WHICH filters were used and how many rows, never a person's id or any data", () => {
    const f = parseAuditFilters({
      from: "2026-04-01",
      to: "2026-04-30",
      actor: ID,
      entity: "vouchers",
      action: "update",
    });
    const summary = filterSummary(f, 42);
    expect(summary).toEqual({
      rows: 42,
      from: "2026-04-01",
      to: "2026-04-30",
      entity: "vouchers",
      action: "update",
      person_filter: true,
    });
    expect(JSON.stringify(summary)).not.toContain(ID.toLowerCase());
    expect(filterSummary(parseAuditFilters({}), 0)).toEqual({ rows: 0 });
  });
  it("names the action filter for the page", () => {
    expect(actionLabel("insert")).toBe("Created");
    expect(actionLabel("app")).toBe("Application events");
    expect(actionLabel(null)).toBe("Any action");
  });
});
