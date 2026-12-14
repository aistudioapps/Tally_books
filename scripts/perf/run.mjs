#!/usr/bin/env node
/**
 * Local performance baseline (workstream J).   node scripts/perf/run.mjs [options]     (see scripts/perf/README.md)
 *
 * 1. freezes the committed code (git HEAD) into scripts/perf/out/snapshot, creates a SCRATCH database (`khata_perf`) on the
 *    local Docker PostgreSQL and bootstraps and migrates it with the repo's own tooling (never the shared development database);
 * 2. seeds deterministic books through the database's own functions, growing in steps;
 * 3. after each step runs VACUUM (ANALYZE) and measures the application's own read operations (tests/perf/baseline.perf.ts);
 * 4. optionally (--whatif, default on) rewrites the row-level-security policies in the SCRATCH database to evaluate the
 *    permission check once per statement instead of once per row, and measures again: the expected effect of the proposed fix;
 * 5. ALWAYS drops the scratch database at the end, even on failure or Ctrl-C (unless --keep).
 *
 * Options:  --smoke            tiny sizes, 3 runs: checks the machinery in a few minutes
 *           --sizes a,b,c      lines of the three single companies (default 10000,50000,200000)
 *           --tenants n        number of small companies (default 20)   --tenant-lines n   (default 5000)
 *           --concurrency n    parallel seeding workers for the small companies (default 4)
 *           --runs n           timed runs per operation (default 20)    --budget-ms n   time budget of one slow operation (default 12000)
 *           --ops a,b          measure only these operations            --out dir       result files (default scripts/perf/out)
 *           --explain-timeout-ms n   cap of the EXPLAIN ANALYZE of a statement that hit the statement timeout (default 60000)
 *           --no-whatif        skip the policy rewrite and the second measurement
 *           --whatif-only      seed everything in one step, skip the "as shipped" measurements (their JSON files in --out are
 *                              kept): microbenchmark, policy rewrite and the second measurement only
 *           --no-snapshot      measure the working tree instead of the committed code
 *           --replace          replace a leftover scratch database      --keep          do not drop at the end
 *           --drop             only drop the scratch database and exit
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_OUT_DIR, ROOT, connectScratch, dropScratch, fmtMs, scratchEnv, scratchName } from "./lib.mjs";
import { provision } from "./provision.mjs";
import { seedCompany } from "./seed.mjs";
import { makeSnapshot, removeSnapshot } from "./snapshot.mjs";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};

const smoke = flag("smoke");
const sizes = opt("sizes", smoke ? "1500,3000,6000" : "10000,50000,200000")
  .split(",")
  .map((s) => Number.parseInt(s, 10));
if (sizes.length !== 3 || sizes.some((n) => !Number.isInteger(n) || n < 500))
  throw new Error("--sizes needs three line counts, each >= 500");
const tenantCount = Number.parseInt(opt("tenants", smoke ? "3" : "20"), 10);
const tenantLines = Number.parseInt(opt("tenant-lines", smoke ? "600" : "5000"), 10);
const concurrency = Number.parseInt(opt("concurrency", "4"), 10);
const runs = opt("runs", smoke ? "3" : "20");
const outDir = path.resolve(opt("out", DEFAULT_OUT_DIR));
const shape = smoke ? { parties: 200, items: 60, ledgers: 60 } : { parties: 2000, items: 500, ledgers: 200 };
const tenantShape = smoke ? shape : { parties: 300, items: 100, ledgers: 80 };

const log = (msg) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
mkdirSync(outDir, { recursive: true });
const write = (name, value) => writeFileSync(path.join(outDir, name), JSON.stringify(value, null, 1));

let dropped = false;
async function cleanup(reason) {
  if (dropped || flag("keep")) return;
  dropped = true;
  try {
    const ok = await dropScratch();
    log(`scratch database ${scratchName()} dropped (${reason}): ${ok}`);
  } catch (error) {
    console.error(`COULD NOT DROP ${scratchName()}: ${error.message}. Run: node scripts/perf/run.mjs --drop`);
    process.exitCode = 1;
  }
  try {
    removeSnapshot();
  } catch (error) {
    console.error(`Snapshot folder not removed: ${error.message}`);
  }
}
process.on("SIGINT", () => {
  cleanup("interrupted").finally(() => process.exit(130));
});

/** Counts and picks the "busiest" objects of one seeded company, as the superuser on the scratch database. */
async function describeTarget(seed, kind) {
  const admin = await connectScratch("supabase_admin");
  try {
    const q = async (sql, params = []) => (await admin.query(sql, params)).rows;
    const c = seed.companyId;
    const [{ lines }] = await q("SELECT count(*)::int AS lines FROM app.voucher_lines WHERE company_id = $1", [c]);
    const [{ vouchers }] = await q(
      "SELECT count(*)::int AS vouchers FROM app.vouchers WHERE company_id = $1 AND status = 'posted'",
      [c],
    );
    const [{ audit }] = await q("SELECT count(*)::int AS audit FROM app.audit_log WHERE company_id = $1", [c]);
    const [ledger] = await q(
      `SELECT l.ledger_id AS id, g.name, count(*)::int AS lines FROM app.voucher_lines l JOIN app.ledgers g ON g.company_id = l.company_id AND g.id = l.ledger_id
        WHERE l.company_id = $1 GROUP BY l.ledger_id, g.name ORDER BY count(*) DESC LIMIT 1`,
      [c],
    );
    const party = async (kindName) =>
      (
        await q(
          `SELECT l.ledger_id AS id, count(*)::int AS lines FROM app.voucher_lines l JOIN app.ledgers g ON g.company_id = l.company_id AND g.id = l.ledger_id
            WHERE l.company_id = $1 AND g.party_kind = $2 GROUP BY l.ledger_id ORDER BY count(*) DESC LIMIT 1`,
          [c, kindName],
        )
      )[0];
    const [item] = await q(
      "SELECT item_id AS id, count(*)::int AS movements FROM app.stock_movements WHERE company_id = $1 GROUP BY item_id ORDER BY count(*) DESC LIMIT 1",
      [c],
    );
    const middle = async (type) =>
      (
        await q(
          `SELECT id FROM app.vouchers WHERE company_id = $1 AND voucher_type = $2 AND status = 'posted' ORDER BY voucher_date, id
            OFFSET (SELECT count(*) / 2 FROM app.vouchers WHERE company_id = $1 AND voucher_type = $2 AND status = 'posted') LIMIT 1`,
          [c, type],
        )
      )[0];
    const [audMid] = await q(
      "SELECT id::text AS id FROM app.audit_log WHERE company_id = $1 ORDER BY id OFFSET $2 LIMIT 1",
      [c, Math.floor(audit / 2)],
    );
    const [year] = await q(
      "SELECT id::text AS id FROM app.financial_years WHERE company_id = $1 AND label = '2025-26'",
      [c],
    );
    return {
      label: seed.label,
      kind,
      companyId: c,
      ownerId: seed.ownerId,
      valuation: seed.valuation,
      lines,
      vouchers,
      auditRows: audit,
      busiestLedger: ledger,
      busiestParty: await party("customer"),
      busiestSupplier: await party("supplier"),
      busiestItem: item,
      salesVoucherId: (await middle("sales")).id,
      receiptVoucherId: (await middle("receipt")).id,
      midAuditId: audMid.id,
      midYearId: year.id,
      seedStats: seed.stats,
    };
  } finally {
    await admin.end();
  }
}

