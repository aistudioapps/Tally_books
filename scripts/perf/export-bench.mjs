#!/usr/bin/env node
/**
 * Whole-company export measurement (workstream M).   node scripts/perf/export-bench.mjs <commands> [options]
 *
 * A measurement tool, not a test (not in package.json, not in `pnpm verify`, no dependency). It works only on a SCRATCH
 * database on the local Docker PostgreSQL (the repo's guard in scripts/perf/lib.mjs: the name must be `khata_perf` or
 * `khata_perf_<suffix>`; this script defaults to `khata_perf_x` so it never collides with `run.mjs`).
 *
 * Commands (combine them in this order):
 *   --seed            create the scratch database from the COMMITTED migrations (a frozen `git archive` of HEAD), seed one company
 *                     per size of --sizes through the database's own functions, VACUUM (ANALYZE) and write the targets file
 *   --measure head    run `exportCompany` of the COMMITTED code (HEAD) against it, --runs times per company  ("before")
 *   --migrate         apply the migrations of the WORKING TREE to the scratch database and VACUUM (ANALYZE)
 *   --measure tree    run `exportCompany` of the WORKING TREE against it                                      ("after")
 *   --report before|after   print the wall times and the statements of a measurement, grouped by what they read
 *   --compare         compare the files of the "before" and "after" measurements of every company (SHA-256 per CSV file)
 *   --drop            drop the scratch database and the snapshot folder
 * Options: --db name (default khata_perf_x)  --sizes 3000,5000,50000  --runs 3  --only S3k,S50k  --concurrency 3  --out dir
 * A leftover scratch database of the same name is refused (use --drop first, or --replace together with --seed).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};

// The scratch name must be set BEFORE lib.mjs is imported (it pins KHATA_DB_NAME at import time).
process.env.PERF_DB_NAME = opt("db", "khata_perf_x");
const { DEFAULT_OUT_DIR, ROOT, connectScratch, dropScratch, fmtMs, scratchEnv, scratchName } =
  await import("./lib.mjs");
const { provision } = await import("./provision.mjs");
const { seedCompany } = await import("./seed.mjs");
const { makeSnapshot, removeSnapshot } = await import("./snapshot.mjs");

const outDir = path.resolve(opt("out", DEFAULT_OUT_DIR));
mkdirSync(outDir, { recursive: true });
const targetsFile = path.join(outDir, `export-targets-${scratchName()}.json`);
const log = (msg) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);

async function vacuum() {
  const admin = await connectScratch("supabase_admin");
  try {
    const t0 = Date.now();
    await admin.query("VACUUM (ANALYZE)");
    const [{ size }] = (await admin.query("SELECT pg_database_size(current_database()) AS size")).rows;
    log(`VACUUM (ANALYZE) took ${fmtMs(Date.now() - t0)}; database ${(Number(size) / 2 ** 20).toFixed(0)} MB`);
  } finally {
    await admin.end();
  }
}

async function seed() {
  const sizes = opt("sizes", "3000,5000,50000")
    .split(",")
    .map((s) => Number.parseInt(s, 10));
  if (sizes.some((n) => !Number.isInteger(n) || n < 500)) throw new Error("--sizes needs line counts, each >= 500");
  const label = (n) => (n >= 1000 && n % 1000 === 0 ? `S${n / 1000}k` : `S${n}`);
  const snapshot = makeSnapshot();
  log(`scratch database ${scratchName()} from the committed migrations of ${snapshot.commit.slice(0, 7)} ...`);
  const info = await provision({ replace: flag("replace"), snapshotDir: snapshot.dir });
  log(`provisioned: ${info.migrations} migrations, ${info.tables} tables, PostgreSQL ${info.serverVersion}`);
  const queue = sizes.map((n, i) => ({
    label: label(n),
    targetLines: n,
    seed: 1100 + i,
    parties: n >= 20000 ? 2000 : 300,
    items: n >= 20000 ? 500 : 100,
    ledgers: n >= 20000 ? 200 : 80,
  }));
  // the largest first, so the long one starts at once
  queue.sort((a, b) => b.targetLines - a.targetLines);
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
  const t0 = Date.now();
  await Promise.all(
    Array.from(
      { length: Math.max(1, Math.min(Number.parseInt(opt("concurrency", "3"), 10), done.length + sizes.length)) },
      worker,
    ),
  );
  log(`seeding took ${fmtMs(Date.now() - t0)}`);
  await vacuum();
  const admin = await connectScratch("supabase_admin");
  try {
    const targets = [];
    for (const s of done) {
      const q = async (sql) => (await admin.query(sql, [s.companyId])).rows[0];
      const lines = (await q("SELECT count(*)::int AS n FROM app.voucher_lines WHERE company_id = $1")).n;
      const audit = (await q("SELECT count(*)::int AS n FROM app.audit_log WHERE company_id = $1")).n;
      targets.push({ label: s.label, companyId: s.companyId, ownerId: s.ownerId, lines, auditRows: audit });
    }
    targets.sort((a, b) => a.lines - b.lines);
    writeFileSync(targetsFile, JSON.stringify(targets, null, 1));
    for (const t of targets) log(`target ${t.label}: ${t.lines} voucher lines, ${t.auditRows} audit rows`);
  } finally {
    await admin.end();
  }
}

function measure(code) {
  const tag = code === "head" ? "before" : "after";
  const snapshot = code === "head" ? makeSnapshot() : null;
  if (snapshot) log(`code under test: the COMMITTED code ${snapshot.commit.slice(0, 7)} (frozen copy)`);
  else log("code under test: the WORKING TREE");
  const result = spawnSync(
    process.execPath,
    [
      path.join(ROOT, "node_modules", "vitest", "vitest.mjs"),
      "run",
      "--config",
      path.join("scripts", "perf", "vitest.perf.config.ts"),
      "tests/perf/export.perf.ts",
    ],
    {
      cwd: ROOT,
      stdio: "inherit",
      env: {
        ...scratchEnv(),
        ...(snapshot ? { PERF_SRC: path.join(snapshot.dir, "src") } : {}),
        PERF_TARGETS: targetsFile,
        PERF_OUT: path.join(outDir, `export-${scratchName()}-${tag}.json`),
        PERF_RUNS: opt("runs", "3"),
        PERF_ONLY: opt("only", ""),
        PERF_TAG: tag,
      },
    },
  );
  if (result.status !== 0) throw new Error(`the measurement failed (exit ${result.status})`);
  log(`results: ${path.join(outDir, `export-${scratchName()}-${tag}.json`)}`);
}

function migrate() {
  const r = spawnSync(process.execPath, [path.join("scripts", "db", "prisma.mjs"), "migrate", "deploy"], {
    cwd: ROOT,
    env: scratchEnv(),
    encoding: "utf8",
  });
  if (r.status !== 0)
    throw new Error(`migrate deploy failed (exit ${r.status}):\n${`${r.stdout}\n${r.stderr}`.slice(-1500)}`);
  log(`migrate deploy (working tree): ${r.stdout.trim().split(/\r?\n/).slice(-2).join(" ")}`);
}

/** A short name for a statement: the context set-up, the counts, a table read, a chunk of the audit trail ... */
function labelOf(sql) {
  if (/set_config\(/.test(sql)) return "context (identity, company)";
  if (/app\.is_member\(/.test(sql)) return "membership check";
  if (/FROM app\.memberships m JOIN app\.roles r/.test(sql)) return "permissions";
  if (/\(SELECT count\(\*\) FROM (\(SELECT 1 FROM )?app\.account_groups/.test(sql)) return "row counts";
  if (/^WITH page AS/.test(sql) || /app\.audit_log a/.test(sql)) return "audit trail chunk";
  if (/AS id, v\.number, v\.voucher_type AS type/.test(sql)) return "audit lookup: voucher numbers";
  if (/sum\(l\.debit\)::text AS total/.test(sql) && /GROUP BY l\.voucher_id/.test(sql))
    return "audit lookup: voucher totals";
  if (/u\.full_name AS name FROM app\.users u/.test(sql)) return "audit lookup: people's names";
  if (/record_audit_event/.test(sql)) return "audit.exported event";
  if (/^(BEGIN|COMMIT|ROLLBACK|SET TRANSACTION)/i.test(sql)) return "transaction control";
  const table = /FROM app\.(\w+)/.exec(sql)?.[1] ?? "other";
  return `read ${table}`;
}

/** Prints, per company, the wall time of each run and the statements of the last run grouped by what they read. */
function report(tag) {
  const file = path.join(outDir, `export-${scratchName()}-${tag}.json`);
  const { results } = JSON.parse(readFileSync(file, "utf8"));
  for (const r of results) {
    const walls = r.runs.map((x) => x.wallMs);
    const last = r.runs[r.runs.length - 1];
    const sorted = [...walls].sort((a, b) => a - b);
    console.log(
      `\n${tag} ${r.target.label}: ${r.target.lines} voucher lines, ${r.target.auditRows} audit rows; wall ${walls.map((w) => (w / 1000).toFixed(2)).join(" / ")} s (median ${(sorted[Math.floor(sorted.length / 2)] / 1000).toFixed(2)} s); outcome ${last.outcome}; ${last.bytes} bytes; rss +${last.rssMb} MB`,
    );
    const groups = new Map();
    for (const s of last.statements) {
      const g = groups.get(labelOf(s.sql)) ?? { n: 0, total: 0, max: 0 };
      g.n += 1;
      g.total += s.ms ?? 0;
      g.max = Math.max(g.max, s.ms ?? 0);
      groups.set(labelOf(s.sql), g);
    }
    const total = [...groups.values()].reduce((a, g) => a + g.total, 0);
    console.log(`  statements ${last.statements.length}, database time ${(total / 1000).toFixed(2)} s`);
    for (const [name, g] of [...groups].sort((a, b) => b[1].total - a[1].total))
      console.log(
        `  ${name.padEnd(34)} x${String(g.n).padStart(3)}  total ${g.total.toFixed(0).padStart(7)} ms  max ${g.max.toFixed(0).padStart(7)} ms`,
      );
  }
}

/** Compares the files of the "before" and "after" runs of every company (SHA-256 of each CSV; the audit file without its export events). */
function compare() {
  const read = (tag) =>
    JSON.parse(readFileSync(path.join(outDir, `export-${scratchName()}-${tag}.json`), "utf8")).results;
  const before = read("before");
  const after = read("after");
  for (const b of before) {
    const a = after.find((x) => x.target.label === b.target.label);
    if (!a) continue;
    const hb = b.runs[b.runs.length - 1].hashes;
    const ha = a.runs[a.runs.length - 1].hashes;
    const names = [...new Set([...Object.keys(hb), ...Object.keys(ha)])].sort();
    const different = names.filter((n) => hb[n] !== ha[n]);
    console.log(
      `${b.target.label}: ${names.length} files compared, ${different.length} different${different.length ? `: ${different.join(", ")}` : ""}`,
    );
  }
}

try {
  if (flag("report")) report(opt("report", "before"));
  if (flag("compare")) compare();
  if (flag("drop")) {
    log(`dropped ${scratchName()}: ${await dropScratch()}`);
    removeSnapshot();
  }
  if (flag("seed")) await seed();
  if (flag("measure")) {
    const code = opt("measure", "tree");
    if (code !== "head" && code !== "tree") throw new Error("--measure head|tree");
    measure(code);
  }
  if (flag("migrate")) {
    migrate();
    await vacuum();
  }
  if (!["drop", "seed", "measure", "migrate", "report", "compare"].some(flag))
    console.log(readFileSync(new URL(import.meta.url), "utf8").split("*/")[0]);
} catch (error) {
  console.error(`FAILED: ${error.message}`);
  process.exitCode = 1;
}
