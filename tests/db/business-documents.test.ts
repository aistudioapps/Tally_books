/**
 * Quotations, sales orders and purchase orders (Phase 3c; docs/features/3c-quotations-and-orders.md). Real PostgreSQL, no mocks.
 * THE FRAME: these are business documents, not accounting entries. A document never posts, never changes stock and never reaches
 * a ledger or a report; it is not a tax invoice. The amounts are display only, worked out with the same exact arithmetic and the
 * same rounding choices as an invoice. NOT CA-verified: this proves the database does what the feature spec says, never that
 * those structural choices (numbering at issue, revise, convert) are the ones an accountant would pick.
 *   - created and changed ONLY through the six SECURITY DEFINER functions; the company comes from the verified context;
 *   - numbering QT- / SO- / PO- per company, kind and financial year from a counter of their own, never reused, never a voucher number;
 *   - a draft is editable; an issued document never changes in place (revise = a new linked draft); nothing is ever deleted;
 *   - the status moves only along the allowed paths; cancelling needs a reason of at least 10 characters;
 *   - converting creates an ordinary DRAFT invoice or bill through save_invoice_draft, once (again only if that draft was discarded).
 * The module layer (withTenant, the real Prisma client, error mapping) is tested in business-documents-module.test.ts.
 */
import { describe, expect, it } from "vitest";
import { SYSTEM_ROLE_NAMES, SYSTEM_ROLES, type SystemRoleName } from "../../src/lib/permissions";
import { GST_INVOICE_CASES } from "../support/gst-cases";
import { ROUNDING_CASES } from "../support/rounding-cases";
import { scenario, type Scenario } from "./support/db";
import {
  GSTIN,
  header as invoiceHeader,
  ITEM_TAX,
  PARTY,
  PARTY_GSTIN,
  POLICY,
  rateId,
  rateOrder,
  REGISTER,
  SAVE as SAVE_INVOICE,
  SET_RATE,
  taxRows as invoiceTaxRows,
  gstBooks,
  type GstBooks,
} from "./support/gst-books";

type Kind = "quotation" | "sales_order" | "purchase_order";

const SAVE = "SELECT app.save_business_document_draft($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10) AS id";
const DISCARD = "SELECT app.discard_business_document_draft($1)";
const ISSUE = "SELECT app.issue_business_document($1) AS n";
const SET_STATUS = "SELECT app.set_business_document_status($1,$2,$3)";
const REVISE = "SELECT app.revise_business_document($1) AS id";
const CONVERT = "SELECT app.convert_business_document($1,$2,$3) AS id";
const POST = "SELECT app.post_voucher($1) AS n";
const DISCARD_VOUCHER = "SELECT app.discard_voucher_draft($1)";
const ZEROS = "00000000-0000-4000-8000-000000000000";

const partyOf = (b: GstBooks, kind: Kind) => (kind === "purchase_order" ? b.supplier : b.customer);
const line = (description: string, quantity: string, rate: string, extra: Record<string, unknown> = {}) => ({
  description,
  quantity,
  rate,
  ...extra,
});

interface DocOptions {
  id?: string | null;
  kind?: Kind;
  party?: string | null;
  date?: string | null;
  validUntil?: string | null;
  delivery?: string | null;
  place?: string | null;
  notes?: string | null;
  lines?: unknown;
  key?: string | null;
}

function saveArgs(b: GstBooks, o: DocOptions): unknown[] {
  const kind = o.kind ?? "quotation";
  return [
    o.id ?? null,
    kind,
    o.party === undefined ? partyOf(b, kind) : o.party,
    o.date === undefined ? "2026-06-15" : o.date,
    o.validUntil ?? null,
    o.delivery ?? null,
    o.place ?? null,
    o.notes ?? null,
    JSON.stringify("lines" in o ? o.lines : [line("Goods", "1", "100.00")]),
    o.key ?? null,
  ];
}

async function draft(s: Scenario, b: GstBooks, o: DocOptions = {}): Promise<string> {
  return (await s.one<{ id: string }>(SAVE, saveArgs(b, o))).id;
}
const tryDraft = (s: Scenario, b: GstBooks, o: DocOptions = {}) => s.kg(SAVE, saveArgs(b, o));

async function issue(s: Scenario, id: string): Promise<string> {
  return (await s.one<{ n: string }>(ISSUE, [id])).n;
}
/** A draft that has been issued. */
async function issued(s: Scenario, b: GstBooks, o: DocOptions = {}): Promise<{ id: string; number: string }> {
  const id = await draft(s, b, o);
  return { id, number: await issue(s, id) };
}

/** An order that has been issued and confirmed (what an order needs before it converts). */
async function confirmed(s: Scenario, b: GstBooks, kind: Exclude<Kind, "quotation">, o: DocOptions = {}) {
  const d = await issued(s, b, { ...o, kind });
  await s.one(SET_STATUS, [d.id, "confirmed", null]);
  return d;
}

interface DocRow {
  kind: string;
  status: string;
  number: string | null;
  fy_id: string | null;
  date: string;
  valid_until: string | null;
  delivery_date: string | null;
  party_ledger_id: string;
  notes: string | null;
  subtotal: string;
  tax_total: string;
  round_off: string;
  total: string;
  gst_taxed: boolean;
  place_of_supply: string | null;
  company_gstin: string | null;
  company_state: string | null;
  party_gstin: string | null;
  party_state: string | null;
  tax_rounding: string | null;
  revises_id: string | null;
  converted_voucher_id: string | null;
  status_reason: string | null;
  discarded_at: string | null;
  issued_at: string | null;
}

const row = (s: Scenario, id: string) =>
  s.one<DocRow>(
    `SELECT kind, status, number, fy_id, document_date::text AS date, valid_until::text AS valid_until, delivery_date::text AS delivery_date,
            party_ledger_id, notes, subtotal::text AS subtotal, tax_total::text AS tax_total, round_off::text AS round_off, total::text AS total,
            gst_taxed, place_of_supply, company_gstin, company_state, party_gstin, party_state, tax_rounding, revises_id,
            converted_voucher_id, status_reason, discarded_at::text AS discarded_at, issued_at::text AS issued_at
       FROM app.business_documents WHERE id = $1`,
    [id],
  );

const lineRows = (s: Scenario, id: string) =>
  s.q<{
    line_no: number;
    description: string;
    quantity: string;
    rate: string;
    amount: string;
    item_id: string | null;
    tax_rate_percent: string | null;
    hsn_sac: string | null;
    cgst: string | null;
    sgst: string | null;
    igst: string | null;
  }>(
    `SELECT line_no, description, quantity::text AS quantity, rate::text AS rate, amount::text AS amount, item_id, tax_rate_percent::text AS tax_rate_percent,
            hsn_sac, cgst::text AS cgst, sgst::text AS sgst, igst::text AS igst
       FROM app.business_document_lines WHERE document_id = $1 ORDER BY line_no`,
    [id],
  );

async function taxRowsOf(s: Scenario, id: string): Promise<string[][]> {
  const rows = await s.q<{ rate: string; taxable: string; cgst: string; sgst: string; igst: string }>(
    `SELECT rate_percent::text AS rate, taxable::text AS taxable, cgst::text AS cgst, sgst::text AS sgst, igst::text AS igst
       FROM app.business_document_tax_lines WHERE document_id = $1 ORDER BY rate_percent`,
    [id],
  );
  return rows.map((r) => [r.rate, r.taxable, r.cgst, r.sgst, r.igst]);
}

const count = async (s: Scenario, table: string, where = "true", params: unknown[] = []) =>
  (await s.one<{ n: number }>(`SELECT count(*)::int AS n FROM app.${table} WHERE ${where}`, params)).n;

/** Row counts of tables the application role may not even read (stock layers), taken as the superuser; back to the owner after. */
async function countsAsAdmin(s: Scenario, b: GstBooks, tables: readonly string[]): Promise<number[]> {
  await s.admin();
  const out: number[] = [];
  for (const t of tables) out.push(await count(s, t, "company_id = $1", [b.company]));
  await backAs(s, b);
  return out;
}

/** The converted invoice is dated today; re-date its draft into the test's year so that posting does not depend on the clock. */
async function postable(s: Scenario, b: GstBooks, invoice: string): Promise<void> {
  await s.one(SAVE_INVOICE, [
    invoice,
    "sales",
    b.customer,
    "2026-06-15",
    null,
    null,
    null,
    JSON.stringify([{ description: "Goods", quantity: "1", rate: "100.00", ledger_id: b.sales }]),
    null,
    null,
  ]);
}

/** Direct SQL as the superuser WITH triggers on: what a person with database access would try; only the guards stop it. */
async function direct(s: Scenario, sql: string, params: unknown[] = []): Promise<string> {
  await s.admin({ triggers: true });
  return s.kg(sql, params);
}
const backAs = (s: Scenario, b: GstBooks) => s.as(b.user.id, b.company);

/** Quantity 1 at `amount` with an optional rate: the taxable value is exactly `amount` (as the shared GST cases assume). */
async function taxedDocLines(s: Scenario, b: GstBooks, lines: readonly { amount: string; rate: string | null }[]) {
  const out: Record<string, unknown>[] = [];
  for (const l of lines) {
    out.push(line("Goods", "1", l.amount, l.rate === null ? {} : { tax_rate_id: await rateId(s, b, l.rate) }));
  }
  return out;
}

