import { describe, expect, it } from "vitest";
import {
  isValidIsoDate,
  numberFormatSchema,
  reverseVoucherSchema,
  saveVoucherSchema,
  tokenForInvalid,
  voucherTargetSchema,
} from "./schemas";

const LEDGER = "3f2b8a52-0c5e-4c8a-9d3e-6a1f4b7c9e10";
const OTHER = "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d";

const good = {
  id: null,
  type: "payment",
  date: "2026-06-15",
  narration: "  office rent  ",
  lines: [
    { ledgerId: LEDGER, side: "debit", amount: "1500.00", narration: "" },
    { ledgerId: OTHER, side: "credit", amount: "1500.00", narration: "cash" },
  ],
  idempotencyKey: "0f8fad5b-d9cb-469f-a165-70867728950e",
};

function token(schema: { safeParse: (v: unknown) => { success: boolean; error?: unknown } }, value: unknown) {
  const result = schema.safeParse(value);
  expect(result.success).toBe(false);
  return tokenForInvalid((result as { error: Parameters<typeof tokenForInvalid>[0] }).error);
}

describe("isValidIsoDate", () => {
  it("accepts real dates between 2000 and 2100", () => {
    for (const d of ["2026-04-01", "2028-02-29", "2000-01-01", "2100-12-31", "2000-02-29"]) {
      expect(isValidIsoDate(d)).toBe(true);
    }
  });

  it("rejects impossible, out-of-range and badly formed dates", () => {
    for (const d of [
      "2026-02-29",
      "2100-02-29",
      "2026-13-01",
      "2026-00-10",
      "2026-04-31",
      "1999-12-31",
      "2101-01-01",
      "2026-4-1",
      "",
      "15/06/2026",
    ]) {
      expect(isValidIsoDate(d)).toBe(false);
    }
  });
});

describe("saveVoucherSchema", () => {
  it("accepts a balanced payment, trims the narration and keeps amounts as strings", () => {
    const parsed = saveVoucherSchema.parse(good);
    expect(parsed.narration).toBe("office rent");
    expect(parsed.lines[0]).toEqual({ ledgerId: LEDGER, side: "debit", amount: "1500.00", narration: null });
    expect(parsed.lines[1]?.narration).toBe("cash");
    expect(parsed.idempotencyKey).toBe(good.idempotencyKey);
  });

  it("treats empty text as not given and allows a draft without lines", () => {
    const parsed = saveVoucherSchema.parse({ ...good, narration: "", lines: [], idempotencyKey: "" });
    expect(parsed.narration).toBeNull();
    expect(parsed.lines).toEqual([]);
    expect(parsed.idempotencyKey).toBeNull();
  });

  it("refuses a voucher type that does not exist", () => {
    expect(token(saveVoucherSchema, { ...good, type: "sales" })).toBe("kg_invalid_voucher_type");
  });

  it("refuses an invalid date with the date message", () => {
    expect(token(saveVoucherSchema, { ...good, date: "2026-02-30" })).toBe("kg_invalid_date");
  });

  it("refuses control characters and over-long narrations", () => {
    expect(token(saveVoucherSchema, { ...good, narration: "a\nb" })).toBe("kg_invalid_narration");
    expect(token(saveVoucherSchema, { ...good, narration: "x".repeat(501) })).toBe("kg_invalid_narration");
    expect(
      token(saveVoucherSchema, {
        ...good,
        lines: [{ ledgerId: LEDGER, side: "debit", amount: "1.00", narration: "y".repeat(201) }],
      }),
    ).toBe("kg_invalid_narration");
  });

  it("refuses amounts that are not exact positive decimals with at most two places", () => {
    const bad = [
      "0",
      "0.00",
      "-5.00",
      "1.005",
      "1e3",
      "1,500.00",
      " 12.50",
      "12.5.0",
      "abc",
      "",
      ".5",
      "5.",
      "01.50",
      "99999999999999999.00",
    ];
    for (const amount of bad) {
      expect(token(saveVoucherSchema, { ...good, lines: [{ ledgerId: LEDGER, side: "debit", amount }] })).toBe(
        "kg_invalid_amount",
      );
    }
    // JSON numbers never become money
    const asNumber = { ledgerId: LEDGER, side: "debit", amount: 1500 }; // eslint-disable-line khata/no-float-money -- the test input: a JSON number must be refused
    expect(token(saveVoucherSchema, { ...good, lines: [asNumber] })).toBe("kg_invalid_amount");
  });

  it("accepts the edges of the money range", () => {
    for (const amount of ["0.01", "1", "1500.5", "9999999999999999.99"]) {
      expect(
        saveVoucherSchema.safeParse({ ...good, lines: [{ ledgerId: LEDGER, side: "credit", amount }] }).success,
      ).toBe(true);
    }
  });

  it("refuses a line without a real ledger id or with an unknown side", () => {
    expect(token(saveVoucherSchema, { ...good, lines: [{ ledgerId: "nope", side: "debit", amount: "1.00" }] })).toBe(
      "kg_invalid_lines",
    );
    expect(token(saveVoucherSchema, { ...good, lines: [{ ledgerId: LEDGER, side: "both", amount: "1.00" }] })).toBe(
      "kg_invalid_amount",
    );
    expect(token(saveVoucherSchema, { ...good, lines: "x" })).toBe("kg_invalid_lines");
  });

  it("allows at most 200 lines", () => {
    const line = { ledgerId: LEDGER, side: "debit", amount: "1.00" };
    expect(saveVoucherSchema.safeParse({ ...good, lines: Array.from({ length: 200 }, () => line) }).success).toBe(true);
    expect(token(saveVoucherSchema, { ...good, lines: Array.from({ length: 201 }, () => line) })).toBe(
      "kg_invalid_lines",
    );
  });

  it("checks the idempotency key and the draft id", () => {
    expect(token(saveVoucherSchema, { ...good, idempotencyKey: "short" })).toBe("kg_invalid_argument");
    expect(token(saveVoucherSchema, { ...good, idempotencyKey: "has spaces in it, not allowed!" })).toBe(
      "kg_invalid_argument",
    );
    expect(token(saveVoucherSchema, { ...good, id: "not-a-uuid" })).toBe("kg_not_found");
    expect(saveVoucherSchema.parse({ ...good, id: LEDGER }).id).toBe(LEDGER);
  });

  it("does not carry a company, user or role id: unknown keys are not part of the result", () => {
    const parsed = saveVoucherSchema.parse({ ...good, companyId: OTHER, userId: OTHER, role: "Owner" });
    expect(Object.keys(parsed).sort()).toEqual(["date", "id", "idempotencyKey", "lines", "narration", "type"]);
  });
});

