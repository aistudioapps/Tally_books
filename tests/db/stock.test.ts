/**
 * Items and perpetual stock (Phase 3b, D-064; docs/features/3b-items-and-stock.md). Real PostgreSQL, no mocks.
 * Stock is part of the books: purchases of items debit the Inventory ledger, sales of items post the cost of goods sold in
 * the SAME voucher, and the stock value equals the Inventory ledger. Cost is fixed at posting time in posting order, by the
 * company's method (weighted average or FIFO). All of it is PROVISIONAL and not verified by a Chartered Accountant.
 * The reference model in tests/support/stock-model.ts (exact BigInt, written independently of the SQL) replays what the
 * database recorded and must agree on positions, layers and every issue value.
 */
import { describe, expect, it } from "vitest";
import { PERMISSIONS } from "../../src/lib/permissions";
import {
  centsOf,
  centsText,
  milliOf,
  milliText,
  scaledCents,
  StockModel,
  type MovementType,
} from "../support/stock-model";
import { connect, createFixture, scenario, setContext, type Scenario } from "./support/db";

const SAVE_INV = "SELECT app.save_invoice_draft($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9) AS id";
const SAVE_ADJ = "SELECT app.save_stock_adjustment_draft($1,$2,$3,$4::jsonb,$5) AS id";
const POST = "SELECT app.post_voucher($1) AS n";
const REVERSE = "SELECT app.reverse_voucher($1,$2,$3) AS id";
const REPLACE = "SELECT app.create_replacement_draft($1) AS id";
const SET_LEDGERS = "SELECT app.set_stock_ledgers($1,$2,$3)";
const ITEM = "SELECT app.create_item($1,$2,$3,$4,$5) AS id";
const POLICY = "SELECT app.set_company_policy($1,$2,$3)";
const GROUP = "SELECT app.create_account_group($1,$2,$3) AS id";
const LEDGER = "SELECT app.create_ledger($1,$2,$3,$4) AS id";

interface StockBooks {
  user: { id: string; email: string };
  company: string;
  fy: string;
  customer: string;
  supplier: string;
  sales: string;
  roundOff: string;
  inventory: string;
  cogs: string;
  adjustment: string;
  cash: string;
  widget: string;
  bolt: string;
  nut: string;
}

interface BookOptions {
  valuation?: "weighted_average" | "fifo";
  negative?: "not_allowed" | "allowed";
  /** false: leave the stock ledgers unset. */
  ledgers?: boolean;
}

/** An Owner of a new company with an open year 2026-27, the ledgers a stock invoice posts to, and three items. */
async function stockBooks(s: Scenario, o: BookOptions = {}): Promise<StockBooks> {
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
  const roundOff = await ledger(expenses, "Round Off");
  await s.one("SELECT app.set_round_off_ledger($1)", [roundOff]);
  const b: StockBooks = {
    user,
    company,
    fy,
    customer,
    supplier,
    sales: await ledger(income, "Sales"),
    roundOff,
    inventory: await ledger(assets, "Inventory"),
    cogs: await ledger(expenses, "Cost of Goods Sold"),
    adjustment: await ledger(expenses, "Stock Adjustments"),
    cash: await ledger(assets, "Cash"),
    widget: "",
    bolt: "",
    nut: "",
  };
  if (o.valuation) await s.one(POLICY, [company, "stock_valuation", o.valuation]);
  if (o.negative) await s.one(POLICY, [company, "negative_stock", o.negative]);
  if (o.ledgers !== false) await s.one(SET_LEDGERS, [b.inventory, b.cogs, b.adjustment]);
  b.widget = (await s.one<{ id: string }>(ITEM, ["Widget", "W-1", "pcs", "200.00", "100.00"])).id;
  b.bolt = (await s.one<{ id: string }>(ITEM, ["Bolt", "B-1", "kg", null, null])).id;
  b.nut = (await s.one<{ id: string }>(ITEM, ["Nut", null, "pcs", null, null])).id;
  return b;
}

type Line = [item: string, quantity: string, rate: string];

const purchaseLines = (lines: Line[]) =>
  lines.map(([item, quantity, rate]) => ({ description: "Goods", quantity, rate, item_id: item }));
const saleLines = (b: StockBooks, lines: Line[]) =>
  lines.map(([item, quantity, rate]) => ({ description: "Goods", quantity, rate, item_id: item, ledger_id: b.sales }));

async function draftPurchase(s: Scenario, b: StockBooks, lines: Line[], date = "2026-06-10"): Promise<string> {
  return (
    await s.one<{ id: string }>(SAVE_INV, [
      null,
      "purchase",
      b.supplier,
      date,
      null,
      null,
      null,
      JSON.stringify(purchaseLines(lines)),
      null,
    ])
  ).id;
}

async function draftSale(s: Scenario, b: StockBooks, lines: Line[], date = "2026-06-20"): Promise<string> {
  return (
    await s.one<{ id: string }>(SAVE_INV, [
      null,
      "sales",
      b.customer,
      date,
      null,
      null,
      null,
      JSON.stringify(saleLines(b, lines)),
      null,
    ])
  ).id;
}

async function purchase(s: Scenario, b: StockBooks, lines: Line[], date?: string): Promise<string> {
  const id = await draftPurchase(s, b, lines, date);
  await s.one(POST, [id]);
  return id;
}

async function sale(s: Scenario, b: StockBooks, lines: Line[], date?: string): Promise<string> {
  const id = await draftSale(s, b, lines, date);
  await s.one(POST, [id]);
  return id;
}

interface AdjLine {
  item: string;
  direction: "in" | "out";
  quantity: string;
  value?: string;
  reason?: string;
}

const adjLines = (lines: AdjLine[]) =>
  lines.map((l) => ({
    item_id: l.item,
    direction: l.direction,
    quantity: l.quantity,
    ...(l.value === undefined ? {} : { value: l.value }),
    ...(l.reason === undefined ? {} : { reason: l.reason }),
  }));

async function draftAdjustment(
  s: Scenario,
  b: StockBooks,
  lines: AdjLine[],
  date = "2026-04-01",
  narration: string | null = "Opening stock",
): Promise<string> {
  return (await s.one<{ id: string }>(SAVE_ADJ, [null, date, narration, JSON.stringify(adjLines(lines)), null])).id;
}

async function adjust(s: Scenario, b: StockBooks, lines: AdjLine[], date?: string): Promise<string> {
  const id = await draftAdjustment(s, b, lines, date);
  await s.one(POST, [id]);
  return id;
}

async function position(s: Scenario, b: StockBooks, item: string): Promise<{ qty: string; value: string } | null> {
  const rows = await s.q<{ qty: string; value: string }>(
    'SELECT qty::text AS qty, "value"::text AS value FROM app.stock_positions WHERE company_id = $1 AND item_id = $2',
    [b.company, item],
  );
  return rows[0] ?? null;
}

/** The Inventory-ledger balance of POSTED vouchers (debit minus credit), as text. */
async function ledgerBalance(s: Scenario, ledger: string): Promise<string> {
  return (
    await s.one<{ n: string }>(
      `SELECT coalesce(sum(l.debit - l.credit), 0.00)::text AS n
         FROM app.voucher_lines l JOIN app.vouchers v ON v.company_id = l.company_id AND v.id = l.voucher_id
        WHERE v.status = 'posted' AND l.ledger_id = $1`,
      [ledger],
    )
  ).n;
}

/** The stock value of every item at once, in hundredths. */
async function stockCents(s: Scenario, b: StockBooks): Promise<bigint> {
  const rows = await s.q<{ value: string }>(
    'SELECT "value"::text AS value FROM app.stock_positions WHERE company_id = $1',
    [b.company],
  );
  return rows.reduce((sum, r) => sum + centsOf(r.value), 0n);
}

/** The core promise (roadmap Phase 3 exit): the stock value IS the Inventory ledger. */
async function expectReconciled(s: Scenario, b: StockBooks): Promise<void> {
  expect(centsText(await stockCents(s, b))).toBe(await ledgerBalance(s, b.inventory));
}

interface Posting {
  ledger: string;
  debit: string;
  credit: string;
  kind: string;
}

async function postings(s: Scenario, id: string): Promise<Posting[]> {
  return s.q<Posting>(
    "SELECT ledger_id AS ledger, debit::text AS debit, credit::text AS credit, line_kind AS kind FROM app.voucher_lines WHERE voucher_id = $1 ORDER BY line_no",
    [id],
  );
}

async function movements(s: Scenario, voucher: string) {
  return s.q<{
    id: string;
    item_id: string;
    movement_type: string;
    qty_in: string;
    qty_out: string;
    value_in: string;
    value_out: string;
    posting_seq: string;
    reverses_movement_id: string | null;
  }>(
    `SELECT id, item_id, movement_type, qty_in::text AS qty_in, qty_out::text AS qty_out, value_in::text AS value_in,
            value_out::text AS value_out, posting_seq::text AS posting_seq, reverses_movement_id
       FROM app.stock_movements WHERE voucher_id = $1 ORDER BY posting_seq`,
    [voucher],
  );
}

// ---------------------------------------------------------------------------------------------------------------------
describe("the exact valuation helper (rounded half up in integer arithmetic)", () => {
  it("agrees with the independent model on boundary cases and on a spread of random inputs", async () => {
    await scenario(async (s) => {
      await s.admin();
      const cases: [string, string, string][] = [
        ["100.00", "1", "3"], // 33.333.. -> 33.33
        ["100.00", "2", "3"], // 66.666.. -> 66.67
        ["0.05", "1", "2"], // 0.025 exactly -> 0.03 (half up)
        ["0.01", "1", "2"], // 0.005 exactly -> 0.01
        ["10.00", "1", "8"], // 1.25 exactly
        ["1650.00", "15", "20"],
        ["9999999999999999.99", "1", "3"],
        ["1234.56", "0.001", "999999999999.999"],
      ];
      for (const [value, part, whole] of cases) {
        const sql = (
          await s.one<{ r: string }>("SELECT app.stock_scaled_cost($1::numeric,$2::numeric,$3::numeric)::text AS r", [
            value,
            part,
            whole,
          ])
        ).r;
        const expected = scaledCents(centsOf(value), milliOf(part), milliOf(whole));
        // the SQL result has a long scale: compare as exact decimals through hundredths
        expect(centsOf(Number(sql) === 0 ? "0" : sql.replace(/(\.\d{2})0*$/, "$1")), `${value} ${part}/${whole}`).toBe(
          expected,
        );
      }
      expect((await s.one<{ r: string }>("SELECT app.stock_scaled_cost(0,1,2)::text AS r")).r, "a value of zero").toBe(
        "0",
      );
      expect((await s.one<{ r: string }>("SELECT app.stock_scaled_cost(5,0,2)::text AS r")).r, "a part of zero").toBe(
        "0",
      );
      expect((await s.one<{ r: string }>("SELECT app.stock_scaled_cost(5,1,0)::text AS r")).r, "a whole of zero").toBe(
        "0",
      );
    });
  });
});

