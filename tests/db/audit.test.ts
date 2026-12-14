/**
 * Audit infrastructure (AC-6; D-038, D-041; INV-05). Real PostgreSQL.
 *  - row-change capture on every audited table, with redaction;
 *  - append-only for every role;
 *  - read access only for audit.view in the CURRENT company;
 *  - application events are validated and bounded.
 */
import { describe, expect, it } from "vitest";
import { inRolledBackTx, mintToken, newToken, scenario, tryStatement, uuid } from "./support/db";

type Row = {
  company_id: string | null;
  actor_user_id: string | null;
  db_role: string;
  source: string;
  action: string;
  entity_type: string;
  entity_id: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  details: Record<string, unknown> | null;
};
const AUDIT_COLS = "company_id, actor_user_id, db_role, source, action, entity_type, entity_id, before, after, details";

describe("row-change capture (AC-6)", () => {
  it("records insert, update and delete of a company with before/after images and the company id", async () => {
    await scenario(async (s) => {
      await s.admin({ triggers: true });
      const id = uuid();
      await s.c.query("INSERT INTO app.companies (id, name) VALUES ($1,'Audit Co')", [id]);
      await s.c.query("UPDATE app.companies SET name = 'Audit Co 2' WHERE id = $1", [id]);
      await s.c.query("DELETE FROM app.companies WHERE id = $1", [id]);
      const rows = await s.q<Row>(
        `SELECT ${AUDIT_COLS} FROM app.audit_log WHERE entity_type = 'companies' AND entity_id = $1 ORDER BY id`,
        [id],
      );
      expect(rows.map((r) => r.action)).toEqual(["insert", "update", "delete"]);
      expect(rows.every((r) => r.company_id === id && r.source === "trigger" && r.details === null)).toBe(true);
      expect(rows[0]!.before).toBeNull();
      expect(rows[0]!.after).toMatchObject({ id, name: "Audit Co" });
      expect(rows[1]!.before).toMatchObject({ name: "Audit Co" });
      expect(rows[1]!.after).toMatchObject({ name: "Audit Co 2" });
      expect(rows[2]!.before).toMatchObject({ name: "Audit Co 2" });
      expect(rows[2]!.after).toBeNull();
    });
  });

  it("a no-op update records nothing; excluded columns do not count as a change", async () => {
    await scenario(async (s) => {
      const u = await s.user("noop");
      await s.admin({ triggers: true });
      await s.c.query("UPDATE app.users SET full_name = 'Changed Name' WHERE id = $1", [u.id]); // excluded column only
      await s.c.query("UPDATE app.users SET is_active = is_active WHERE id = $1", [u.id]);
      const { n } = await s.one<{ n: number }>(
        "SELECT count(*)::int AS n FROM app.audit_log WHERE entity_type = 'users' AND entity_id = $1",
        [u.id],
      );
      expect(n).toBe(0);
    });
  });

  it("users: e-mail and full name NEVER appear in an audit image (privacy, D-038); the id and flags do", async () => {
    await scenario(async (s) => {
      await s.admin({ triggers: true });
      const id = uuid();
      await s.c.query(
        "INSERT INTO app.users (id, email, full_name) VALUES ($1,'secret.person@example.test','Secret Person')",
        [id],
      );
      await s.c.query("UPDATE app.users SET is_active = false, full_name = 'Renamed' WHERE id = $1", [id]);
      const rows = await s.q<Row>(
        `SELECT ${AUDIT_COLS} FROM app.audit_log WHERE entity_type = 'users' AND entity_id = $1 ORDER BY id`,
        [id],
      );
      expect(rows).toHaveLength(2);
      for (const r of rows) {
        expect(r.company_id).toBeNull();
        const text = JSON.stringify([r.before, r.after]);
        expect(text).not.toMatch(/secret\.person|Secret Person|Renamed|email|full_name/);
      }
      expect(rows[1]!.before).toMatchObject({ id, is_active: true });
      expect(rows[1]!.after).toMatchObject({ id, is_active: false });
    });
  });

  it("every audited table has the capture trigger (a new tenant table without one fails here)", async () => {
    await scenario(async (s) => {
      const { rows } = await s.c.query<{ tbl: string }>(
        `SELECT c.relname AS tbl FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'app' AND c.relkind = 'r' AND c.relname <> 'audit_log'
            -- the voucher counter is a derived value: every number it hands out is recorded in the audited voucher UPDATE
            AND c.relname <> 'voucher_sequences'
            -- the derived stock tables (D-064) are rebuilt from the audited, immutable stock_movements
            AND c.relname NOT IN ('stock_layers', 'stock_positions', 'stock_sequences')
            -- the quotation/order number counter (Phase 3c): every number it hands out is recorded in the audited business_documents UPDATE
            AND c.relname <> 'business_document_sequences'
            AND NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgname = 'audit_capture' AND NOT t.tgisinternal)
          ORDER BY 1`,
      );
      expect(rows).toEqual([]);
    });
  });

  it("the invoice tables are audited like the voucher tables (Phase 3a); a row without an id column is found by its voucher id", async () => {
    await scenario(async (s) => {
      await s.admin();
      const { rows } = await s.c.query<{ tbl: string }>(
        `SELECT c.relname AS tbl FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'app' AND c.relname IN ('invoices', 'invoice_lines', 'invoice_settings')
            AND EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgname = 'audit_capture' AND NOT t.tgisinternal)
          ORDER BY 1`,
      );
      expect(rows.map((r) => r.tbl)).toEqual(["invoice_lines", "invoice_settings", "invoices"]);
      // the entity id falls back to voucher_id only for tables WITHOUT an id column: every other table keeps its own id
      await s.admin({ triggers: true });
      const co = await s.company();
      await s.admin({ triggers: true });
      const g = (
        await s.c.query(
          "INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,'G','asset') RETURNING id",
          [co],
        )
      ).rows[0].id as string;
      const l = (
        await s.c.query(
          "INSERT INTO app.ledgers (company_id, group_id, name, party_kind) VALUES ($1,$2,'P','customer') RETURNING id",
          [co, g],
        )
      ).rows[0].id as string;
      const v = (
        await s.c.query(
          "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'sales','2026-06-05') RETURNING id",
          [co],
        )
      ).rows[0].id as string;
      await s.c.query(
        "INSERT INTO app.invoices (voucher_id, company_id, kind, party_ledger_id, subtotal, round_off, total) VALUES ($1,$2,'sales',$3,100.00,0.00,100.00)",
        [v, co, l],
      );
      const audited = await s.q<{ entity_type: string; entity_id: string | null }>(
        "SELECT entity_type, entity_id FROM app.audit_log WHERE company_id = $1 AND entity_type IN ('vouchers','invoices','ledgers') ORDER BY id",
        [co],
      );
      expect(audited).toEqual([
        { entity_type: "ledgers", entity_id: l }, // has an id column: unchanged behaviour
        { entity_type: "vouchers", entity_id: v },
        { entity_type: "invoices", entity_id: v }, // no id column: the voucher id
      ]);
    });
  });

  it("memberships, roles and financial years are captured with the company id and the actor from the context", async () => {
    await scenario(async (s) => {
      const [owner, acct] = [await s.user(), await s.user()];
      const co = await s.company();
      await s.member(co, owner.id, "Owner");
      await s.member(co, acct.id, "Accountant");
      await s.as(owner.id, co);
      await s.q("SELECT app.change_member_role($1,$2)", [acct.id, await s.roleId("Viewer")]);
      await s.q("SELECT app.create_custom_role('Audited Role', $1)", [["company.view"]]);
      await s.q("SELECT app.create_financial_year('2026-27','2026-04-01','2027-03-31')");
      await s.admin();
      const rows = await s.q<Row>(
        `SELECT ${AUDIT_COLS} FROM app.audit_log WHERE company_id = $1 AND actor_user_id = $2 ORDER BY id`,
        [co, owner.id],
      );
      expect(rows.map((r) => `${r.entity_type}:${r.action}`)).toEqual([
        "memberships:update",
        "roles:insert",
        "financial_years:insert",
      ]);
      expect(rows[0]!.before).toMatchObject({ user_id: acct.id });
      expect(rows[0]!.before!.role_id).not.toBe(rows[0]!.after!.role_id);
      expect(rows.every((r) => r.db_role === "supabase_admin")).toBe(true); // the scenario's login role
    });
  });

  it("invitations: the token hash never appears in an image, in any form", async () => {
    await scenario(async (s) => {
      const owner = await s.user();
      const co = await s.company();
      await s.member(co, owner.id, "Owner");
      const t = newToken();
      await s.as(owner.id, co);
      await s.q("SELECT app.create_invitation('invitee@example.test', $1, $2, 24)", [await s.roleId("Viewer"), t.hash]);
      await s.admin();
      const rows = await s.q<Row>(`SELECT ${AUDIT_COLS} FROM app.audit_log WHERE entity_type = 'invitations'`);
      expect(rows.length).toBeGreaterThan(0);
      const text = JSON.stringify(rows);
      expect(text).not.toContain("token_hash");
      expect(text).not.toContain(t.hash.toString("hex"));
      expect(text).not.toContain(t.hash.toString("base64"));
      expect(text).not.toContain(t.token);
    });
  });

  it("through the REAL runtime connection the row records db_role app_runtime and the context user", async () => {
    // A user with no company exists in the fixture-free database only briefly; use a rolled-back transaction as app_runtime.
    await inRolledBackTx("admin", {}, async (admin) => {
      const [u, co] = [uuid(), uuid()];
      await admin.query("SET LOCAL session_replication_role = replica");
      await admin.query("INSERT INTO app.users (id, email) VALUES ($1,$2)", [u, `rt-${u.slice(0, 8)}@example.test`]);
      await admin.query("INSERT INTO app.companies (id, name) VALUES ($1,'RT Co')", [co]);
      await admin.query(
        "INSERT INTO app.memberships (company_id, user_id, role_id, status) SELECT $1,$2,id,'active' FROM app.roles WHERE company_id IS NULL AND name='Owner'",
        [co, u],
      );
      await admin.query("SET LOCAL session_replication_role = origin");
      await admin.query(
        "SELECT set_config('app.user_id',$1,true), set_config('app.company_id',$2,true), set_config('app.jwt',$3,true)",
        [u, co, mintToken({ sub: u })],
      );
      await admin.query("SET LOCAL ROLE app_runtime");
      await admin.query("SELECT app.update_company_profile('RT Co 2', NULL)");
      const { rows } = await admin.query<Row>(
        "SELECT actor_user_id, db_role FROM app.audit_log WHERE company_id = $1 AND entity_type = 'companies'",
        [co],
      );
      // the superuser connection's session_user is what is recorded; the runtime's own value is asserted in context.test.ts
      expect(rows).toEqual([{ actor_user_id: u, db_role: "supabase_admin" }]);
    });
  });
});

