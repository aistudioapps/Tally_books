/**
 * Sales invoices and purchase bills (Phase 3a, D-058; docs/features/3a-invoices.md section 11). Real PostgreSQL.
 * An invoice is a voucher of type `sales` or `purchase`, created or edited ONLY through `app.save_invoice_draft`, which
 * computes every amount in exact `numeric`: amount = quantity x rate (refused when it has more than two decimals),
 * total = floor(subtotal + 0.5) (CA-12, the only rounding), round_off = total - subtotal, and writes the balanced voucher
 * lines. Posting, reversal, numbering and audit are the unchanged voucher engine.
 * NOT tested because it is not decided: GST/tax, discounts, stock, credit notes, e-invoicing, statutory print identifiers.
 */
import { describe, expect, it } from "vitest";
import { ROUNDING_CASES } from "../support/rounding-cases";
import { connect, createFixture, scenario, setContext, type Scenario } from "./support/db";

const SAVE = "SELECT app.save_invoice_draft($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9) AS id";
const SAVE_VOUCHER = "SELECT app.save_voucher_draft($1,$2,$3,$4,$5::jsonb,$6) AS id";
const POST = "SELECT app.post_voucher($1) AS n";
const REVERSE = "SELECT app.reverse_voucher($1,$2,$3) AS id";
const REPLACE = "SELECT app.create_replacement_draft($1) AS id";
const SET_ROUND_OFF = "SELECT app.set_round_off_ledger($1)";
const GROUP = "SELECT app.create_account_group($1,$2,$3) AS id";
const LEDGER = "SELECT app.create_ledger($1,$2,$3,$4) AS id";

interface Books {
  user: { id: string; email: string };
  company: string;
  fy: string;
  customer: string;
  supplier: string;
  sales: string;
  purchases: string;
  roundOff: string;
  cash: string;
}

/** An Owner of a new company with an open year 2026-27, a customer, a supplier and the ledgers an invoice posts to. */
async function books(s: Scenario): Promise<Books> {
  const user = await s.user();
  const company = await s.company();
  await s.member(company, user.id, "Owner");
  await s.as(user.id, company);
  const fy = (
    await s.one<{ id: string }>("SELECT app.create_financial_year('2026-27','2026-04-01','2027-03-31') AS id")
  ).id;
  const assets = (await s.one<{ id: string }>(GROUP, ["Assets", null, "asset"])).id;
  const liabilities = (await s.one<{ id: string }>(GROUP, ["Liabilities", null, "liability"])).id;
  const income = (await s.one<{ id: string }>(GROUP, ["Income", null, "income"])).id;
  const expenses = (await s.one<{ id: string }>(GROUP, ["Expenses", null, "expense"])).id;
  const ledger = async (group: string, name: string) =>
    (await s.one<{ id: string }>(LEDGER, [group, name, null, null])).id;
  const customer = await ledger(assets, "Customer One");
  await s.one("SELECT app.set_ledger_party_kind($1,'customer')", [customer]);
  const supplier = await ledger(liabilities, "Supplier One");
  await s.one("SELECT app.set_ledger_party_kind($1,'supplier')", [supplier]);
  return {
    user,
    company,
    fy,
    customer,
    supplier,
    sales: await ledger(income, "Sales"),
    purchases: await ledger(expenses, "Purchases"),
    roundOff: await ledger(expenses, "Round Off"),
    cash: await ledger(assets, "Cash"),
  };
}

const line = (ledger: string, description: string, quantity: string, rate: string) => ({
  description,
  quantity,
  rate,
  ledger_id: ledger,
});

interface InvoiceOptions {
  id?: string | null;
  kind?: string;
  party?: string | null;
  date?: string | null;
  due?: string | null;
  reference?: string | null;
  notes?: string | null;
  lines?: unknown;
  key?: string | null;
}

function saveArgs(b: Books, o: InvoiceOptions): unknown[] {
  const kind = o.kind ?? "sales";
  return [
    o.id ?? null,
    kind,
    o.party === undefined ? (kind === "sales" ? b.customer : b.supplier) : o.party,
    o.date === undefined ? "2026-06-15" : o.date,
    o.due ?? null,
    o.reference ?? null,
    o.notes ?? null,
    JSON.stringify("lines" in o ? o.lines : [line(kind === "sales" ? b.sales : b.purchases, "Goods", "1", "100.00")]),
    o.key ?? null,
  ];
}

async function invoice(s: Scenario, b: Books, o: InvoiceOptions = {}): Promise<string> {
  return (await s.one<{ id: string }>(SAVE, saveArgs(b, o))).id;
}

const tryInvoice = (s: Scenario, b: Books, o: InvoiceOptions = {}) => s.kg(SAVE, saveArgs(b, o));

async function header(s: Scenario, id: string) {
  return s.one<{ kind: string; subtotal: string; round_off: string; total: string }>(
    "SELECT kind, subtotal::text AS subtotal, round_off::text AS round_off, total::text AS total FROM app.invoices WHERE voucher_id = $1",
    [id],
  );
}

/** The postings as [ledger, debit, credit] in line order. */
async function postings(s: Scenario, id: string): Promise<[string, string, string][]> {
  const rows = await s.q<{ ledger_id: string; debit: string; credit: string }>(
    "SELECT ledger_id, debit::text AS debit, credit::text AS credit FROM app.voucher_lines WHERE voucher_id = $1 ORDER BY line_no",
    [id],
  );
  return rows.map((r) => [r.ledger_id, r.debit, r.credit]);
}

describe("AC-1: an invoice is created or edited only through save_invoice_draft", () => {
  it("the generic save_voucher_draft keeps refusing both invoice types and cannot alter an invoice draft", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      for (const type of ["sales", "purchase"]) {
        expect(await s.kg(SAVE_VOUCHER, [null, type, "2026-06-15", null, "[]", null]), type).toBe(
          "kg_invalid_voucher_type",
        );
      }
      const id = await invoice(s, b);
      const generic = JSON.stringify([
        { ledger_id: b.cash, debit: "1.00" },
        { ledger_id: b.sales, credit: "1.00" },
      ]);
      // another voucher type for the same id: the type of a voucher never changes
      expect(await s.kg(SAVE_VOUCHER, [id, "journal", "2026-06-15", null, generic, null])).toBe("kg_immutable");
      expect(await s.kg(SAVE_VOUCHER, [id, "sales", "2026-06-15", null, generic, null])).toBe(
        "kg_invalid_voucher_type",
      );
      expect(await postings(s, id)).toEqual([
        [b.customer, "100.00", "0.00"],
        [b.sales, "0.00", "100.00"],
      ]); // untouched
    });
  });

  it("an invoice draft is an ordinary voucher row of type sales or purchase: it has no number and no year until posted", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const id = await invoice(s, b);
      const bill = await invoice(s, b, { kind: "purchase" });
      expect(await s.one("SELECT voucher_type, status, number, fy_id FROM app.vouchers WHERE id = $1", [id])).toEqual({
        voucher_type: "sales",
        status: "draft",
        number: null,
        fy_id: null,
      });
      expect(
        (await s.one<{ voucher_type: string }>("SELECT voucher_type FROM app.vouchers WHERE id = $1", [bill]))
          .voucher_type,
      ).toBe("purchase");
      expect((await header(s, bill)).kind).toBe("purchase");
    });
  });

  it("the kind of an invoice never changes, and an id of another kind of voucher is refused", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const id = await invoice(s, b);
      expect(await tryInvoice(s, b, { id, kind: "purchase" })).toBe("kg_immutable");
      const journal = (
        await s.one<{ id: string }>(SAVE_VOUCHER, [
          null,
          "journal",
          "2026-06-15",
          null,
          JSON.stringify([
            { ledger_id: b.cash, debit: "1.00" },
            { ledger_id: b.sales, credit: "1.00" },
          ]),
          null,
        ])
      ).id;
      expect(await tryInvoice(s, b, { id: journal })).toBe("kg_immutable"); // a journal is not an invoice
    });
  });
});

