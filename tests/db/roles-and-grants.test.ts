/**
 * Roles, ownership and grants (AC-C3, AC-E7; SD-04, SD-05, SD-06, SD-09). Real PostgreSQL, no mocks.
 * These tests are the executable form of docs/security-design-review.md sections 4-8.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, inRolledBackTx, sqlState, tryStatement } from "./support/db";

let admin: pg.Client;
beforeAll(async () => {
  admin = await connect("admin");
});
afterAll(async () => {
  await admin.end();
});

const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  (await admin.query(sql, params)).rows as T[];

const TABLES = [
  "account_groups",
  "audit_log",
  "auth_settings",
  "business_document_lines",
  "business_document_sequences",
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
  "stock_layers",
  "stock_movements",
  "stock_positions",
  "stock_sequences",
  "stock_settings",
  "tax_rates",
  "users",
  "voucher_lines",
  "voucher_number_formats",
  "voucher_reversals",
  "voucher_sequences",
  "vouchers",
];

/** The reviewed SECURITY DEFINER functions (SD-04). A new one fails the review gate below until it is added HERE
 *  after the same review (owner app_definer, empty search_path, no dynamic SQL, EXECUTE only where listed). */
const DEFINER_FUNCTIONS = [
  "accept_invitation",
  "apply_starter_chart",
  "audit_capture",
  "change_member_role",
  "close_year_to_reserves",
  "configure_identity",
  "convert_business_document",
  "create_account_group",
  "create_company",
  "create_custom_role",
  "create_financial_year",
  "create_invitation",
  "create_item",
  "create_ledger",
  "create_replacement_draft",
  "create_tax_rate",
  "credit_debit_note_check",
  "current_user_id",
  "discard_business_document_draft",
  "discard_voucher_draft",
  "has_permission",
  "is_member",
  "issue_business_document",
  "mfa_satisfied",
  "post_voucher",
  "post_voucher_core",
  "record_audit_event",
  "reverse_voucher",
  "reverse_voucher_core",
  "revise_business_document",
  "revoke_invitation",
  "save_business_document_draft",
  "save_credit_debit_note_draft",
  "save_invoice_draft",
  "save_stock_adjustment_draft",
  "save_voucher_draft",
  "set_account_group_active",
  "set_audit_report_date",
  "set_business_document_status",
  "set_company_policy",
  "set_financial_year_status",
  "set_gst_ledgers",
  "set_gst_registration",
  "set_item_active",
  "set_item_tax",
  "set_ledger_active",
  "set_ledger_party_kind",
  "set_member_status",
  "set_party_tax_details",
  "set_round_off_ledger",
  "set_stock_ledgers",
  "set_voucher_number_format",
  "stock_fifo_take",
  "stock_issue",
  "stock_next_seq",
  "stock_post_voucher",
  "stock_receive",
  "update_account_group",
  "update_company_profile",
  "update_custom_role",
  "update_item",
  "update_ledger",
  "update_tax_rate",
  "verified_claims",
  "vouchers_assert_balanced",
];
/** Definer functions the application role may NOT call (trigger function, operations entry point, internal verification). */
const INTERNAL_DEFINER_FUNCTIONS = [
  "audit_capture",
  "configure_identity",
  "credit_debit_note_check",
  "mfa_satisfied",
  "post_voucher_core",
  "reverse_voucher_core",
  "stock_fifo_take",
  "stock_issue",
  "stock_next_seq",
  "stock_post_voucher",
  "stock_receive",
  "verified_claims",
  "vouchers_assert_balanced",
];
/** Read-only definer functions (no data change allowed in their source). */
const READ_ONLY_DEFINER_FUNCTIONS = [
  "current_user_id",
  "has_permission",
  "is_member",
  "mfa_satisfied",
  "verified_claims",
  "vouchers_assert_balanced",
];
/** Functions the application role may call. */
const RUNTIME_FUNCTIONS = DEFINER_FUNCTIONS.filter((f) => !INTERNAL_DEFINER_FUNCTIONS.includes(f))
  .concat(["current_company_id"])
  .sort();
const TABLE_PRIVS = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];

