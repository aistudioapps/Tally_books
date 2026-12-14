#!/usr/bin/env node
/**
 * Measures the EXPECTED EFFECT of the query and index recommendations in docs/performance-baseline.md, on its own scratch
 * database (`khata_perf_fix`, dropped at the end, also after a failure). Nothing here changes the application or the shared
 * database: the candidate SQL is plain text in this file and the candidate indexes are created in the scratch database only.
 *
 *   node scripts/perf/validate-fixes.mjs [--lines 50000] [--keep] [--out dir]
 *
 * Every case runs the application's current statement ("as shipped") and the proposed one on the same data, as `app_runtime`
 * with the same transaction context the application sets, median of 5 runs plus one EXPLAIN (ANALYZE, BUFFERS). The cases run
 * twice: with the policies as shipped, and after the policy rewrite of whatif.mjs, so the effect of each fix is visible on
 * its own and on top of the policy fix.
 */
process.env.PERF_DB_NAME ??= "khata_perf_fix";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const { DEFAULT_OUT_DIR, connectScratch, dropScratch, mintToken, scratchName } = await import("./lib.mjs");
const { provision } = await import("./provision.mjs");
const { seedCompany } = await import("./seed.mjs");
const { makeSnapshot, removeSnapshot } = await import("./snapshot.mjs");
const { applyInitPlanPolicies } = await import("./whatif.mjs");

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};
const lines = Number.parseInt(opt("lines", "50000"), 10);
const tenantCount = Number.parseInt(opt("tenants", "6"), 10); // small companies of 5,000 lines next to the big one (0 = none)
const outDir = path.resolve(opt("out", DEFAULT_OUT_DIR));
mkdirSync(outDir, { recursive: true });
const log = (m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);

const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

/** One statement in a rolled-back transaction with the application's context. */
async function inContext(client, target, work) {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL statement_timeout = 120000");
    await client.query(
      "SELECT set_config('app.user_id', $1, true), set_config('app.company_id', $2, true), set_config('app.jwt', $3, true)",
      [target.ownerId, target.companyId, mintToken(target.ownerId, 3600)],
    );
    return await work();
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
  }
}

function summarise(json) {
  const root = (Array.isArray(json) ? json[0] : json) ?? {};
  const facts = { executionMs: root["Execution Time"], planningMs: root["Planning Time"], scans: [] };
  const walk = (n) => {
    if (/Scan/.test(n["Node Type"])) {
      facts.scans.push(
        `${n["Node Type"]} ${n["Relation Name"] ?? ""}${n["Index Name"] ? ` using ${n["Index Name"]}` : ""}: rows ${n["Actual Rows"]} x loops ${n["Actual Loops"]}`,
      );
    }
    for (const c of n.Plans ?? []) walk(c);
  };
  if (root.Plan) {
    walk(root.Plan);
    facts.sharedHit = root.Plan["Shared Hit Blocks"];
    facts.sharedRead = root.Plan["Shared Read Blocks"];
  }
  return facts;
}

async function measure(client, target, sql, params, runs = 5) {
  const times = [];
  let rows = 0;
  let firstRows = [];
  for (let i = 0; i < runs; i++) {
    await inContext(client, target, async () => {
      const t0 = performance.now();
      const result = await client.query(sql, params);
      times.push(performance.now() - t0);
      rows = result.rowCount;
      // the first two rows, to compare what the proposed statement returns with what the application's returns
      firstRows = result.rows.slice(0, 2).map((r) => JSON.stringify(r).slice(0, 200));
    });
    if (i === 0 && times[0] > 3000) runs = 3; // a slow statement: fewer repeats
  }
  const explain = await inContext(client, target, async () => {
    const r = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
    const cell = r.rows[0]["QUERY PLAN"];
    return summarise(typeof cell === "string" ? JSON.parse(cell) : cell);
  });
  return {
    medianMs: median(times),
    minMs: Math.min(...times),
    maxMs: Math.max(...times),
    rows,
    firstRows,
    plan: explain,
  };
}