describe("AC-2 and AC-3: exact line math and the single rounding rule (CA-12)", () => {
  it("worked examples of the spec: 33.33 x 3 and 100.00 give subtotal 199.99, total 200.00, round-off +0.01", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one(SET_ROUND_OFF, [b.roundOff]);
      const id = await invoice(s, b, {
        lines: [line(b.sales, "Widget", "3", "33.33"), line(b.sales, "Service", "1", "100.00")],
      });
      expect(await header(s, id)).toEqual({ kind: "sales", subtotal: "199.99", round_off: "0.01", total: "200.00" });
      expect(
        await s.q(
          "SELECT line_no, description, quantity::text AS quantity, rate::text AS rate, amount::text AS amount FROM app.invoice_lines WHERE voucher_id = $1 ORDER BY line_no",
          [id],
        ),
      ).toEqual([
        { line_no: 1, description: "Widget", quantity: "3.000", rate: "33.33", amount: "99.99" },
        { line_no: 2, description: "Service", quantity: "1.000", rate: "100.00", amount: "100.00" },
      ]);
    });
  });

  it("1234.49 -> 1234.00 (-0.49); 1234.50 -> 1235.00 (+0.50); 1234.51 -> 1235.00 (+0.49)", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one(SET_ROUND_OFF, [b.roundOff]);
      for (const [rate, total, roundOff] of [
        ["1234.49", "1234.00", "-0.49"],
        ["1234.50", "1235.00", "0.50"],
        ["1234.51", "1235.00", "0.49"],
      ] as const) {
        const id = await invoice(s, b, { lines: [line(b.sales, "One line", "1", rate)] });
        expect(await header(s, id), rate).toEqual({ kind: "sales", subtotal: rate, round_off: roundOff, total });
      }
    });
  });

  it("the shared CA-12 table (the TypeScript tests use the same rows): the database and roundInvoiceTotal agree", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one(SET_ROUND_OFF, [b.roundOff]);
      let saved = 0;
      for (const [subtotal, total, roundOff] of ROUNDING_CASES) {
        if (subtotal === "0.00") continue; // a zero line amount cannot exist
        const lines = [line(b.sales, "Case", "1", subtotal)];
        if (total === "0.00") {
          expect(await tryInvoice(s, b, { lines }), subtotal).toBe("kg_invoice_total_zero"); // a zero total is refused
          continue;
        }
        const id = await invoice(s, b, { lines });
        expect(await header(s, id), subtotal).toEqual({ kind: "sales", subtotal, round_off: roundOff, total });
        saved++;
      }
      expect(saved).toBeGreaterThan(8);
    });
  });

  it("a total of zero (subtotal 0.30) is refused, before the Round Off ledger is even asked for", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const lines = [line(b.sales, "Tiny", "3", "0.10")];
      expect(await tryInvoice(s, b, { lines })).toBe("kg_invoice_total_zero"); // no Round Off ledger chosen, still the zero refusal
      expect(await s.q("SELECT 1 FROM app.invoices")).toHaveLength(0);
      expect(await s.q("SELECT 1 FROM app.vouchers WHERE company_id = $1", [b.company])).toHaveLength(0); // nothing left behind
    });
  });

  it("a line amount with more than two decimals is REFUSED, never rounded; an exact product is kept as it is", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one(SET_ROUND_OFF, [b.roundOff]);
      const inexact: [string, string][] = [
        ["0.5", "33.33"], // 16.665: the spec's example
        ["0.333", "3.00"], // 0.999
        ["1.5", "3.33"], // 4.995
        ["0.001", "1.00"], // 0.001
        ["2.5", "0.01"], // 0.025
        ["0.125", "1.00"], // 0.125
      ];
      for (const [quantity, rate] of inexact) {
        expect(await tryInvoice(s, b, { lines: [line(b.sales, "x", quantity, rate)] }), `${quantity} x ${rate}`).toBe(
          "kg_line_amount_inexact",
        );
      }
      const exact: [string, string, string][] = [
        ["2.500", "10.00", "25.00"],
        ["0.001", "1000.00", "1.00"],
        ["1.5", "3.34", "5.01"],
        ["0.125", "8.00", "1.00"],
        ["1000000", "0.01", "10000.00"],
      ];
      for (const [quantity, rate, amount] of exact) {
        const id = await invoice(s, b, { lines: [line(b.sales, "exact", quantity, rate)] });
        expect(
          (
            await s.one<{ amount: string }>(
              "SELECT amount::text AS amount FROM app.invoice_lines WHERE voucher_id = $1",
              [id],
            )
          ).amount,
          `${quantity} x ${rate}`,
        ).toBe(amount);
      }
    });
  });

  it("a line amount must be greater than zero (a zero rate is a valid rate but not a valid line)", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      expect(await tryInvoice(s, b, { lines: [line(b.sales, "Free", "5", "0")] })).toBe("kg_line_amount_zero");
      expect(await tryInvoice(s, b, { lines: [line(b.sales, "Free", "5", "0.00")] })).toBe("kg_line_amount_zero");
      expect(
        await tryInvoice(s, b, { lines: [line(b.sales, "Paid", "1", "10"), line(b.sales, "Free", "5", "0")] }),
      ).toBe("kg_line_amount_zero"); // one zero line refuses the whole invoice
    });
  });

  it("an amount or total beyond the money range is refused (nothing wraps or saturates)", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      expect(await tryInvoice(s, b, { lines: [line(b.sales, "Huge", "999999999999", "9999999999999999.99")] })).toBe(
        "kg_invalid_amount",
      );
      // each line is valid, the sum is beyond the range
      expect(
        await tryInvoice(s, b, {
          lines: [line(b.sales, "A", "1", "9999999999999999.99"), line(b.sales, "B", "1", "1.00")],
        }),
      ).toBe("kg_invalid_amount");
      // the largest whole-rupee total that fits is accepted
      await s.one(SET_ROUND_OFF, [b.roundOff]);
      expect(await tryInvoice(s, b, { lines: [line(b.sales, "Max", "1", "9999999999999999.00")] })).toBe("OK");
      // 9999999999999999.50 would round UP beyond the range
      expect(await tryInvoice(s, b, { lines: [line(b.sales, "Over", "1", "9999999999999999.50")] })).toBe(
        "kg_invalid_amount",
      );
    });
  });

  it("the table CHECKs repeat the arithmetic: an inconsistent row cannot be stored even if a function were bypassed", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one(SET_ROUND_OFF, [b.roundOff]);
      const id = await invoice(s, b, { lines: [line(b.sales, "Widget", "3", "33.33")] }); // 99.99 -> 100.00
      await s.admin({ triggers: true });
      const set = (sql: string) => s.kg(`UPDATE app.invoices SET ${sql} WHERE voucher_id = $1`, [id]);
      expect(await set("total = 99.99, round_off = 0.00")).toBe("23514"); // total is not floor(subtotal + 0.5)
      expect(await set("round_off = 0.02")).toBe("23514"); // round_off is not total - subtotal
      expect(await set("total = 101.00, round_off = 1.01")).toBe("23514"); // out of the CA-12 range
      expect(await set("subtotal = 0.30, total = 0.00, round_off = -0.30")).toBe("23514"); // a zero total
      expect(await set("subtotal = 99.995")).toBe("23514"); // more than two decimals (the money domain)
      expect(await s.kg("UPDATE app.invoice_lines SET amount = 99.98 WHERE voucher_id = $1", [id])).toBe(
        "kg_immutable",
      );
      await s.q("ALTER TABLE app.invoice_lines DISABLE TRIGGER invoice_lines_guard"); // rolled back with the test
      expect(await s.kg("UPDATE app.invoice_lines SET amount = 99.98 WHERE voucher_id = $1", [id])).toBe("23514"); // not quantity x rate
      expect(await s.kg("UPDATE app.invoice_lines SET quantity = 0 WHERE voucher_id = $1", [id])).toBe("23514");
      expect(await s.kg("UPDATE app.invoice_lines SET rate = -1 WHERE voucher_id = $1", [id])).toBe("23514");
      expect(await s.kg("UPDATE app.invoice_lines SET description = '' WHERE voucher_id = $1", [id])).toBe("23514");
      expect(await s.kg("UPDATE app.invoice_lines SET line_no = 101 WHERE voucher_id = $1", [id])).toBe("23514");
    });
  });
});

