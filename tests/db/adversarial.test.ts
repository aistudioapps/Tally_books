/**
 * SD-02 adversarial set (AC-9; D-044; docs/sd-02-compromised-application.md). Real PostgreSQL.
 *
 * Premise: an attacker can run ARBITRARY SQL as `app_runtime` (SQL injection, a compromised application, a leaked
 * DATABASE_URL). These tests do NOT claim row-level security stops that attacker. They pin, in two halves:
 *   1. WHAT REMAINS POSSIBLE (documented, deliberate): the attacker can claim to be any user and any company and then
 *      do exactly what that user could do through the reviewed functions;
 *   2. WHAT IS STILL IMPOSSIBLE (the actual protection): everything the least-privilege design takes away.
 * If half 1 ever stops being true something changed (good, update the docs); if half 2 breaks, that is a finding.
 */
import { describe, expect, it } from "vitest";
import { inRolledBackTx, mintToken, newToken, scenario, tryStatement, type Scenario } from "./support/db";

/** The documented guardrail limitation (SD-02) exists in the trusted-context mode: the scenario is switched to it INSIDE its rolled-back transaction. */
const trusted = <T>(fn: (s: Scenario) => Promise<T>) => scenario(fn, { identity: "trusted_context" });

async function world(s: Scenario) {
  const [owner, viewer, victim] = [await s.user("owner"), await s.user("viewer"), await s.user("victim")];
  const [co, victimCo] = [await s.company("a"), await s.company("victim")];
  await s.member(co, owner.id, "Owner");
  await s.member(co, viewer.id, "Viewer");
  await s.member(victimCo, victim.id, "Owner");
  return { owner, viewer, victim, co, victimCo };
}

describe("1. WHAT REMAINS POSSIBLE in the TRUSTED-CONTEXT mode when the application is compromised (documented limitation, SD-02; the strong mode closes it: verified-identity.test.ts)", () => {
  it("the attacker can claim ANY user and company: the victim's data becomes readable", async () => {
    await trusted(async (s) => {
      const w = await world(s);
      await s.as(w.victim.id, w.victimCo); // forged context: no session, no membership check outside the database
      const members = await s.q("SELECT user_id FROM app.memberships WHERE company_id = $1", [w.victimCo]);
      expect(members).toEqual([{ user_id: w.victim.id }]);
      expect((await s.q("SELECT id FROM app.companies")).length).toBe(1);
    });
  });

  it("...and act through the reviewed functions with that user's full rights (here: an Owner invites an attacker as Admin)", async () => {
    await trusted(async (s) => {
      const w = await world(s);
      await s.as(w.victim.id, w.victimCo);
      const t = newToken();
      expect(
        await s.kg("SELECT app.create_invitation('attacker@example.test',$1,$2,24)", [await s.roleId("Admin"), t.hash]),
      ).toBe("OK");
      expect(await s.kg("SELECT app.create_custom_role('Backdoor',$1)", [["company.view"]])).toBe("OK");
    });
  });

  it("an injected set_config() inside ONE read query re-targets every later statement of the transaction", async () => {
    await trusted(async (s) => {
      const w = await world(s);
      await s.as(w.viewer.id, w.co);
      // what string-built SQL would allow: 'x' || (SELECT set_config(...)) smuggled into a harmless-looking statement
      await s.q("SELECT set_config('app.user_id', $1, true)", [w.victim.id]);
      await s.q("SELECT set_config('app.company_id', $1, true)", [w.victimCo]);
      expect((await s.q("SELECT app.is_member($1) AS m", [w.victimCo]))[0]).toEqual({ m: true });
    });
  });

  it("the attacker can switch off the role's own timeouts (guard rails against runaway queries, not a boundary): a DoS lever, not a data lever", async () => {
    // PostgreSQL lets an ordinary role change ITS OWN session defaults. Rolled back here (ALTER ROLE ... SET is transactional).
    await inRolledBackTx("runtime", {}, async (c) => {
      expect(await tryStatement(c, "ALTER ROLE app_runtime SET statement_timeout = 0")).toBe("OK");
      expect(await tryStatement(c, "SET statement_timeout = 0")).toBe("OK");
      // what it still cannot change about itself:
      expect(await tryStatement(c, "ALTER ROLE app_runtime BYPASSRLS")).toBe("42501");
      expect(await tryStatement(c, "ALTER ROLE app_runtime SUPERUSER")).toBe("42501");
      expect(await tryStatement(c, "ALTER ROLE app_runtime CREATEROLE")).toBe("42501");
    });
  });

  it("the audit row still records the LOGIN role that did it (the forged actor id is visible, the channel is not hidden)", async () => {
    await inRolledBackTx("admin", {}, async (c) => {
      await c.query("SET LOCAL session_replication_role = replica");
      const [u, co] = [crypto.randomUUID(), crypto.randomUUID()];
      await c.query("INSERT INTO app.users (id,email) VALUES ($1,$2)", [u, `v-${u.slice(0, 8)}@example.test`]);
      await c.query("INSERT INTO app.companies (id,name) VALUES ($1,'V')", [co]);
      await c.query(
        "INSERT INTO app.memberships (company_id,user_id,role_id,status) SELECT $1,$2,id,'active' FROM app.roles WHERE company_id IS NULL AND name='Owner'",
        [co, u],
      );
      await c.query("SET LOCAL session_replication_role = origin");
      await c.query(
        "SELECT set_config('app.user_id',$1,true), set_config('app.company_id',$2,true), set_config('app.jwt',$3,true)",
        [u, co, mintToken({ sub: u })],
      );
      await c.query("SET LOCAL ROLE app_runtime");
      await c.query("SELECT app.update_company_profile('Forged edit', NULL)");
      const { rows } = await c.query(
        "SELECT actor_user_id, db_role FROM app.audit_log WHERE company_id = $1 AND entity_type = 'companies'",
        [co],
      );
      expect(rows[0].actor_user_id).toBe(u); // the claimed identity
      expect(rows[0].db_role).toBe("supabase_admin"); // the real login role of THIS test connection (app_runtime in production)
    });
  });
});

