/**
 * Year-end is "balance forward, Tally style" (owner rule, Q-005, 2026-12-08), through the real application modules against
 * the REAL PostgreSQL: two financial years with income, expense, asset and liability postings, a reversed voucher and
 * drafts. The closing balances of the real accounts become the next year's openings, income and expense ledgers open the
 * new year at zero, the profit of the earlier years is ONE visible line, no closing entry is ever posted, and the
 * Trial Balance and the Balance Sheet agree in both years. Every figure is worked out by hand and reconciled with
 * independent SQL over the tables.
 *
 * Year 1 (2025-26): capital 100,000 into the bank; sales 30,000 in cash; rent 12,000.50 from the bank; a 20,000 loan in
 *   cash; an electricity voucher of 777 that is reversed (both stay posted and net to zero).
 *   Bank 87,999.50 Dr, Cash 50,000 Dr, Capital 100,000 Cr, Loan 20,000 Cr; profit 30,000 - 12,000.50 = 17,999.50.
 * Year 2 (2026-27): sales 50,000 into the bank; electricity 3,120 from cash; a 500 sales return in cash; 5,000 of the loan
 *   repaid from the bank. Bank 132,999.50 Dr, Cash 46,380 Dr, Loan 15,000 Cr; this year's profit 49,500 - 3,120 =
 *   46,380 and 64,379.50 since the first posting.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { issueVerifiedUser as issueRaw, type VerifiedUser } from "../../src/lib/auth/verified-user.server";
import { disconnectPrismaForTests } from "../../src/lib/db/client.server";
import { resetServerEnvForTests } from "../../src/lib/env.server";
import { Money } from "../../src/lib/money";
import { createGroup, createLedger } from "../../src/modules/accounts";
import { createCompany } from "../../src/modules/companies";
import { createFinancialYear, setFinancialYearStatus } from "../../src/modules/financial-years";
import { saveInvoiceDraft } from "../../src/modules/invoices";
import { createParty } from "../../src/modules/parties";
import {
  getBalanceSheet,
  getLedgerStatement,
  getProfitAndLoss,
  getTrialBalance,
  getYearEndView,
  PROFIT_LOSS_BROUGHT_FORWARD_LABEL,
  type TrialBalance,
} from "../../src/modules/reports";
import { discardDraft, reverseVoucher, saveAndPost, saveDraft } from "../../src/modules/vouchers";
import { localUrl } from "../../scripts/db/lib.mjs";
import { mintToken, uuid, withClient } from "./support/db";

const issue = (f: { id: string; email: string | null; emailConfirmed: boolean }) =>
  issueRaw({ ...f, accessToken: mintToken({ sub: f.id }) });

const tag = uuid().slice(0, 8);
const ids = { users: [] as string[], companies: [] as string[] };

const makeUser = async (label: string): Promise<VerifiedUser> => {
  const id = uuid();
  const email = `${label}-${tag}@example.test`;
  await withClient("admin", async (c) => {
    await c.query("SET session_replication_role = replica");
    await c.query("INSERT INTO app.users (id, email, full_name) VALUES ($1,$2,$3)", [id, email, `YE ${label}`]);
  });
  ids.users.push(id);
  return issue({ id, email, emailConfirmed: true });
};

const must = <T>(r: { ok: true; value: T } | { ok: false; error: string }): T => {
  if (!r.ok) throw new Error(`setup failed: ${r.error}`);
  return r.value;
};

let owner: VerifiedUser;
let outsider: VerifiedUser;
let fyOnly: VerifiedUser; // may manage financial years but may NOT view vouchers or accounts
let viewer: VerifiedUser; // may view vouchers and accounts but NOT manage financial years
let co: string;
let otherCo: string;
let otherYear: string;
let fy1: string;
let fy2: string;
const L: Record<string, string> = {}; // ledger name -> id
let year1DraftId: string;
let year2DraftId: string;
let year2InvoiceDraftId: string;

const YEAR1 = { from: "2025-04-01", to: "2026-03-31" };
const YEAR2 = { from: "2026-04-01", to: "2027-03-31" };

/** A balanced journal: `debit` and `credit` are ledger names. */
const journal = async (date: string, debit: string, credit: string, amount: string): Promise<string> =>
  must(
    await saveAndPost(owner, co, {
      id: null,
      type: "journal",
      date,
      narration: null,
      idempotencyKey: null,
      lines: [
        { ledgerId: L[debit], side: "debit", amount, narration: null },
        { ledgerId: L[credit], side: "credit", amount, narration: null },
      ],
    }),
  ).id;