describe("AC-2, AC-7: header and line rules", () => {
  it("refuses a bad kind, date, due date, reference, notes, key and lines with a fixed token", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const cases: [string, InvoiceOptions, string][] = [
        ["unknown kind", { kind: "credit_note" }, "kg_invalid_invoice_kind"],
        ["payment kind", { kind: "payment" }, "kg_invalid_invoice_kind"],
        ["no date", { date: null }, "kg_invalid_date"],
        ["date before 2000", { date: "1999-12-31" }, "kg_invalid_date"],
        ["date after 2100", { date: "2101-01-01" }, "kg_invalid_date"],
        ["due before the invoice date", { due: "2026-06-14" }, "kg_invalid_due_date"],
        ["due after 2100", { due: "2101-01-01" }, "kg_invalid_due_date"],
        ["reference over 60", { reference: "R".repeat(61) }, "kg_invalid_reference"],
        ["reference with a control character", { reference: "B\t1" }, "kg_invalid_reference"],
        ["notes over 500", { notes: "n".repeat(501) }, "kg_invalid_notes"],
        ["notes with a newline", { notes: "a\nb" }, "kg_invalid_notes"],
        ["a malformed idempotency key", { key: "bad key!" }, "kg_invalid_argument"],
        ["lines is not an array", { lines: {} }, "kg_invalid_invoice_lines"],
        ["lines is JSON null", { lines: null }, "kg_invalid_invoice_lines"],
        ["no lines", { lines: [] }, "kg_invalid_invoice_lines"],
        [
          "101 lines",
          { lines: Array.from({ length: 101 }, () => line(b.sales, "x", "1", "1")) },
          "kg_invalid_invoice_lines",
        ],
        ["a line that is not an object", { lines: ["x"] }, "kg_invalid_invoice_lines"],
        ["no party", { party: null }, "kg_invalid_party"],
      ];
      for (const [label, options, token] of cases) expect(await tryInvoice(s, b, options), label).toBe(token);
      expect(await s.q("SELECT 1 FROM app.vouchers WHERE company_id = $1", [b.company])).toHaveLength(0);
    });
  });

  it("accepts the boundaries: a 60-character reference, 500-character notes, a due date equal to the invoice date, 100 lines", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const ok = await invoice(s, b, { reference: "R".repeat(60), notes: "n".repeat(500), due: "2026-06-15" });
      expect(
        await s.one(
          "SELECT party_reference, length(notes)::int AS n, due_date::text AS due FROM app.invoices WHERE voucher_id = $1",
          [ok],
        ),
      ).toEqual({ party_reference: "R".repeat(60), n: 500, due: "2026-06-15" });
      const hundred = Array.from({ length: 100 }, (_, i) => line(b.sales, `Item ${i + 1}`, "1", "1.00"));
      const big = await invoice(s, b, { lines: hundred });
      expect(await s.q("SELECT 1 FROM app.invoice_lines WHERE voucher_id = $1", [big])).toHaveLength(100);
      expect((await header(s, big)).total).toBe("100.00");
      expect(await tryInvoice(s, b, { date: "2000-01-01" })).toBe("OK"); // the lower date bound
      expect(await tryInvoice(s, b, { date: "2100-12-31", due: "2100-12-31" })).toBe("OK"); // the upper bounds
    });
  });

  it("optional text is trimmed and an empty value is stored as nothing", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const id = await invoice(s, b, {
        reference: "   ",
        notes: "  see order 7  ",
        lines: [line(b.sales, "  Padded  ", "1", "5")],
      });
      expect(await s.one("SELECT party_reference, notes FROM app.invoices WHERE voucher_id = $1", [id])).toEqual({
        party_reference: null,
        notes: "see order 7",
      });
      expect(
        (await s.one<{ description: string }>("SELECT description FROM app.invoice_lines WHERE voucher_id = $1", [id]))
          .description,
      ).toBe("Padded");
    });
  });

  it.each([
    ["no description", { quantity: "1", rate: "1" }, "kg_invalid_line_description"],
    ["an empty description", { description: "  ", quantity: "1", rate: "1" }, "kg_invalid_line_description"],
    [
      "a 201-character description",
      { description: "d".repeat(201), quantity: "1", rate: "1" },
      "kg_invalid_line_description",
    ],
    ["a description with a tab", { description: "a\tb", quantity: "1", rate: "1" }, "kg_invalid_line_description"],
    ["a description that is a number", { description: 5, quantity: "1", rate: "1" }, "kg_invalid_line_description"],
    ["no quantity", { description: "x", rate: "1" }, "kg_invalid_quantity"],
    ["a JSON number as quantity", { description: "x", quantity: 2, rate: "1" }, "kg_invalid_quantity"],
    ["a zero quantity", { description: "x", quantity: "0", rate: "1" }, "kg_invalid_quantity"],
    ["a zero quantity with decimals", { description: "x", quantity: "0.000", rate: "1" }, "kg_invalid_quantity"],
    ["a negative quantity", { description: "x", quantity: "-1", rate: "1" }, "kg_invalid_quantity"],
    ["four decimals in the quantity", { description: "x", quantity: "1.0001", rate: "1" }, "kg_invalid_quantity"],
    ["text as quantity", { description: "x", quantity: "two", rate: "1" }, "kg_invalid_quantity"],
    ["an exponent as quantity", { description: "x", quantity: "1e3", rate: "1" }, "kg_invalid_quantity"],
    [
      "13 integer digits in the quantity",
      { description: "x", quantity: "1234567890123", rate: "1" },
      "kg_invalid_quantity",
    ],
    ["no rate", { description: "x", quantity: "1" }, "kg_invalid_rate"],
    ["a JSON number as rate", { description: "x", quantity: "1", rate: 1.5 }, "kg_invalid_rate"],
    ["a negative rate", { description: "x", quantity: "1", rate: "-1.00" }, "kg_invalid_rate"],
    ["three decimals in the rate", { description: "x", quantity: "1", rate: "1.005" }, "kg_invalid_rate"],
    ["text as rate", { description: "x", quantity: "1", rate: "ten" }, "kg_invalid_rate"],
    [
      "17 integer digits in the rate",
      { description: "x", quantity: "1", rate: "12345678901234567" },
      "kg_invalid_rate",
    ],
    ["no ledger", { description: "x", quantity: "1", rate: "1", ledger_id: undefined }, "kg_invalid_invoice_lines"],
    [
      "a malformed ledger id",
      { description: "x", quantity: "1", rate: "1", ledger_id: "not-a-uuid" },
      "kg_invalid_invoice_lines",
    ],
  ])("a line with %s is refused", async (_name, fields, token) => {
    await scenario(async (s) => {
      const b = await books(s);
      const withLedger = "ledger_id" in fields ? fields : { ...fields, ledger_id: b.sales };
      expect(await tryInvoice(s, b, { lines: [withLedger] })).toBe(token);
    });
  });

  it("the party must be an active ledger of this company marked as a customer or supplier; either kind is accepted", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      expect(await tryInvoice(s, b, { party: b.sales })).toBe("kg_invalid_party"); // an ordinary ledger is not a party
      expect(await tryInvoice(s, b, { party: "00000000-0000-4000-8000-000000000000" })).toBe("kg_not_found");
      expect(await tryInvoice(s, b, { kind: "sales", party: b.supplier })).toBe("OK"); // any party for either kind
      expect(await tryInvoice(s, b, { kind: "purchase", party: b.customer })).toBe("OK");
      await s.one("SELECT app.set_ledger_active($1,false)", [b.customer]);
      expect(await tryInvoice(s, b, { party: b.customer })).toBe("kg_ledger_inactive");
      const other = await books(s); // switches the context to another company's Owner
      expect(await tryInvoice(s, other, { party: b.supplier })).toBe("kg_not_found"); // another company's party
    });
  });

  it("every line ledger must be an ACTIVE ledger of this company", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one("SELECT app.set_ledger_active($1,false)", [b.sales]);
      expect(await tryInvoice(s, b)).toBe("kg_ledger_inactive");
      expect(await tryInvoice(s, b, { lines: [line(b.purchases, "ok", "1", "1")] })).toBe("OK");
      const other = await books(s);
      await s.as(b.user.id, b.company); // back to the first company
      await s.one("SELECT app.set_ledger_active($1,true)", [b.sales]);
      expect(await tryInvoice(s, b, { lines: [line(other.sales, "foreign", "1", "1")] })).toBe("kg_not_found");
    });
  });

  it("a repeated submission with the same idempotency key returns the same invoice; another kind under that key is a conflict", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const first = await invoice(s, b, { key: "invoice-key-0001" });
      expect(await invoice(s, b, { key: "invoice-key-0001" })).toBe(first);
      expect(await s.q("SELECT 1 FROM app.invoices")).toHaveLength(1);
      expect(await tryInvoice(s, b, { kind: "purchase", key: "invoice-key-0001" })).toBe("kg_conflict");
      // a key used by an ordinary voucher is never returned as an invoice
      await s.one(SAVE_VOUCHER, [
        null,
        "journal",
        "2026-06-15",
        null,
        JSON.stringify([
          { ledger_id: b.cash, debit: "1.00" },
          { ledger_id: b.sales, credit: "1.00" },
        ]),
        "voucher-key-0001",
      ]);
      expect(await tryInvoice(s, b, { key: "voucher-key-0001" })).toBe("kg_conflict");
    });
  });
});