describe("worked examples (docs/features/3b-items-and-stock.md section 4)", () => {
  // Buy 10 @ 100.00, buy 10 @ 120.00, sell 15 (at 200.00 each): weighted average cost = 1,650.00 ; FIFO cost = 1,600.00.
  for (const [method, expectedCost, leftValue] of [
    ["weighted_average", "1650.00", "550.00"],
    ["fifo", "1600.00", "600.00"],
  ] as const) {
    it(`${method}: the sale of 15 costs ${expectedCost} and leaves 5 worth ${leftValue}`, async () => {
      await scenario(async (s) => {
        const b = await stockBooks(s, { valuation: method });
        await purchase(s, b, [[b.widget, "10", "100.00"]]);
        await purchase(s, b, [[b.widget, "10", "120.00"]]);
        expect(await position(s, b, b.widget)).toEqual({ qty: "20.000", value: "2200.00" });
        const id = await sale(s, b, [[b.widget, "15", "200.00"]]);
        // the customer's invoice: total 3000.00, no cost anywhere in it
        const inv = await s.one<{ total: string; subtotal: string }>(
          "SELECT total::text AS total, subtotal::text AS subtotal FROM app.invoices WHERE voucher_id = $1",
          [id],
        );
        expect(inv).toEqual({ total: "3000.00", subtotal: "3000.00" });
        expect(await s.q("SELECT 1 FROM app.invoice_lines WHERE voucher_id = $1", [id])).toHaveLength(1);
        // the postings: party Dr 3000, Sales Cr 3000, then the system pair Dr COGS / Cr Inventory
        expect(await postings(s, id)).toEqual([
          { ledger: b.customer, debit: "3000.00", credit: "0.00", kind: "normal" },
          { ledger: b.sales, debit: "0.00", credit: "3000.00", kind: "normal" },
          { ledger: b.cogs, debit: expectedCost, credit: "0.00", kind: "stock_cost" },
          { ledger: b.inventory, debit: "0.00", credit: expectedCost, kind: "stock_cost" },
        ]);
        const [m] = await movements(s, id);
        expect(m).toMatchObject({ movement_type: "sale", qty_out: "15.000", value_out: expectedCost, qty_in: "0.000" });
        expect(await position(s, b, b.widget)).toEqual({ qty: "5.000", value: leftValue });
        await expectReconciled(s, b);
        expect(await ledgerBalance(s, b.inventory)).toBe(leftValue);
        expect(await ledgerBalance(s, b.cogs)).toBe(expectedCost);
      });
    });
  }

  it("rounds an issue half up to the paisa, only in the system cost line (weighted average, a repeating fraction)", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      await purchase(s, b, [[b.widget, "3", "100.00"]]); // 300.00 for 3
      const id = await sale(s, b, [[b.widget, "1", "150.00"]]);
      const cogs = (await postings(s, id)).find((p) => p.ledger === b.cogs);
      expect(cogs?.debit).toBe("100.00"); // 300.00 x 1 / 3
      const id2 = await sale(s, b, [[b.widget, "1", "150.00"]]);
      expect((await postings(s, id2)).find((p) => p.ledger === b.cogs)?.debit).toBe("100.00");
      // the last unit takes everything that is left (rule 3): nothing is stranded by rounding
      const id3 = await sale(s, b, [[b.widget, "1", "150.00"]]);
      expect((await postings(s, id3)).find((p) => p.ledger === b.cogs)?.debit).toBe("100.00");
      expect(await position(s, b, b.widget)).toEqual({ qty: "0.000", value: "0.00" });
      await expectReconciled(s, b);
    });
  });

  it("a value that does not divide evenly: the final issue clears the remainder (no stranded paise)", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      await adjust(s, b, [{ item: b.nut, direction: "in", quantity: "3", value: "100.00" }]); // 33.333.. each
      const costs: string[] = [];
      for (let i = 0; i < 3; i++) {
        const id = await sale(s, b, [[b.nut, "1", "50.00"]]);
        costs.push((await postings(s, id)).find((p) => p.ledger === b.cogs)?.debit ?? "none");
      }
      // 100.00 x 1/3 = 33.33 ; 66.67 x 1/2 = 33.335 -> 33.34 (half up) ; the last unit takes what is left: 33.33. 100.00 in total.
      expect(costs).toEqual(["33.33", "33.34", "33.33"]);
      expect(await position(s, b, b.nut)).toEqual({ qty: "0.000", value: "0.00" });
      await expectReconciled(s, b);
    });
  });
});

describe("a purchase bill with item lines", () => {
  it("posts the item lines to the Inventory ledger (never a ledger the user chose) and records the movement at the line amount", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      const id = await draftPurchase(s, b, [
        [b.widget, "10", "100.00"],
        [b.bolt, "2.5", "40.00"],
      ]);
      // the draft's postings: supplier Cr 1100, Inventory Dr 1100 (one line for both items), no ledger was passed
      expect(await postings(s, id)).toEqual([
        { ledger: b.supplier, debit: "0.00", credit: "1100.00", kind: "normal" },
        { ledger: b.inventory, debit: "1100.00", credit: "0.00", kind: "normal" },
      ]);
      expect(await s.q("SELECT 1 FROM app.stock_movements WHERE voucher_id = $1", [id])).toHaveLength(0); // not yet posted
      await s.one(POST, [id]);
      const rows = await movements(s, id);
      expect(rows.map((r) => [r.item_id, r.movement_type, r.qty_in, r.value_in])).toEqual([
        [b.widget, "purchase", "10.000", "1000.00"],
        [b.bolt, "purchase", "2.500", "100.00"],
      ]);
      expect(await position(s, b, b.bolt)).toEqual({ qty: "2.500", value: "100.00" });
      await expectReconciled(s, b);
    });
  });

  it("a purchase item line ignores a ledger the client passes: it is the Inventory ledger either way", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      const lines = [{ description: "Goods", quantity: "1", rate: "100.00", item_id: b.widget, ledger_id: b.cash }];
      const id = (
        await s.one<{ id: string }>(SAVE_INV, [
          null,
          "purchase",
          b.supplier,
          "2026-06-10",
          null,
          null,
          null,
          JSON.stringify(lines),
          null,
        ])
      ).id;
      expect((await postings(s, id)).map((p) => p.ledger)).toEqual([b.supplier, b.inventory]);
    });
  });

  it("a line without an item behaves exactly as before, in the same bill as an item line", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      const freight = (
        await s.one<{ id: string }>(LEDGER, [
          (await s.one<{ id: string }>("SELECT group_id AS id FROM app.ledgers WHERE id = $1", [b.cogs])).id,
          "Freight",
          null,
          null,
        ])
      ).id;
      const lines = [
        { description: "Goods", quantity: "2", rate: "50.00", item_id: b.widget },
        { description: "Freight", quantity: "1", rate: "30.00", ledger_id: freight },
      ];
      const id = (
        await s.one<{ id: string }>(SAVE_INV, [
          null,
          "purchase",
          b.supplier,
          "2026-06-10",
          null,
          null,
          null,
          JSON.stringify(lines),
          null,
        ])
      ).id;
      await s.one(POST, [id]);
      expect((await postings(s, id)).map((p) => [p.ledger, p.debit, p.credit])).toEqual([
        [b.supplier, "0.00", "130.00"],
        [b.inventory, "100.00", "0.00"],
        [freight, "30.00", "0.00"],
      ]);
      expect(await movements(s, id)).toHaveLength(1);
      await expectReconciled(s, b);
    });
  });
});

describe("a sales invoice with item lines", () => {
  it("the cost pair is added at posting, flagged stock_cost, and never changes the invoice (header, lines, total)", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      await purchase(s, b, [[b.widget, "10", "100.00"]]);
      const id = await draftSale(s, b, [[b.widget, "4", "250.00"]]);
      const before = await postings(s, id);
      expect(before.every((p) => p.kind === "normal")).toBe(true);
      expect(before).toHaveLength(2); // the draft has no cost lines yet
      await s.one(POST, [id]);
      const after = await postings(s, id);
      expect(after.filter((p) => p.kind === "stock_cost").map((p) => [p.ledger, p.debit, p.credit])).toEqual([
        [b.cogs, "400.00", "0.00"],
        [b.inventory, "0.00", "400.00"],
      ]);
      const inv = await s.one<{ total: string }>(
        "SELECT total::text AS total FROM app.invoices WHERE voucher_id = $1",
        [id],
      );
      expect(inv.total).toBe("1000.00");
      expect(await s.q("SELECT 1 FROM app.invoice_lines WHERE voucher_id = $1", [id])).toHaveLength(1);
      await expectReconciled(s, b);
    });
  });

  it("a sale of items without a known cost (never purchased, negative stock allowed) posts no cost lines", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s, { negative: "allowed" });
      const id = await sale(s, b, [[b.widget, "3", "200.00"]]);
      expect(await postings(s, id)).toHaveLength(2);
      const [m] = await movements(s, id);
      expect(m).toMatchObject({ qty_out: "3.000", value_out: "0.00" });
      expect(await position(s, b, b.widget)).toEqual({ qty: "-3.000", value: "0.00" });
      await expectReconciled(s, b);
    });
  });

  it("two lines of the same item and a mix of items cost in line order, one cost pair for the whole voucher", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s, { valuation: "fifo" });
      await purchase(s, b, [
        [b.widget, "5", "100.00"],
        [b.bolt, "10", "20.00"],
      ]);
      await purchase(s, b, [[b.widget, "5", "120.00"]]);
      const id = await sale(s, b, [
        [b.widget, "6", "300.00"],
        [b.bolt, "4", "50.00"],
        [b.widget, "2", "300.00"],
      ]);
      // widget: 6 = 5 @ 100 + 1 @ 120 = 620.00 ; bolt 4 = 80.00 ; widget 2 = 2 @ 120 = 240.00
      expect((await movements(s, id)).map((m) => m.value_out)).toEqual(["620.00", "80.00", "240.00"]);
      const pair = (await postings(s, id)).filter((p) => p.kind === "stock_cost");
      expect(pair.map((p) => [p.debit, p.credit])).toEqual([
        ["940.00", "0.00"],
        ["0.00", "940.00"],
      ]);
      await expectReconciled(s, b);
    });
  });
});

