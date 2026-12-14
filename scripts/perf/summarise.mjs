#!/usr/bin/env node
/**
 * Turns the JSON files of a baseline run (default scripts/perf/out) into Markdown tables on stdout.
 *   node scripts/perf/summarise.mjs [dir]
 * Read-only: touches no database and writes no file.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { DEFAULT_OUT_DIR } from "./lib.mjs";

const dir = path.resolve(process.argv[2] ?? DEFAULT_OUT_DIR);
const read = (name) =>
  existsSync(path.join(dir, name)) ? JSON.parse(readFileSync(path.join(dir, name), "utf8")) : null;

const ms = (v) =>
  v === null || v === undefined
    ? "-"
    : v >= 10000
      ? `${(v / 1000).toFixed(1)} s`
      : v >= 100
        ? `${Math.round(v)} ms`
        : `${v.toFixed(1)} ms`;
const int = (v) => (v === null || v === undefined ? "-" : Number(v).toLocaleString("en-US"));
const mb = (bytes) => `${(Number(bytes) / 2 ** 20).toFixed(1)} MB`;
const table = (head, rows) =>
  [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join(
    "\n",
  );

const out = [];

// ---- environment ---------------------------------------------------------------------------------------------------------
const env = read("environment.json");
if (env) {
  out.push("## Environment", "");
  out.push(
    table(
      ["Item", "Value"],
      [
        ["Started", env.startedAt],
        ["Machine", `${env.cpu ?? "?"}, ${env.logicalCpus} logical CPUs, ${env.totalMemoryGb} GB RAM, ${env.platform}`],
        ["Node", env.node],
        [
          "Code under test",
          env.snapshot
            ? `commit ${env.snapshot.commit}, ${env.snapshot.workingTreeFilesDifferentFromCommit.length} working-tree files differ (not measured)`
            : "working tree",
        ],
        [
          "Database",
          env.database
            ? `PostgreSQL ${env.database.serverVersion}, ${env.database.migrations} migrations, ${env.database.tables} tables`
            : "-",
        ],
        ["Total time", `${((env.totalMs ?? 0) / 60000).toFixed(1)} min`],
        [
          "Seeding time",
          Object.entries(env.timing?.seed ?? {})
            .map(([k, v]) => `${k} ${(v / 60000).toFixed(1)} min`)
            .join(", "),
        ],
        [
          "Measuring time",
          Object.entries(env.timing?.measure ?? {})
            .map(([k, v]) => `${k} ${(v / 60000).toFixed(1)} min`)
            .join(", "),
        ],
        ["Failed measurements", (env.failures ?? []).join(", ") || "none"],
      ],
    ),
    "",
  );
}

// ---- seeded volume -------------------------------------------------------------------------------------------------------
const targets = {};
for (const f of readdirSync(dir).filter((n) => /^targets-m\d+[a-z]?\.json$/.test(n)))
  for (const t of read(f)) targets[t.label] = t;
const labels = Object.keys(targets);
if (labels.length) {
  out.push("## Seeded volume", "");
  const big = labels.filter((l) => !l.startsWith("T"));
  const small = labels.filter((l) => l.startsWith("T"));
  out.push(
    table(
      [
        "Company",
        "Voucher lines",
        "Posted vouchers",
        "Audit rows",
        "Busiest ledger (lines)",
        "Busiest party (lines)",
        "Busiest item (movements)",
        "Valuation",
      ],
      [...big, ...small.slice(0, 2)].map((l) => {
        const t = targets[l];
        return [
          l,
          int(t.lines),
          int(t.vouchers),
          int(t.auditRows),
          int(t.busiestLedger?.lines),
          int(t.busiestParty?.lines),
          int(t.busiestItem?.movements),
          t.valuation ?? "weighted average",
        ];
      }),
    ),
    "",
  );
  if (small.length) {
    const lines = small.reduce((a, l) => a + targets[l].lines, 0);
    out.push(
      small.length === 1
        ? `The seeded data also holds more small companies of about 5,000 lines each (20 in the full baseline); only ${small[0]} (${int(lines)} lines) is measured, the others have the same shape.`
        : `Small companies measured: ${small.length} (${small[0]} to ${small[small.length - 1]}), ${int(lines)} voucher lines together (${int(Math.round(lines / small.length))} each).`,
      "",
    );
  }
}
const lastStats = ["m4", "m3", "m2", "m1"].map((t) => read(`dbstats-${t}.json`)).find(Boolean);
if (lastStats) {
  out.push("### Largest tables at the end of seeding", "");
  out.push(
    table(
      ["Table", "Rows (estimate)", "Table size", "Index size"],
      lastStats.tables.slice(0, 10).map((t) => [t.table, int(t.rows), mb(t.table_bytes), mb(t.index_bytes)]),
    ),
    "",
    `Whole scratch database: ${mb(lastStats.databaseBytes)}. Settings: ${lastStats.settings.map((s) => `${s.name}=${s.setting}${s.unit ?? ""}`).join(", ")}.`,
    "",
  );
}

// ---- timing matrices -----------------------------------------------------------------------------------------------------
function loadResults(tags) {
  const rows = new Map(); // key `${target}|${op}` -> entry
  for (const tag of tags) {
    const r = read(`results-${tag}.json`);
    if (!r) continue;
    for (const e of r.results) rows.set(`${e.target}|${e.op}`, { ...e, tag });
  }
  return rows;
}
const cell = (e) => {
  if (!e) return "-";
  if (e.error && e.runs === 0) return `**${/timeout|cancel/i.test(e.error) ? "timeout" : "error"}** (${ms(e.firstMs)})`;
  const base = e.runs > 0 ? `${ms(e.p50)} / ${ms(e.p95)}` : ms(e.firstMs);
  return e.error ? `${base} (${/timeout|cancel/i.test(e.error) ? "timeouts" : "errors"})` : base;
};
function matrix(title, tags, columns) {
  const res = loadResults(tags);
  if (res.size === 0) return;
  const ops = [...new Set([...res.values()].map((e) => e.op))];
  out.push(
    `## ${title}`,
    "",
    "Each cell is p50 / p95 of the whole module call (a timeout or error is shown in bold); `-` = not measured.",
    "",
  );
  out.push(
    table(
      ["Operation", ...columns],
      ops.map((op) => [op, ...columns.map((c) => cell(res.get(`${c}|${op}`)))]),
    ),
    "",
  );
}
matrix("Timings as shipped", ["m1", "m2", "m3", "m3b"], ["S10k", "S50k", "S200k", "T01"]);
matrix(
  "Timings with the proposed policy rewrite (what-if, scratch database only)",
  ["m4a", "m4b"],
  ["S10k", "S50k", "S200k", "T01"],
);

// One compact table: p50 as shipped -> p50 with the proposed policy rewrite (only operations measured in both).
{
  const before = loadResults(["m1", "m2", "m3", "m3b"]);
  const after = loadResults(["m4a", "m4b"]);
  if (before.size && after.size) {
    const short = (e) =>
      !e
        ? "-"
        : e.error && e.runs === 0
          ? `**${/timeout|cancel/i.test(e.error) ? "timeout" : "error"}**`
          : ms(e.runs > 0 ? e.p50 : e.firstMs);
    const columns = ["S10k", "S50k", "S200k", "T01"];
    const ops = [...new Set([...before.values()].map((e) => e.op))];
    out.push(
      "## Before and after the policy rewrite (p50, as shipped -> what-if)",
      "",
      "Only operations measured in both steps. `timeout` = the first call failed (15 s statement or 20 s transaction limit).",
      "",
      table(
        ["Operation", ...columns],
        ops
          .filter((op) => columns.some((c) => before.get(`${c}|${op}`) && after.get(`${c}|${op}`)))
          .map((op) => [
            op,
            ...columns.map((c) => {
              const b = before.get(`${c}|${op}`);
              const a = after.get(`${c}|${op}`);
              return b && a ? `${short(b)} -> ${short(a)}` : "-";
            }),
          ]),
      ),
      "",
    );
  }
}

function detail(title, tags, target) {
  const res = [...loadResults(tags).values()].filter((e) => e.target === target);
  if (!res.length) return;
  out.push(`### ${title}`, "");
  out.push(
    table(
      [
        "Operation",
        "First call",
        "p50",
        "p95",
        "min",
        "max",
        "Runs",
        "SQL statements",
        "Longest repeated statement",
        "DB time",
        "RSS delta",
      ],
      res.map((e) => [
        e.op,
        ms(e.firstMs),
        ms(e.p50),
        ms(e.p95),
        ms(e.min),
        ms(e.max),
        e.runs,
        e.statements,
        `${e.maxRepeat}x`,
        ms(e.dbMs),
        e.rssDeltaMb === null ? "-" : `${e.rssDeltaMb} MB`,
      ]),
    ),
    "",
  );
}
detail("Detail, S50k as shipped", ["m2"], "S50k");
detail("Detail, S200k as shipped", ["m3"], "S200k");
detail("Detail, S50k with the proposed policy rewrite", ["m4a"], "S50k");
detail("Detail, S200k with the proposed policy rewrite", ["m4a"], "S200k");
detail("Detail, T01 (5,000 lines) with the proposed policy rewrite", ["m4b"], "T01");

// ---- slow statements and plans -------------------------------------------------------------------------------------------
function slow(title, tag, target, minMs) {
  const r = read(`results-${tag}.json`);
  if (!r) return;
  const rows = [];
  for (const e of r.results.filter((x) => x.target === target)) {
    for (const s of e.slow ?? [])
      if ((s.durationMs ?? 0) > minMs || s.plan?.executionMs > minMs) rows.push({ op: e.op, ...s });
  }
  if (!rows.length) return;
  out.push(`## ${title}`, "");
  for (const s of rows) {
    const p = s.plan;
    out.push(
      `### ${s.op}: ${s.durationMs < 0 ? "stopped by the timeout" : ms(s.durationMs)} (EXPLAIN ANALYZE execution ${p ? ms(p.executionMs) : "n/a"}${p ? `, planning ${ms(p.planningMs)}` : ""})`,
      "",
    );
    out.push("```sql", s.sql.replace(/\s+/g, " ").slice(0, 400) + (s.sql.length > 400 ? " ..." : ""), "```", "");
    if (p) {
      out.push(
        `Rows visited ${int(p.rowsVisited)}; sequential scans ${p.seqScans.map((x) => `${x.relation} (${int(x.rowsVisited)})`).join(", ") || "none"}; buffers hit ${int(p.sharedHit)} read ${int(p.sharedRead)}; JIT ${ms(p.jitMs)}; spills ${p.spills.length ? p.spills.join(", ") : "none"}; workers ${p.workersLaunched}.`,
        "",
        ...p.summary.slice(0, 8).map((l) => `- ${l}`),
        "",
      );
    }
  }
}
slow("Statements over 300 ms at S50k (as shipped)", "m2", "S50k", 300);
slow("Statements over 10 s at S200k (as shipped)", "m3", "S200k", 10000);
slow("Statements over 5 s at T01 (as shipped)", "m3b", "T01", 5000);
slow("Statements over 1 s at S200k after the proposed policy rewrite", "m4a", "S200k", 1000);

// ---- row level security cost ---------------------------------------------------------------------------------------------
const before = read("rls-microbench-before.json");
const after = read("rls-microbench-after.json");
if (before) {
  out.push("## Row-level security cost in isolation", "");
  out.push(
    "`SELECT count(*), sum(debit) FROM app.voucher_lines WHERE company_id = $1`, median of 5: as the local superuser (policies bypassed) against `app_runtime` with the application's context.",
    "",
    table(
      [
        "Company",
        "Rows",
        "Policies bypassed",
        "app_runtime as shipped",
        "Per row",
        "app_runtime after the rewrite",
        "Per row",
      ],
      before.map((b, i) => {
        const a = after?.[i];
        return [
          b.label,
          int(b.rows),
          ms(b.bypassMs),
          ms(b.withPoliciesMs),
          b.policyMicrosPerRow == null ? "-" : `${b.policyMicrosPerRow.toFixed(0)} us`,
          a ? ms(a.withPoliciesMs) : "-",
          a && a.policyMicrosPerRow != null ? `${a.policyMicrosPerRow.toFixed(2)} us` : "-",
        ];
      }),
    ),
    "",
    "After the rewrite the per-row figure is the difference to a bypassed run measured in the same step, divided by the rows: it is a few tenths of a microsecond at most, which is within the noise of the measurement (a negative value is noise).",
    "",
  );
}
const changed = read("whatif-policies.json");
if (changed) out.push(`The what-if rewrote ${changed.length} SELECT policies: ${changed.join(", ")}.`, "");

// ---- the proposed statements and indexes (validate-fixes.mjs) ------------------------------------------------------------
const fixes = read("validate-fixes.json");
if (fixes) {
  out.push("## Effect of the proposed statements and indexes (validate-fixes)", "");
  out.push(
    `One company of ${int(fixes.lines)} voucher lines${fixes.tenants ? ` next to ${fixes.tenants} small ones` : ""}, its own scratch database. Median of 5 runs (3 when the first took over 3 s) as \`app_runtime\` with the application's context; "before" is the application's statement as committed, "after" the proposed statement and/or index. Rows: what each returned; "same first rows" compares the first two rows of both.`,
    "",
  );
  for (const phase of fixes.phases) {
    out.push(`### ${phase.phase}`, "");
    out.push(
      table(
        ["Case", "Before", "After", "Rows before / after", "Same first rows", "Plan after (scans)"],
        phase.rows.map((r) => [
          r.title,
          ms(r.before.medianMs),
          ms(r.after.medianMs),
          `${int(r.before.rows)} / ${int(r.after.rows)}`,
          JSON.stringify(r.before.firstRows) === JSON.stringify(r.after.firstRows) ? "yes" : "**no**",
          (r.after.plan?.scans ?? [])
            .slice(0, 4)
            .map((x) => x.replace(/ using /, " via ").replace(/: rows /, ": "))
            .join("; "),
        ]),
      ),
      "",
    );
  }
}

console.log(out.join("\n"));
