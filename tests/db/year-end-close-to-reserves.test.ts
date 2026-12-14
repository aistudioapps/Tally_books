/**
 * The two year-end treatments side by side (D-061; docs/features/6c-company-policies.md, docs/features/5-year-end-balance-forward.md).
 * Real application modules against the REAL PostgreSQL. The SAME dataset (income, expense, assets, liabilities and
 * capital over two financial years, a reversed voucher, a sales return) is posted into two companies:
 *   A: `balance_forward` (the default, D-060: nothing is posted at year-end; the profit is one visible line);
 *   B: `close_to_reserves` (a closing journal moves each year's result to the ledger "Reserves" and locks the year).
 * and the reconciliation rules of the brief are proved on the figures:
 *   R1 the Profit and Loss of a closed year shows the same profit in both;
 *   R2 the Balance Sheet balances at every date in both, never counts a profit twice, and totals are equal;
 *   R3 the Trial Balance debit and credit totals agree in both, for any period;
 *   R4 the next year opens with the same real balances in both (B: the Reserves ledger carries the profit; A: the
 *      brought-forward line carries it);
 *   R5 the Day Book and the ledger statement show the closing voucher (flagged "Year-end closing");
 *   R6 income and expense ledgers open the next year at zero in both.
 * Then: re-opening reverses the closing voucher atomically and the books return to the pre-closing figures; a second
 * close after the re-open; idempotency and a duplicate click; the wrong reserves ledgers; nothing to close; drafts; an
 * already locked year; the permission pair; protection of the closing voucher; atomic failure. Figures are worked out by
 * hand in the comments and re-derived with independent SQL.
 *
 * Year 1 (2025-26): capital 100,000 into the bank; sales 30,000 in cash; rent 12,000.50 from the bank; a 20,000 loan in
 *   cash; electricity 777 posted and reversed. Profit 17,999.50.
 * Year 2 (2026-27): sales 50,000 into the bank; electricity 3,120 from cash; a 500 sales return; 5,000 of the loan
 *   repaid from the bank. Profit 49,500 - 3,120 = 46,380.00; 64,379.50 since the first posting.
 * Year 3 (2027-28): sales 1,000 into the bank. Profit 1,000.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { issueVerifiedUser as issueRaw, type VerifiedUser } from "../../src/lib/auth/verified-user.server";
import { disconnectPrismaForTests } from "../../src/lib/db/client.server";
import { resetServerEnvForTests } from "../../src/lib/env.server";
import { Money } from "../../src/lib/money";
import { createGroup, createLedger, setLedgerActive } from "../../src/modules/accounts";
import { createCompany } from "../../src/modules/companies";
import { closeYearToReserves, createFinancialYear, setFinancialYearStatus } from "../../src/modules/financial-years";
import { getCompanyPolicies, setCompanyPolicy } from "../../src/modules/policies";
import {
  getBalanceSheet,
  getDayBook,
  getLedgerStatement,
  getProfitAndLoss,
  getTrialBalance,
  getYearEndView,
  type BalanceSheet,
  type ProfitLoss,
  type TrialBalance,
} from "../../src/modules/reports";
import {
  createReplacementDraft,
  discardDraft,
  getVoucher,
  getVoucherList,
  reverseVoucher,
  saveAndPost,
  saveDraft,
} from "../../src/modules/vouchers";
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
    await c.query("INSERT INTO app.users (id, email, full_name) VALUES ($1,$2,$3)", [id, email, `CTR ${label}`]);
  });
  ids.users.push(id);
  return issue({ id, email, emailConfirmed: true });
};

const must = <T>(r: { ok: true; value: T } | { ok: false; error: string; token?: string }): T => {
  if (!r.ok) throw new Error(`setup failed: ${r.error}`);
  return r.value;
};
const got = <T>(value: T | null, what: string): T => {
  if (value === null) throw new Error(`${what} was refused`);
  return value;
};
/** The kg_* token of a refused result (fails the test when it succeeded). */
const tokenOf = (r: { ok: boolean; token?: string }): string => (r.ok ? "OK" : (r.token ?? "no token"));

let owner: VerifiedUser;
const YEAR1 = { from: "2025-04-01", to: "2026-03-31" };
const YEAR2 = { from: "2026-04-01", to: "2027-03-31" };
const YEAR3 = { from: "2027-04-01", to: "2028-03-31" };

interface Books {
  co: string;
  fy1: string;
  fy2: string;
  fy3: string;
  L: Record<string, string>;
}

const REASON = "Re-opened to correct a posting before closing it again";

/** A balanced journal between two ledgers of `books` by name. */
async function journal(
  user: VerifiedUser,
  b: Books,
  date: string,
  debit: string,
  credit: string,
  amount: string,
): Promise<string> {
  return must(
    await saveAndPost(user, b.co, {
      id: null,
      type: "journal",
      date,
      narration: null,
      idempotencyKey: null,
      lines: [
        { ledgerId: b.L[debit], side: "debit", amount, narration: null },
        { ledgerId: b.L[credit], side: "credit", amount, narration: null },
      ],
    }),
  ).id;
}

/** The chart and three financial years of a company on the given treatment (nothing posted yet). */
async function chart(
  user: VerifiedUser,
  name: string,
  treatment: "balance_forward" | "close_to_reserves",
): Promise<Books> {
  const co = must(await createCompany(user, { name: `${name} ${tag}`, fyStartMonth: 4 }));
  ids.companies.push(co);
  if (treatment === "close_to_reserves") {
    must(await setCompanyPolicy(user, co, { key: "year_end_treatment", value: "close_to_reserves" }));
  }
  const fy1 = must(await createFinancialYear(user, co, { label: "2025-26", startDate: YEAR1.from, endDate: YEAR1.to }));
  const fy2 = must(await createFinancialYear(user, co, { label: "2026-27", startDate: YEAR2.from, endDate: YEAR2.to }));
  const fy3 = must(await createFinancialYear(user, co, { label: "2027-28", startDate: YEAR3.from, endDate: YEAR3.to }));
  const group = async (n: string, nature: string | null, parentId: string | null) =>
    must(await createGroup(user, co, { name: n, nature, parentId }));
  const assets = await group("Assets", "asset", null);
  const bankGroup = await group("Bank Accounts", null, assets);
  const liabilities = await group("Capital and Loans", "liability", null);
  const reservesGroup = await group("Reserves and Surplus", null, liabilities);
  const income = await group("Sales Accounts", "income", null);
  const expenses = await group("Expenses", "expense", null);
  const direct = await group("Direct Expenses", null, expenses);
  const L: Record<string, string> = {};
  const ledger = async (groupId: string, n: string) => {
    L[n] = must(await createLedger(user, co, { groupId, name: n, code: null, description: null }));
  };
  await ledger(bankGroup, "Bank");
  await ledger(assets, "Cash");
  await ledger(liabilities, "Owner Capital");
  await ledger(liabilities, "Loan");
  await ledger(reservesGroup, "Reserves");
  await ledger(reservesGroup, "Old Reserves");
  await ledger(income, "Sales");
  await ledger(expenses, "Rent");
  await ledger(direct, "Electricity");
  must(await setLedgerActive(user, co, { id: L["Old Reserves"], active: false }));
  return { co, fy1, fy2, fy3, L };
}