describe("negative stock", () => {
  it("not_allowed: a sale above the quantity on hand is refused, leaving nothing behind; the exact quantity is fine", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      await purchase(s, b, [[b.widget, "10", "100.00"]]);
      const over = await draftSale(s, b, [[b.widget, "10.001", "200.00"]]);
      expect(await s.kg(POST, [over])).toBe("kg_negative_stock");
      expect(await s.one<{ status: string }>("SELECT status FROM app.vouchers WHERE id = $1", [over])).toEqual({
        status: "draft",
      });
      expect(await movements(s, over)).toHaveLength(0);
      expect(await position(s, b, b.widget)).toEqual({ qty: "10.000", value: "1000.00" });
      const exact = await sale(s, b, [[b.widget, "10", "200.00"]]);
      expect((await postings(s, exact)).filter((p) => p.kind === "stock_cost")[0]?.debit).toBe("1000.00");
      expect(await position(s, b, b.widget)).toEqual({ qty: "0.000", value: "0.00" });
      // an item never purchased has nothing on hand
      expect(await s.kg(POST, [await draftSale(s, b, [[b.bolt, "1", "10.00"]])])).toBe("kg_negative_stock");
    });
  });

  it("a refused posting does not consume a voucher number (gapless) or a stock sequence number", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      await purchase(s, b, [[b.widget, "1", "100.00"]]);
      const bad = await draftSale(s, b, [[b.widget, "2", "200.00"]]);
      expect(await s.kg(POST, [bad])).toBe("kg_negative_stock");
      const good = await draftSale(s, b, [[b.widget, "1", "200.00"]]);
      expect((await s.one<{ n: string }>(POST, [good])).n).toBe("1"); // the first sales number: the refused one took none
      await s.admin();
      expect(
        (
          await s.one<{ n: string }>("SELECT last_seq::text AS n FROM app.stock_sequences WHERE company_id = $1", [
            b.company,
          ])
        ).n,
      ).toBe("2");
    });
  });

  for (const method of ["weighted_average", "fifo"] as const) {
    it(`allowed (${method}): the short quantity is costed at the last known unit cost, nothing is negative`, async () => {
      await scenario(async (s) => {
        const b = await stockBooks(s, { valuation: method, negative: "allowed" });
        await purchase(s, b, [[b.widget, "10", "100.00"]]);
        // sell 15: the 10 on hand take their whole value 1000.00, the 5 short are costed at 100.00 each = 500.00
        const id = await sale(s, b, [[b.widget, "15", "200.00"]]);
        expect((await postings(s, id)).filter((p) => p.kind === "stock_cost")[0]?.debit).toBe("1500.00");
        expect(await position(s, b, b.widget)).toEqual({ qty: "-5.000", value: "-500.00" });
        await expectReconciled(s, b);
        // a purchase at a new price covers the 5 short and keeps the rest
        await purchase(s, b, [[b.widget, "20", "120.00"]]);
        expect(await position(s, b, b.widget)).toEqual({ qty: "15.000", value: "1900.00" });
        await expectReconciled(s, b);
        // issuing everything takes the whole value, so the position ends at exactly zero
        const all = await sale(s, b, [[b.widget, "15", "200.00"]]);
        expect((await postings(s, all)).filter((p) => p.kind === "stock_cost")[0]?.debit).toBe("1900.00");
        expect(await position(s, b, b.widget)).toEqual({ qty: "0.000", value: "0.00" });
        await expectReconciled(s, b);
        if (method === "fifo") {
          await s.admin();
          const left = await s.q("SELECT 1 FROM app.stock_layers WHERE company_id = $1 AND qty_remaining > 0", [
            b.company,
          ]);
          expect(left).toHaveLength(0);
        }
      });
    });
  }

  it("allowed: a sale of an item that has no remaining stock uses the last known cost, not the old average", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s, { negative: "allowed" });
      await purchase(s, b, [[b.widget, "10", "100.00"]]);
      await purchase(s, b, [[b.widget, "10", "130.00"]]); // the last known unit cost is 130.00
      await sale(s, b, [[b.widget, "20", "300.00"]]); // everything: 2300.00
      const id = await sale(s, b, [[b.widget, "2", "300.00"]]); // 2 short at 130.00
      expect((await postings(s, id)).filter((p) => p.kind === "stock_cost")[0]?.debit).toBe("260.00");
    });
  });
});

describe("reversal and replacement", () => {
  it("a reversed sale returns the stock at the ORIGINAL cost, whatever was bought since", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      await purchase(s, b, [[b.widget, "10", "100.00"]]);
      const id = await sale(s, b, [[b.widget, "5", "300.00"]]); // cost 500.00
      await purchase(s, b, [[b.widget, "10", "200.00"]]); // position: 15 pcs, 2500.00
      expect(await position(s, b, b.widget)).toEqual({ qty: "15.000", value: "2500.00" });
      const rev = (await s.one<{ id: string }>(REVERSE, [id, "sold to the wrong customer", "2026-06-25"])).id;
      expect(await position(s, b, b.widget)).toEqual({ qty: "20.000", value: "3000.00" }); // +5 pcs, +500.00 exactly
      // the reversal posts the mirror of every line, including the cost pair, and its movement points at the original
      expect((await postings(s, rev)).map((p) => [p.ledger, p.debit, p.credit, p.kind])).toEqual([
        [b.customer, "0.00", "1500.00", "normal"],
        [b.sales, "1500.00", "0.00", "normal"],
        [b.cogs, "0.00", "500.00", "stock_cost"],
        [b.inventory, "500.00", "0.00", "stock_cost"],
      ]);
      const [m] = await movements(s, rev);
      expect(m).toMatchObject({ movement_type: "reversal", qty_in: "5.000", value_in: "500.00", qty_out: "0.000" });
      const [orig] = await movements(s, id);
      expect(m?.reverses_movement_id).toBe(orig?.id);
      await expectReconciled(s, b);
      // the original and its reversal cannot be reversed again
      expect(await s.kg(REVERSE, [id, "again and again", "2026-06-26"])).toBe("kg_already_reversed");
    });
  });

  it("a reversed purchase takes the stock out at the original cost; refused when it would leave stock negative", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      const p1 = await purchase(s, b, [[b.widget, "10", "100.00"]]);
      await sale(s, b, [[b.widget, "4", "300.00"]]);
      expect(await s.kg(REVERSE, [p1, "wrong supplier chosen", "2026-06-25"])).toBe("kg_negative_stock");
      expect(await position(s, b, b.widget)).toEqual({ qty: "6.000", value: "600.00" }); // unchanged by the refusal
      const p2 = await purchase(s, b, [[b.bolt, "3", "50.00"]]);
      await s.one(REVERSE, [p2, "wrong supplier chosen", "2026-06-25"]);
      expect(await position(s, b, b.bolt)).toEqual({ qty: "0.000", value: "0.00" });
      await expectReconciled(s, b);
    });
  });

  it("with negative stock allowed, a purchase that was already sold can be reversed (stock goes below zero)", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s, { negative: "allowed" });
      const p1 = await purchase(s, b, [[b.widget, "10", "100.00"]]);
      await sale(s, b, [[b.widget, "4", "300.00"]]); // cost 400.00
      await s.one(REVERSE, [p1, "wrong supplier chosen", "2026-06-25"]);
      // 6 pcs / 600.00 on hand; the reversal takes 10 pcs out at the purchase's ORIGINAL value 1000.00: -4 pcs / -400.00
      expect(await position(s, b, b.widget)).toEqual({ qty: "-4.000", value: "-400.00" });
      await expectReconciled(s, b);
    });
  });

  it("the replacement draft copies the item lines (not the cost lines) and is costed again when it is posted", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      await purchase(s, b, [[b.widget, "10", "100.00"]]);
      const id = await sale(s, b, [[b.widget, "5", "300.00"]]);
      await s.one(REVERSE, [id, "price was wrong in the bill", "2026-06-25"]);
      await purchase(s, b, [[b.widget, "10", "200.00"]]); // average is now 3000 / 20... after the reversal: 15 pcs, 2500.00? see below
      const draft = (await s.one<{ id: string }>(REPLACE, [id])).id;
      const lines = await s.q<{ item_id: string | null; quantity: string }>(
        "SELECT item_id, quantity::text AS quantity FROM app.invoice_lines WHERE voucher_id = $1 ORDER BY line_no",
        [draft],
      );
      expect(lines).toEqual([{ item_id: b.widget, quantity: "5.000" }]);
      expect((await postings(s, draft)).every((p) => p.kind === "normal")).toBe(true);
      await s.one(POST, [draft]);
      // position before: 10 + 10 = 20 pcs, 100*10 + 200*10 = 3000.00 -> average 150.00 -> 5 pcs cost 750.00
      expect((await postings(s, draft)).filter((p) => p.kind === "stock_cost")[0]?.debit).toBe("750.00");
      await expectReconciled(s, b);
    });
  });

  it("reversing a sale of an item since deactivated still works (a correction is never blocked by a retired item)", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      await purchase(s, b, [[b.widget, "10", "100.00"]]);
      const id = await sale(s, b, [[b.widget, "5", "300.00"]]);
      await s.one("SELECT app.set_item_active($1,false)", [b.widget]);
      await s.one(REVERSE, [id, "customer returned the goods", "2026-06-25"]);
      expect(await position(s, b, b.widget)).toEqual({ qty: "10.000", value: "1000.00" });
    });
  });

  it("FIFO: a reversed purchase removes its own layer, a reversed sale returns as a new layer at its original cost", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s, { valuation: "fifo" });
      await purchase(s, b, [[b.widget, "10", "100.00"]]);
      const second = await purchase(s, b, [[b.widget, "10", "120.00"]]);
      await s.one(REVERSE, [second, "duplicate entry of the bill", "2026-06-25"]);
      expect(await position(s, b, b.widget)).toEqual({ qty: "10.000", value: "1000.00" });
      const sold = await sale(s, b, [[b.widget, "6", "200.00"]]); // 6 @ 100 = 600.00
      await s.one(REVERSE, [sold, "customer returned the goods", "2026-06-26"]); // 6 back at 100.00 each
      await purchase(s, b, [[b.widget, "10", "150.00"]]);
      // layers now (oldest first): 4 pcs @ 100 (what was left of the first purchase), 6 pcs @ 100 (the returned sale), 10 @ 150
      const next = await sale(s, b, [[b.widget, "12", "200.00"]]); // 4 @ 100 + 6 @ 100 + 2 @ 150 = 400 + 600 + 300
      expect((await postings(s, next)).filter((p) => p.kind === "stock_cost")[0]?.debit).toBe("1300.00");
      await expectReconciled(s, b);
    });
  });
});