/** VACUUM (ANALYZE) the scratch database (as the local superuser) and record sizes and row estimates. */
async function analyzeAndSize(tag) {
  const admin = await connectScratch("supabase_admin");
  try {
    const t0 = Date.now();
    await admin.query("VACUUM (ANALYZE)");
    const { rows } = await admin.query(`
      SELECT c.relname AS "table", c.reltuples::bigint AS rows, pg_relation_size(c.oid) AS table_bytes, pg_indexes_size(c.oid) AS index_bytes,
             pg_total_relation_size(c.oid) AS total_bytes
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'app' AND c.relkind = 'r' AND c.reltuples > 0 ORDER BY pg_total_relation_size(c.oid) DESC`);
    const [{ size }] = (await admin.query("SELECT pg_database_size(current_database()) AS size")).rows;
    const settings = (
      await admin.query(
        "SELECT name, setting, unit FROM pg_settings WHERE name IN ('shared_buffers','effective_cache_size','work_mem','max_connections','random_page_cost','jit','max_parallel_workers_per_gather','synchronous_commit','fsync')",
      )
    ).rows;
    const stats = { tag, databaseBytes: Number(size), tables: rows, settings, analyzeMs: Date.now() - t0 };
    write(`dbstats-${tag}.json`, stats);
    return stats;
  } finally {
    await admin.end();
  }
}