const draftJournal = async (date: string, debit: string, credit: string, amount: string): Promise<string> =>
  must(
    await saveDraft(owner, co, {
      id: null,
      type: "journal",
      date,
      narration: null,
      idempotencyKey: null,
      lines: [
        { ledgerId: L[debit], side: "debit", amount, narration: null },
        { ledgerId: L[credit], side: "credit", amount, narration: null },
      ],
    }),
  );

const addRole = async (name: string, permissions: string[], user: VerifiedUser): Promise<void> => {
  await withClient("admin", async (c) => {
    await c.query("SET session_replication_role = replica");
    const roleId = uuid();
    await c.query("INSERT INTO app.roles (id, company_id, name, permissions) VALUES ($1,$2,$3,$4)", [
      roleId,
      co,
      name,
      permissions,
    ]);
    await c.query("INSERT INTO app.memberships (company_id, user_id, role_id, status) VALUES ($1,$2,$3,'active')", [
      co,
      user.id,
      roleId,
    ]);
  });
};

const must200 = <T>(value: T | null, what: string): T => {
  if (value === null) throw new Error(`${what} was refused`);
  return value;
};

/** The ledger row of a Trial Balance by ledger name (undefined when the ledger is not listed). */
const tbRow = (tb: TrialBalance, name: string) => tb.rows.find((r) => r.kind === "ledger" && r.name === name);

beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", localUrl("app_runtime"));
  vi.stubEnv("AUTH_API_URL", "http://127.0.0.1:54321");
  resetServerEnvForTests();
  owner = await makeUser("owner");
  outsider = await makeUser("outsider");
  fyOnly = await makeUser("fyonly");
  viewer = await makeUser("viewer");

  co = must(await createCompany(owner, { name: `Year End ${tag}`, fyStartMonth: 4 }));
  ids.companies.push(co);
  fy1 = must(await createFinancialYear(owner, co, { label: "2025-26", startDate: YEAR1.from, endDate: YEAR1.to }));
  fy2 = must(await createFinancialYear(owner, co, { label: "2026-27", startDate: YEAR2.from, endDate: YEAR2.to }));

  const group = async (name: string, nature: string | null, parentId: string | null) =>
    must(await createGroup(owner, co, { name, nature, parentId }));
  const assets = await group("Assets", "asset", null);
  const bankGroup = await group("Bank Accounts", null, assets);
  const liabilities = await group("Capital and Loans", "liability", null);
  const income = await group("Sales Accounts", "income", null);
  const expenses = await group("Expenses", "expense", null);
  const direct = await group("Direct Expenses", null, expenses);
  const ledger = async (groupId: string, name: string) => {
    L[name] = must(await createLedger(owner, co, { groupId, name, code: null, description: null }));
  };
  await ledger(bankGroup, "Bank");
  await ledger(assets, "Cash");
  await ledger(liabilities, "Owner Capital");
  await ledger(liabilities, "Loan");
  await ledger(income, "Sales");
  await ledger(expenses, "Rent");
  await ledger(direct, "Electricity");
  const customer = must(await createParty(owner, co, { kind: "customer", name: "Alpha Traders", groupId: assets }));

  // ---- year 1 ----
  await journal("2025-04-01", "Bank", "Owner Capital", "100000.00");
  await journal("2025-06-10", "Cash", "Sales", "30000.00");
  await journal("2025-07-05", "Rent", "Bank", "12000.50");
  await journal("2025-09-01", "Cash", "Loan", "20000.00");
  const reversed = await journal("2025-10-10", "Electricity", "Cash", "777.00");
  must(await reverseVoucher(owner, co, { id: reversed, reason: "entered by mistake", date: "2025-10-11" }));
  // ---- year 2 ----
  await journal("2026-04-02", "Bank", "Sales", "50000.00");
  await journal("2026-05-15", "Electricity", "Cash", "3120.00");
  await journal("2026-07-01", "Sales", "Cash", "500.00"); // a sales return: a debit on an income ledger
  await journal("2026-09-01", "Loan", "Bank", "5000.00");

  // Drafts: never in a report, and they block the year-end checklist. One in year 1, one plus an invoice draft in year 2.
  year1DraftId = await draftJournal("2025-12-01", "Rent", "Bank", "1.00");
  year2DraftId = await draftJournal("2026-08-01", "Rent", "Bank", "999999.00");
  year2InvoiceDraftId = must(
    await saveInvoiceDraft(owner, co, {
      kind: "sales",
      partyId: customer,
      date: "2026-06-15",
      lines: [{ description: "Goods", quantity: "2", rate: "100.00", ledgerId: L.Sales }],
    }),
  );

  // A member who may manage years but not view vouchers or accounts, and one who may view but not manage years.
  await addRole("FY only", ["company.view", "fy.view", "fy.manage"], fyOnly);
  await addRole("Viewer", ["company.view", "fy.view", "vouchers.view", "accounts.view"], viewer);

  // Another company with one year: its year id must never answer for this company.
  otherCo = must(await createCompany(owner, { name: `Year End Other ${tag}`, fyStartMonth: 4 }));
  ids.companies.push(otherCo);
  otherYear = must(
    await createFinancialYear(owner, otherCo, { label: "2026-27", startDate: YEAR2.from, endDate: YEAR2.to }),
  );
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
    ]) {
      await c.query(`DELETE FROM app.${table} WHERE company_id = ANY($1::uuid[])`, [ids.companies]);
    }
    await c.query("DELETE FROM app.memberships WHERE company_id = ANY($1::uuid[])", [ids.companies]);
    await c.query("DELETE FROM app.roles WHERE company_id = ANY($1::uuid[])", [ids.companies]);
    await c.query("DELETE FROM app.companies WHERE id = ANY($1::uuid[])", [ids.companies]);
    await c.query("DELETE FROM app.users WHERE id = ANY($1::uuid[])", [ids.users]);
  });
  vi.unstubAllEnvs();
  resetServerEnvForTests();
});