describe("AC-4: the postings are generated by the database, for both kinds and all three round-off cases", () => {
  it("sales, whole rupees: Dr customer, Cr income, no Round Off line (and no Round Off ledger needed)", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const id = await invoice(s, b, { lines: [line(b.sales, "Goods", "4", "250.00")] });
      expect(await header(s, id)).toEqual({ kind: "sales", subtotal: "1000.00", round_off: "0.00", total: "1000.00" });
      expect(await postings(s, id)).toEqual([
        [b.customer, "1000.00", "0.00"],
        [b.sales, "0.00", "1000.00"],
      ]);
    });
  });

  it("sales, round-off up (+0.01): Dr customer 200.00; Cr income 199.99; Cr Round Off 0.01", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one(SET_ROUND_OFF, [b.roundOff]);
      const id = await invoice(s, b, {
        lines: [line(b.sales, "Widget", "3", "33.33"), line(b.sales, "Service", "1", "100.00")],
      });
      expect(await postings(s, id)).toEqual([
        [b.customer, "200.00", "0.00"],
        [b.sales, "0.00", "199.99"],
        [b.roundOff, "0.00", "0.01"],
      ]);
    });
  });

  it("sales, round-off down (-0.49): Dr customer 1234.00; Dr Round Off 0.49; Cr income 1234.49", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one(SET_ROUND_OFF, [b.roundOff]);
      const id = await invoice(s, b, { lines: [line(b.sales, "One", "1", "1234.49")] });
      expect(await postings(s, id)).toEqual([
        [b.customer, "1234.00", "0.00"],
        [b.sales, "0.00", "1234.49"],
        [b.roundOff, "0.49", "0.00"],
      ]);
    });
  });

  it("purchase, whole rupees: Cr supplier, Dr expense, no Round Off line", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const id = await invoice(s, b, { kind: "purchase", lines: [line(b.purchases, "Stock", "10", "55.00")] });
      expect(await postings(s, id)).toEqual([
        [b.supplier, "0.00", "550.00"],
        [b.purchases, "550.00", "0.00"],
      ]);
    });
  });

  it("purchase, round-off up (+0.01): Cr supplier 200.00; Dr expense 199.99; Dr Round Off 0.01", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one(SET_ROUND_OFF, [b.roundOff]);
      const id = await invoice(s, b, {
        kind: "purchase",
        lines: [line(b.purchases, "Widget", "3", "33.33"), line(b.purchases, "Service", "1", "100.00")],
      });
      expect(await postings(s, id)).toEqual([
        [b.supplier, "0.00", "200.00"],
        [b.purchases, "199.99", "0.00"],
        [b.roundOff, "0.01", "0.00"],
      ]);
    });
  });

  it("purchase, round-off down (-0.49): Cr supplier 1234.00; Cr Round Off 0.49; Dr expense 1234.49", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one(SET_ROUND_OFF, [b.roundOff]);
      const id = await invoice(s, b, { kind: "purchase", lines: [line(b.purchases, "One", "1", "1234.49")] });
      expect(await postings(s, id)).toEqual([
        [b.supplier, "0.00", "1234.00"],
        [b.purchases, "1234.49", "0.00"],
        [b.roundOff, "0.00", "0.49"],
      ]);
    });
  });

  it("lines to the same ledger are one posting; distinct ledgers get one posting each, in order of first use; the party line is first", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one(SET_ROUND_OFF, [b.roundOff]);
      const id = await invoice(s, b, {
        lines: [
          line(b.purchases, "Part", "2", "10.00"), // 20.00 to the second ledger first
          line(b.sales, "Goods", "1", "100.00"),
          line(b.purchases, "Part again", "1", "5.50"), // 5.50, same ledger as the first
          line(b.sales, "Goods again", "3", "10.00"),
        ],
      });
      expect(await header(s, id)).toMatchObject({ subtotal: "155.50", total: "156.00", round_off: "0.50" });
      expect(await postings(s, id)).toEqual([
        [b.customer, "156.00", "0.00"],
        [b.purchases, "0.00", "25.50"],
        [b.sales, "0.00", "130.00"],
        [b.roundOff, "0.00", "0.50"],
      ]);
      expect(await s.q("SELECT 1 FROM app.invoice_lines WHERE voucher_id = $1", [id])).toHaveLength(4); // the four lines are all kept
    });
  });

  it("an invoice balances exactly and the posted books net to zero on every ledger after a reversal", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one(SET_ROUND_OFF, [b.roundOff]);
      for (const kind of ["sales", "purchase"]) {
        const income = kind === "sales" ? b.sales : b.purchases;
        const id = await invoice(s, b, {
          kind,
          lines: [line(income, "Mixed", "7", "13.37"), line(income, "More", "1", "0.01")],
        });
        await s.one(POST, [id]);
        const sum = await s.one<{ debit: string; credit: string }>(
          "SELECT sum(debit)::text AS debit, sum(credit)::text AS credit FROM app.voucher_lines WHERE voucher_id = $1",
          [id],
        );
        expect(sum.debit).toBe(sum.credit);
        await s.one(REVERSE, [id, "net to zero check", "2026-06-20"]);
      }
      const net = await s.q<{ ledger_id: string; net: string }>(
        "SELECT l.ledger_id, sum(l.debit - l.credit)::text AS net FROM app.voucher_lines l JOIN app.vouchers v ON v.id = l.voucher_id WHERE v.status = 'posted' AND v.company_id = $1 GROUP BY l.ledger_id",
        [b.company],
      );
      expect(net.length).toBeGreaterThan(2);
      expect(net.every((n) => n.net === "0.00")).toBe(true);
    });
  });

  it("saving again replaces the lines, the header and the postings completely (no leftovers); the date can move too", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one(SET_ROUND_OFF, [b.roundOff]);
      const id = await invoice(s, b, { lines: [line(b.sales, "A", "1", "10.50"), line(b.sales, "B", "1", "5.25")] });
      await invoice(s, b, {
        id,
        date: "2026-07-01",
        due: "2026-07-31",
        reference: "PO-9",
        notes: "second version",
        party: b.supplier,
        lines: [line(b.sales, "Only", "2", "100.00")],
      });
      expect(await header(s, id)).toEqual({ kind: "sales", subtotal: "200.00", round_off: "0.00", total: "200.00" });
      expect(await s.q("SELECT description FROM app.invoice_lines WHERE voucher_id = $1", [id])).toEqual([
        { description: "Only" },
      ]);
      expect(await postings(s, id)).toEqual([
        [b.supplier, "200.00", "0.00"],
        [b.sales, "0.00", "200.00"],
      ]);
      expect(
        await s.one(
          "SELECT v.voucher_date::text AS d, i.due_date::text AS due, i.party_reference AS ref, i.notes, i.party_ledger_id AS party FROM app.vouchers v JOIN app.invoices i ON i.voucher_id = v.id WHERE v.id = $1",
          [id],
        ),
      ).toEqual({ d: "2026-07-01", due: "2026-07-31", ref: "PO-9", notes: "second version", party: b.supplier });
      // a due date before the NEW invoice date is refused (the date moved, the old due date no longer fits)
      expect(await tryInvoice(s, b, { id, date: "2026-08-01", due: "2026-07-31" })).toBe("kg_invalid_due_date");
    });
  });

  it("a refused save writes nothing: the existing draft is exactly as it was", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const id = await invoice(s, b, { lines: [line(b.sales, "Keep", "2", "50.00")] });
      expect(await tryInvoice(s, b, { id, lines: [line(b.sales, "Bad", "0.5", "33.33")] })).toBe(
        "kg_line_amount_inexact",
      );
      expect(await header(s, id)).toMatchObject({ total: "100.00" });
      expect(await s.q("SELECT description FROM app.invoice_lines WHERE voucher_id = $1", [id])).toEqual([
        { description: "Keep" },
      ]);
      expect(await postings(s, id)).toHaveLength(2);
    });
  });
});