/**
 * The cost of the row-level-security policies in isolation: the same simple read of one company's voucher lines (a) as the local
 * superuser (policies bypassed), (b) as `app_runtime` with the application's context. Median of 5 runs each.
 */
async function microbench(tag, target) {
  const sql = "SELECT count(*)::int AS n, sum(debit)::text AS d FROM app.voucher_lines WHERE company_id = $1";
  const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
  const time = async (client, params, prepare) => {
    const samples = [];
    let n = 0;
    for (let i = 0; i < 5; i++) {
      await client.query("BEGIN");
      try {
        // this statement is deliberately slow as `app_runtime` on a large company (that is what is being measured): lift the 15 s cap
        await client.query("SET LOCAL statement_timeout = 300000");
        if (prepare) await prepare(client);
        const t0 = performance.now();
        n = (await client.query(sql, params)).rows[0].n;
        samples.push(performance.now() - t0);
      } finally {
        await client.query("ROLLBACK");
      }
    }
    return { medianMs: median(samples), rows: n };
  };
  const { mintToken } = await import("./lib.mjs");
  const admin = await connectScratch("supabase_admin");
  const runtime = await connectScratch("app_runtime");
  try {
    const bypass = await time(admin, [target.companyId]);
    const withPolicies = await time(runtime, [target.companyId], (c) =>
      c.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.company_id', $2, true), set_config('app.jwt', $3, true)",
        [target.ownerId, target.companyId, mintToken(target.ownerId)],
      ),
    );
    const perRowMicros =
      withPolicies.rows > 0 ? ((withPolicies.medianMs - bypass.medianMs) / withPolicies.rows) * 1000 : null;
    const result = {
      tag,
      label: target.label,
      rows: withPolicies.rows,
      bypassMs: bypass.medianMs,
      withPoliciesMs: withPolicies.medianMs,
      policyMicrosPerRow: perRowMicros,
    };
    log(
      `microbench ${tag} ${target.label}: ${result.rows} rows, policies bypassed ${bypass.medianMs.toFixed(1)} ms, as app_runtime ${withPolicies.medianMs.toFixed(1)} ms (${perRowMicros?.toFixed(0)} us per row)`,
    );
    return result;
  } finally {
    await admin.end();
    await runtime.end();
  }
}

/**
 * WHAT-IF (scratch database only): evaluate `app.has_permission('x')` once per statement by wrapping it in a scalar sub-select
 * inside every SELECT policy of `app_runtime`. The function is STABLE, so the answer cannot change inside one statement; the
 * meaning of the policy is unchanged. This is the exact change recommended in docs/performance-baseline.md; it is applied here
 * only to measure its effect, and never to any shared database.
 */