describe("balance forward: the Trial Balance across the year boundary", () => {
  it("year 1: closing balances worked out by hand, the Trial Balance agrees, and nothing is brought forward", async () => {
    const tb = must200(await getTrialBalance(owner, co, YEAR1), "year 1 trial balance");
    expect(tb.agree).toBe(true);
    expect(tb.broughtForward).toBe("0.00");
    expect(tbRow(tb, "Bank")?.closing).toBe("87999.50");
    expect(tbRow(tb, "Cash")?.closing).toBe("50000.00");
    expect(tbRow(tb, "Owner Capital")?.closing).toBe("-100000.00");
    expect(tbRow(tb, "Loan")?.closing).toBe("-20000.00");
    expect(tbRow(tb, "Sales")?.closing).toBe("-30000.00");
    expect(tbRow(tb, "Rent")?.closing).toBe("12000.50");
    expect(tbRow(tb, "Electricity")?.closing).toBe("0.00"); // 777 posted and 777 reversed
    expect(JSON.stringify(tb)).not.toContain("999999"); // the year 2 draft
  });

  it("(a) the opening of year 2 equals the closing of year 1 for every real ledger", async () => {
    const tb1 = must200(await getTrialBalance(owner, co, YEAR1), "year 1");
    const tb2 = must200(await getTrialBalance(owner, co, YEAR2), "year 2");
    for (const name of ["Bank", "Cash", "Owner Capital", "Loan"]) {
      expect(tbRow(tb2, name)?.opening, name).toBe(tbRow(tb1, name)?.closing);
    }
    expect(tbRow(tb2, "Bank")?.opening).toBe("87999.50");
    expect(tbRow(tb2, "Cash")?.opening).toBe("50000.00");
    expect(tbRow(tb2, "Owner Capital")?.opening).toBe("-100000.00");
    expect(tbRow(tb2, "Loan")?.opening).toBe("-20000.00");
  });

  it("(a) and the same figures come from an independent SQL query over the tables", async () => {
    const sql = await withClient("admin", async (c) => {
      const { rows } = await c.query<{ name: string; net: string }>(
        `SELECT lg.name, (sum(l.debit) - sum(l.credit))::text AS net
           FROM app.voucher_lines l
           JOIN app.vouchers v ON v.company_id = l.company_id AND v.id = l.voucher_id
           JOIN app.ledgers lg ON lg.company_id = l.company_id AND lg.id = l.ledger_id
          WHERE l.company_id = $1 AND v.status = 'posted' AND v.voucher_date <= $2::date
          GROUP BY lg.name`,
        [co, YEAR1.to],
      );
      return Object.fromEntries(rows.map((r) => [r.name, Money.parse(r.net).toString()]));
    });
    const tb2 = must200(await getTrialBalance(owner, co, YEAR2), "year 2");
    for (const name of ["Bank", "Cash", "Owner Capital", "Loan"]) {
      expect(tbRow(tb2, name)?.opening, name).toBe(sql[name]);
    }
  });

  it("(b) income and expense ledgers open year 2 at zero; a ledger with no activity in year 2 is not listed", async () => {
    const tb2 = must200(await getTrialBalance(owner, co, YEAR2), "year 2");
    expect(tbRow(tb2, "Sales")?.opening).toBe("0.00");
    expect(tbRow(tb2, "Sales")?.closing).toBe("-49500.00"); // 50,000 Cr less the 500 Dr, this year only
    expect(tbRow(tb2, "Electricity")?.opening).toBe("0.00");
    expect(tbRow(tb2, "Electricity")?.closing).toBe("3120.00");
    expect(tbRow(tb2, "Rent")).toBeUndefined(); // 12,000.50 of year 1 only
  });

  it("(c) the profit of year 1 is carried forward as one line and equals year 1 income minus expense", async () => {
    const tb2 = must200(await getTrialBalance(owner, co, YEAR2), "year 2");
    const pl1 = must200(await getProfitAndLoss(owner, co, YEAR1), "year 1 profit and loss");
    expect(pl1.net).toBe("17999.50");
    expect(Money.parse(pl1.income.total).sub(Money.parse(pl1.expenses.total)).toString()).toBe("17999.50");
    expect(tb2.broughtForward).toBe("-17999.50"); // a profit is a credit
    expect(Money.parse(tb2.broughtForward).neg().toString()).toBe(pl1.net);
    expect(PROFIT_LOSS_BROUGHT_FORWARD_LABEL).toBe("Profit and loss account brought forward (previous years)");
  });

  it("(c) and an independent SQL sum of the nominal postings before year 2 is the same number", async () => {
    const net = await withClient("admin", async (c) => {
      const { rows } = await c.query<{ net: string }>(
        `SELECT coalesce(sum(l.debit) - sum(l.credit), 0)::text AS net
           FROM app.voucher_lines l
           JOIN app.vouchers v ON v.company_id = l.company_id AND v.id = l.voucher_id
           JOIN app.ledgers lg ON lg.company_id = l.company_id AND lg.id = l.ledger_id
           JOIN app.account_groups g ON g.company_id = lg.company_id AND g.id = lg.group_id
          WHERE l.company_id = $1 AND v.status = 'posted' AND v.voucher_date < $2::date
            AND g.nature IN ('income', 'expense')`,
        [co, YEAR2.from],
      );
      return Money.parse(rows[0]!.net);
    });
    const tb2 = must200(await getTrialBalance(owner, co, YEAR2), "year 2");
    expect(tb2.broughtForward).toBe(net.toString());
  });

  it("(d) the Trial Balance of year 2 agrees: debit total = credit total, and the opening and closing sides match", async () => {
    const tb2 = must200(await getTrialBalance(owner, co, YEAR2), "year 2");
    expect(tb2.agree).toBe(true);
    expect(tb2.totals.debit).toBe(tb2.totals.credit);
    expect(tb2.totals.openingDebit).toBe("137999.50"); // bank 87,999.50 + cash 50,000
    expect(tb2.totals.openingCredit).toBe("137999.50"); // capital 100,000 + loan 20,000 + brought forward 17,999.50
    expect(tb2.totals.closingDebit).toBe(tb2.totals.closingCredit);
    expect(tb2.totals.closingDebit).toBe("182499.50"); // bank 132,999.50 + cash 46,380 + electricity 3,120
    expect(tb2.totals.closingCredit).toBe("182499.50"); // 100,000 + 15,000 + sales 49,500 + brought forward 17,999.50
  });

  it("a period that starts inside year 2 keeps year 2's own earlier postings as opening and still agrees", async () => {
    const mid = must200(await getTrialBalance(owner, co, { from: "2026-07-01", to: "2026-09-30" }), "mid-year");
    expect(tbRow(mid, "Sales")?.opening).toBe("-50000.00"); // 2 April 2026 sales, same financial year
    expect(tbRow(mid, "Electricity")?.opening).toBe("3120.00");
    expect(mid.broughtForward).toBe("-17999.50");
    expect(mid.agree).toBe(true);
  });

  it("an 'as at' trial balance (no financial year before the start) splits nothing and agrees", async () => {
    const all = must200(await getTrialBalance(owner, co, { asOn: YEAR2.to }), "as at");
    expect(all.broughtForward).toBe("0.00");
    expect(tbRow(all, "Sales")?.closing).toBe("-79500.00");
    expect(all.agree).toBe(true);
  });
});

