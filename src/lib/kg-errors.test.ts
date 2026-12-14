import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { KG_MESSAGES, kgTokenOf, refused } from "./kg-errors";
import { PERMISSIONS, SYSTEM_ROLES, covers, isPermission } from "./permissions";

describe("kgTokenOf", () => {
  it("finds a token in the shapes Prisma wraps database errors in", () => {
    expect(kgTokenOf(new Error("Raw query failed. Code: `P0001`. Message: `ERROR: kg_forbidden`"))).toBe(
      "kg_forbidden",
    );
    expect(kgTokenOf({ message: "x", meta: { code: "42501", message: "kg_fy_overlap" } })).toBe("kg_fy_overlap");
    expect(kgTokenOf({ message: "outer", cause: { message: "inner kg_last_owner" } })).toBe("kg_last_owner");
    expect(kgTokenOf("kg_conflict")).toBe("kg_conflict");
  });

  it("prefers the most specific token and ignores unknown ones and non-errors", () => {
    expect(kgTokenOf(new Error("kg_invalid_name"))).toBe("kg_invalid_name");
    expect(kgTokenOf(new Error("kg_something_new"))).toBeNull();
    expect(kgTokenOf(new Error("connection refused"))).toBeNull();
    for (const v of [null, undefined, 5, {}, []]) expect(kgTokenOf(v)).toBeNull();
  });

  it("knows the company-policy and year-end closing tokens (D-061) and finds them wrapped in a database error", () => {
    const tokens = [
      "kg_invalid_policy",
      "kg_invalid_retention",
      "kg_policy_locked",
      "kg_closing_required",
      "kg_closing_not_enabled",
      "kg_closing_voucher_protected",
      "kg_invalid_reserves_ledger",
      "kg_nothing_to_close",
      "kg_drafts_in_year",
      "kg_next_year_missing",
      "kg_too_many_closing_lines",
    ] as const;
    for (const token of tokens) {
      expect(KG_MESSAGES[token].length, token).toBeGreaterThan(20);
      expect(kgTokenOf(new Error(`Raw query failed. Code: \`P0001\`. Message: \`ERROR: ${token}\``)), token).toBe(
        token,
      );
    }
  });

  it("knows the audit-report-date token (D-063) and finds it wrapped in a database error", () => {
    expect(KG_MESSAGES.kg_fy_not_locked.length).toBeGreaterThan(20);
    expect(kgTokenOf(new Error("Raw query failed. Code: `23514`. Message: `ERROR: kg_fy_not_locked`"))).toBe(
      "kg_fy_not_locked",
    );
    // the existing date token is reused for an out-of-range audit report date: it needs no new message
    expect(KG_MESSAGES.kg_invalid_date).toMatch(/2000 and 2100/);
  });

  it("knows the credit/debit note tokens (D-068), each with a real message, and finds them wrapped in a database error", () => {
    const tokens = [
      "kg_note_original_unavailable",
      "kg_note_date_before_original",
      "kg_note_lines_invalid",
      "kg_note_exceeds_original",
      "kg_note_amount_on_stock_line",
      "kg_note_reason_required",
      "kg_original_has_notes",
    ] as const;
    for (const token of tokens) {
      expect(KG_MESSAGES[token].length, token).toBeGreaterThan(20);
      expect(kgTokenOf(new Error(`Raw query failed. Code: \`23514\`. Message: \`ERROR: ${token}\``)), token).toBe(
        token,
      );
    }
    // the screen says plainly that a supplier price reduction on stocked goods is not supported yet
    expect(KG_MESSAGES.kg_note_amount_on_stock_line).toMatch(/not supported yet/);
  });

  it("survives cyclic errors", () => {
    const a: { message: string; cause?: unknown } = { message: "a" };
    a.cause = a;
    expect(kgTokenOf(a)).toBeNull();
  });

  it("a user-facing message never contains database text or the token name", () => {
    for (const [token, message] of Object.entries(KG_MESSAGES)) {
      expect(message, token).not.toMatch(/kg_|sql|postgres|constraint|violat/i);
    }
    expect(refused("kg_forbidden")).toEqual({ ok: false, token: "kg_forbidden", error: KG_MESSAGES.kg_forbidden });
  });

  it("every kg_* token RAISED by a migration has a message (a new token without one fails here)", () => {
    const dir = path.resolve(__dirname, "../../prisma/migrations");
    const raised = new Set<string>();
    for (const d of readdirSync(dir, { withFileTypes: true }).filter((x) => x.isDirectory())) {
      const sql = readFileSync(path.join(dir, d.name, "migration.sql"), "utf8");
      for (const m of sql.matchAll(/RAISE EXCEPTION '(kg_[a-z_]+)'/g)) raised.add(m[1]!);
    }
    expect(raised.size).toBeGreaterThan(15);
    // kg_audit_append_only is raised to administrators and the migration role, never shown to a user
    const missing = [...raised].filter((t) => !(t in KG_MESSAGES) && t !== "kg_audit_append_only");
    expect(missing).toEqual([]);
  });
});

describe("permissions helpers", () => {
  it("isPermission and covers", () => {
    expect(isPermission("fy.unlock")).toBe(true);
    expect(isPermission("fy.delete")).toBe(false);
    expect(isPermission(5)).toBe(false);
    expect(covers(["a", "b"], ["a"])).toBe(true);
    expect(covers(["a"], ["a", "b"])).toBe(false);
    expect(covers([], [])).toBe(true);
  });
  it("every system role holds only catalogue permissions, with no duplicates", () => {
    for (const [name, perms] of Object.entries(SYSTEM_ROLES)) {
      expect(
        perms.every((p) => PERMISSIONS.includes(p)),
        name,
      ).toBe(true);
      expect(new Set(perms).size, name).toBe(perms.length);
    }
  });
});