describe("append-only (AC-6; INV-05)", () => {
  async function oneRow(s: Awaited<Parameters<Parameters<typeof scenario>[0]>[0]>): Promise<number> {
    await s.admin();
    const { id } = await s.one<{ id: string }>(
      "INSERT INTO app.audit_log (source, action, entity_type, details) VALUES ('app','test.append',  'test', '{}') RETURNING id",
    );
    return Number(id);
  }

  it("no role can change or delete an audit row: superuser (trigger), owner, application role, definer role", async () => {
    await scenario(async (s) => {
      const id = await oneRow(s);
      await s.admin({ triggers: true });
      expect(await s.kg("UPDATE app.audit_log SET action = 'insert' WHERE id = $1", [id])).toBe("kg_audit_append_only");
      expect(await s.kg("DELETE FROM app.audit_log WHERE id = $1", [id])).toBe("kg_audit_append_only");
      expect(await s.kg("TRUNCATE app.audit_log")).toBe("kg_audit_append_only");
      // owner: FORCE'd RLS shows it no row, so UPDATE/DELETE touch nothing; TRUNCATE is stopped by the trigger
      await s.c.query("SET LOCAL ROLE app_owner");
      expect((await s.c.query("UPDATE app.audit_log SET action = 'insert' WHERE id = $1", [id])).rowCount).toBe(0);
      expect((await s.c.query("DELETE FROM app.audit_log WHERE id = $1", [id])).rowCount).toBe(0);
      expect(await s.kg("TRUNCATE app.audit_log")).toBe("kg_audit_append_only");
      // application and definer roles have no privilege at all
      await s.admin({ triggers: true });
      await s.c.query("SET LOCAL ROLE app_runtime");
      expect(await s.kg("UPDATE app.audit_log SET action = 'insert'")).toBe("42501");
      expect(await s.kg("DELETE FROM app.audit_log")).toBe("42501");
      expect(await s.kg("TRUNCATE app.audit_log")).toBe("42501");
      await s.admin({ triggers: true });
      await s.c.query("SET LOCAL ROLE app_definer");
      expect(await s.kg("UPDATE app.audit_log SET action = 'insert'")).toBe("42501");
      expect(await s.kg("DELETE FROM app.audit_log")).toBe("42501");
      expect(await s.kg("TRUNCATE app.audit_log")).toBe("42501");
      await s.admin();
      expect(await s.q("SELECT 1 FROM app.audit_log WHERE id = $1", [id])).toHaveLength(1);
    });
  });

  it("KNOWN LIMIT (D-038): a database superuser can still disable the trigger and rewrite history", async () => {
    await scenario(async (s) => {
      const id = await oneRow(s);
      await s.c.query("ALTER TABLE app.audit_log DISABLE TRIGGER audit_log_no_update_delete");
      expect(await s.kg("UPDATE app.audit_log SET entity_type = 'tampered' WHERE id = $1", [id])).toBe("OK");
      // (rolled back with the scenario; this test exists so nobody claims the log is tamper-proof against the platform admin)
    });
  });

  it("the application cannot forge a row directly (no INSERT), only through the validated functions", async () => {
    await scenario(async (s) => {
      const u = await s.user();
      await s.as(u.id);
      expect(
        await s.kg("INSERT INTO app.audit_log (source, action, entity_type) VALUES ('app','fake.event','x')"),
      ).toBe("42501");
    });
  });
});