/** The full dataset of the suite (see the header). */
async function postDataset(user: VerifiedUser, b: Books): Promise<void> {
  await journal(user, b, "2025-04-01", "Bank", "Owner Capital", "100000.00");
  await journal(user, b, "2025-06-10", "Cash", "Sales", "30000.00");
  await journal(user, b, "2025-07-05", "Rent", "Bank", "12000.50");
  await journal(user, b, "2025-09-01", "Cash", "Loan", "20000.00");
  const mistake = await journal(user, b, "2025-10-10", "Electricity", "Cash", "777.00");
  must(await reverseVoucher(user, b.co, { id: mistake, reason: "entered by mistake", date: "2025-10-11" }));
  await journal(user, b, "2026-04-02", "Bank", "Sales", "50000.00");
  await journal(user, b, "2026-05-15", "Electricity", "Cash", "3120.00");
  await journal(user, b, "2026-07-01", "Sales", "Cash", "500.00");
  await journal(user, b, "2026-09-01", "Loan", "Bank", "5000.00");
  await journal(user, b, "2027-06-01", "Bank", "Sales", "1000.00");
}

const tbRow = (tb: TrialBalance, name: string) => tb.rows.find((r) => r.kind === "ledger" && r.name === name);
/** Closing balance of a ledger in a Trial Balance; "0.00" when the ledger is not listed (nothing in the period). */
const closingOf = (tb: TrialBalance, name: string): string => tbRow(tb, name)?.closing ?? "0.00";
const openingOf = (tb: TrialBalance, name: string): string => tbRow(tb, name)?.opening ?? "0.00";
/** A Profit and Loss without the ids (A and B are different companies): names, amounts and totals only. */
const plShape = (pl: ProfitLoss) => ({
  net: pl.net,
  result: pl.result,
  ledgerCount: pl.ledgerCount,
  income: { total: pl.income.total, rows: pl.income.rows.map((r) => [r.kind, r.depth, r.name, r.groupPath, r.amount]) },
  expenses: {
    total: pl.expenses.total,
    rows: pl.expenses.rows.map((r) => [r.kind, r.depth, r.name, r.groupPath, r.amount]),
  },
});
const ALL_LEDGERS = ["Bank", "Cash", "Owner Capital", "Loan", "Reserves", "Sales", "Rent", "Electricity"];

interface Figures {
  tb1: TrialBalance;
  tb2: TrialBalance;
  tb3: TrialBalance;
  tbAll: TrialBalance;
  pl1: ProfitLoss;
  pl2: ProfitLoss;
  pl3: ProfitLoss;
  bs: Record<string, BalanceSheet>;
}
const BS_DATES = ["2026-03-31", "2026-12-31", "2027-03-31", "2027-09-30", "2028-03-31"];

async function figures(b: Books): Promise<Figures> {
  const tb = async (p: { from: string; to: string }) => got(await getTrialBalance(owner, b.co, p), "trial balance");
  const pl = async (p: { from: string; to: string }) => got(await getProfitAndLoss(owner, b.co, p), "profit and loss");
  const bs: Record<string, BalanceSheet> = {};
  for (const asOn of BS_DATES) bs[asOn] = got(await getBalanceSheet(owner, b.co, { asOn }), `balance sheet ${asOn}`);
  return {
    tb1: await tb(YEAR1),
    tb2: await tb(YEAR2),
    tb3: await tb(YEAR3),
    tbAll: got(await getTrialBalance(owner, b.co, { asOn: "2028-03-31" }), "as-on trial balance"),
    pl1: await pl(YEAR1),
    pl2: await pl(YEAR2),
    pl3: await pl(YEAR3),
    bs,
  };
}

let A: Books; // balance_forward
let B: Books; // close_to_reserves
// Snapshots of the SAME dataset, A and B, at each stage.
let before: { a: Figures; b: Figures }; // nothing closed yet
let y1Closed: { a: Figures; b: Figures };
let y2Closed: { a: Figures; b: Figures };
let y2Reopened: { a: Figures; b: Figures };
let y2ClosedAgain: { a: Figures; b: Figures };
let closeY1Id: string;
let closeY2Id: string;
let reopenReversalId: string;
let closeY2AgainId: string;
let y2PreviewRows: string[];
let y2ViewAfterReopen: Awaited<ReturnType<typeof getYearEndView>>;
let y2ViewClosed: Awaited<ReturnType<typeof getYearEndView>>;

beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", localUrl("app_runtime"));
  vi.stubEnv("AUTH_API_URL", "http://127.0.0.1:54321");
  resetServerEnvForTests();
  owner = await makeUser("owner");

  A = await chart(owner, "Balance Forward Co", "balance_forward");
  B = await chart(owner, "Close To Reserves Co", "close_to_reserves");
  await postDataset(owner, A);
  await postDataset(owner, B);
  before = { a: await figures(A), b: await figures(B) };

  // ---- year 1 closed: A locks (nothing posted), B posts the closing journal and locks, together ----
  must(await setFinancialYearStatus(owner, A.co, A.fy1, "locked", ""));
  closeY1Id = must(
    await closeYearToReserves(owner, B.co, {
      yearId: B.fy1,
      reservesLedgerId: B.L["Reserves"],
      key: "close-y1-b-0001",
    }),
  );
  y1Closed = { a: await figures(A), b: await figures(B) };

  // ---- year 2 closed ----
  const previewBefore = got(await getYearEndView(owner, B.co, B.fy2), "year 2 view before closing");
  y2PreviewRows = (previewBefore.closing?.rows ?? []).map((r) => `${r.name}|${r.net}|${r.debit}|${r.credit}`);
  must(await setFinancialYearStatus(owner, A.co, A.fy2, "locked", ""));
  closeY2Id = must(
    await closeYearToReserves(owner, B.co, {
      yearId: B.fy2,
      reservesLedgerId: B.L["Reserves"],
      key: "close-y2-b-0001",
    }),
  );
  y2ViewClosed = await getYearEndView(owner, B.co, B.fy2);
  y2Closed = { a: await figures(A), b: await figures(B) };

  // ---- year 2 re-opened (B reverses its closing journal atomically), then closed a second time ----
  must(await setFinancialYearStatus(owner, A.co, A.fy2, "open", REASON));
  must(await setFinancialYearStatus(owner, B.co, B.fy2, "open", REASON));
  y2ViewAfterReopen = await getYearEndView(owner, B.co, B.fy2);
  y2Reopened = { a: await figures(A), b: await figures(B) };
  const original = got(await getVoucher(owner, B.co, closeY2Id), "closing voucher after re-open");
  reopenReversalId = original.voucher.reversedBy?.id ?? "";
  must(await setFinancialYearStatus(owner, A.co, A.fy2, "locked", ""));
  closeY2AgainId = must(
    await closeYearToReserves(owner, B.co, {
      yearId: B.fy2,
      reservesLedgerId: B.L["Reserves"],
      key: "close-y2-b-0002",
    }),
  );
  y2ClosedAgain = { a: await figures(A), b: await figures(B) };
}, 180_000);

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

