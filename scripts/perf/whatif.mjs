/**
 * WHAT-IF changes applied to the SCRATCH database only (never to a shared database): every function here connects through
 * `connectScratch`, which refuses any database whose name is not `khata_perf` or `khata_perf_<suffix>`.
 */
import { connectScratch } from "./lib.mjs";

/**
 * Evaluate `app.has_permission('x')` once per statement instead of once per row, by wrapping it in a scalar sub-select inside
 * every SELECT policy of `app_runtime` that calls it. The function is STABLE, so within one statement its answer cannot
 * change; the meaning of the policy is unchanged. PostgreSQL plans the sub-select as an InitPlan (computed once).
 * This is the exact change recommended in docs/performance-baseline.md (as a new migration, for the lead to decide).
 *
 * Returns the list of `table.policy` that were rewritten.
 */
export async function applyInitPlanPolicies() {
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