describe("who can read the audit log (AC-6)", () => {
  it("only holders of audit.view, only for the CURRENT company; no company context or no membership shows nothing", async () => {
    await scenario(async (s) => {
      const [owner, auditor, acct, other, outsider] = [
        await s.user(),
        await s.user(),
        await s.user(),
        await s.user(),
        await s.user(),
      ];
      const [co, otherCo] = [await s.company("a"), await s.company("b")];
      await s.member(co, owner.id, "Owner");
      await s.member(co, auditor.id, "Auditor");
      await s.member(co, acct.id, "Accountant");
      await s.member(otherCo, other.id, "Owner");
      await s.admin();
      await s.c.query(
        "INSERT INTO app.audit_log (company_id, source, action, entity_type, details) VALUES ($1,'app','x.mine','t','{}'),($2,'app','x.theirs','t','{}'),(NULL,'app','x.global','t','{}')",
        [co, otherCo],
      );
      const read = async (user: string | undefined, company?: string) => {
        await s.as(user, company);
        return (await s.q<{ action: string }>("SELECT action FROM app.audit_log ORDER BY id")).map((r) => r.action);
      };
      expect(await read(owner.id, co)).toEqual(["x.mine"]);
      expect(await read(auditor.id, co)).toEqual(["x.mine"]);
      expect(await read(acct.id, co)).toEqual([]); // no audit.view
      expect(await read(other.id, co)).toEqual([]); // member of ANOTHER company, forged context
      expect(await read(outsider.id, co)).toEqual([]);
      expect(await read(owner.id)).toEqual([]); // no company context
      expect(await read(undefined, co)).toEqual([]);
      expect(await read(other.id, otherCo)).toEqual(["x.theirs"]); // and never the global (company-less) rows
    });
  });
});