describe("AC-1: saving a draft: exact amounts, the whole-rupee total, nothing numbered and nothing posted", () => {
  it("a draft has no number, no year and no issue date; its lines and amounts are exact (quantity x rate, three decimals of quantity)", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const id = await draft(s, b, {
        lines: [line("Widget", "2.5", "10.00"), line("Service", "1", "7.50")],
        validUntil: "2026-06-30",
        notes: "  Delivery in two weeks  ",
      });
      expect(await row(s, id)).toMatchObject({
        kind: "quotation",
        status: "draft",
        number: null,
        fy_id: null,
        issued_at: null,
        date: "2026-06-15",
        valid_until: "2026-06-30",
        delivery_date: null,
        notes: "Delivery in two weeks",
        subtotal: "32.50",
        tax_total: "0.00",
        round_off: "0.50",
        total: "33.00",
        gst_taxed: false,
        place_of_supply: null,
        tax_rounding: null,
        revises_id: null,
        converted_voucher_id: null,
      });
      expect(await lineRows(s, id)).toMatchObject([
        { line_no: 1, description: "Widget", quantity: "2.500", rate: "10.00", amount: "25.00" },
        { line_no: 2, description: "Service", quantity: "1.000", rate: "7.50", amount: "7.50" },
      ]);
      expect(await taxRowsOf(s, id)).toEqual([]);
    });
  });

  it.each(ROUNDING_CASES.filter((c) => c[1] !== "0.00"))(
    "CA-12 on a document: subtotal %s shows a total of %s and a round-off of %s, without a Round Off ledger",
    async (subtotal, total, roundOff) => {
      await scenario(async (s) => {
        const b = await gstBooks(s, { roundOffLedger: false });
        const id = await draft(s, b, { lines: [line("Goods", "1", subtotal)] });
        expect(await row(s, id)).toMatchObject({ subtotal, total, round_off: roundOff });
      });
    },
  );

  it("a total that rounds to zero is refused with a fixed token", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      expect(await tryDraft(s, b, { lines: [line("Tiny", "1", "0.30")] })).toBe("kg_document_total_zero");
      expect(await tryDraft(s, b, { lines: [line("Tiny", "1", "0.49")] })).toBe("kg_document_total_zero");
      expect(await tryDraft(s, b, { lines: [line("Tiny", "1", "0.50")] })).toBe("OK");
    });
  });

  it("every malformed input is refused with a fixed kg_ token, and nothing is written by the refusals", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const manyLines = Array.from({ length: 101 }, (_, i) => line(`Line ${i}`, "1", "1.00"));
      const cases: [string, DocOptions, string][] = [
        ["unknown kind", { kind: "invoice" as Kind }, "kg_invalid_document_kind"],
        ["no date", { date: null }, "kg_invalid_date"],
        ["a date before 2000", { date: "1999-12-31" }, "kg_invalid_date"],
        ["a date after 2100", { date: "2101-01-01" }, "kg_invalid_date"],
        ["valid-until before the date", { validUntil: "2026-06-14" }, "kg_invalid_valid_until"],
        ["valid-until on an order", { kind: "sales_order", validUntil: "2026-06-30" }, "kg_invalid_valid_until"],
        ["delivery date on a quotation", { delivery: "2026-06-30" }, "kg_invalid_delivery_date"],
        ["delivery before the date", { kind: "sales_order", delivery: "2026-06-14" }, "kg_invalid_delivery_date"],
        ["notes over 500 characters", { notes: "x".repeat(501) }, "kg_invalid_notes"],
        ["notes with a control character", { notes: "a\u0007b" }, "kg_invalid_notes"],
        ["an idempotency key that is too short", { key: "short" }, "kg_invalid_argument"],
        ["a state code that is not on the list", { place: "28" }, "kg_invalid_state"],
        ["lines that are not an array", { lines: {} }, "kg_invalid_document_lines"],
        ["no lines", { lines: [] }, "kg_invalid_document_lines"],
        ["101 lines", { lines: manyLines }, "kg_invalid_document_lines"],
        ["a line that is not an object", { lines: ["x"] }, "kg_invalid_document_lines"],
        ["a line without a description", { lines: [{ quantity: "1", rate: "1.00" }] }, "kg_invalid_line_description"],
        ["a blank description", { lines: [line("   ", "1", "1.00")] }, "kg_invalid_line_description"],
        [
          "a description over 200 characters",
          { lines: [line("d".repeat(201), "1", "1.00")] },
          "kg_invalid_line_description",
        ],
        ["a zero quantity", { lines: [line("G", "0", "1.00")] }, "kg_invalid_quantity"],
        ["a negative quantity", { lines: [line("G", "-1", "1.00")] }, "kg_invalid_quantity"],
        ["four decimals of quantity", { lines: [line("G", "1.2345", "1.00")] }, "kg_invalid_quantity"],
        [
          "a quantity that is a JSON number",
          { lines: [{ description: "G", quantity: 2, rate: "1.00" }] },
          "kg_invalid_quantity",
        ],
        ["a quantity that is text", { lines: [line("G", "abc", "1.00")] }, "kg_invalid_quantity"],
        ["a negative rate", { lines: [line("G", "1", "-1.00")] }, "kg_invalid_rate"],
        ["three decimals of rate", { lines: [line("G", "1", "1.234")] }, "kg_invalid_rate"],
        ["a rate that is a JSON number", { lines: [{ description: "G", quantity: "1", rate: 10 }] }, "kg_invalid_rate"],
        [
          "a line amount with more than two decimals (never rounded)",
          { lines: [line("G", "0.5", "33.33")] },
          "kg_line_amount_inexact",
        ],
        ["a zero line amount", { lines: [line("G", "1", "0.00")] }, "kg_line_amount_zero"],
        ["an amount beyond the column", { lines: [line("G", "999999999999", "99999999.99")] }, "kg_invalid_amount"],
        ["no party", { party: null }, "kg_invalid_party"],
        ["an unknown party", { party: ZEROS }, "kg_not_found"],
        ["an unknown item", { lines: [line("G", "1", "1.00", { item_id: ZEROS })] }, "kg_not_found"],
        [
          "an item id that is not a uuid",
          { lines: [line("G", "1", "1.00", { item_id: "not-a-uuid" })] },
          "kg_invalid_document_lines",
        ],
        [
          "an item id that is a number",
          { lines: [line("G", "1", "1.00", { item_id: 7 })] },
          "kg_invalid_document_lines",
        ],
        [
          "a tax rate id that is not a uuid",
          { lines: [line("G", "1", "1.00", { tax_rate_id: "nope" })] },
          "kg_invalid_document_lines",
        ],
        ["an HSN/SAC with the wrong length", { lines: [line("G", "1", "1.00", { hsn_sac: "123" })] }, "kg_invalid_hsn"],
        ["an HSN/SAC that is a number", { lines: [line("G", "1", "1.00", { hsn_sac: 1234 })] }, "kg_invalid_hsn"],
      ];
      for (const [name, o, token] of cases) expect(await tryDraft(s, b, o), name).toBe(token);
      expect(await count(s, "business_documents")).toBe(0);
      expect(await count(s, "business_document_lines")).toBe(0);
      // the same inputs, valid, are accepted: a few boundaries
      expect(await tryDraft(s, b, { lines: Array.from({ length: 100 }, (_, i) => line(`L${i}`, "1", "1.00")) })).toBe(
        "OK",
      );
      expect(await tryDraft(s, b, { notes: "n".repeat(500), lines: [line("d".repeat(200), "1", "1.00")] })).toBe("OK");
      expect(await tryDraft(s, b, { validUntil: "2026-06-15" })).toBe("OK"); // the same day is allowed
      expect(await tryDraft(s, b, { kind: "sales_order", delivery: "2026-06-15" })).toBe("OK");
      expect(await tryDraft(s, b, { lines: [line("G", "0.001", "1000.00")] })).toBe("OK"); // exactly 1.00
    });
  });

  it("the party is a customer (quotation, sales order) or a supplier (purchase order): the other kind, a plain ledger, an inactive one and another company's are refused", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      for (const kind of ["quotation", "sales_order"] as const) {
        expect(await tryDraft(s, b, { kind, party: b.supplier }), kind).toBe("kg_document_party_kind");
        expect(await tryDraft(s, b, { kind, party: b.sales }), kind).toBe("kg_document_party_kind"); // a plain ledger
        expect(await tryDraft(s, b, { kind }), kind).toBe("OK");
      }
      expect(await tryDraft(s, b, { kind: "purchase_order", party: b.customer })).toBe("kg_document_party_kind");
      expect(await tryDraft(s, b, { kind: "purchase_order", party: b.sales })).toBe("kg_document_party_kind");
      expect(await tryDraft(s, b, { kind: "purchase_order" })).toBe("OK");
      await s.one("SELECT app.set_ledger_active($1,false)", [b.customer]);
      expect(await tryDraft(s, b)).toBe("kg_ledger_inactive");
      const other = await gstBooks(s);
      await backAs(s, b);
      expect(await tryDraft(s, b, { party: other.customer })).toBe("kg_not_found"); // another company's ledger
    });
  });

  it("a repeated submission with the same key returns the same document; the same key for another kind is a conflict; a company id in a line is ignored", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const other = await gstBooks(s);
      await backAs(s, b);
      const first = await draft(s, b, { key: "key-0000-aaaa" });
      expect(await draft(s, b, { key: "key-0000-aaaa" })).toBe(first);
      expect(await draft(s, b, { key: "key-0000-aaaa", lines: [line("Different", "1", "5.00")] })).toBe(first); // returns the first, never a second
      expect(await count(s, "business_documents")).toBe(1);
      expect(await tryDraft(s, b, { key: "key-0000-aaaa", kind: "sales_order" })).toBe("kg_conflict");
      const second = await draft(s, b, { key: "key-0000-bbbb" });
      expect(second).not.toBe(first);
      // a forged company id inside a line is just an unknown field: the rows belong to the verified company
      const withForged = await draft(s, b, { lines: [line("Forged", "1", "1.00", { company_id: other.company })] });
      expect(
        await s.one("SELECT company_id FROM app.business_document_lines WHERE document_id = $1", [withForged]),
      ).toEqual({
        company_id: b.company,
      });
    });
  });

  it("editing a draft replaces its header and lines (the id stays); another kind, an unknown id and another company's draft are refused", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const id = await draft(s, b, {
        lines: [line("One", "1", "10.00"), line("Two", "1", "20.00"), line("Three", "1", "30.00")],
      });
      const again = await draft(s, b, {
        id,
        date: "2026-07-01",
        notes: "Changed",
        lines: [line("Only", "3", "5.00")],
      });
      expect(again).toBe(id);
      expect(await row(s, id)).toMatchObject({
        status: "draft",
        date: "2026-07-01",
        notes: "Changed",
        subtotal: "15.00",
        total: "15.00",
      });
      expect(await lineRows(s, id)).toMatchObject([
        { line_no: 1, description: "Only", quantity: "3.000", amount: "15.00" },
      ]);
      expect(await count(s, "business_documents")).toBe(1);
      expect(await tryDraft(s, b, { id, kind: "sales_order" })).toBe("kg_immutable"); // the kind never changes
      expect(await tryDraft(s, b, { id: ZEROS })).toBe("kg_not_found");
      // a refused edit leaves the draft exactly as it was
      expect(await tryDraft(s, b, { id, lines: [line("Bad", "0.5", "33.33")] })).toBe("kg_line_amount_inexact");
      expect(await lineRows(s, id)).toMatchObject([{ description: "Only" }]);
      const other = await gstBooks(s);
      expect(await tryDraft(s, other, { id })).toBe("kg_not_found"); // the draft of company X is invisible to company Y
    });
  });
});

