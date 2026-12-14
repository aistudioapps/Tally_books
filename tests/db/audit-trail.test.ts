/**
 * The audit trail as the Chartered Accountant described it (D-063). Real PostgreSQL. Built to that description; these
 * tests make no statement of legal compliance.
 *   - COVERAGE: every table that holds business data is captured on insert, update and delete, and every secret-looking
 *     column stays out of the images (a catalogue gate: a new table or column that breaks the rule fails here);
 *   - WHO: `audit_log.actor_name` is the actor's name AT THE MOMENT of the event, a snapshot a later rename never rewrites;
 *   - RETENTION DATE: `app.set_audit_report_date` (a locked year only, `fy.manage`, audited, bounded), information only.
 * The viewer's query layer (filters, paging, export) is tested against the real application path in audit-viewer.test.ts.
 */
import { describe, expect, it } from "vitest";
import { scenario, type Scenario } from "./support/db";

/** Tables that are NOT row-captured, and why. Anything else in schema `app` must carry the trigger. */
const UNAUDITED: Record<string, string> = {
  audit_log: "it is the log itself (append-only, D-038)",
  voucher_sequences: "a derived counter: every number it hands out is recorded in the audited voucher UPDATE",
  // D-064: the three derived stock tables are rebuilt from the audited, immutable stock_movements (a test proves it).
  stock_layers: "FIFO layers: derived from the audited stock_movements",
  stock_positions: "running quantity and value: derived from the audited stock_movements",
  stock_sequences:
    "the posting-order counter: every number it hands out is recorded on the audited stock_movements row",
  // Phase 3c: the quotation/order number counter; every number it hands out is recorded on the audited business_documents row.
  business_document_sequences:
    "a derived counter: every number it hands out is recorded in the audited business_documents UPDATE that issues the document",
};

/** Business tables that must stay captured whatever else is added (a lower bound, not the whole catalogue). */
const MUST_BE_AUDITED = [
  "account_groups",
  "business_document_lines",
  "business_document_tax_lines",
  "business_documents",
  "companies",
  "company_policies",
  "credit_debit_note_lines",
  "credit_debit_note_tax_lines",
  "credit_debit_notes",
  "financial_years",
  "gst_registration",
  "gst_settings",
  "invitations",
  "invoice_lines",
  "invoice_settings",
  "invoice_tax_lines",
  "invoices",
  "items",
  "ledgers",
  "memberships",
  "party_tax_details",
  "roles",
  "stock_adjustment_lines",
  "stock_movements",
  "stock_settings",
  "tax_rates",
  "users",
  "voucher_lines",
  "voucher_number_formats",
  "voucher_reversals",
  "vouchers",
];

/** Columns the capture trigger must keep OUT of the images (privacy and secrets, D-038). */
const MUST_EXCLUDE: Record<string, string[]> = {
  users: ["email", "full_name"],
  invitations: ["token_hash"],
  auth_settings: ["jwt_ipad", "jwt_opad"],
};

const SECRETISH = /pass|secret|token|hash|ipad|opad|private/i;

