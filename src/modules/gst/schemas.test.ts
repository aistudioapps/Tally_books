import { describe, expect, it } from "vitest";
import {
  createGstLedgersSchema,
  createTaxRateSchema,
  gstLedgersSchema,
  itemTaxSchema,
  partyTaxSchema,
  registrationSchema,
  tokenForInvalid,
  updateTaxRateSchema,
} from "./schemas";

const ID = "0b8c4a7e-3d52-4f0a-9d63-1f2e3a4b5c6d";
const ID2 = "1b8c4a7e-3d52-4f0a-9d63-1f2e3a4b5c6d";
const GSTIN = "27AAPFU0939F1ZV";

const tokenOf = (result: { success: boolean; error?: Parameters<typeof tokenForInvalid>[0] }) =>
  result.success || !result.error ? null : tokenForInvalid(result.error);

describe("registrationSchema", () => {
  it("accepts a Regular company with a matching GSTIN and state, upper-casing the GSTIN", () => {
    const parsed = registrationSchema.safeParse({ type: "regular", gstin: ` ${GSTIN.toLowerCase()} `, state: "27" });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).toMatchObject({ type: "regular", gstin: GSTIN, state: "27" });
  });

  it("accepts a type with no GSTIN and no state (both optional)", () => {
    const parsed = registrationSchema.safeParse({ type: "unregistered", gstin: "", state: "" });
    expect(parsed.success && parsed.data).toEqual({ type: "unregistered", gstin: null, state: null });
  });

  it("says kg_invalid_registration for an unknown type", () => {
    expect(tokenOf(registrationSchema.safeParse({ type: "casual", gstin: null, state: null }))).toBe(
      "kg_invalid_registration",
    );
  });

  it("says kg_invalid_gstin for a badly shaped GSTIN, and for first two digits that are not the state", () => {
    expect(tokenOf(registrationSchema.safeParse({ type: "regular", gstin: "27AAPFU0939F1Z", state: "27" }))).toBe(
      "kg_invalid_gstin",
    );
    expect(tokenOf(registrationSchema.safeParse({ type: "regular", gstin: GSTIN, state: "29" }))).toBe(
      "kg_invalid_gstin",
    );
  });

  it("says kg_invalid_state for a GSTIN without a state, and for a state that is not on the list", () => {
    expect(tokenOf(registrationSchema.safeParse({ type: "regular", gstin: GSTIN, state: null }))).toBe(
      "kg_invalid_state",
    );
    expect(tokenOf(registrationSchema.safeParse({ type: "regular", gstin: null, state: "00" }))).toBe(
      "kg_invalid_state",
    );
  });

  it("does not check a check digit (any last character of the right shape passes)", () => {
    expect(registrationSchema.safeParse({ type: "regular", gstin: "27AAPFU0939F1Z0", state: "27" }).success).toBe(true);
  });
});

describe("gstLedgersSchema and createGstLedgersSchema", () => {
  const six = {
    outputCgstId: ID,
    outputSgstId: ID,
    outputIgstId: ID,
    inputCgstId: ID2,
    inputSgstId: ID2,
    inputIgstId: ID2,
  };
  it("takes six ids and refuses a missing or malformed one with the ledger message", () => {
    expect(gstLedgersSchema.safeParse(six).success).toBe(true);
    expect(tokenOf(gstLedgersSchema.safeParse({ ...six, inputIgstId: "x" }))).toBe("kg_invalid_gst_ledger");
    expect(tokenOf(gstLedgersSchema.safeParse({ ...six, outputCgstId: undefined }))).toBe("kg_invalid_gst_ledger");
  });
  it("never carries a company, user or role id: unknown keys are dropped, not passed on", () => {
    const parsed = gstLedgersSchema.safeParse({ ...six, companyId: ID, role: "Owner" });
    expect(parsed.success && Object.keys(parsed.data).sort()).toEqual(Object.keys(six).sort());
  });
  it("takes two group ids", () => {
    expect(createGstLedgersSchema.safeParse({ outputGroupId: ID, inputGroupId: ID2 }).success).toBe(true);
    expect(tokenOf(createGstLedgersSchema.safeParse({ outputGroupId: ID }))).toBe("kg_not_found");
  });
});

