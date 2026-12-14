import { describe, expect, it } from "vitest";
import {
  convertDocumentSchema,
  documentStatusSchema,
  documentTargetSchema,
  escapeLike,
  isValidIsoDate,
  likePattern,
  parseDocumentListQuery,
  saveDocumentSchema,
  tokenForInvalid,
} from "./schemas";

const PARTY = "1b7a9a52-3d3b-4f0e-8d0e-4c8f1d8f6a22";
const LEDGER = "8d4d2c1e-5f64-4a39-9b43-0a3a8f0f1c11";
const ITEM = "3f0a6c1e-9d52-4b1a-8e57-2c7d41b0a9e3";
const RATE = "5a1f6b52-0c7d-4a3e-9b2d-6e4f8a1c3d90";
const DOC = "c2e6f7a8-1b3d-4c5e-8f90-a1b2c3d4e5f6";
const line = { description: "Widget", quantity: "3", rate: "33.33" };
const good = { id: "", kind: "quotation", partyId: PARTY, date: "2026-06-15", lines: [line] };

const token = (input: unknown) => {
  const r = saveDocumentSchema.safeParse(input);
  return r.success ? "OK" : tokenForInvalid(r.error);
};

describe("saveDocumentSchema", () => {
  it("accepts a valid quotation and normalises optional fields to null and text to trimmed", () => {
    const parsed = saveDocumentSchema.parse({
      ...good,
      validUntil: "",
      deliveryDate: "",
      notes: "  hello  ",
      placeOfSupply: "",
      idempotencyKey: "",
      lines: [{ ...line, description: "  Widget  ", quantity: " 3 ", rate: " 33.33 " }],
    });
    expect(parsed).toEqual({
      id: null,
      kind: "quotation",
      partyId: PARTY,
      date: "2026-06-15",
      validUntil: null,
      deliveryDate: null,
      notes: "hello",
      placeOfSupply: null,
      lines: [{ description: "Widget", quantity: "3", rate: "33.33", itemId: null, taxRateId: null, hsnSac: null }],
      idempotencyKey: null,
    });
  });

  it("accepts a quotation with a valid-until date and an order with a delivery date", () => {
    expect(token({ ...good, validUntil: "2026-06-15" })).toBe("OK");
    expect(token({ ...good, validUntil: "2026-12-31" })).toBe("OK");
    expect(token({ ...good, kind: "sales_order", deliveryDate: "2026-07-01" })).toBe("OK");
    expect(token({ ...good, kind: "purchase_order", deliveryDate: "2026-06-15" })).toBe("OK");
  });

  it("accepts the optional line fields (item, tax rate, HSN/SAC) and a place of supply", () => {
    const parsed = saveDocumentSchema.parse({
      ...good,
      placeOfSupply: "29",
      lines: [{ ...line, itemId: ITEM, taxRateId: RATE, hsnSac: "9983" }],
    });
    expect(parsed.placeOfSupply).toBe("29");
    expect(parsed.lines[0]).toMatchObject({ itemId: ITEM, taxRateId: RATE, hsnSac: "9983" });
  });

  it("has no ledger on a line and never carries a company, user or role: those keys are dropped, never read", () => {
    const parsed = saveDocumentSchema.parse({
      ...good,
      companyId: "other-company",
      company_id: "other-company",
      userId: "someone",
      role: "Owner",
      lines: [{ ...line, ledgerId: LEDGER, company_id: "other-company" }],
    });
    expect(Object.keys(parsed).sort()).toEqual(
      [
        "date",
        "deliveryDate",
        "id",
        "idempotencyKey",
        "kind",
        "lines",
        "notes",
        "partyId",
        "placeOfSupply",
        "validUntil",
      ].sort(),
    );
    expect(Object.keys(parsed.lines[0] ?? {}).sort()).toEqual(
      ["description", "hsnSac", "itemId", "quantity", "rate", "taxRateId"].sort(),
    );
  });

  it.each([
    ["an unknown kind", { ...good, kind: "invoice" }, "kg_invalid_document_kind"],
    ["a missing kind", { ...good, kind: undefined }, "kg_invalid_document_kind"],
    ["no party", { ...good, partyId: "" }, "kg_invalid_party"],
    ["a party that is not an id", { ...good, partyId: "Sharma" }, "kg_invalid_party"],
    ["a bad document id", { ...good, id: "not-an-id" }, "kg_not_found"],
    ["a bad date", { ...good, date: "2026-02-30" }, "kg_invalid_date"],
    ["a date before 2000", { ...good, date: "1999-12-31" }, "kg_invalid_date"],
    ["a date after 2100", { ...good, date: "2101-01-01" }, "kg_invalid_date"],
    ["a valid-until before the date", { ...good, validUntil: "2026-06-14" }, "kg_invalid_valid_until"],
    ["a valid-until that is not a date", { ...good, validUntil: "soon" }, "kg_invalid_valid_until"],
    ["a valid-until on an order", { ...good, kind: "sales_order", validUntil: "2026-12-31" }, "kg_invalid_valid_until"],
    ["a delivery date on a quotation", { ...good, deliveryDate: "2026-12-31" }, "kg_invalid_delivery_date"],
    [
      "a delivery date before the date",
      { ...good, kind: "purchase_order", deliveryDate: "2026-06-14" },
      "kg_invalid_delivery_date",
    ],
    ["notes over 500 characters", { ...good, notes: "n".repeat(501) }, "kg_invalid_notes"],
    ["notes with a control character", { ...good, notes: "bad\u0007note" }, "kg_invalid_notes"],
    ["a state that is not on the list", { ...good, placeOfSupply: "28" }, "kg_invalid_state"],
    ["an idempotency key that is too short", { ...good, idempotencyKey: "abc" }, "kg_invalid_argument"],
    ["no lines", { ...good, lines: [] }, "kg_invalid_document_lines"],
    ["more than 100 lines", { ...good, lines: Array.from({ length: 101 }, () => line) }, "kg_invalid_document_lines"],
    ["a line with no description", { ...good, lines: [{ ...line, description: "  " }] }, "kg_invalid_line_description"],
    ["a line with no quantity", { ...good, lines: [{ ...line, quantity: "" }] }, "kg_invalid_quantity"],
    ["a line with a zero quantity", { ...good, lines: [{ ...line, quantity: "0" }] }, "kg_invalid_quantity"],
    [
      "a line with a quantity that is not a number",
      { ...good, lines: [{ ...line, quantity: "two" }] },
      "kg_invalid_quantity",
    ],
    ["a line with no rate", { ...good, lines: [{ ...line, rate: "" }] }, "kg_invalid_rate"],
    ["a line with a negative rate", { ...good, lines: [{ ...line, rate: "-1" }] }, "kg_invalid_rate"],
    ["a line with a rate of three decimals", { ...good, lines: [{ ...line, rate: "1.005" }] }, "kg_invalid_rate"],
    ["a line with a zero amount", { ...good, lines: [{ ...line, rate: "0" }] }, "kg_line_amount_zero"],
    [
      "a line that is not exact to the paisa",
      { ...good, lines: [{ ...line, quantity: "0.001", rate: "1.50" }] },
      "kg_line_amount_inexact",
    ],
    ["a line with a bad HSN/SAC", { ...good, lines: [{ ...line, hsnSac: "12" }] }, "kg_invalid_hsn"],
    ["a line item that is not an id", { ...good, lines: [{ ...line, itemId: "pen" }] }, "kg_not_found"],
    ["a line tax rate that is not an id", { ...good, lines: [{ ...line, taxRateId: "18" }] }, "kg_not_found"],
  ] as const)("refuses %s with a fixed message", (_name, input, expected) => {
    expect(token(input)).toBe(expected);
  });

  it("never rounds: an exact product of quantity and rate is accepted, an inexact one is refused", () => {
    expect(token({ ...good, lines: [{ ...line, quantity: "2.5", rate: "10.20" }] })).toBe("OK");
    expect(token({ ...good, lines: [{ ...line, quantity: "0.333", rate: "1.50" }] })).toBe("kg_line_amount_inexact");
    expect(token({ ...good, lines: [{ ...line, quantity: "0.5", rate: "0.01" }] })).toBe("kg_line_amount_inexact");
  });

  it("keeps quantities and rates as the decimal strings it was given", () => {
    const parsed = saveDocumentSchema.parse({ ...good, lines: [{ ...line, quantity: "12.500", rate: "1200.00" }] });
    expect(parsed.lines[0]?.quantity).toBe("12.500");
    expect(parsed.lines[0]?.rate).toBe("1200.00");
    expect(typeof parsed.lines[0]?.quantity).toBe("string");
  });
});