describe("before any year is closed the two treatments are indistinguishable", () => {
  it("A is on balance_forward and B on close_to_reserves; the figures worked out by hand are the same in both", async () => {
    const pa = got(await getCompanyPolicies(owner, A.co), "A policies");
    const pb = got(await getCompanyPolicies(owner, B.co), "B policies");
    expect(pa.policies.yearEndTreatment).toBe("balance_forward");
    expect(pb.policies.yearEndTreatment).toBe("close_to_reserves");
    // read at the end of the lifecycle: A has locked years, B has closing vouchers (the state before is in company-policies.test.ts)
    expect([pa.yearEndLock, pb.yearEndLock]).toEqual(["year_locked", "closing_exists"]);
    for (const f of [before.a, before.b]) {
      expect(f.pl1.net).toBe("17999.50");
      expect(f.pl2.net).toBe("46380.00");
      expect(f.pl3.net).toBe("1000.00");
      expect(closingOf(f.tb1, "Bank")).toBe("87999.50");
      expect(closingOf(f.tb1, "Cash")).toBe("50000.00");
      expect(closingOf(f.tb2, "Bank")).toBe("132999.50");
      expect(closingOf(f.tb2, "Loan")).toBe("-15000.00");
      for (const tb of [f.tb1, f.tb2, f.tb3, f.tbAll]) expect(tb.agree).toBe(true);
      for (const date of BS_DATES) expect(f.bs[date]?.agree, date).toBe(true);
    }
  });

  it("the independent SQL total of every nominal ledger matches the Profit and Loss of each year", async () => {
    const rows = await withClient("admin", async (c) => {
      const { rows } = await c.query<{ yr: string; net: string }>(
        `SELECT f.label AS yr, (sum(l.credit) - sum(l.debit))::text AS net
           FROM app.voucher_lines l
           JOIN app.vouchers v ON v.company_id = l.company_id AND v.id = l.voucher_id
           JOIN app.financial_years f ON f.company_id = v.company_id AND v.voucher_date BETWEEN f.start_date AND f.end_date
           JOIN app.ledgers lg ON lg.company_id = l.company_id AND lg.id = l.ledger_id
           JOIN app.account_groups g ON g.company_id = lg.company_id AND g.id = lg.group_id
          WHERE l.company_id = $1 AND v.status = 'posted' AND NOT v.is_year_end_closing AND g.nature IN ('income','expense')
          GROUP BY f.label ORDER BY f.label`,
        [A.co],
      );
      return rows;
    });
    expect(rows.map((r) => [r.yr, r.net])).toEqual([
      ["2025-26", "17999.50"],
      ["2026-27", "46380.00"],
      ["2027-28", "1000.00"],
    ]);
  });
});