describe("role attributes", () => {
  it("app_runtime and app_owner are plain login roles: not superuser, not BYPASSRLS, cannot create roles/databases", async () => {
    const rows = await q<Record<string, boolean | string>>(
      `SELECT rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication, rolcanlogin
         FROM pg_roles WHERE rolname IN ('app_runtime','app_owner') ORDER BY rolname`,
    );
    expect(rows.map((r) => r.rolname)).toEqual(["app_owner", "app_runtime"]);
    for (const r of rows) {
      expect(r).toMatchObject({
        rolsuper: false,
        rolbypassrls: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolreplication: false,
        rolcanlogin: true,
      });
    }
  });

  it("the runtime connection really is app_runtime, with no elevated session attributes", async () => {
    await inRolledBackTx("runtime", {}, async (c) => {
      const { rows } = await c.query(
        `SELECT current_user AS cu, session_user AS su,
                (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass,
                (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS super`,
      );
      expect(rows[0]).toEqual({ cu: "app_runtime", su: "app_runtime", bypass: false, super: false });
    });
  });

  it("app_runtime has statement, lock and idle-in-transaction timeouts", async () => {
    await inRolledBackTx("runtime", {}, async (c) => {
      const { rows } = await c.query(
        "SELECT current_setting('statement_timeout') st, current_setting('lock_timeout') lt, current_setting('idle_in_transaction_session_timeout') it",
      );
      expect(rows[0]).toEqual({ st: "15s", lt: "5s", it: "30s" });
    });
  });

  it("app_runtime owns nothing in the database (so it cannot GRANT, ALTER or DROP anything)", async () => {
    const owned = await q(
      `SELECT 'relation' AS kind, c.relname AS name FROM pg_class c WHERE c.relowner = 'app_runtime'::regrole AND c.relpersistence <> 't'
       UNION ALL SELECT 'function', p.proname FROM pg_proc p WHERE p.proowner = 'app_runtime'::regrole
       UNION ALL SELECT 'schema', n.nspname FROM pg_namespace n WHERE n.nspowner = 'app_runtime'::regrole
       UNION ALL SELECT 'type', t.typname FROM pg_type t WHERE t.typowner = 'app_runtime'::regrole AND t.typnamespace NOT IN (SELECT oid FROM pg_namespace WHERE nspname LIKE 'pg_temp%' OR nspname LIKE 'pg_toast_temp%')`,
    );
    expect(owned).toEqual([]);
  });

  it("every object in schemas app and app_meta is owned by app_owner (the reviewed exception: the SECURITY DEFINER functions, owned by app_definer)", async () => {
    const wrong = await q(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('app','app_meta') AND c.relowner <> 'app_owner'::regrole
       UNION ALL SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('app','app_meta') AND p.proowner <> 'app_owner'::regrole AND NOT (p.proname = ANY($1))
       UNION ALL SELECT n.nspname FROM pg_namespace n WHERE n.nspname IN ('app','app_meta') AND n.nspowner <> 'app_owner'::regrole`,
      [DEFINER_FUNCTIONS],
    );
    expect(wrong).toEqual([]);
  });
});

describe("app_runtime cannot change the schema or escalate (DDL / role / session attacks)", () => {
  const attempts: [string, string][] = [
    ["create table in app", "CREATE TABLE app.evil (a int)"],
    ["create table in public", "CREATE TABLE public.evil (a int)"],
    ["add a column", "ALTER TABLE app.users ADD COLUMN evil int"],
    ["drop a table", "DROP TABLE app.users"],
    ["truncate a table", "TRUNCATE app.users"],
    ["disable RLS", "ALTER TABLE app.users DISABLE ROW LEVEL SECURITY"],
    ["un-force RLS", "ALTER TABLE app.users NO FORCE ROW LEVEL SECURITY"],
    ["create a policy", "CREATE POLICY evil ON app.users USING (true)"],
    ["drop a policy", "DROP POLICY users_select_self ON app.users"],
    ["create a function in app", "CREATE FUNCTION app.evil() RETURNS int LANGUAGE sql AS 'select 1'"],
    [
      "replace a context function",
      "CREATE OR REPLACE FUNCTION app.current_user_id() RETURNS uuid LANGUAGE sql AS 'select null::uuid'",
    ],
    ["make a function SECURITY DEFINER", "ALTER FUNCTION app.is_member(uuid) SECURITY DEFINER"],
    ["call a trigger function directly", "SELECT app.audit_capture()"],
    [
      "write the audit log directly",
      "INSERT INTO app.audit_log (source, action, entity_type) VALUES ('app', 'a.b', 'x')",
    ],
    ["call an internal helper", "SELECT app.assert_actor('company.view')"],
    ["grant itself a permission", "UPDATE app.roles SET permissions = ARRAY['fy.unlock']"],
    [
      "create a trigger",
      "CREATE TRIGGER evil BEFORE INSERT ON app.users FOR EACH ROW EXECUTE FUNCTION app.memberships_check_role_scope()",
    ],
    ["create a schema", "CREATE SCHEMA evil"],
    ["create a role", "CREATE ROLE evil"],
    ["grant itself BYPASSRLS", "ALTER ROLE app_runtime BYPASSRLS"],
    ["become the owner role", "SET ROLE app_owner"],
    ["impersonate a superuser", "SET SESSION AUTHORIZATION supabase_admin"],
    ["create a NON-privileged extension", "CREATE EXTENSION file_fdw"],
    ["COPY to a program", "COPY app.users TO PROGRAM 'echo x'"],
    ["COPY to a server file", "COPY app.users TO '/tmp/x'"],
    ["read a server file", "SELECT pg_read_file('/etc/passwd')"],
  ];
  it.each(attempts)("denied: %s", async (_name, sql) => {
    await inRolledBackTx("runtime", {}, async (c) => {
      expect(await tryStatement(c, sql)).toBe("42501");
    });
  });
});

// SD-13 (platform extension creation) is covered by tests/db/extensions-sd13.test.ts.

describe("least-privilege matrix for app_runtime (SD-05)", () => {
  it("has exactly the table privileges the baseline migration grants, and nothing else", async () => {
    const granted: Record<string, string[]> = {};
    for (const t of TABLES) {
      const [row] = await q<Record<string, boolean>>(
        `SELECT ${TABLE_PRIVS.map((p) => `has_table_privilege('app_runtime','app.${t}','${p}') AS "${p}"`).join(", ")}`,
      );
      granted[t] = TABLE_PRIVS.filter((p) => row![p]);
    }
    // Everything is read-only for the application role except the user's own row at first sign-in (SD-05).
    expect(granted).toEqual({
      account_groups: ["SELECT"],
      audit_log: ["SELECT"],
      auth_settings: [], // no grant at all: the key material is invisible to the application role
      business_document_lines: ["SELECT"],
      business_document_sequences: [], // internal (the quotation/order number counter): not even readable
      business_document_tax_lines: ["SELECT"],
      business_documents: ["SELECT"],
      companies: ["SELECT"],
      company_policies: ["SELECT"],
      credit_debit_note_lines: ["SELECT"],
      credit_debit_note_tax_lines: ["SELECT"],
      credit_debit_notes: ["SELECT"],
      financial_years: ["SELECT"],
      gst_registration: ["SELECT"],
      gst_settings: ["SELECT"],
      invitations: [], // column-level SELECT only (token_hash excluded), pinned below
      invoice_lines: ["SELECT"],
      invoice_settings: ["SELECT"],
      invoice_tax_lines: ["SELECT"],
      invoices: ["SELECT"],
      items: ["SELECT"],
      ledgers: ["SELECT"],
      memberships: ["SELECT"],
      party_tax_details: ["SELECT"],
      roles: ["SELECT"],
      stock_adjustment_lines: ["SELECT"],
      stock_layers: [], // internal (FIFO layers): the application role cannot even read them
      stock_movements: ["SELECT"],
      stock_positions: ["SELECT"],
      stock_sequences: [], // internal (the posting-order counter)
      stock_settings: ["SELECT"],
      tax_rates: ["SELECT"],
      users: ["SELECT", "INSERT"],
      voucher_lines: ["SELECT"],
      voucher_number_formats: ["SELECT"],
      voucher_reversals: ["SELECT"],
      voucher_sequences: ["SELECT"],
      vouchers: ["SELECT"],
    });
  });

  it("may SELECT every column of invitations EXCEPT token_hash (the hash is the redemption credential)", async () => {
    const rows = await q<{ column_name: string; can: boolean }>(
      `SELECT a.attname AS column_name, has_column_privilege('app_runtime', c.oid, a.attnum, 'SELECT') AS can
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
        WHERE c.oid = 'app.invitations'::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY 1`,
    );
    expect(rows.filter((r) => !r.can).map((r) => r.column_name)).toEqual(["token_hash"]);
    expect(rows.filter((r) => r.can).length).toBe(rows.length - 1);
  });

  it("may UPDATE only users.full_name (no column of any other table, not even users.email)", async () => {
    const rows = await q<{ table_name: string; column_name: string }>(
      `SELECT c.relname AS table_name, a.attname AS column_name
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'app' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege('app_runtime', c.oid, a.attnum, 'UPDATE')
        ORDER BY 1, 2`,
    );
    expect(rows).toEqual([{ table_name: "users", column_name: "full_name" }]);
  });

  it("has no sequence privileges (all keys are uuid) and USAGE on schema app only", async () => {
    const seq = await q<{ relname: string }>(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='app' AND c.relkind='S'`,
    );
    expect(seq).toEqual([{ relname: "audit_log_id_seq" }]); // the audit log's identity column, nothing else
    const [sp] = await q<{ p: boolean }>(
      "SELECT has_sequence_privilege('app_runtime','app.audit_log_id_seq','USAGE') OR has_sequence_privilege('app_runtime','app.audit_log_id_seq','SELECT') OR has_sequence_privilege('app_runtime','app.audit_log_id_seq','UPDATE') AS p",
    );
    expect(sp!.p).toBe(false);
    const [s] = await q<Record<string, boolean>>(
      `SELECT has_schema_privilege('app_runtime','app','USAGE') app_usage,
              has_schema_privilege('app_runtime','app','CREATE') app_create,
              has_schema_privilege('app_runtime','app_meta','USAGE') meta_usage,
              has_schema_privilege('app_runtime','app_meta','CREATE') meta_create,
              has_schema_privilege('app_runtime','public','CREATE') public_create`,
    );
    expect(s).toEqual({
      app_usage: true,
      app_create: false,
      meta_usage: false,
      meta_create: false,
      public_create: false,
    });
  });

  it("may execute only the context functions and the reviewed write/read functions (trigger functions and internal helpers are not callable)", async () => {
    const rows = await q<{ proname: string }>(
      `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'app' AND has_function_privilege('app_runtime', p.oid, 'EXECUTE') ORDER BY 1`,
    );
    expect(rows.map((r) => r.proname)).toEqual(RUNTIME_FUNCTIONS);
  });
});

