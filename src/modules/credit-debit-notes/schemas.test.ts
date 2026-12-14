import { describe, expect, it } from "vitest";
import { KG_MESSAGES } from "@/lib/kg-errors";
import {
  escapeLike,
  isValidIsoDate,
  likePattern,
  noteListQuerySchema,
  noteTargetSchema,
  parseNoteListQuery,
  saveNoteSchema,
  tokenForInvalid,
} from "./schemas";

// Built at run time so the secret scanner never sees a key-shaped literal.
const GOOD_KEY = ["retry", "0001", "again"].join("-");

const ORIGINAL = "22222222-2222-4222-8222-222222222222";
const NOTE = "33333333-3333-4333-8333-333333333333";

const valid = (over: Record<string, unknown> = {}) => ({
  id: null,
  originalId: ORIGINAL,
  date: "2026-12-05",
  reason: "Goods returned",
  lines: [{ originalLineNo: 1, mode: "quantity", quantity: "2" }],
  ...over,
});

const token = (raw: unknown) => {
  const parsed = saveNoteSchema.safeParse(raw);
  return parsed.success ? null : tokenForInvalid(parsed.error);
};

describe("saveNoteSchema", () => {
  it("accepts a goods line and an allowance line, with the text trimmed", () => {
    const parsed = saveNoteSchema.parse(
      valid({
        reason: "  Damaged in transit  ",
        lines: [
          { originalLineNo: "1", mode: "quantity", quantity: " 2.500 " },
          { originalLineNo: 2, mode: "amount", amount: "40" },
        ],
        idempotencyKey: GOOD_KEY,
      }),
    );
    expect(parsed.reason).toBe("Damaged in transit");
    expect(parsed.lines).toEqual([
      { originalLineNo: 1, mode: "quantity", quantity: "2.500", amount: undefined },
      { originalLineNo: 2, mode: "amount", amount: "40", quantity: undefined },
    ]);
    expect(parsed.id).toBeNull();
    expect(parsed.idempotencyKey).toBe(GOOD_KEY);
  });

  it("takes an id for an edit and empty text for a missing key", () => {
    expect(saveNoteSchema.parse(valid({ id: NOTE, idempotencyKey: "" })).id).toBe(NOTE);
    expect(saveNoteSchema.parse(valid({ id: "", idempotencyKey: "" })).idempotencyKey).toBeNull();
  });

  it("carries no tenant, user or role field: unknown keys are not part of the result", () => {
    const parsed = saveNoteSchema.parse(valid({ companyId: "x", userId: "y", role: "Owner", partyId: "z" }));
    expect(Object.keys(parsed).sort()).toEqual(["date", "id", "idempotencyKey", "lines", "originalId", "reason"]);
  });

  it("names the right fixed message for each field", () => {
    expect(token(valid({ originalId: "not-a-uuid" }))).toBe("kg_not_found");
    expect(token(valid({ originalId: undefined }))).toBe("kg_not_found");
    expect(token(valid({ id: "nope" }))).toBe("kg_not_found");
    expect(token(valid({ date: "2026-02-30" }))).toBe("kg_invalid_date");
    expect(token(valid({ date: "05/12/2026" }))).toBe("kg_invalid_date");
    expect(token(valid({ idempotencyKey: "short" }))).toBe("kg_invalid_argument");
  });

  it("requires a reason of 5 to 200 characters without control characters", () => {
    for (const reason of ["", "    ", "1234", "x".repeat(201), "two\nlines here", undefined, 12345]) {
      expect(token(valid({ reason }))).toBe("kg_note_reason_required");
    }
    expect(token(valid({ reason: "12345" }))).toBeNull();
    expect(token(valid({ reason: "x".repeat(200) }))).toBeNull();
  });

  it("needs 1 to 100 lines", () => {
    expect(token(valid({ lines: [] }))).toBe("kg_note_lines_invalid");
    expect(token(valid({ lines: undefined }))).toBe("kg_note_lines_invalid");
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        originalLineNo: (i % 100) + 1,
        mode: i < 100 ? "quantity" : "amount",
        quantity: "1",
        amount: undefined,
      }));
    expect(token(valid({ lines: many(100) }))).toBeNull();
    expect(token(valid({ lines: [...many(100), { originalLineNo: 1, mode: "amount", amount: "1" }] }))).toBe(
      "kg_note_lines_invalid",
    );
  });

  it("refuses a malformed quantity or amount with their own messages, and never a number", () => {
    const line = (over: Record<string, unknown>) =>
      valid({ lines: [{ originalLineNo: 1, mode: "quantity", ...over }] });
    for (const quantity of ["", "abc", "1.2345", "-1", "1e3", " ", undefined, 2, "1,5"]) {
      expect(token(line({ quantity }))).toBe("kg_invalid_quantity");
    }
    const allowance = (over: Record<string, unknown>) =>
      valid({ lines: [{ originalLineNo: 1, mode: "amount", ...over }] });
    for (const amount of ["", "abc", "1.234", "-1", "1e3", undefined, 5]) {
      expect(token(allowance({ amount }))).toBe("kg_invalid_amount");
    }
    expect(token(allowance({ amount: "50" }))).toBeNull();
  });

  it("refuses a line that carries the field of the other mode, a bad mode or a bad line number", () => {
    expect(token(valid({ lines: [{ originalLineNo: 1, mode: "quantity", quantity: "1", amount: "5" }] }))).toBe(
      "kg_note_lines_invalid",
    );
    expect(token(valid({ lines: [{ originalLineNo: 1, mode: "amount", amount: "5", quantity: "1" }] }))).toBe(
      "kg_note_lines_invalid",
    );
    expect(token(valid({ lines: [{ originalLineNo: 1, mode: "price", amount: "5" }] }))).toBe("kg_note_lines_invalid");
    for (const originalLineNo of [0, 101, -1, 1.5, "x", null, undefined]) {
      expect(token(valid({ lines: [{ originalLineNo, mode: "quantity", quantity: "1" }] }))).toBe(
        "kg_note_lines_invalid",
      );
    }
  });

  it("refuses the same original line twice in the same mode, but allows goods and an allowance on one line", () => {
    expect(
      token(
        valid({
          lines: [
            { originalLineNo: 1, mode: "quantity", quantity: "1" },
            { originalLineNo: 1, mode: "quantity", quantity: "2" },
          ],
        }),
      ),
    ).toBe("kg_note_lines_invalid");
    expect(
      token(
        valid({
          lines: [
            { originalLineNo: 1, mode: "quantity", quantity: "1" },
            { originalLineNo: 1, mode: "amount", amount: "2" },
          ],
        }),
      ),
    ).toBeNull();
  });

  it("only returns messages the screen can show", () => {
    for (const raw of [
      valid({ reason: "" }),
      valid({ lines: [] }),
      valid({ date: "x" }),
      valid({ originalId: "x" }),
      {},
      null,
      "text",
    ]) {
      const t = token(raw);
      expect(t === null || Object.hasOwn(KG_MESSAGES, t)).toBe(true);
    }
  });
});

