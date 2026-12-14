/**
 * Performance baseline harness (workstream J). NOT part of `pnpm test` (the file name does not end in `.test.ts`); it is run
 * by `node scripts/perf/run.mjs` through `scripts/perf/vitest.perf.config.ts`, against the SCRATCH database only.
 *
 * It calls the REAL application module functions (`src/modules/**`) as a verified Owner with a real-shaped signed token, over
 * the same Prisma client, connection pool, transaction boundary (`withTenant`, 20 s limit) and role (`app_runtime`, 15 s
 * statement timeout) the application uses. Every SQL statement a function sends is captured through Prisma's query event, so
 * the statements are exactly the application's, never a copy. For each operation it records:
 *   - the wall-clock time of the first call, then of up to PERF_RUNS further calls (p50 / p95 / min / max / mean);
 *   - how many statements the call sent and how long the database spent (Prisma's per-statement durations);
 *   - for every statement that took at least PERF_EXPLAIN_MIN_MS in the first call (and always the slowest two):
 *     EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) on a second connection with the same role and context: rows visited,
 *     sequential versus index scans, buffers, spills, JIT; plus the plan as text for the slow ones.
 * The `@/` alias points at a frozen copy of the committed code (scripts/perf/snapshot.mjs) when run.mjs made one.
 * Environment (all set by run.mjs): KHATA_DB_NAME (the scratch database), PERF_TARGETS (JSON file), PERF_OUT (result file),
 * PERF_RUNS, PERF_BUDGET_MS, PERF_EXPLAIN_MIN_MS, PERF_ONLY (comma separated target labels), PERF_OPS (comma separated op names),
 * PERF_SET (`core` = the headline operations only, `all`), PERF_TIMEOUT_EXPLAIN_MS (statement timeout of an EXPLAIN).
 * Nothing here writes business data: the only writes are the audit events that the audit export and the company export record
 * about themselves, in the scratch database.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { expect, it } from "vitest";
import { issueVerifiedUser, type VerifiedUser } from "@/lib/auth/verified-user.server";
import { disconnectPrismaForTests } from "@/lib/db/client.server";
import { resetServerEnvForTests } from "@/lib/env.server";
import { PrismaClient } from "@/generated/prisma/client";
import { exportAuditLog, getAuditPage, parseAuditFilters, parseAuditQuery } from "@/modules/audit";
import { exportCompany } from "@/modules/company-export";
import { getDashboard } from "@/modules/dashboard";
import { getGstReport, getGstWorkingPapers } from "@/modules/gst";
import { getAgeing, getInvoice, getInvoiceFormData, listInvoices } from "@/modules/invoices";
import { getPartiesView, getPartyView } from "@/modules/parties";
import {
  getBalanceSheet,
  getDayBook,
  getLedgerStatement,
  getProfitAndLoss,
  getReportFormData,
  getTrialBalance,
  getYearEndView,
} from "@/modules/reports";
import { getItemLedger, getStockSummary, listItems } from "@/modules/stock";
import { getVoucher, getVoucherFormData, getVoucherList } from "@/modules/vouchers";
import { localConnection, localUrl } from "../../scripts/db/lib.mjs";
import { mintToken, scratchName } from "../../scripts/perf/lib.mjs";
import { analysePlan, percentile, type PlanFacts } from "./plan";

interface Target {
  label: string;
  kind: "single" | "tenant";
  companyId: string;
  ownerId: string;
  lines: number;
  vouchers: number;
  auditRows: number;
  busiestLedger: { id: string; name: string; lines: number };
  busiestParty: { id: string; lines: number };
  busiestSupplier: { id: string; lines: number };
  busiestItem: { id: string; movements: number };
  salesVoucherId: string;
  receiptVoucherId: string;
  midAuditId: string;
  midYearId: string;
}

interface CapturedQuery {
  query: string;
  /** The bound parameters as JSON (dates as ISO strings). */
  params: string;
  /** From Prisma's query event; `null` while running, and for good when the statement failed (for example a time limit). */
  durationMs: number | null;
}

interface StatementFacts {
  /** The first 160 characters of the SQL, whitespace collapsed. */
  sql: string;
  durationMs: number;
  repeatedTimes: number;
  plan?: PlanFacts;
  planText?: string;
  explainError?: string;
}