describe("tax rate schemas", () => {
  it.each(["0", "5", "2.5", "0.125", "18", "100", "100.000"])("accepts a rate of %s", (rate) => {
    expect(createTaxRateSchema.safeParse({ name: "GST", rate }).success).toBe(true);
  });
  it.each(["", "-1", "101", "100.001", "18.5555", "abc", "1e2", "18%"])("refuses a rate of %j", (rate) => {
    expect(tokenOf(createTaxRateSchema.safeParse({ name: "GST", rate }))).toBe("kg_invalid_tax_rate");
  });
  it("refuses an empty, over-long or control-character name, and trims", () => {
    expect(tokenOf(createTaxRateSchema.safeParse({ name: "   ", rate: "5" }))).toBe("kg_invalid_tax_rate");
    expect(tokenOf(createTaxRateSchema.safeParse({ name: "x".repeat(41), rate: "5" }))).toBe("kg_invalid_tax_rate");
    expect(tokenOf(createTaxRateSchema.safeParse({ name: "a\u0000b", rate: "5" }))).toBe("kg_invalid_tax_rate");
    const parsed = createTaxRateSchema.safeParse({ name: "  GST 18%  ", rate: " 18 " });
    expect(parsed.success && parsed.data).toEqual({ name: "GST 18%", rate: "18" });
  });
  it("lets an update change the name and the active flag only (the percentage is not an input)", () => {
    const parsed = updateTaxRateSchema.safeParse({ id: ID, name: "Renamed", active: false, rate: "99" });
    expect(parsed.success && parsed.data).toEqual({ id: ID, name: "Renamed", active: false });
    expect(tokenOf(updateTaxRateSchema.safeParse({ id: "nope", name: "x", active: true }))).toBe("kg_not_found");
  });
});

describe("partyTaxSchema", () => {
  it("accepts an empty GSTIN and state, and a matching pair", () => {
    expect(partyTaxSchema.safeParse({ ledgerId: ID, gstin: "", state: "" }).success).toBe(true);
    expect(partyTaxSchema.safeParse({ ledgerId: ID, gstin: GSTIN, state: "27" }).success).toBe(true);
    expect(partyTaxSchema.safeParse({ ledgerId: ID, gstin: null, state: "29" }).success).toBe(true);
  });
  it("refuses a mismatch and a bad id", () => {
    expect(tokenOf(partyTaxSchema.safeParse({ ledgerId: ID, gstin: GSTIN, state: "29" }))).toBe("kg_invalid_gstin");
    expect(tokenOf(partyTaxSchema.safeParse({ ledgerId: "x", gstin: null, state: null }))).toBe("kg_not_found");
  });
});

describe("itemTaxSchema", () => {
  it("accepts a 4, 6 or 8 digit HSN/SAC, an empty one, and an optional rate id", () => {
    for (const hsn of ["1001", "123456", "12345678"]) {
      expect(itemTaxSchema.safeParse({ itemId: ID, hsn, rateId: ID2 }).success).toBe(true);
    }
    const parsed = itemTaxSchema.safeParse({ itemId: ID, hsn: "", rateId: "" });
    expect(parsed.success && parsed.data).toEqual({ itemId: ID, hsn: null, rateId: null });
  });
  it("refuses an HSN/SAC of any other shape", () => {
    for (const hsn of ["123", "12345", "1234567", "ABCD", "12 34"]) {
      expect(tokenOf(itemTaxSchema.safeParse({ itemId: ID, hsn, rateId: null }))).toBe("kg_invalid_hsn");
    }
  });
});

describe("tokenForInvalid", () => {
  it("falls back to the generic message and never to the validator's own text", () => {
    const parsed = updateTaxRateSchema.safeParse({ id: ID, name: "x", active: "yes" });
    expect(tokenOf(parsed)).toBe("kg_invalid_argument");
  });
});