// ---- the cases ---------------------------------------------------------------------------------------------------------------
const TB_PARAMS = ["2025-04-01", "2026-03-31"];
const TB_BEFORE = `
  SELECT lg.id::text AS "ledgerId", lg.name, lg.code, lg.group_id::text AS "groupId", lg.is_active AS "isActive",
         coalesce(sum(CASE WHEN v.voucher_date < $1::date THEN l.debit::numeric - l.credit::numeric END), 0)::numeric(18,2)::text AS opening,
         coalesce(sum(CASE WHEN v.voucher_date >= $1::date THEN l.debit::numeric END), 0)::numeric(18,2)::text AS debit,
         coalesce(sum(CASE WHEN v.voucher_date >= $1::date THEN l.credit::numeric END), 0)::numeric(18,2)::text AS credit,
         (count(*) FILTER (WHERE v.voucher_date >= $1::date))::int AS "lineCount",
         coalesce(sum(CASE WHEN v.voucher_date < y.fy_start THEN l.debit::numeric - l.credit::numeric END), 0)::numeric(18,2)::text AS "earlierYears"
    FROM app.voucher_lines l
    JOIN app.vouchers v ON v.company_id = l.company_id AND v.id = l.voucher_id
    JOIN app.ledgers lg ON lg.company_id = l.company_id AND lg.id = l.ledger_id
    CROSS JOIN (SELECT max(fy.start_date) AS fy_start FROM app.financial_years fy
                 WHERE fy.company_id = app.current_company_id() AND fy.start_date <= $1::date) y
   WHERE l.company_id = app.current_company_id() AND v.status = 'posted' AND v.voucher_date <= $2::date
   GROUP BY lg.id, lg.name, lg.code, lg.group_id, lg.is_active`;

const ACTIVITY_BEFORE = `
  SELECT id::text AS id, to_char(occurred_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') AS at, source, action, entity_type
    FROM app.audit_log WHERE entity_type <> 'voucher_lines' ORDER BY id DESC LIMIT 8`;
const ACTIVITY_AFTER = `
  SELECT a.id::text AS id, to_char(a.occurred_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') AS at, a.source, a.action, a.entity_type
    FROM app.audit_log a WHERE a.company_id = app.current_company_id() AND a.entity_type <> 'voucher_lines' ORDER BY a.id DESC LIMIT 8`;

const MONEY_PARTIES_BEFORE = `
  SELECT t.ledger_id::text AS id, l.name, abs(t.net)::numeric(18,2)::text AS amount,
         CASE WHEN t.net > 0 THEN 'debit' WHEN t.net < 0 THEN 'credit' ELSE 'zero' END AS side
    FROM (SELECT vl.ledger_id, sum(vl.debit) - sum(vl.credit) AS net
            FROM app.voucher_lines vl JOIN app.vouchers v ON v.company_id = vl.company_id AND v.id = vl.voucher_id
           WHERE vl.company_id = app.current_company_id() AND v.status = 'posted' GROUP BY vl.ledger_id) t
    JOIN app.ledgers l ON l.company_id = app.current_company_id() AND l.id = t.ledger_id
   WHERE l.party_kind IS NOT NULL AND t.net <> 0
   ORDER BY abs(t.net) DESC, lower(l.name), l.id`;

const VOUCHER_LIST_BEFORE = `
  WITH picked AS (
    SELECT v.id, v.voucher_type, v.status, v.number, v.voucher_date, v.created_at, v.narration, v.replaces_voucher_id, v.is_year_end_closing,
           coalesce((SELECT sum(l.debit) FROM app.voucher_lines l WHERE l.company_id = v.company_id AND l.voucher_id = v.id
                       AND (l.line_kind IN ('normal', 'tax') OR v.voucher_type = 'stock_adjustment')), 0.00) AS total
      FROM app.vouchers v WHERE v.company_id = app.current_company_id() AND v.status IN ('draft', 'posted', 'discarded')
  ), ranked AS (
    SELECT p.*, row_number() OVER (ORDER BY p.voucher_date DESC, p.created_at DESC, p.id DESC) AS ord FROM picked p
  )
  SELECT o.id::text AS id, o.voucher_type AS type, o.status, o.number, o.voucher_date::text AS date, o.narration, o.total::numeric(18,2)::text AS total
    FROM (SELECT r.* FROM ranked r WHERE r.ord > $1::int AND r.ord <= $2::int) o ORDER BY o.ord`;
const VOUCHER_LIST_AFTER = `
  WITH page AS (
    SELECT v.id, v.voucher_type, v.status, v.number, v.voucher_date, v.created_at, v.narration
      FROM app.vouchers v WHERE v.company_id = app.current_company_id() AND v.status IN ('draft', 'posted', 'discarded')
     ORDER BY v.voucher_date DESC, v.created_at DESC, v.id DESC OFFSET $1::int LIMIT ($2::int - $1::int)
  )
  SELECT p.id::text AS id, p.voucher_type AS type, p.status, p.number, p.voucher_date::text AS date, p.narration,
         coalesce((SELECT sum(l.debit) FROM app.voucher_lines l WHERE l.company_id = app.current_company_id() AND l.voucher_id = p.id
                     AND (l.line_kind IN ('normal', 'tax') OR p.voucher_type = 'stock_adjustment')), 0.00)::numeric(18,2)::text AS total
    FROM page p ORDER BY p.voucher_date DESC, p.created_at DESC, p.id DESC`;