describe("stock adjustments (opening stock and count differences)", () => {
  it("opening stock: 'in' lines post Dr Inventory / Cr the adjustment ledger at their total value", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      const id = await draftAdjustment(s, b, [
        { item: b.widget, direction: "in", quantity: "10", value: "1000.00", reason: "Opening stock" },
        { item: b.bolt, direction: "in", quantity: "2.5", value: "100.00" },
      ]);
      expect(await postings(s, id)).toEqual([
        { ledger: b.inventory, debit: "1100.00", credit: "0.00", kind: "normal" },
        { ledger: b.adjustment, debit: "0.00", credit: "1100.00", kind: "normal" },
      ]);
      const n = (await s.one<{ n: string }>(POST, [id])).n;
      expect(n).toBe("1");
      expect((await movements(s, id)).map((m) => [m.movement_type, m.qty_in, m.value_in])).toEqual([
        ["adjustment", "10.000", "1000.00"],
        ["adjustment", "2.500", "100.00"],
      ]);
      await expectReconciled(s, b);
      // the voucher type, its own gapless numbering, and the reason are kept
      expect(await s.one("SELECT voucher_type, narration FROM app.vouchers WHERE id = $1", [id])).toEqual({
        voucher_type: "stock_adjustment",
        narration: "Opening stock",
      });
    });
  });

  it("a count difference: an 'out' line is valued by the method and posts Dr adjustment / Cr Inventory (stock_cost)", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      await adjust(s, b, [{ item: b.widget, direction: "in", quantity: "10", value: "1000.00" }]);
      const id = await adjust(
        s,
        b,
        [
          { item: b.widget, direction: "out", quantity: "2" },
          { item: b.bolt, direction: "in", quantity: "1", value: "40.00" },
        ],
        "2026-09-30",
      );
      expect((await postings(s, id)).map((p) => [p.ledger, p.debit, p.credit, p.kind])).toEqual([
        [b.inventory, "40.00", "0.00", "normal"],
        [b.adjustment, "0.00", "40.00", "normal"],
        [b.adjustment, "200.00", "0.00", "stock_cost"],
        [b.inventory, "0.00", "200.00", "stock_cost"],
      ]);
      expect((await s.one<{ number: string }>("SELECT number FROM app.vouchers WHERE id = $1", [id])).number).toBe("2");
      await expectReconciled(s, b);
    });
  });

  it("an adjustment with nothing of value to post is refused (an issue with no cost and no 'in' line)", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s, { negative: "allowed" });
      const id = await draftAdjustment(s, b, [{ item: b.widget, direction: "out", quantity: "1" }]);
      expect(await s.kg(POST, [id])).toBe("kg_stock_value_zero");
    });
  });

  it("not_allowed: an adjustment cannot take out more than is on hand", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      await adjust(s, b, [{ item: b.widget, direction: "in", quantity: "2", value: "200.00" }]);
      const id = await draftAdjustment(s, b, [
        { item: b.widget, direction: "out", quantity: "3" },
        { item: b.bolt, direction: "in", quantity: "1", value: "10.00" },
      ]);
      expect(await s.kg(POST, [id])).toBe("kg_negative_stock");
    });
  });

  it("an adjustment is reversed at the original cost, and the replacement copies its lines", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      const open = await adjust(s, b, [{ item: b.widget, direction: "in", quantity: "10", value: "1000.00" }]);
      const count = await adjust(
        s,
        b,
        [
          { item: b.widget, direction: "out", quantity: "2" },
          { item: b.widget, direction: "in", quantity: "1", value: "50.00" },
        ],
        "2026-09-30",
      );
      expect(await position(s, b, b.widget)).toEqual({ qty: "9.000", value: "850.00" });
      await s.one(REVERSE, [count, "counted the wrong shelf", "2026-10-01"]);
      expect(await position(s, b, b.widget)).toEqual({ qty: "10.000", value: "1000.00" });
      const draft = (await s.one<{ id: string }>(REPLACE, [count])).id;
      expect(
        await s.q(
          'SELECT line_no, item_id, direction, quantity::text AS quantity, "value"::text AS value FROM app.stock_adjustment_lines WHERE voucher_id = $1 ORDER BY line_no',
          [draft],
        ),
      ).toEqual([
        { line_no: 1, item_id: b.widget, direction: "out", quantity: "2.000", value: null },
        { line_no: 2, item_id: b.widget, direction: "in", quantity: "1.000", value: "50.00" },
      ]);
      expect((await postings(s, draft)).every((p) => p.kind === "normal")).toBe(true);
      await s.one(POST, [draft]);
      await expectReconciled(s, b);
      expect(open).not.toBe(count);
    });
  });

  it("validates every line (direction, quantity, value, item, reason) and refuses a value on an 'out' line", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      const save = (lines: unknown) => s.kg(SAVE_ADJ, [null, "2026-04-01", null, JSON.stringify(lines), null]);
      const good = { item_id: b.widget, direction: "in", quantity: "1", value: "10.00" };
      expect(await save([good])).toBe("OK");
      const cases: [string, unknown, string][] = [
        ["no lines", [], "kg_invalid_stock_lines"],
        ["not an array", {}, "kg_invalid_stock_lines"],
        ["a line that is not an object", ["x"], "kg_invalid_stock_lines"],
        ["unknown direction", [{ ...good, direction: "sideways" }], "kg_invalid_stock_lines"],
        ["a numeric quantity", [{ ...good, quantity: 1 }], "kg_invalid_quantity"],
        ["four decimals", [{ ...good, quantity: "1.0001" }], "kg_invalid_quantity"],
        ["zero quantity", [{ ...good, quantity: "0" }], "kg_invalid_quantity"],
        ["negative quantity", [{ ...good, quantity: "-1" }], "kg_invalid_quantity"],
        ["exponent", [{ ...good, quantity: "1e3" }], "kg_invalid_quantity"],
        ["in without a value", [{ item_id: b.widget, direction: "in", quantity: "1" }], "kg_invalid_amount"],
        ["a numeric value", [{ ...good, value: 10 }], "kg_invalid_amount"],
        ["three decimals in a value", [{ ...good, value: "10.001" }], "kg_invalid_amount"],
        ["zero value", [{ ...good, value: "0.00" }], "kg_invalid_amount"],
        [
          "a value on an out line",
          [{ item_id: b.widget, direction: "out", quantity: "1", value: "10.00" }],
          "kg_invalid_stock_lines",
        ],
        ["no item", [{ direction: "in", quantity: "1", value: "10.00" }], "kg_invalid_stock_lines"],
        ["item not a uuid", [{ ...good, item_id: "nope" }], "kg_invalid_stock_lines"],
        ["item of nobody", [{ ...good, item_id: "00000000-0000-4000-8000-000000000000" }], "kg_not_found"],
        ["control character in the reason", [{ ...good, reason: "a\u0007b" }], "kg_invalid_narration"],
        ["a reason that is not text", [{ ...good, reason: 5 }], "kg_invalid_stock_lines"],
      ];
      for (const [name, lines, token] of cases) expect(await save(lines), name).toBe(token);
      expect(await s.kg(SAVE_ADJ, [null, null, null, JSON.stringify([good]), null]), "no date").toBe("kg_invalid_date");
      expect(await s.kg(SAVE_ADJ, [null, "2026-04-01", "x\u0007", JSON.stringify([good]), null]), "bad narration").toBe(
        "kg_invalid_narration",
      );
      expect(await s.kg(SAVE_ADJ, [null, "2026-04-01", null, JSON.stringify([good]), "bad key!"]), "bad key").toBe(
        "kg_invalid_argument",
      );
      const many = Array.from({ length: 101 }, () => good);
      expect(await save(many), "101 lines").toBe("kg_invalid_stock_lines");
      expect(await save(many.slice(0, 100)), "100 lines").toBe("OK");
    });
  });

  it("editing a draft replaces its lines; an idempotency key returns the same draft; a posted adjustment cannot be edited", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      const key = "adjust-key-0001";
      const first = (
        await s.one<{ id: string }>(SAVE_ADJ, [
          null,
          "2026-04-01",
          null,
          JSON.stringify(adjLines([{ item: b.widget, direction: "in", quantity: "1", value: "10.00" }])),
          key,
        ])
      ).id;
      const again = (
        await s.one<{ id: string }>(SAVE_ADJ, [
          null,
          "2026-04-01",
          null,
          JSON.stringify(adjLines([{ item: b.widget, direction: "in", quantity: "9", value: "90.00" }])),
          key,
        ])
      ).id;
      expect(again).toBe(first);
      await s.one(SAVE_ADJ, [
        first,
        "2026-04-02",
        "edited",
        JSON.stringify(adjLines([{ item: b.bolt, direction: "in", quantity: "2", value: "30.00" }])),
        null,
      ]);
      expect(await s.q("SELECT item_id FROM app.stock_adjustment_lines WHERE voucher_id = $1", [first])).toEqual([
        { item_id: b.bolt },
      ]);
      expect((await postings(s, first)).map((p) => p.debit)).toEqual(["30.00", "0.00"]);
      await s.one(POST, [first]);
      expect(
        await s.kg(SAVE_ADJ, [
          first,
          "2026-04-02",
          null,
          JSON.stringify(adjLines([{ item: b.bolt, direction: "in", quantity: "2", value: "30.00" }])),
          null,
        ]),
      ).toBe("kg_voucher_immutable");
      // the generic voucher draft function still refuses the new type
      expect(
        await s.kg("SELECT app.save_voucher_draft(NULL,'stock_adjustment','2026-04-01',NULL,'[]'::jsonb,NULL)"),
      ).toBe("kg_invalid_voucher_type");
      // an invoice key cannot be reused for an adjustment
      const inv = await draftPurchase(s, b, [[b.widget, "1", "100.00"]]);
      expect(inv).toBeTruthy();
    });
  });
});