describe("year 1 closed in both treatments: R1 to R6", () => {
  it("the closing journal B posted: dated the last day, a journal, flagged, three lines, posted with the lock", async () => {
    const v = got(await getVoucher(owner, B.co, closeY1Id), "closing voucher").voucher;
    expect(v).toMatchObject({ type: "journal", status: "posted", date: "2026-03-31", isYearEndClosing: true });
    expect(v.number).toMatch(/\d+$/);
    // Sales (credit balance 30,000) is debited, Rent (debit balance 12,000.50) is credited, Electricity nets to zero and
    // is left out, and the 17,999.50 profit is credited to Reserves.
    expect(v.lines.map((l) => [l.ledgerName, l.debit, l.credit])).toEqual([
      ["Rent", "0.00", "12000.50"],
      ["Sales", "30000.00", "0.00"],
      ["Reserves", "0.00", "17999.50"],
    ]);
    expect([v.totalDebit, v.totalCredit]).toEqual(["30000.00", "30000.00"]);
    const years = await withClient(
      "admin",
      async (c) =>
        (
          await c.query<{ status: string; reason: string | null }>(
            "SELECT status, status_reason AS reason FROM app.financial_years WHERE id = $1",
            [B.fy1],
          )
        ).rows,
    );
    expect(years[0]?.status).toBe("locked");
    expect(years[0]?.reason).toContain(v.number ?? "?");
  });

  it("R1: the Profit and Loss of year 1 shows the same profit in both treatments, and never the closing lines", () => {
    for (const f of [y1Closed.a, y1Closed.b]) {
      expect(f.pl1.net).toBe("17999.50");
      expect(f.pl1.result).toBe("profit");
      expect(f.pl1.income.total).toBe("30000.00");
      expect(f.pl1.expenses.total).toBe("12000.50");
    }
    expect(plShape(y1Closed.b.pl1)).toEqual(plShape(y1Closed.a.pl1));
    // and the later years are unaffected
    expect(y1Closed.b.pl2.net).toBe(y1Closed.a.pl2.net);
    expect(y1Closed.b.pl3.net).toBe(y1Closed.a.pl3.net);
  });

  it("R2: the Balance Sheet balances at every date in both, with equal totals, and never counts the profit twice", () => {
    for (const date of BS_DATES) {
      const a = y1Closed.a.bs[date]!;
      const b = y1Closed.b.bs[date]!;
      expect(a.agree, `A ${date}`).toBe(true);
      expect(b.agree, `B ${date}`).toBe(true);
      expect(b.assetsTotal, date).toBe(a.assetsTotal);
      expect(b.liabilitiesAndCapitalTotal, date).toBe(a.liabilitiesAndCapitalTotal);
      expect(b.difference, date).toBe("0.00");
    }
    // As at the end of year 1: A shows the profit as a line, B shows it in the Reserves ledger and no profit line.
    expect(y1Closed.a.bs["2026-03-31"]!.profitAndLoss).toBe("17999.50");
    expect(y1Closed.b.bs["2026-03-31"]!.profitAndLoss).toBe("0.00");
    expect(closingOf(y1Closed.b.tb1, "Reserves")).toBe("-17999.50");
    // In year 2: B brings forward NOTHING (the Reserves ledger holds it), A brings forward the 17,999.50.
    const midA = y1Closed.a.bs["2026-12-31"]!;
    const midB = y1Closed.b.bs["2026-12-31"]!;
    expect([midA.profitAndLossBroughtForward, midA.profitAndLossCurrent]).toEqual(["17999.50", "46380.00"]);
    expect([midB.profitAndLossBroughtForward, midB.profitAndLossCurrent]).toEqual(["0.00", "46380.00"]);
    expect(midA.profitAndLoss).toBe("64379.50");
    expect(midB.profitAndLoss).toBe("46380.00"); // 64,379.50 in total, of which 17,999.50 sits in Reserves
  });

  it("R3: the Trial Balance agrees for every period in both, and B's totals differ from A's only by the closing journal", () => {
    for (const f of [y1Closed.a, y1Closed.b])
      for (const tb of [f.tb1, f.tb2, f.tb3, f.tbAll]) expect(tb.agree).toBe(true);
    expect(y1Closed.a.tb1.totals.debit).toBe(y1Closed.a.tb1.totals.credit);
    expect(y1Closed.b.tb1.totals.debit).toBe(y1Closed.b.tb1.totals.credit);
    // The closing voucher adds 30,000.00 to both sides of year 1.
    const diff = (x: string, y: string) => Money.parse(x).sub(Money.parse(y)).toString();
    expect(diff(y1Closed.b.tb1.totals.debit, y1Closed.a.tb1.totals.debit)).toBe("30000.00");
    expect(diff(y1Closed.b.tb1.totals.credit, y1Closed.a.tb1.totals.credit)).toBe("30000.00");
    // Year 2 is untouched by the year 1 closing journal.
    expect(y1Closed.b.tb2.totals.debit).toBe(y1Closed.a.tb2.totals.debit);
    expect(y1Closed.b.tb2.totals.credit).toBe(y1Closed.a.tb2.totals.credit);
  });

  it("R4: year 2 opens with the same real balances; the profit is in Reserves (B) or on the brought-forward line (A)", () => {
    const a = y1Closed.a.tb2;
    const b = y1Closed.b.tb2;
    for (const name of ["Bank", "Cash", "Owner Capital", "Loan"]) {
      expect(openingOf(b, name), name).toBe(openingOf(a, name));
    }
    expect(openingOf(a, "Bank")).toBe("87999.50");
    expect(openingOf(a, "Cash")).toBe("50000.00");
    expect(openingOf(a, "Reserves")).toBe("0.00");
    expect(openingOf(b, "Reserves")).toBe("-17999.50");
    expect([a.broughtForward, b.broughtForward]).toEqual(["-17999.50", "0.00"]);
    // Both sides of the opening position agree in both, and they are the same totals.
    expect(b.totals.openingDebit).toBe(a.totals.openingDebit);
    expect(b.totals.openingCredit).toBe(a.totals.openingCredit);
    expect(a.totals.openingDebit).toBe("137999.50");
  });

  it("R5: the Day Book and the ledger statements show the closing voucher; A has none", async () => {
    const dayB = got(await getDayBook(owner, B.co, YEAR1), "day book B");
    const flagged = dayB.vouchers.filter((v) => v.isYearEndClosing);
    expect(flagged.map((v) => [v.id, v.type, v.date])).toEqual([[closeY1Id, "journal", "2026-03-31"]]);
    expect(flagged[0]?.lines.map((l) => [l.ledgerName, l.debit, l.credit])).toEqual([
      ["Rent", "0.00", "12000.50"],
      ["Sales", "30000.00", "0.00"],
      ["Reserves", "0.00", "17999.50"],
    ]);
    expect(dayB.agree).toBe(true);
    const dayA = got(await getDayBook(owner, A.co, YEAR1), "day book A");
    expect(dayA.vouchers.some((v) => v.isYearEndClosing)).toBe(false);
    expect(dayB.voucherCount).toBe(dayA.voucherCount + 1);

    const salesB = got(await getLedgerStatement(owner, B.co, { ledgerId: B.L["Sales"], ...YEAR1 }), "Sales B");
    expect(salesB.lines.filter((l) => l.isYearEndClosing).map((l) => [l.voucherId, l.debit, l.credit])).toEqual([
      [closeY1Id, "30000.00", "0.00"],
    ]);
    expect(salesB.closing).toBe("0.00");
    expect(salesB.consistent).toBe(true);
    const salesA = got(await getLedgerStatement(owner, A.co, { ledgerId: A.L["Sales"], ...YEAR1 }), "Sales A");
    expect(salesA.lines.some((l) => l.isYearEndClosing)).toBe(false);
    expect(salesA.closing).toBe("-30000.00");
    const reservesB = got(await getLedgerStatement(owner, B.co, { ledgerId: B.L["Reserves"], ...YEAR1 }), "Reserves B");
    expect([reservesB.closing, reservesB.lines.length]).toEqual(["-17999.50", 1]);
    // the voucher list and the voucher page carry the flag too
    const list = got(await getVoucherList(owner, B.co, { type: "journal", limit: 200 }), "voucher list");
    expect(list.vouchers.find((v) => v.id === closeY1Id)?.isYearEndClosing).toBe(true);
    // at this point of the file all four closing vouchers exist: year 1, year 2, its reversal and the second year 2 journal
    expect(
      list.vouchers
        .filter((v) => v.isYearEndClosing)
        .map((v) => v.id)
        .sort(),
    ).toEqual([closeY1Id, closeY2Id, reopenReversalId, closeY2AgainId].sort());
  });

  it("R6: income and expense ledgers open year 2 at zero in both treatments", () => {
    for (const f of [y1Closed.a, y1Closed.b]) {
      for (const name of ["Sales", "Electricity"]) expect(openingOf(f.tb2, name), name).toBe("0.00");
      expect(tbRow(f.tb2, "Rent")).toBeUndefined(); // no activity in year 2 and nothing brought in
    }
    const salesA = y1Closed.a.tb2;
    expect(closingOf(salesA, "Sales")).toBe("-49500.00"); // this year only
    expect(closingOf(y1Closed.b.tb2, "Sales")).toBe("-49500.00");
  });

  it("the year-end view of year 1 in B names the live closing voucher and cannot close again", async () => {
    const view = got(await getYearEndView(owner, B.co, B.fy1), "year 1 view");
    expect(view.treatment).toBe("close_to_reserves");
    expect(view.year.status).toBe("locked");
    expect(view.canClose).toBe(false);
    expect(view.closing?.closingVoucher?.id).toBe(closeY1Id);
    // the preview lists the year's own postings (the closing journal itself is never counted again); a locked year's page
    // shows the link to the live journal instead of the table
    expect(view.closing?.rows.map((r) => `${r.name}|${r.net}`)).toEqual(["Rent|12000.50", "Sales|-30000.00"]);
    expect(view.carryForward.profit).toBe("0.00");
    expect(view.carryForward.agree).toBe(true);
    const viewA = got(await getYearEndView(owner, A.co, A.fy1), "year 1 view A");
    expect(viewA.treatment).toBe("balance_forward");
    expect(viewA.closing).toBeNull();
    expect(viewA.carryForward.profit).toBe("17999.50");
  });
});

