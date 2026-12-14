import { describe, expect, it } from "vitest";
import { balanceParts, formatAmount, formatBalance, voucherTypeLabel } from "./format";

describe("formatAmount", () => {
  it("groups the Indian way and keeps two decimals", () => {
    expect(formatAmount("0.00")).toBe("0.00");
    expect(formatAmount("3120.00")).toBe("3,120.00");
    expect(formatAmount("500000.00")).toBe("5,00,000.00");
    expect(formatAmount("744420.50")).toBe("7,44,420.50");
    expect(formatAmount("12345678.90")).toBe("1,23,45,678.90");
  });

  it("shows a negative amount plainly with a minus sign", () => {
    expect(formatAmount("-1234.50")).toBe("-1,234.50");
  });

  it("throws on something that is not an exact two-decimal amount", () => {
    expect(() => formatAmount("12.345")).toThrow();
    expect(() => formatAmount("1e3")).toThrow();
    expect(() => formatAmount("")).toThrow();
  });
});

describe("balances: positive = debit, negative = credit", () => {
  it("splits a signed balance into an amount and a side", () => {
    expect(balanceParts("552000.00")).toEqual({ amount: "552000.00", side: "Dr" });
    expect(balanceParts("-38020.50")).toEqual({ amount: "38020.50", side: "Cr" });
    expect(balanceParts("0.00")).toEqual({ amount: "0.00", side: "" });
  });

  it("formats with a Dr / Cr suffix and no suffix for zero", () => {
    expect(formatBalance("552000.00")).toBe("5,52,000.00 Dr");
    expect(formatBalance("-38020.50")).toBe("38,020.50 Cr");
    expect(formatBalance("0.00")).toBe("0.00");
  });
});

describe("voucherTypeLabel", () => {
  it("names the eight types and passes an unknown word through unchanged", () => {
    expect(voucherTypeLabel("payment")).toBe("Payment");
    expect(voucherTypeLabel("receipt")).toBe("Receipt");
    expect(voucherTypeLabel("contra")).toBe("Contra");
    expect(voucherTypeLabel("journal")).toBe("Journal");
    expect(voucherTypeLabel("sales")).toBe("Sales invoice");
    expect(voucherTypeLabel("purchase")).toBe("Purchase bill");
    expect(voucherTypeLabel("credit_note")).toBe("Credit note");
    expect(voucherTypeLabel("debit_note")).toBe("Debit note");
    expect(voucherTypeLabel("delivery_note")).toBe("delivery_note");
    expect(voucherTypeLabel("constructor")).toBe("constructor");
  });
});