describe("AC-2: GST is shown exactly as an invoice shows it (display only), and needs no GST ledgers", () => {
  const runs = GST_INVOICE_CASES.flatMap((c) =>
    (["quotation", "purchase_order"] as const).map((kind) => [kind, c.name, c] as const),
  );
  it.each(runs)("%s: %s", async (kind, _name, c) => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      await s.one(POLICY, [b.company, "tax_rounding", c.rounding]);
      if (c.interstate) await s.one(PARTY, [partyOf(b, kind), PARTY_GSTIN, "29"]);
      const lines = await taxedDocLines(s, b, c.lines);
      const id = await draft(s, b, { kind, lines });
      expect(await row(s, id)).toMatchObject({
        subtotal: c.subtotal,
        tax_total: c.tax,
        round_off: c.roundOff,
        total: c.total,
        gst_taxed: true,
        place_of_supply: c.interstate ? "29" : "27",
        company_gstin: GSTIN,
        company_state: "27",
        party_gstin: c.interstate ? PARTY_GSTIN : null,
        party_state: c.interstate ? "29" : null,
        tax_rounding: c.rounding,
      });
      expect(await taxRowsOf(s, id)).toEqual(rateOrder(c.rows));
      const own = await lineRows(s, id);
      if (c.rounding === "per_tax_line") {
        expect(own.every((l) => (l.tax_rate_percent === null) === (l.cgst === null))).toBe(true);
      } else {
        expect(own.every((l) => l.cgst === null && l.sgst === null && l.igst === null)).toBe(true);
      }
      // the same lines on a real invoice give the very same figures (the document is the invoice's arithmetic, never posted)
      const invoiceLines = lines.map((l) => ({ ...l, ledger_id: kind === "purchase_order" ? b.purchases : b.sales }));
      const invoice = (
        await s.one<{ id: string }>(SAVE_INVOICE, [
          null,
          kind === "purchase_order" ? "purchase" : "sales",
          partyOf(b, kind),
          "2026-06-15",
          null,
          null,
          null,
          JSON.stringify(invoiceLines),
          null,
          null,
        ])
      ).id;
      const inv = await invoiceHeader(s, invoice);
      expect({ subtotal: inv.subtotal, tax_total: inv.tax_total, round_off: inv.round_off, total: inv.total }).toEqual({
        subtotal: c.subtotal,
        tax_total: c.tax,
        round_off: c.roundOff,
        total: c.total,
      });
      expect(await invoiceTaxRows(s, invoice)).toEqual(await taxRowsOf(s, id));
    });
  });

  it("a taxed document needs only a regular company with a GSTIN: no GST ledgers, no Round Off ledger", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s, { gstLedgers: false, roundOffLedger: false });
      const id = await draft(s, b, { lines: await taxedDocLines(s, b, [{ amount: "66.66", rate: "18" }]) });
      expect(await row(s, id)).toMatchObject({
        gst_taxed: true,
        tax_total: "12.00",
        total: "79.00",
        round_off: "0.34",
      });
      expect(await count(s, "gst_settings")).toBe(0);
    });
  });

  it.each([
    ["no registration recorded", "none"],
    ["unregistered", "unregistered"],
    ["composition", "composition"],
    ["regular but without a GSTIN", "regular-no-gstin"],
  ] as const)(
    "%s: a line with a rate is refused, and the same document without one is the plain document",
    async (_label, registration) => {
      await scenario(async (s) => {
        const b = await gstBooks(s, { registration });
        const taxed = await taxedDocLines(s, b, [{ amount: "100.00", rate: "18" }]);
        expect(await tryDraft(s, b, { lines: taxed })).toBe("kg_gst_not_registered");
        expect(await tryDraft(s, b, { kind: "purchase_order", lines: taxed })).toBe("kg_gst_not_registered");
        expect(await count(s, "business_documents")).toBe(0);
        const plain = await draft(s, b, { lines: await taxedDocLines(s, b, [{ amount: "100.00", rate: null }]) });
        expect(await row(s, plain)).toMatchObject({ gst_taxed: false, tax_total: "0.00", total: "100.00" });
      });
    },
  );

  it("refuses an inactive tax rate and another company's rate; honours the place of supply", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const r18 = await rateId(s, b, "18");
      const lines = await taxedDocLines(s, b, [{ amount: "100.00", rate: "18" }]);
      await s.one(SET_RATE, [r18, "Rate 18", false]);
      expect(await tryDraft(s, b, { lines })).toBe("kg_tax_rate_inactive");
      await s.one(SET_RATE, [r18, "Rate 18", true]);
      expect(await tryDraft(s, b, { lines })).toBe("OK");
      const other = await gstBooks(s);
      const foreign = await rateId(s, other, "12");
      await backAs(s, b);
      expect(await tryDraft(s, b, { lines: [line("G", "1", "100.00", { tax_rate_id: foreign })] })).toBe(
        "kg_not_found",
      );
      // place of supply outside the company's state: IGST at the full rate
      const id = await draft(s, b, { lines, place: "29" });
      expect(await row(s, id)).toMatchObject({ place_of_supply: "29", tax_total: "18.00" });
      expect(await taxRowsOf(s, id)).toEqual([["18.000", "100.00", "0.00", "0.00", "18.00"]]);
    });
  });

  it("the GST figures are a snapshot: a later change of registration, party GSTIN or policy never alters a saved document", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const id = await draft(s, b, { lines: await taxedDocLines(s, b, [{ amount: "100.00", rate: "18" }]) });
      const before = { header: await row(s, id), tax: await taxRowsOf(s, id), lines: await lineRows(s, id) };
      await s.one(REGISTER, ["regular", "29AAAAA0000A1Z5", "29"]);
      await s.one(PARTY, [b.customer, PARTY_GSTIN, "29"]);
      await s.one(POLICY, [b.company, "tax_rounding", "per_tax_line"]);
      expect({ header: await row(s, id), tax: await taxRowsOf(s, id), lines: await lineRows(s, id) }).toEqual(before);
      expect(before.header).toMatchObject({ company_gstin: GSTIN, company_state: "27", place_of_supply: "27" });
    });
  });

  it("an item line needs no stock ledgers and checks no stock; the item's HSN/SAC is copied, and an explicit one wins; an inactive item is refused", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const r18 = await rateId(s, b, "18");
      const item = (await s.one<{ id: string }>("SELECT app.create_item('Widget','W-1','pcs','200.00','100.00') AS id"))
        .id;
      await s.one(ITEM_TAX, [item, "6109", r18]);
      const id = await draft(s, b, {
        lines: [
          line("Widget", "1000", "200.00", { item_id: item }),
          line("Other", "1", "5.00", { item_id: item, hsn_sac: "9999" }),
        ],
      });
      expect(await lineRows(s, id)).toMatchObject([
        { item_id: item, hsn_sac: "6109", quantity: "1000.000", amount: "200000.00" },
        { item_id: item, hsn_sac: "9999" },
      ]);
      expect(await count(s, "stock_movements")).toBe(0);
      expect(await count(s, "stock_positions")).toBe(0); // a quotation for 1000 units checks and reserves nothing
      await s.one("SELECT app.set_item_active($1,false)", [item]);
      expect(await tryDraft(s, b, { lines: [line("Widget", "1", "5.00", { item_id: item })] })).toBe(
        "kg_item_inactive",
      );
    });
  });
});