describe("year 2 closed, then re-opened, then closed again", () => {
  it("the preview before closing is exactly what was posted: each nominal ledger's net and the profit to Reserves", async () => {
    expect(y2PreviewRows).toEqual(["Electricity|3120.00|0.00|3120.00", "Sales|-49500.00|49500.00|0.00"]);
    const v = got(await getVoucher(owner, B.co, closeY2Id), "year 2 closing voucher").voucher;
    expect(v.lines.map((l) => [l.ledgerName, l.debit, l.credit])).toEqual([
      ["Electricity", "0.00", "3120.00"],
      ["Sales", "49500.00", "0.00"],
      ["Reserves", "0.00", "46380.00"],
    ]);
    expect(y2ViewClosed?.closing?.closingVoucher?.id).toBe(closeY2Id);
  });

  it("R1 to R4 again after year 2: same P&L, equal Balance Sheet totals, and the Reserves ledger holds both years", () => {
    expect(plShape(y2Closed.b.pl2)).toEqual(plShape(y2Closed.a.pl2));
    expect(y2Closed.b.pl2.net).toBe("46380.00");
    for (const date of BS_DATES) {
      const a = y2Closed.a.bs[date]!;
      const b = y2Closed.b.bs[date]!;
      expect([a.agree, b.agree], date).toEqual([true, true]);
      expect(b.assetsTotal, date).toBe(a.assetsTotal);
      expect(b.liabilitiesAndCapitalTotal, date).toBe(a.liabilitiesAndCapitalTotal);
    }
    const endB = y2Closed.b.bs["2027-03-31"]!;
    expect([endB.profitAndLoss, endB.profitAndLossBroughtForward, endB.profitAndLossCurrent]).toEqual([
      "0.00",
      "0.00",
      "0.00",
    ]);
    expect(closingOf(y2Closed.b.tb2, "Reserves")).toBe("-64379.50");
    const endA = y2Closed.a.bs["2027-03-31"]!;
    expect([endA.profitAndLoss, endA.profitAndLossBroughtForward, endA.profitAndLossCurrent]).toEqual([
      "64379.50",
      "17999.50",
      "46380.00",
    ]);
    // R4 for year 3: real balances equal, Reserves opening carries everything in B, the brought-forward line in A
    for (const name of ["Bank", "Cash", "Owner Capital", "Loan"]) {
      expect(openingOf(y2Closed.b.tb3, name), name).toBe(openingOf(y2Closed.a.tb3, name));
    }
    expect(openingOf(y2Closed.b.tb3, "Reserves")).toBe("-64379.50");
    expect([y2Closed.a.tb3.broughtForward, y2Closed.b.tb3.broughtForward]).toEqual(["-64379.50", "0.00"]);
    expect(y2Closed.b.tb3.totals.openingDebit).toBe(y2Closed.a.tb3.totals.openingDebit);
    expect(y2Closed.b.tb3.totals.openingCredit).toBe(y2Closed.a.tb3.totals.openingCredit);
    // R6 for year 3
    for (const f of [y2Closed.a, y2Closed.b]) expect(openingOf(f.tb3, "Sales")).toBe("0.00");
    expect(y2Closed.b.pl3.net).toBe("1000.00");
  });

  it("re-opening reverses the closing journal atomically: a normal reversal voucher, linked, flagged, both kept", async () => {
    const original = got(await getVoucher(owner, B.co, closeY2Id), "closing voucher").voucher;
    expect(original.reversedBy?.id).toBe(reopenReversalId);
    expect(original.status).toBe("posted");
    expect(original.reversedBy?.reason).toBe(REASON);
    const reversal = got(await getVoucher(owner, B.co, reopenReversalId), "reversal").voucher;
    expect(reversal).toMatchObject({ type: "journal", status: "posted", date: "2027-03-31", isYearEndClosing: true });
    expect(reversal.reverses?.id).toBe(closeY2Id);
    // every side swapped
    expect(reversal.lines.map((l) => [l.ledgerName, l.debit, l.credit])).toEqual([
      ["Electricity", "3120.00", "0.00"],
      ["Sales", "0.00", "49500.00"],
      ["Reserves", "46380.00", "0.00"],
    ]);
    const view = y2ViewAfterReopen!;
    expect(view.year.status).toBe("open");
    expect(view.closing?.closingVoucher).toBeNull(); // no LIVE closing voucher: the invariant for an open year
    expect(view.closing?.rows.map((r) => `${r.name}|${r.net}|${r.debit}|${r.credit}`)).toEqual(y2PreviewRows); // closing vouchers are never counted
    expect(view.canClose).toBe(true);
  });

  it("after the re-open the books return to the figures they had before year 2 was closed", () => {
    const pre = y1Closed.b;
    const now = y2Reopened.b;
    for (const name of ALL_LEDGERS) {
      expect(closingOf(now.tb2, name), name).toBe(closingOf(pre.tb2, name));
      expect(closingOf(now.tbAll, name), `${name} as on`).toBe(closingOf(pre.tbAll, name));
    }
    expect(now.pl2).toEqual(pre.pl2);
    expect(now.pl2.net).toBe("46380.00");
    for (const date of BS_DATES) expect(now.bs[date]).toEqual(pre.bs[date]);
    expect(now.tb2.agree).toBe(true);
    // A (locked again later, but open here) is the same as before as well
    expect(y2Reopened.a.pl2).toEqual(y1Closed.a.pl2);
    for (const date of BS_DATES) expect(y2Reopened.a.bs[date]).toEqual(y1Closed.a.bs[date]);
  });

  it("a second close after the re-open posts a NEW closing journal, with the same result; exactly one is live", async () => {
    expect(closeY2AgainId).not.toBe(closeY2Id);
    expect(y2ClosedAgain.b.pl2).toEqual(y2Closed.b.pl2); // the same company: identical, ids and all
    expect(closingOf(y2ClosedAgain.b.tb2, "Reserves")).toBe("-64379.50");
    for (const date of BS_DATES) {
      expect(y2ClosedAgain.b.bs[date]?.assetsTotal, date).toBe(y2ClosedAgain.a.bs[date]?.assetsTotal);
      expect(y2ClosedAgain.b.bs[date]?.liabilitiesAndCapitalTotal, date).toBe(
        y2ClosedAgain.a.bs[date]?.liabilitiesAndCapitalTotal,
      );
    }
    const view = got(await getYearEndView(owner, B.co, B.fy2), "view");
    expect(view.closing?.closingVoucher?.id).toBe(closeY2AgainId);
    // The Day Book of year 2 holds the original, its reversal and the new one; the P&L counts none of them.
    const day = got(await getDayBook(owner, B.co, YEAR2), "day book");
    expect(day.vouchers.filter((v) => v.isYearEndClosing).map((v) => v.id)).toEqual([
      closeY2Id,
      reopenReversalId,
      closeY2AgainId,
    ]);
    expect(day.agree).toBe(true);
  });

  it("the invariant: a locked year has a live closing voucher if and only if the treatment is close_to_reserves", async () => {
    const live = (co: string) =>
      withClient("admin", async (c) => {
        const { rows } = await c.query<{ label: string; status: string; live: number }>(
          `SELECT f.label, f.status,
                  (SELECT count(*)::int FROM app.vouchers v
                    WHERE v.company_id = f.company_id AND v.is_year_end_closing AND v.status = 'posted'
                      AND v.voucher_date BETWEEN f.start_date AND f.end_date
                      AND NOT EXISTS (SELECT 1 FROM app.voucher_reversals r WHERE r.company_id = v.company_id AND (r.original_id = v.id OR r.reversal_id = v.id))) AS live
             FROM app.financial_years f WHERE f.company_id = $1 ORDER BY f.start_date`,
          [co],
        );
        return rows.map((r) => [r.label, r.status, r.live]);
      });
    expect(await live(B.co)).toEqual([
      ["2025-26", "locked", 1],
      ["2026-27", "locked", 1],
      ["2027-28", "open", 0],
    ]);
    // balance_forward: no closing voucher exists at all, locked or not
    expect(await live(A.co)).toEqual([
      ["2025-26", "locked", 0],
      ["2026-27", "locked", 0],
      ["2027-28", "open", 0],
    ]);
    const flaggedInA = await withClient(
      "admin",
      async (c) =>
        (await c.query("SELECT 1 FROM app.vouchers WHERE company_id = $1 AND is_year_end_closing", [A.co])).rowCount,
    );
    expect(flaggedInA).toBe(0);
  });

  it("gapless numbering: the closing journals and the reversal took ordinary journal numbers with no gap", async () => {
    const numbers = await withClient("admin", async (c) => {
      const { rows } = await c.query<{ number: string }>(
        `SELECT number FROM app.vouchers WHERE company_id = $1 AND fy_id = $2 AND voucher_type = 'journal' AND status = 'posted'
          ORDER BY length(number), number`,
        [B.co, B.fy2],
      );
      return rows.map((r) => Number(/(\d+)$/.exec(r.number)?.[1]));
    });
    expect(numbers).toEqual(numbers.map((_, i) => i + 1));
    expect(numbers.length).toBe(7); // 4 postings, the closing journal, its reversal, the second closing journal
  });

  it("a posted voucher is never edited: the first closing voucher is unchanged after the re-open and the second close", async () => {
    const v = got(await getVoucher(owner, B.co, closeY2Id), "first closing voucher").voucher;
    expect(v.lines.map((l) => [l.ledgerName, l.debit, l.credit])).toEqual([
      ["Electricity", "0.00", "3120.00"],
      ["Sales", "49500.00", "0.00"],
      ["Reserves", "0.00", "46380.00"],
    ]);
    expect(v.date).toBe("2027-03-31");
    expect(v.status).toBe("posted");
  });
});