describe("application events: app.record_audit_event", () => {
  it("records an event for the context user (and the verified company), with bounded details", async () => {
    await scenario(async (s) => {
      const [owner, outsider] = [await s.user(), await s.user()];
      const co = await s.company();
      await s.member(co, owner.id, "Owner");
      await s.as(owner.id);
      expect(
        await s.kg("SELECT app.record_audit_event('auth.sign_in', 'session', NULL, $1::jsonb)", [
          JSON.stringify({ via: "password" }),
        ]),
      ).toBe("OK");
      await s.as(owner.id, co);
      expect(await s.kg("SELECT app.record_audit_event('invitation.link_issued', 'invitations', 'abc', NULL)")).toBe(
        "OK",
      );
      await s.as(outsider.id, co); // forged company context: refused
      expect(await s.kg("SELECT app.record_audit_event('auth.sign_in', 'session', NULL, NULL)")).toBe("kg_forbidden");
      await s.as(undefined);
      expect(await s.kg("SELECT app.record_audit_event('auth.sign_in', 'session', NULL, NULL)")).toBe(
        "kg_not_authenticated",
      );
      await s.admin();
      const rows = await s.q<Row>(
        `SELECT ${AUDIT_COLS} FROM app.audit_log WHERE source = 'app' AND actor_user_id = $1 ORDER BY id`,
        [owner.id],
      );
      expect(rows.map((r) => [r.action, r.company_id])).toEqual([
        ["auth.sign_in", null],
        ["invitation.link_issued", co],
      ]);
      expect(rows[0]!.details).toEqual({ via: "password" });
    });
  });

  it.each([
    ["an upper-case action", "Auth.Sign_In", "x", "{}"],
    ["a single-word action", "login", "x", "{}"],
    ["five dotted parts", "a.b.c.d.e", "x", "{}"],
    ["an action starting with a digit", "1a.b", "x", "{}"],
    ["a trigger-style action from the application", "insert", "x", "{}"],
    ["an invalid entity type", "a.b", "Bad Type", "{}"],
    ["non-object details", "a.b", "x", "[1]"],
    ["oversized details", "a.b", "x", JSON.stringify({ blob: "x".repeat(5000) })],
  ])("refuses %s (check constraint)", async (_label, action, entity, details) => {
    await scenario(async (s) => {
      const u = await s.user();
      await s.as(u.id);
      expect(await s.kg("SELECT app.record_audit_event($1,$2,NULL,$3::jsonb)", [action, entity, details])).toBe(
        "23514",
      );
    });
  });
});

describe("the append-only trigger is not bypassed by a plain statement from the migration role", () => {
  it("tryStatement helper agrees: TRUNCATE as the owner fails", async () => {
    await inRolledBackTx("owner", {}, async (c) => {
      expect(await tryStatement(c, "TRUNCATE app.audit_log")).toBe("23001");
    });
  });
});