async function applyInitPlanPolicies() {
  const owner = await connectScratch("app_owner");
  try {
    const { rows } = await owner.query(
      `SELECT tablename, policyname, qual FROM pg_policies
        WHERE schemaname = 'app' AND roles::text LIKE '%app_runtime%' AND cmd = 'SELECT' AND qual LIKE '%app.has_permission(%'`,
    );
    const changed = [];
    for (const r of rows) {
      const rewritten = r.qual.replace(/app\.has_permission\(('[^']*'::text)\)/g, "(SELECT app.has_permission($1))");
      if (rewritten === r.qual) continue;
      await owner.query(`ALTER POLICY "${r.policyname}" ON app."${r.tablename}" USING (${rewritten})`);
      changed.push(`${r.tablename}.${r.policyname}`);
    }
    return changed;
  } finally {
    await owner.end();
  }
}

/** Run the Vitest harness for these targets; returns true when it finished. */
function measure(tag, targets, labels, set, snapshot) {
  const targetsFile = path.join(outDir, `targets-${tag}.json`);
  write(`targets-${tag}.json`, targets);
  const result = spawnSync(
    process.execPath,
    [
      path.join(ROOT, "node_modules", "vitest", "vitest.mjs"),
      "run",
      "--config",
      path.join("scripts", "perf", "vitest.perf.config.ts"),
    ],
    {
      cwd: ROOT,
      stdio: "inherit",
      env: {
        ...scratchEnv(),
        ...(snapshot ? { PERF_SRC: path.join(snapshot.dir, "src") } : {}),
        PERF_TARGETS: targetsFile,
        PERF_OUT: path.join(outDir, `results-${tag}.json`),
        PERF_ONLY: labels.join(","),
        PERF_SET: set,
        PERF_RUNS: runs,
        PERF_BUDGET_MS: opt("budget-ms", "12000"),
        PERF_TIMEOUT_EXPLAIN_MS: opt("explain-timeout-ms", "60000"),
        PERF_OPS: opt("ops", ""),
      },
    },
  );
  return result.status === 0;
}

async function main() {
  if (flag("drop")) {
    log(`dropped ${scratchName()}: ${await dropScratch()}`);
    removeSnapshot();
    return;
  }
  const t0 = Date.now();
  const env = {
    startedAt: new Date().toISOString(),
    node: process.version,
    platform: `${os.type()} ${os.release()} ${os.arch()}`,
    cpu: os.cpus()[0]?.model.trim(),
    logicalCpus: os.cpus().length,
    totalMemoryGb: Math.round((os.totalmem() / 2 ** 30) * 10) / 10,
    options: { sizes, tenantCount, tenantLines, concurrency, runs, smoke },
  };
  const snapshot = flag("no-snapshot") ? null : makeSnapshot();
  if (snapshot) {
    env.snapshot = { commit: snapshot.commit, workingTreeFilesDifferentFromCommit: snapshot.dirtyFiles };
    log(
      `code under test: committed ${snapshot.commit.slice(0, 7)} (${snapshot.dirtyFiles.length} working-tree files differ and are NOT measured)`,
    );
  } else log("code under test: the WORKING TREE (--no-snapshot)");

  log(`provisioning scratch database ${scratchName()} ...`);
  const info = await provision({ replace: flag("replace"), snapshotDir: snapshot?.dir ?? null });
  env.database = info;
  log(`provisioned: ${info.migrations} migrations, ${info.tables} tables, PostgreSQL ${info.serverVersion}`);

  const targets = {}; // label -> target
  const timing = { seed: {}, measure: {} };
  const failures = [];
  const single = (label, targetLines, seed) => ({ label, targetLines, seed, ...shape });
  const small = Array.from({ length: tenantCount }, (_, i) => ({
    label: `T${String(i + 1).padStart(2, "0")}`,
    targetLines: tenantLines,
    seed: 2000 + i,
    ...tenantShape,
    // half of the small companies value stock FIFO, half weighted average (the company's own policy, D-064)
    valuation: i % 2 === 1 ? "fifo" : undefined,
  }));
  const plan = flag("whatif-only")
    ? // seed everything in one step (the largest first), measure nothing as shipped: only the microbenchmark and the what-if follow
      [
        {
          tag: "m3",
          seeds: [
            single("S200k", sizes[2], 1003),
            single("S50k", sizes[1], 1002),
            single("S10k", sizes[0], 1001),
            ...small,
          ],
          measure: [],
          set: "core",
        },
      ]
    : [
        { tag: "m1", seeds: [single("S10k", sizes[0], 1001)], measure: ["S10k"], set: "all" },
        // the headline operations as shipped (an operation that hits the 15 s statement timeout costs about a minute here)
        { tag: "m2", seeds: [single("S50k", sizes[1], 1002)], measure: ["S50k"], set: "core" },
        // the largest company: the headline operations only (each can run into the 15 s statement timeout as shipped)
        {
          tag: "m3",
          seeds: [single("S200k", sizes[2], 1003), ...small],
          measure: ["S200k"],
          set: "core",
          also: { labels: ["T01"], set: "core" },
        },
      ];

  for (const step of plan) {
    const tSeed = Date.now();
    log(
      `step ${step.tag}: seeding ${step.seeds
        .map((s) => `${s.label}(${s.targetLines})`)
        .slice(0, 4)
        .join(", ")}${step.seeds.length > 4 ? ` ... (${step.seeds.length} companies)` : ""}`,
    );
    const queue = [...step.seeds];
    const done = [];
    const worker = async () => {
      for (let s = queue.shift(); s; s = queue.shift()) {
        const r = await seedCompany({ ...s, log: (m) => log(m) });
        done.push(r);
        log(
          `seeded ${r.label}: ${r.stats.lines} lines, ${r.stats.vouchers} vouchers in ${fmtMs(r.stats.seconds * 1000)}`,
        );
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency + 1, step.seeds.length)) }, worker));
    timing.seed[step.tag] = Date.now() - tSeed;
    log(`step ${step.tag}: seeding took ${fmtMs(timing.seed[step.tag])}`);
    write(
      `seed-${step.tag}.json`,
      done.map((seeded) => {
        const summary = { ...seeded };
        delete summary.samples;
        return summary;
      }),
    );
    for (const s of done) targets[s.label] = await describeTarget(s, s.label.startsWith("T") ? "tenant" : "single");
    const stats = await analyzeAndSize(step.tag);
    log(
      `step ${step.tag}: database is ${(stats.databaseBytes / 2 ** 20).toFixed(0)} MB after VACUUM (ANALYZE) in ${fmtMs(stats.analyzeMs)}`,
    );
    const runs1 = step.measure.length > 0 ? [{ tag: step.tag, labels: step.measure, set: step.set }] : [];
    if (step.also) runs1.push({ tag: `${step.tag}b`, labels: step.also.labels, set: step.also.set });
    for (const r of runs1) {
      const tMeasure = Date.now();
      const ok = measure(r.tag, r.labels.map((l) => targets[l]).filter(Boolean), r.labels, r.set, snapshot);
      timing.measure[r.tag] = Date.now() - tMeasure;
      log(`step ${r.tag}: measuring (${r.set}) took ${fmtMs(timing.measure[r.tag])} (${ok ? "finished" : "FAILED"})`);
      if (!ok) failures.push(r.tag);
    }
  }

  // ---- the row-level-security cost in isolation, then the what-if --------------------------------------------------------
  // (a failure here must not abort the what-if that follows)
  const safeMicrobench = async (tag, label) => {
    try {
      return await microbench(tag, targets[label]);
    } catch (error) {
      log(`microbench ${tag} ${label} FAILED: ${error.message}`);
      failures.push(`microbench-${tag}-${label}`);
      return { tag, label, rows: 0, bypassMs: null, withPoliciesMs: null, policyMicrosPerRow: null };
    }
  };
  const micro = [];
  for (const l of ["S10k", "S50k", "S200k"]) micro.push(await safeMicrobench("before", l));
  write("rls-microbench-before.json", micro);
  if (!flag("no-whatif")) {
    const changed = await applyInitPlanPolicies();
    write("whatif-policies.json", changed);
    log(
      `what-if: ${changed.length} SELECT policies rewritten in the scratch database to evaluate has_permission once per statement`,
    );
    const microAfter = [];
    for (const l of ["S10k", "S50k", "S200k"]) microAfter.push(await safeMicrobench("after", l));
    write("rls-microbench-after.json", microAfter);
    await analyzeAndSize("m4");
    for (const r of [
      { tag: "m4a", labels: ["S10k", "S50k", "S200k"], set: "all" },
      { tag: "m4b", labels: ["T01"], set: "core" },
    ]) {
      const tMeasure = Date.now();
      const ok = measure(r.tag, r.labels.map((l) => targets[l]).filter(Boolean), r.labels, r.set, snapshot);
      timing.measure[r.tag] = Date.now() - tMeasure;
      log(`step ${r.tag}: measuring (${r.set}) took ${fmtMs(timing.measure[r.tag])} (${ok ? "finished" : "FAILED"})`);
      if (!ok) failures.push(r.tag);
    }
  }
  write("environment.json", { ...env, timing, failures, totalMs: Date.now() - t0 });
  log(
    `done in ${fmtMs(Date.now() - t0)}${failures.length ? `; FAILED measurements: ${failures.join(", ")}` : ""}; results in ${outDir}`,
  );
}

try {
  await main();
} catch (error) {
  console.error(`FAILED: ${error.message}`);
  process.exitCode = 1;
} finally {
  await cleanup(process.exitCode ? "after a failure" : "normal end");
}