interface OpResult {
  op: string;
  target: string;
  /** Wall-clock ms: first call, then the runs. */
  firstMs: number | null;
  runs: number;
  p50: number | null;
  p95: number | null;
  min: number | null;
  max: number | null;
  mean: number | null;
  statements: number;
  dbMs: number;
  maxRepeat: number;
  rssDeltaMb: number;
  error: string | null;
  slow: StatementFacts[];
}

const RUNS = Number.parseInt(process.env.PERF_RUNS ?? "20", 10);
const BUDGET_MS = Number.parseInt(process.env.PERF_BUDGET_MS ?? "60000", 10);
const EXPLAIN_MIN_MS = Number.parseInt(process.env.PERF_EXPLAIN_MIN_MS ?? "25", 10);
const TEXT_PLAN_MIN_MS = Number.parseInt(process.env.PERF_TEXT_PLAN_MIN_MS ?? "300", 10);
const SET = process.env.PERF_SET ?? "all";
const EXPLAIN_TIMEOUT_MS = Number.parseInt(process.env.PERF_TIMEOUT_EXPLAIN_MS ?? "120000", 10);
const only = (process.env.PERF_ONLY ?? "").split(",").filter(Boolean);
const onlyOps = (process.env.PERF_OPS ?? "").split(",").filter(Boolean);