describe("nothing is exposed to Supabase API roles or PUBLIC (D-004, SD-06)", () => {
  const OUTSIDERS = ["anon", "authenticated", "service_role"];

  it("anon, authenticated and service_role have no privilege on any relation, function, type or the schemas", async () => {
    const leaks = await q<{ what: string; role: string }>(
      `WITH acls AS (
         SELECT 'relation ' || c.relname AS what, c.relacl AS acl FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('app','app_meta')
         UNION ALL SELECT 'function ' || p.proname, p.proacl FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('app','app_meta')
         UNION ALL SELECT 'type ' || t.typname, t.typacl FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname IN ('app','app_meta')
         UNION ALL SELECT 'schema ' || nspname, nspacl FROM pg_namespace WHERE nspname IN ('app','app_meta'))
       SELECT what, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS role
         FROM acls, LATERAL aclexplode(acl) a
        WHERE acl IS NOT NULL AND (a.grantee = 0 OR a.grantee::regrole::text = ANY($1))`,
      [OUTSIDERS],
    );
    expect(leaks).toEqual([]);
  });

  it.each(OUTSIDERS)("%s cannot use schema app or app_meta, or read any table (has_*_privilege)", async (role) => {
    const [r] = await q<Record<string, boolean>>(
      `SELECT has_schema_privilege($1,'app','USAGE') a, has_schema_privilege($1,'app_meta','USAGE') m,
              has_table_privilege($1,'app.users','SELECT') u, has_table_privilege($1,'app_meta._prisma_migrations','SELECT') p`,
      [role],
    );
    expect(r).toEqual({ a: false, m: false, u: false, p: false });
  });

  it("only app_owner, app_runtime and (for exactly the reviewed privileges) app_definer hold privileges on the application tables (relacl check)", async () => {
    const rows = await q<{ relname: string; grantee: string; privilege_type: string }>(
      `SELECT c.relname, a.grantee::regrole::text AS grantee, a.privilege_type
         FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace, LATERAL aclexplode(c.relacl) a
        WHERE n.nspname IN ('app','app_meta') AND c.relkind='r' AND a.grantee NOT IN ('app_owner'::regrole, 'app_runtime'::regrole)
        ORDER BY 1, 2, 3`,
    );
    const byTable: Record<string, string[]> = {};
    for (const r of rows) {
      expect(r.grantee).toBe("app_definer");
      (byTable[r.relname] ??= []).push(r.privilege_type);
    }
    // Table-level privileges of the definer role: exactly what its reviewed functions need, never DELETE/TRUNCATE.
    expect(byTable).toEqual({
      account_groups: ["INSERT", "SELECT"],
      audit_log: ["INSERT"],
      auth_settings: ["SELECT"],
      // DELETE on the lines and tax lines of a business document exists only to replace those of a DRAFT; the trigger
      // refuses it for any issued document. A document and its counter are never deleted (column-level UPDATE below).
      business_document_lines: ["DELETE", "INSERT", "SELECT"],
      business_document_sequences: ["INSERT", "SELECT"],
      business_document_tax_lines: ["DELETE", "INSERT", "SELECT"],
      business_documents: ["INSERT", "SELECT"],
      companies: ["INSERT", "SELECT"],
      company_policies: ["INSERT", "SELECT"],
      // Phase 3d (D-068): DELETE on the lines and tax lines of a note exists only to replace those of a DRAFT; the trigger refuses it
      // for any posted note. A note header is never deleted (column-level UPDATE below, draft only by trigger).
      credit_debit_note_lines: ["DELETE", "INSERT", "SELECT"],
      credit_debit_note_tax_lines: ["DELETE", "INSERT", "SELECT"],
      credit_debit_notes: ["INSERT", "SELECT"],
      financial_years: ["INSERT", "SELECT"],
      gst_registration: ["INSERT", "SELECT"],
      gst_settings: ["INSERT", "SELECT"],
      invitations: ["INSERT", "SELECT"],
      // DELETE on invoice_lines exists only to replace the lines of a DRAFT; the trigger refuses it for any posted invoice.
      invoice_lines: ["DELETE", "INSERT", "SELECT"],
      invoice_settings: ["INSERT", "SELECT"],
      // DELETE on invoice_tax_lines exists only to replace the tax lines of a DRAFT; the trigger refuses it for any posted invoice.
      invoice_tax_lines: ["DELETE", "INSERT", "SELECT"],
      invoices: ["INSERT", "SELECT"],
      items: ["INSERT", "SELECT"], // never deleted: only deactivated
      ledgers: ["INSERT", "SELECT"],
      memberships: ["INSERT", "SELECT"],
      party_tax_details: ["INSERT", "SELECT"],
      roles: ["INSERT", "SELECT"],
      // DELETE on stock_adjustment_lines exists only to replace the lines of a DRAFT; the trigger refuses it for any posted voucher.
      stock_adjustment_lines: ["DELETE", "INSERT", "SELECT"],
      stock_layers: ["INSERT", "SELECT"],
      stock_movements: ["INSERT", "SELECT"], // immutable: no UPDATE, no DELETE, not even for the definer
      stock_positions: ["INSERT", "SELECT"],
      stock_sequences: ["INSERT", "SELECT"],
      stock_settings: ["INSERT", "SELECT"],
      tax_rates: ["INSERT", "SELECT"], // never deleted: only deactivated
      users: ["SELECT"],
      // DELETE on voucher_lines exists only to replace the lines of a DRAFT; the trigger refuses it for any posted voucher.
      voucher_lines: ["DELETE", "INSERT", "SELECT"],
      voucher_number_formats: ["INSERT", "SELECT"],
      voucher_reversals: ["INSERT", "SELECT"],
      voucher_sequences: ["INSERT", "SELECT"],
      vouchers: ["INSERT", "SELECT"],
    });
  });
});

