#!/usr/bin/env node
/**
 * Checks, in its own scratch database (`khata_perf_pol`, dropped at the end, also after a failure), that the DO block printed in
 * docs/performance-baseline.md (recommendation 1) does what the document says: it rewrites every SELECT policy of `app_runtime`
 * that calls `app.has_permission(...)`, leaves no unwrapped call, gives the same policy text as the what-if of whatif.mjs, and
 * fails the migration when run on an already rewritten database. It reads the SQL from the document so that the two cannot drift.
 *
 *   node scripts/perf/check-policy-migration.mjs
 *
 * It does not run the project's database tests against the rewrite (the lead has to do that): it only checks the statement.
 */
process.env.PERF_DB_NAME ??= "khata_perf_pol";
import { readFileSync } from "node:fs";
import path from "node:path";

const { ROOT, connectScratch, dropScratch } = await import("./lib.mjs");
const { provision } = await import("./provision.mjs");
const { makeSnapshot, removeSnapshot } = await import("./snapshot.mjs");
const { applyInitPlanPolicies } = await import("./whatif.mjs");

const log = (m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);

/** The first ```sql block after the heading of recommendation 1. */
function migrationSql() {
  const doc = readFileSync(path.join(ROOT, "docs", "performance-baseline.md"), "utf8");
  const start = doc.indexOf("### 1. Evaluate the permission once per statement");
  if (start < 0) throw new Error("recommendation 1 not found in docs/performance-baseline.md");
  const open = doc.indexOf("```sql", start);
  const close = doc.indexOf("```", open + 6);
  if (open < 0 || close < 0) throw new Error("no sql block under recommendation 1");
  return doc.slice(open + 6, close);
}

const policies = async (client) => {
  const { rows } = await client.query(
    `SELECT tablename || '.' || policyname AS id, qual FROM pg_policies
      WHERE schemaname = 'app' AND cmd = 'SELECT' AND 'app_runtime' = ANY (roles) AND qual LIKE '%has_permission(%'
      ORDER BY 1`,
  );
  return new Map(rows.map((r) => [r.id, r.qual]));
};

let failed = false;
const snapshot = makeSnapshot();
try {
  log(`provisioning scratch database ${process.env.PERF_DB_NAME} ...`);
  const info = await provision({ replace: true, snapshotDir: snapshot.dir });
  log(`provisioned: ${info.migrations} migrations, ${info.tables} tables, PostgreSQL ${info.serverVersion}`);

  const owner = await connectScratch("app_owner");
  const before = await policies(owner);
  // PostgreSQL prints a wrapped call as "( SELECT app.has_permission('x'::text) AS has_permission)": match with optional blanks.
  const WRAPPED = /\(\s*SELECT app\.has_permission\(/g;
  const unwrappedBefore = [...before.values()].filter((q) => /has_permission\(/.test(q.replace(WRAPPED, ""))).length;
  log(`SELECT policies calling has_permission: ${before.size}, unwrapped: ${unwrappedBefore}`);

  const sql = migrationSql();
  await owner.query("BEGIN");
  try {
    await owner.query(sql);
    await owner.query("COMMIT");
  } catch (e) {
    await owner.query("ROLLBACK").catch(() => undefined);
    throw e;
  }
  const after = await policies(owner);
  const unwrappedAfter = [...after.entries()].filter(([, q]) => /has_permission\(/.test(q.replace(WRAPPED, "")));
  log(`after the DO block: policies ${after.size}, still unwrapped: ${unwrappedAfter.length}`);
  if (after.size !== before.size || unwrappedAfter.length)
    throw new Error("the DO block left unwrapped or lost policies");

  // Second run on a rewritten database must fail the migration (nothing to rewrite = a silent no-op is refused).
  let secondRunError = null;
  await owner.query("BEGIN");
  try {
    await owner.query(sql);
  } catch (e) {
    secondRunError = e.message;
  } finally {
    await owner.query("ROLLBACK").catch(() => undefined);
  }
  log(`second run: ${secondRunError ? `refused (${secondRunError})` : "NOT refused"}`);
  if (!secondRunError) throw new Error("the DO block did not refuse a second run");

  // Same policy text as the what-if: roll the policies back to the shipped text, apply whatif.mjs, compare.
  for (const [id, qual] of before) {
    const [table, ...rest] = id.split(".");
    await owner.query(`ALTER POLICY "${rest.join(".")}" ON app."${table}" USING (${qual})`);
  }
  const changed = await applyInitPlanPolicies();
  const viaWhatIf = await policies(owner);
  let same = changed.length === after.size;
  for (const [id, qual] of after) if (viaWhatIf.get(id) !== qual) same = false;
  log(`what-if rewrote ${changed.length} policies; identical policy text to the DO block: ${same}`);
  if (!same) throw new Error("the DO block and the what-if give different policy text");

  const sample = [...after.entries()].find(([id]) => id.startsWith("vouchers."));
  log(`sample ${sample?.[0]}: ${sample?.[1]}`);
  await owner.end();
  log("OK: the DO block of recommendation 1 rewrites all policies, refuses a no-op, and equals the what-if");
} catch (e) {
  failed = true;
  console.error(`FAILED: ${e?.stack ?? e}`);
} finally {
  try {
    log(`scratch database dropped: ${await dropScratch()}`);
  } catch (e) {
    console.error(`could not drop the scratch database: ${e?.message ?? e}`);
    failed = true;
  }
  try {
    removeSnapshot();
  } catch {
    /* best effort */
  }
}
process.exitCode = failed ? 1 : 0;