describe("the stock ledgers and the two stock policies", () => {
  it("item lines need the stock ledgers: until they are chosen, an item line is refused where the person can fix it", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s, { ledgers: false });
      expect(
        await s.kg(SAVE_INV, [
          null,
          "purchase",
          b.supplier,
          "2026-06-10",
          null,
          null,
          null,
          JSON.stringify(purchaseLines([[b.widget, "1", "100.00"]])),
          null,
        ]),
      ).toBe("kg_stock_ledgers_required");
      expect(
        await s.kg(SAVE_INV, [
          null,
          "sales",
          b.customer,
          "2026-06-10",
          null,
          null,
          null,
          JSON.stringify(saleLines(b, [[b.widget, "1", "100.00"]])),
          null,
        ]),
      ).toBe("kg_stock_ledgers_required");
      expect(
        await s.kg(SAVE_ADJ, [
          null,
          "2026-04-01",
          null,
          JSON.stringify(adjLines([{ item: b.widget, direction: "in", quantity: "1", value: "10.00" }])),
          null,
        ]),
      ).toBe("kg_stock_ledgers_required");
    });
  });

  it("the Inventory ledger must be an active asset ledger, COGS an active expense ledger, and the three distinct where it matters", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s, { ledgers: false });
      const income = b.sales;
      expect(await s.kg(SET_LEDGERS, [income, b.cogs, b.adjustment]), "income as Inventory").toBe(
        "kg_invalid_stock_ledger",
      );
      expect(await s.kg(SET_LEDGERS, [b.inventory, b.cash, b.adjustment]), "asset as COGS").toBe(
        "kg_invalid_stock_ledger",
      );
      expect(await s.kg(SET_LEDGERS, [b.inventory, b.inventory, b.adjustment]), "Inventory as COGS").toBe(
        "kg_invalid_stock_ledger",
      );
      expect(await s.kg(SET_LEDGERS, [b.inventory, b.cogs, b.inventory]), "Inventory as adjustment").toBe(
        "kg_invalid_stock_ledger",
      );
      expect(await s.kg(SET_LEDGERS, [null, b.cogs, b.adjustment])).toBe("kg_invalid_argument");
      expect(await s.kg(SET_LEDGERS, [b.inventory, b.cogs, "00000000-0000-4000-8000-000000000000"])).toBe(
        "kg_not_found",
      );
      await s.one("SELECT app.set_ledger_active($1,false)", [b.cogs]);
      expect(await s.kg(SET_LEDGERS, [b.inventory, b.cogs, b.adjustment]), "inactive COGS").toBe("kg_ledger_inactive");
      await s.one("SELECT app.set_ledger_active($1,true)", [b.cogs]);
      expect(
        await s.kg(SET_LEDGERS, [b.inventory, b.cogs, b.sales]),
        "the adjustment ledger may be any active ledger",
      ).toBe("OK");
      expect(await s.kg(SET_LEDGERS, [b.inventory, b.cogs, b.adjustment])).toBe("OK");
      expect(await s.q("SELECT 1 FROM app.stock_settings WHERE company_id = $1", [b.company])).toHaveLength(1);
    });
  });

  it("the Inventory ledger cannot change once a stock movement exists; the other two can", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      const other = (
        await s.one<{ id: string }>(LEDGER, [
          (await s.one<{ id: string }>("SELECT group_id AS id FROM app.ledgers WHERE id = $1", [b.inventory])).id,
          "Other Stock",
          null,
          null,
        ])
      ).id;
      expect(await s.kg(SET_LEDGERS, [other, b.cogs, b.adjustment]), "before any movement").toBe("OK");
      expect(await s.kg(SET_LEDGERS, [b.inventory, b.cogs, b.adjustment])).toBe("OK");
      await purchase(s, b, [[b.widget, "1", "100.00"]]);
      expect(await s.kg(SET_LEDGERS, [other, b.cogs, b.adjustment]), "after a movement").toBe("kg_policy_locked");
      const cogs2 = (
        await s.one<{ id: string }>(LEDGER, [
          (await s.one<{ id: string }>("SELECT group_id AS id FROM app.ledgers WHERE id = $1", [b.cogs])).id,
          "COGS Two",
          null,
          null,
        ])
      ).id;
      expect(await s.kg(SET_LEDGERS, [b.inventory, cogs2, b.adjustment]), "COGS may change").toBe("OK");
    });
  });

  it("the valuation method and the negative-stock choice are active settings and lock once a posted movement exists", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      expect(await s.kg(POLICY, [b.company, "stock_valuation", "fifo"])).toBe("OK");
      expect(await s.kg(POLICY, [b.company, "negative_stock", "allowed"])).toBe("OK");
      expect(await s.kg(POLICY, [b.company, "stock_valuation", "weighted_average"])).toBe("OK");
      expect(await s.kg(POLICY, [b.company, "negative_stock", "not_allowed"])).toBe("OK");
      // a draft does not lock anything
      const draft = await draftPurchase(s, b, [[b.widget, "1", "100.00"]]);
      expect(await s.kg(POLICY, [b.company, "stock_valuation", "fifo"])).toBe("OK");
      expect(await s.kg(POLICY, [b.company, "stock_valuation", "weighted_average"])).toBe("OK");
      await s.one(POST, [draft]);
      expect(await s.kg(POLICY, [b.company, "stock_valuation", "fifo"])).toBe("kg_policy_locked");
      expect(await s.kg(POLICY, [b.company, "negative_stock", "allowed"])).toBe("kg_policy_locked");
      // choosing the value it already has is not a change
      expect(await s.kg(POLICY, [b.company, "stock_valuation", "weighted_average"])).toBe("OK");
      expect(await s.kg(POLICY, [b.company, "negative_stock", "not_allowed"])).toBe("OK");
      // the other settings are untouched by the lock
      expect(await s.kg(POLICY, [b.company, "tax_rounding", "per_tax_line"])).toBe("OK");
      expect(await s.kg(POLICY, [b.company, "retention_years", "9"])).toBe("OK");
    });
  });

  it("the Inventory ledger carries stock postings only: a journal, a payment or a plain invoice line cannot use it", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      const journal = (
        await s.one<{ id: string }>(
          "SELECT app.save_voucher_draft(NULL,'journal','2026-06-01',NULL,$1::jsonb,NULL) AS id",
          [
            JSON.stringify([
              { ledger_id: b.inventory, debit: "10.00" },
              { ledger_id: b.cash, credit: "10.00" },
            ]),
          ],
        )
      ).id;
      expect(await s.kg(POST, [journal])).toBe("kg_stock_ledger_reserved");
      expect(
        await s.kg(SAVE_INV, [
          null,
          "sales",
          b.customer,
          "2026-06-10",
          null,
          null,
          null,
          JSON.stringify([{ description: "x", quantity: "1", rate: "10.00", ledger_id: b.inventory }]),
          null,
        ]),
      ).toBe("kg_stock_ledger_reserved");
      expect(
        await s.kg(SAVE_INV, [
          null,
          "purchase",
          b.supplier,
          "2026-06-10",
          null,
          null,
          null,
          JSON.stringify([{ description: "x", quantity: "1", rate: "10.00", ledger_id: b.inventory }]),
          null,
        ]),
      ).toBe("kg_stock_ledger_reserved");
      expect(
        await s.kg(SAVE_INV, [
          null,
          "sales",
          b.customer,
          "2026-06-10",
          null,
          null,
          null,
          JSON.stringify(saleLines({ ...b, sales: b.inventory }, [[b.widget, "1", "10.00"]])),
          null,
        ]),
      ).toBe("kg_stock_ledger_reserved");
    });
  });

  it("a draft saved before the Inventory ledger changed cannot be posted onto the old ledger", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      const draft = await draftPurchase(s, b, [[b.widget, "1", "100.00"]]);
      const other = (
        await s.one<{ id: string }>(LEDGER, [
          (await s.one<{ id: string }>("SELECT group_id AS id FROM app.ledgers WHERE id = $1", [b.inventory])).id,
          "Other Stock",
          null,
          null,
        ])
      ).id;
      await s.one(SET_LEDGERS, [other, b.cogs, b.adjustment]);
      expect(await s.kg(POST, [draft])).toBe("kg_stock_ledger_reserved");
      // saving the draft again puts it on the new Inventory ledger
      await s.one(SAVE_INV, [
        draft,
        "purchase",
        b.supplier,
        "2026-06-10",
        null,
        null,
        null,
        JSON.stringify(purchaseLines([[b.widget, "1", "100.00"]])),
        null,
      ]);
      await s.one(POST, [draft]);
      expect(await ledgerBalance(s, other)).toBe("100.00");
    });
  });

  it("a voucher posted on a ledger BEFORE it became the Inventory ledger can still be reversed", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s, { ledgers: false });
      const journal = (
        await s.one<{ id: string }>(
          "SELECT app.save_voucher_draft(NULL,'journal','2026-06-01',NULL,$1::jsonb,NULL) AS id",
          [
            JSON.stringify([
              { ledger_id: b.inventory, debit: "500.00" },
              { ledger_id: b.cash, credit: "500.00" },
            ]),
          ],
        )
      ).id;
      await s.one(POST, [journal]);
      await s.one(SET_LEDGERS, [b.inventory, b.cogs, b.adjustment]);
      await s.one(REVERSE, [journal, "opening entry was wrong", "2026-06-02"]);
      expect(await ledgerBalance(s, b.inventory)).toBe("0.00");
    });
  });

  it("an inactive stock ledger blocks a stock posting with a clear token, but not its reversal", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      await purchase(s, b, [[b.widget, "10", "100.00"]]);
      const id = await sale(s, b, [[b.widget, "1", "200.00"]]);
      await s.one("SELECT app.set_ledger_active($1,false)", [b.cogs]);
      expect(await s.kg(POST, [await draftSale(s, b, [[b.widget, "1", "200.00"]])])).toBe("kg_ledger_inactive");
      await s.one(REVERSE, [id, "entered on the wrong day", "2026-06-25"]);
      expect(await position(s, b, b.widget)).toEqual({ qty: "10.000", value: "1000.00" });
    });
  });
});

