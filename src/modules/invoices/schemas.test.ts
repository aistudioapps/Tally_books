import { describe, expect, it } from "vitest";
import { KG_MESSAGES } from "@/lib/kg-errors";
import {
  createRoundOffSchema,
  escapeLike,
  invoiceListQuerySchema,
  likePattern,
  parseInvoiceListQuery,
  roundOffLedgerSchema,
  saveInvoiceSchema,
  tokenForInvalid,
} from "./schemas";

const LEDGER = "8d4d2c1e-5f64-4a39-9b43-0a3a8f0f1c11";
const PARTY = "1b7a9a52-3d3b-4f0e-8d0e-4c8f1d8f6a22";
const line = { description: "Widget", quantity: "3", rate: "33.33", ledgerId: LEDGER };
const good = { id: "", kind: "sales", partyId: PARTY, date: "2026-06-15", lines: [line] };
const ITEM = "3f0a6c1e-9d52-4b1a-8e57-2c7d41b0a9e3";

const token = (input: unknown) => {
  const r = saveInvoiceSchema.safeParse(input);
  return r.success ? "OK" : tokenForInvalid(r.error);
};

describe("saveInvoiceSchema", () => {
  it("accepts a valid invoice and normalises optional fields to null and text to trimmed", () => {
    const parsed = saveInvoiceSchema.parse({
      ...good,
      dueDate: "",
      partyReference: "   ",
      notes: "  hello  ",
      idempotencyKey: "",
      lines: [{ ...line, description: "  Widget  ", quantity: " 3 ", rate: " 33.33 " }],
    });
    expect(parsed).toEqual({
      id: null,
      kind: "sales",
      partyId: PARTY,
      date: "2026-06-15",
      dueDate: null,
      partyReference: null,
      notes: "hello",
      placeOfSupply: null,
      lines: [
        {
          description: "Widget",
          quantity: "3",
          rate: "33.33",
          ledgerId: LEDGER,
          itemId: null,
          taxRateId: null,
          hsnSac: null,
        },
      ],
      idempotencyKey: null,
    });
    expect(token({ ...good, kind: "purchase", dueDate: "2026-06-15", partyReference: "R".repeat(60) })).toBe("OK");
  });

  it.each([
    ["an unknown kind", { kind: "payment" }, "kg_invalid_invoice_kind"],
    ["a malformed party id", { partyId: "nope" }, "kg_invalid_party"],
    ["an invalid date", { date: "2026-02-30" }, "kg_invalid_date"],
    ["a date before 2000", { date: "1999-12-31" }, "kg_invalid_date"],
    ["a due date before the invoice date", { dueDate: "2026-06-14" }, "kg_invalid_due_date"],
    ["an invalid due date", { dueDate: "tomorrow" }, "kg_invalid_due_date"],
    ["a reference over 60", { partyReference: "R".repeat(61) }, "kg_invalid_reference"],
    ["a reference with a control character", { partyReference: "a\tb" }, "kg_invalid_reference"],
    ["notes over 500", { notes: "n".repeat(501) }, "kg_invalid_notes"],
    ["a bad idempotency key", { idempotencyKey: "short" }, "kg_invalid_argument"],
    ["a malformed invoice id", { id: "x" }, "kg_not_found"],
    ["no lines", { lines: [] }, "kg_invalid_invoice_lines"],
    ["101 lines", { lines: Array.from({ length: 101 }, () => line) }, "kg_invalid_invoice_lines"],
  ])("refuses %s with a fixed token", (_name, patch, expected) => {
    expect(token({ ...good, ...patch })).toBe(expected);
  });

  it.each([
    ["no description", { description: "" }, "kg_invalid_line_description"],
    ["a description over 200", { description: "d".repeat(201) }, "kg_invalid_line_description"],
    ["a description with a newline", { description: "a\nb" }, "kg_invalid_line_description"],
    ["a malformed ledger", { ledgerId: "x" }, "kg_invalid_invoice_lines"],
    ["an empty quantity", { quantity: "" }, "kg_invalid_quantity"],
    ["a zero quantity", { quantity: "0" }, "kg_invalid_quantity"],
    ["four decimals in the quantity", { quantity: "1.0001" }, "kg_invalid_quantity"],
    ["an empty rate", { rate: "" }, "kg_invalid_rate"],
    ["a negative rate", { rate: "-1" }, "kg_invalid_rate"],
    ["three decimals in the rate", { rate: "1.005" }, "kg_invalid_rate"],
    ["an inexact product (0.5 x 33.33)", { quantity: "0.5" }, "kg_line_amount_inexact"],
    ["a zero amount (a zero rate)", { rate: "0" }, "kg_line_amount_zero"],
    ["an amount beyond the range", { quantity: "999999999999", rate: "9999999999999999.99" }, "kg_invalid_amount"],
  ])("refuses a line with %s with a fixed token", (_name, patch, expected) => {
    expect(token({ ...good, lines: [{ ...line, ...patch }] })).toBe(expected);
  });

  it("a number instead of a string is refused with the field's own token (never coerced)", () => {
    expect(token({ ...good, lines: [line, { ...line, quantity: 2 }] })).toBe("kg_invalid_quantity");
    expect(token({ ...good, lines: [{ ...line, rate: 10 }] })).toBe("kg_invalid_rate");
  });

  describe("item lines (Phase 3b)", () => {
    const itemLine = { description: "Widget", quantity: "2", rate: "10.00", itemId: ITEM };

    it("a sales item line keeps the income ledger the person chose, and needs it", () => {
      expect(token({ ...good, lines: [{ ...itemLine, ledgerId: LEDGER }] })).toBe("OK");
      expect(token({ ...good, lines: [itemLine] })).toBe("kg_invalid_invoice_lines");
      expect(token({ ...good, lines: [{ ...itemLine, ledgerId: "" }] })).toBe("kg_invalid_invoice_lines");
    });

    it("a purchase item line needs no ledger (the database posts it to the Inventory ledger); a plain line still does", () => {
      expect(token({ ...good, kind: "purchase", lines: [itemLine] })).toBe("OK");
      expect(token({ ...good, kind: "purchase", lines: [{ ...itemLine, itemId: "" }] })).toBe(
        "kg_invalid_invoice_lines",
      );
      expect(token({ ...good, kind: "purchase", lines: [itemLine, line] })).toBe("OK");
    });

    it("an item id that is not a UUID is refused with the not-found token, never passed on", () => {
      expect(token({ ...good, lines: [{ ...itemLine, ledgerId: LEDGER, itemId: "nope" }] })).toBe("kg_not_found");
      const parsed = saveInvoiceSchema.parse({ ...good, kind: "purchase", lines: [itemLine] });
      expect(parsed.lines[0]).toEqual({
        description: "Widget",
        quantity: "2",
        rate: "10.00",
        ledgerId: null,
        itemId: ITEM,
        taxRateId: null,
        hsnSac: null,
      });
    });

    it("a quantity of an item line obeys the same exact line rules as any line", () => {
      expect(token({ ...good, kind: "purchase", lines: [{ ...itemLine, quantity: "1.0001" }] })).toBe(
        "kg_invalid_quantity",
      );
      expect(token({ ...good, kind: "purchase", lines: [{ ...itemLine, quantity: "0.5", rate: "33.33" }] })).toBe(
        "kg_line_amount_inexact",
      );
    });
  });

  it("every token the schema can produce has a fixed user-facing message", () => {
    for (const t of [
      "kg_invalid_invoice_kind",
      "kg_invalid_party",
      "kg_invalid_date",
      "kg_invalid_due_date",
      "kg_invalid_reference",
      "kg_invalid_notes",
      "kg_invalid_invoice_lines",
      "kg_invalid_line_description",
      "kg_invalid_quantity",
      "kg_invalid_rate",
      "kg_line_amount_inexact",
      "kg_line_amount_zero",
      "kg_invalid_amount",
      "kg_invalid_hsn",
      "kg_invalid_state",
    ]) {
      expect(Object.hasOwn(KG_MESSAGES, t), t).toBe(true);
    }
  });
});