describe("balance forward: the Balance Sheet in both years", () => {
  it("(d) end of year 1: assets = liabilities and capital with nothing brought forward", async () => {
    const bs = must200(await getBalanceSheet(owner, co, { asOn: YEAR1.to }), "balance sheet 1");
    expect(bs.assetsTotal).toBe("137999.50");
    expect(bs.profitAndLossBroughtForward).toBe("0.00");
    expect(bs.profitAndLossCurrent).toBe("17999.50");
    expect(bs.liabilitiesAndCapitalTotal).toBe("137999.50");
    expect(bs.difference).toBe("0.00");
    expect(bs.agree).toBe(true);
    expect(bs.yearStart).toBe(YEAR1.from);
  });

  it("(c)(d) end of year 2: two profit and loss lines, assets = liabilities and capital", async () => {
    const bs = must200(await getBalanceSheet(owner, co, { asOn: YEAR2.to }), "balance sheet 2");
    expect(bs.profitAndLossBroughtForward).toBe("17999.50"); // year 1's profit
    expect(bs.profitAndLossCurrent).toBe("46380.00"); // 49,500 - 3,120
    expect(bs.profitAndLoss).toBe("64379.50");
    expect(bs.assetsTotal).toBe("179379.50"); // bank 132,999.50 + cash 46,380
    expect(bs.liabilities.total).toBe("115000.00"); // capital 100,000 + loan 15,000
    expect(bs.liabilitiesAndCapitalTotal).toBe("179379.50");
    expect(bs.difference).toBe("0.00");
    expect(bs.agree).toBe(true);
    expect(bs.yearStart).toBe(YEAR2.from);
    expect(bs.previousYearsEnd).toBe(YEAR1.to);
  });

  it("the brought-forward line is the year-1 profit and loss, and every asset equals its Trial Balance closing", async () => {
    const bs = must200(await getBalanceSheet(owner, co, { asOn: YEAR2.to }), "balance sheet 2");
    const pl1 = must200(await getProfitAndLoss(owner, co, YEAR1), "year 1 profit and loss");
    expect(bs.profitAndLossBroughtForward).toBe(pl1.net);
    const tb = must200(await getTrialBalance(owner, co, { from: YEAR1.from, to: YEAR2.to }), "two-year trial balance");
    for (const row of bs.assets.rows.filter((r) => r.kind === "ledger")) {
      expect(row.amount, row.name).toBe(tbRow(tb, row.name)?.closing);
    }
  });

  it("a date inside year 2 splits at the start of year 2, and a date before every year does not split", async () => {
    const mid = must200(await getBalanceSheet(owner, co, { asOn: "2026-06-30" }), "mid-year balance sheet");
    expect(mid.profitAndLossBroughtForward).toBe("17999.50");
    expect(mid.profitAndLossCurrent).toBe("46880.00"); // sales 50,000 - electricity 3,120 (the 500 return is dated 1 July)
    expect(mid.agree).toBe(true);
    const before = must200(await getBalanceSheet(owner, co, { asOn: "2025-03-31" }), "before the first year");
    expect(before).toMatchObject({ assetsTotal: "0.00", profitAndLossBroughtForward: "0.00", agree: true });
  });

  it("the drafts (a 1.00 draft in year 1, a 999,999.00 draft in year 2) are in no report", async () => {
    const bs = must200(await getBalanceSheet(owner, co, { asOn: "2027-03-31" }), "balance sheet");
    expect(JSON.stringify(bs)).not.toContain("999999");
    expect(year1DraftId).toBeTruthy();
    expect(year2DraftId).toBeTruthy();
  });
});