const ACTORS_BEFORE = `
  SELECT a.actor_user_id::text AS id,
         (array_agg(a.actor_name ORDER BY a.id DESC) FILTER (WHERE a.actor_name IS NOT NULL))[1] AS snapshot,
         max(u.full_name) AS live
    FROM app.audit_log a LEFT JOIN app.users u ON u.id = a.actor_user_id
   WHERE a.company_id = app.current_company_id() AND a.actor_user_id IS NOT NULL
   GROUP BY a.actor_user_id LIMIT 200`;
/** A "loose index scan": one index probe per distinct actor instead of reading every audit row of the company. */
const ACTORS_AFTER = `
  WITH RECURSIVE actors AS (
    (SELECT a.actor_user_id FROM app.audit_log a
      WHERE a.company_id = app.current_company_id() AND a.actor_user_id IS NOT NULL ORDER BY a.actor_user_id LIMIT 1)
    UNION ALL
    SELECT (SELECT a.actor_user_id FROM app.audit_log a
             WHERE a.company_id = app.current_company_id() AND a.actor_user_id > s.actor_user_id ORDER BY a.actor_user_id LIMIT 1)
      FROM actors s WHERE s.actor_user_id IS NOT NULL
  )
  SELECT s.actor_user_id::text AS id,
         (SELECT a.actor_name FROM app.audit_log a WHERE a.company_id = app.current_company_id()
             AND a.actor_user_id = s.actor_user_id AND a.actor_name IS NOT NULL ORDER BY a.id DESC LIMIT 1) AS snapshot,
         (SELECT u.full_name FROM app.users u WHERE u.id = s.actor_user_id) AS live
    FROM actors s WHERE s.actor_user_id IS NOT NULL LIMIT 200`;

/** The application's ledger statement (src/modules/reports/index.ts, getLedgerStatement), $1 = from, $2 = to, $3 = ledger, $4 = nominal. */
const LEDGER_STATEMENT = (materialized) => `
  WITH yr AS (
    SELECT max(fy.start_date) AS fy_start FROM app.financial_years fy
     WHERE fy.company_id = app.current_company_id() AND fy.start_date <= $1::date
  ), opening AS ${materialized ? "MATERIALIZED " : ""}(
    SELECT coalesce(sum(l.debit::numeric - l.credit::numeric), 0) AS net
      FROM app.voucher_lines l
      JOIN app.vouchers v ON v.company_id = l.company_id AND v.id = l.voucher_id
      CROSS JOIN yr
     WHERE l.company_id = app.current_company_id() AND l.ledger_id = $3::uuid
       AND v.status = 'posted' AND v.voucher_date < $1::date
       AND (NOT $4::boolean OR yr.fy_start IS NULL OR v.voucher_date >= yr.fy_start)
  ), lines AS (
    SELECT v.id AS voucher_id, v.voucher_date, v.voucher_type, v.number, v.narration AS voucher_narration,
           v.is_year_end_closing, l.line_no, l.narration AS line_narration, l.debit::numeric AS debit, l.credit::numeric AS credit
      FROM app.voucher_lines l
      JOIN app.vouchers v ON v.company_id = l.company_id AND v.id = l.voucher_id
     WHERE l.company_id = app.current_company_id() AND l.ledger_id = $3::uuid
       AND v.status = 'posted' AND v.voucher_date BETWEEN $1::date AND $2::date
  )
  SELECT x.voucher_id::text AS "voucherId", x.voucher_date::text AS "voucherDate", x.voucher_type AS "voucherType",
         x.number, x.debit::numeric(18,2)::text AS debit, x.credit::numeric(18,2)::text AS credit,
         (o.net + sum(x.debit - x.credit) OVER (
            ORDER BY x.voucher_date, x.voucher_type, length(x.number), x.number, x.voucher_id, x.line_no
            ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW))::numeric(18,2)::text AS balance
    FROM lines x CROSS JOIN opening o
   ORDER BY x.voucher_date, x.voucher_type, length(x.number), x.number, x.voucher_id, x.line_no
   LIMIT 5000`;

const COVER_DDL = [
  `CREATE INDEX voucher_lines_company_voucher_cover_idx ON app.voucher_lines (company_id, voucher_id) INCLUDE (ledger_id, debit, credit)`,
  `CREATE INDEX vouchers_company_posted_cover_idx ON app.vouchers (company_id, id) INCLUDE (voucher_date) WHERE status = 'posted'`,
];