describe("AC-3: numbering QT- / SO- / PO-: a counter of its own, per company, kind and financial year, never reused", () => {
  it("each kind counts on its own, from 1, in the order of issue (not of creation)", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const a = await draft(s, b);
      const second = await draft(s, b);
      expect(await issue(s, second)).toBe("QT-1"); // issued first, numbered first
      expect(await issue(s, a)).toBe("QT-2");
      expect((await issued(s, b, { kind: "sales_order" })).number).toBe("SO-1");
      expect((await issued(s, b, { kind: "purchase_order" })).number).toBe("PO-1");
      expect((await issued(s, b)).number).toBe("QT-3");
      expect((await issued(s, b, { kind: "sales_order" })).number).toBe("SO-2");
      expect(await row(s, second)).toMatchObject({ status: "issued", number: "QT-1" });
    });
  });

  it("issuing twice returns the same number and burns none; the year is the one containing the document date", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const id = await draft(s, b);
      expect(await issue(s, id)).toBe("QT-1");
      expect(await issue(s, id)).toBe("QT-1");
      expect((await issued(s, b)).number).toBe("QT-2");
      const fy = await s.one<{ id: string }>("SELECT id FROM app.financial_years WHERE company_id = $1", [b.company]);
      expect((await row(s, id)).fy_id).toBe(fy.id);
      expect((await row(s, id)).issued_at).not.toBeNull();
    });
  });

  it("a new financial year starts again at 1; the earlier year keeps counting on its own", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      await s.one("SELECT app.create_financial_year('2027-28','2027-04-01','2028-03-31') AS id");
      expect((await issued(s, b, { date: "2026-06-15" })).number).toBe("QT-1");
      expect((await issued(s, b, { date: "2027-05-01" })).number).toBe("QT-1"); // the second year
      expect((await issued(s, b, { date: "2026-07-01" })).number).toBe("QT-2");
      expect((await issued(s, b, { date: "2027-05-02" })).number).toBe("QT-2");
      const rows = await s.q<{ number: string; fy: string }>(
        "SELECT number, f.label AS fy FROM app.business_documents d JOIN app.financial_years f ON f.id = d.fy_id ORDER BY f.label, number",
      );
      expect(rows).toEqual([
        { number: "QT-1", fy: "2026-27" },
        { number: "QT-2", fy: "2026-27" },
        { number: "QT-1", fy: "2027-28" },
        { number: "QT-2", fy: "2027-28" },
      ]);
    });
  });

  it("a failed issue burns no number: no financial year for the date, an inactive party", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const noYear = await draft(s, b, { date: "2030-01-01" });
      expect(await s.kg(ISSUE, [noYear])).toBe("kg_no_financial_year");
      const inactive = await draft(s, b);
      await s.one("SELECT app.set_ledger_active($1,false)", [b.customer]);
      expect(await s.kg(ISSUE, [inactive])).toBe("kg_ledger_inactive");
      await s.one("SELECT app.set_ledger_active($1,true)", [b.customer]);
      expect(await issue(s, inactive)).toBe("QT-1");
      expect(await row(s, noYear)).toMatchObject({ status: "draft", number: null });
    });
  });

  it("a locked year does not stop a document (it posts nothing)", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const id = await draft(s, b);
      const fy = await s.one<{ id: string }>("SELECT id FROM app.financial_years WHERE company_id = $1", [b.company]);
      await s.one("SELECT app.set_financial_year_status($1,'locked',NULL)", [fy.id]);
      expect(await issue(s, id)).toBe("QT-1");
    });
  });

  it("a number is never reused: not after rejecting, cancelling, superseding, converting, nor by a discarded draft", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const q1 = await issued(s, b);
      await s.one(SET_STATUS, [q1.id, "rejected", "Too expensive"]);
      const dropped = await draft(s, b);
      await s.one(DISCARD, [dropped]);
      const o1 = await confirmed(s, b, "sales_order");
      await s.one(SET_STATUS, [o1.id, "cancelled", "Customer changed their mind"]);
      expect((await issued(s, b)).number).toBe("QT-2");
      expect((await issued(s, b, { kind: "sales_order" })).number).toBe("SO-2");
      const revision = await s.one<{ id: string }>(REVISE, [q1.id]);
      expect(await issue(s, revision.id)).toBe("QT-3");
      expect(await row(s, q1.id)).toMatchObject({ status: "superseded", number: "QT-1" }); // keeps its own number
      expect(await row(s, dropped)).toMatchObject({ status: "discarded", number: null });
    });
  });

  it("the counter is independent of voucher numbers: documents consume none and posting an invoice consumes no document number", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      expect((await issued(s, b)).number).toBe("QT-1");
      expect(await count(s, "voucher_sequences")).toBe(0);
      expect(await count(s, "vouchers")).toBe(0);
      const q2 = await issued(s, b);
      const invoice = (await s.one<{ id: string }>(CONVERT, [q2.id, b.sales, null])).id;
      await postable(s, b, invoice);
      expect((await s.one<{ n: string }>(POST, [invoice])).n).toBe("1"); // the first VOUCHER number
      expect((await issued(s, b)).number).toBe("QT-3");
      expect(await s.one("SELECT last_number::text AS n FROM app.voucher_sequences")).toEqual({ n: "1" });
    });
  });

  it("the counter can only go up by one, whoever runs the statement; its rows are never deleted", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      await issued(s, b);
      await issued(s, b);
      expect(await direct(s, "UPDATE app.business_document_sequences SET last_number = last_number + 2")).toBe(
        "kg_number_never_reused",
      );
      expect(await direct(s, "UPDATE app.business_document_sequences SET last_number = last_number - 1")).toBe(
        "kg_number_never_reused",
      );
      expect(await direct(s, "UPDATE app.business_document_sequences SET last_number = last_number")).toBe(
        "kg_number_never_reused",
      );
      expect(await direct(s, "UPDATE app.business_document_sequences SET kind = 'sales_order'")).toBe(
        "kg_number_never_reused",
      );
      expect(await direct(s, "DELETE FROM app.business_document_sequences")).toBe("kg_no_delete");
      expect(await direct(s, "TRUNCATE app.business_document_sequences")).toBe("kg_no_delete");
      expect(await direct(s, "UPDATE app.business_document_sequences SET last_number = last_number + 1")).toBe("OK");
    });
  });

  it("two documents of the same kind never share a number in a year, even by direct SQL", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const one = await issued(s, b);
      const two = await issued(s, b);
      expect(one.number).not.toBe(two.number);
      expect(await direct(s, "UPDATE app.business_documents SET number = 'QT-1' WHERE number = 'QT-2'")).toBe(
        "kg_document_status",
      );
      await s.admin(); // triggers off: only the unique index is left to stop it
      expect(await s.kg("UPDATE app.business_documents SET number = 'QT-1' WHERE number = 'QT-2'")).toBe("23505");
    });
  });
});