describe("balance forward: the ledger statement agrees with the Trial Balance row it opens from", () => {
  it("an income ledger's statement for year 2 opens at zero and says why; a real ledger carries its balance", async () => {
    const sales = must200(
      await getLedgerStatement(owner, co, { ledgerId: L.Sales, from: YEAR2.from, to: YEAR2.to }),
      "sales statement",
    );
    expect(sales.opening).toBe("0.00");
    expect(sales.closing).toBe("-49500.00");
    expect(sales.openingStartsAt).toBe(YEAR2.from);
    expect(sales.consistent).toBe(true);
    const bank = must200(
      await getLedgerStatement(owner, co, { ledgerId: L.Bank, from: YEAR2.from, to: YEAR2.to }),
      "bank statement",
    );
    expect(bank.opening).toBe("87999.50");
    expect(bank.closing).toBe("132999.50");
    expect(bank.openingStartsAt).toBeNull();
    expect(bank.consistent).toBe(true);
  });

  it("an income ledger over its whole life (from the first year) is unchanged: nothing is left out", async () => {
    const sales = must200(
      await getLedgerStatement(owner, co, { ledgerId: L.Sales, from: YEAR1.from, to: YEAR2.to }),
      "sales statement over both years",
    );
    expect(sales.opening).toBe("0.00");
    expect(sales.closing).toBe("-79500.00");
    expect(sales.openingStartsAt).toBeNull();
  });
});