describe("AC-5: the Round Off ledger", () => {
  it("an invoice that needs a round-off is refused until the company has chosen the ledger; a whole-rupee one never needs it", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const needs = { lines: [line(b.sales, "Odd", "1", "10.40")] };
      expect(await tryInvoice(s, b, needs)).toBe("kg_round_off_ledger_required");
      expect(
        await tryInvoice(s, b, { ...needs, kind: "purchase", lines: [line(b.purchases, "Odd", "1", "10.60")] }),
      ).toBe("kg_round_off_ledger_required");
      expect(await tryInvoice(s, b, { lines: [line(b.sales, "Whole", "1", "10.00")] })).toBe("OK");
      expect(await s.kg(SET_ROUND_OFF, [b.roundOff])).toBe("OK");
      expect(await tryInvoice(s, b, needs)).toBe("OK");
      expect(await s.q("SELECT 1 FROM app.vouchers WHERE company_id = $1", [b.company])).toHaveLength(2); // the refused ones left nothing
    });
  });

  it("the setting needs an active ledger of the company, can be changed, and applies to invoices saved afterwards only", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const needs = { lines: [line(b.sales, "Odd", "1", "10.40")] };
      expect(await s.kg(SET_ROUND_OFF, [null])).toBe("kg_invalid_argument");
      expect(await s.kg(SET_ROUND_OFF, ["00000000-0000-4000-8000-000000000000"])).toBe("kg_not_found");
      await s.one("SELECT app.set_ledger_active($1,false)", [b.cash]);
      expect(await s.kg(SET_ROUND_OFF, [b.cash])).toBe("kg_ledger_inactive");
      expect(await s.q("SELECT 1 FROM app.invoice_settings")).toHaveLength(0);

      await s.one(SET_ROUND_OFF, [b.roundOff]);
      const first = await invoice(s, b, needs);
      await s.one(SET_ROUND_OFF, [b.purchases]); // the company changes its mind
      expect(
        await s.one("SELECT round_off_ledger_id FROM app.invoice_settings WHERE company_id = $1", [b.company]),
      ).toEqual({
        round_off_ledger_id: b.purchases,
      });
      expect(await s.q("SELECT 1 FROM app.invoice_settings")).toHaveLength(1); // one row per company
      const second = await invoice(s, b, needs);
      expect((await postings(s, first)).map((p) => p[0])).toContain(b.roundOff); // saved before: unchanged
      expect((await postings(s, second)).map((p) => p[0])).toContain(b.purchases);
      const other = await books(s);
      expect(await s.kg(SET_ROUND_OFF, [b.roundOff])).toBe("kg_not_found"); // another company's ledger
      expect(other.roundOff).not.toBe(b.roundOff);
    });
  });

  it("a Round Off ledger deactivated after it was chosen blocks only the invoices that need it", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one(SET_ROUND_OFF, [b.roundOff]);
      await s.one("SELECT app.set_ledger_active($1,false)", [b.roundOff]);
      expect(await tryInvoice(s, b, { lines: [line(b.sales, "Odd", "1", "10.40")] })).toBe("kg_ledger_inactive");
      expect(await tryInvoice(s, b, { lines: [line(b.sales, "Whole", "1", "10.00")] })).toBe("OK");
    });
  });
});