const VOUCHER_LIST_INDEX = `CREATE INDEX vouchers_company_date_created_idx ON app.vouchers (company_id, voucher_date DESC, created_at DESC, id DESC)`;

const CASES = [
  {
    id: "dashboard-activity",
    title: "Dashboard recent activity: ORDER BY resolves to the text alias `id`",
    before: { sql: ACTIVITY_BEFORE, params: [] },
    after: { sql: ACTIVITY_AFTER, params: [] },
    ddl: [],
  },
  {
    id: "ledger-statement-tenant",
    title:
      "Ledger statement of a small company's busiest ledger, next to larger companies in the same tables: the 'opening' CTE read once (MATERIALIZED)",
    target: "tenant",
    before: { sql: LEDGER_STATEMENT(false), params: ["2025-04-01", "2026-03-31", "{{ledger}}", true] },
    after: { sql: LEDGER_STATEMENT(true), params: ["2025-04-01", "2026-03-31", "{{ledger}}", true] },
    ddl: [],
  },
  {
    id: "ledger-statement-tenant-statistics",
    title:
      "The same statement as shipped, with multi-column statistics on voucher_lines (company_id, ledger_id) so that the planner knows a hot ledger is hot",
    target: "tenant",
    before: { sql: LEDGER_STATEMENT(false), params: ["2025-04-01", "2026-03-31", "{{ledger}}", true] },
    after: { sql: LEDGER_STATEMENT(false), params: ["2025-04-01", "2026-03-31", "{{ledger}}", true] },
    ddl: [
      `CREATE STATISTICS app.voucher_lines_company_ledger_stx (ndistinct, dependencies, mcv) ON company_id, ledger_id FROM app.voucher_lines`,
    ],
  },
  {
    id: "audit-actors",
    title: "Audit viewer, the 'Who' list: loose index scan over (company, actor) instead of reading every audit row",
    before: { sql: ACTORS_BEFORE, params: [] },
    after: { sql: ACTORS_AFTER, params: [] },
    ddl: [
      `CREATE INDEX audit_log_company_actor_idx ON app.audit_log (company_id, actor_user_id, id DESC) WHERE actor_user_id IS NOT NULL`,
    ],
  },
  {
    id: "voucher-list-first-page",
    title: "Voucher list, first page of 25, default sort: totals only for the page, ordered index",
    before: { sql: VOUCHER_LIST_BEFORE, params: [0, 25] },
    after: { sql: VOUCHER_LIST_AFTER, params: [0, 25] },
    ddl: [VOUCHER_LIST_INDEX],
  },
  {
    id: "voucher-list-deep-page",
    title: "Voucher list, page 40 (offset 975)",
    before: { sql: VOUCHER_LIST_BEFORE, params: [975, 1000] },
    after: { sql: VOUCHER_LIST_AFTER, params: [975, 1000] },
    ddl: [VOUCHER_LIST_INDEX],
  },
  {
    id: "trial-balance-sums",
    title:
      "Trial Balance per-ledger sums: covering indexes (index-only reads of the lines and of the voucher date and status)",
    before: { sql: TB_BEFORE, params: TB_PARAMS },
    after: { sql: TB_BEFORE, params: TB_PARAMS },
    ddl: COVER_DDL,
  },
  {
    id: "party-balances",
    title: "Party and ledger balances (dashboard, parties list): the same covering indexes",
    before: { sql: MONEY_PARTIES_BEFORE, params: [] },
    after: { sql: MONEY_PARTIES_BEFORE, params: [] },
    ddl: COVER_DDL,
  },
];

/** The DROP that undoes one DDL of a case (index or statistics object), so that the "before" is measured without it. */
function dropFor(ddl) {
  const m = /CREATE (INDEX|STATISTICS) (?:app\.)?(\w+)/.exec(ddl);
  if (!m) throw new Error(`unsupported DDL in a case: ${ddl}`);
  return `DROP ${m[1]} IF EXISTS app.${m[2]}`;
}

/** A case may name its target ("tenant": the busiest ledger of the first small company); `{{ledger}}` in the parameters is replaced. */
const bind = (params, target) => params.map((p) => (p === "{{ledger}}" ? target.ledgerId : p));

