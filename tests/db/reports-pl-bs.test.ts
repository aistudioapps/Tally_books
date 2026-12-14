/**
 * Profit and Loss and Balance Sheet (management views by account-group class, D-058) through the real application
 * modules against the REAL PostgreSQL: posted journals for income, expense, asset and liability ledgers across two
 * financial years, a draft that must be left out, and a posted voucher that was reversed. Every figure below is worked
 * out by hand; the Balance Sheet is also reconciled with an independent SQL query and with the Trial Balance.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { issueVerifiedUser as issueRaw, type VerifiedUser } from "../../src/lib/auth/verified-user.server";
import { disconnectPrismaForTests } from "../../src/lib/db/client.server";
import { resetServerEnvForTests } from "../../src/lib/env.server";
import { Money } from "../../src/lib/money";
import { createCompany } from "../../src/modules/companies";
import { createFinancialYear } from "../../src/modules/financial-years";
import { createGroup, createLedger } from "../../src/modules/accounts";
import { getBalanceSheet, getProfitAndLoss, getTrialBalance, type SectionRow } from "../../src/modules/reports";
import { reverseVoucher, saveAndPost, saveDraft } from "../../src/modules/vouchers";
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
    await c.query("INSERT INTO app.users (id, email, full_name) VALUES ($1,$2,$3)", [id, email, `Rep ${label}`]);
  });
  ids.users.push(id);
  return issue({ id, email, emailConfirmed: true });
};

let owner: VerifiedUser;
let outsider: VerifiedUser;
let limited: VerifiedUser; // member who may view vouchers but NOT accounts
let co: string;
const L: Record<string, string> = {}; // ledger name -> id
let draftId: string;
let reversedId: string;

const must = <T>(r: { ok: true; value: T } | { ok: false; error: string }): T => {
  if (!r.ok) throw new Error(`setup failed: ${r.error}`);
  return r.value;
};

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

beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", localUrl("app_runtime"));
  vi.stubEnv("AUTH_API_URL", "http://127.0.0.1:54321");
  resetServerEnvForTests();
  owner = await makeUser("owner");
  outsider = await makeUser("outsider");
  limited = await makeUser("limited");

  co = must(await createCompany(owner, { name: `Reports PL BS ${tag}`, fyStartMonth: 4 }));
  ids.companies.push(co);
  must(await createFinancialYear(owner, co, { label: "2025-26", startDate: "2025-04-01", endDate: "2026-03-31" }));
  must(await createFinancialYear(owner, co, { label: "2026-27", startDate: "2026-04-01", endDate: "2027-03-31" }));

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

  // Financial year 2025-26
  await journal("2025-04-01", "Bank", "Owner Capital", "100000.00");
  await journal("2025-06-10", "Cash", "Sales", "30000.00");
  await journal("2025-07-05", "Rent", "Bank", "12000.50");
  // Financial year 2026-27
  await journal("2026-04-02", "Bank", "Sales", "50000.00");
  await journal("2026-05-15", "Electricity", "Cash", "3120.00");
  await journal("2026-06-01", "Cash", "Loan", "20000.00");
  await journal("2026-07-01", "Sales", "Cash", "500.00"); // a sales return: debit on an income ledger
  reversedId = await journal("2026-08-10", "Rent", "Cash", "777.00"); // posted, then reversed: both stay posted
  must(await reverseVoucher(owner, co, { id: reversedId, reason: "entered by mistake", date: "2026-08-11" }));
  // A DRAFT of a huge amount: never in a report.
  draftId = must(
    await saveDraft(owner, co, {
      id: null,
      type: "journal",
      date: "2026-08-01",
      narration: null,
      idempotencyKey: null,
      lines: [
        { ledgerId: L.Rent, side: "debit", amount: "999999.00", narration: null },
        { ledgerId: L.Bank, side: "credit", amount: "999999.00", narration: null },
      ],
    }),
  );

  // A member who can view vouchers but not accounts: the reports need both, exactly like the Trial Balance.
  await withClient("admin", async (c) => {
    await c.query("SET session_replication_role = replica");
    const roleId = uuid();
    await c.query("INSERT INTO app.roles (id, company_id, name, permissions) VALUES ($1,$2,$3,$4)", [
      roleId,
      co,
      "Vouchers only",
      ["company.view", "vouchers.view"],
    ]);
    const userId = (await c.query("SELECT id FROM app.users WHERE email = $1", [`limited-${tag}@example.test`])).rows[0]
      .id as string;
    await c.query("INSERT INTO app.memberships (company_id, user_id, role_id, status) VALUES ($1,$2,$3,'active')", [
      co,
      userId,
      roleId,
    ]);
  });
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

const amountOf = (rows: readonly SectionRow[], name: string): string | undefined =>
  rows.find((r) => r.name === name)?.amount;

describe("Profit and Loss", () => {
  it("financial year 2025-26: income minus expenses, from posted lines dated inside the year only", async () => {
    const pl = await getProfitAndLoss(owner, co, { from: "2025-04-01", to: "2026-03-31" });
    expect(pl).not.toBeNull();
    expect(pl!.income.total).toBe("30000.00");
    expect(pl!.expenses.total).toBe("12000.50");
    expect(pl!.net).toBe("17999.50");
    expect(pl!.result).toBe("profit");
    // Only ledgers with postings in the period: Sales and Rent (no Electricity, no asset or liability ledger).
    expect(pl!.ledgerCount).toBe(2);
    expect(pl!.income.rows.map((r) => r.name)).toEqual(["Sales Accounts", "Sales"]);
    expect(pl!.expenses.rows.map((r) => `${r.depth}:${r.name}`)).toEqual(["0:Expenses", "1:Rent"]);
  });

  it("financial year 2026-27: a sales return nets against sales, a reversed voucher nets to zero, the draft is left out", async () => {
    const pl = await getProfitAndLoss(owner, co, { from: "2026-04-01", to: "2027-03-31" });
    expect(pl).not.toBeNull();
    expect(amountOf(pl!.income.rows, "Sales")).toBe("49500.00"); // 50,000 credit less the 500 debit
    expect(pl!.income.total).toBe("49500.00");
    expect(amountOf(pl!.expenses.rows, "Electricity")).toBe("3120.00");
    expect(amountOf(pl!.expenses.rows, "Rent")).toBe("0.00"); // 777 posted and 777 reversed
    expect(pl!.expenses.total).toBe("3120.00");
    expect(pl!.net).toBe("46380.00");
    expect(pl!.expenses.rows.map((r) => `${r.depth}:${r.name}`)).toEqual([
      "0:Expenses",
      "1:Rent",
      "1:Direct Expenses",
      "2:Electricity",
    ]);
    // The 999,999.00 draft is nowhere.
    expect(JSON.stringify(pl)).not.toContain("999999");
    expect(draftId).toBeTruthy();
  });

  it("a span across both years adds them up (no carry-forward, nothing closed)", async () => {
    const pl = await getProfitAndLoss(owner, co, { from: "2025-04-01", to: "2027-03-31" });
    expect(pl!.income.total).toBe("79500.00");
    expect(pl!.expenses.total).toBe("15120.50");
    expect(pl!.net).toBe("64379.50");
  });

  it("an empty period is a nil result with no rows", async () => {
    const pl = await getProfitAndLoss(owner, co, { from: "2030-01-01", to: "2030-12-31" });
    expect(pl).toMatchObject({ net: "0.00", result: "nil", ledgerCount: 0 });
    expect(pl!.income.rows).toEqual([]);
  });

  it("reconciles ledger by ledger with the Trial Balance of the same period (income = credit - debit, expense = debit - credit)", async () => {
    const period = { from: "2026-04-01", to: "2027-03-31" };
    const pl = await getProfitAndLoss(owner, co, period);
    const tb = await getTrialBalance(owner, co, period);
    expect(tb!.agree).toBe(true);
    for (const [section, credit] of [
      [pl!.income, true],
      [pl!.expenses, false],
    ] as const) {
      for (const row of section.rows.filter((r) => r.kind === "ledger")) {
        const t = tb!.rows.find((r) => r.kind === "ledger" && r.id === row.id)!;
        const expected = credit
          ? Money.parse(t.credit).sub(Money.parse(t.debit))
          : Money.parse(t.debit).sub(Money.parse(t.credit));
        expect(row.amount, row.name).toBe(expected.toString());
      }
    }
  });

  it("is refused (null, the same as not found) for a non-member, for a member without accounts.view, and for bad input", async () => {
    const input = { from: "2026-04-01", to: "2027-03-31" };
    expect(await getProfitAndLoss(outsider, co, input)).toBeNull();
    expect(await getProfitAndLoss(limited, co, input)).toBeNull();
    expect(await getProfitAndLoss(owner, co, { from: "2027-03-31", to: "2026-04-01" })).toBeNull();
    expect(await getProfitAndLoss(owner, co, { from: "2026-02-30", to: "2026-03-01" })).toBeNull();
    expect(await getProfitAndLoss(owner, co, { from: "1999-12-31", to: "2000-01-31" })).toBeNull();
    expect(await getProfitAndLoss(owner, co, { from: "x", to: 5 })).toBeNull();
    expect(await getProfitAndLoss(owner, uuid(), input)).toBeNull();
  });
});

describe("Balance Sheet", () => {
  it("at the end of 2025-26: assets, capital and the profit and loss line agree", async () => {
    const bs = await getBalanceSheet(owner, co, { asOn: "2026-03-31" });
    expect(bs).not.toBeNull();
    expect(bs!.assetsTotal).toBe("117999.50"); // Bank 87,999.50 + Cash 30,000
    expect(amountOf(bs!.assets.rows, "Bank")).toBe("87999.50");
    expect(amountOf(bs!.assets.rows, "Cash")).toBe("30000.00");
    expect(bs!.liabilities.total).toBe("100000.00"); // the Loan is posted later
    expect(bs!.profitAndLoss).toBe("17999.50");
    expect(bs!.profitAndLossResult).toBe("profit");
    expect(bs!.liabilitiesAndCapitalTotal).toBe("117999.50");
    expect(bs!.difference).toBe("0.00");
    expect(bs!.agree).toBe(true);
    expect(bs!.firstPostingDate).toBe("2025-04-01");
  });

  it("at 31 December 2026 (two years, a loan, a sales return, a reversal, a draft): A = L + P&L", async () => {
    const bs = await getBalanceSheet(owner, co, { asOn: "2026-12-31" });
    expect(bs).not.toBeNull();
    expect(amountOf(bs!.assets.rows, "Bank")).toBe("137999.50"); // 100,000 - 12,000.50 + 50,000
    expect(amountOf(bs!.assets.rows, "Cash")).toBe("46380.00"); // 30,000 - 3,120 + 20,000 - 500; 777 and its reversal cancel
    expect(bs!.assetsTotal).toBe("184379.50");
    expect(amountOf(bs!.liabilities.rows, "Owner Capital")).toBe("100000.00");
    expect(amountOf(bs!.liabilities.rows, "Loan")).toBe("20000.00");
    expect(bs!.liabilities.total).toBe("120000.00");
    expect(bs!.profitAndLoss).toBe("64379.50"); // income 79,500 - expenses 15,120.50, every year
    expect(bs!.liabilitiesAndCapitalTotal).toBe("184379.50");
    expect(bs!.agree).toBe(true);
    expect(bs!.difference).toBe("0.00");
    expect(JSON.stringify(bs)).not.toContain("999999");
    // income and expense ledgers are not rows of the sheet
    const names = [...bs!.assets.rows, ...bs!.liabilities.rows].map((r) => r.name);
    expect(names).not.toContain("Sales");
    expect(names).not.toContain("Rent");
  });

  it("a date between two postings counts only what is dated up to and including it", async () => {
    const bs = await getBalanceSheet(owner, co, { asOn: "2026-05-31" });
    expect(bs!.assetsTotal).toBe("164879.50"); // Bank 137,999.50 + Cash 26,880 (the loan comes on 1 June)
    expect(bs!.liabilities.total).toBe("100000.00");
    expect(bs!.profitAndLoss).toBe("64879.50"); // income 80,000 - expenses 15,120.50
    expect(bs!.agree).toBe(true);
    const onTheDay = await getBalanceSheet(owner, co, { asOn: "2026-06-01" });
    expect(onTheDay!.liabilities.total).toBe("120000.00"); // the date itself is included
  });

  it("before the first posting everything is zero and the sheet still agrees", async () => {
    const bs = await getBalanceSheet(owner, co, { asOn: "2025-03-31" });
    expect(bs).toMatchObject({ assetsTotal: "0.00", profitAndLoss: "0.00", agree: true, firstPostingDate: null });
    expect(bs!.assets.rows).toEqual([]);
  });

  it("reconciles with an independent SQL query over the tables and with the Trial Balance as at the same date", async () => {
    const asOn = "2026-12-31";
    const bs = await getBalanceSheet(owner, co, { asOn });
    const net = await withClient("admin", async (c) => {
      const { rows } = await c.query<{ nature: string; net: string }>(
        `SELECT g.nature, (sum(l.debit) - sum(l.credit))::text AS net
           FROM app.voucher_lines l
           JOIN app.vouchers v ON v.company_id = l.company_id AND v.id = l.voucher_id
           JOIN app.ledgers lg ON lg.company_id = l.company_id AND lg.id = l.ledger_id
           JOIN app.account_groups g ON g.company_id = lg.company_id AND g.id = lg.group_id
          WHERE l.company_id = $1 AND v.status = 'posted' AND v.voucher_date <= $2::date
          GROUP BY g.nature`,
        [co, asOn],
      );
      return Object.fromEntries(rows.map((r) => [r.nature, Money.parse(r.net)]));
    });
    const zero = Money.ZERO;
    // assets = debit-natural; liabilities, and the profit and loss line, are the negated nets of the credit classes
    expect(bs!.assetsTotal).toBe((net.asset ?? zero).toString());
    expect(bs!.liabilities.total).toBe((net.liability ?? zero).neg().toString());
    expect(bs!.profitAndLoss).toBe(
      (net.income ?? zero)
        .add(net.expense ?? zero)
        .neg()
        .toString(),
    );
    // every net of the whole books is zero (double entry)
    expect(Money.sum(Object.values(net)).isZero()).toBe(true);

    const tb = await getTrialBalance(owner, co, { asOn });
    for (const row of bs!.assets.rows.filter((r) => r.kind === "ledger")) {
      const t = tb!.rows.find((r) => r.kind === "ledger" && r.id === row.id)!;
      expect(row.amount, row.name).toBe(t.closing);
    }
  });

  it("is refused (null) for a non-member, for a member without accounts.view, and for bad dates", async () => {
    expect(await getBalanceSheet(outsider, co, { asOn: "2026-12-31" })).toBeNull();
    expect(await getBalanceSheet(limited, co, { asOn: "2026-12-31" })).toBeNull();
    for (const bad of ["2026-02-30", "2101-01-01", "1999-12-31", "31/12/2026", "", 20261231, null, undefined]) {
      expect(await getBalanceSheet(owner, co, { asOn: bad }), String(bad)).toBeNull();
    }
    expect(await getBalanceSheet(owner, uuid(), { asOn: "2026-12-31" })).toBeNull();
  });
});