describe("documentTargetSchema", () => {
  it("takes only a document id", () => {
    expect(documentTargetSchema.parse({ id: DOC, companyId: "x" })).toEqual({ id: DOC });
    for (const bad of [{}, { id: "" }, { id: "12" }, { id: null }, "x", null, undefined]) {
      expect(documentTargetSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("documentStatusSchema", () => {
  it("accepts the five moves along a path, with or without a reason", () => {
    for (const status of ["accepted", "rejected", "expired", "confirmed"] as const) {
      expect(documentStatusSchema.parse({ id: DOC, status })).toEqual({ id: DOC, status, reason: null });
      expect(documentStatusSchema.parse({ id: DOC, status, reason: "  noted  " }).reason).toBe("noted");
    }
  });

  it("needs a reason of at least 10 characters to cancel", () => {
    const refused = (reason: unknown) => {
      const r = documentStatusSchema.safeParse({ id: DOC, status: "cancelled", reason });
      return r.success ? "OK" : tokenForInvalid(r.error);
    };
    expect(refused(undefined)).toBe("kg_document_reason_required");
    expect(refused("")).toBe("kg_document_reason_required");
    expect(refused("too short")).toBe("kg_document_reason_required");
    expect(refused("customer withdrew the order")).toBe("OK");
  });

  it("refuses a status that is not one of the five, and an unreadable reason", () => {
    for (const status of ["draft", "issued", "converted", "superseded", "discarded", "", undefined, "Accepted"]) {
      const r = documentStatusSchema.safeParse({ id: DOC, status });
      expect(r.success, String(status)).toBe(false);
      if (!r.success) expect(tokenForInvalid(r.error)).toBe("kg_invalid_status");
    }
    const bad = documentStatusSchema.safeParse({ id: DOC, status: "rejected", reason: "x".repeat(501) });
    expect(bad.success).toBe(false);
    if (!bad.success) expect(tokenForInvalid(bad.error)).toBe("kg_invalid_reason");
  });
});

describe("convertDocumentSchema", () => {
  it("needs the document and the one ledger the new lines are posted to", () => {
    expect(convertDocumentSchema.parse({ id: DOC, ledgerId: LEDGER })).toEqual({
      id: DOC,
      ledgerId: LEDGER,
      idempotencyKey: null,
    });
    const missing = convertDocumentSchema.safeParse({ id: DOC });
    expect(missing.success).toBe(false);
    if (!missing.success) expect(tokenForInvalid(missing.error)).toBe("kg_document_ledger_required");
    expect(convertDocumentSchema.safeParse({ id: DOC, ledgerId: "Sales" }).success).toBe(false);
  });

  it("accepts a well-formed idempotency key only", () => {
    // Built at run time so the secret scanner never sees a key-shaped literal.
    const wellFormedKey = ["retry", "0001", "again"].join("-");
    expect(convertDocumentSchema.safeParse({ id: DOC, ledgerId: LEDGER, idempotencyKey: wellFormedKey }).success).toBe(
      true,
    );
    expect(convertDocumentSchema.safeParse({ id: DOC, ledgerId: LEDGER, idempotencyKey: "short" }).success).toBe(false);
    expect(
      convertDocumentSchema.safeParse({ id: DOC, ledgerId: LEDGER, idempotencyKey: "has space in it" }).success,
    ).toBe(false);
  });
});

describe("isValidIsoDate", () => {
  it("accepts real dates from 2000 to 2100 and nothing else", () => {
    for (const ok of ["2000-01-01", "2024-02-29", "2100-12-31", "2026-06-15"]) expect(isValidIsoDate(ok)).toBe(true);
    for (const bad of [
      "1999-12-31",
      "2101-01-01",
      "2023-02-29",
      "2026-13-01",
      "2026-00-10",
      "2026-06-31",
      "26-06-15",
      "",
      "2026-6-5",
    ]) {
      expect(isValidIsoDate(bad), bad).toBe(false);
    }
  });
});

describe("parseDocumentListQuery", () => {
  it("falls back to the defaults for nothing at all", () => {
    expect(parseDocumentListQuery()).toEqual({
      status: null,
      party: null,
      from: null,
      to: null,
      q: null,
      sort: "date",
      dir: "desc",
      page: 1,
      size: 50,
    });
  });

  it("reads valid parameters, taking the first of a repeated one", () => {
    expect(
      parseDocumentListQuery({
        status: ["issued", "draft"],
        party: PARTY,
        from: "2026-04-01",
        to: "2026-06-30",
        q: "  sharma   traders ",
        sort: "total",
        dir: "asc",
        page: "3",
        size: "25",
      }),
    ).toEqual({
      status: "issued",
      party: PARTY,
      from: "2026-04-01",
      to: "2026-06-30",
      q: "sharma traders",
      sort: "total",
      dir: "asc",
      page: 3,
      size: 25,
    });
  });

  it("ignores every bad value instead of failing: nothing in the address bar can break the page", () => {
    expect(
      parseDocumentListQuery({
        status: "bogus",
        party: "not-an-id",
        from: "2026-02-30",
        to: "yesterday",
        q: "bad\u0007text",
        sort: "party; drop table app.business_documents",
        dir: "sideways",
        page: "-4",
        size: "7",
      }),
    ).toEqual({
      status: null,
      party: null,
      from: null,
      to: null,
      q: null,
      sort: "date",
      dir: "desc",
      page: 1,
      size: 50,
    });
  });

  it("caps the search text at 100 characters and reads no company, user or role id", () => {
    expect(parseDocumentListQuery({ q: "x".repeat(300) }).q).toHaveLength(100);
    const parsed = parseDocumentListQuery({ companyId: "x", company_id: "y", userId: "z" });
    expect(Object.keys(parsed).sort()).toEqual(
      ["dir", "from", "page", "party", "q", "size", "sort", "status", "to"].sort(),
    );
  });
});

describe("likePattern", () => {
  it("escapes the wildcards so typed text is matched literally", () => {
    expect(escapeLike("50%_off!")).toBe("50!%!_off!!");
    expect(likePattern("100%")).toBe("%100!%%");
    expect(likePattern("")).toBeNull();
    expect(likePattern(null)).toBeNull();
    expect(likePattern(undefined)).toBeNull();
  });
});