describe("AC-4: immutability: a draft is editable, an issued document never changes in place, nothing is deleted", () => {
  it("after issuing, every content change is refused: header, lines and tax lines (direct SQL included)", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const d = await issued(s, b, { lines: await taxedDocLines(s, b, [{ amount: "100.00", rate: "18" }]) });
      // an issued header may only take a step along the lifecycle (kg_document_status when the status stays where it is, and a
      // step may change only the lifecycle columns); its lines and tax lines are refused outright
      for (const sql of [
        "UPDATE app.business_documents SET notes = 'x' WHERE id = $1",
        "UPDATE app.business_documents SET total = 999, subtotal = 999 WHERE id = $1",
        "UPDATE app.business_documents SET document_date = '2026-07-01' WHERE id = $1",
        "UPDATE app.business_documents SET party_ledger_id = gen_random_uuid() WHERE id = $1",
        "UPDATE app.business_documents SET number = 'QT-9' WHERE id = $1",
        "UPDATE app.business_documents SET valid_until = '2099-01-01' WHERE id = $1",
      ]) {
        expect(await direct(s, sql, [d.id]), sql).toBe("kg_document_status");
      }
      expect(
        await direct(
          s,
          "UPDATE app.business_documents SET status = 'rejected', total = 999, subtotal = 999 WHERE id = $1",
          [d.id],
        ),
      ).toBe("kg_document_immutable"); // a legal step that also changes the content
      expect(
        await direct(s, "UPDATE app.business_documents SET status = 'rejected', notes = 'edited' WHERE id = $1", [
          d.id,
        ]),
      ).toBe("kg_document_immutable");
      for (const sql of [
        "INSERT INTO app.business_document_lines (document_id, line_no, company_id, description, quantity, rate, amount) SELECT id, 9, company_id, 'x', 1, 1, 1 FROM app.business_documents WHERE id = $1",
        "DELETE FROM app.business_document_lines WHERE document_id = $1",
        "UPDATE app.business_document_lines SET description = 'x' WHERE document_id = $1",
        "DELETE FROM app.business_document_tax_lines WHERE document_id = $1",
        "UPDATE app.business_document_tax_lines SET taxable = 5 WHERE document_id = $1",
      ]) {
        expect(await direct(s, sql, [d.id]), sql).toBe("kg_document_immutable");
      }
      // the function that edits a draft refuses an issued one as well
      await backAs(s, b);
      expect(await s.kg(SAVE, saveArgs(b, { id: d.id }))).toBe("kg_document_immutable");
    });
  });

  it("the identity of a document never changes, a draft's lines are never changed in place, and nothing is deleted or truncated", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const id = await draft(s, b);
      for (const sql of [
        "UPDATE app.business_documents SET kind = 'sales_order' WHERE id = $1",
        "UPDATE app.business_documents SET company_id = gen_random_uuid() WHERE id = $1",
        "UPDATE app.business_documents SET id = gen_random_uuid() WHERE id = $1",
        "UPDATE app.business_documents SET created_at = now() - interval '1 day' WHERE id = $1",
        "UPDATE app.business_documents SET idempotency_key = 'abcdefgh' WHERE id = $1",
        "UPDATE app.business_documents SET revises_id = id WHERE id = $1",
      ]) {
        expect(["kg_immutable", "23514"], sql).toContain(await direct(s, sql, [id]));
      }
      expect(
        await direct(s, "UPDATE app.business_document_lines SET description = 'x' WHERE document_id = $1", [id]),
      ).toBe("kg_immutable");
      expect(await direct(s, "DELETE FROM app.business_documents WHERE id = $1", [id])).toBe("kg_no_delete");
      // truncating the header table is refused either by its own trigger or, first, because the lines reference it
      expect(["kg_no_delete", "0A000"]).toContain(await direct(s, "TRUNCATE app.business_documents"));
      expect(await direct(s, "TRUNCATE app.business_document_lines")).toBe("kg_no_delete");
      expect(await direct(s, "TRUNCATE app.business_document_tax_lines")).toBe("kg_no_delete");
      // a status that skips the allowed path, or a number on a draft, is refused by the table itself
      expect(await direct(s, "UPDATE app.business_documents SET status = 'accepted' WHERE id = $1", [id])).toBe(
        "kg_document_status",
      );
      expect(await direct(s, "UPDATE app.business_documents SET status = 'issued' WHERE id = $1", [id])).toBe("23514"); // no number, year or issuing
      expect(await direct(s, "UPDATE app.business_documents SET number = 'QT-1' WHERE id = $1", [id])).toBe("23514");
      expect(await direct(s, "UPDATE app.business_documents SET status = 'discarded' WHERE id = $1", [id])).toBe(
        "23514",
      ); // not who and when
    });
  });

  it("a discarded document is final: it stays, with who and when; it cannot be edited, issued, revised or brought back", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const id = await draft(s, b);
      await s.one(DISCARD, [id]);
      await s.one(DISCARD, [id]); // twice is harmless
      expect(await row(s, id)).toMatchObject({ status: "discarded", number: null });
      expect((await row(s, id)).discarded_at).not.toBeNull();
      expect(await s.kg(SAVE, saveArgs(b, { id }))).toBe("kg_document_immutable");
      expect(await s.kg(ISSUE, [id])).toBe("kg_document_status");
      expect(await s.kg(REVISE, [id])).toBe("kg_document_status");
      expect(await s.kg(SET_STATUS, [id, "accepted", null])).toBe("kg_document_status");
      expect(await s.kg(CONVERT, [id, b.sales, null])).toBe("kg_document_status");
      expect(
        await direct(
          s,
          "UPDATE app.business_documents SET status = 'draft', discarded_at = NULL, discarded_by = NULL WHERE id = $1",
          [id],
        ),
      ).toBe("kg_document_immutable");
      expect(await count(s, "business_documents", "company_id = $1", [b.company])).toBe(1); // nothing was deleted (this company only: the direct UPDATE above ran as the table owner, who sees every company)
    });
  });

  it("an issued document cannot be discarded; a draft can", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const d = await issued(s, b);
      expect(await s.kg(DISCARD, [d.id])).toBe("kg_document_status");
      expect(await s.kg(DISCARD, [ZEROS])).toBe("kg_not_found");
      expect(await row(s, d.id)).toMatchObject({ status: "issued" });
    });
  });
});

describe("AC-5: the lifecycle of a quotation and of an order", () => {
  it("a quotation: issued, then accepted, rejected (with a reason) or expired (only after its valid-until date); each ends the choice", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const accept = await issued(s, b);
      await s.one(SET_STATUS, [accept.id, "accepted", "  Agreed by phone  "]);
      expect(await row(s, accept.id)).toMatchObject({ status: "accepted", status_reason: "Agreed by phone" });
      await s.one(SET_STATUS, [accept.id, "accepted", null]); // asking for the status it already has changes nothing
      expect((await row(s, accept.id)).status_reason).toBe("Agreed by phone");
      expect(await s.kg(SET_STATUS, [accept.id, "rejected", null])).toBe("kg_document_status");
      expect(await s.kg(SET_STATUS, [accept.id, "expired", null])).toBe("kg_document_status");

      const reject = await issued(s, b);
      await s.one(SET_STATUS, [reject.id, "rejected", "Went with another supplier"]);
      expect(await row(s, reject.id)).toMatchObject({
        status: "rejected",
        status_reason: "Went with another supplier",
      });
      expect(await s.kg(SET_STATUS, [reject.id, "accepted", null])).toBe("kg_document_status");

      const lapsed = await issued(s, b, { validUntil: "2026-06-20" }); // long past
      await s.one(SET_STATUS, [lapsed.id, "expired", null]);
      expect(await row(s, lapsed.id)).toMatchObject({ status: "expired" });
    });
  });

  it("a quotation expires only when it has a valid-until date that has passed", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const noDate = await issued(s, b);
      const future = await issued(s, b, { validUntil: "2099-12-31" });
      expect(await s.kg(SET_STATUS, [noDate.id, "expired", null])).toBe("kg_document_not_expired");
      expect(await s.kg(SET_STATUS, [future.id, "expired", null])).toBe("kg_document_not_expired");
      expect(await row(s, future.id)).toMatchObject({ status: "issued" });
    });
  });

  it("an order: issued, then confirmed, then cancelled with a reason of at least 10 characters; an issued order can be cancelled directly", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      for (const kind of ["sales_order", "purchase_order"] as const) {
        const d = await issued(s, b, { kind });
        expect(await s.kg(SET_STATUS, [d.id, "cancelled", null]), kind).toBe("kg_document_reason_required");
        expect(await s.kg(SET_STATUS, [d.id, "cancelled", "too short"]), kind).toBe("kg_document_reason_required"); // 9 characters
        expect(await s.kg(SET_STATUS, [d.id, "cancelled", "         short       "]), kind).toBe(
          "kg_document_reason_required",
        ); // trimmed first
        await s.one(SET_STATUS, [d.id, "confirmed", null]);
        expect(await row(s, d.id), kind).toMatchObject({ status: "confirmed" });
        await s.one(SET_STATUS, [d.id, "cancelled", "Customer withdrew."]); // 18 characters
        expect(await row(s, d.id), kind).toMatchObject({ status: "cancelled", status_reason: "Customer withdrew." });
        expect(await s.kg(SET_STATUS, [d.id, "confirmed", null]), kind).toBe("kg_document_status"); // cancelled is final
        const plain = await issued(s, b, { kind });
        await s.one(SET_STATUS, [plain.id, "cancelled", "Ten chars!!"]);
        expect(await row(s, plain.id), kind).toMatchObject({ status: "cancelled" });
      }
    });
  });

  it("each kind has its own statuses: a quotation is not confirmed, an order is not accepted; an unknown status, a draft and a long reason are refused", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const q = await issued(s, b);
      const o = await issued(s, b, { kind: "sales_order" });
      for (const status of ["confirmed", "cancelled"])
        expect(await s.kg(SET_STATUS, [q.id, status, "A sufficient reason"]), status).toBe("kg_document_status");
      for (const status of ["accepted", "rejected", "expired"])
        expect(await s.kg(SET_STATUS, [o.id, status, null]), status).toBe("kg_document_status");
      for (const status of ["converted", "issued", "draft", "superseded", "discarded", "bogus", ""]) {
        expect(await s.kg(SET_STATUS, [q.id, status, null]), status).toBe("kg_invalid_status");
      }
      expect(await s.kg(SET_STATUS, [null, "accepted", null])).toBe("kg_not_found");
      expect(await s.kg(SET_STATUS, [q.id, "rejected", "r".repeat(501)])).toBe("kg_invalid_reason");
      expect(await s.kg(SET_STATUS, [q.id, "rejected", "bad\u0007reason"])).toBe("kg_invalid_reason");
      const d = await draft(s, b);
      expect(await s.kg(SET_STATUS, [d, "accepted", null])).toBe("kg_document_status"); // a draft has to be issued first
      expect(await s.kg(SET_STATUS, [ZEROS, "accepted", null])).toBe("kg_not_found");
    });
  });

  it("the table itself allows only the paths of the lifecycle, however the status is changed", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const q = await issued(s, b);
      expect(await direct(s, "UPDATE app.business_documents SET status = 'confirmed' WHERE id = $1", [q.id])).toBe(
        "23514",
      ); // an order's status on a quotation
      expect(await direct(s, "UPDATE app.business_documents SET status = 'draft' WHERE id = $1", [q.id])).toBe(
        "kg_document_status",
      );
      await backAs(s, b);
      await s.one(SET_STATUS, [q.id, "rejected", null]);
      expect(await direct(s, "UPDATE app.business_documents SET status = 'accepted' WHERE id = $1", [q.id])).toBe(
        "kg_document_status",
      );
      expect(await direct(s, "UPDATE app.business_documents SET status = 'issued' WHERE id = $1", [q.id])).toBe(
        "kg_document_status",
      );
    });
  });
});