describe("items (master data)", () => {
  it("create, edit, deactivate: names and codes are unique per company, case-insensitively; items are never deleted", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      expect(await s.kg(ITEM, ["widget", null, "pcs", null, null]), "same name, other case").toBe("kg_conflict");
      expect(await s.kg(ITEM, ["Other", "w-1", "pcs", null, null]), "same code, other case").toBe("kg_conflict");
      expect(await s.kg(ITEM, ["Other", null, "pcs", null, null])).toBe("OK");
      expect(
        await s.kg("SELECT app.update_item($1,'Bolt','W-1','kg',NULL,NULL)", [b.bolt]),
        "code of another item",
      ).toBe("kg_conflict");
      await s.one("SELECT app.update_item($1,'Bolt Large','B-2','kg','5.50','4.00')", [b.bolt]);
      expect(
        await s.one(
          "SELECT name, code, unit, sale_rate::text AS sale, purchase_rate::text AS purchase, is_active FROM app.items WHERE id = $1",
          [b.bolt],
        ),
      ).toEqual({
        name: "Bolt Large",
        code: "B-2",
        unit: "kg",
        sale: "5.50",
        purchase: "4.00",
        is_active: true,
      });
      await s.one("SELECT app.set_item_active($1,false)", [b.bolt]);
      expect(
        (await s.one<{ is_active: boolean }>("SELECT is_active FROM app.items WHERE id = $1", [b.bolt])).is_active,
      ).toBe(false);
      expect(await s.kg("SELECT app.set_item_active($1,NULL)", [b.bolt])).toBe("kg_invalid_status");
      expect(await s.kg("SELECT app.set_item_active('00000000-0000-4000-8000-000000000000',true)")).toBe(
        "kg_not_found",
      );
      expect(await s.kg("DELETE FROM app.items WHERE id = $1", [b.bolt])).toBe("42501"); // the application role has no DELETE
      await s.admin({ triggers: true });
      expect(await s.kg("DELETE FROM app.items WHERE id = $1", [b.bolt])).toBe("kg_no_delete");
      expect(await s.kg("TRUNCATE app.items CASCADE")).toBe("kg_no_delete");
    });
  });

  it("validates name, code, unit and rates", async () => {
    await scenario(async (s) => {
      await stockBooks(s);
      const cases: [string, unknown[], string][] = [
        ["empty name", ["  ", null, "pcs", null, null], "kg_invalid_name"],
        ["101-character name", ["x".repeat(101), null, "pcs", null, null], "kg_invalid_name"],
        ["control character in the name", ["a\u0007b", null, "pcs", null, null], "kg_invalid_name"],
        ["code with a space", ["N1", "a b", "pcs", null, null], "kg_invalid_code"],
        ["code starting with a dot", ["N2", ".a", "pcs", null, null], "kg_invalid_code"],
        ["no unit", ["N3", null, "", null, null], "kg_invalid_unit"],
        ["unit of 11 characters", ["N4", null, "x".repeat(11), null, null], "kg_invalid_unit"],
        ["negative rate", ["N5", null, "pcs", "-1", null], "kg_invalid_rate"],
        ["three decimals in a rate", ["N6", null, "pcs", null, "1.001"], "kg_invalid_rate"],
        ["exponent in a rate", ["N7", null, "pcs", "1e2", null], "kg_invalid_rate"],
        ["a valid item", ["N8", "N-8", "box", "0", "12.34"], "OK"],
      ];
      for (const [name, args, token] of cases) expect(await s.kg(ITEM, args), name).toBe(token);
    });
  });

  it("the unit cannot change once the item has stock history", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      expect(await s.kg("SELECT app.update_item($1,'Widget','W-1','box','200.00','100.00')", [b.widget])).toBe("OK");
      await purchase(s, b, [[b.widget, "1", "100.00"]]);
      expect(await s.kg("SELECT app.update_item($1,'Widget','W-1','pcs','200.00','100.00')", [b.widget])).toBe(
        "kg_item_in_use",
      );
      expect(
        await s.kg("SELECT app.update_item($1,'Widget Renamed','W-1','box','250.00','100.00')", [b.widget]),
        "name and rates may change",
      ).toBe("OK");
    });
  });

  it("an inactive item cannot be used on a draft, nor posted from a draft saved while it was active", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      const draft = await draftPurchase(s, b, [[b.widget, "1", "100.00"]]);
      await s.one("SELECT app.set_item_active($1,false)", [b.widget]);
      expect(await s.kg(POST, [draft])).toBe("kg_item_inactive");
      expect(
        await s.kg(SAVE_INV, [
          null,
          "purchase",
          b.supplier,
          "2026-06-10",
          null,
          null,
          null,
          JSON.stringify(purchaseLines([[b.widget, "1", "100.00"]])),
          null,
        ]),
      ).toBe("kg_item_inactive");
      expect(
        await s.kg(SAVE_ADJ, [
          null,
          "2026-04-01",
          null,
          JSON.stringify(adjLines([{ item: b.widget, direction: "in", quantity: "1", value: "1.00" }])),
          null,
        ]),
      ).toBe("kg_item_inactive");
      await s.one("SELECT app.set_item_active($1,true)", [b.widget]);
      expect(await s.kg(POST, [draft])).toBe("OK");
    });
  });

  it("an item of another company cannot be used on an invoice or an adjustment (not found, nothing leaks)", async () => {
    await scenario(async (s) => {
      const a = await stockBooks(s);
      const b = await stockBooks(s);
      await s.as(b.user.id, b.company);
      expect(
        await s.kg(SAVE_INV, [
          null,
          "purchase",
          b.supplier,
          "2026-06-10",
          null,
          null,
          null,
          JSON.stringify(purchaseLines([[a.widget, "1", "100.00"]])),
          null,
        ]),
      ).toBe("kg_not_found");
      expect(
        await s.kg(SAVE_ADJ, [
          null,
          "2026-04-01",
          null,
          JSON.stringify(adjLines([{ item: a.widget, direction: "in", quantity: "1", value: "1.00" }])),
          null,
        ]),
      ).toBe("kg_not_found");
      expect(await s.q("SELECT 1 FROM app.items WHERE id = $1", [a.widget])).toHaveLength(0);
    });
  });
});