describe("noteTargetSchema", () => {
  it("takes one id", () => {
    expect(noteTargetSchema.parse({ id: NOTE })).toEqual({ id: NOTE });
    expect(noteTargetSchema.safeParse({ id: "x" }).success).toBe(false);
    expect(noteTargetSchema.safeParse({}).success).toBe(false);
  });
});

describe("the list query is tolerant", () => {
  it("falls back to the defaults for anything it does not understand", () => {
    expect(parseNoteListQuery({})).toEqual({
      status: null,
      from: null,
      to: null,
      q: null,
      sort: "date",
      dir: "desc",
      page: 1,
      size: 50,
    });
    const junk = parseNoteListQuery({
      status: "deleted",
      from: "2026-02-31",
      to: ["2026-12-31", "x"],
      q: "   ",
      sort: "reason",
      dir: "sideways",
      page: "-4",
      size: "7",
    });
    expect(junk).toEqual({
      status: null,
      from: null,
      to: "2026-12-31",
      q: null,
      sort: "date",
      dir: "desc",
      page: 1,
      size: 50,
    });
  });

  it("keeps valid values, takes the first of a repeated parameter and cleans the search text", () => {
    expect(
      parseNoteListQuery({
        status: ["posted", "draft"],
        from: "2026-04-01",
        q: "  Mehta   Stores  ",
        sort: "total",
        dir: "asc",
        page: "3",
        size: "25",
      }),
    ).toEqual({
      status: "posted",
      from: "2026-04-01",
      to: null,
      q: "Mehta Stores",
      sort: "total",
      dir: "asc",
      page: 3,
      size: 25,
    });
    expect(parseNoteListQuery({ q: "x".repeat(300) }).q).toHaveLength(100);
    expect(parseNoteListQuery({ q: "bell\u0007" }).q).toBeNull();
    expect(noteListQuerySchema.safeParse(undefined).success).toBe(false);
  });

  it("never accepts a company, party or user from the query", () => {
    const parsed = parseNoteListQuery({ company: "x", companyId: "y", party: "z", user: "w" });
    expect(Object.keys(parsed).sort()).toEqual(["dir", "from", "page", "q", "size", "sort", "status", "to"]);
  });
});

describe("search text and dates", () => {
  it("escapes the LIKE wildcards so typed text is matched literally", () => {
    expect(escapeLike("50%_off!")).toBe("50!%!_off!!");
    expect(likePattern("a_b")).toBe("%a!_b%");
    expect(likePattern("")).toBeNull();
    expect(likePattern(null)).toBeNull();
  });

  it("checks real calendar dates in the database range", () => {
    for (const ok of ["2026-02-28", "2028-02-29", "2000-01-01", "2100-12-31"]) expect(isValidIsoDate(ok)).toBe(true);
    for (const bad of [
      "2026-02-29",
      "1999-12-31",
      "2101-01-01",
      "2026-13-01",
      "2026-00-10",
      "26-01-01",
      "",
      "2026-1-1",
    ]) {
      expect(isValidIsoDate(bad)).toBe(false);
    }
  });
});