describe("Prisma bookkeeping table is not reachable by the runtime (SD-06)", () => {
  it("lives in app_meta, owned by app_owner, with no grants to anyone else", async () => {
    const rows = await q<{ schemaname: string; tableowner: string }>(
      "SELECT schemaname, tableowner FROM pg_tables WHERE tablename = '_prisma_migrations'",
    );
    expect(rows).toEqual([{ schemaname: "app_meta", tableowner: "app_owner" }]);
    const acl = await q<{ relacl: string | null }>(
      "SELECT relacl::text FROM pg_class WHERE oid = 'app_meta._prisma_migrations'::regclass",
    );
    expect(acl[0]!.relacl).toBeNull(); // NULL ACL = owner-only default
  });

  it("app_runtime cannot read or change it", async () => {
    await inRolledBackTx("runtime", {}, async (c) => {
      expect(await tryStatement(c, "SELECT * FROM app_meta._prisma_migrations")).toBe("42501");
      expect(await tryStatement(c, "DELETE FROM app_meta._prisma_migrations")).toBe("42501");
    });
  });
});

describe("Supabase Auth data is out of reach of the application role (SD-09)", () => {
  it("auth.users exists (real Auth service ran its migrations) but app_runtime cannot read it", async () => {
    const present = await q<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='auth' AND tablename='users'",
    );
    expect(present[0]!.n).toBe(1);
    await inRolledBackTx("runtime", {}, async (c) => {
      expect(await tryStatement(c, "SELECT encrypted_password FROM auth.users")).toBe("42501");
      expect(await tryStatement(c, "SELECT * FROM auth.refresh_tokens")).toBe("42501");
    });
  });

  it("app_runtime has no USAGE on auth, storage, vault, realtime or extensions", async () => {
    const [r] = await q<Record<string, boolean>>(
      `SELECT has_schema_privilege('app_runtime','auth','USAGE') auth,
              has_schema_privilege('app_runtime','storage','USAGE') storage,
              has_schema_privilege('app_runtime','vault','USAGE') vault,
              has_schema_privilege('app_runtime','realtime','USAGE') realtime,
              has_schema_privilege('app_runtime','extensions','USAGE') extensions`,
    );
    expect(r).toEqual({ auth: false, storage: false, vault: false, realtime: false, extensions: false });
  });

  it("app_runtime cannot read other databases' catalogs of secrets (pg_authid / pg_shadow)", async () => {
    await inRolledBackTx("runtime", {}, async (c) => {
      expect(await tryStatement(c, "SELECT rolpassword FROM pg_authid")).toBe("42501");
      expect(await tryStatement(c, "SELECT passwd FROM pg_shadow")).toBe("42501");
    });
  });
});