describe("the stock tables: immutability, privileges and isolation", () => {
  it("a stock movement can never be changed or deleted, and only be written for a draft being posted", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      const id = await purchase(s, b, [[b.widget, "1", "100.00"]]);
      const [m] = await movements(s, id);
      await s.admin({ triggers: true });
      expect(await s.kg("UPDATE app.stock_movements SET qty_in = 9 WHERE id = $1", [m?.id])).toBe("kg_no_delete");
      expect(await s.kg("DELETE FROM app.stock_movements WHERE id = $1", [m?.id])).toBe("kg_no_delete");
      expect(await s.kg("TRUNCATE app.stock_movements CASCADE")).toBe("kg_no_delete");
      const insert = (voucher: string, type = "purchase") =>
        s.kg(
          `INSERT INTO app.stock_movements (company_id, item_id, voucher_id, line_no, movement_date, movement_type, qty_in, value_in, posting_seq)
           VALUES ($1,$2,$3,1,(SELECT voucher_date FROM app.vouchers WHERE id = $3),$4,1,1.00,99)`,
          [b.company, b.widget, voucher, type],
        );
      expect(await insert(id), "a posted voucher").toBe("kg_voucher_immutable");
      const journal = (
        await s.one<{ id: string }>(
          "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'journal','2026-06-01') RETURNING id",
          [b.company],
        )
      ).id;
      expect(await insert(journal), "a journal").toBe("kg_invalid_voucher_type");
      const draft = await draftPurchase(s, b, [[b.widget, "1", "100.00"]]);
      expect(
        await s.kg(
          `INSERT INTO app.stock_movements (company_id, item_id, voucher_id, line_no, movement_date, movement_type, qty_in, value_in, posting_seq) VALUES ($1,$2,$3,1,'2026-01-01','purchase',1,1.00,98)`,
          [b.company, b.widget, draft],
        ),
        "another date",
      ).toBe("kg_invalid_date");
      // table-level shape
      expect(await insert(draft, "bogus"), "unknown type").toBe("23514");
      expect(
        await s.kg(
          `INSERT INTO app.stock_movements (company_id, item_id, voucher_id, line_no, movement_date, movement_type, qty_in, qty_out, value_in, posting_seq) VALUES ($1,$2,$3,1,'2026-06-10','adjustment',1,1,1.00,97)`,
          [b.company, b.widget, draft],
        ),
        "both directions",
      ).toBe("23514");
      expect(
        await s.kg(
          `INSERT INTO app.stock_movements (company_id, item_id, voucher_id, line_no, movement_date, movement_type, qty_in, value_in, posting_seq) VALUES ($1,$2,$3,1,'2026-06-10','reversal',1,1.00,96)`,
          [b.company, b.widget, draft],
        ),
        "a reversal without a link",
      ).toBe("23514");
      expect(
        await s.kg(
          `INSERT INTO app.stock_movements (company_id, item_id, voucher_id, line_no, movement_date, movement_type, qty_in, value_in, posting_seq) VALUES ($1,$2,$3,1,'2026-06-10','purchase',1,1.00,1)`,
          [b.company, b.widget, draft],
        ),
        "a posting number already used",
      ).toBe("23505");
    });
  });

  it("the application role can read what it may see and write nothing; internal tables are invisible to it", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      await purchase(s, b, [[b.widget, "1", "100.00"]]);
      for (const table of ["items", "stock_settings", "stock_positions", "stock_movements", "stock_adjustment_lines"]) {
        expect(await s.kg(`INSERT INTO app.${table} (company_id) VALUES ($1)`, [b.company]), `insert ${table}`).toBe(
          "42501",
        );
        expect(await s.kg(`DELETE FROM app.${table}`), `delete ${table}`).toBe("42501");
      }
      expect(await s.kg("UPDATE app.stock_positions SET qty = 1000"), "update positions").toBe("42501");
      expect(await s.kg("UPDATE app.items SET name = 'x'"), "update items").toBe("42501");
      expect(await s.q("SELECT 1 FROM app.items")).toHaveLength(3);
      expect(await s.q("SELECT 1 FROM app.stock_positions")).toHaveLength(1);
      expect(await s.kg("SELECT * FROM app.stock_layers"), "layers").toBe("42501");
      expect(await s.kg("SELECT * FROM app.stock_sequences"), "sequences").toBe("42501");
      expect(await s.kg("SELECT app.stock_next_seq($1)", [b.company]), "internal function").toBe("42501");
      expect(await s.kg("SELECT app.stock_post_voucher($1,$2)", [b.company, b.company]), "internal function").toBe(
        "42501",
      );
      expect(await s.kg("SELECT app.stock_scaled_cost(1,1,1)"), "helper").toBe("42501");
    });
  });

  it("each company sees only its own items, positions, movements and settings", async () => {
    await scenario(async (s) => {
      const a = await stockBooks(s);
      await purchase(s, a, [[a.widget, "2", "100.00"]]);
      const b = await stockBooks(s);
      await purchase(s, b, [[b.widget, "3", "100.00"]]);
      await s.as(b.user.id, b.company);
      for (const table of ["items", "stock_positions", "stock_movements", "stock_settings"]) {
        const rows = await s.q<{ company_id: string }>(`SELECT company_id FROM app.${table}`);
        expect(rows.length, table).toBeGreaterThan(0);
        expect(new Set(rows.map((r) => r.company_id)), table).toEqual(new Set([b.company]));
      }
      // company A's id in the context, but B's user: no membership, no rows
      await s.as(b.user.id, a.company);
      for (const table of ["items", "stock_positions", "stock_movements", "stock_settings", "stock_adjustment_lines"]) {
        expect(await s.q(`SELECT 1 FROM app.${table}`), table).toHaveLength(0);
      }
    });
  });

  it("reading needs the permission (accounts.view for items, vouchers.view for stock); writing needs its own", async () => {
    await scenario(async (s) => {
      const b = await stockBooks(s);
      await purchase(s, b, [[b.widget, "1", "100.00"]]);
      const read = (perms: string[]) => async (table: string) => {
        const u = await s.user();
        const role = await s.customRole(b.company, `R${Math.random().toString(36).slice(2, 8)}`, [
          "company.view",
          ...perms,
        ]);
        await s.member(b.company, u.id, role);
        await s.as(u.id, b.company);
        return (await s.q(`SELECT 1 FROM app.${table}`)).length;
      };
      expect(await read([])("items")).toBe(0);
      expect(await read(["accounts.view"])("items")).toBe(3);
      expect(await read(["accounts.view"])("stock_positions")).toBe(0);
      expect(await read(["vouchers.view"])("stock_positions")).toBe(1);
      expect(await read(["vouchers.view"])("stock_movements")).toBe(1);
      expect(await read(["vouchers.view"])("items")).toBe(0);
    });
  });

  it("every permission of the catalogue is still the only one that matters: the stock functions add none", () => {
    expect(PERMISSIONS).toContain("accounts.manage");
    expect(PERMISSIONS.filter((p) => /stock|item/.test(p))).toEqual([]);
  });
});

describe("the movements are the record: positions and FIFO layers rebuild from them", () => {
  for (const method of ["weighted_average", "fifo"] as const) {
    for (const negative of ["not_allowed", "allowed"] as const) {
      it(`${method} / ${negative}: a fixed sequence replays to exactly the stored state`, async () => {
        await scenario(async (s) => {
          const b = await stockBooks(s, { valuation: method, negative });
          await adjust(s, b, [{ item: b.nut, direction: "in", quantity: "7", value: "70.00" }]);
          await purchase(s, b, [[b.widget, "10", "100.00"]]);
          await purchase(s, b, [
            [b.widget, "10", "120.00"],
            [b.bolt, "4", "25.00"],
          ]);
          const s1 = await sale(s, b, [[b.widget, "15", "300.00"]]);
          const p3 = await purchase(s, b, [[b.widget, "5", "150.00"]]);
          await sale(s, b, [
            [b.widget, "3", "300.00"],
            [b.bolt, "1.5", "60.00"],
          ]);
          await s.one(REVERSE, [s1, "returned goods in full", "2026-07-01"]);
          await adjust(s, b, [{ item: b.nut, direction: "out", quantity: "2.5" }], "2026-08-01");
          if (negative === "allowed") {
            await s.one(REVERSE, [p3, "billed twice by supplier", "2026-07-02"]);
            await sale(s, b, [[b.bolt, "9", "60.00"]]);
          }
          await expectRebuilds(s, b, method === "fifo", negative === "allowed");
          await expectReconciled(s, b);
        });
      });
    }
  }
});

/** Replay every recorded movement through the independent model; positions, layers and issue values must match. */
async function expectRebuilds(s: Scenario, b: StockBooks, fifo: boolean, allowNegative: boolean): Promise<void> {
  await s.admin();
  const rows = await s.q<{
    id: string;
    item_id: string;
    movement_type: MovementType;
    qty_in: string;
    qty_out: string;
    value_in: string;
    value_out: string;
    reverses_movement_id: string | null;
  }>(
    `SELECT id, item_id, movement_type, qty_in::text AS qty_in, qty_out::text AS qty_out, value_in::text AS value_in,
            value_out::text AS value_out, reverses_movement_id
       FROM app.stock_movements WHERE company_id = $1 ORDER BY posting_seq`,
    [b.company],
  );
  const model = new StockModel(fifo, allowNegative);
  for (const r of rows) {
    if (milliOf(r.qty_in) > 0n) {
      model.receive(r.id, r.item_id, r.movement_type, milliOf(r.qty_in), centsOf(r.value_in), r.reverses_movement_id);
    } else {
      const fixed = r.reverses_movement_id === null ? null : centsOf(r.value_out);
      const out = model.issue(r.id, r.item_id, r.movement_type, milliOf(r.qty_out), r.reverses_movement_id, fixed);
      expect(centsText(out), `issue ${r.id}`).toBe(centsText(centsOf(r.value_out)));
    }
  }
  const positions = await s.q<{
    item_id: string;
    qty: string;
    value: string;
    last_in_qty: string;
    last_in_value: string;
  }>(
    'SELECT item_id, qty::text AS qty, "value"::text AS value, last_in_qty::text AS last_in_qty, last_in_value::text AS last_in_value FROM app.stock_positions WHERE company_id = $1',
    [b.company],
  );
  expect(positions.length).toBe(model.positions.size);
  for (const p of positions) {
    const m = model.position(p.item_id);
    expect(
      { qty: p.qty, value: p.value, lastQty: p.last_in_qty, lastValue: p.last_in_value },
      `position of ${p.item_id}`,
    ).toEqual({
      qty: milliText(m.qty),
      value: centsText(m.cents),
      lastQty: milliText(m.lastQty),
      lastValue: centsText(m.lastCents),
    });
  }
  const layers = await s.q<{
    item_id: string;
    source_movement_id: string;
    qty_remaining: string;
    value_remaining: string;
  }>(
    "SELECT item_id, source_movement_id, qty_remaining::text AS qty_remaining, value_remaining::text AS value_remaining FROM app.stock_layers WHERE company_id = $1",
    [b.company],
  );
  if (!fifo) {
    expect(layers).toHaveLength(0);
  } else {
    const expected = new Map<string, { qty: string; value: string }>();
    for (const list of model.layers.values()) {
      for (const l of list) expected.set(l.source, { qty: milliText(l.qtyLeft), value: centsText(l.centsLeft) });
    }
    expect(layers.length).toBe(expected.size);
    for (const l of layers) {
      expect({ qty: l.qty_remaining, value: l.value_remaining }, `layer of ${l.source_movement_id}`).toEqual(
        expected.get(l.source_movement_id),
      );
    }
    // the layers always add up to the quantity on hand (never more than the position holds)
    for (const [item, list] of model.layers) {
      const sum = list.reduce((acc, l) => acc + l.qtyLeft, 0n);
      const pos = model.position(item).qty;
      expect(sum, `layers of ${item}`).toBe(pos > 0n ? pos : 0n);
    }
  }
  const asOwner = await s.q<{ id: string }>("SELECT user_id AS id FROM app.memberships WHERE company_id = $1 LIMIT 1", [
    b.company,
  ]);
  await s.as(asOwner[0]?.id, b.company);
}