describe("GST fields of an invoice (Phase 4)", () => {
  const RATE = "55555555-aaaa-4bbb-8ccc-000000000018";

  it("accepts a tax rate id and an HSN/SAC on a line, and a place of supply on the invoice", () => {
    const parsed = saveInvoiceSchema.parse({
      ...good,
      placeOfSupply: "29",
      lines: [{ ...line, taxRateId: RATE, hsnSac: " 7214 " }],
    });
    expect(parsed.placeOfSupply).toBe("29");
    expect(parsed.lines[0]).toMatchObject({ taxRateId: RATE, hsnSac: "7214" });
  });

  it("treats an empty rate, HSN/SAC or place of supply as none (untaxed line, the party's state)", () => {
    const parsed = saveInvoiceSchema.parse({
      ...good,
      placeOfSupply: "",
      lines: [{ ...line, taxRateId: "", hsnSac: "  " }],
    });
    expect(parsed.placeOfSupply).toBeNull();
    expect(parsed.lines[0]).toMatchObject({ taxRateId: null, hsnSac: null });
  });

  it("accepts a 4, 6 or 8 digit HSN/SAC only", () => {
    for (const hsnSac of ["1001", "123456", "12345678"]) {
      expect(token({ ...good, lines: [{ ...line, hsnSac }] })).toBe("OK");
    }
    for (const hsnSac of ["123", "12345", "1234567", "123456789", "ABCD", "12 34", "1234.5"]) {
      expect(token({ ...good, lines: [{ ...line, hsnSac }] }), hsnSac).toBe("kg_invalid_hsn");
    }
  });

  it("refuses a place of supply that is not on the fixed list of state codes", () => {
    for (const placeOfSupply of ["27", "29", "99", "97"]) {
      expect(token({ ...good, placeOfSupply }), placeOfSupply).toBe("OK");
    }
    for (const placeOfSupply of ["00", "1", "270", "MH", "28", "98"]) {
      expect(token({ ...good, placeOfSupply }), placeOfSupply).toBe("kg_invalid_state");
    }
  });

  it("refuses a malformed tax rate id with the not-found token, never passing it on", () => {
    expect(token({ ...good, lines: [{ ...line, taxRateId: "nope" }] })).toBe("kg_not_found");
  });

  it("has no place for a company, user or role id: unknown keys are not carried", () => {
    const parsed = saveInvoiceSchema.parse({ ...good, companyId: PARTY, role: "Owner" });
    expect(Object.keys(parsed)).not.toContain("companyId");
    expect(Object.keys(parsed)).not.toContain("role");
  });
});