describe("SECURITY DEFINER review gate (SD-04)", () => {
  it("the SECURITY DEFINER allowlist is exactly the reviewed set; adding another fails this test until it is reviewed", async () => {
    const rows = await q<{ proname: string }>(
      `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('app','app_meta') AND p.prosecdef ORDER BY 1`,
    );
    expect(rows.map((r) => r.proname)).toEqual(DEFINER_FUNCTIONS);
  });

  it("review checklist for EVERY definer function: owner, search_path, ACL, no dynamic SQL, schema-qualified, no identity parameter", async () => {
    const fns = await q<{ name: string; owner: string; acl: string; config: string[]; src: string; args: string }>(
      `SELECT p.proname AS name, p.proowner::regrole::text AS owner, p.proacl::text AS acl, p.proconfig AS config,
              p.prosrc AS src, pg_get_function_arguments(p.oid) AS args
         FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.prosecdef ORDER BY 1`,
    );
    expect(fns.map((f) => f.name)).toEqual(DEFINER_FUNCTIONS);
    for (const f of fns) {
      expect(f.owner, f.name).toBe("app_definer");
      expect(f.config, f.name).toEqual(['search_path=""']);
      // The ACL: the owner, plus the application role (callable functions) or the migration role (the trigger
      // function, so later migrations can attach it). Nothing for PUBLIC, anon, authenticated or service_role.
      // audit_capture and configure_identity: the migration/operations role may call them; mfa_satisfied and
      // verified_claims are internal (nobody but their owner); everything else is for the application role.
      const expected = ["audit_capture", "configure_identity"].includes(f.name)
        ? "{app_definer=X/app_definer,app_owner=X/app_definer}"
        : [
              "mfa_satisfied",
              "verified_claims",
              "credit_debit_note_check",
              "post_voucher_core",
              "reverse_voucher_core",
              "stock_fifo_take",
              "stock_issue",
              "stock_next_seq",
              "stock_post_voucher",
              "stock_receive",
              "vouchers_assert_balanced",
            ].includes(f.name)
          ? "{app_definer=X/app_definer}"
          : "{app_definer=X/app_definer,app_runtime=X/app_definer}";
      expect(f.acl, f.name).toBe(expected);
      expect(f.src, `${f.name}: no dynamic SQL`).not.toMatch(/\bEXECUTE\b/i);
      expect(f.src, `${f.name}: every FROM/JOIN is schema-qualified`).not.toMatch(
        /(?<!DISTINCT\s)\b(FROM|JOIN)\s+(?!"app"\.)/i,
      ); // `IS DISTINCT FROM` is a comparison, not a table reference
      // `ON CONFLICT ... DO UPDATE SET` has no table of its own: it acts on the (schema-qualified) INSERT target.
      expect(f.src, `${f.name}: every write is schema-qualified`).not.toMatch(
        /\b(INSERT\s+INTO|DELETE\s+FROM)\s+(?!"app"\.)|(?<!FOR\s)(?<!DO\s)\bUPDATE\s+(?!"app"\.)/i,
      );
      expect(f.args, `${f.name}: identity comes from the context, not a parameter`).not.toMatch(
        /actor|current_user|acting/i,
      );
    }
    for (const name of READ_ONLY_DEFINER_FUNCTIONS) {
      const f = fns.find((x) => x.name === name)!;
      expect(f.src, `${name} is read-only`).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP|GRANT)\b/i);
    }
  });

  it("app_definer is NOLOGIN, has no password, owns exactly the reviewed functions, and holds only the reviewed privileges", async () => {
    const [r] = await q<{ canlogin: boolean; pw: string | null; bypass: boolean; sup: boolean }>(
      "SELECT rolcanlogin AS canlogin, rolpassword AS pw, rolbypassrls AS bypass, rolsuper AS sup FROM pg_authid WHERE rolname = 'app_definer'",
    );
    expect(r).toEqual({ canlogin: false, pw: null, bypass: false, sup: false });
    const owned = await q<{ name: string }>(
      `SELECT proname AS name FROM pg_proc WHERE proowner = 'app_definer'::regrole UNION ALL
       SELECT relname FROM pg_class WHERE relowner = 'app_definer'::regrole UNION ALL
       SELECT nspname FROM pg_namespace WHERE nspowner = 'app_definer'::regrole ORDER BY 1`,
    );
    expect(owned.map((o) => o.name)).toEqual(DEFINER_FUNCTIONS);
    const [t] = await q<Record<string, boolean>>(
      `SELECT has_table_privilege('app_definer','app.memberships','DELETE,TRUNCATE') AS memberships_destroy,
              has_table_privilege('app_definer','app.audit_log','SELECT,UPDATE,DELETE,TRUNCATE') AS audit_other,
              has_table_privilege('app_definer','app.roles','DELETE,TRUNCATE') AS roles_destroy,
              has_table_privilege('app_definer','app.financial_years','DELETE,TRUNCATE') AS fy_destroy,
              has_table_privilege('app_definer','app.invitations','DELETE,TRUNCATE') AS inv_destroy,
              has_table_privilege('app_definer','app.account_groups','DELETE,TRUNCATE') AS groups_destroy,
              has_table_privilege('app_definer','app.ledgers','DELETE,TRUNCATE') AS ledgers_destroy,
              has_table_privilege('app_definer','app.vouchers','DELETE,TRUNCATE') AS vouchers_destroy,
              has_table_privilege('app_definer','app.voucher_lines','TRUNCATE') AS lines_truncate,
              has_table_privilege('app_definer','app.voucher_reversals','UPDATE,DELETE,TRUNCATE') AS reversals_change,
              has_table_privilege('app_definer','app.invoices','DELETE,TRUNCATE') AS invoices_destroy,
              has_table_privilege('app_definer','app.invoice_lines','TRUNCATE') AS invoice_lines_truncate,
              has_table_privilege('app_definer','app.invoice_settings','DELETE,TRUNCATE') AS invoice_settings_destroy,
              has_table_privilege('app_definer','app.company_policies','DELETE,TRUNCATE') AS company_policies_destroy,
              has_table_privilege('app_definer','app.items','DELETE,TRUNCATE') AS items_destroy,
              has_table_privilege('app_definer','app.stock_movements','UPDATE,DELETE,TRUNCATE') AS stock_movements_change,
              has_table_privilege('app_definer','app.stock_adjustment_lines','TRUNCATE') AS stock_adjustment_lines_truncate,
              has_table_privilege('app_definer','app.stock_positions','DELETE,TRUNCATE') AS stock_positions_destroy,
              has_table_privilege('app_definer','app.stock_layers','DELETE,TRUNCATE') AS stock_layers_destroy,
              has_table_privilege('app_definer','app.stock_settings','DELETE,TRUNCATE') AS stock_settings_destroy,
              has_table_privilege('app_definer','app.stock_sequences','DELETE,TRUNCATE') AS stock_sequences_destroy,
              has_table_privilege('app_definer','app.gst_registration','DELETE,TRUNCATE') AS gst_registration_destroy,
              has_table_privilege('app_definer','app.gst_settings','DELETE,TRUNCATE') AS gst_settings_destroy,
              has_table_privilege('app_definer','app.tax_rates','DELETE,TRUNCATE') AS tax_rates_destroy,
              has_table_privilege('app_definer','app.party_tax_details','DELETE,TRUNCATE') AS party_tax_details_destroy,
              has_table_privilege('app_definer','app.invoice_tax_lines','TRUNCATE') AS invoice_tax_lines_truncate,
              has_table_privilege('app_definer','app.business_documents','DELETE,TRUNCATE') AS business_documents_destroy,
              has_table_privilege('app_definer','app.business_document_lines','TRUNCATE') AS business_document_lines_truncate,
              has_table_privilege('app_definer','app.business_document_tax_lines','TRUNCATE') AS business_document_tax_lines_truncate,
              has_table_privilege('app_definer','app.business_document_sequences','DELETE,TRUNCATE') AS business_document_sequences_destroy,
              has_table_privilege('app_definer','app.credit_debit_notes','DELETE,TRUNCATE') AS credit_debit_notes_destroy,
              has_table_privilege('app_definer','app.credit_debit_note_lines','TRUNCATE') AS credit_debit_note_lines_truncate,
              has_table_privilege('app_definer','app.credit_debit_note_tax_lines','TRUNCATE') AS credit_debit_note_tax_lines_truncate,
              has_table_privilege('app_definer','app.users','INSERT,UPDATE,DELETE,TRUNCATE') AS users_write,
              has_schema_privilege('app_definer','app','CREATE') AS can_create,
              has_schema_privilege('app_definer','auth','USAGE') AS auth`,
    );
    expect(t).toEqual({
      memberships_destroy: false,
      audit_other: false,
      roles_destroy: false,
      fy_destroy: false,
      inv_destroy: false,
      groups_destroy: false,
      ledgers_destroy: false,
      vouchers_destroy: false,
      lines_truncate: false,
      reversals_change: false,
      invoices_destroy: false,
      invoice_lines_truncate: false,
      invoice_settings_destroy: false,
      company_policies_destroy: false,
      items_destroy: false,
      stock_movements_change: false,
      stock_adjustment_lines_truncate: false,
      stock_positions_destroy: false,
      stock_layers_destroy: false,
      stock_settings_destroy: false,
      stock_sequences_destroy: false,
      gst_registration_destroy: false,
      gst_settings_destroy: false,
      tax_rates_destroy: false,
      party_tax_details_destroy: false,
      invoice_tax_lines_truncate: false,
      business_documents_destroy: false,
      business_document_lines_truncate: false,
      business_document_tax_lines_truncate: false,
      business_document_sequences_destroy: false,
      credit_debit_notes_destroy: false,
      credit_debit_note_lines_truncate: false,
      credit_debit_note_tax_lines_truncate: false,
      users_write: false,
      can_create: false,
      auth: false,
    });
    // Column-level UPDATE: only these columns, nothing else (dates and labels of a financial year are immutable).
    const cols = await q<{ t: string; c: string }>(
      `SELECT c.relname AS t, a.attname AS c
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'app' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege('app_definer', c.oid, a.attnum, 'UPDATE') ORDER BY 1, 2`,
    );
    expect(cols).toEqual([
      { t: "account_groups", c: "is_active" },
      { t: "account_groups", c: "name" },
      { t: "account_groups", c: "parent_id" },
      { t: "auth_settings", c: "identity_mode" },
      { t: "auth_settings", c: "jwt_ipad" },
      { t: "auth_settings", c: "jwt_opad" },
      { t: "auth_settings", c: "updated_at" },
      // Phase 3c: a business document's header facts that change over its life; its id, company, kind, revised
      // document, idempotency key and creation facts never change. The counter may only move its last number.
      { t: "business_document_sequences", c: "last_number" },
      { t: "business_documents", c: "company_gstin" },
      { t: "business_documents", c: "company_state" },
      { t: "business_documents", c: "converted_voucher_id" },
      { t: "business_documents", c: "delivery_date" },
      { t: "business_documents", c: "discarded_at" },
      { t: "business_documents", c: "discarded_by" },
      { t: "business_documents", c: "document_date" },
      { t: "business_documents", c: "fy_id" },
      { t: "business_documents", c: "gst_taxed" },
      { t: "business_documents", c: "issued_at" },
      { t: "business_documents", c: "issued_by" },
      { t: "business_documents", c: "notes" },
      { t: "business_documents", c: "number" },
      { t: "business_documents", c: "party_gstin" },
      { t: "business_documents", c: "party_ledger_id" },
      { t: "business_documents", c: "party_state" },
      { t: "business_documents", c: "place_of_supply" },
      { t: "business_documents", c: "round_off" },
      { t: "business_documents", c: "status" },
      { t: "business_documents", c: "status_changed_at" },
      { t: "business_documents", c: "status_changed_by" },
      { t: "business_documents", c: "status_reason" },
      { t: "business_documents", c: "subtotal" },
      { t: "business_documents", c: "tax_rounding" },
      { t: "business_documents", c: "tax_total" },
      { t: "business_documents", c: "total" },
      { t: "business_documents", c: "valid_until" },
      { t: "companies", c: "legal_name" },
      { t: "companies", c: "name" },
      { t: "company_policies", c: "gst_scope" },
      { t: "company_policies", c: "negative_stock" },
      { t: "company_policies", c: "retention_years" },
      { t: "company_policies", c: "stock_valuation" },
      { t: "company_policies", c: "tax_rounding" },
      { t: "company_policies", c: "updated_at" },
      { t: "company_policies", c: "updated_by" },
      { t: "company_policies", c: "year_end_treatment" },
      // Phase 3d (D-068): the draft-time facts of a note header; its voucher, company, kind, original and party never change
      { t: "credit_debit_notes", c: "company_gstin" },
      { t: "credit_debit_notes", c: "company_state" },
      { t: "credit_debit_notes", c: "gst_taxed" },
      { t: "credit_debit_notes", c: "party_gstin" },
      { t: "credit_debit_notes", c: "party_state" },
      { t: "credit_debit_notes", c: "place_of_supply" },
      { t: "credit_debit_notes", c: "reason" },
      { t: "credit_debit_notes", c: "round_off" },
      { t: "credit_debit_notes", c: "subtotal" },
      { t: "credit_debit_notes", c: "tax_rounding" },
      { t: "credit_debit_notes", c: "tax_total" },
      { t: "credit_debit_notes", c: "total" },
      { t: "financial_years", c: "audit_report_issued_on" }, // D-063: the one column the audit-report date function may set
      { t: "financial_years", c: "status" },
      { t: "financial_years", c: "status_changed_at" },
      { t: "financial_years", c: "status_changed_by" },
      { t: "financial_years", c: "status_reason" },
      { t: "gst_registration", c: "gstin" },
      { t: "gst_registration", c: "registration_type" },
      { t: "gst_registration", c: "state_code" },
      { t: "gst_registration", c: "updated_at" },
      { t: "gst_registration", c: "updated_by" },
      { t: "gst_settings", c: "input_cgst_ledger_id" },
      { t: "gst_settings", c: "input_igst_ledger_id" },
      { t: "gst_settings", c: "input_sgst_ledger_id" },
      { t: "gst_settings", c: "output_cgst_ledger_id" },
      { t: "gst_settings", c: "output_igst_ledger_id" },
      { t: "gst_settings", c: "output_sgst_ledger_id" },
      { t: "invitations", c: "accepted_at" },
      { t: "invitations", c: "accepted_by" },
      { t: "invitations", c: "revoked_at" },
      { t: "invitations", c: "revoked_by" },
      { t: "invitations", c: "status" },
      { t: "invoice_settings", c: "round_off_ledger_id" },
      { t: "invoices", c: "company_gstin" }, // D-065: the GST snapshot of a DRAFT (the guard trigger refuses a posted invoice)
      { t: "invoices", c: "company_state" },
      { t: "invoices", c: "due_date" }, // the voucher, company and kind of an invoice never change
      { t: "invoices", c: "gst_taxed" },
      { t: "invoices", c: "notes" },
      { t: "invoices", c: "party_gstin" },
      { t: "invoices", c: "party_ledger_id" },
      { t: "invoices", c: "party_reference" },
      { t: "invoices", c: "party_state" },
      { t: "invoices", c: "place_of_supply" },
      { t: "invoices", c: "round_off" },
      { t: "invoices", c: "subtotal" },
      { t: "invoices", c: "tax_rounding" },
      { t: "invoices", c: "tax_total" },
      { t: "invoices", c: "total" },
      { t: "items", c: "code" }, // an item's id and company never change
      { t: "items", c: "default_tax_rate_id" }, // D-065
      { t: "items", c: "hsn_sac" },
      { t: "items", c: "is_active" },
      { t: "items", c: "name" },
      { t: "items", c: "purchase_rate" },
      { t: "items", c: "sale_rate" },
      { t: "items", c: "unit" },
      { t: "items", c: "updated_at" },
      { t: "items", c: "updated_by" },
      { t: "ledgers", c: "code" },
      { t: "ledgers", c: "description" },
      { t: "ledgers", c: "group_id" },
      { t: "ledgers", c: "is_active" },
      { t: "ledgers", c: "name" },
      { t: "ledgers", c: "party_kind" },
      { t: "memberships", c: "role_id" },
      { t: "memberships", c: "status" },
      { t: "party_tax_details", c: "gstin" },
      { t: "party_tax_details", c: "state_code" },
      { t: "party_tax_details", c: "updated_at" },
      { t: "party_tax_details", c: "updated_by" },
      { t: "roles", c: "name" },
      { t: "roles", c: "permissions" },
      { t: "stock_layers", c: "qty_remaining" }, // the quantity received and the source movement never change
      { t: "stock_layers", c: "value_remaining" },
      { t: "stock_positions", c: "last_in_qty" },
      { t: "stock_positions", c: "last_in_value" },
      { t: "stock_positions", c: "qty" },
      { t: "stock_positions", c: "updated_at" },
      { t: "stock_positions", c: "value" },
      { t: "stock_sequences", c: "last_seq" },
      { t: "stock_settings", c: "adjustment_ledger_id" },
      { t: "stock_settings", c: "cogs_ledger_id" },
      { t: "stock_settings", c: "inventory_ledger_id" },
      { t: "tax_rates", c: "is_active" }, // D-065: the percentage, id and company of a rate never change
      { t: "tax_rates", c: "name" },
      { t: "tax_rates", c: "updated_at" },
      { t: "tax_rates", c: "updated_by" },
      { t: "voucher_number_formats", c: "min_digits" },
      { t: "voucher_number_formats", c: "prefix" },
      { t: "voucher_sequences", c: "last_number" },
      { t: "vouchers", c: "discarded_at" },
      { t: "vouchers", c: "discarded_by" },
      { t: "vouchers", c: "fy_id" },
      { t: "vouchers", c: "narration" },
      { t: "vouchers", c: "number" },
      { t: "vouchers", c: "posted_at" },
      { t: "vouchers", c: "posted_by" },
      { t: "vouchers", c: "status" },
      { t: "vouchers", c: "voucher_date" },
    ]);
  });

  it("nobody can connect as app_definer (NOLOGIN, no password)", async () => {
    const { localConnection } = await import("../../scripts/db/lib.mjs");
    const base = localConnection("app_runtime");
    const client = new pg.Client({ ...base, user: "app_definer", password: "anything" });
    await expect(client.connect()).rejects.toThrow();
    await client.end().catch(() => undefined);
  });

  it("a function created by app_owner is NOT executable by PUBLIC (default privileges)", async () => {
    await inRolledBackTx("owner", {}, async (c) => {
      await c.query("CREATE FUNCTION app.zz_probe() RETURNS int LANGUAGE sql AS 'select 1'");
      const { rows } = await c.query(
        "SELECT (SELECT proacl::text FROM pg_proc WHERE proname='zz_probe' AND pronamespace='app'::regnamespace) AS acl",
      );
      expect(rows[0].acl).toBe("{app_owner=X/app_owner}");
      await c.query("CREATE DOMAIN app.zz_dom AS int");
      const t = await c.query("SELECT typacl::text AS acl FROM pg_type WHERE typname='zz_dom'");
      expect(t.rows[0].acl).toBe("{app_owner=U/app_owner}");
    });
  });

  it("every function in app pins nothing dangerous: plpgsql functions set search_path", async () => {
    const rows = await q<{ proname: string }>(
      `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang
        WHERE n.nspname='app' AND l.lanname='plpgsql' AND (p.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%'))`,
    );
    expect(rows).toEqual([]);
  });
});