describe("voucherTargetSchema and reverseVoucherSchema", () => {
  it("needs the id of a voucher", () => {
    expect(voucherTargetSchema.parse({ id: LEDGER })).toEqual({ id: LEDGER });
    expect(token(voucherTargetSchema, { id: "12" })).toBe("kg_not_found");
  });

  it("needs a reason of 5 to 500 characters and a real date", () => {
    expect(reverseVoucherSchema.parse({ id: LEDGER, reason: "  wrong amount  ", date: "2026-11-30" }).reason).toBe(
      "wrong amount",
    );
    expect(token(reverseVoucherSchema, { id: LEDGER, reason: "oops", date: "2026-11-30" })).toBe("kg_reason_required");
    expect(token(reverseVoucherSchema, { id: LEDGER, reason: "   ", date: "2026-11-30" })).toBe("kg_reason_required");
    expect(token(reverseVoucherSchema, { id: LEDGER, reason: "x".repeat(501), date: "2026-11-30" })).toBe(
      "kg_reason_required",
    );
    expect(token(reverseVoucherSchema, { id: LEDGER, reason: "valid reason", date: "30-11-2026" })).toBe(
      "kg_invalid_date",
    );
  });
});

describe("numberFormatSchema", () => {
  it("accepts a prefix of letters, digits, / _ - and 1 to 10 digits (typed as text or as a number)", () => {
    expect(numberFormatSchema.parse({ type: "receipt", prefix: " RCT/ ", minDigits: "4" })).toEqual({
      type: "receipt",
      prefix: "RCT/",
      minDigits: 4,
    });
    expect(numberFormatSchema.parse({ type: "journal", prefix: "", minDigits: 10 }).minDigits).toBe(10);
  });

  it("refuses anything else with the numbering message", () => {
    for (const value of [
      { type: "journal", prefix: "A B", minDigits: "3" },
      { type: "journal", prefix: "ABCDEFGHIJK", minDigits: "3" },
      { type: "journal", prefix: "ok", minDigits: "0" },
      { type: "journal", prefix: "ok", minDigits: "11" },
      { type: "journal", prefix: "ok", minDigits: "x" },
      { type: "journal", prefix: "ok", minDigits: "2.5" },
      { type: "journal", prefix: "ok", minDigits: "" },
    ]) {
      expect(token(numberFormatSchema, value)).toBe("kg_invalid_number_format");
    }
    // the invoice types are numbered too (Phase 3a); a type that is not a voucher type at all is refused
    expect(numberFormatSchema.safeParse({ type: "sales", prefix: "INV-", minDigits: "3" }).success).toBe(true);
    expect(numberFormatSchema.safeParse({ type: "purchase", prefix: "", minDigits: "1" }).success).toBe(true);
    // credit notes and debit notes are numbered too (Phase 3d, D-068)
    expect(numberFormatSchema.safeParse({ type: "credit_note", prefix: "CN-", minDigits: "3" }).success).toBe(true);
    expect(numberFormatSchema.safeParse({ type: "debit_note", prefix: "DN-", minDigits: "3" }).success).toBe(true);
    expect(token(numberFormatSchema, { type: "refund", prefix: "", minDigits: "3" })).toBe("kg_invalid_voucher_type");
  });
});