describe("coverage: every business change is captured, secrets never are", () => {
  it("every table of schema app carries the enabled row-level AFTER INSERT OR UPDATE OR DELETE capture trigger, except the documented ones", async () => {
    await scenario(async (s) => {
      const rows = await s.q<{ tbl: string; tgtype: number | null; tgenabled: string | null }>(
        `SELECT c.relname AS tbl, t.tgtype::int AS tgtype, t.tgenabled::text AS tgenabled
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           LEFT JOIN pg_trigger t ON t.tgrelid = c.oid AND t.tgname = 'audit_capture' AND NOT t.tgisinternal
          WHERE n.nspname = 'app' AND c.relkind = 'r' ORDER BY 1`,
      );
      const names = rows.map((r) => r.tbl);
      for (const must of MUST_BE_AUDITED) expect(names, `table ${must} exists`).toContain(must);
      for (const [tbl, why] of Object.entries(UNAUDITED)) {
        expect(names, `${tbl} (${why})`).toContain(tbl);
        expect(rows.find((r) => r.tbl === tbl)?.tgtype, `${tbl} is deliberately not captured: ${why}`).toBeNull();
      }
      for (const r of rows.filter((x) => !(x.tbl in UNAUDITED))) {
        // tgtype bits: 1 = per row, 2 = BEFORE (must be clear: AFTER), 4 = INSERT, 8 = DELETE, 16 = UPDATE
        expect(r.tgtype, `${r.tbl}: capture trigger missing`).not.toBeNull();
        expect(r.tgtype! & 29, `${r.tbl}: must fire per row on insert, update and delete`).toBe(29);
        expect(r.tgtype! & 2, `${r.tbl}: must fire AFTER the change`).toBe(0);
        expect(r.tgenabled, `${r.tbl}: the trigger must be enabled for ordinary sessions`).toBe("O");
      }
    });
  });

  it("the documented unaudited tables are exactly those listed above: nothing else has been quietly excluded", async () => {
    await scenario(async (s) => {
      const rows = await s.q<{ tbl: string }>(
        `SELECT c.relname AS tbl FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'app' AND c.relkind = 'r'
            AND NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgname = 'audit_capture' AND NOT t.tgisinternal)
          ORDER BY 1`,
      );
      expect(rows.map((r) => r.tbl)).toEqual(Object.keys(UNAUDITED).sort());
    });
  });

  it("a column whose name looks like a secret is always one of the trigger's exclusion arguments; the known sensitive tables keep their exact exclusions", async () => {
    await scenario(async (s) => {
      const triggers = await s.q<{ tbl: string; def: string }>(
        `SELECT c.relname AS tbl, pg_get_triggerdef(t.oid) AS def
           FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'app' AND t.tgname = 'audit_capture' AND NOT t.tgisinternal`,
      );
      // "... EXECUTE FUNCTION app.audit_capture('email', 'full_name')" -> ["email", "full_name"]
      const argsOf = (def: string): string[] =>
        [...(/audit_capture\((.*)\)\s*$/.exec(def)?.[1] ?? "").matchAll(/'([^']*)'/g)].map((m) => m[1]!).sort();
      const excludedOf = new Map(triggers.map((t) => [t.tbl, argsOf(t.def)]));
      for (const [tbl, columns] of Object.entries(MUST_EXCLUDE)) {
        expect(excludedOf.get(tbl), `${tbl}: exact exclusions`).toEqual([...columns].sort());
      }
      const cols = await s.q<{ tbl: string; col: string }>(
        `SELECT table_name AS tbl, column_name AS col FROM information_schema.columns WHERE table_schema = 'app' ORDER BY 1, 2`,
      );
      for (const { tbl, col } of cols.filter((c) => SECRETISH.test(c.col) && excludedOf.has(c.tbl))) {
        expect(excludedOf.get(tbl), `${tbl}.${col} looks like a secret and must not be recorded`).toContain(col);
      }
    });
  });

  const GROUP = "SELECT app.create_account_group($1,$2,$3) AS id";
  const LEDGER = "SELECT app.create_ledger($1,$2,$3,$4) AS id";
  const bookRows = (s: Scenario, co: string) =>
    s.q<{
      entity_type: string;
      action: string;
      before: Record<string, unknown> | null;
      after: Record<string, unknown> | null;
    }>(
      "SELECT entity_type, action, before, after FROM app.audit_log WHERE company_id = $1 AND source = 'trigger' ORDER BY id",
      [co],
    );

  it("opening a year, setting up accounts, posting and locking each leave a record with a before and an after image", async () => {
    await scenario(async (s) => {
      const owner = await s.user("owner");
      const co = await s.company();
      await s.member(co, owner.id, "Owner");
      await s.admin({ triggers: true });
      await s.as(owner.id, co);
      const fy = (
        await s.one<{ id: string }>("SELECT app.create_financial_year('2026-27','2026-04-01','2027-03-31') AS id")
      ).id;
      const assets = (await s.one<{ id: string }>(GROUP, ["Assets", null, "asset"])).id;
      const expenses = (await s.one<{ id: string }>(GROUP, ["Expenses", null, "expense"])).id;
      const cash = (await s.one<{ id: string }>(LEDGER, [assets, "Cash", null, null])).id;
      const rent = (await s.one<{ id: string }>(LEDGER, [expenses, "Rent", null, null])).id;
      const draft = (
        await s.one<{ id: string }>("SELECT app.save_voucher_draft($1,$2,$3,$4,$5::jsonb,$6) AS id", [
          null,
          "payment",
          "2026-06-15",
          "June rent",
          JSON.stringify([
            { ledger_id: rent, debit: "1000.00" },
            { ledger_id: cash, credit: "1000.00" },
          ]),
          null,
        ])
      ).id;
      await s.one("SELECT app.post_voucher($1) AS n", [draft]);
      await s.one("SELECT app.set_financial_year_status($1,'locked',NULL) AS x", [fy]);

      const rows = await bookRows(s, co);
      const has = (entity: string, action: string) => rows.some((r) => r.entity_type === entity && r.action === action);
      for (const [entity, action] of [
        ["financial_years", "insert"],
        ["financial_years", "update"],
        ["account_groups", "insert"],
        ["ledgers", "insert"],
        ["vouchers", "insert"],
        ["voucher_lines", "insert"],
        ["vouchers", "update"],
      ] as const) {
        expect(has(entity, action), `${entity} ${action} is recorded`).toBe(true);
      }
      // posting: the same voucher goes from draft to posted and receives its number, and both images say so
      const posting = rows.find(
        (r) => r.entity_type === "vouchers" && r.action === "update" && r.after?.status === "posted",
      );
      expect(posting?.before).toMatchObject({ status: "draft", number: null });
      expect(posting?.after?.number).not.toBeNull();
      // locking the year: status open -> locked
      const lock = rows.find((r) => r.entity_type === "financial_years" && r.after?.status === "locked");
      expect(lock?.before).toMatchObject({ status: "open" });
    });
  });

  it("a discard, a deactivation, a reversal and a member suspension (nothing is ever deleted) are each captured with a before and an after image", async () => {
    await scenario(async (s) => {
      const [owner, member] = [await s.user("owner"), await s.user("member")];
      const co = await s.company();
      await s.member(co, owner.id, "Owner");
      await s.member(co, member.id, "Data Entry");
      await s.as(owner.id, co);
      await s.one("SELECT app.create_financial_year('2026-27','2026-04-01','2027-03-31') AS id");
      const assets = (await s.one<{ id: string }>(GROUP, ["Assets", null, "asset"])).id;
      const expenses = (await s.one<{ id: string }>(GROUP, ["Expenses", null, "expense"])).id;
      const cash = (await s.one<{ id: string }>(LEDGER, [assets, "Cash", null, null])).id;
      const rent = (await s.one<{ id: string }>(LEDGER, [expenses, "Rent", null, null])).id;
      const lines = JSON.stringify([
        { ledger_id: rent, debit: "500.00" },
        { ledger_id: cash, credit: "500.00" },
      ]);
      const save = "SELECT app.save_voucher_draft($1,$2,$3,$4,$5::jsonb,$6) AS id";
      const discarded = (await s.one<{ id: string }>(save, [null, "payment", "2026-06-10", "x", lines, null])).id;
      await s.one("SELECT app.discard_voucher_draft($1) AS x", [discarded]);
      const original = (await s.one<{ id: string }>(save, [null, "payment", "2026-06-11", "y", lines, null])).id;
      await s.one("SELECT app.post_voucher($1) AS n", [original]);
      await s.one("SELECT app.reverse_voucher($1,'entered in error','2026-06-20') AS id", [original]);
      await s.one("SELECT app.set_ledger_active($1,false) AS x", [rent]);
      await s.one("SELECT app.set_account_group_active($1,false) AS x", [expenses]);
      await s.one("SELECT app.set_member_status($1,'suspended') AS x", [member.id]);

      const rows = await bookRows(s, co);
      const find = (entity: string, pick: (r: (typeof rows)[number]) => boolean) =>
        rows.find((r) => r.entity_type === entity && r.action === "update" && pick(r));
      expect(find("vouchers", (r) => r.after?.status === "discarded")?.before).toMatchObject({ status: "draft" });
      expect(find("ledgers", (r) => r.after?.is_active === false)?.before).toMatchObject({ is_active: true });
      expect(find("account_groups", (r) => r.after?.is_active === false)?.before).toMatchObject({ is_active: true });
      expect(find("memberships", (r) => r.after?.status === "suspended")?.before).toMatchObject({ status: "active" });
      expect(rows.some((r) => r.entity_type === "voucher_reversals" && r.action === "insert")).toBe(true);
      // a reversal posts a SECOND voucher: the original is never edited in place, and no row of the books was deleted
      expect(rows.filter((r) => r.entity_type === "vouchers" && r.action === "insert")).toHaveLength(3);
      expect(rows.filter((r) => r.action === "delete" && r.entity_type !== "voucher_lines")).toEqual([]);
    });
  });
});