describe("AC-6: revising: a new linked draft; the earlier document is kept and is superseded only when the revision is issued", () => {
  it("copies the header, lines and tax lines as they are; the original is untouched until the revision is issued", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const original = await issued(s, b, {
        validUntil: "2026-07-31",
        notes: "Original terms",
        lines: [
          ...(await taxedDocLines(s, b, [
            { amount: "100.00", rate: "18" },
            { amount: "50.00", rate: "5" },
          ])),
          line("Plain", "2", "7.00"),
        ],
      });
      const rev = (await s.one<{ id: string }>(REVISE, [original.id])).id;
      const head = await row(s, rev);
      expect(head).toMatchObject({
        kind: "quotation",
        status: "draft",
        number: null,
        fy_id: null,
        issued_at: null,
        valid_until: "2026-07-31",
        notes: "Original terms",
        revises_id: original.id,
        gst_taxed: true,
      });
      const base = await row(s, original.id);
      for (const key of [
        "subtotal",
        "tax_total",
        "round_off",
        "total",
        "date",
        "party_ledger_id",
        "place_of_supply",
        "tax_rounding",
      ] as const) {
        expect(head[key], key).toEqual(base[key]);
      }
      expect(await lineRows(s, rev)).toEqual(await lineRows(s, original.id));
      expect(await taxRowsOf(s, rev)).toEqual(await taxRowsOf(s, original.id));
      expect(await row(s, original.id)).toMatchObject({ status: "issued", number: original.number }); // not superseded yet
    });
  });

  it("issuing the revision gives it the next number and supersedes the earlier one, which keeps its number, lines and amounts", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const original = await issued(s, b, { lines: [line("Goods", "2", "50.00")] });
      const originalLines = await lineRows(s, original.id);
      const rev = (await s.one<{ id: string }>(REVISE, [original.id])).id;
      await draft(s, b, { id: rev, lines: [line("Goods", "3", "50.00")], notes: "New price" }); // edit the revision
      expect(await issue(s, rev)).toBe("QT-2");
      expect(await row(s, original.id)).toMatchObject({ status: "superseded", number: "QT-1", total: "100.00" });
      expect(await lineRows(s, original.id)).toEqual(originalLines);
      expect(await row(s, rev)).toMatchObject({
        status: "issued",
        number: "QT-2",
        total: "150.00",
        revises_id: original.id,
      });
      // a chain: revise the revision
      const third = (await s.one<{ id: string }>(REVISE, [rev])).id;
      expect(await issue(s, third)).toBe("QT-3");
      expect(await row(s, rev)).toMatchObject({ status: "superseded" });
    });
  });

  it("a document has one live revision at a time; discarding the revision leaves the original issued and revisable again", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const original = await issued(s, b);
      const rev = (await s.one<{ id: string }>(REVISE, [original.id])).id;
      expect(await s.kg(REVISE, [original.id])).toBe("kg_revision_exists");
      await s.one(DISCARD, [rev]);
      expect(await row(s, original.id)).toMatchObject({ status: "issued" });
      const again = (await s.one<{ id: string }>(REVISE, [original.id])).id;
      expect(again).not.toBe(rev);
      expect(await count(s, "business_documents", "revises_id = $1 AND status <> 'discarded'", [original.id])).toBe(1);
    });
  });

  it("every settled state can be revised; a draft, a cancelled, a converted, a superseded and a discarded document cannot", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const accepted = await issued(s, b);
      await s.one(SET_STATUS, [accepted.id, "accepted", null]);
      const rejected = await issued(s, b);
      await s.one(SET_STATUS, [rejected.id, "rejected", null]);
      const expired = await issued(s, b, { validUntil: "2026-06-20" });
      await s.one(SET_STATUS, [expired.id, "expired", null]);
      const order = await confirmed(s, b, "sales_order");
      for (const d of [accepted, rejected, expired, order]) {
        expect(await s.kg(REVISE, [d.id])).toBe("OK");
      }
      const cancelled = await confirmed(s, b, "purchase_order");
      await s.one(SET_STATUS, [cancelled.id, "cancelled", "Supplier cannot deliver"]);
      const toConvert = await issued(s, b);
      await s.one(CONVERT, [toConvert.id, b.sales, null]);
      const superseded = await issued(s, b);
      const rev = (await s.one<{ id: string }>(REVISE, [superseded.id])).id;
      await issue(s, rev);
      for (const id of [cancelled.id, toConvert.id, superseded.id, await draft(s, b)]) {
        expect(await s.kg(REVISE, [id]), id).toBe("kg_document_status");
      }
      expect(await s.kg(REVISE, [ZEROS])).toBe("kg_not_found");
    });
  });

  it("a revision cannot be issued once the earlier document has left its states (cancelled meanwhile): nothing is superseded and no number burned", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const order = await issued(s, b, { kind: "sales_order" });
      const rev = (await s.one<{ id: string }>(REVISE, [order.id])).id;
      await s.one(SET_STATUS, [order.id, "cancelled", "Cancelled before the revision"]);
      expect(await s.kg(ISSUE, [rev])).toBe("kg_document_status");
      expect(await row(s, rev)).toMatchObject({ status: "draft", number: null });
      expect((await issued(s, b, { kind: "sales_order" })).number).toBe("SO-2");
    });
  });
});

