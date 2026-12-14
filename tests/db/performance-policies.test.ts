/**
 * Regression guard for the performance fix of docs/performance-baseline.md, recommendation 1 (migration
 * 20261206000000_performance_policies_and_indexes). Real PostgreSQL; no timing is asserted anywhere (timings are flaky).
 *
 * THE RULE. A row-level-security policy that calls `app.has_permission('x')` the plain way is evaluated once PER ROW read
 * (the function is SECURITY DEFINER, so the planner can neither inline nor hoist it) and costs about 176 microseconds each:
 * the cause of the slow pages and the timeouts of the baseline. Written as a scalar sub-select, `(SELECT
 * app.has_permission('x'))`, PostgreSQL plans it as an InitPlan and evaluates it once per statement; the permission,
 * the company and the verified token are the same for every row of one statement, so the meaning is identical. Every policy
 * that is added from now on must use that form; this file fails when one does not.
 */
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, inRolledBackTx, scenario, type Scenario } from "./support/db";

/** pg_policies prints a wrapped call as "( SELECT app.has_permission('x'::text) AS has_permission)" (with a blank and an alias). */
const WRAPPED = /\(\s*SELECT (?:app\.)?has_permission\(/g;

interface PolicyText {
  id: string;
  text: string;
}

async function policyTexts(c: pg.Client): Promise<PolicyText[]> {
  const { rows } = await c.query<PolicyText>(
    `SELECT tablename || '.' || policyname AS id, coalesce(qual, '') || ' ' || coalesce(with_check, '') AS text
       FROM pg_policies WHERE schemaname = 'app' ORDER BY 1`,
  );
  return rows;
}

/** The policies that call has_permission() outside a scalar sub-select (the per-row form). */
async function perRowCalls(c: pg.Client): Promise<string[]> {
  return (await policyTexts(c)).filter((p) => p.text.replace(WRAPPED, "").includes("has_permission(")).map((p) => p.id);
}

/** The policies that call has_permission() in the once-per-statement form. */
async function onceCalls(c: pg.Client): Promise<string[]> {
  return (await policyTexts(c)).filter((p) => new RegExp(WRAPPED.source).test(p.text)).map((p) => p.id);
}

let admin: pg.Client;
beforeAll(async () => {
  admin = await connect("admin");
});
afterAll(async () => {
  await admin.end();
});

describe("every permission check in a policy runs once per statement, never once per row", () => {
  it("no policy of the application schema calls has_permission() outside a scalar sub-select", async () => {
    expect(await perRowCalls(admin)).toEqual([]);
  });

  it("the check is not vacuous: the reviewed policies do call it, wrapped (a change of PostgreSQL's policy text would fail here, not pass silently)", async () => {
    const once = await onceCalls(admin);
    // 28 on 2026-12-06: every company-scoped SELECT policy of the business tables, memberships and users
    expect(once.length).toBeGreaterThanOrEqual(28);
    for (const id of [
      "vouchers.vouchers_select_company",
      "voucher_lines.voucher_lines_select_company",
      "audit_log.audit_log_select_company",
      "ledgers.ledgers_select_company",
      "business_documents.business_documents_select_company",
      "users.users_select_company_members",
    ]) {
      expect(once, id).toContain(id);
    }
  });

  it("SELF-TEST: the check catches a plain call, a plain call next to a wrapped one, and passes the wrapped form", async () => {
    await inRolledBackTx("owner", {}, async (c) => {
      await c.query("CREATE TABLE app.zz_perf (id int, company_id uuid)");
      await c.query("ALTER TABLE app.zz_perf ENABLE ROW LEVEL SECURITY");
      await c.query("ALTER TABLE app.zz_perf FORCE ROW LEVEL SECURITY");
      await c.query(
        "CREATE POLICY zz_perf_select ON app.zz_perf FOR SELECT TO app_runtime USING (company_id = app.current_company_id() AND app.has_permission('vouchers.view'))",
      );
      expect(await perRowCalls(c)).toEqual(["zz_perf.zz_perf_select"]);
      // one wrapped and one plain call in the same policy is still a per-row call
      await c.query(
        "ALTER POLICY zz_perf_select ON app.zz_perf USING ((SELECT app.has_permission('vouchers.view')) AND app.has_permission('accounts.view'))",
      );
      expect(await perRowCalls(c)).toEqual(["zz_perf.zz_perf_select"]);
      await c.query(
        "ALTER POLICY zz_perf_select ON app.zz_perf USING (company_id = app.current_company_id() AND (SELECT app.has_permission('vouchers.view')))",
      );
      expect(await perRowCalls(c)).toEqual([]);
      expect(await onceCalls(c)).toContain("zz_perf.zz_perf_select");
      // and a plain call in a WITH CHECK is found too
      await c.query(
        "CREATE POLICY zz_perf_ins ON app.zz_perf FOR INSERT TO app_runtime WITH CHECK (app.has_permission('x'))",
      );
      expect(await perRowCalls(c)).toEqual(["zz_perf.zz_perf_ins"]);
    });
  });
});

/** How many times has_permission() ran in the current transaction (functions are tracked for this transaction only). */
async function permissionCalls(s: Scenario): Promise<number> {
  await s.admin();
  const rows = await s.q<{ calls: string }>(
    "SELECT calls FROM pg_stat_xact_user_functions WHERE schemaname = 'app' AND funcname = 'has_permission'",
  );
  return rows.length === 0 ? 0 : Number(rows[0]?.calls);
}

/** A company with `rows` ledgers (arranged directly as the superuser, nothing audited), an Owner and a clerk who may not see the chart. */
async function arrange(s: Scenario, rows: number) {
  const owner = await s.user("perf-owner");
  const clerk = await s.user("perf-clerk");
  const company = await s.company("perf");
  await s.member(company, owner.id, "Owner");
  const clerkRole = await s.customRole(company, "Clerk without chart", ["company.view"]);
  await s.member(company, clerk.id, clerkRole);
  await s.admin();
  const group = await s.one<{ id: string }>(
    "INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1, 'Assets', 'asset') RETURNING id",
    [company],
  );
  await s.c.query(
    "INSERT INTO app.ledgers (company_id, group_id, name) SELECT $1, $2, 'Ledger ' || lpad(g::text, 4, '0') FROM generate_series(1, $3::int) g",
    [company, group.id, rows],
  );
  // count the calls of the functions the application's statements make (superuser setting; applies to the whole transaction)
  await s.c.query("SET LOCAL track_functions = 'all'");
  return { owner, clerk, company };
}

describe("what the once-per-statement form does at run time (the meaning is unchanged, the cost is not per row)", () => {
  it("a statement that reads 60 rows evaluates the permission once, and returns all 60 to a member who holds it", async () => {
    await scenario(async (s) => {
      const { owner, company } = await arrange(s, 60);
      await s.as(owner.id, company);
      const n = await s.one<{ n: number }>("SELECT count(*)::int AS n FROM app.ledgers");
      expect(n.n).toBe(60);
      // before the rewrite this was 60 (one call per row)
      expect(await permissionCalls(s)).toBe(1);
    });
  });

  it("SELF-TEST: the counter sees the per-row form (the same policy written the plain way calls the function once per row)", async () => {
    await scenario(async (s) => {
      const { owner, company } = await arrange(s, 25);
      await s.admin();
      // rolled back with the transaction: the shipped policy is not touched
      await s.c.query(
        "ALTER POLICY ledgers_select_company ON app.ledgers USING (company_id = app.current_company_id() AND app.has_permission('accounts.view'))",
      );
      await s.as(owner.id, company);
      expect((await s.one<{ n: number }>("SELECT count(*)::int AS n FROM app.ledgers")).n).toBe(25);
      expect(await permissionCalls(s)).toBe(25);
    });
  });

  it("a join and a second read in the same transaction cost one call per statement, not per row", async () => {
    await scenario(async (s) => {
      const { owner, company } = await arrange(s, 40);
      await s.as(owner.id, company);
      const joined = await s.one<{ n: number }>(
        "SELECT count(*)::int AS n FROM app.ledgers l JOIN app.account_groups g ON g.company_id = l.company_id AND g.id = l.group_id",
      );
      expect(joined.n).toBe(40);
      // the ledgers policy and the groups policy each call it: once per statement per table, never 40 times
      expect(await permissionCalls(s)).toBeLessThanOrEqual(2);
    });
  });

  it("a member without the permission still sees nothing (the check is evaluated, not skipped), and so does a user with no context", async () => {
    await scenario(async (s) => {
      const { clerk, company } = await arrange(s, 30);
      await s.as(clerk.id, company);
      expect((await s.one<{ n: number }>("SELECT count(*)::int AS n FROM app.ledgers")).n).toBe(0);
      expect(await permissionCalls(s)).toBeLessThanOrEqual(1);
      await s.as(undefined, company);
      expect((await s.one<{ n: number }>("SELECT count(*)::int AS n FROM app.ledgers")).n).toBe(0);
    });
  });

  it("a member of ANOTHER company, and a company id the user does not belong to, still see nothing", async () => {
    await scenario(async (s) => {
      const { owner, company } = await arrange(s, 20);
      const other = await s.company("perf-other");
      await s.as(owner.id, other);
      expect((await s.one<{ n: number }>("SELECT count(*)::int AS n FROM app.ledgers")).n).toBe(0);
      await s.as(owner.id, company);
      expect((await s.one<{ n: number }>("SELECT count(*)::int AS n FROM app.ledgers")).n).toBe(20);
    });
  });

  it("an expired or tampered token is still refused, once: no rows (the identity check runs inside the permission check)", async () => {
    await scenario(async (s) => {
      const { owner, company } = await arrange(s, 25);
      await s.as(owner.id, company);
      expect((await s.one<{ n: number }>("SELECT count(*)::int AS n FROM app.ledgers")).n).toBe(25);
      // a token that is not a token: the verified identity is NULL, so every policy denies
      await s.c.query("SELECT set_config('app.jwt', 'not-a-token', true)");
      expect((await s.one<{ n: number }>("SELECT count(*)::int AS n FROM app.ledgers")).n).toBe(0);
    });
  });

  it("the plan shows an InitPlan and no per-row call in the scan filter (structure, not timing)", async () => {
    await scenario(async (s) => {
      const { owner, company } = await arrange(s, 5);
      await s.as(owner.id, company);
      for (const table of ["voucher_lines", "vouchers", "ledgers", "audit_log", "invoices", "stock_movements"]) {
        const plan = await s.one<{ "QUERY PLAN": unknown }>(`EXPLAIN (FORMAT JSON) SELECT count(*) FROM app.${table}`);
        const text = JSON.stringify(plan["QUERY PLAN"]);
        expect(text, `${table}: the permission is an InitPlan`).toContain("InitPlan");
        expect(text, `${table}: no per-row call in a filter`).not.toMatch(
          /"(Filter|Index Cond|Recheck Cond)":"[^"]*has_permission/,
        );
      }
    });
  });
});