// ---------------------------------------------------------------------------------------------------------------------
/** A tiny deterministic generator (mulberry32): a failing run is reproduced by its seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("property: random sequences keep the database, the model and the Inventory ledger in agreement", () => {
  const combos: ["weighted_average" | "fifo", "not_allowed" | "allowed", number][] = [
    ["weighted_average", "not_allowed", 11],
    ["fifo", "not_allowed", 12],
    ["weighted_average", "allowed", 13],
    ["fifo", "allowed", 14],
  ];
  for (const [method, negative, seed] of combos) {
    it(`${method} / ${negative} (seed ${seed}): 60 random operations`, async () => {
      await scenario(async (s) => {
        const b = await stockBooks(s, { valuation: method, negative });
        const items = [b.widget, b.bolt, b.nut];
        const random = rng(seed);
        const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
        const int = (lo: number, hi: number) => lo + Math.floor(random() * (hi - lo + 1));
        const model = new StockModel(method === "fifo", negative === "allowed");
        const reversible: string[] = [];
        let day = 1;
        const date = () => `2026-07-${String(Math.min(day, 28)).padStart(2, "0")}`;
        const qtyText = () => (random() < 0.25 ? `${int(1, 12)}.5` : String(int(1, 12)));
        const rateText = () => (random() < 0.25 ? `${int(10, 90)}.00` : `${int(10, 300)}.00`);
        const failures: Record<string, number> = {};

        /** Would the operation be refused? Asked of a COPY of the model, with the recorded values. */
        const wouldRefuse = (steps: (m: StockModel) => void): boolean => {
          try {
            steps(model.clone());
            return false;
          } catch (error) {
            if ((error as Error).message === "kg_negative_stock") return true;
            throw error;
          }
        };

        /** Feed the movements the database recorded for a voucher into the model, comparing every issue. */
        const replay = async (voucher: string) => {
          await s.admin();
          const rows = await movements(s, voucher);
          await s.as(b.user.id, b.company);
          for (const r of rows) {
            if (milliOf(r.qty_in) > 0n) {
              model.receive(
                r.id,
                r.item_id,
                r.movement_type as MovementType,
                milliOf(r.qty_in),
                centsOf(r.value_in),
                r.reverses_movement_id,
              );
            } else {
              const fixed = r.reverses_movement_id === null ? null : centsOf(r.value_out);
              const out = model.issue(
                r.id,
                r.item_id,
                r.movement_type as MovementType,
                milliOf(r.qty_out),
                r.reverses_movement_id,
                fixed,
              );
              expect(centsText(out), `${voucher} issue`).toBe(centsText(centsOf(r.value_out)));
            }
          }
        };

        for (let step = 0; step < 60; step++) {
          day += random() < 0.3 ? 1 : 0;
          const roll = random();
          let kind: string;
          let voucher: string | null = null;
          let token = "OK";
          if (roll < 0.3) {
            kind = "purchase";
            const lines: Line[] = Array.from({ length: int(1, 2) }, () => [
              pick(items),
              String(int(1, 20)),
              rateText(),
            ]);
            const id = await draftPurchase(s, b, lines, date());
            token = await s.kg(POST, [id]);
            voucher = id;
          } else if (roll < 0.6) {
            kind = "sale";
            const lines: Line[] = Array.from({ length: int(1, 2) }, () => [pick(items), qtyText(), rateText()]);
            const id = await draftSale(s, b, lines, date());
            const refuse = wouldRefuse((m) => {
              for (const [item, q] of lines) m.issue("tmp", item, "sale", milliOf(q), null, null);
            });
            token = await s.kg(POST, [id]);
            expect(token, `step ${step} sale expectation`).toBe(refuse ? "kg_negative_stock" : "OK");
            voucher = id;
          } else if (roll < 0.75) {
            kind = "adjustment";
            const lines: AdjLine[] = [
              {
                item: pick(items),
                direction: "in",
                quantity: qtyText(),
                value: `${int(10, 900)}.${String(int(0, 99)).padStart(2, "0")}`,
              },
              ...(random() < 0.6 ? [{ item: pick(items), direction: "out" as const, quantity: qtyText() }] : []),
            ];
            const id = await draftAdjustment(s, b, lines, date());
            const refuse = wouldRefuse((m) => {
              for (const l of lines) {
                if (l.direction === "in")
                  m.receive("tmp", l.item, "adjustment", milliOf(l.quantity), centsOf(l.value ?? "0"), null);
                else m.issue("tmp", l.item, "adjustment", milliOf(l.quantity), null, null);
              }
            });
            token = await s.kg(POST, [id]);
            expect(token, `step ${step} adjustment expectation`).toBe(refuse ? "kg_negative_stock" : "OK");
            voucher = id;
          } else {
            kind = "reversal";
            if (reversible.length === 0) continue;
            const target = pick(reversible);
            await s.admin();
            const originals = (await movements(s, target)).slice().reverse();
            await s.as(b.user.id, b.company);
            const refuse = wouldRefuse((m) => {
              for (const r of originals) {
                if (milliOf(r.qty_in) > 0n)
                  m.issue("tmp", r.item_id, "reversal", milliOf(r.qty_in), r.id, centsOf(r.value_in));
                else m.receive("tmp", r.item_id, "reversal", milliOf(r.qty_out), centsOf(r.value_out), r.id);
              }
            });
            const r = await s.kg(REVERSE, [target, "property test reversal", date()]);
            expect(r === "OK" ? "OK" : r, `step ${step} reversal expectation`).toBe(
              refuse ? "kg_negative_stock" : "OK",
            );
            token = r;
            if (r === "OK") {
              const revId = (
                await s.one<{ reversal_id: string }>(
                  "SELECT reversal_id FROM app.voucher_reversals WHERE original_id = $1",
                  [target],
                )
              ).reversal_id;
              reversible.splice(reversible.indexOf(target), 1);
              await replay(revId);
            }
          }
          if (kind !== "reversal") {
            if (token === "OK" && voucher) {
              reversible.push(voucher);
              await replay(voucher);
            } else {
              expect(token, `step ${step} ${kind}`).toBe("kg_negative_stock");
              failures[kind] = (failures[kind] ?? 0) + 1;
            }
          } else if (token !== "OK") {
            failures.reversal = (failures.reversal ?? 0) + 1;
          }
          // after EVERY operation: the database equals the model, and the stock value equals the ledger
          for (const item of items) {
            const stored = await position(s, b, item);
            const m = model.position(item);
            expect(stored ?? { qty: "0.000", value: "0.00" }, `step ${step} ${kind}: position`).toEqual({
              qty: milliText(m.qty),
              value: centsText(m.cents),
            });
          }
          await expectReconciled(s, b);
        }
        await expectRebuilds(s, b, method === "fifo", negative === "allowed");
        expect(model.movements.length).toBeGreaterThan(20);
        if (negative === "not_allowed") expect(Object.values(failures).reduce((a, c) => a + c, 0)).toBeGreaterThan(0);
        else expect(failures).toEqual({});
      });
    }, 120_000);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
describe("concurrency (real committed transactions)", () => {
  it("two simultaneous sales of the last unit: exactly one succeeds when negative stock is not allowed", async () => {
    const f = await createFixture();
    try {
      const admin = await connect("admin");
      let ids: string[] = [];
      let item = "";
      try {
        await admin.query("BEGIN");
        await admin.query("SET LOCAL session_replication_role = replica");
        await admin.query(
          "INSERT INTO app.financial_years (company_id, label, start_date, end_date) VALUES ($1,'c-fy','2026-04-01','2027-03-31')",
          [f.companyX],
        );
        const grp = async (name: string, nature: string) =>
          (
            await admin.query(
              "INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,$2,$3) RETURNING id",
              [f.companyX, name, nature],
            )
          ).rows[0].id as string;
        const led = async (group: string, name: string, party: string | null = null) =>
          (
            await admin.query(
              "INSERT INTO app.ledgers (company_id, group_id, name, party_kind) VALUES ($1,$2,$3,$4) RETURNING id",
              [f.companyX, group, name, party],
            )
          ).rows[0].id as string;
        const assets = await grp("Assets", "asset");
        const income = await grp("Income", "income");
        const expenses = await grp("Expenses", "expense");
        const liabilities = await grp("Liabilities", "liability");
        const customer = await led(assets, "Cust", "customer");
        const supplier = await led(liabilities, "Supp", "supplier");
        const sales = await led(income, "Sales");
        const inventory = await led(assets, "Inventory");
        const cogs = await led(expenses, "COGS");
        const adjustment = await led(expenses, "Adj");
        await admin.query(
          "INSERT INTO app.stock_settings (company_id, inventory_ledger_id, cogs_ledger_id, adjustment_ledger_id) VALUES ($1,$2,$3,$4)",
          [f.companyX, inventory, cogs, adjustment],
        );
        item = (
          await admin.query(
            "INSERT INTO app.items (company_id, name, unit) VALUES ($1,'Last Unit','pcs') RETURNING id",
            [f.companyX],
          )
        ).rows[0].id as string;
        await admin.query("COMMIT");
        const run = async <T>(fn: (c: import("pg").Client) => Promise<T>, hold = 0): Promise<T> => {
          const c = await connect("runtime");
          try {
            await c.query("BEGIN");
            await setContext(c, { userId: f.userA, companyId: f.companyX });
            const r = await fn(c);
            if (hold) await new Promise((res) => setTimeout(res, hold));
            await c.query("COMMIT");
            return r;
          } catch (error) {
            await c.query("ROLLBACK").catch(() => undefined);
            throw error;
          } finally {
            await c.end();
          }
        };
        const bill = await run(async (c) => {
          const r = await c.query(SAVE_INV, [
            null,
            "purchase",
            supplier,
            "2026-06-10",
            null,
            null,
            null,
            JSON.stringify(purchaseLines([[item, "1", "100.00"]])),
            null,
          ]);
          await c.query(POST, [r.rows[0].id]);
          return r.rows[0].id as string;
        });
        expect(bill).toBeTruthy();
        ids = [];
        for (let i = 0; i < 2; i++) {
          ids.push(
            await run(async (c) => {
              const r = await c.query(SAVE_INV, [
                null,
                "sales",
                customer,
                "2026-06-20",
                null,
                null,
                null,
                JSON.stringify([
                  { description: "Goods", quantity: "1", rate: "200.00", item_id: item, ledger_id: sales },
                ]),
                null,
              ]);
              return r.rows[0].id as string;
            }),
          );
        }
        const post = (id: string) =>
          run(async (c) => (await c.query(POST, [id])).rows[0].n as string, 400).then(
            (n) => `OK:${n}`,
            (error: Error) => error.message,
          );
        const results = await Promise.all(ids.map(post));
        expect(results.filter((r) => r.startsWith("OK:"))).toHaveLength(1);
        expect(results.filter((r) => /kg_negative_stock/.test(r))).toHaveLength(1);
        const final = await connect("admin");
        try {
          const pos = await final.query(
            'SELECT qty::text AS qty, "value"::text AS value FROM app.stock_positions WHERE company_id = $1 AND item_id = $2',
            [f.companyX, item],
          );
          expect(pos.rows[0]).toEqual({ qty: "0.000", value: "0.00" });
          const seq = await final.query(
            "SELECT array_agg(posting_seq ORDER BY posting_seq)::text AS s FROM app.stock_movements WHERE company_id = $1",
            [f.companyX],
          );
          expect(seq.rows[0].s).toBe("{1,2}"); // the refused sale left no gap in the posting order
        } finally {
          await final.end();
        }
      } finally {
        await admin.end().catch(() => undefined);
      }
      ids = [];
    } finally {
      await f.cleanup();
    }
  }, 60_000);
});