describe("AC-6, AC-8: lifecycle: discard, post, number, reverse, replace", () => {
  it("posting assigns the next gapless number per kind and year from the voucher counters; each kind has its own series", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const [a, c] = [await invoice(s, b), await invoice(s, b)];
      const bill = await invoice(s, b, { kind: "purchase" });
      expect((await s.one<{ n: string }>(POST, [a])).n).toBe("1");
      expect((await s.one<{ n: string }>(POST, [c])).n).toBe("2");
      expect((await s.one<{ n: string }>(POST, [bill])).n).toBe("1"); // purchases have their own series
      expect((await s.one<{ n: string }>(POST, [a])).n).toBe("1"); // idempotent
      expect(await s.one("SELECT status, number, fy_id FROM app.vouchers WHERE id = $1", [a])).toEqual({
        status: "posted",
        number: "1",
        fy_id: b.fy,
      });
      expect(
        await s.q(
          "SELECT voucher_type, last_number::int AS n FROM app.voucher_sequences WHERE company_id = $1 ORDER BY 1",
          [b.company],
        ),
      ).toEqual([
        { voucher_type: "purchase", n: 1 },
        { voucher_type: "sales", n: 2 },
      ]);
    });
  });

  it("the number format (prefix, digits) is configurable for both kinds and applies to numbers given from now on", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const first = await invoice(s, b);
      expect((await s.one<{ n: string }>(POST, [first])).n).toBe("1");
      expect(await s.kg("SELECT app.set_voucher_number_format('sales','INV/',4)")).toBe("OK");
      expect(await s.kg("SELECT app.set_voucher_number_format('purchase','BILL-',3)")).toBe("OK");
      expect(await s.kg("SELECT app.set_voucher_number_format('bogus','',1)")).toBe("kg_invalid_voucher_type");
      expect(await s.kg("SELECT app.set_voucher_number_format('sales','bad prefix!',4)")).toBe(
        "kg_invalid_number_format",
      );
      const second = await invoice(s, b);
      const bill = await invoice(s, b, { kind: "purchase" });
      expect((await s.one<{ n: string }>(POST, [second])).n).toBe("INV/0002");
      expect((await s.one<{ n: string }>(POST, [bill])).n).toBe("BILL-001");
      expect(await s.one("SELECT number FROM app.vouchers WHERE id = $1", [first])).toEqual({ number: "1" }); // never renumbered
    });
  });

  it("CA-07: an invoice number is never reassigned: the counter moves up by one only, a duplicate is refused, a reversal takes the next number", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const first = await invoice(s, b);
      const second = await invoice(s, b);
      const n1 = (await s.one<{ n: string }>(POST, [first])).n;
      const n2 = (await s.one<{ n: string }>(POST, [second])).n;
      expect(n1).not.toBe(n2);
      const reversal = (await s.one<{ id: string }>(REVERSE, [second, "number check", "2026-06-20"])).id;
      expect(
        (await s.one<{ number: string }>("SELECT number FROM app.vouchers WHERE id = $1", [reversal])).number,
      ).toBe("3");
      // a discarded draft never held a number: nothing is freed or reused
      const draft = await invoice(s, b);
      await s.one("SELECT app.discard_voucher_draft($1)", [draft]);
      const next = await invoice(s, b);
      expect((await s.one<{ n: string }>(POST, [next])).n).toBe("4");
      await s.admin({ triggers: true });
      const counter =
        "UPDATE app.voucher_sequences SET last_number = $2 WHERE company_id = $1 AND voucher_type = 'sales'";
      expect(await s.kg(counter, [b.company, 1])).toBe("kg_number_never_reused");
      expect(await s.kg(counter, [b.company, 4])).toBe("kg_number_never_reused");
      expect(await s.kg(counter, [b.company, 9])).toBe("kg_number_never_reused");
      expect(await s.kg("UPDATE app.vouchers SET number = $2 WHERE id = $1", [second, n1])).not.toBe("OK"); // a duplicate number
    });
  });

  it("discarding a draft is a soft delete: the header and lines stay, it can no longer be edited or posted", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const id = await invoice(s, b);
      expect(await s.kg("SELECT app.discard_voucher_draft($1)", [id])).toBe("OK");
      expect(await s.q("SELECT 1 FROM app.invoices WHERE voucher_id = $1", [id])).toHaveLength(1);
      expect(await s.q("SELECT 1 FROM app.invoice_lines WHERE voucher_id = $1", [id])).toHaveLength(1);
      expect(await tryInvoice(s, b, { id })).toBe("kg_voucher_immutable");
      expect(await s.kg(POST, [id])).toBe("kg_voucher_immutable");
    });
  });

  it("a posted invoice cannot be edited; posting needs an open year and active ledgers, and a failed post burns no number", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const id = await invoice(s, b);
      const outside = await invoice(s, b, { date: "2025-12-31" });
      expect(await s.kg(POST, [outside])).toBe("kg_no_financial_year");
      await s.one("SELECT app.set_ledger_active($1,false)", [b.sales]);
      expect(await s.kg(POST, [id])).toBe("kg_ledger_inactive");
      await s.one("SELECT app.set_ledger_active($1,true)", [b.sales]);
      await s.one("SELECT app.set_financial_year_status($1,'locked',NULL)", [b.fy]);
      expect(await s.kg(POST, [id])).toBe("kg_fy_locked");
      await s.one("SELECT app.set_financial_year_status($1,'open','reopened to post the invoice again')", [b.fy]);
      expect((await s.one<{ n: string }>(POST, [id])).n).toBe("1"); // no number was burned by the refusals
      expect(await tryInvoice(s, b, { id })).toBe("kg_voucher_immutable");
    });
  });

  it("reverse then replace: the reversal mirrors the postings, the replacement copies header and lines, is editable and posts as an invoice", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one(SET_ROUND_OFF, [b.roundOff]);
      const original = await invoice(s, b, {
        due: "2026-07-15",
        reference: "PO-77",
        notes: "first notes",
        lines: [line(b.sales, "Widget", "3", "33.33"), line(b.sales, "Service", "1", "100.00")],
      });
      await s.one(POST, [original]);
      expect(await s.kg(REPLACE, [original])).toBe("kg_original_not_reversed");
      const reversal = (await s.one<{ id: string }>(REVERSE, [original, "wrong customer", "2026-06-20"])).id;
      // the reversal is a posted voucher of the same type with every side swapped; the invoice rows of the original are untouched
      expect(await s.one("SELECT voucher_type, status, number FROM app.vouchers WHERE id = $1", [reversal])).toEqual({
        voucher_type: "sales",
        status: "posted",
        number: "2",
      });
      expect(await postings(s, reversal)).toEqual([
        [b.customer, "0.00", "200.00"],
        [b.sales, "199.99", "0.00"],
        [b.roundOff, "0.01", "0.00"],
      ]);
      expect(await header(s, original)).toEqual({
        kind: "sales",
        subtotal: "199.99",
        round_off: "0.01",
        total: "200.00",
      });
      expect(await s.q("SELECT 1 FROM app.invoices WHERE voucher_id = $1", [reversal])).toHaveLength(0); // a reversal has no invoice header

      const replacement = (await s.one<{ id: string }>(REPLACE, [original])).id;
      expect(
        await s.one("SELECT voucher_type, status, number, replaces_voucher_id FROM app.vouchers WHERE id = $1", [
          replacement,
        ]),
      ).toEqual({
        voucher_type: "sales",
        status: "draft",
        number: null,
        replaces_voucher_id: original,
      });
      expect(
        await s.one(
          "SELECT kind, party_ledger_id AS party, due_date::text AS due, party_reference AS ref, notes, subtotal::text AS subtotal, round_off::text AS round_off, total::text AS total FROM app.invoices WHERE voucher_id = $1",
          [replacement],
        ),
      ).toEqual({
        kind: "sales",
        party: b.customer,
        due: "2026-07-15",
        ref: "PO-77",
        notes: "first notes",
        subtotal: "199.99",
        round_off: "0.01",
        total: "200.00",
      });
      expect(
        await s.q(
          "SELECT line_no, description, quantity::text AS quantity, rate::text AS rate, amount::text AS amount, ledger_id FROM app.invoice_lines WHERE voucher_id = $1 ORDER BY line_no",
          [replacement],
        ),
      ).toEqual([
        { line_no: 1, description: "Widget", quantity: "3.000", rate: "33.33", amount: "99.99", ledger_id: b.sales },
        { line_no: 2, description: "Service", quantity: "1.000", rate: "100.00", amount: "100.00", ledger_id: b.sales },
      ]);
      expect(await postings(s, replacement)).toEqual(await postings(s, original));
      expect(await s.kg(REPLACE, [original])).toBe("kg_replacement_exists");
      expect(await s.kg(REPLACE, [reversal])).toBe("kg_original_not_reversed"); // a reversal is never reversed, so never replaced

      // correct the quantity and post: it is an ordinary invoice again, with the next number
      expect(
        await tryInvoice(s, b, { id: replacement, due: "2026-07-15", lines: [line(b.sales, "Widget", "3", "30.00")] }),
      ).toBe("OK");
      expect((await s.one<{ n: string }>(POST, [replacement])).n).toBe("3");
      expect(await header(s, replacement)).toEqual({
        kind: "sales",
        subtotal: "90.00",
        round_off: "0.00",
        total: "90.00",
      });
      expect(await header(s, original)).toMatchObject({ total: "200.00" }); // the original is never touched
    });
  });

  it("the replacement of a purchase bill is a purchase draft again; a discarded replacement frees the slot", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const original = await invoice(s, b, { kind: "purchase", reference: "S-1" });
      await s.one(POST, [original]);
      await s.one(REVERSE, [original, "supplier corrected the bill", "2026-06-20"]);
      const r1 = (await s.one<{ id: string }>(REPLACE, [original])).id;
      expect((await header(s, r1)).kind).toBe("purchase");
      expect(await postings(s, r1)).toEqual([
        [b.supplier, "0.00", "100.00"],
        [b.purchases, "100.00", "0.00"],
      ]);
      await s.one("SELECT app.discard_voucher_draft($1)", [r1]);
      expect(await s.kg(REPLACE, [original])).toBe("OK");
    });
  });

  it("an ordinary voucher is replaced exactly as before: no invoice rows appear", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const lines = JSON.stringify([
        { ledger_id: b.cash, debit: "50.00" },
        { ledger_id: b.sales, credit: "50.00" },
      ]);
      const original = (await s.one<{ id: string }>(SAVE_VOUCHER, [null, "journal", "2026-06-15", "memo", lines, null]))
        .id;
      await s.one(POST, [original]);
      await s.one(REVERSE, [original, "ordinary correction", "2026-06-20"]);
      const replacement = (await s.one<{ id: string }>(REPLACE, [original])).id;
      expect(await s.q("SELECT 1 FROM app.voucher_lines WHERE voucher_id = $1", [replacement])).toHaveLength(2);
      expect(await s.q("SELECT 1 FROM app.invoices")).toHaveLength(0);
    });
  });

  it("a replacement draft whose original has lost its ledger can still be saved again through save_invoice_draft", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const original = await invoice(s, b);
      await s.one(POST, [original]);
      await s.one(REVERSE, [original, "ledger retired later", "2026-06-20"]);
      await s.one("SELECT app.set_ledger_active($1,false)", [b.sales]);
      const replacement = (await s.one<{ id: string }>(REPLACE, [original])).id;
      expect(await s.kg(POST, [replacement])).toBe("kg_ledger_inactive"); // copied lines still point at the retired ledger
      expect(await tryInvoice(s, b, { id: replacement, lines: [line(b.purchases, "Moved", "1", "100.00")] })).toBe(
        "OK",
      );
      expect((await s.one<{ n: string }>(POST, [replacement])).n).toBe("3");
    });
  });
});