describe("the year-end checklist and the carry-forward preview", () => {
  it("year 1 is blocked by its draft; the preview is the real ledgers' closing balances plus the profit carried forward", async () => {
    const view = must200(await getYearEndView(owner, co, fy1), "year 1 view");
    expect(view.year).toMatchObject({ label: "2025-26", status: "open" });
    expect(view.nextYear?.label).toBe("2026-27");
    expect(view.checks.map((c) => `${c.key}:${c.passed}`)).toEqual([
      "drafts:false", // the 1.00 draft dated 1 December 2025
      "invoice-drafts:true",
      "trial-balance:true",
      "next-year:true",
    ]);
    expect(view.canLock).toBe(false);

    const real = view.carryForward.rows.filter((r) => r.ledgerId !== null);
    expect(real.map((r) => `${r.name}=${r.balance}`).sort()).toEqual(
      ["Bank=87999.50", "Cash=50000.00", "Loan=-20000.00", "Owner Capital=-100000.00"].sort(),
    );
    expect(view.carryForward.profit).toBe("17999.50");
    expect(view.carryForward.debitTotal).toBe("137999.50");
    expect(view.carryForward.creditTotal).toBe("137999.50");
    expect(view.carryForward.agree).toBe(true);
    expect(view.suggestion).toBeNull();
  });

  it("the preview of year 1 IS the opening of year 2 (ledger by ledger) and its profit IS the brought-forward line", async () => {
    const view = must200(await getYearEndView(owner, co, fy1), "year 1 view");
    const tb2 = must200(await getTrialBalance(owner, co, YEAR2), "year 2");
    for (const row of view.carryForward.rows.filter((r) => r.ledgerId !== null)) {
      expect(tbRow(tb2, row.name)?.opening, row.name).toBe(row.balance);
    }
    expect(Money.parse(view.carryForward.profit).neg().toString()).toBe(tb2.broughtForward);
  });

  it("year 2 carries forward the closing balances of year 2 and the profit so far (64,379.50), with its own blockers", async () => {
    const view = must200(await getYearEndView(owner, co, fy2), "year 2 view");
    expect(view.checks.map((c) => `${c.key}:${c.passed}`)).toEqual([
      "drafts:false", // the 999,999.00 journal draft
      "invoice-drafts:false", // the invoice draft dated 15 June 2026
      "trial-balance:true",
      "next-year:false", // no 2027-28 yet
    ]);
    expect(view.suggestion).toEqual({ label: "2027-28", startDate: "2027-04-01", endDate: "2028-03-31" });
    expect(view.canLock).toBe(false);
    expect(view.carryForward.profit).toBe("64379.50");
    const real = view.carryForward.rows.filter((r) => r.ledgerId !== null);
    expect(real.map((r) => `${r.name}=${r.balance}`).sort()).toEqual(
      ["Bank=132999.50", "Cash=46380.00", "Loan=-15000.00", "Owner Capital=-100000.00"].sort(),
    );
    expect(view.carryForward.debitTotal).toBe("179379.50");
    expect(view.carryForward.creditTotal).toBe("179379.50");
  });

  it("is not available to a non-member, to a member without fy.manage, to one without vouchers.view and accounts.view, or for bad targets", async () => {
    expect(await getYearEndView(outsider, co, fy1)).toBeNull();
    expect(await getYearEndView(viewer, co, fy1)).toBeNull(); // no fy.manage
    expect(await getYearEndView(fyOnly, co, fy1)).toBeNull(); // no vouchers.view / accounts.view
    expect(await getYearEndView(owner, uuid(), fy1)).toBeNull();
    expect(await getYearEndView(owner, co, otherYear)).toBeNull(); // another company's year
    expect(await getYearEndView(owner, co, uuid())).toBeNull();
    for (const bad of ["", "x", "1; DROP TABLE app.vouchers", null, undefined, 5]) {
      expect(await getYearEndView(owner, co, bad), String(bad)).toBeNull();
    }
  });

  it("clearing the blockers (discard the drafts, create the next year) lets year 2 be locked; locking posts NO closing entry", async () => {
    must(await discardDraft(owner, co, { id: year1DraftId }));
    must(await discardDraft(owner, co, { id: year2DraftId }));
    must(await discardDraft(owner, co, { id: year2InvoiceDraftId }));
    const postedBefore = await withClient("admin", async (c) => {
      const { rows } = await c.query<{ n: number; lines: number }>(
        `SELECT (SELECT count(*)::int FROM app.vouchers WHERE company_id = $1 AND status = 'posted') AS n,
                (SELECT count(*)::int FROM app.voucher_lines WHERE company_id = $1) AS lines`,
        [co],
      );
      return rows[0]!;
    });

    expect(must200(await getYearEndView(owner, co, fy2), "year 2").canLock).toBe(false); // still no next year
    must(await createFinancialYear(owner, co, { label: "2027-28", startDate: "2027-04-01", endDate: "2028-03-31" }));
    const ready = must200(await getYearEndView(owner, co, fy2), "year 2 ready");
    expect(ready.checks.every((c) => c.passed)).toBe(true);
    expect(ready.canLock).toBe(true);

    // Lock with the EXISTING function and permission; nothing is posted.
    must(await setFinancialYearStatus(owner, co, fy2, "locked", ""));
    const after = must200(await getYearEndView(owner, co, fy2), "year 2 locked");
    expect(after.year.status).toBe("locked");
    expect(after.canLock).toBe(false);
    const postedAfter = await withClient("admin", async (c) => {
      const { rows } = await c.query<{ n: number; lines: number }>(
        `SELECT (SELECT count(*)::int FROM app.vouchers WHERE company_id = $1 AND status = 'posted') AS n,
                (SELECT count(*)::int FROM app.voucher_lines WHERE company_id = $1) AS lines`,
        [co],
      );
      return rows[0]!;
    });
    expect(postedAfter).toEqual(postedBefore);

    // The books still agree after the lock, and the third year opens with year 2's closing balances and profit.
    const tb3 = must200(await getTrialBalance(owner, co, { from: "2027-04-01", to: "2028-03-31" }), "year 3");
    expect(tb3.agree).toBe(true);
    expect(tb3.broughtForward).toBe("-64379.50");
    expect(tbRow(tb3, "Bank")?.opening).toBe("132999.50");
    expect(tbRow(tb3, "Cash")?.opening).toBe("46380.00");
    expect(tbRow(tb3, "Sales")).toBeUndefined();
    const bs3 = must200(await getBalanceSheet(owner, co, { asOn: "2028-03-31" }), "balance sheet year 3");
    expect(bs3.profitAndLossBroughtForward).toBe("64379.50");
    expect(bs3.profitAndLossCurrent).toBe("0.00");
    expect(bs3.agree).toBe(true);
  });
});