const events: CapturedQuery[] = [];
const ms = (e: CapturedQuery): number => e.durationMs ?? 0;
const INFRASTRUCTURE = /set_config\(|app\.is_member\(|FROM app\.memberships m JOIN app\.roles r|record_audit_event/;

const now = (): number => performance.now();
const mb = (bytes: number): number => Math.round((bytes / 1024 / 1024) * 10) / 10;

function userFor(t: Target): VerifiedUser {
  // A long-lived token (6 h): the whole run can take longer than the default hour.
  return issueVerifiedUser({
    id: t.ownerId,
    email: `owner-${t.label.toLowerCase()}@example.test`,
    emailConfirmed: true,
    accessToken: mintToken(t.ownerId, 6 * 3600),
  });
}

/** Run the statement with its recorded parameters inside a rolled-back transaction with the application's context. */
async function explain(
  client: pg.Client,
  t: Target,
  q: CapturedQuery,
  mode: "json" | "text",
): Promise<{ json?: unknown; text?: string }> {
  await client.query("BEGIN");
  try {
    await client.query(`SET LOCAL statement_timeout = ${EXPLAIN_TIMEOUT_MS}`);
    await client.query(
      "SELECT set_config('app.user_id', $1, true), set_config('app.company_id', $2, true), set_config('app.jwt', $3, true)",
      [t.ownerId, t.companyId, mintToken(t.ownerId, 3600)],
    );
    const params = JSON.parse(q.params) as unknown[];
    if (mode === "json") {
      const r = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${q.query}`, params);
      const cell = (r.rows[0] as Record<string, unknown>)["QUERY PLAN"];
      return { json: typeof cell === "string" ? JSON.parse(cell) : cell };
    }
    const r = await client.query(`EXPLAIN (ANALYZE, BUFFERS) ${q.query}`, params);
    return { text: r.rows.map((row: Record<string, string>) => row["QUERY PLAN"]).join("\n") };
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
  }
}

async function runOp(op: string, t: Target, fn: () => Promise<unknown>, explainClient: pg.Client): Promise<OpResult> {
  const result: OpResult = {
    op,
    target: t.label,
    firstMs: null,
    runs: 0,
    p50: null,
    p95: null,
    min: null,
    max: null,
    mean: null,
    statements: 0,
    dbMs: 0,
    maxRepeat: 0,
    rssDeltaMb: 0,
    error: null,
    slow: [],
  };
  const rssBefore = process.memoryUsage().rss;
  let rssPeak = rssBefore;
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

  // First call: the one whose statements are analysed.
  const from = events.length;
  const t0 = now();
  try {
    await fn();
  } catch (error) {
    result.firstMs = now() - t0;
    result.error = String((error as Error).message ?? error)
      .replace(/\s+/g, " ")
      .slice(0, 200);
  }
  if (result.firstMs === null) result.firstMs = now() - t0;
  await settle();
  rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
  const first = events.slice(from);
  result.statements = first.length;
  result.dbMs = first.reduce((n, e) => n + ms(e), 0);
  const counts = new Map<string, number>();
  for (const e of first) counts.set(e.query, (counts.get(e.query) ?? 0) + 1);
  result.maxRepeat = Math.max(0, ...counts.values());

  // Timed runs (skipped when the first call failed). A slow operation is repeated fewer times (time budget).
  if (!result.error) {
    const n = result.firstMs > 3000 ? Math.max(3, Math.min(RUNS, Math.floor(BUDGET_MS / result.firstMs))) : RUNS;
    const samples: number[] = [];
    for (let i = 0; i < n; i++) {
      const s = now();
      try {
        await fn();
      } catch (error) {
        result.error = `run ${i + 1}: ${String((error as Error).message ?? error)
          .replace(/\s+/g, " ")
          .slice(0, 160)}`;
        break;
      }
      samples.push(now() - s);
      rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
    }
    result.runs = samples.length;
    if (samples.length > 0) {
      result.p50 = percentile(samples, 50);
      result.p95 = percentile(samples, 95);
      result.min = Math.min(...samples);
      result.max = Math.max(...samples);
      result.mean = samples.reduce((a, b) => a + b, 0) / samples.length;
    }
  }
  result.rssDeltaMb = mb(rssPeak - rssBefore);

  // Plans: every statement of the first call that took at least EXPLAIN_MIN_MS, and always the slowest two.
  const distinct = new Map<string, CapturedQuery & { times: number }>();
  for (const e of first) {
    const seen = distinct.get(e.query);
    if (!seen || ms(e) > ms(seen)) distinct.set(e.query, { ...e, times: (seen?.times ?? 0) + 1 });
    else seen.times += 1;
  }
  const ranked = [...distinct.values()].filter((q) => !INFRASTRUCTURE.test(q.query)).sort((a, b) => ms(b) - ms(a));
  // An operation that was cut off by a time limit has no reliable per-statement durations: explain only the slowest statement.
  const timedOut = result.error !== null && /timeout|canceling statement|expired/i.test(result.error);
  const stuck = first.filter((e) => e.durationMs === null && !INFRASTRUCTURE.test(e.query)).slice(-1);
  const chosen = timedOut
    ? stuck.map((e) => ({ ...e, times: 1 }))
    : ranked.filter((q, i) => i < 2 || ms(q) >= EXPLAIN_MIN_MS).slice(0, 6);
  for (const q of chosen) {
    if (ms(q) < 5 && result.statements > 3 && !timedOut) continue; // not worth a plan
    const facts: StatementFacts = {
      sql: q.query.replace(/\s+/g, " ").trim().slice(0, 160),
      durationMs: q.durationMs ?? -1,
      repeatedTimes: q.times,
    };
    try {
      const j = await explain(explainClient, t, q, "json");
      facts.plan = analysePlan(j.json);
      if (ms(q) >= TEXT_PLAN_MIN_MS && !timedOut)
        facts.planText = (await explain(explainClient, t, q, "text")).text ?? "";
    } catch (error) {
      facts.explainError = String((error as Error).message ?? error)
        .replace(/\s+/g, " ")
        .slice(0, 160);
    }
    result.slow.push(facts);
  }
  return result;
}

const period = (from: string, to: string) => ({ from, to });
const FY_2526 = period("2025-04-01", "2026-03-31");
const ALL = period("2024-04-01", "2027-03-31");
const AS_ON_END = "2027-03-31";
/** The audit rows carry the real seeding time: a window of the days around today (India time is within a day of UTC). */
const dayOffset = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

type Op = { name: string; run: (t: Target, u: VerifiedUser) => Promise<unknown>; heavy?: boolean };

/** The headline operations (PERF_SET=core): what a person meets in the first minutes of using the product. */
const CORE = new Set([
  "dashboard",
  "trial_balance_year",
  "profit_loss_year",
  "balance_sheet_as_on",
  "day_book_month",
  "ledger_statement_busiest_year",
  "party_statement_busiest_year",
  "parties_list_with_balances",
  "ageing_receivables",
  "voucher_list_first",
  "voucher_list_filtered",
  "invoice_list_first",
  "stock_summary",
  "item_ledger_busiest",
  "gst_report_year",
  "audit_page_first",
  "company_export_zip",
]);

/** Every operation; `heavy` = the whole-company reads that are repeated only a few times. */
const OPS: Op[] = [
  { name: "dashboard", run: (t, u) => getDashboard(u, t.companyId, new Date("2026-12-09T06:00:00Z")) },
  { name: "report_form_data", run: (t, u) => getReportFormData(u, t.companyId) },
  { name: "trial_balance_year", run: (t, u) => getTrialBalance(u, t.companyId, FY_2526) },
  { name: "trial_balance_as_on", run: (t, u) => getTrialBalance(u, t.companyId, { asOn: AS_ON_END }) },
  { name: "profit_loss_year", run: (t, u) => getProfitAndLoss(u, t.companyId, FY_2526) },
  { name: "balance_sheet_as_on", run: (t, u) => getBalanceSheet(u, t.companyId, { asOn: AS_ON_END }) },
  { name: "year_end_view", run: (t, u) => getYearEndView(u, t.companyId, t.midYearId) },
  { name: "day_book_month", run: (t, u) => getDayBook(u, t.companyId, period("2025-10-01", "2025-10-31")) },
  { name: "day_book_year_page", run: (t, u) => getDayBook(u, t.companyId, FY_2526) },
  {
    name: "day_book_year_export",
    heavy: true,
    run: (t, u) => getDayBook(u, t.companyId, FY_2526, { forExport: true }),
  },
  {
    name: "ledger_statement_busiest_year",
    run: (t, u) => getLedgerStatement(u, t.companyId, { ledgerId: t.busiestLedger.id, ...FY_2526 }),
  },
  {
    name: "ledger_statement_busiest_export",
    heavy: true,
    run: (t, u) => getLedgerStatement(u, t.companyId, { ledgerId: t.busiestLedger.id, ...ALL }, { forExport: true }),
  },
  {
    name: "party_statement_busiest_year",
    run: (t, u) => getLedgerStatement(u, t.companyId, { ledgerId: t.busiestParty.id, ...FY_2526 }),
  },
  { name: "party_view_busiest", run: (t, u) => getPartyView(u, t.companyId, t.busiestParty.id) },
  { name: "parties_list_with_balances", run: (t, u) => getPartiesView(u, t.companyId) },
  { name: "ageing_receivables", run: (t, u) => getAgeing(u, t.companyId, { kind: "sales", asOf: AS_ON_END }) },
  { name: "ageing_payables", run: (t, u) => getAgeing(u, t.companyId, { kind: "purchase", asOf: AS_ON_END }) },
  { name: "voucher_list_first", run: (t, u) => getVoucherList(u, t.companyId, {}) },
  { name: "voucher_list_deep", run: (t, u) => getVoucherList(u, t.companyId, { page: 100000 }) },
  {
    name: "voucher_list_filtered",
    run: (t, u) =>
      getVoucherList(u, t.companyId, { type: "receipt", status: "posted", from: "2025-04-01", to: "2025-09-30" }),
  },
  { name: "voucher_list_search_text", run: (t, u) => getVoucherList(u, t.companyId, { q: "rent" }) },
  { name: "voucher_list_sort_amount", run: (t, u) => getVoucherList(u, t.companyId, { sort: "amount", dir: "desc" }) },
  { name: "voucher_form_data", run: (t, u) => getVoucherFormData(u, t.companyId) },
  { name: "voucher_detail", run: (t, u) => getVoucher(u, t.companyId, t.receiptVoucherId) },
  { name: "invoice_list_first", run: (t, u) => listInvoices(u, t.companyId, {}) },
  { name: "invoice_list_filtered_party", run: (t, u) => listInvoices(u, t.companyId, { party: t.busiestParty.id }) },
  { name: "invoice_list_deep", run: (t, u) => listInvoices(u, t.companyId, { page: 100000 }) },
  { name: "invoice_detail", run: (t, u) => getInvoice(u, t.companyId, t.salesVoucherId) },
  { name: "invoice_form_data_sales", run: (t, u) => getInvoiceFormData(u, t.companyId, "sales") },
  { name: "items_list", run: (t, u) => listItems(u, t.companyId) },
  { name: "stock_summary", run: (t, u) => getStockSummary(u, t.companyId, AS_ON_END) },
  { name: "item_ledger_busiest", run: (t, u) => getItemLedger(u, t.companyId, t.busiestItem.id) },
  {
    name: "item_ledger_busiest_export",
    heavy: true,
    run: (t, u) => getItemLedger(u, t.companyId, t.busiestItem.id, { forExport: true }),
  },
  { name: "gst_report_year", run: (t, u) => getGstReport(u, t.companyId, FY_2526) },
  { name: "gst_report_quarter", run: (t, u) => getGstReport(u, t.companyId, period("2025-07-01", "2025-09-30")) },
  { name: "gst_working_papers_year", heavy: true, run: (t, u) => getGstWorkingPapers(u, t.companyId, FY_2526) },
  { name: "audit_page_first", run: (t, u) => getAuditPage(u, t.companyId, parseAuditQuery({})) },
  { name: "audit_page_deep", run: (t, u) => getAuditPage(u, t.companyId, parseAuditQuery({ cursor: t.midAuditId })) },
  {
    name: "audit_page_filtered",
    run: (t, u) =>
      getAuditPage(
        u,
        t.companyId,
        parseAuditQuery({ entity: "vouchers", action: "update", from: dayOffset(-3), to: dayOffset(1) }),
      ),
  },
  { name: "audit_export_all", heavy: true, run: (t, u) => exportAuditLog(u, t.companyId, parseAuditFilters({})) },
  { name: "company_export_zip", heavy: true, run: (t, u) => exportCompany(u, t.companyId) },
];

it(
  "measures the application's own read operations against the scratch database",
  async () => {
    const targets = JSON.parse(readFileSync(process.env.PERF_TARGETS ?? "", "utf8")) as Target[];
    const outFile = process.env.PERF_OUT ?? "";
    // Safety: this process may only ever talk to the scratch database.
    const url = localUrl("app_runtime");
    expect(new URL(url).pathname).toBe(`/${scratchName()}`);
    expect(process.env.KHATA_DB_NAME).toBe(scratchName());

    // The application's own database layer, but with query logging switched on (the settings are otherwise identical:
    // role app_runtime, pool of 10, the same transaction options inside withTenant).
    process.env.DATABASE_URL = url;
    process.env.AUTH_API_URL = "http://127.0.0.1:54321";
    (process.env as Record<string, string>).NODE_ENV = "test";
    resetServerEnvForTests();
    // Statements are captured when they START (the adapter asks for a statement name first; none is given, so nothing else
    // changes) and completed by Prisma's query event, so a statement that FAILS (a time limit) is still known.
    const adapter = new PrismaPg(
      { connectionString: url, max: 10, idleTimeoutMillis: 30_000 },
      {
        statementNameGenerator: (q: { sql: string; args: unknown[] }) => {
          events.push({
            query: q.sql,
            params: JSON.stringify(q.args, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
            durationMs: null,
          });
          return undefined as unknown as string;
        },
      },
    );
    const prisma = new PrismaClient({ adapter, log: [{ emit: "event", level: "query" }] });
    prisma.$on("query", (e) => {
      // The newest still-open statement with this text (statements of one operation run one after another).
      for (let i = events.length - 1; i >= 0; i--) {
        const x = events[i];
        if (x && x.durationMs === null && x.query === e.query) {
          x.durationMs = Number(e.duration);
          break;
        }
      }
    });
    (globalThis as unknown as { __khataPrisma?: unknown }).__khataPrisma = prisma;

    const explainClient = new pg.Client({
      ...localConnection("app_runtime"),
      database: scratchName(),
      application_name: "khata-perf-explain",
    });
    await explainClient.connect();
    const info = await explainClient.query("SELECT current_database() AS db, version() AS v");
    expect(info.rows[0].db).toBe(scratchName());

    const results: OpResult[] = [];
    const startedAt = new Date().toISOString();
    try {
      for (const t of targets) {
        if (only.length > 0 && !only.includes(t.label)) continue;
        const user = userFor(t);
        // One throw-away call so the pool, the prepared statements and the JIT compilation of the module code are warm; it is
        // not reported. (The first call of every operation IS reported as `firstMs`: warm connection, not a cold cache.)
        await getDashboard(user, t.companyId).catch(() => undefined);
        for (const op of OPS) {
          if (onlyOps.length > 0 && !onlyOps.includes(op.name)) continue;
          if (SET === "core" && !CORE.has(op.name)) continue;
          const r = await runOp(op.name, t, () => op.run(t, user), explainClient);
          results.push(r);
          const fmt = (v: number | null) => (v === null ? "-" : v.toFixed(v < 100 ? 1 : 0));
          console.log(
            `${t.label.padEnd(5)} ${op.name.padEnd(34)} first ${fmt(r.firstMs).padStart(7)} ms  p50 ${fmt(r.p50).padStart(7)}  p95 ${fmt(r.p95).padStart(7)}  n=${r.runs}  stmts ${r.statements}${r.error ? `  ERROR ${r.error.slice(0, 90)}` : ""}`,
          );
          writeFileSync(
            outFile,
            JSON.stringify({ startedAt, database: scratchName(), server: info.rows[0].v, targets, results }, null, 1),
          );
        }
      }
    } finally {
      await explainClient.end().catch(() => undefined);
      await disconnectPrismaForTests();
    }
    expect(results.length).toBeGreaterThan(0);
  },
  6 * 3600 * 1000,
);