describe("the small schemas", () => {
  it("the Round Off setting and the one-click creation take only ids of rows the person picked", () => {
    expect(roundOffLedgerSchema.safeParse({ ledgerId: LEDGER }).success).toBe(true);
    expect(roundOffLedgerSchema.safeParse({ ledgerId: "x" }).success).toBe(false);
    expect(createRoundOffSchema.safeParse({ groupId: LEDGER }).success).toBe(true);
    expect(createRoundOffSchema.safeParse({}).success).toBe(false);
  });
});

describe("the invoice list query is tolerant: bad values are ignored, never an error", () => {
  const defaults = {
    kind: null,
    status: null,
    party: null,
    from: null,
    to: null,
    q: null,
    sort: "date",
    dir: "desc",
    page: 1,
    size: 50,
  };

  it("has defaults and reads valid values", () => {
    expect(parseInvoiceListQuery({})).toEqual(defaults);
    expect(
      parseInvoiceListQuery({
        kind: "purchase",
        status: "posted",
        party: PARTY,
        from: "2026-04-01",
        to: "2027-03-31",
        q: "  acme   ltd ",
        sort: "total",
        dir: "asc",
        page: "3",
        size: "25",
      }),
    ).toEqual({
      kind: "purchase",
      status: "posted",
      party: PARTY,
      from: "2026-04-01",
      to: "2027-03-31",
      q: "acme ltd",
      sort: "total",
      dir: "asc",
      page: 3,
      size: 25,
    });
  });

  it("ignores every value that is not valid, and never throws", () => {
    expect(
      parseInvoiceListQuery({
        kind: "payment",
        status: "all",
        party: "not-a-uuid",
        from: "2026-02-30",
        to: "yesterday",
        q: "   ",
        sort: "total; DROP TABLE app.invoices",
        dir: "sideways",
        page: "-4",
        size: "1000",
      }),
    ).toEqual(defaults);
    for (const junk of [undefined, null, 5, {}, [], [[]], Symbol.for("x")]) {
      expect(() =>
        invoiceListQuerySchema.parse({ kind: junk, page: junk, q: junk, sort: junk, party: junk }),
      ).not.toThrow();
    }
    expect(parseInvoiceListQuery({ kind: ["sales", "purchase"], q: ["a", "b"] })).toMatchObject({
      kind: "sales",
      q: "a",
    });
  });

  it("escapes LIKE wildcards so typed text is matched literally", () => {
    expect(escapeLike("50%_off!")).toBe("50!%!_off!!");
    expect(likePattern("a_b")).toBe("%a!_b%");
    expect(likePattern("")).toBeNull();
    expect(likePattern(null)).toBeNull();
  });
});
