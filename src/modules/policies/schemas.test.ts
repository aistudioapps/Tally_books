import { describe, expect, it } from "vitest";
import { setPolicySchema, tokenForInvalidPolicy } from "./schemas";

const ok = (key: string, value: string) => setPolicySchema.safeParse({ key, value }).success;

describe("setPolicySchema", () => {
  it("accepts every allowed key with every allowed value", () => {
    expect(ok("year_end_treatment", "balance_forward")).toBe(true);
    expect(ok("year_end_treatment", "close_to_reserves")).toBe(true);
    expect(ok("tax_rounding", "invoice_total_only")).toBe(true);
    expect(ok("tax_rounding", "per_tax_line")).toBe(true);
    expect(ok("stock_valuation", "weighted_average")).toBe(true);
    expect(ok("stock_valuation", "fifo")).toBe(true);
    expect(ok("negative_stock", "not_allowed")).toBe(true);
    expect(ok("negative_stock", "allowed")).toBe(true);
    expect(ok("gst_scope", "tax_invoice_only")).toBe(true);
    expect(ok("gst_scope", "tax_invoice_plus_returns")).toBe(true);
  });

  it("refuses a value that belongs to another setting, an unknown key and a missing part", () => {
    expect(ok("tax_rounding", "fifo")).toBe(false);
    expect(ok("year_end_treatment", "per_tax_line")).toBe(false);
    expect(ok("company_id", "balance_forward")).toBe(false);
    expect(ok("year_end_treatment", "")).toBe(false);
    expect(setPolicySchema.safeParse({ key: "year_end_treatment" }).success).toBe(false);
    expect(setPolicySchema.safeParse({ value: "fifo" }).success).toBe(false);
    expect(setPolicySchema.safeParse(null).success).toBe(false);
    expect(setPolicySchema.safeParse("fifo").success).toBe(false);
  });

  it("retention: digits only, a whole number of years from 7 to 100", () => {
    for (const good of ["7", "8", "10", "99", "100", "007"]) expect(ok("retention_years", good), good).toBe(true);
    for (const bad of ["6", "0", "101", "1000", "-7", "7.5", "7,5", " 7", "7 ", "seven", "", "+7", "1e1"]) {
      expect(ok("retention_years", bad), JSON.stringify(bad)).toBe(false);
    }
    expect(setPolicySchema.safeParse({ key: "retention_years", value: 7 }).success).toBe(false); // text on the wire
  });

  it("carries no company id: a forged one is dropped, not passed on", () => {
    const parsed = setPolicySchema.safeParse({ key: "gst_scope", value: "tax_invoice_only", companyId: "x" });
    expect(parsed.success).toBe(true);
    expect(parsed.success && Object.keys(parsed.data).sort()).toEqual(["key", "value"]);
  });

  it("chooses the fixed message: the retention period has its own", () => {
    expect(tokenForInvalidPolicy({ key: "retention_years", value: "3" })).toBe("kg_invalid_retention");
    expect(tokenForInvalidPolicy({ key: "gst_scope", value: "x" })).toBe("kg_invalid_policy");
    expect(tokenForInvalidPolicy(null)).toBe("kg_invalid_policy");
  });
});