describe("protection of the closing voucher", () => {
  it("it cannot be reversed or replaced on its own, and a reversal of it cannot be reversed", async () => {
    // closeY1Id is live (year 1 is locked)
    expect(
      tokenOf(
        await reverseVoucher(owner, B.co, { id: closeY1Id, reason: "trying to undo it alone", date: "2026-03-31" }),
      ),
    ).toBe("kg_closing_voucher_protected");
    // the replaced chain: the first year 2 closing voucher WAS reversed (by the re-open), but still cannot get a replacement
    expect(tokenOf(await createReplacementDraft(owner, B.co, { id: closeY2Id }))).toBe("kg_closing_voucher_protected");
    expect(
      tokenOf(
        await reverseVoucher(owner, B.co, { id: reopenReversalId, reason: "reversing a reversal", date: "2027-03-31" }),
      ),
    ).toBe("kg_not_reversible");
    expect(tokenOf(await createReplacementDraft(owner, B.co, { id: reopenReversalId }))).not.toBe("OK");
    // a live, un-reversed closing voucher has no replacement path either
    expect(tokenOf(await createReplacementDraft(owner, B.co, { id: closeY1Id }))).toBe("kg_original_not_reversed");
  });

  it("the year-end treatment of B can no longer be changed (a closing voucher exists, even a reversed one)", async () => {
    expect(tokenOf(await setCompanyPolicy(owner, B.co, { key: "year_end_treatment", value: "balance_forward" }))).toBe(
      "kg_policy_locked",
    );
    expect(
      tokenOf(await setCompanyPolicy(owner, A.co, { key: "year_end_treatment", value: "close_to_reserves" })),
    ).toBe("kg_policy_locked"); // A has locked years
    expect(tokenOf(await setCompanyPolicy(owner, B.co, { key: "retention_years", value: "9" }))).toBe("OK"); // others still change
    const p = got(await getCompanyPolicies(owner, B.co), "B policies");
    expect(p.yearEndLock).toBe("closing_exists");
    expect(p.policies.retentionYears).toBe(9);
    expect(got(await getCompanyPolicies(owner, A.co), "A policies").yearEndLock).toBe("year_locked");
  });

  it("nothing can be posted into a closed year", async () => {
    const r = await saveAndPost(owner, B.co, {
      id: null,
      type: "journal",
      date: "2026-02-01",
      narration: null,
      idempotencyKey: null,
      lines: [
        { ledgerId: B.L["Bank"], side: "debit", amount: "1.00", narration: null },
        { ledgerId: B.L["Cash"], side: "credit", amount: "1.00", narration: null },
      ],
    });
    expect(tokenOf(r)).toBe("kg_fy_locked");
  });
});

/** A small company on `close_to_reserves` for the edge cases: one open year, optionally the next one. */
async function small(
  label: string,
  opts: { next?: boolean; postings?: boolean } = {},
): Promise<Books & { user: VerifiedUser }> {
  // A fresh Owner for each company: one person may own at most 10 companies (kg_limit_reached).
  const owner = await makeUser(`o-${label.toLowerCase().replace(/[^a-z]+/g, "")}`);
  const co = must(await createCompany(owner, { name: `${label} ${tag}`, fyStartMonth: 4 }));
  ids.companies.push(co);
  must(await setCompanyPolicy(owner, co, { key: "year_end_treatment", value: "close_to_reserves" }));
  const fy1 = must(
    await createFinancialYear(owner, co, { label: "2026-27", startDate: "2026-04-01", endDate: "2027-03-31" }),
  );
  const fy2 =
    opts.next === false
      ? ""
      : must(
          await createFinancialYear(owner, co, { label: "2027-28", startDate: "2027-04-01", endDate: "2028-03-31" }),
        );
  const group = async (n: string, nature: string | null) =>
    must(await createGroup(owner, co, { name: n, nature, parentId: null }));
  const assets = await group("Assets", "asset");
  const liabilities = await group("Capital", "liability");
  const income = await group("Income", "income");
  const expenses = await group("Expenses", "expense");
  const L: Record<string, string> = {};
  const ledger = async (g: string, n: string) => {
    L[n] = must(await createLedger(owner, co, { groupId: g, name: n, code: null, description: null }));
  };
  await ledger(assets, "Bank");
  await ledger(liabilities, "Reserves");
  await ledger(liabilities, "Retired Reserves");
  await ledger(income, "Sales");
  await ledger(expenses, "Rent");
  must(await setLedgerActive(owner, co, { id: L["Retired Reserves"], active: false }));
  const b = { co, fy1, fy2, fy3: "", L, user: owner };
  if (opts.postings !== false) {
    await journal(owner, b, "2026-05-01", "Bank", "Sales", "1000.00");
    await journal(owner, b, "2026-06-01", "Rent", "Bank", "400.00");
  }
  return b;
}

const close = (
  b: Books & { user: VerifiedUser },
  over: Partial<{ yearId: string; reservesLedgerId: string; key: string }> = {},
  user = b.user,
) => closeYearToReserves(user, b.co, { yearId: b.fy1, reservesLedgerId: b.L["Reserves"], key: `k-${uuid()}`, ...over });
const flaggedCount = async (co: string) =>
  withClient(
    "admin",
    async (c) =>
      (await c.query("SELECT 1 FROM app.vouchers WHERE company_id = $1 AND is_year_end_closing", [co])).rowCount ?? 0,
  );