describe("who: the actor's name is a snapshot taken when the event happens", () => {
  it("a trigger row and an application event both carry the name the user had at that moment; a later rename never rewrites them", async () => {
    await scenario(async (s) => {
      const u = await s.user("anita"); // full_name "User anita"
      const co = await s.company();
      await s.member(co, u.id, "Owner");
      await s.admin({ triggers: true });
      await s.as(u.id, co);
      await s.one("SELECT app.update_company_profile('Renamed Co', NULL) AS x");
      await s.one("SELECT app.record_audit_event('report.viewed', 'reports', NULL, NULL) AS x");

      await s.admin({ triggers: true });
      await s.c.query("UPDATE app.users SET full_name = 'Anita Verma' WHERE id = $1", [u.id]);
      await s.as(u.id, co);
      await s.one("SELECT app.update_company_profile('Renamed Again', NULL) AS x");
      await s.one("SELECT app.record_audit_event('report.viewed', 'reports', NULL, NULL) AS x");

      await s.admin();
      const rows = await s.q<{ source: string; action: string; actor_name: string | null }>(
        "SELECT source, action, actor_name FROM app.audit_log WHERE actor_user_id = $1 AND entity_type IN ('companies','reports') ORDER BY id",
        [u.id],
      );
      expect(rows.map((r) => [r.source, r.actor_name])).toEqual([
        ["trigger", "User anita"],
        ["app", "User anita"],
        ["trigger", "Anita Verma"],
        ["app", "Anita Verma"],
      ]);
      // the user's own row is NOT in the log for the rename: the users trigger excludes full_name and e-mail
      expect(
        await s.q("SELECT 1 FROM app.audit_log WHERE entity_type = 'users' AND entity_id = $1 AND action = 'update'", [
          u.id,
        ]),
      ).toHaveLength(0);
    });
  });

  it("the system, a user without a name and a blank name all give NULL (shown as System or by the current name); an e-mail address is never stored", async () => {
    await scenario(async (s) => {
      const nameless = await s.user("nameless");
      const blank = await s.user("blank");
      const padded = await s.user("padded");
      const co = await s.company();
      for (const u of [nameless, blank, padded]) await s.member(co, u.id, "Owner");
      await s.admin();
      await s.c.query("UPDATE app.users SET full_name = NULL WHERE id = $1", [nameless.id]);
      await s.c.query("UPDATE app.users SET full_name = '     ' WHERE id = $1", [blank.id]); // spaces only (the viewer also ignores a snapshot of control whitespace)
      await s.c.query("UPDATE app.users SET full_name = '   Padded Person   ' WHERE id = $1", [padded.id]);

      // the system: a change with no signed-in user
      await s.admin({ triggers: true });
      await s.c.query("INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,'System made','asset')", [
        co,
      ]);

      for (const u of [nameless, blank, padded]) {
        await s.as(u.id, co);
        await s.one("SELECT app.record_audit_event('report.viewed', 'reports', NULL, NULL) AS x");
      }
      await s.admin();
      const system = await s.one<{ actor_user_id: string | null; actor_name: string | null }>(
        "SELECT actor_user_id, actor_name FROM app.audit_log WHERE company_id = $1 AND entity_type = 'account_groups'",
        [co],
      );
      expect(system).toEqual({ actor_user_id: null, actor_name: null });
      const byUser = new Map(
        (
          await s.q<{ actor_user_id: string; actor_name: string | null }>(
            "SELECT actor_user_id, actor_name FROM app.audit_log WHERE company_id = $1 AND entity_type = 'reports'",
            [co],
          )
        ).map((r) => [r.actor_user_id, r.actor_name]),
      );
      expect(byUser.get(nameless.id)).toBeNull();
      expect(byUser.get(blank.id)).toBeNull();
      expect(byUser.get(padded.id)).toBe("Padded Person"); // trimmed
      const leaked = await s.q("SELECT 1 FROM app.audit_log WHERE company_id = $1 AND actor_name LIKE '%@%'", [co]);
      expect(leaked).toHaveLength(0);
    });
  });

  it("the column is as append-only as the rest of the log and is bounded (1 to 200 characters, or NULL)", async () => {
    await scenario(async (s) => {
      await s.admin();
      const id = Number(
        (
          await s.one<{ id: string }>(
            "INSERT INTO app.audit_log (source, action, entity_type, actor_name) VALUES ('app','test.named','test','Fixed Name') RETURNING id",
          )
        ).id,
      );
      await s.admin({ triggers: true });
      expect(await s.kg("UPDATE app.audit_log SET actor_name = 'Someone Else' WHERE id = $1", [id])).toBe(
        "kg_audit_append_only",
      );
      expect(await s.kg("UPDATE app.audit_log SET actor_name = NULL WHERE id = $1", [id])).toBe("kg_audit_append_only");
      await s.c.query("SET LOCAL ROLE app_runtime");
      expect(await s.kg("UPDATE app.audit_log SET actor_name = 'Someone Else' WHERE id = $1", [id])).toBe("42501");
      await s.admin({ triggers: true });
      expect(
        await s.kg(
          "INSERT INTO app.audit_log (source, action, entity_type, actor_name) VALUES ('app','test.named','test','')",
        ),
      ).toBe("23514");
      expect(
        await s.kg(
          "INSERT INTO app.audit_log (source, action, entity_type, actor_name) VALUES ('app','test.named','test',$1)",
          ["x".repeat(201)],
        ),
      ).toBe("23514");
      expect(
        await s.kg(
          "INSERT INTO app.audit_log (source, action, entity_type, actor_name) VALUES ('app','test.named','test',$1)",
          ["x".repeat(200)],
        ),
      ).toBe("OK");
      expect(
        (await s.one<{ actor_name: string }>("SELECT actor_name FROM app.audit_log WHERE id = $1", [id])).actor_name,
      ).toBe("Fixed Name");
    });
  });
});