describe("AC-8: immutability: even a superuser with triggers on cannot change a posted or discarded invoice", () => {
  it("header, lines and settings are protected by triggers; nothing is deleted or truncated", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one(SET_ROUND_OFF, [b.roundOff]);
      const posted = await invoice(s, b, { lines: [line(b.sales, "Widget", "3", "33.33")] });
      await s.one(POST, [posted]);
      const discarded = await invoice(s, b);
      await s.one("SELECT app.discard_voucher_draft($1)", [discarded]);
      const draft = await invoice(s, b);
      await s.admin({ triggers: true });
      await s.q("SET CONSTRAINTS ALL IMMEDIATE"); // a TRUNCATE refuses to run while deferred trigger events are pending
      for (const id of [posted, discarded]) {
        expect(await s.kg("UPDATE app.invoices SET notes = 'tamper' WHERE voucher_id = $1", [id])).toBe(
          "kg_voucher_immutable",
        );
        expect(
          await s.kg("UPDATE app.invoices SET total = 1.00, subtotal = 1.00, round_off = 0.00 WHERE voucher_id = $1", [
            id,
          ]),
        ).toBe("kg_voucher_immutable");
        expect(await s.kg("DELETE FROM app.invoice_lines WHERE voucher_id = $1", [id])).toBe("kg_voucher_immutable");
        expect(await s.kg("UPDATE app.invoice_lines SET description = 'tamper' WHERE voucher_id = $1", [id])).toBe(
          "kg_voucher_immutable",
        );
        expect(
          await s.kg(
            "INSERT INTO app.invoice_lines (voucher_id, line_no, company_id, description, quantity, rate, amount, ledger_id) VALUES ($1, 9, $2, 'extra', 1, 1.00, 1.00, $3)",
            [id, b.company, b.sales],
          ),
        ).toBe("kg_voucher_immutable");
        expect(await s.kg("DELETE FROM app.invoices WHERE voucher_id = $1", [id])).toBe("kg_no_delete");
      }
      // a draft is editable only through the function: nothing is ever deleted, and the identity of the row is fixed
      expect(await s.kg("DELETE FROM app.invoices WHERE voucher_id = $1", [draft])).toBe("kg_no_delete");
      expect(await s.kg("UPDATE app.invoices SET kind = 'purchase' WHERE voucher_id = $1", [draft])).toBe(
        "kg_immutable",
      );
      expect(
        await s.kg("UPDATE app.invoices SET company_id = gen_random_uuid() WHERE voucher_id = $1", [draft]),
      ).not.toBe("OK");
      expect(await s.kg("UPDATE app.invoice_lines SET description = 'tamper' WHERE voucher_id = $1", [draft])).toBe(
        "kg_immutable",
      );
      expect(await s.kg("UPDATE app.invoices SET due_date = '2026-01-01' WHERE voucher_id = $1", [draft])).toBe(
        "kg_invalid_due_date",
      );
      expect(await s.kg("DELETE FROM app.invoice_settings WHERE company_id = $1", [b.company])).toBe("kg_no_delete");
      expect(await s.kg("TRUNCATE app.invoices CASCADE")).toBe("kg_no_delete");
      // a plain TRUNCATE of invoice_lines is refused by Postgres itself since the credit/debit-note lines reference it (D-068)
      expect(await s.kg("TRUNCATE app.invoice_lines CASCADE")).toBe("kg_no_delete");
      expect(await s.kg("TRUNCATE app.invoice_settings")).toBe("kg_no_delete");
      // a header cannot be created for a voucher of another type, nor for a posted one
      const journal = (
        await s.one<{ id: string }>(
          "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'journal','2026-06-01') RETURNING id",
          [b.company],
        )
      ).id;
      const insertHeader = (id: string, kind: string) =>
        s.kg(
          "INSERT INTO app.invoices (voucher_id, company_id, kind, party_ledger_id, subtotal, round_off, total) VALUES ($1,$2,$3,$4,100.00,0.00,100.00)",
          [id, b.company, kind, b.customer],
        );
      expect(await insertHeader(journal, "sales")).toBe("kg_invalid_invoice_kind");
      expect(await insertHeader(posted, "sales")).toBe("kg_voucher_immutable"); // a posted voucher takes no new header
      expect(await s.one("SELECT notes FROM app.invoices WHERE voucher_id = $1", [posted])).toEqual({ notes: null });
      expect(await header(s, posted)).toEqual({ kind: "sales", subtotal: "99.99", round_off: "0.01", total: "100.00" });
    });
  });

  it("the application role has no direct write access to any invoice table (only the functions write)", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one(SET_ROUND_OFF, [b.roundOff]);
      const id = await invoice(s, b);
      for (const sql of [
        "UPDATE app.invoices SET notes = 'x' WHERE voucher_id = $1",
        "DELETE FROM app.invoices WHERE voucher_id = $1",
        "UPDATE app.invoice_lines SET description = 'x' WHERE voucher_id = $1",
        "DELETE FROM app.invoice_lines WHERE voucher_id = $1",
        "UPDATE app.invoice_settings SET round_off_ledger_id = (SELECT id FROM app.ledgers LIMIT 1) WHERE $1::uuid IS NOT NULL",
        "DELETE FROM app.invoice_settings WHERE $1::uuid IS NOT NULL",
      ]) {
        expect(await s.kg(sql, [id]), sql).toBe("42501");
      }
      for (const table of ["invoices", "invoice_lines", "invoice_settings"]) {
        expect(await s.kg(`TRUNCATE app.${table}`), table).toBe("42501");
      }
      for (const sql of [
        "INSERT INTO app.invoices (voucher_id, company_id, kind, party_ledger_id, subtotal, round_off, total) VALUES ($1, app.current_company_id(), 'sales', gen_random_uuid(), 1, 0, 1)",
        "INSERT INTO app.invoice_lines (voucher_id, line_no, company_id, description, quantity, rate, amount, ledger_id) VALUES ($1, 5, app.current_company_id(), 'x', 1, 1, 1, gen_random_uuid())",
        "INSERT INTO app.invoice_settings (company_id, round_off_ledger_id) VALUES (app.current_company_id(), $1)",
      ]) {
        expect(await s.kg(sql, [id]), sql).toBe("42501");
      }
    });
  });
});