const yearStatus = async (id: string) =>
  withClient(
    "admin",
    async (c) =>
      (await c.query<{ status: string }>("SELECT status FROM app.financial_years WHERE id = $1", [id])).rows[0]?.status,
  );

describe("the reserves ledger must be an active ledger of a liability or capital group of THIS company", () => {
  it("refuses an inactive ledger, an asset, an income ledger, another company's ledger and an unknown id; nothing changes", async () => {
    const b = await small("Wrong Ledger");
    const other = await small("Other Company");
    expect(tokenOf(await close(b, { reservesLedgerId: b.L["Retired Reserves"] }))).toBe("kg_ledger_inactive");
    expect(tokenOf(await close(b, { reservesLedgerId: b.L["Bank"] }))).toBe("kg_invalid_reserves_ledger");
    expect(tokenOf(await close(b, { reservesLedgerId: b.L["Sales"] }))).toBe("kg_invalid_reserves_ledger");
    expect(tokenOf(await close(b, { reservesLedgerId: b.L["Rent"] }))).toBe("kg_invalid_reserves_ledger");
    expect(tokenOf(await close(b, { reservesLedgerId: other.L["Reserves"] }))).toBe("kg_not_found");
    expect(tokenOf(await close(b, { reservesLedgerId: uuid() }))).toBe("kg_not_found");
    expect(tokenOf(await close(b, { reservesLedgerId: "not-a-uuid" }))).toBe("kg_invalid_argument");
    expect(await flaggedCount(b.co)).toBe(0);
    expect(await yearStatus(b.fy1)).toBe("open");
    expect(got(await getProfitAndLoss(b.user, b.co, { from: "2026-04-01", to: "2027-03-31" }), "p&l").net).toBe(
      "600.00",
    );
    // and the picker only offers the active liability-class ledgers
    const view = got(await getYearEndView(b.user, b.co, b.fy1), "view");
    expect(view.closing?.reserves.map((r) => r.name)).toEqual(["Reserves"]);
    expect(view.closing?.defaultReservesLedgerId).toBe(b.L["Reserves"]);
    expect(view.closing?.rows.map((r) => `${r.name}|${r.net}`)).toEqual(["Rent|400.00", "Sales|-1000.00"]);
    expect(view.closing?.profit).toBe("600.00");
  });

  it("a loss is debited to the reserves ledger", async () => {
    const b = await small("A Loss", { postings: false });
    await journal(b.user, b, "2026-05-01", "Bank", "Sales", "100.00");
    await journal(b.user, b, "2026-06-01", "Rent", "Bank", "250.50");
    const id = must(await close(b));
    const v = got(await getVoucher(b.user, b.co, id), "closing voucher").voucher;
    expect(v.lines.map((l) => [l.ledgerName, l.debit, l.credit])).toEqual([
      ["Rent", "0.00", "250.50"],
      ["Sales", "100.00", "0.00"],
      ["Reserves", "150.50", "0.00"],
    ]);
    expect(got(await getTrialBalance(b.user, b.co, { from: "2026-04-01", to: "2027-03-31" }), "tb").agree).toBe(true);
    expect(got(await getProfitAndLoss(b.user, b.co, { from: "2026-04-01", to: "2027-03-31" }), "pl").net).toBe(
      "-150.50",
    );
  });

  it("income and expense that cancel exactly: the journal has only the clearing lines and no Reserves line", async () => {
    const b = await small("Cancels", { postings: false });
    await journal(b.user, b, "2026-05-01", "Bank", "Sales", "300.00");
    await journal(b.user, b, "2026-06-01", "Rent", "Bank", "300.00");
    const v = got(await getVoucher(b.user, b.co, must(await close(b))), "voucher").voucher;
    expect(v.lines.map((l) => [l.ledgerName, l.debit, l.credit])).toEqual([
      ["Rent", "0.00", "300.00"],
      ["Sales", "300.00", "0.00"],
    ]);
  });
});

describe("what blocks a close, and that a refused close changes nothing", () => {
  it("nothing to close: no income or expense posted in the year", async () => {
    const b = await small("Nothing", { postings: false });
    await journal(b.user, b, "2026-05-01", "Bank", "Reserves", "5000.00"); // balance sheet postings only
    expect(tokenOf(await close(b))).toBe("kg_nothing_to_close");
    expect(await flaggedCount(b.co)).toBe(0);
    expect(await yearStatus(b.fy1)).toBe("open");
    const view = got(await getYearEndView(b.user, b.co, b.fy1), "view");
    expect(view.closing?.nothingToClose).toBe(true);
    expect(view.canClose).toBe(false);
  });

  it("a draft dated in the year blocks it until it is posted or discarded", async () => {
    const b = await small("Drafts");
    const draft = must(
      await saveDraft(b.user, b.co, {
        id: null,
        type: "journal",
        date: "2026-08-01",
        narration: null,
        idempotencyKey: null,
        lines: [
          { ledgerId: b.L["Rent"], side: "debit", amount: "9.00", narration: null },
          { ledgerId: b.L["Bank"], side: "credit", amount: "9.00", narration: null },
        ],
      }),
    );
    expect(tokenOf(await close(b))).toBe("kg_drafts_in_year");
    expect(got(await getYearEndView(b.user, b.co, b.fy1), "view").canClose).toBe(false);
    expect(await flaggedCount(b.co)).toBe(0);
    must(await discardDraft(b.user, b.co, { id: draft }));
    expect(tokenOf(await close(b))).toBe("OK");
    expect(await yearStatus(b.fy1)).toBe("locked");
  });

  it("the next financial year must exist", async () => {
    const b = await small("No Next", { next: false });
    expect(tokenOf(await close(b))).toBe("kg_next_year_missing");
    expect(await yearStatus(b.fy1)).toBe("open");
    expect(await flaggedCount(b.co)).toBe(0);
  });

  it("a year that is already locked cannot be closed again, with another key; the same key returns the same voucher", async () => {
    const b = await small("Locked Already");
    const first = must(await close(b, { key: "same-key-0001" }));
    expect(tokenOf(await close(b, { key: "other-key-0002" }))).toBe("kg_fy_locked");
    expect(must(await close(b, { key: "same-key-0001" }))).toBe(first);
    expect(await flaggedCount(b.co)).toBe(1);
  });

  it("a company on balance_forward cannot post a closing journal; one on close_to_reserves cannot use the plain lock", async () => {
    const plain = must(await createCompany(owner, { name: `Plain ${tag}`, fyStartMonth: 4 }));
    ids.companies.push(plain);
    const fy = must(
      await createFinancialYear(owner, plain, { label: "2026-27", startDate: "2026-04-01", endDate: "2027-03-31" }),
    );
    must(await createFinancialYear(owner, plain, { label: "2027-28", startDate: "2027-04-01", endDate: "2028-03-31" }));
    const g = must(await createGroup(owner, plain, { name: "Capital", nature: "liability", parentId: null }));
    const reserves = must(
      await createLedger(owner, plain, { groupId: g, name: "Reserves", code: null, description: null }),
    );
    expect(
      tokenOf(await closeYearToReserves(owner, plain, { yearId: fy, reservesLedgerId: reserves, key: `k-${uuid()}` })),
    ).toBe("kg_closing_not_enabled");
    expect(await yearStatus(fy)).toBe("open");
    const b = await small("Plain Lock");
    expect(tokenOf(await setFinancialYearStatus(b.user, b.co, b.fy1, "locked", ""))).toBe("kg_closing_required");
    expect(await yearStatus(b.fy1)).toBe("open");
    expect(await flaggedCount(b.co)).toBe(0);
  });

  it("re-opening with a reason that is too short fails and leaves the year locked with its closing journal live", async () => {
    const b = await small("Atomic Reopen");
    const id = must(await close(b));
    expect(tokenOf(await setFinancialYearStatus(b.user, b.co, b.fy1, "open", "too short"))).toBe("kg_reason_required");
    expect(await yearStatus(b.fy1)).toBe("locked");
    expect(got(await getVoucher(b.user, b.co, id), "voucher").voucher.reversedBy).toBeNull();
    expect(await flaggedCount(b.co)).toBe(1); // no reversal was posted
  });
});

