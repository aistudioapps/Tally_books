/**
 * The invoices module (src/modules/invoices) against the REAL PostgreSQL through withTenant and the real Prisma client:
 * the layer where "the function works in SQL" can still fail in the application (parameter typing of uuid[], date, jsonb,
 * numeric to text, error mapping, JSON-serialisable views). The rules themselves are tested in invoices.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { issueVerifiedUser as issueRaw, type VerifiedUser } from "../../src/lib/auth/verified-user.server";
import { disconnectPrismaForTests } from "../../src/lib/db/client.server";
import { resetServerEnvForTests } from "../../src/lib/env.server";
import { createGroup, createLedger } from "../../src/modules/accounts";
import { createCompany } from "../../src/modules/companies";
import { createFinancialYear } from "../../src/modules/financial-years";
import {
  createRoundOffLedger,
  getAgeing,
  getInvoice,
  getInvoiceFormData,
  getRoundOffSetting,
  listInvoices,
  listPartiesForInvoice,
  saveAndPostInvoice,
  saveInvoiceDraft,
  setRoundOffLedger,
} from "../../src/modules/invoices";
import { createParty, receiveMoney } from "../../src/modules/parties";
import {
  createReplacementDraft,
  discardDraft,
  getVoucher,
  getVoucherList,
  postVoucher,
  reverseVoucher,
  saveAndPost,
} from "../../src/modules/vouchers";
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
    await c.query("INSERT INTO app.users (id, email, full_name) VALUES ($1,$2,$3)", [id, email, `Inv ${label}`]);
  });
  ids.users.push(id);
  return issue({ id, email, emailConfirmed: true });
};

const unwrap = <T>(r: { ok: true; value: T } | { ok: false; token: string }): T => {
  if (!r.ok) throw new Error(`expected ok, got ${r.token}`);
  return r.value;
};

let owner: VerifiedUser, dataEntry: VerifiedUser, viewer: VerifiedUser, outsider: VerifiedUser;
let co: string;
let roundOffGroup: string;
let incomeLedger: string, cash: string;
let alpha: string, beta: string, vendor: string; // customers Alpha and Beta, supplier Vendor

const line = (description: string, quantity: string, rate: string, ledgerId = incomeLedger) => ({
  description,
  quantity,
  rate,
  ledgerId,
});
const draft = (extra: Record<string, unknown> = {}) => ({
  kind: "sales",
  partyId: alpha,
  date: "2026-06-15",
  lines: [line("Goods", "2", "100.00")],
  ...extra,
});

beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", localUrl("app_runtime"));
  vi.stubEnv("AUTH_API_URL", "http://127.0.0.1:54321");
  resetServerEnvForTests();
  [owner, dataEntry, viewer, outsider] = [
    await make("owner"),
    await make("clerk"),
    await make("viewer"),
    await make("outsider"),
  ];
  co = unwrap(await createCompany(owner, { name: `Inv Co ${tag}`, fyStartMonth: 4 }));
  ids.companies.push(co);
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
  const assets = unwrap(await createGroup(owner, co, { name: "Assets", nature: "asset" }));
  const income = unwrap(await createGroup(owner, co, { name: "Income", nature: "income" }));
  roundOffGroup = unwrap(await createGroup(owner, co, { name: "Expenses", nature: "expense" }));
  incomeLedger = unwrap(await createLedger(owner, co, { groupId: income, name: "Sales" }));
  cash = unwrap(await createLedger(owner, co, { groupId: assets, name: "Cash" }));
  alpha = unwrap(await createParty(owner, co, { kind: "customer", name: "Alpha Traders", groupId: assets }));
  beta = unwrap(await createParty(owner, co, { kind: "customer", name: "Beta Stores", groupId: assets }));
  vendor = unwrap(await createParty(owner, co, { kind: "supplier", name: "Vendor Supplies", groupId: assets }));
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
      "company_policies",
      "invoice_lines",
      "invoices",
      "invoice_settings",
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

describe("saving, refusals and the Round Off ledger", () => {
  it("validates before the round trip (fixed tokens) and the database refuses what needs the Round Off ledger first", async () => {
    expect(await saveInvoiceDraft(owner, co, draft({ lines: [line("Half", "0.5", "33.33")] }))).toMatchObject({
      ok: false,
      token: "kg_line_amount_inexact",
    });
    expect(await saveInvoiceDraft(owner, co, draft({ date: "2026-02-30" }))).toMatchObject({
      ok: false,
      token: "kg_invalid_date",
    });
    expect(await saveInvoiceDraft(owner, co, { ...draft(), lines: [] })).toMatchObject({
      ok: false,
      token: "kg_invalid_invoice_lines",
    });
    // 10.40 needs a round-off of -0.40 and nothing has been chosen yet
    const refused = await saveInvoiceDraft(owner, co, draft({ lines: [line("Odd", "1", "10.40")] }));
    expect(refused).toMatchObject({ ok: false, token: "kg_round_off_ledger_required" });
    if (!refused.ok) expect(refused.error).not.toMatch(/kg_|sql|violat/i);
  });

  it("shows the empty setting, creates the Round Off ledger in a chosen group in one step, and lets it be changed", async () => {
    const before = await getRoundOffSetting(owner, co);
    expect(before).toMatchObject({ ledger: null, suggestedName: "Round Off" });
    expect(before!.groups.map((g) => g.name)).toContain("Expenses");
    expect(before!.ledgers.length).toBeGreaterThan(2);
    expect(JSON.parse(JSON.stringify(before))).toEqual(before);

    const created = await createRoundOffLedger(owner, co, { groupId: roundOffGroup });
    const roundOffId = unwrap(created);
    const after = await getRoundOffSetting(owner, co);
    expect(after!.ledger).toEqual({ id: roundOffId, name: "Round Off", active: true });
    // a second "Round Off" in the same group is a conflict, not a silent duplicate
    expect(await createRoundOffLedger(owner, co, { groupId: roundOffGroup })).toMatchObject({ ok: false });
    expect(await setRoundOffLedger(owner, co, { ledgerId: roundOffId })).toEqual({ ok: true, value: undefined });
    expect(await setRoundOffLedger(owner, co, { ledgerId: "x" })).toMatchObject({ ok: false, token: "kg_not_found" });
  });

  it("only company.update changes it; a viewer can read it; an outsider cannot", async () => {
    expect(await setRoundOffLedger(dataEntry, co, { ledgerId: cash })).toMatchObject({
      ok: false,
      token: "kg_forbidden",
    });
    expect(await createRoundOffLedger(viewer, co, { groupId: roundOffGroup })).toMatchObject({
      ok: false,
      token: "kg_forbidden",
    });
    const view = await getRoundOffSetting(viewer, co);
    expect(view!.ledger?.name).toBe("Round Off");
    expect(view!.groups).toEqual([]); // no accounts.manage: nothing to create in
    expect(await getRoundOffSetting(outsider, co)).toBeNull();
  });
});

describe("a sales invoice from draft to paid", () => {
  let first = "";
  let second = "";

  it("saves a draft and reads it back exactly: lines, subtotal, round-off, total, words and generated postings", async () => {
    first = unwrap(
      await saveInvoiceDraft(
        owner,
        co,
        draft({
          dueDate: "2026-07-15",
          partyReference: "PO-17",
          notes: "Net 30",
          lines: [line("Widget", "3", "33.33"), line("Service", "1", "100.00")],
          idempotencyKey: `inv-${tag}-0001`,
        }),
      ),
    );
    // the same submission again returns the same draft
    expect(unwrap(await saveInvoiceDraft(owner, co, draft({ idempotencyKey: `inv-${tag}-0001` })))).toBe(first);
    const view = await getInvoice(owner, co, first);
    const invoice = view!.invoice;
    expect(invoice).toMatchObject({
      id: first,
      kind: "sales",
      status: "draft",
      number: null,
      date: "2026-06-15",
      dueDate: "2026-07-15",
      partyReference: "PO-17",
      notes: "Net 30",
      subtotal: "199.99",
      roundOff: "0.01",
      total: "200.00",
      totalInWords: "Rupees Two Hundred Only",
      party: { id: alpha, name: "Alpha Traders", kind: "customer", active: true },
      payment: null,
      reversedBy: null,
      replaces: null,
    });
    expect(invoice.lines).toEqual([
      {
        lineNo: 1,
        description: "Widget",
        quantity: "3.000",
        rate: "33.33",
        amount: "99.99",
        ledgerId: incomeLedger,
        ledgerName: "Sales",
        ledgerActive: true,
        // D-064: a line without an item carries empty item fields.
        itemId: null,
        itemName: null,
        itemUnit: null,
        // D-065: a line without tax carries empty tax fields.
        taxRateId: null,
        taxRatePercent: null,
        taxRateName: null,
        hsnSac: null,
        cgst: null,
        sgst: null,
        igst: null,
      },
      {
        lineNo: 2,
        description: "Service",
        quantity: "1.000",
        rate: "100.00",
        amount: "100.00",
        ledgerId: incomeLedger,
        ledgerName: "Sales",
        ledgerActive: true,
        itemId: null,
        itemName: null,
        itemUnit: null,
        taxRateId: null,
        taxRatePercent: null,
        taxRateName: null,
        hsnSac: null,
        cgst: null,
        sgst: null,
        igst: null,
      },
    ]);
    expect(invoice.postings.map((p) => [p.ledgerName, p.debit, p.credit])).toEqual([
      ["Alpha Traders", "200.00", "0.00"],
      ["Sales", "0.00", "199.99"],
      ["Round Off", "0.00", "0.01"],
    ]);
    expect(view!.companyName).toBe(`Inv Co ${tag}`);
    expect(view!.permissions).toContain("vouchers.view");
    expect(JSON.parse(JSON.stringify(view))).toEqual(view);
  });

  it("a draft is editable and Data Entry may draft but not post", async () => {
    expect(
      unwrap(
        await saveInvoiceDraft(
          owner,
          co,
          draft({
            id: first,
            dueDate: "2026-07-15",
            partyReference: "PO-17",
            notes: "Net 30",
            lines: [line("Bulk", "10", "100.00")],
          }),
        ),
      ),
    ).toBe(first);
    expect((await getInvoice(owner, co, first))!.invoice).toMatchObject({
      subtotal: "1000.00",
      roundOff: "0.00",
      total: "1000.00",
      totalInWords: "Rupees One Thousand Only",
    });
    expect(
      unwrap(await saveInvoiceDraft(dataEntry, co, draft({ lines: [line("Clerk draft", "1", "50.00")] }))),
    ).toBeTruthy();
    expect(await saveAndPostInvoice(dataEntry, co, draft())).toMatchObject({ ok: false, token: "kg_forbidden" });
    expect(await saveInvoiceDraft(viewer, co, draft())).toMatchObject({ ok: false, token: "kg_forbidden" });
    expect(await saveInvoiceDraft(outsider, co, draft())).toMatchObject({ ok: false, token: "kg_not_found" });
  });

  it("saves and posts in one step; posting gives the number and the invoice becomes Unpaid", async () => {
    const posted = unwrap(
      await saveAndPostInvoice(
        owner,
        co,
        draft({ date: "2026-05-01", dueDate: "2026-05-31", lines: [line("Old stock", "1", "400.00")] }),
      ),
    );
    expect(posted.number).toBe("1");
    second = unwrap(await postVoucher(owner, co, { id: first }));
    expect(second).toBe("2");
    const view = (await getInvoice(owner, co, first))!.invoice;
    expect(view).toMatchObject({
      status: "posted",
      number: "2",
      payment: { status: "unpaid", paid: "0.00", outstanding: "1000.00" },
    });
    expect(view.postedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    // an invoice is a voucher too: the generic detail returns it with its display type
    expect((await getVoucher(owner, co, first))!.voucher).toMatchObject({ type: "sales", number: "2" });
    const vouchers = await getVoucherList(owner, co, { type: null });
    expect(vouchers!.vouchers.some((v) => v.type === "sales")).toBe(true);
    // a posted invoice can no longer be edited
    expect(await saveInvoiceDraft(owner, co, draft({ id: first }))).toMatchObject({
      ok: false,
      token: "kg_voucher_immutable",
    });
  });

  it("the list filters by kind, status, party, date and search, pages, sorts, and carries the payment status", async () => {
    const all = (await listInvoices(owner, co))!;
    expect(all.matchCount).toBeGreaterThanOrEqual(3);
    expect(all.invoices[0]).toMatchObject({ kind: "sales" });
    expect(all.permissions).toContain("vouchers.create");
    expect((await listInvoices(owner, co, { status: "posted" }))!.invoices.every((i) => i.status === "posted")).toBe(
      true,
    );
    expect(
      (await listInvoices(owner, co, { status: "draft" }))!.invoices.every(
        (i) => i.status === "draft" && i.number === null && i.payment === null,
      ),
    ).toBe(true);
    expect((await listInvoices(owner, co, { kind: "purchase" }))!.matchCount).toBe(0);
    const byParty = (await listInvoices(owner, co, { party: alpha, status: "posted" }))!;
    expect(byParty.matchCount).toBe(2);
    expect(byParty.invoices.map((i) => i.partyName)).toEqual(["Alpha Traders", "Alpha Traders"]);
    expect((await listInvoices(owner, co, { party: beta }))!.matchCount).toBe(0);
    expect((await listInvoices(owner, co, { q: "alpha", status: "posted" }))!.matchCount).toBe(2);
    expect((await listInvoices(owner, co, { q: "PO-17" }))!.matchCount).toBe(1);
    expect((await listInvoices(owner, co, { q: "100%_" }))!.matchCount).toBe(0); // wildcards are literal
    expect(
      (await listInvoices(owner, co, { from: "2026-06-01", to: "2026-06-30", status: "posted" }))!.matchCount,
    ).toBe(1);
    const byNumber = (await listInvoices(owner, co, { status: "posted", sort: "number", dir: "asc" }))!;
    expect(byNumber.invoices.map((i) => i.number)).toEqual(["1", "2"]);
    const byTotal = (await listInvoices(owner, co, { status: "posted", sort: "total", dir: "desc" }))!;
    expect(byTotal.invoices.map((i) => i.total)).toEqual(["1000.00", "400.00"]);
    expect(byTotal.matchedTotal).toBe("1400.00");
    const paged = (await listInvoices(owner, co, { status: "posted", size: 10, page: 99 }))!;
    expect([paged.page, paged.pageCount, paged.limit]).toEqual([1, 1, 10]); // a page past the end is the last page
    // payment status of a posted invoice, from the oldest-first function
    expect(byNumber.invoices.map((i) => i.payment?.status)).toEqual(["unpaid", "unpaid"]);
    expect(await listInvoices(outsider, co)).toBeNull();
  });

  it("a receipt pays the OLDEST invoice first: partly, then fully; the ageing report and the list agree", async () => {
    // Alpha owes 400.00 (number 1, May) + 1000.00 (number 2, June) = 1400.00
    unwrap(
      await receiveMoney(owner, co, {
        partyLedgerId: alpha,
        cashOrBankLedgerId: cash,
        amount: "150.00",
        date: "2026-07-01",
        idempotencyKey: `rcpt-${tag}-0001`,
      }),
    );
    const list = (await listInvoices(owner, co, { status: "posted", sort: "number", dir: "asc" }))!;
    expect(list.invoices.map((i) => [i.number, i.payment?.status, i.payment?.outstanding])).toEqual([
      ["1", "partly_paid", "250.00"],
      ["2", "unpaid", "1000.00"],
    ]);
    expect((await getInvoice(owner, co, first))!.invoice.payment).toEqual({
      status: "unpaid",
      paid: "0.00",
      outstanding: "1000.00",
    });

    unwrap(
      await receiveMoney(owner, co, {
        partyLedgerId: alpha,
        cashOrBankLedgerId: cash,
        amount: "250.00",
        date: "2026-07-02",
        idempotencyKey: `rcpt-${tag}-0002`,
      }),
    );
    const after = (await listInvoices(owner, co, { status: "posted", sort: "number", dir: "asc" }))!;
    expect(after.invoices.map((i) => [i.number, i.payment?.status])).toEqual([
      ["1", "paid"],
      ["2", "unpaid"],
    ]);

    const ageing = (await getAgeing(owner, co, { kind: "sales", asOf: "2026-09-30" }))!;
    expect(ageing).toMatchObject({ kind: "sales", asOf: "2026-09-30" });
    const alphaRow = ageing.parties.find((p) => p.partyId === alpha)!;
    expect([alphaRow.balance, alphaRow.outstanding, alphaRow.earlier]).toEqual(["1000.00", "1000.00", "0.00"]);
    expect(alphaRow.invoices).toHaveLength(1);
    expect(alphaRow.invoices[0]).toMatchObject({
      number: "2",
      total: "1000.00",
      outstanding: "1000.00",
      status: "unpaid",
    });
    expect(alphaRow.invoices[0]!.dueDate).toBe("2026-07-15");
    expect(alphaRow.invoices[0]!.bucket).toBe("d61_90"); // 77 days past the due date
    expect(ageing.totals.outstanding).toBe("1000.00");
    expect(ageing.rule).toMatch(/oldest invoices first/i);
    // beta has nothing and is left out; the rule note is always carried
    expect(ageing.parties.some((p) => p.partyId === beta)).toBe(false);
    // as at a date before the receipts, both invoices were outstanding in full
    const early = (await getAgeing(owner, co, { kind: "sales", asOf: "2026-06-20" }))!;
    expect(early.parties.find((p) => p.partyId === alpha)!.outstanding).toBe("1400.00");
    // before any invoice there is nothing
    expect((await getAgeing(owner, co, { kind: "sales", asOf: "2026-04-01" }))!.parties).toEqual([]);
  });

  it("a balance that invoices do not explain is the separate 'earlier balance' row; a credit is negative", async () => {
    // a journal debits Beta with 300.00 (an opening-like balance) and credits Cash
    unwrap(
      await saveAndPost(owner, co, {
        id: null,
        type: "journal",
        date: "2026-06-01",
        narration: "Opening-like balance",
        lines: [
          { ledgerId: beta, side: "debit", amount: "300.00", narration: null },
          { ledgerId: cash, side: "credit", amount: "300.00", narration: null },
        ],
        idempotencyKey: `jrnl-${tag}-0001`,
      }),
    );
    const ageing = (await getAgeing(owner, co, { kind: "sales", asOf: "2026-09-30" }))!;
    const betaRow = ageing.parties.find((p) => p.partyId === beta)!;
    expect([betaRow.balance, betaRow.outstanding, betaRow.earlier, betaRow.invoices.length]).toEqual([
      "300.00",
      "0.00",
      "300.00",
      0,
    ]);
    expect(ageing.totals.earlier).toBe("300.00");
    expect(ageing.totals.balance).toBe("1300.00");
    // an unreadable date falls back to today; an unknown kind to sales; no accounts.view means no report
    expect((await getAgeing(owner, co, { kind: "nonsense", asOf: "not a date" }))!.kind).toBe("sales");
    expect(await getAgeing(outsider, co, { kind: "sales" })).toBeNull();
  });
});

describe("a purchase bill, parties and the form data", () => {
  it("a bill credits the supplier; payables ageing uses the supplier side; parties list matching kinds first", async () => {
    const bill = unwrap(
      await saveAndPostInvoice(owner, co, {
        kind: "purchase",
        partyId: vendor,
        date: "2026-06-10",
        dueDate: "2026-06-25",
        partyReference: "SUP-0042",
        lines: [line("Stock", "20", "12.50", incomeLedger)],
      }),
    );
    expect(bill.number).toBe("1"); // purchases have their own series
    const view = (await getInvoice(owner, co, bill.id))!.invoice;
    expect(view).toMatchObject({
      kind: "purchase",
      total: "250.00",
      payment: { status: "unpaid", outstanding: "250.00" },
    });
    expect(view.postings.map((p) => [p.ledgerName, p.debit, p.credit])).toEqual([
      ["Vendor Supplies", "0.00", "250.00"],
      ["Sales", "250.00", "0.00"],
    ]);
    const payables = (await getAgeing(owner, co, { kind: "purchase", asOf: "2026-09-30" }))!;
    expect(payables.parties).toHaveLength(1);
    expect(payables.parties[0]).toMatchObject({
      partyId: vendor,
      balance: "250.00",
      outstanding: "250.00",
      earlier: "0.00",
    });
    expect(payables.parties[0]!.invoices[0]).toMatchObject({ number: "1", bucket: "over_90" });
    expect(payables.totals.buckets.over_90).toBe("250.00");

    const forSales = (await listPartiesForInvoice(owner, co, "sales"))!;
    expect(forSales.map((p) => [p.name, p.matchesKind])).toEqual([
      ["Alpha Traders", true],
      ["Beta Stores", true],
      ["Vendor Supplies", false],
    ]);
    const forPurchase = (await listPartiesForInvoice(owner, co, "purchase"))!;
    expect(forPurchase[0]).toMatchObject({ name: "Vendor Supplies", matchesKind: true });
    expect(await listPartiesForInvoice(owner, co, "payment")).toBeNull();
    expect(await listPartiesForInvoice(viewer, co, "sales")).toBeNull(); // no vouchers.create

    const form = (await getInvoiceFormData(owner, co, "sales"))!;
    expect(form.kind).toBe("sales");
    expect(form.roundOff?.name).toBe("Round Off");
    expect(form.ledgers.some((l) => l.name === "Sales" && l.path === "Income")).toBe(true);
    expect(form.years.map((y) => y.label)).toEqual(["2026-27"]);
    expect(await getInvoiceFormData(dataEntry, co, "sales")).not.toBeNull();
    expect(await getInvoiceFormData(viewer, co, "sales")).toBeNull();
  });
});

describe("corrections: reverse, replace, discard", () => {
  it("reverses an invoice (it stops counting as unpaid), links the chain, and the replacement is an invoice draft again", async () => {
    const id = unwrap(
      await saveAndPostInvoice(
        owner,
        co,
        draft({ partyId: beta, date: "2026-06-20", lines: [line("Wrong price", "1", "700.00")] }),
      ),
    ).id;
    expect((await getInvoice(owner, co, id))!.invoice.payment).toMatchObject({
      status: "unpaid",
      outstanding: "700.00",
    });
    expect(await createReplacementDraft(owner, co, { id })).toMatchObject({
      ok: false,
      token: "kg_original_not_reversed",
    });
    const reversalId = unwrap(await reverseVoucher(owner, co, { id, reason: "price was wrong", date: "2026-06-21" }));
    const reversed = (await getInvoice(owner, co, id))!.invoice;
    expect(reversed.reversedBy).toMatchObject({ id: reversalId, reason: "price was wrong" });
    expect(reversed.payment).toBeNull(); // reversed: no longer Unpaid / Paid
    expect(
      (await listInvoices(owner, co, { party: beta, status: "posted" }))!.invoices.find((i) => i.id === id),
    ).toMatchObject({
      reversedBy: { id: reversalId },
      payment: null,
    });
    // the reversal voucher is an ordinary sales voucher without an invoice header
    expect(await getInvoice(owner, co, reversalId)).toBeNull();
    expect((await getVoucher(owner, co, reversalId))!.voucher.type).toBe("sales");
    // ageing: the reversed invoice and its reversal net to nothing; Beta still shows only the earlier balance
    const beta1 = (await getAgeing(owner, co, { kind: "sales", asOf: "2026-09-30" }))!.parties.find(
      (p) => p.partyId === beta,
    )!;
    expect([beta1.outstanding, beta1.earlier]).toEqual(["0.00", "300.00"]);

    const replacementId = unwrap(await createReplacementDraft(owner, co, { id }));
    const replacement = (await getInvoice(owner, co, replacementId))!.invoice;
    expect(replacement).toMatchObject({
      kind: "sales",
      status: "draft",
      total: "700.00",
      replaces: { id },
      party: { id: beta },
    });
    expect(replacement.lines.map((l) => l.description)).toEqual(["Wrong price"]);
    expect((await getInvoice(owner, co, id))!.invoice.replacedBy).toMatchObject({ id: replacementId, status: "draft" });
    unwrap(
      await saveInvoiceDraft(
        owner,
        co,
        draft({ id: replacementId, partyId: beta, date: "2026-06-20", lines: [line("Right price", "1", "650.00")] }),
      ),
    );
    expect(unwrap(await postVoucher(owner, co, { id: replacementId }))).toMatch(/^\d+$/);
    expect((await getInvoice(owner, co, replacementId))!.invoice).toMatchObject({
      status: "posted",
      total: "650.00",
      payment: { status: "unpaid" },
    });
  });

  it("a discarded draft keeps its row but never counts; another company's invoice is not found", async () => {
    const id = unwrap(await saveInvoiceDraft(owner, co, draft({ lines: [line("To discard", "1", "5.00")] })));
    expect(await discardDraft(owner, co, { id })).toEqual({ ok: true, value: undefined });
    expect((await getInvoice(owner, co, id))!.invoice).toMatchObject({ status: "discarded", payment: null });
    expect(await saveInvoiceDraft(owner, co, draft({ id }))).toMatchObject({
      ok: false,
      token: "kg_voucher_immutable",
    });
    // somebody else's company hint never reveals it
    const other = unwrap(await createCompany(outsider, { name: `Other ${tag}`, fyStartMonth: 4 }));
    ids.companies.push(other);
    expect(await getInvoice(outsider, other, id)).toBeNull();
    expect(await getInvoice(outsider, co, id)).toBeNull();
    expect(await getInvoice(owner, co, "not-a-uuid")).toBeNull();
    expect((await listInvoices(outsider, other))!.matchCount).toBe(0);
  });
});