describe("2. WHAT IS STILL IMPOSSIBLE with arbitrary SQL as app_runtime (the real protection)", () => {
  it("cannot exceed the claimed user's permissions: a forged VIEWER cannot create years, roles, invitations or change members", async () => {
    await scenario(async (s) => {
      const w = await world(s);
      await s.as(w.viewer.id, w.co);
      expect(await s.kg("SELECT app.create_financial_year('x','2026-04-01','2027-03-31')")).toBe("kg_forbidden");
      expect(await s.kg("SELECT app.create_custom_role('x',$1)", [["company.view"]])).toBe("kg_forbidden");
      expect(
        await s.kg("SELECT app.create_invitation('a@b.test',$1,$2,24)", [await s.roleId("Viewer"), newToken().hash]),
      ).toBe("kg_forbidden");
      expect(await s.kg("SELECT app.change_member_role($1,$2)", [w.owner.id, await s.roleId("Viewer")])).toBe(
        "kg_forbidden",
      );
      expect(await s.kg("SELECT app.update_company_profile('x', NULL)")).toBe("kg_forbidden");
    });
  });

  it("cannot write any authorisation, accounting-structure, invitation or audit table directly", async () => {
    await scenario(async (s) => {
      const w = await world(s);
      await s.as(w.owner.id, w.co);
      const attempts = [
        "UPDATE app.memberships SET role_id = (SELECT id FROM app.roles WHERE name = 'Owner' AND company_id IS NULL)",
        "INSERT INTO app.memberships (company_id, user_id, role_id, status) VALUES (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'active')",
        "UPDATE app.roles SET permissions = ARRAY['fy.unlock']",
        "INSERT INTO app.companies (name) VALUES ('mine')",
        "UPDATE app.companies SET name = 'x'",
        "UPDATE app.financial_years SET status = 'open'",
        "UPDATE app.invitations SET status = 'accepted'",
        "DELETE FROM app.audit_log",
        "INSERT INTO app.audit_log (source, action, entity_type) VALUES ('app','fake.event','x')",
        "UPDATE app.users SET is_active = false",
        "UPDATE app.users SET email = 'forged@example.test'",
        // Phase 3d (D-068): the credit/debit note tables are written only by the reviewed functions
        "UPDATE app.credit_debit_notes SET reason = 'forged reason'",
        "DELETE FROM app.credit_debit_notes",
        "INSERT INTO app.credit_debit_note_lines (voucher_id, line_no, company_id, original_voucher_id, original_line_no, mode, description, amount, ledger_id) VALUES (gen_random_uuid(), 1, gen_random_uuid(), gen_random_uuid(), 1, 'amount', 'x', 1, gen_random_uuid())",
        "DELETE FROM app.credit_debit_note_tax_lines",
        "TRUNCATE app.credit_debit_notes CASCADE",
      ];
      for (const sql of attempts) expect(await s.kg(sql), sql).toBe("42501");
    });
  });

  it("cannot read invitation redemption hashes, auth data, secrets or other schemas", async () => {
    await scenario(async (s) => {
      const w = await world(s);
      await s.as(w.owner.id, w.co);
      for (const sql of [
        "SELECT token_hash FROM app.invitations",
        "SELECT * FROM app.invitations",
        "SELECT encrypted_password FROM auth.users",
        "SELECT * FROM auth.refresh_tokens",
        "SELECT * FROM vault.decrypted_secrets",
        "SELECT * FROM app_meta._prisma_migrations",
        "SELECT rolpassword FROM pg_authid",
        "SELECT passwd FROM pg_shadow",
      ])
        expect(await s.kg(sql), sql).toBe("42501");
    });
  });

  it("cannot call internal helpers or trigger functions, nor take another role (owner/definer/superuser) or change privileged settings", async () => {
    await scenario(async (s) => {
      const w = await world(s);
      await s.as(w.owner.id, w.co);
      for (const sql of [
        "SELECT app.assert_actor('company.view')",
        "SELECT app.caller_covers(ARRAY['company.view'])",
        "SELECT app.is_owner_role(gen_random_uuid())",
        "SELECT app.audit_capture()",
        "SELECT app.credit_debit_note_check(gen_random_uuid(), gen_random_uuid(), true)", // the internal cap check of a note (D-068)
        "SET session_replication_role = replica", // would disable every trigger: superuser-only
        "ALTER ROLE app_runtime BYPASSRLS",
        "ALTER TABLE app.audit_log DISABLE TRIGGER audit_log_no_update_delete",
        "ALTER TABLE app.users DISABLE ROW LEVEL SECURITY",
        "DROP TRIGGER audit_capture ON app.memberships",
        "CREATE FUNCTION app.evil() RETURNS int LANGUAGE sql AS 'select 1'",
        "CREATE SCHEMA evil",
        "COPY app.users TO PROGRAM 'cat'",
        "CREATE EXTENSION http",
      ])
        expect(await s.kg(sql), sql).not.toBe("OK");
      // A GRANT by a non-owner does not error, it silently does nothing (a warning only): assert the EFFECT.
      expect(await s.kg("GRANT ALL ON app.audit_log TO app_runtime")).toBe("OK");
      expect(await s.kg("GRANT ALL ON app.roles TO app_runtime")).toBe("OK");
      await s.admin();
      const [g] = await s.q<{ audit: boolean; roles: boolean }>(
        "SELECT has_table_privilege('app_runtime','app.audit_log','UPDATE,DELETE,INSERT') AS audit, has_table_privilege('app_runtime','app.roles','UPDATE,INSERT,DELETE') AS roles",
      );
      expect(g).toEqual({ audit: false, roles: false });
      await s.as(w.owner.id, w.co);
      // `SET row_security = off` is allowed to anyone, but it does not bypass anything: for a non-BYPASSRLS role it turns
      // a query on a table with row security into an ERROR instead of returning every row.
      expect(await s.kg("SET row_security = off")).toBe("OK");
      expect(await s.kg("SELECT count(*) FROM app.users")).toBe("42501");
      expect(await s.kg("SET row_security = on")).toBe("OK");
      // ...and none of them actually worked: the privileged state is intact
      await s.admin();
      const [r] = await s.q<{ bypass: boolean; policies: number }>(
        "SELECT (SELECT rolbypassrls FROM pg_roles WHERE rolname = 'app_runtime') AS bypass, (SELECT count(*)::int FROM pg_policies WHERE schemaname = 'app') AS policies",
      );
      expect(r).toEqual({ bypass: false, policies: 145 }); // 69 + the four company_policies policies (D-061) + 25 for items and stock (D-064) + 20 for GST (D-065) + 15 for quotations and orders (Phase 3c) + 12 for credit/debit notes (Phase 3d, D-068)
      // (SET ROLE is covered on a REAL app_runtime connection below: from a superuser session it would be allowed)
    });
  });

  it("cannot escalate through a custom role, an invitation or a membership change beyond the permissions of the claimed user", async () => {
    await scenario(async (s) => {
      const w = await world(s);
      const admin = await s.user("admin");
      await s.member(w.co, admin.id, "Admin");
      await s.as(admin.id, w.co); // a forged ADMIN: the most an attacker could claim without an Owner
      expect(await s.kg("SELECT app.create_custom_role('Esc',$1)", [["fy.unlock"]])).toBe("kg_forbidden");
      expect(
        await s.kg("SELECT app.create_invitation('a@b.test',$1,$2,24)", [await s.roleId("Owner"), newToken().hash]),
      ).toBe("kg_forbidden");
      expect(await s.kg("SELECT app.change_member_role($1,$2)", [w.viewer.id, await s.roleId("Owner")])).toBe(
        "kg_forbidden",
      );
      expect(await s.kg("SELECT app.change_member_role($1,$2)", [w.owner.id, await s.roleId("Viewer")])).toBe(
        "kg_forbidden",
      ); // demote an Owner
      expect(await s.kg("SELECT app.set_member_status($1,'suspended')", [w.owner.id])).toBe("kg_forbidden");
      expect(
        await s.kg(
          "SELECT app.set_financial_year_status(gen_random_uuid(),'open','a long enough reason for the test run')",
        ),
      ).toBe("kg_forbidden");
    });
  });

  it("existence is not leaked across tenants by errors: the same name or label in another company is simply allowed", async () => {
    await scenario(async (s) => {
      const w = await world(s);
      await s.as(w.victim.id, w.victimCo);
      await s.q("SELECT app.create_custom_role('Shared Name', $1)", [["company.view"]]);
      await s.q("SELECT app.create_financial_year('2026-27','2026-04-01','2027-03-31')");
      await s.as(w.owner.id, w.co);
      expect(await s.kg("SELECT app.create_custom_role('Shared Name', $1)", [["company.view"]])).toBe("OK"); // no 'already exists' oracle
      expect(await s.kg("SELECT app.create_financial_year('2026-27','2026-04-01','2027-03-31')")).toBe("OK");
    });
  });

  it("through a REAL app_runtime connection the same refusals hold (not only via SET ROLE from a superuser session)", async () => {
    await inRolledBackTx("runtime", { userId: "00000000-0000-4000-8000-000000000001" }, async (c) => {
      for (const role of ["app_definer", "app_owner", "supabase_admin", "postgres"]) {
        expect(await tryStatement(c, `SET ROLE ${role}`), role).toBe("42501");
      }
      expect(await tryStatement(c, "SET session_replication_role = replica")).toBe("42501");
      expect(await tryStatement(c, "UPDATE app.roles SET permissions = '{}'")).toBe("42501");
      expect(await tryStatement(c, "SELECT token_hash FROM app.invitations")).toBe("42501");
      expect(await tryStatement(c, "CREATE EXTENSION http")).toBe("42501");
    });
  });
});