async function main() {
  const t0 = Date.now();
  const snapshot = makeSnapshot();
  log(`code under test: committed ${snapshot.commit.slice(0, 7)}; scratch database ${scratchName()}`);
  await provision({ replace: true, snapshotDir: snapshot.dir });
  log(`seeding one company of ${lines} voucher lines ...`);
  const seed = await seedCompany({
    label: "FIX",
    targetLines: lines,
    seed: 4242,
    ledgers: 200,
    parties: 2000,
    items: 500,
    log,
  });
  // Small companies next to the big one, as in the real multi-tenant layout (the planner's estimates for one company depend
  // on the statistics of ALL companies in the same table: see the ledger-statement cases).
  const tenants = [];
  for (let i = 0; i < tenantCount; i += 3) {
    log(`seeding small companies ${i + 1} to ${Math.min(tenantCount, i + 3)} of ${tenantCount} (5,000 lines each) ...`);
    const batch = await Promise.all(
      Array.from({ length: Math.min(3, tenantCount - i) }, (_, k) =>
        seedCompany({
          label: `TEN${i + k + 1}`,
          targetLines: 5000,
          seed: 5000 + i + k,
          ledgers: 80,
          parties: 300,
          items: 100,
          log: () => undefined,
        }),
      ),
    );
    tenants.push(...batch);
  }
  const admin = await connectScratch("supabase_admin");
  await admin.query("VACUUM (ANALYZE)");
  const owner = await connectScratch("app_owner");
  const runtime = await connectScratch("app_runtime", "khata-perf-fix");
  const targets = { main: { companyId: seed.companyId, ownerId: seed.ownerId } };
  if (tenants[0]) {
    const { rows } = await admin.query(
      `SELECT ledger_id::text AS id, count(*)::int AS lines FROM app.voucher_lines WHERE company_id = $1
        GROUP BY ledger_id ORDER BY count(*) DESC LIMIT 1`,
      [tenants[0].companyId],
    );
    targets.tenant = { companyId: tenants[0].companyId, ownerId: tenants[0].ownerId, ledgerId: rows[0].id };
    log(`tenant target: busiest ledger has ${rows[0].lines} lines`);
  }
  const results = { lines: seed.stats.lines, tenants: tenants.length, phases: [] };
  try {
    for (const phase of ["policies as shipped", "policies rewritten (what-if)"]) {
      if (phase.startsWith("policies rewritten")) {
        await applyInitPlanPolicies();
        // the indexes of the earlier phase stay; the "before" statement is measured again on the same data
      }
      log(`phase: ${phase}`);
      const rows = [];
      for (const c of CASES) {
        const target = targets[c.target ?? "main"];
        if (!target) {
          log(`  ${c.id}: skipped (no ${c.target} target: --tenants 0)`);
          continue;
        }
        // "before" = the application's statement WITHOUT the candidate indexes or statistics
        for (const ddl of c.ddl) await owner.query(dropFor(ddl));
        const before = await measure(runtime, target, c.before.sql, bind(c.before.params, target));
        for (const ddl of c.ddl) await owner.query(ddl);
        if (c.ddl.length > 0) await admin.query("VACUUM (ANALYZE)");
        const indexBytes = {};
        for (const ddl of c.ddl) {
          const m = /CREATE INDEX (\w+)/.exec(ddl);
          if (m)
            indexBytes[m[1]] = Number(
              (await admin.query("SELECT pg_relation_size($1::regclass) AS b", [`app.${m[1]}`])).rows[0].b,
            );
        }
        const after = await measure(runtime, target, c.after.sql, bind(c.after.params, target));
        rows.push({ id: c.id, title: c.title, before, after, indexBytes });
        // every case starts and ends without its own indexes or statistics, so that no case measures with another one's leftovers
        for (const ddl of c.ddl) await owner.query(dropFor(ddl));
        log(`  ${c.id}: ${before.medianMs.toFixed(1)} ms -> ${after.medianMs.toFixed(1)} ms`);
      }
      results.phases.push({ phase, rows });
    }
  } finally {
    await admin.end();
    await owner.end();
    await runtime.end();
  }
  writeFileSync(
    path.join(outDir, "validate-fixes.json"),
    JSON.stringify({ ...results, seconds: (Date.now() - t0) / 1000 }, null, 1),
  );
  log(`done in ${((Date.now() - t0) / 60000).toFixed(1)} min; results in ${path.join(outDir, "validate-fixes.json")}`);
}

try {
  await main();
} catch (error) {
  console.error(`FAILED: ${error.message}`);
  process.exitCode = 1;
} finally {
  try {
    log(`scratch database dropped: ${await dropScratch()}`);
  } catch (error) {
    console.error(
      `COULD NOT DROP ${scratchName()}: ${error.message}. Run: PERF_DB_NAME=${scratchName()} node scripts/perf/run.mjs --drop`,
    );
    process.exitCode = 1;
  }
  try {
    removeSnapshot();
  } catch {
    /* already gone */
  }
}