describe("AC-7: converting creates an ordinary DRAFT invoice or bill through save_invoice_draft, once", () => {
  it("a quotation becomes a sales invoice draft: same party, lines, quantities, rates and tax; dated today; no number, nothing posted", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const lines = [
        ...(await taxedDocLines(s, b, [{ amount: "100.00", rate: "18" }])),
        line("Plain goods", "3", "33.33", { hsn_sac: "1234" }),
      ];
      const q = await issued(s, b, { lines, notes: "Terms apply", place: "29" });
      const invoice = (await s.one<{ id: string }>(CONVERT, [q.id, b.sales, null])).id;
      const voucher = await s.one<{
        voucher_type: string;
        status: string;
        number: string | null;
        fy_id: string | null;
        today: boolean;
      }>(
        "SELECT voucher_type, status, number, fy_id, voucher_date = (clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date AS today FROM app.vouchers WHERE id = $1",
        [invoice],
      );
      expect(voucher).toEqual({ voucher_type: "sales", status: "draft", number: null, fy_id: null, today: true });
      const doc = await row(s, q.id);
      const inv = await invoiceHeader(s, invoice);
      expect({
        subtotal: inv.subtotal,
        tax_total: inv.tax_total,
        round_off: inv.round_off,
        total: inv.total,
        place: inv.place_of_supply,
      }).toEqual({
        subtotal: doc.subtotal,
        tax_total: doc.tax_total,
        round_off: doc.round_off,
        total: doc.total,
        place: "29",
      });
      expect(await invoiceTaxRows(s, invoice)).toEqual(await taxRowsOf(s, q.id));
      const invoiceLines = await s.q<{
        description: string;
        quantity: string;
        rate: string;
        amount: string;
        ledger_id: string;
        hsn_sac: string | null;
        tax_rate_percent: string | null;
      }>(
        "SELECT description, quantity::text AS quantity, rate::text AS rate, amount::text AS amount, ledger_id, hsn_sac, tax_rate_percent::text AS tax_rate_percent FROM app.invoice_lines WHERE voucher_id = $1 ORDER BY line_no",
        [invoice],
      );
      expect(invoiceLines).toMatchObject([
        {
          description: "Goods",
          quantity: "1.000",
          rate: "100.00",
          amount: "100.00",
          ledger_id: b.sales,
          tax_rate_percent: "18.000",
        },
        {
          description: "Plain goods",
          quantity: "3.000",
          rate: "33.33",
          amount: "99.99",
          ledger_id: b.sales,
          hsn_sac: "1234",
          tax_rate_percent: null,
        },
      ]);
      expect(
        await s.one("SELECT notes, party_ledger_id, kind FROM app.invoices WHERE voucher_id = $1", [invoice]),
      ).toEqual({
        notes: "Terms apply",
        party_ledger_id: b.customer,
        kind: "sales",
      });
      expect(await row(s, q.id)).toMatchObject({ status: "converted", converted_voucher_id: invoice });
      expect(await count(s, "voucher_lines", "voucher_id = $1", [invoice])).toBeGreaterThan(0); // the draft's balanced lines, as any invoice draft has
      expect(await count(s, "voucher_sequences")).toBe(0); // nothing was numbered
    });
  });

  it("an accepted quotation converts; a sales order converts only once confirmed; a purchase order becomes a purchase bill draft to its supplier", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const accepted = await issued(s, b);
      await s.one(SET_STATUS, [accepted.id, "accepted", null]);
      expect(await s.kg(CONVERT, [accepted.id, b.sales, null])).toBe("OK");

      const so = await issued(s, b, { kind: "sales_order" });
      expect(await s.kg(CONVERT, [so.id, b.sales, null])).toBe("kg_document_status"); // not confirmed yet
      await s.one(SET_STATUS, [so.id, "confirmed", null]);
      const soInvoice = (await s.one<{ id: string }>(CONVERT, [so.id, b.sales, null])).id;
      expect(
        (await s.one<{ voucher_type: string }>("SELECT voucher_type FROM app.vouchers WHERE id = $1", [soInvoice]))
          .voucher_type,
      ).toBe("sales");

      const po = await confirmed(s, b, "purchase_order", { lines: [line("Raw material", "10", "12.50")] });
      const bill = (await s.one<{ id: string }>(CONVERT, [po.id, b.purchases, null])).id;
      expect(await s.one("SELECT voucher_type, status FROM app.vouchers WHERE id = $1", [bill])).toEqual({
        voucher_type: "purchase",
        status: "draft",
      });
      expect(
        await s.one("SELECT kind, party_ledger_id, total::text AS total FROM app.invoices WHERE voucher_id = $1", [
          bill,
        ]),
      ).toEqual({
        kind: "purchase",
        party_ledger_id: b.supplier,
        total: "125.00",
      });
    });
  });

  it("only the right states convert: a draft, rejected, expired, cancelled, superseded and discarded document are refused", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const draftOnly = await draft(s, b);
      const rejected = await issued(s, b);
      await s.one(SET_STATUS, [rejected.id, "rejected", null]);
      const expired = await issued(s, b, { validUntil: "2026-06-20" });
      await s.one(SET_STATUS, [expired.id, "expired", null]);
      const cancelled = await issued(s, b, { kind: "sales_order" });
      await s.one(SET_STATUS, [cancelled.id, "cancelled", "Customer withdrew."]);
      const superseded = await issued(s, b);
      await issue(s, (await s.one<{ id: string }>(REVISE, [superseded.id])).id);
      const discarded = await draft(s, b);
      await s.one(DISCARD, [discarded]);
      for (const id of [draftOnly, rejected.id, expired.id, cancelled.id, superseded.id, discarded]) {
        expect(await s.kg(CONVERT, [id, b.sales, null]), id).toBe("kg_document_status");
      }
      expect(await s.kg(CONVERT, [ZEROS, b.sales, null])).toBe("kg_not_found");
      expect(await count(s, "vouchers")).toBe(0);
    });
  });

  it("converting twice is refused; after the invoice draft is discarded it converts again; a posted invoice keeps the document converted", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const q = await issued(s, b);
      const first = (await s.one<{ id: string }>(CONVERT, [q.id, b.sales, null])).id;
      expect(await s.kg(CONVERT, [q.id, b.sales, null])).toBe("kg_already_converted");
      expect(await count(s, "vouchers")).toBe(1);
      await s.one(DISCARD_VOUCHER, [first]);
      const second = (await s.one<{ id: string }>(CONVERT, [q.id, b.sales, null])).id;
      expect(second).not.toBe(first);
      expect(await row(s, q.id)).toMatchObject({ status: "converted", converted_voucher_id: second });
      expect(await s.kg(CONVERT, [q.id, b.sales, null])).toBe("kg_already_converted");
      // posting the invoice is the ordinary voucher engine: a voucher number, the document unchanged
      await postable(s, b, second);
      expect((await s.one<{ n: string }>(POST, [second])).n).toBe("1");
      expect(await row(s, q.id)).toMatchObject({ status: "converted", number: "QT-1", converted_voucher_id: second });
      expect(await s.kg(CONVERT, [q.id, b.sales, null])).toBe("kg_already_converted");
      // a converted document cannot be revised, accepted or cancelled
      expect(await s.kg(REVISE, [q.id])).toBe("kg_document_status");
      expect(await s.kg(SET_STATUS, [q.id, "accepted", null])).toBe("kg_document_status");
    });
  });

  it("a repeated call with the same key returns the same invoice draft; a bad key and a missing or unusable ledger are refused", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const q = await issued(s, b);
      expect(await s.kg(CONVERT, [q.id, null, null])).toBe("kg_document_ledger_required");
      expect(await s.kg(CONVERT, [q.id, b.sales, "short"])).toBe("kg_invalid_argument");
      expect(await s.kg(CONVERT, [q.id, ZEROS, null])).toBe("kg_not_found"); // no such ledger in this company
      await s.one("SELECT app.set_ledger_active($1,false)", [b.sales]);
      expect(await s.kg(CONVERT, [q.id, b.sales, null])).toBe("kg_ledger_inactive");
      await s.one("SELECT app.set_ledger_active($1,true)", [b.sales]);
      expect(await row(s, q.id)).toMatchObject({ status: "issued" }); // every refusal left the document as it was
      const a = (await s.one<{ id: string }>(CONVERT, [q.id, b.sales, "convert-key-0001"])).id;
      const again = (await s.one<{ id: string }>(CONVERT, [q.id, b.sales, "convert-key-0001"])).id;
      expect(again).toBe(a);
      expect(await count(s, "vouchers")).toBe(1);
    });
  });

  it("the invoice engine's own checks apply to the new draft: an inactive party refuses; no financial year is needed to draft", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const q = await issued(s, b);
      await s.one("SELECT app.set_ledger_active($1,false)", [b.customer]);
      expect(await s.kg(CONVERT, [q.id, b.sales, null])).toBe("kg_ledger_inactive");
      expect(await row(s, q.id)).toMatchObject({ status: "issued", converted_voucher_id: null });
    });
  });

  it("no stock is reserved or checked: an item line converts for any quantity; stock ledgers are needed only because the invoice needs them", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s, { stock: true });
      const item = (await s.one<{ id: string }>("SELECT app.create_item('Widget','W-1','pcs','200.00','100.00') AS id"))
        .id;
      const so = await confirmed(s, b, "sales_order", { lines: [line("Widget", "1000", "200.00", { item_id: item })] });
      const po = await confirmed(s, b, "purchase_order", {
        lines: [line("Widget", "50", "100.00", { item_id: item })],
      });
      const stockTables = ["stock_movements", "stock_positions", "stock_layers", "stock_sequences"] as const;
      const stockBefore = await countsAsAdmin(s, b, stockTables);
      const invoice = (await s.one<{ id: string }>(CONVERT, [so.id, b.sales, null])).id;
      const bill = (await s.one<{ id: string }>(CONVERT, [po.id, b.sales, null])).id; // the ledger is ignored for a purchase item line
      expect(
        await s.one("SELECT item_id, quantity::text AS quantity FROM app.invoice_lines WHERE voucher_id = $1", [
          invoice,
        ]),
      ).toEqual({ item_id: item, quantity: "1000.000" });
      expect(await s.one("SELECT ledger_id FROM app.invoice_lines WHERE voucher_id = $1", [bill])).toEqual({
        ledger_id: (await s.one<{ i: string }>("SELECT inventory_ledger_id AS i FROM app.stock_settings")).i,
      });
      expect(await countsAsAdmin(s, b, stockTables)).toEqual(stockBefore);
      // the inventory ledger is reserved for stock postings, so it cannot be chosen for a sales invoice's lines
      const so2 = await confirmed(s, b, "sales_order", { lines: [line("Widget", "1", "200.00", { item_id: item })] });
      const inventory = (await s.one<{ i: string }>("SELECT inventory_ledger_id AS i FROM app.stock_settings")).i;
      expect(await s.kg(CONVERT, [so2.id, inventory, null])).toBe("kg_stock_ledger_reserved");
    });
  });

  it("without stock ledgers an item line cannot become an invoice line: the invoice engine says so and the document stays confirmed", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const item = (await s.one<{ id: string }>("SELECT app.create_item('Widget','W-1','pcs','200.00','100.00') AS id"))
        .id;
      const so = await confirmed(s, b, "sales_order", { lines: [line("Widget", "2", "200.00", { item_id: item })] }); // the document itself needs none
      expect(await s.kg(CONVERT, [so.id, b.sales, null])).toBe("kg_stock_ledgers_required");
      expect(await row(s, so.id)).toMatchObject({ status: "confirmed", converted_voucher_id: null });
      expect(await count(s, "vouchers")).toBe(0);
    });
  });
});

describe("AC-8: a document never reaches the books, stock or the audit-free counters", () => {
  it("saving, issuing, accepting, confirming, cancelling and revising write no voucher, posting, stock row or voucher number", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s, { stock: true });
      const item = (await s.one<{ id: string }>("SELECT app.create_item('Widget','W-1','pcs','200.00','100.00') AS id"))
        .id;
      const q = await issued(s, b, { lines: [line("Widget", "5", "200.00", { item_id: item })] });
      await s.one(SET_STATUS, [q.id, "accepted", null]);
      const rev = (await s.one<{ id: string }>(REVISE, [q.id])).id;
      await issue(s, rev);
      const so = await confirmed(s, b, "sales_order");
      await s.one(SET_STATUS, [so.id, "cancelled", "Customer withdrew."]);
      const po = await confirmed(s, b, "purchase_order");
      await draft(s, b, { kind: "purchase_order" });
      const books = [
        "vouchers",
        "voucher_lines",
        "voucher_sequences",
        "voucher_reversals",
        "invoices",
        "invoice_lines",
        "invoice_tax_lines",
        "stock_movements",
        "stock_positions",
        "stock_layers",
        "stock_sequences",
        "stock_adjustment_lines",
      ];
      expect(await countsAsAdmin(s, b, books)).toEqual(books.map(() => 0));
      expect(po.number).toBe("PO-1");
    });
  });

  it("a document does not change a ledger's postings: the party ledger has none, and a posted invoice is unaffected by documents of the same party", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      await issued(s, b, { lines: [line("Goods", "1", "500.00")] });
      expect(await count(s, "voucher_lines", "ledger_id = $1", [b.customer])).toBe(0);
      const invoice = (
        await s.one<{ id: string }>(SAVE_INVOICE, [
          null,
          "sales",
          b.customer,
          "2026-06-15",
          null,
          null,
          null,
          JSON.stringify([{ description: "Real", quantity: "1", rate: "100.00", ledger_id: b.sales }]),
          null,
          null,
        ])
      ).id;
      await s.one(POST, [invoice]);
      const net = await s.one<{ debit: string; credit: string }>(
        "SELECT coalesce(sum(debit),0)::text AS debit, coalesce(sum(credit),0)::text AS credit FROM app.voucher_lines WHERE ledger_id = $1",
        [b.customer],
      );
      expect(net).toEqual({ debit: "100.00", credit: "0.00" }); // the 500.00 quotation is nowhere in it
    });
  });
});

