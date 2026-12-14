/**
 * The stock module (src/modules/stock) and the item lines of the invoices module against the REAL PostgreSQL through
 * withTenant and the real Prisma client: the layer where "the function works in SQL" can still fail in the application
 * (uuid and date parameters, numeric to text, jsonb lines, error mapping, JSON-serialisable views, running balances of the
 * item ledger, the reconciliation with the Inventory ledger). The stock rules themselves are tested in stock.test.ts.
 * All of it is PROVISIONAL and not verified by a Chartered Accountant (D-064).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { issueVerifiedUser as issueRaw, type VerifiedUser } from "../../src/lib/auth/verified-user.server";
import { disconnectPrismaForTests } from "../../src/lib/db/client.server";
import { resetServerEnvForTests } from "../../src/lib/env.server";
import { createGroup, createLedger } from "../../src/modules/accounts";
import { createCompany } from "../../src/modules/companies";
import { createFinancialYear } from "../../src/modules/financial-years";
import { getInvoice, getInvoiceFormData, saveAndPostInvoice, saveInvoiceDraft } from "../../src/modules/invoices";
import { createParty } from "../../src/modules/parties";
import { setCompanyPolicy } from "../../src/modules/policies";
import {
  createItem,
  createStockLedgers,
  getAdjustmentFormData,
  getAdjustmentLines,
  getItem,
  getItemLedger,
  getStockSettings,
  getStockSummary,
  listItems,
  saveAdjustmentDraft,
  saveAndPostAdjustment,
  setItemActive,
  setStockLedgers,
  updateItem,
} from "../../src/modules/stock";
import { createReplacementDraft, getVoucher, postVoucher, reverseVoucher } from "../../src/modules/vouchers";
import { localUrl } from "../../scripts/db/lib.mjs";
import { mintToken, uuid, withClient } from "./support/db";

const issue = (f: { id: string; email: string | null; emailConfirmed: boolean }) =>
  issueRaw({ ...f, accessToken: mintToken({ sub: f.id }) });

const tag = uuid().slice(0, 8);
const ids = { users: [] as string[], companies: [] as string[] };
const make = async (label: string): Promise<VerifiedUser> => {
  const id = uuid();
  const email = `${label}-${tag}@example.test`;
  await withClient("admin", async (c) => {
    await c.query("SET session_replication_role = replica");
    await c.query("INSERT INTO app.users (id, email, full_name) VALUES ($1,$2,$3)", [id, email, `Stk ${label}`]);
  });
  ids.users.push(id);
  return issue({ id, email, emailConfirmed: true });
};

const unwrap = <T>(r: { ok: true; value: T } | { ok: false; token: string }): T => {
  if (!r.ok) throw new Error(`expected ok, got ${r.token}`);
  return r.value;
};

let owner: VerifiedUser,
  dataEntry: VerifiedUser,
  viewer: VerifiedUser,
  outsider: VerifiedUser,
  otherOwner: VerifiedUser;
let co: string, otherCo: string;
let assets: string, expenses: string, income: string;
let salesLedger: string;
let customer: string, supplier: string;
let rod: string, bolt: string;

const day = "2026-04-10";
const inLine = (itemId: string, quantity: string, value: string, reason = "") => ({
  itemId,
  direction: "in",
  quantity,
  value,
  reason,
});
const outLine = (itemId: string, quantity: string, reason = "") => ({
  itemId,
  direction: "out",
  quantity,
  value: "",
  reason,
});
const adjustment = (lines: unknown[], over: Record<string, unknown> = {}) => ({
  date: day,
  narration: "",
  lines,
  ...over,
});

beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", localUrl("app_runtime"));
  vi.stubEnv("AUTH_API_URL", "http://127.0.0.1:54321");
  resetServerEnvForTests();
  [owner, dataEntry, viewer, outsider, otherOwner] = [
    await make("owner"),
    await make("clerk"),
    await make("viewer"),
    await make("outsider"),
    await make("other"),
  ];
  co = unwrap(await createCompany(owner, { name: `Stk Co ${tag}`, fyStartMonth: 4 }));
  otherCo = unwrap(await createCompany(otherOwner, { name: `Stk Other ${tag}`, fyStartMonth: 4 }));
  ids.companies.push(co, otherCo);
  const roles = await withClient(
    "admin",
    async (c) => (await c.query("SELECT id, name FROM app.roles WHERE company_id IS NULL")).rows,
  );
  const roleId = (name: string): string => roles.find((r) => r.name === name).id;
  for (const [u, role] of [
    [dataEntry, "Data Entry"],
    [viewer, "Viewer"],
  ] as const) {
    await withClient("admin", async (c) => {
      await c.query("SET session_replication_role = replica");
      await c.query("INSERT INTO app.memberships (company_id, user_id, role_id, status) VALUES ($1,$2,$3,'active')", [
        co,
        u.id,
        roleId(role),
      ]);
    });
  }
  unwrap(await createFinancialYear(owner, co, { label: "2026-27", startDate: "2026-04-01", endDate: "2027-03-31" }));
  assets = unwrap(await createGroup(owner, co, { name: "Assets", nature: "asset" }));
  income = unwrap(await createGroup(owner, co, { name: "Income", nature: "income" }));
  expenses = unwrap(await createGroup(owner, co, { name: "Expenses", nature: "expense" }));
  salesLedger = unwrap(await createLedger(owner, co, { groupId: income, name: "Sales" }));
  customer = unwrap(await createParty(owner, co, { kind: "customer", name: "Alpha Traders", groupId: assets }));
  supplier = unwrap(await createParty(owner, co, { kind: "supplier", name: "Vendor Supplies", groupId: assets }));
});

afterAll(async () => {
  await disconnectPrismaForTests();
  await withClient("admin", async (c) => {
    await c.query("SET session_replication_role = replica"); // test cleanup only: the audit log is append-only otherwise
    const entity = [...ids.users, ...ids.companies];
    await c.query(
      "DELETE FROM app.audit_log WHERE company_id = ANY($1::uuid[]) OR actor_user_id = ANY($2::uuid[]) OR entity_id = ANY($3::text[])",
      [ids.companies, ids.users, entity],
    );
    for (const table of [
      "stock_layers",
      "stock_movements",
      "stock_positions",
      "stock_sequences",
      "stock_adjustment_lines",
      "stock_settings",
      "invoice_lines",
      "invoices",
      "invoice_settings",
      "items",
      "company_policies",
      "voucher_lines",
      "voucher_reversals",
      "voucher_sequences",
      "voucher_number_formats",
      "vouchers",
      "ledgers",
      "account_groups",
      "financial_years",
      "memberships",
    ]) {
      await c.query(`DELETE FROM app.${table} WHERE company_id = ANY($1::uuid[])`, [ids.companies]);
    }
    await c.query("DELETE FROM app.roles WHERE company_id = ANY($1::uuid[])", [ids.companies]);
    await c.query("DELETE FROM app.companies WHERE id = ANY($1::uuid[])", [ids.companies]);
    await c.query("DELETE FROM app.users WHERE id = ANY($1::uuid[])", [ids.users]);
  });
  vi.unstubAllEnvs();
  resetServerEnvForTests();
});

describe("items, before the stock ledgers are chosen", () => {
  it("creates items with exact rates and refuses what is invalid with a fixed message", async () => {
    rod = unwrap(
      await createItem(owner, co, {
        name: "Steel rod",
        code: "SR-10",
        unit: "kg",
        saleRate: "130",
        purchaseRate: "100.5",
      }),
    );
    bolt = unwrap(await createItem(owner, co, { name: "Bolt", code: "", unit: "pcs", saleRate: "", purchaseRate: "" }));
    expect(await createItem(owner, co, { name: "bolt", unit: "pcs" })).toMatchObject({ ok: false }); // names are unique ignoring capitals
    expect(await createItem(owner, co, { name: "Washer", unit: "pcs", saleRate: "1.234" })).toMatchObject({
      ok: false,
      token: "kg_invalid_rate",
    });
    expect(await createItem(owner, co, { name: "Washer", unit: "" })).toMatchObject({
      ok: false,
      token: "kg_invalid_unit",
    });
    expect(await createItem(owner, co, { name: "   ", unit: "pcs" })).toMatchObject({
      ok: false,
      token: "kg_invalid_name",
    });
  });

  it("lists items by name with their rates and an empty position; a Viewer can read but not change", async () => {
    const view = (await listItems(owner, co))!;
    expect(view.items.map((i) => i.name)).toEqual(["Bolt", "Steel rod"]);
    expect(view.items[1]).toMatchObject({
      code: "SR-10",
      unit: "kg",
      isActive: true,
      saleRate: "130.00",
      purchaseRate: "100.50",
      onHand: "0.000",
      stockValue: "0.00",
    });
    expect(view.stockLedgersChosen).toBe(false);
    expect((await listItems(viewer, co))!.items).toHaveLength(2);
    expect(await createItem(viewer, co, { name: "Nope", unit: "pcs" })).toMatchObject({ ok: false });
    expect(await createItem(dataEntry, co, { name: "Nope", unit: "pcs" })).toMatchObject({ ok: false });
  });

  it("a stranger and another company's owner get nothing, whatever company id they send", async () => {
    expect(await listItems(outsider, co)).toBeNull();
    expect(await listItems(otherOwner, co)).toBeNull();
    expect(await getItem(otherOwner, co, rod)).toBeNull();
    // The other company's own context never reveals this company's item either.
    expect(await getItem(otherOwner, otherCo, rod)).toBeNull();
    expect(await getItemLedger(outsider, co, rod)).toBeNull();
    expect(await getStockSummary(outsider, co)).toBeNull();
    expect(await getStockSettings(outsider, co)).toBeNull();
    expect(await getAdjustmentFormData(viewer, co)).toBeNull(); // needs vouchers.create
    expect(await getItem(owner, co, "not-a-uuid")).toBeNull();
    expect(await listItems(owner, "not-a-uuid")).toBeNull();
  });

  it("changes and deactivates an item without losing it, and refuses a stock document before the ledgers are chosen", async () => {
    expect(
      await updateItem(owner, co, {
        id: bolt,
        name: "Bolt M8",
        code: "B-8",
        unit: "pcs",
        saleRate: "2.5",
        purchaseRate: "",
      }),
    ).toEqual({
      ok: true,
      value: undefined,
    });
    expect((await getItem(owner, co, bolt))!.item).toMatchObject({ name: "Bolt M8", code: "B-8", saleRate: "2.50" });
    expect(await setItemActive(owner, co, { id: bolt, active: false })).toEqual({ ok: true, value: undefined });
    expect((await getAdjustmentFormData(owner, co))!.items.map((i) => i.name)).toEqual(["Steel rod"]);
    expect(await setItemActive(owner, co, { id: bolt, active: true })).toEqual({ ok: true, value: undefined });
    expect(await saveAndPostAdjustment(owner, co, adjustment([inLine(rod, "1", "100.00")]))).toMatchObject({
      ok: false,
      token: "kg_stock_ledgers_required",
    });
  });
});

describe("the stock ledgers", () => {
  it("reads as not chosen, with the groups to create them in (only for someone who may manage accounts)", async () => {
    const view = (await getStockSettings(owner, co))!;
    expect(view.chosen).toBeNull();
    expect(view.locked).toBe(false);
    expect(view.valuation).toBe("weighted_average");
    expect(view.negativeStock).toBe("not_allowed");
    expect(view.groups.map((g) => g.name).sort()).toEqual(["Assets", "Expenses", "Income"]);
    expect(view.ledgers.map((l) => l.name)).toContain("Sales");
    expect(view.suggestedNames).toEqual({
      inventory: "Inventory",
      cogs: "Cost of Goods Sold",
      adjustment: "Stock Adjustments",
    });
    const asViewer = (await getStockSettings(viewer, co))!;
    expect(asViewer.groups).toEqual([]);
    expect(asViewer.ledgers.length).toBeGreaterThan(0);
  });

  it("refuses an Inventory ledger outside an asset group, and leaves nothing behind", async () => {
    expect(
      await createStockLedgers(owner, co, {
        inventoryGroupId: expenses,
        cogsGroupId: expenses,
        adjustmentGroupId: expenses,
      }),
    ).toMatchObject({
      ok: false,
      token: "kg_invalid_stock_ledger",
    });
    expect((await getStockSettings(owner, co))!.ledgers.map((l) => l.name)).not.toContain("Inventory");
    expect(
      await createStockLedgers(dataEntry, co, {
        inventoryGroupId: assets,
        cogsGroupId: expenses,
        adjustmentGroupId: expenses,
      }),
    ).toMatchObject({
      ok: false,
    });
    expect(
      await createStockLedgers(owner, co, {
        inventoryGroupId: "x",
        cogsGroupId: expenses,
        adjustmentGroupId: expenses,
      }),
    ).toMatchObject({
      ok: false,
      token: "kg_not_found",
    });
  });

  it("creates and chooses the three ledgers in one step", async () => {
    expect(
      await createStockLedgers(owner, co, {
        inventoryGroupId: assets,
        cogsGroupId: expenses,
        adjustmentGroupId: expenses,
      }),
    ).toEqual({
      ok: true,
      value: undefined,
    });
    const view = (await getStockSettings(owner, co))!;
    expect(view.chosen).toMatchObject({
      inventory: { name: "Inventory", active: true },
      cogs: { name: "Cost of Goods Sold", active: true },
      adjustment: { name: "Stock Adjustments", active: true },
    });
    expect(view.locked).toBe(false);
    expect((await listItems(owner, co))!.stockLedgersChosen).toBe(true);
    expect((await getAdjustmentFormData(dataEntry, co))!.stockLedgersChosen).toBe(true);
  });

  it("can choose other ledgers while no stock has been posted, but the Inventory ledger stays reserved for stock", async () => {
    const view = (await getStockSettings(owner, co))!;
    const chosen = view.chosen!;
    expect(
      await setStockLedgers(owner, co, {
        inventoryId: chosen.inventory.id,
        cogsId: chosen.cogs.id,
        adjustmentId: chosen.adjustment.id,
      }),
    ).toEqual({ ok: true, value: undefined });
    // The Inventory ledger cannot be one of the other two.
    expect(
      await setStockLedgers(owner, co, {
        inventoryId: chosen.inventory.id,
        cogsId: chosen.inventory.id,
        adjustmentId: chosen.adjustment.id,
      }),
    ).toMatchObject({ ok: false, token: "kg_invalid_stock_ledger" });
    expect(
      await setStockLedgers(dataEntry, co, {
        inventoryId: chosen.inventory.id,
        cogsId: chosen.cogs.id,
        adjustmentId: chosen.adjustment.id,
      }),
    ).toMatchObject({ ok: false });
    // A plain invoice line may not post to Inventory.
    const form = (await getInvoiceFormData(owner, co, "sales"))!;
    expect(form.inventoryLedgerId).toBe(chosen.inventory.id);
    expect(form.stockLedgersChosen).toBe(true);
    expect(
      await saveInvoiceDraft(owner, co, {
        kind: "sales",
        partyId: customer,
        date: day,
        lines: [{ description: "Sneaky", quantity: "1", rate: "5", ledgerId: chosen.inventory.id }],
      }),
    ).toMatchObject({ ok: false, token: "kg_stock_ledger_reserved" });
  });
});

describe("stock adjustments", () => {
  let openingId: string;

  it("refuses a line of an inactive item", async () => {
    expect(await setItemActive(owner, co, { id: bolt, active: false })).toEqual({ ok: true, value: undefined });
    expect(await saveAndPostAdjustment(owner, co, adjustment([inLine(bolt, "1", "1.00")]))).toMatchObject({
      ok: false,
      token: "kg_item_inactive",
    });
    expect(await setItemActive(owner, co, { id: bolt, active: true })).toEqual({ ok: true, value: undefined });
  });

  it("saves a draft, edits it, and only someone who may post can post it", async () => {
    const id = unwrap(
      await saveAdjustmentDraft(
        dataEntry,
        co,
        adjustment([inLine(rod, "10", "1000.00", "Opening stock"), inLine(bolt, "100", "250.00")]),
      ),
    );
    const draft = (await getAdjustmentLines(owner, co, id))!;
    expect(draft).toHaveLength(2);
    expect(draft[0]).toMatchObject({
      lineNo: 1,
      itemName: "Steel rod",
      itemUnit: "kg",
      direction: "in",
      quantity: "10.000",
      value: "1000.00",
      reason: "Opening stock",
    });
    expect((await getVoucher(owner, co, id))!.voucher).toMatchObject({
      type: "stock_adjustment",
      status: "draft",
      number: null,
    });
    // Editing replaces the lines of the same draft.
    expect(await saveAdjustmentDraft(dataEntry, co, { ...adjustment([inLine(rod, "10", "1000.00")]), id })).toEqual({
      ok: true,
      value: id,
    });
    expect(await getAdjustmentLines(owner, co, id)).toHaveLength(1);
    expect(await postVoucher(dataEntry, co, { id })).toMatchObject({ ok: false }); // Data Entry prepares, somebody else posts
    expect(unwrap(await postVoucher(owner, co, { id }))).toBe("1");
    // A posted adjustment is never edited in place.
    expect(await saveAdjustmentDraft(dataEntry, co, { ...adjustment([inLine(rod, "99", "1.00")]), id })).toMatchObject({
      ok: false,
    });
    // Reverse it so the opening stock below is the only stock: the reversal takes the stock back at its original cost.
    const reversal = unwrap(await reverseVoucher(owner, co, { id, reason: "entered twice", date: day }));
    expect((await getItem(owner, co, rod))!.item).toMatchObject({ onHand: "0.000", stockValue: "0.00" });
    expect((await getVoucher(owner, co, reversal))!.voucher.reverses).toMatchObject({ id });
    // The reversal voucher has no adjustment lines of its own.
    expect(await getAdjustmentLines(owner, co, reversal)).toEqual([]);
  });

  it("posts the opening stock: Inventory debited, the adjustment ledger credited, the stock summary agrees to the paisa", async () => {
    const posted = unwrap(
      await saveAndPostAdjustment(
        owner,
        co,
        adjustment([inLine(rod, "10", "1000.00", "Opening stock"), inLine(bolt, "100", "250.00", "Opening stock")]),
      ),
    );
    openingId = posted.id;
    const voucher = (await getVoucher(owner, co, openingId))!.voucher;
    expect(voucher).toMatchObject({
      type: "stock_adjustment",
      status: "posted",
      totalDebit: "1250.00",
      totalCredit: "1250.00",
    });
    const sides = voucher.lines.map((l) => [l.ledgerName, l.debit, l.credit]);
    expect(sides).toEqual(
      expect.arrayContaining([
        ["Inventory", "1250.00", "0.00"],
        ["Stock Adjustments", "0.00", "1250.00"],
      ]),
    );
    expect((await getAdjustmentLines(owner, co, openingId))!.map((l) => l.value)).toEqual(["1000.00", "250.00"]);

    const summary = (await getStockSummary(owner, co, "2026-06-30"))!;
    expect(summary.rows.map((r) => [r.name, r.qty, r.averageCost, r.value])).toEqual([
      ["Bolt M8", "100.000", "2.50", "250.00"],
      ["Steel rod", "10.000", "100.00", "1000.00"],
    ]);
    expect(summary).toMatchObject({
      totalValue: "1250.00",
      ledgerBalance: "1250.00",
      reconciliation: { difference: "0.00", agrees: true },
      inventoryLedger: { name: "Inventory" },
      valuation: "weighted_average",
      negativeStock: "not_allowed",
    });
    // Before the movement date there is nothing, on both sides.
    const earlier = (await getStockSummary(owner, co, "2026-04-09"))!;
    expect(earlier.rows).toEqual([]);
    expect(earlier).toMatchObject({
      totalValue: "0.00",
      ledgerBalance: "0.00",
      reconciliation: { difference: "0.00", agrees: true },
    });
    expect(await getStockSummary(owner, co, "2026-13-45")).toBeNull();
  });

  it("refuses an adjustment-out above the stock on hand while negative stock is not allowed, and changes nothing", async () => {
    expect(await saveAndPostAdjustment(owner, co, adjustment([outLine(rod, "10.001")]))).toMatchObject({
      ok: false,
      token: "kg_negative_stock",
    });
    expect((await getItem(owner, co, rod))!.item.onHand).toBe("10.000");
    // Nothing was saved either: saving and posting is ONE transaction.
    expect(await getStockSummary(owner, co)).toMatchObject({ totalValue: "1250.00" });
  });

  it("validates a line before the round trip, with a fixed message", async () => {
    expect(await saveAdjustmentDraft(owner, co, adjustment([inLine(rod, "1.0005", "5.00")]))).toMatchObject({
      ok: false,
      token: "kg_invalid_quantity",
    });
    expect(await saveAdjustmentDraft(owner, co, adjustment([inLine(rod, "1", "")]))).toMatchObject({
      ok: false,
      token: "kg_invalid_amount",
    });
    expect(await saveAdjustmentDraft(owner, co, adjustment([{ ...outLine(rod, "1"), value: "5.00" }]))).toMatchObject({
      ok: false,
      token: "kg_invalid_stock_lines",
    });
    expect(await saveAdjustmentDraft(owner, co, adjustment([]))).toMatchObject({
      ok: false,
      token: "kg_invalid_stock_lines",
    });
    expect(await saveAdjustmentDraft(owner, co, adjustment([inLine(uuid(), "1", "5.00")]))).toMatchObject({
      ok: false,
    });
  });
});

describe("purchases and sales of items", () => {
  let purchaseId: string, saleId: string;

  it("a purchase bill of an item needs no ledger: it is posted to Inventory and the stock goes up", async () => {
    const posted = unwrap(
      await saveAndPostInvoice(owner, co, {
        kind: "purchase",
        partyId: supplier,
        date: "2026-04-15",
        lines: [{ description: "Steel rod", quantity: "10", rate: "120", ledgerId: "", itemId: rod }],
      }),
    );
    purchaseId = posted.id;
    const bill = (await getInvoice(owner, co, purchaseId))!.invoice;
    expect(bill.lines[0]).toMatchObject({ itemId: rod, itemName: "Steel rod", itemUnit: "kg", amount: "1200.00" });
    expect(bill.postings.map((p) => [p.ledgerName, p.debit, p.credit, p.kind])).toEqual(
      expect.arrayContaining([["Inventory", "1200.00", "0.00", "normal"]]),
    );
    expect((await getItem(owner, co, rod))!).toMatchObject({
      item: { onHand: "20.000", stockValue: "2200.00" },
      averageCost: "110.00",
      hasMovements: true,
    });
  });

  it("a sale costs the stock at weighted average (15 of 20 worth 2,200.00 = 1,650.00) and posts it in the same voucher", async () => {
    const posted = unwrap(
      await saveAndPostInvoice(owner, co, {
        kind: "sales",
        partyId: customer,
        date: "2026-04-20",
        lines: [{ description: "Steel rod", quantity: "15", rate: "130", ledgerId: salesLedger, itemId: rod }],
      }),
    );
    saleId = posted.id;
    const sale = (await getInvoice(owner, co, saleId))!.invoice;
    expect(sale.total).toBe("1950.00");
    // The system cost lines are part of the books, not of the invoice: they are flagged, never counted in the invoice total.
    const system = sale.postings.filter((p) => p.kind === "stock_cost").map((p) => [p.ledgerName, p.debit, p.credit]);
    expect(system).toEqual(
      expect.arrayContaining([
        ["Cost of Goods Sold", "1650.00", "0.00"],
        ["Inventory", "0.00", "1650.00"],
      ]),
    );
    expect(sale.postings.filter((p) => p.kind === "normal").map((p) => [p.debit, p.credit])).toEqual(
      expect.arrayContaining([
        ["1950.00", "0.00"],
        ["0.00", "1950.00"],
      ]),
    );
    expect((await getItem(owner, co, rod))!.item).toMatchObject({ onHand: "5.000", stockValue: "550.00" });
  });

  it("the stock summary still equals the Inventory ledger after purchases and sales", async () => {
    const summary = (await getStockSummary(owner, co))!;
    expect(summary.reconciliation).toEqual({ difference: "0.00", agrees: true });
    expect(summary.rows.map((r) => [r.name, r.qty, r.value])).toEqual([
      ["Bolt M8", "100.000", "250.00"],
      ["Steel rod", "5.000", "550.00"],
    ]);
    expect(summary.totalValue).toBe("800.00");
    // As on the day of the purchase (before the sale) the rod was 20 worth 2,200.00 on both sides.
    const mid = (await getStockSummary(owner, co, "2026-04-15"))!;
    expect(mid.rows.find((r) => r.name === "Steel rod")).toMatchObject({ qty: "20.000", value: "2200.00" });
    expect(mid.reconciliation?.agrees).toBe(true);
  });

  it("the item's stock ledger lists every movement in posting order with exact running figures and an opening of nothing", async () => {
    const ledger = (await getItemLedger(owner, co, rod))!;
    expect(ledger.opening).toEqual({ qty: "0.000", value: "0.00" });
    expect(ledger.truncated).toBe(false);
    const rows = ledger.movements.map((m) => [
      m.type,
      m.qtyIn,
      m.qtyOut,
      m.valueIn,
      m.valueOut,
      m.runningQty,
      m.runningValue,
      m.href,
    ]);
    // 1: opening stock 10 @ 100; 2: its reversal; 3 (the second opening in); 4: purchase; 5: sale.
    expect(rows).toEqual([
      ["adjustment", "10.000", "0.000", "1000.00", "0.00", "10.000", "1000.00", "adjustment"],
      ["reversal", "0.000", "10.000", "0.00", "1000.00", "0.000", "0.00", "voucher"],
      ["adjustment", "10.000", "0.000", "1000.00", "0.00", "10.000", "1000.00", "adjustment"],
      ["purchase", "10.000", "0.000", "1200.00", "0.00", "20.000", "2200.00", "invoice"],
      ["sale", "0.000", "15.000", "0.00", "1650.00", "5.000", "550.00", "invoice"],
    ]);
    const seqs = ledger.movements.map((m) => BigInt(m.seq));
    expect(seqs).toEqual([...seqs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    expect(new Set(seqs.map(String)).size).toBe(seqs.length);
    expect(ledger.movements[4]).toMatchObject({ voucherId: saleId, voucherNumber: expect.any(String) });
    expect(ledger.movements[3]?.voucherId).toBe(purchaseId);
    // Someone who may not see accounts gets nothing; a stranger neither.
    expect(await getItemLedger(outsider, co, rod)).toBeNull();
    expect(await getItemLedger(owner, co, uuid())).toBeNull();
  });

  it("an invoice line that names an item of another company, or an unknown one, is refused", async () => {
    const foreign = unwrap(await createItem(otherOwner, otherCo, { name: "Foreign", unit: "pcs" }));
    for (const itemId of [foreign, uuid()]) {
      const refused = await saveInvoiceDraft(owner, co, {
        kind: "sales",
        partyId: customer,
        date: day,
        lines: [{ description: "X", quantity: "1", rate: "5", ledgerId: salesLedger, itemId }],
      });
      expect(refused.ok).toBe(false);
    }
  });

  it("reversing the sale puts the stock back at the ORIGINAL cost, and a replacement draft keeps its item lines", async () => {
    const reversal = unwrap(
      await reverseVoucher(owner, co, { id: saleId, reason: "wrong customer", date: "2026-04-21" }),
    );
    expect((await getItem(owner, co, rod))!.item).toMatchObject({ onHand: "20.000", stockValue: "2200.00" });
    const ledger = (await getItemLedger(owner, co, rod))!;
    expect(ledger.movements.at(-1)).toMatchObject({
      type: "reversal",
      qtyIn: "15.000",
      valueIn: "1650.00",
      href: "voucher",
    });
    expect((await getVoucher(owner, co, reversal))!.voucher.reverses).toMatchObject({ id: saleId });
    expect((await getStockSummary(owner, co))!.reconciliation).toEqual({ difference: "0.00", agrees: true });

    const replacement = unwrap(await createReplacementDraft(owner, co, { id: saleId }));
    const draft = (await getInvoice(owner, co, replacement))!.invoice;
    expect(draft.status).toBe("draft");
    expect(draft.lines[0]).toMatchObject({ itemId: rod, quantity: "15.000" });
  });
});

describe("the valuation method and the negative-stock choice", () => {
  it("are locked once stock has been posted, and so is the Inventory ledger", async () => {
    expect(await setCompanyPolicy(owner, co, { key: "stock_valuation", value: "fifo" })).toMatchObject({
      ok: false,
      token: "kg_policy_locked",
    });
    expect(await setCompanyPolicy(owner, co, { key: "negative_stock", value: "allowed" })).toMatchObject({
      ok: false,
      token: "kg_policy_locked",
    });
    const view = (await getStockSettings(owner, co))!;
    expect(view.locked).toBe(true);
    expect(view.valuation).toBe("weighted_average");
    const chosen = view.chosen!;
    const spare = unwrap(await createLedger(owner, co, { groupId: assets, name: "Another stock" }));
    expect(
      await setStockLedgers(owner, co, {
        inventoryId: spare,
        cogsId: chosen.cogs.id,
        adjustmentId: chosen.adjustment.id,
      }),
    ).toMatchObject({ ok: false, token: "kg_policy_locked" });
  });

  it("a company that has not posted any stock can choose FIFO and negative stock, and the choice is used", async () => {
    // A second company, untouched by the tests above.
    const second = unwrap(await createCompany(otherOwner, { name: `Stk Fifo ${tag}`, fyStartMonth: 4 }));
    ids.companies.push(second);
    unwrap(
      await createFinancialYear(otherOwner, second, {
        label: "2026-27",
        startDate: "2026-04-01",
        endDate: "2027-03-31",
      }),
    );
    const a = unwrap(await createGroup(otherOwner, second, { name: "Assets", nature: "asset" }));
    const e = unwrap(await createGroup(otherOwner, second, { name: "Expenses", nature: "expense" }));
    const i = unwrap(await createGroup(otherOwner, second, { name: "Income", nature: "income" }));
    const sales = unwrap(await createLedger(otherOwner, second, { groupId: i, name: "Sales" }));
    const party = unwrap(await createParty(otherOwner, second, { kind: "customer", name: "Buyer", groupId: a }));
    const vendor = unwrap(await createParty(otherOwner, second, { kind: "supplier", name: "Seller", groupId: a }));
    unwrap(await createStockLedgers(otherOwner, second, { inventoryGroupId: a, cogsGroupId: e, adjustmentGroupId: e }));
    expect(await setCompanyPolicy(otherOwner, second, { key: "stock_valuation", value: "fifo" })).toEqual({
      ok: true,
      value: undefined,
    });
    expect(await setCompanyPolicy(otherOwner, second, { key: "negative_stock", value: "allowed" })).toEqual({
      ok: true,
      value: undefined,
    });
    const widget = unwrap(await createItem(otherOwner, second, { name: "Widget", unit: "pcs" }));
    unwrap(await saveAndPostAdjustment(otherOwner, second, adjustment([inLine(widget, "10", "1000.00")])));
    unwrap(
      await saveAndPostInvoice(otherOwner, second, {
        kind: "purchase",
        partyId: vendor,
        date: "2026-04-12",
        lines: [{ description: "Widget", quantity: "10", rate: "120", ledgerId: "", itemId: widget }],
      }),
    );
    const sale = unwrap(
      await saveAndPostInvoice(otherOwner, second, {
        kind: "sales",
        partyId: party,
        date: "2026-04-20",
        lines: [{ description: "Widget", quantity: "15", rate: "130", ledgerId: sales, itemId: widget }],
      }),
    );
    // FIFO: 10 at 100 and 5 at 120 = 1,600.00 (weighted average would be 1,650.00).
    const cost = (await getInvoice(otherOwner, second, sale.id))!.invoice.postings.filter(
      (p) => p.kind === "stock_cost",
    );
    expect(cost.map((p) => [p.ledgerName, p.debit, p.credit])).toEqual(
      expect.arrayContaining([
        ["Cost of Goods Sold", "1600.00", "0.00"],
        ["Inventory", "0.00", "1600.00"],
      ]),
    );
    // Negative stock allowed: 10 more than the 5 left; the short part is costed at the last known unit cost (120.00).
    const over = unwrap(
      await saveAndPostInvoice(otherOwner, second, {
        kind: "sales",
        partyId: party,
        date: "2026-04-21",
        lines: [{ description: "Widget", quantity: "8", rate: "130", ledgerId: sales, itemId: widget }],
      }),
    );
    expect((await getItem(otherOwner, second, widget))!.item).toMatchObject({ onHand: "-3.000" });
    const overCost = (await getInvoice(otherOwner, second, over.id))!.invoice.postings.filter(
      (p) => p.kind === "stock_cost",
    );
    // 5 on hand worth 600.00 plus 3 short at 120.00 = 960.00.
    expect(overCost.map((p) => [p.ledgerName, p.debit])).toEqual(
      expect.arrayContaining([["Cost of Goods Sold", "960.00"]]),
    );
    expect((await getStockSummary(otherOwner, second))!.reconciliation).toEqual({ difference: "0.00", agrees: true });
  });
});