describe("AC-9: permissions and tenant isolation", () => {
  it("Owner, Admin and Accountant create and post; Data Entry drafts but cannot post; Viewer and Auditor only read", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const expected: Record<string, { create: boolean; post: boolean; reverse: boolean }> = {
        Owner: { create: true, post: true, reverse: true },
        Admin: { create: true, post: true, reverse: true },
        Accountant: { create: true, post: true, reverse: true },
        "Data Entry": { create: true, post: false, reverse: false },
        Viewer: { create: false, post: false, reverse: false },
        Auditor: { create: false, post: false, reverse: false },
      };
      for (const [role, want] of Object.entries(expected)) {
        await s.as(b.user.id, b.company);
        const toPost = await invoice(s, b);
        const toDiscard = await invoice(s, b, { kind: "purchase" });
        const toReverse = await invoice(s, b);
        await s.one(POST, [toReverse]);
        const person = await s.user(role.replace(/\W/g, ""));
        await s.member(b.company, person.id, role);
        await s.as(person.id, b.company);
        // every one of them reads invoices (vouchers.view)
        expect((await s.q("SELECT 1 FROM app.invoices")).length > 0, `${role} reads headers`).toBe(true);
        expect((await s.q("SELECT 1 FROM app.invoice_lines")).length > 0, `${role} reads lines`).toBe(true);
        expect(await tryInvoice(s, b), `${role} creates`).toBe(want.create ? "OK" : "kg_forbidden");
        expect(await tryInvoice(s, b, { id: toPost }), `${role} edits`).toBe(want.create ? "OK" : "kg_forbidden");
        expect(await s.kg("SELECT app.discard_voucher_draft($1)", [toDiscard]), `${role} discards`).toBe(
          want.create ? "OK" : "kg_forbidden",
        );
        expect(await s.kg(POST, [toPost]), `${role} posts`).toBe(want.post ? "OK" : "kg_forbidden");
        expect(await s.kg(REVERSE, [toReverse, "role matrix check", "2026-06-20"]), `${role} reverses`).toBe(
          want.reverse ? "OK" : "kg_forbidden",
        );
        expect(await s.kg(REPLACE, [toReverse]), `${role} replaces`).toBe(
          // only those who reversed it have a reversed original; the rest are stopped before or after the permission check
          want.create ? (want.reverse ? "OK" : "kg_original_not_reversed") : "kg_forbidden",
        );
      }
    });
  });

  it("the Round Off setting needs company.update: Owner and Admin may, Accountant, Data Entry, Viewer and Auditor may not", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      for (const [role, allowed] of [
        ["Owner", true],
        ["Admin", true],
        ["Accountant", false],
        ["Data Entry", false],
        ["Viewer", false],
        ["Auditor", false],
      ] as const) {
        const person = await s.user(role.replace(/\W/g, ""));
        await s.member(b.company, person.id, role);
        await s.as(person.id, b.company);
        expect(await s.kg(SET_ROUND_OFF, [b.roundOff]), role).toBe(allowed ? "OK" : "kg_forbidden");
      }
    });
  });

  it("outsiders and suspended members see nothing and can neither save nor set the ledger; no company context does nothing", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one(SET_ROUND_OFF, [b.roundOff]);
      const id = await invoice(s, b);
      const outsider = await s.user("outsider");
      await s.as(outsider.id, b.company); // a forged company context
      for (const table of ["invoices", "invoice_lines", "invoice_settings"]) {
        expect(await s.q(`SELECT 1 FROM app.${table}`), table).toHaveLength(0);
      }
      expect(await tryInvoice(s, b)).toBe("kg_forbidden");
      expect(await s.kg(SET_ROUND_OFF, [b.roundOff])).toBe("kg_forbidden");
      expect(await tryInvoice(s, b, { id })).toBe("kg_forbidden");
      const suspended = await s.user("suspended");
      await s.member(b.company, suspended.id, "Owner", "suspended");
      await s.as(suspended.id, b.company);
      expect(await s.q("SELECT 1 FROM app.invoices")).toHaveLength(0);
      expect(await tryInvoice(s, b)).toBe("kg_forbidden");
      await s.as(b.user.id); // no company selected
      expect(await s.q("SELECT 1 FROM app.invoices")).toHaveLength(0);
      expect(await tryInvoice(s, b)).toBe("kg_forbidden");
    });
  });

  it("one company never sees or touches another company's invoices, lines or Round Off setting", async () => {
    await scenario(async (s) => {
      const a = await books(s);
      await s.one(SET_ROUND_OFF, [a.roundOff]);
      const draft = await invoice(s, a);
      const posted = await invoice(s, a);
      await s.one(POST, [posted]);
      const b = await books(s); // switches the context to company B's Owner
      for (const [table, column] of [
        ["invoices", "voucher_id"],
        ["invoice_lines", "voucher_id"],
      ]) {
        expect(
          await s.q(`SELECT 1 FROM app.${table} WHERE ${column} = ANY($1::uuid[])`, [[draft, posted]]),
          table,
        ).toHaveLength(0);
      }
      expect(await s.q("SELECT 1 FROM app.invoice_settings")).toHaveLength(0);
      expect(await tryInvoice(s, b, { id: draft })).toBe("kg_not_found");
      expect(await s.kg("SELECT app.discard_voucher_draft($1)", [draft])).toBe("kg_not_found");
      expect(await s.kg(POST, [draft])).toBe("kg_not_found");
      expect(await s.kg(REVERSE, [posted, "cross company", "2026-06-20"])).toBe("kg_not_found");
      expect(await s.kg(REPLACE, [posted])).toBe("kg_not_found");
      expect(await tryInvoice(s, b, { party: a.customer })).toBe("kg_not_found");
      expect(await tryInvoice(s, b, { lines: [line(a.sales, "foreign ledger", "1", "10")] })).toBe("kg_not_found");
      expect(await s.kg(SET_ROUND_OFF, [a.roundOff])).toBe("kg_not_found");
      await s.as(a.user.id, a.company);
      expect(await s.q("SELECT 1 FROM app.invoices WHERE company_id = $1", [a.company])).toHaveLength(2);
      expect(await s.q("SELECT 1 FROM app.invoice_settings WHERE company_id = $1", [a.company])).toHaveLength(1);
    });
  });
});

describe("AC-10: audit", () => {
  it("every header, line and setting change is captured with the actor, the company and the voucher id as the entity", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one(SET_ROUND_OFF, [b.roundOff]);
      const id = await invoice(s, b, {
        lines: [line(b.sales, "Widget", "3", "33.33"), line(b.sales, "Service", "1", "100.00")],
      });
      await invoice(s, b, { id, notes: "edited", lines: [line(b.sales, "Only", "1", "100.00")] });
      await s.one(POST, [id]);
      await s.one(SET_ROUND_OFF, [b.purchases]);
      await s.admin();
      const rows = await s.q<{
        entity_type: string;
        action: string;
        entity_id: string | null;
        actor_user_id: string | null;
        company_id: string | null;
        after: Record<string, unknown> | null;
      }>(
        "SELECT entity_type, action, entity_id, actor_user_id, company_id, after FROM app.audit_log WHERE company_id = $1 AND entity_type IN ('invoices','invoice_lines','invoice_settings') ORDER BY id",
        [b.company],
      );
      const count = (t: string, a: string) => rows.filter((r) => r.entity_type === t && r.action === a).length;
      expect(count("invoices", "insert")).toBe(1);
      expect(count("invoices", "update")).toBe(1); // the edit (posting changes the voucher, not the header)
      expect(count("invoice_lines", "insert")).toBe(3); // two, then the single replacement line
      expect(count("invoice_lines", "delete")).toBe(2); // the two first lines were replaced
      expect(count("invoice_settings", "insert")).toBe(1);
      expect(count("invoice_settings", "update")).toBe(1);
      for (const r of rows) {
        expect(r.company_id, r.entity_type).toBe(b.company);
        expect(r.actor_user_id, r.entity_type).toBe(b.user.id);
      }
      for (const r of rows.filter((x) => x.entity_type !== "invoice_settings"))
        expect(r.entity_id, r.entity_type).toBe(id);
      const edit = rows.find((r) => r.entity_type === "invoices" && r.action === "update");
      expect(edit?.after).toMatchObject({ notes: "edited", total: 100 }); // a JSON number: the image is business data, not money logic
    });
  });
});

describe("concurrency", () => {
  it("two CONCURRENT postings of invoices get distinct gapless numbers (real committed transactions)", async () => {
    const f = await createFixture();
    try {
      const admin = await connect("admin");
      let party = "";
      let income = "";
      try {
        await admin.query("BEGIN");
        await admin.query("SET LOCAL session_replication_role = replica");
        await admin.query(
          "INSERT INTO app.financial_years (company_id, label, start_date, end_date) VALUES ($1,'c-fy','2026-04-01','2027-03-31')",
          [f.companyX],
        );
        const assets = (
          await admin.query(
            "INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,'Assets','asset') RETURNING id",
            [f.companyX],
          )
        ).rows[0].id as string;
        const incomeGroup = (
          await admin.query(
            "INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,'Income','income') RETURNING id",
            [f.companyX],
          )
        ).rows[0].id as string;
        party = (
          await admin.query(
            "INSERT INTO app.ledgers (company_id, group_id, name, party_kind) VALUES ($1,$2,'Customer','customer') RETURNING id",
            [f.companyX, assets],
          )
        ).rows[0].id as string;
        income = (
          await admin.query(
            "INSERT INTO app.ledgers (company_id, group_id, name) VALUES ($1,$2,'Sales') RETURNING id",
            [f.companyX, incomeGroup],
          )
        ).rows[0].id as string;
        await admin.query("COMMIT");
      } finally {
        await admin.end();
      }
      const saveDraft = async (): Promise<string> => {
        const c = await connect("runtime");
        try {
          await c.query("BEGIN");
          await setContext(c, { userId: f.userA, companyId: f.companyX });
          const r = await c.query(SAVE, [
            null,
            "sales",
            party,
            "2026-06-01",
            null,
            null,
            null,
            JSON.stringify([line(income, "Concurrent goods", "2", "50.00")]),
            null,
          ]);
          await c.query("COMMIT");
          return r.rows[0].id as string;
        } finally {
          await c.end();
        }
      };
      const ids = [await saveDraft(), await saveDraft()];
      const post = async (id: string) => {
        const c = await connect("runtime");
        try {
          await c.query("BEGIN");
          await setContext(c, { userId: f.userA, companyId: f.companyX });
          const r = await c.query(POST, [id]);
          await new Promise((res) => setTimeout(res, 300)); // hold the transaction open so the two overlap
          await c.query("COMMIT");
          return r.rows[0].n as string;
        } catch (error) {
          await c.query("ROLLBACK").catch(() => undefined);
          return (error as Error).message;
        } finally {
          await c.end();
        }
      };
      const numbers = await Promise.all(ids.map(post));
      expect([...numbers].sort()).toEqual(["1", "2"]);
    } finally {
      await f.cleanup();
    }
  });
});