describe("a duplicate click and two people at once", () => {
  it("the same key twice in a row posts ONE closing journal", async () => {
    const b = await small("Double Click");
    const key = `dbl-${uuid()}`.slice(0, 40);
    const a1 = must(await close(b, { key }));
    const a2 = must(await close(b, { key }));
    expect(a2).toBe(a1);
    expect(await flaggedCount(b.co)).toBe(1);
  });

  it("the same key from two requests at the same moment: both succeed with the same voucher, one journal exists", async () => {
    const b = await small("Concurrent Same Key");
    const key = `same-${uuid()}`.slice(0, 40);
    const results = await Promise.all([close(b, { key }), close(b, { key }), close(b, { key })]);
    expect(results.map(tokenOf)).toEqual(["OK", "OK", "OK"]);
    expect(new Set(results.map((r) => (r.ok ? r.value : ""))).size).toBe(1);
    expect(await flaggedCount(b.co)).toBe(1);
    expect(await yearStatus(b.fy1)).toBe("locked");
  });

  it("two different keys at the same moment: exactly one wins, the other is told the year is locked", async () => {
    const b = await small("Concurrent Two Keys");
    const results = await Promise.all([
      close(b, { key: `one-${uuid()}`.slice(0, 40) }),
      close(b, { key: `two-${uuid()}`.slice(0, 40) }),
    ]);
    expect(results.map(tokenOf).sort()).toEqual(["OK", "kg_fy_locked"]);
    expect(await flaggedCount(b.co)).toBe(1);
  });

  it("a change of the policy and a close at the same moment never mix the treatments", async () => {
    const b = await small("Race With Policy");
    const [c, p] = await Promise.all([
      close(b),
      setCompanyPolicy(b.user, b.co, { key: "year_end_treatment", value: "balance_forward" }),
    ]);
    const policy = got(await getCompanyPolicies(b.user, b.co), "policies").policies.yearEndTreatment;
    if (c.ok) {
      // the close went first: the change is refused, the company stays on close_to_reserves
      expect(tokenOf(p)).toBe("kg_policy_locked");
      expect(policy).toBe("close_to_reserves");
      expect(await flaggedCount(b.co)).toBe(1);
    } else {
      // the change went first: the close is refused because the treatment is no longer close_to_reserves
      expect(tokenOf(c)).toBe("kg_closing_not_enabled");
      expect(tokenOf(p)).toBe("OK");
      expect(policy).toBe("balance_forward");
      expect(await flaggedCount(b.co)).toBe(0);
    }
  });
});

describe("who may close a year: fy.manage AND vouchers.post (both re-checked in the database)", () => {
  const addRole = async (co: string, name: string, permissions: string[], user: VerifiedUser) => {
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

  it("a person without vouchers.post, one without fy.manage and an outsider are refused; the Owner succeeds", async () => {
    const b = await small("Permissions");
    const manager = await makeUser("manager");
    const poster = await makeUser("poster");
    const outsider = await makeUser("outsider");
    await addRole(
      b.co,
      "FY manager",
      ["company.view", "fy.view", "fy.manage", "accounts.view", "vouchers.view"],
      manager,
    );
    await addRole(
      b.co,
      "Poster",
      ["company.view", "fy.view", "accounts.view", "vouchers.view", "vouchers.post"],
      poster,
    );
    expect(tokenOf(await close(b, {}, manager))).toBe("kg_forbidden");
    expect(tokenOf(await close(b, {}, poster))).toBe("kg_forbidden");
    expect(tokenOf(await close(b, {}, outsider))).not.toBe("OK");
    expect(await flaggedCount(b.co)).toBe(0);
    expect(await yearStatus(b.fy1)).toBe("open");
    // the year-end view needs fy.manage + vouchers.view + accounts.view
    expect(await getYearEndView(poster, b.co, b.fy1)).toBeNull();
    expect(await getYearEndView(outsider, b.co, b.fy1)).toBeNull();
    expect(tokenOf(await close(b))).toBe("OK");
  });

  it("re-opening needs fy.unlock: the Admin role (fy.manage without fy.unlock) cannot, so the closing journal stays live", async () => {
    const b = await small("Unlock Permission");
    const admin = await makeUser("admin");
    await addRole(
      b.co,
      "No unlock",
      ["company.view", "fy.view", "fy.manage", "accounts.view", "vouchers.view", "vouchers.post"],
      admin,
    );
    const id = must(await close(b));
    expect(tokenOf(await setFinancialYearStatus(admin, b.co, b.fy1, "open", REASON))).toBe("kg_forbidden");
    expect(await yearStatus(b.fy1)).toBe("locked");
    expect(got(await getVoucher(b.user, b.co, id), "voucher").voucher.reversedBy).toBeNull();
  });
});

describe("a company from another tenant cannot be reached through ids", () => {
  it("a year or ledger id of another company is 'not found' and a hint of another company is refused", async () => {
    const mine = await small("Mine");
    const theirs = await small("Theirs");
    // another company's year id with my company hint
    expect(tokenOf(await close(mine, { yearId: theirs.fy1 }))).toBe("kg_not_found");
    expect(await getYearEndView(mine.user, mine.co, theirs.fy1)).toBeNull();
    // a stranger with someone's company id as the hint
    const stranger = await makeUser("stranger");
    expect(
      tokenOf(
        await closeYearToReserves(stranger, theirs.co, {
          yearId: theirs.fy1,
          reservesLedgerId: theirs.L["Reserves"],
          key: `k-${uuid()}`,
        }),
      ),
    ).not.toBe("OK");
    expect(await getCompanyPolicies(stranger, theirs.co)).toBeNull();
    expect(
      tokenOf(await setCompanyPolicy(stranger, theirs.co, { key: "gst_scope", value: "tax_invoice_plus_returns" })),
    ).not.toBe("OK");
    expect(await flaggedCount(theirs.co)).toBe(0);
    expect(await yearStatus(theirs.fy1)).toBe("open");
  });
});
