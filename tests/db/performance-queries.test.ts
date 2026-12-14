/**
 * The application statements and the catalog objects changed by the performance workstream (docs/performance-baseline.md,
 * recommendations 2, 3 and 4), against the REAL PostgreSQL through the real modules. No timing is asserted: what is
 * checked is that the answers are right (and were wrong or unbounded before), and that the supporting objects exist.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { issueVerifiedUser as issueRaw, type VerifiedUser } from "../../src/lib/auth/verified-user.server";
import { disconnectPrismaForTests } from "../../src/lib/db/client.server";
import { resetServerEnvForTests } from "../../src/lib/env.server";
import { getAuditPage, parseAuditQuery } from "../../src/modules/audit";
import { createCompany } from "../../src/modules/companies";
import { getDashboard } from "../../src/modules/dashboard";
import { localUrl } from "../../scripts/db/lib.mjs";
import { mintToken, uuid, withClient } from "./support/db";

const issue = (f: { id: string; email: string | null; emailConfirmed: boolean }) =>
  issueRaw({ ...f, accessToken: mintToken({ sub: f.id }) });

const tag = uuid().slice(0, 8);
const ids = { users: [] as string[], companies: [] as string[] };
const unwrap = <T>(r: { ok: true; value: T } | { ok: false; token: string }): T => {
  if (!r.ok) throw new Error(`expected ok, got ${r.token}`);
  return r.value;
};
const make = async (label: string, fullName: string): Promise<VerifiedUser> => {
  const id = uuid();
  const email = `${label}-${tag}@example.test`;
  await withClient("admin", async (c) => {
    await c.query("SET session_replication_role = replica");
    await c.query("INSERT INTO app.users (id, email, full_name) VALUES ($1,$2,$3)", [id, email, fullName]);
  });
  ids.users.push(id);
  return issue({ id, email, emailConfirmed: true });
};

let owner: VerifiedUser;
let coDash: string, coActors: string, coCap: string;

beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", localUrl("app_runtime"));
  vi.stubEnv("AUTH_API_URL", "http://127.0.0.1:54321");
  resetServerEnvForTests();
  owner = await make("perfowner", "Pia Owner");
  coDash = unwrap(await createCompany(owner, { name: `Perf Dash ${tag}`, fyStartMonth: 4 }));
  coActors = unwrap(await createCompany(owner, { name: `Perf Actors ${tag}`, fyStartMonth: 4 }));
  coCap = unwrap(await createCompany(owner, { name: `Perf Cap ${tag}`, fyStartMonth: 4 }));
  ids.companies.push(coDash, coActors, coCap);
});

afterAll(async () => {
  await disconnectPrismaForTests();
  await withClient("admin", async (c) => {
    await c.query("SET session_replication_role = replica"); // test cleanup only: the audit log is append-only otherwise
    await c.query(
      "DELETE FROM app.audit_log WHERE company_id = ANY($1::uuid[]) OR actor_user_id = ANY($2::uuid[]) OR entity_id = ANY($3::text[])",
      [ids.companies, ids.users, [...ids.users, ...ids.companies]],
    );
    for (const table of ["company_policies", "financial_years", "memberships"]) {
      await c.query(`DELETE FROM app.${table} WHERE company_id = ANY($1::uuid[])`, [ids.companies]);
    }
    await c.query("DELETE FROM app.roles WHERE company_id = ANY($1::uuid[])", [ids.companies]);
    await c.query("DELETE FROM app.companies WHERE id = ANY($1::uuid[])", [ids.companies]);
    await c.query("DELETE FROM app.users WHERE id = ANY($1::uuid[])", [ids.users]);
  });
  vi.unstubAllEnvs();
  resetServerEnvForTests();
});

describe("Dashboard recent activity: the newest rows by NUMBER, not by text (recommendation 2)", () => {
  // Explicit ids far above anything the sequence has issued: they are the newest rows of this company by construction.
  const r = Math.floor(Math.random() * 90_000);
  const shorter = 9_000_000_000_000 + r; // 13 digits, text-larger
  const longer = 10_000_000_000_000 + r; // 14 digits, numerically larger
  const longest = longer + 1;

  it("ids of different lengths: the newest id comes first, however its digits compare as text", async () => {
    // As shipped, `ORDER BY id` resolved to the output column `id::text`, so a 13-digit id sorted AFTER a 14-digit one that
    // starts with 1 ('9...' > '1...' as text): the wrong rows were shown as the newest (and the whole log was sorted).
    await withClient("admin", async (c) => {
      for (const [id, name] of [
        [shorter, "a"],
        [longer, "b"],
        [longest, "c"],
      ] as const) {
        await c.query(
          `INSERT INTO app.audit_log (id, company_id, source, action, entity_type, entity_id)
           OVERRIDING SYSTEM VALUE VALUES ($1, $2, 'app', 'perf.probe', 'perf_probe', $3)`,
          [id, coDash, `dash-${name}`],
        );
      }
    });
    const view = await getDashboard(owner, coDash, new Date("2026-12-09T06:00:00Z"));
    expect(view).not.toBeNull();
    const shown = (view?.activity ?? []).map((a) => a.id);
    expect(shown.slice(0, 3)).toEqual([String(longest), String(longer), String(shorter)]);
    // and everything else is older still: the list is strictly descending as NUMBERS
    const asBig = shown.map((s) => BigInt(s));
    expect(asBig.every((v, i) => i === 0 || (asBig[i - 1] ?? 0n) > v)).toBe(true);
  });

  it("only this company's rows: another company's dashboard never shows them, and a non-member gets nothing", async () => {
    const stranger = await make("perfstranger", "Sam Stranger");
    const own = unwrap(await createCompany(stranger, { name: `Perf Own ${tag}`, fyStartMonth: 4 }));
    ids.companies.push(own);
    const view = await getDashboard(stranger, own, new Date("2026-12-09T06:00:00Z"));
    const shown = (view?.activity ?? []).map((a) => a.id);
    for (const probe of [shorter, longer, longest]) expect(shown).not.toContain(String(probe));
    // the other company's id is only a hint: not a member, the same nothing as a company that does not exist
    expect(await getDashboard(stranger, coDash, new Date("2026-12-09T06:00:00Z"))).toBeNull();
  });
});

describe("audit viewer, the list of people: one row per person, newest name, bounded (recommendation 3)", () => {
  const insert = async (rows: { actor: string | null; name: string | null; entity: string }[], company = coActors) =>
    withClient("admin", async (c) => {
      for (const r of rows) {
        await c.query(
          `INSERT INTO app.audit_log (company_id, actor_user_id, actor_name, source, action, entity_type)
           VALUES ($1, $2, $3, 'app', 'perf.probe', $4)`,
          [company, r.actor, r.name, r.entity],
        );
      }
    });

  it("a person is listed once however many rows they wrote; the NEWEST non-empty snapshot wins; unnamed and system rows add no names", async () => {
    const anna = uuid();
    const unnamed = uuid();
    await insert([
      { actor: anna, name: "Anna Old", entity: "perf_a" },
      { actor: anna, name: "Anna Rao", entity: "perf_a" },
      { actor: anna, name: null, entity: "perf_a" }, // a newer row WITHOUT a snapshot does not hide the last name
      { actor: unnamed, name: null, entity: "perf_a" },
      { actor: null, name: null, entity: "perf_a" }, // the system: not a person
      { actor: owner.id, name: null, entity: "perf_a" }, // no snapshot: today's name from the user's own record
    ]);
    const p = await getAuditPage(owner, coActors, parseAuditQuery({}));
    const byId = new Map((p?.actors ?? []).map((a) => [a.id, a]));
    expect(byId.get(anna)).toEqual({ id: anna, name: "Anna Rao", current: false });
    expect(byId.get(unnamed)).toEqual({ id: unnamed, name: "Unnamed user", current: false });
    // the owner's createCompany wrote rows with a snapshot too, so only assert the person is there, once
    expect([...byId.keys()].filter((k) => k === owner.id)).toHaveLength(1);
    // one entry per person: no duplicates, no null id
    expect(new Set(p?.actors.map((a) => a.id)).size).toBe(p?.actors.length);
    // sorted by name, as before
    const names = (p?.actors ?? []).map((a) => a.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
  });

  it("another company's people never appear", async () => {
    const foreign = uuid();
    await insert([{ actor: foreign, name: "Fiona Foreign", entity: "perf_foreign" }], coDash);
    const p = await getAuditPage(owner, coActors, parseAuditQuery({}));
    expect((p?.actors ?? []).map((a) => a.id)).not.toContain(foreign);
  });

  it("at most 200 people, whatever the size of the log", async () => {
    await withClient("admin", async (c) => {
      await c.query(
        `INSERT INTO app.audit_log (company_id, actor_user_id, actor_name, source, action, entity_type)
         SELECT $1, gen_random_uuid(), 'Cap person ' || lpad(g::text, 3, '0'), 'app', 'perf.probe', 'perf_cap'
           FROM generate_series(1, 205) g`,
        [coCap],
      );
    });
    const p = await getAuditPage(owner, coCap, parseAuditQuery({}));
    expect(p?.actors).toHaveLength(200);
  });
});

describe("the objects of the performance migration exist (catalog, not timing)", () => {
  it("the audit index for the list of people is the partial (company, person, id) index", async () => {
    const rows = await withClient(
      "admin",
      async (c) =>
        (
          await c.query(
            "SELECT indexdef FROM pg_indexes WHERE schemaname = 'app' AND indexname = 'audit_log_company_actor_idx'",
          )
        ).rows as { indexdef: string }[],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.indexdef).toMatch(/\(company_id, actor_user_id, id DESC\)/);
    expect(rows[0]?.indexdef).toMatch(/WHERE \(actor_user_id IS NOT NULL\)/);
  });

  it("the multi-column statistics object of voucher_lines (company, ledger) exists and was analysed", async () => {
    const rows = await withClient(
      "admin",
      async (c) =>
        (
          await c.query(
            `SELECT s.stxname, s.stxkind::text AS kinds, (SELECT count(*) FROM pg_statistic_ext_data d WHERE d.stxoid = s.oid)::int AS data
             FROM pg_statistic_ext s WHERE s.stxnamespace = 'app'::regnamespace AND s.stxname = 'voucher_lines_company_ledger_stx'`,
          )
        ).rows as { stxname: string; kinds: string; data: number }[],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.data).toBe(1);
  });
});