describe("retention date: app.set_audit_report_date (information only, nothing is deleted)", () => {
  async function setup(s: Scenario) {
    const [owner, admin, clerk] = [await s.user("owner"), await s.user("admin"), await s.user("clerk")];
    const [co, other] = [await s.company(), await s.company("other")];
    await s.member(co, owner.id, "Owner");
    await s.member(co, admin.id, "Admin");
    await s.member(co, clerk.id, "Data Entry");
    await s.member(other, owner.id, "Owner");
    await s.admin({ triggers: true });
    await s.as(owner.id, co);
    const open = (
      await s.one<{ id: string }>("SELECT app.create_financial_year('2025-26','2025-04-01','2026-03-31') AS id")
    ).id;
    const locked = (
      await s.one<{ id: string }>("SELECT app.create_financial_year('2026-27','2026-04-01','2027-03-31') AS id")
    ).id;
    await s.one("SELECT app.set_financial_year_status($1,'locked',NULL) AS x", [locked]);
    await s.as(owner.id, other);
    const foreign = (
      await s.one<{ id: string }>("SELECT app.create_financial_year('2026-27','2026-04-01','2027-03-31') AS id")
    ).id;
    await s.one("SELECT app.set_financial_year_status($1,'locked',NULL) AS x", [foreign]);
    await s.as(owner.id, co);
    return { owner, admin, clerk, co, other, open, locked, foreign };
  }
  const SET = "SELECT app.set_audit_report_date($1,$2,$3::date) AS x";
  const dateOf = async (s: Scenario, id: string) => {
    await s.admin();
    return (
      await s.one<{ d: string | null }>(
        "SELECT to_char(audit_report_issued_on, 'YYYY-MM-DD') AS d FROM app.financial_years WHERE id = $1",
        [id],
      )
    ).d;
  };

  it("records the date of a locked year; a correction is allowed and BOTH values stay in the audit log; the same date again adds nothing", async () => {
    await scenario(async (s) => {
      const f = await setup(s);
      expect(await dateOf(s, f.locked)).toBeNull();
      await s.as(f.owner.id, f.co);
      expect(await s.kg(SET, [f.co, f.locked, "2027-05-20"])).toBe("OK");
      expect(await s.kg(SET, [f.co, f.locked, "2027-05-20"])).toBe("OK"); // idempotent: no second audit row
      expect(await s.kg(SET, [f.co, f.locked, "2027-06-02"])).toBe("OK"); // corrected
      expect(await dateOf(s, f.locked)).toBe("2027-06-02");
      await s.admin();
      const log = await s.q<{ before: Record<string, unknown>; after: Record<string, unknown>; actor_name: string }>(
        `SELECT before, after, actor_name FROM app.audit_log
          WHERE entity_type = 'financial_years' AND entity_id = $1 AND action = 'update'
            AND (after ->> 'audit_report_issued_on') IS DISTINCT FROM (before ->> 'audit_report_issued_on') ORDER BY id`,
        [f.locked],
      );
      expect(log.map((r) => [r.before.audit_report_issued_on ?? null, r.after.audit_report_issued_on])).toEqual([
        [null, "2027-05-20"],
        ["2027-05-20", "2027-06-02"],
      ]);
      expect(log.every((r) => r.actor_name === "User owner")).toBe(true);
    });
  });

  it("refuses an open year, a missing permission, no company, another company's year or id, and dates outside 2000 to 2100 or missing", async () => {
    await scenario(async (s) => {
      const f = await setup(s);
      await s.as(f.owner.id, f.co);
      expect(await s.kg(SET, [f.co, f.open, "2026-05-20"])).toBe("kg_fy_not_locked");
      expect(await s.kg(SET, [f.co, f.foreign, "2027-05-20"])).toBe("kg_not_found"); // a year of another company
      expect(await s.kg(SET, [f.co, "00000000-0000-4000-8000-000000000000", "2027-05-20"])).toBe("kg_not_found");
      expect(await s.kg(SET, [f.other, f.locked, "2027-05-20"])).toBe("kg_not_found"); // a company id that is not the context
      expect(await s.kg(SET, [null, f.locked, "2027-05-20"])).toBe("kg_not_found");
      expect(await s.kg(SET, [f.co, f.locked, "1999-12-31"])).toBe("kg_invalid_date");
      expect(await s.kg(SET, [f.co, f.locked, "2101-01-01"])).toBe("kg_invalid_date");
      expect(await s.kg(SET, [f.co, f.locked, null])).toBe("kg_invalid_date");
      expect(await s.kg(SET, [f.co, f.locked, "2000-01-01"])).toBe("OK"); // the bounds themselves are allowed
      expect(await s.kg(SET, [f.co, f.locked, "2100-12-31"])).toBe("OK");

      await s.as(f.clerk.id, f.co); // a member without fy.manage
      expect(await s.kg(SET, [f.co, f.locked, "2027-05-20"])).toBe("kg_forbidden");
      await s.as(f.owner.id); // signed in, but no company selected
      expect(await s.kg(SET, [f.co, f.locked, "2027-05-20"])).not.toBe("OK");
      await s.as(undefined);
      expect(await s.kg(SET, [f.co, f.locked, "2027-05-20"])).toBe("kg_not_authenticated");

      await s.as(f.owner.id, f.co);
      expect(await dateOf(s, f.open)).toBeNull();
      expect(await dateOf(s, f.foreign)).toBeNull();
    });
  });

  it("an Admin (fy.manage) may record it; the application role cannot write the column or break its bounds by hand", async () => {
    await scenario(async (s) => {
      const f = await setup(s);
      await s.as(f.admin.id, f.co);
      expect(await s.kg(SET, [f.co, f.locked, "2027-05-20"])).toBe("OK");
      await s.as(f.owner.id, f.co);
      expect(
        await s.kg("UPDATE app.financial_years SET audit_report_issued_on = '2027-01-01' WHERE id = $1", [f.locked]),
      ).toBe("42501");
      await s.admin();
      expect(
        await s.kg("UPDATE app.financial_years SET audit_report_issued_on = '1999-01-01' WHERE id = $1", [f.locked]),
      ).toBe("23514");
      expect(await dateOf(s, f.locked)).toBe("2027-05-20");
    });
  });

  it("deletes nothing: the audit log and the year are untouched apart from the one recorded change", async () => {
    await scenario(async (s) => {
      const f = await setup(s);
      await s.admin();
      const before = await s.one<{ n: number }>("SELECT count(*)::int AS n FROM app.audit_log WHERE company_id = $1", [
        f.co,
      ]);
      await s.as(f.owner.id, f.co);
      await s.kg(SET, [f.co, f.locked, "2027-05-20"]);
      await s.admin();
      const after = await s.one<{ n: number }>("SELECT count(*)::int AS n FROM app.audit_log WHERE company_id = $1", [
        f.co,
      ]);
      expect(after.n).toBe(before.n + 1);
      expect(await s.q("SELECT 1 FROM app.financial_years WHERE company_id = $1", [f.co])).toHaveLength(2);
    });
  });
});