describe("AC-9: permissions: every write needs vouchers.create, every read vouchers.view; no new permission", () => {
  const cases = SYSTEM_ROLE_NAMES.flatMap((role) =>
    (
      [
        ["save a draft", (x: Arranged) => [SAVE, saveArgs(x.b, { lines: [line("New", "1", "10.00")] })]],
        ["discard a draft", (x: Arranged) => [DISCARD, [x.draftId]]],
        ["issue a draft", (x: Arranged) => [ISSUE, [x.draftId]]],
        ["change a status", (x: Arranged) => [SET_STATUS, [x.issuedId, "rejected", null]]],
        ["revise", (x: Arranged) => [REVISE, [x.issuedId]]],
        ["convert", (x: Arranged) => [CONVERT, [x.issuedId, x.b.sales, null]]],
      ] as [string, (x: Arranged) => [string, unknown[]]][]
    ).map(([what, call]) => ({ role, what, call })),
  );

  interface Arranged {
    b: GstBooks;
    draftId: string;
    issuedId: string;
  }
  async function arrange(s: Scenario, role: SystemRoleName): Promise<Arranged> {
    const b = await gstBooks(s);
    const draftId = await draft(s, b);
    const issuedId = (await issued(s, b)).id;
    const subject = await s.user("subject");
    await s.member(b.company, subject.id, role);
    await s.as(subject.id, b.company);
    return { b, draftId, issuedId };
  }

  it.each(cases)("$role may $what exactly when the role holds vouchers.create", async ({ role, call }) => {
    await scenario(async (s) => {
      const x = await arrange(s, role);
      const [sql, params] = call(x);
      expect(await s.kg(sql, params)).toBe(SYSTEM_ROLES[role].includes("vouchers.create") ? "OK" : "kg_forbidden");
    });
  });

  it.each(SYSTEM_ROLE_NAMES)("%s reads documents (every system role holds vouchers.view)", async (role) => {
    await scenario(async (s) => {
      await arrange(s, role);
      expect(await count(s, "business_documents")).toBe(2); // the draft and the issued document
      expect(await count(s, "business_document_lines")).toBe(2);
    });
  });

  it("a custom role without vouchers.view reads no document, header or line; with vouchers.view and no vouchers.create it reads but cannot write", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const d = await issued(s, b);
      const blind = await s.user("blind");
      const reader = await s.user("reader");
      await s.member(b.company, blind.id, await s.customRole(b.company, "Blind", ["company.view"]));
      await s.member(b.company, reader.id, await s.customRole(b.company, "Reader", ["company.view", "vouchers.view"]));
      await s.as(blind.id, b.company);
      expect(await count(s, "business_documents")).toBe(0);
      expect(await count(s, "business_document_lines")).toBe(0);
      expect(await s.kg(ISSUE, [d.id])).toBe("kg_forbidden");
      await s.as(reader.id, b.company);
      expect(await count(s, "business_documents")).toBe(1);
      expect(await count(s, "business_document_lines")).toBe(1);
      expect(await s.kg(SET_STATUS, [d.id, "rejected", null])).toBe("kg_forbidden");
    });
  });

  it("a suspended member, a non-member with the company in context, and a call without a company or a user are all refused", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const d = await issued(s, b);
      const suspended = await s.user("suspended");
      await s.member(b.company, suspended.id, "Owner", "suspended");
      const stranger = await s.user("stranger");
      for (const [who, ctx] of [
        [suspended.id, b.company],
        [stranger.id, b.company],
        [b.user.id, undefined],
        [undefined, b.company],
        [undefined, undefined],
      ] as const) {
        await s.as(who, ctx);
        expect(await s.kg(SAVE, saveArgs(b, {})), String(who)).not.toBe("OK");
        expect(await s.kg(ISSUE, [d.id]), String(who)).not.toBe("OK");
        expect(await s.kg(REVISE, [d.id]), String(who)).not.toBe("OK");
      }
      await backAs(s, b);
      expect(await count(s, "business_documents")).toBe(1);
    });
  });
});

describe("AC-10: tenant isolation: one company never sees or changes another's documents", () => {
  it("company Y's owner (even with company X forged into the context) cannot read, issue, revise, convert, discard or change a document of X", async () => {
    await scenario(async (s) => {
      const x = await gstBooks(s);
      const y = await gstBooks(s);
      await backAs(s, x);
      const draftX = await draft(s, x);
      const issuedX = (await issued(s, x)).id;
      await backAs(s, y);
      // honest context: Y's own company; X's ids are simply unknown there
      expect(await count(s, "business_documents")).toBe(0);
      expect(await s.kg(ISSUE, [draftX])).toBe("kg_not_found");
      expect(await s.kg(DISCARD, [draftX])).toBe("kg_not_found");
      expect(await s.kg(SET_STATUS, [issuedX, "rejected", null])).toBe("kg_not_found");
      expect(await s.kg(REVISE, [issuedX])).toBe("kg_not_found");
      expect(await s.kg(CONVERT, [issuedX, y.sales, null])).toBe("kg_not_found");
      expect(await s.kg(SAVE, saveArgs(y, { id: draftX }))).toBe("kg_not_found");
      // forged context: Y's user with X in the context is not a member of X
      await s.as(y.user.id, x.company);
      expect(await count(s, "business_documents")).toBe(0);
      expect(await s.kg(ISSUE, [draftX])).toBe("kg_forbidden");
      expect(await s.kg(SAVE, saveArgs(x, {}))).toBe("kg_forbidden");
      // X's documents are untouched
      await backAs(s, x);
      expect(await row(s, draftX)).toMatchObject({ status: "draft" });
      expect(await row(s, issuedX)).toMatchObject({ status: "issued" });
    });
  });

  it("numbers are per company: two companies each have their own QT-1", async () => {
    await scenario(async (s) => {
      const x = await gstBooks(s);
      const y = await gstBooks(s);
      await backAs(s, x);
      expect((await issued(s, x)).number).toBe("QT-1");
      await backAs(s, y);
      expect((await issued(s, y)).number).toBe("QT-1");
    });
  });

  it("a document cannot point at another company's party or item, even by direct SQL (the guard and the composite foreign keys)", async () => {
    await scenario(async (s) => {
      const x = await gstBooks(s);
      const y = await gstBooks(s);
      const foreignItem = (await s.one<{ id: string }>("SELECT app.create_item('Foreign','F-1','pcs',NULL,NULL) AS id"))
        .id; // y's
      await backAs(s, x);
      const d = await draft(s, x);
      // the guard: the party of a draft must be a customer (or supplier) of the SAME company
      expect(
        await direct(s, "UPDATE app.business_documents SET party_ledger_id = $2 WHERE id = $1", [d, y.customer]),
      ).toBe("kg_document_party_kind");
      expect(
        await direct(
          s,
          "INSERT INTO app.business_documents (company_id, kind, document_date, party_ledger_id, subtotal, round_off, total) VALUES ($1,'quotation','2026-06-15',$2,100,0,100)",
          [x.company, y.customer],
        ),
      ).toBe("kg_document_party_kind");
      // the composite foreign key: a line of X cannot name an item of Y
      expect(
        await direct(
          s,
          "INSERT INTO app.business_document_lines (document_id, line_no, company_id, description, item_id, quantity, rate, amount) VALUES ($1,2,$2,'x',$3,1,1,1)",
          [d, x.company, foreignItem],
        ),
      ).toBe("23503");
      // and a line of Y cannot hang on a document of X
      expect(
        await direct(
          s,
          "INSERT INTO app.business_document_lines (document_id, line_no, company_id, description, quantity, rate, amount) VALUES ($1,2,$2,'x',1,1,1)",
          [d, y.company],
        ),
      ).toBe("23503");
    });
  });
});

describe("AC-11: the audit trail records every change of a document, and the counter is the one table left out", () => {
  it("save, issue, status and conversion are captured with their before and after images; the counter is not captured", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const q = await issued(s, b);
      await s.one(SET_STATUS, [q.id, "accepted", "Agreed"]);
      await s.one(CONVERT, [q.id, b.sales, null]);
      await s.admin();
      const trail = await s.q<{
        action: string;
        entity_type: string;
        before: { status?: string } | null;
        after: { status?: string } | null;
      }>(
        `SELECT action, entity_type, "before", "after" FROM app.audit_log
          WHERE company_id = $1 AND entity_id = $2 AND entity_type = 'business_documents' ORDER BY id`,
        [b.company, q.id],
      );
      expect(trail.map((t) => [t.action, t.before?.status ?? null, t.after?.status ?? null])).toEqual([
        ["insert", null, "draft"],
        ["update", "draft", "issued"],
        ["update", "issued", "accepted"],
        ["update", "accepted", "converted"],
      ]);
      expect(
        await s.q("SELECT 1 FROM app.audit_log WHERE company_id = $1 AND entity_type = 'business_document_sequences'", [
          b.company,
        ]),
      ).toHaveLength(0);
      expect(
        (
          await s.q("SELECT 1 FROM app.audit_log WHERE company_id = $1 AND entity_type = 'business_document_lines'", [
            b.company,
          ])
        ).length,
      ).toBeGreaterThan(0);
      const [who] = await s.q<{ actor_user_id: string | null }>(
        "SELECT actor_user_id FROM app.audit_log WHERE company_id = $1 AND entity_id = $2 AND entity_type = 'business_documents' ORDER BY id LIMIT 1",
        [b.company, q.id],
      );
      expect(who!.actor_user_id).toBe(b.user.id);
    });
  });
});