describe("the migration role is also constrained", () => {
  it("app_owner cannot create roles or databases or read auth.users", async () => {
    await withOwner(async (c) => {
      expect(await tryStatement(c, "CREATE ROLE evil")).toBe("42501");
      expect(await tryStatement(c, "CREATE DATABASE evil")).toMatch(/^(42501|25001)$/);
      expect(await tryStatement(c, "SELECT * FROM auth.users")).toBe("42501");
    });
  });

  it("FORCE'd RLS applies to the owner: with no policy for app_owner it cannot even read the tables", async () => {
    await inRolledBackTx("owner", { userId: "00000000-0000-0000-0000-000000000000" }, async (c) => {
      for (const t of TABLES) {
        const { rows } = await c.query(`SELECT count(*)::int AS n FROM app.${t}`);
        expect(rows[0].n).toBe(0);
      }
    });
  });

  it("app_runtime cannot read the sqlstate-less error path either: unknown relation is 42P01, not a leak", async () => {
    await inRolledBackTx("runtime", {}, async (c) => {
      expect(await tryStatement(c, "SELECT * FROM app.does_not_exist")).toBe("42P01");
    });
    expect(await sqlState(async () => undefined)).toBe("OK");
  });
});

async function withOwner(fn: (c: pg.Client) => Promise<void>): Promise<void> {
  await inRolledBackTx("owner", {}, fn);
}
