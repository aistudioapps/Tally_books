/**
 * Helpers for the database tests. Roles used (all on the LOCAL stack only):
 *   runtime  app_runtime       - what the application connects as; the subject of most tests
 *   owner    app_owner         - the migration role (FORCE'd RLS applies to it too)
 *   admin    supabase_admin    - local superuser, used ONLY to arrange fixtures and inspect the catalog
 */
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { loadLocalEnv, localConnection } from "../../../scripts/db/lib.mjs";
import { PERMISSIONS } from "../../../src/lib/permissions";

export type TestRole = "runtime" | "owner" | "admin";

/**
 * A REAL-shaped Auth access token (HS256, signed with the LOCAL Auth secret) as GoTrue would issue it. The database,
 * in its strong identity mode (D-047), verifies exactly this. Options let a test forge every kind of bad token.
 */
export function mintToken(opts: {
  sub: string;
  aal?: "aal1" | "aal2";
  expiresInSeconds?: number;
  secret?: string;
  alg?: string;
  claims?: Record<string, unknown>;
}): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: opts.alg ?? "HS256", typ: "JWT" });
  const body = b64({
    aud: "authenticated",
    role: "authenticated",
    sub: opts.sub,
    aal: opts.aal ?? "aal2",
    iat: now,
    exp: now + (opts.expiresInSeconds ?? 3600),
    ...opts.claims,
  });
  const secret = opts.secret ?? (loadLocalEnv().GOTRUE_JWT_SECRET as string);
  const sig = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

/** Set the transaction-local context exactly as withUser()/withTenant() do: the claimed id AND the user's own token. */
export async function setContext(
  c: pg.Client,
  ctx: { userId?: string; companyId?: string; aal?: "aal1" | "aal2" },
): Promise<void> {
  await c.query(
    "SELECT set_config('app.user_id', $1, true), set_config('app.company_id', $2, true), set_config('app.jwt', $3, true)",
    [ctx.userId ?? "", ctx.companyId ?? "", ctx.userId ? mintToken({ sub: ctx.userId, aal: ctx.aal }) : ""],
  );
}
const ROLE_NAME: Record<TestRole, "app_runtime" | "app_owner" | "supabase_admin"> = {
  runtime: "app_runtime",
  owner: "app_owner",
  admin: "supabase_admin",
};

export async function connect(role: TestRole): Promise<pg.Client> {
  const client = new pg.Client(localConnection(ROLE_NAME[role]));
  await client.connect();
  return client;
}

/** Run `fn` on a fresh connection and always close it. */
export async function withClient<T>(role: TestRole, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = await connect(role);
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

export interface Context {
  userId?: string;
  companyId?: string;
}

/**
 * Run `fn` inside ONE transaction as `role` with transaction-local context (what withUser()/withTenant()
 * will do in Q5). The transaction is ALWAYS rolled back, so nothing a test does here persists.
 */
export async function inRolledBackTx<T>(role: TestRole, ctx: Context, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  return withClient(role, async (c) => {
    await c.query("BEGIN");
    try {
      if (ctx.userId !== undefined) await setContext(c, { userId: ctx.userId });
      if (ctx.companyId !== undefined) await c.query("SELECT set_config('app.company_id', $1, true)", [ctx.companyId]);
      return await fn(c);
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
    }
  });
}

/** Resolve with the error's SQLSTATE code if `fn` fails, or "OK" if it succeeds. */
export async function sqlState(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return "OK";
  } catch (error) {
    return (error as { code?: string }).code ?? `NO_CODE:${(error as Error).message}`;
  }
}

/** Run a statement inside a SAVEPOINT so a failure does not abort the surrounding transaction. */
export async function tryStatement(c: pg.Client, sql: string, params: unknown[] = []): Promise<string> {
  await c.query("SAVEPOINT t");
  try {
    await c.query(sql, params);
    await c.query("RELEASE SAVEPOINT t");
    return "OK";
  } catch (error) {
    await c.query("ROLLBACK TO SAVEPOINT t");
    return (error as { code?: string }).code ?? "NO_CODE";
  }
}

export const uuid = (): string => randomUUID();

export interface Fixture {
  userA: string;
  userB: string;
  userC: string;
  companyX: string; // A: active member; B: invited only
  companyY: string; // B: active member
  companyZ: string; // nobody
  companyS: string; // C: suspended member
  systemRole: string;
  roleX: string;
  roleY: string;
  cleanup: () => Promise<void>;
}

/**
 * Arrange a small multi-tenant data set as the superuser, with unique ids and names so repeated runs never
 * collide, and return a cleanup that deletes exactly these rows. Nothing is ever truncated, so a developer's
 * own local data is never touched.
 */
export async function createFixture(): Promise<Fixture> {
  const tag = randomUUID().slice(0, 8);
  const f = {
    userA: uuid(),
    userB: uuid(),
    userC: uuid(),
    companyX: uuid(),
    companyY: uuid(),
    companyZ: uuid(),
    companyS: uuid(),
    systemRole: uuid(),
    roleX: uuid(),
    roleY: uuid(),
  };
  const admin = await connect("admin");
  try {
    await admin.query("BEGIN");
    // Arrangement is not an audited business action: skip triggers (audit capture, last-owner) for these inserts.
    await admin.query("SET LOCAL session_replication_role = replica");
    for (const [id, who] of [
      [f.userA, "a"],
      [f.userB, "b"],
      [f.userC, "c"],
    ] as const) {
      await admin.query("INSERT INTO app.users (id, email, full_name) VALUES ($1, $2, $3)", [
        id,
        `${who}-${tag}@example.test`,
        `User ${who.toUpperCase()}`,
      ]);
    }
    for (const [id, name] of [
      [f.companyX, "X"],
      [f.companyY, "Y"],
      [f.companyZ, "Z"],
      [f.companyS, "S"],
    ] as const) {
      await admin.query("INSERT INTO app.companies (id, name) VALUES ($1, $2)", [id, `Company ${name} ${tag}`]);
    }
    // The fixture's "system" role holds every permission (like Owner); the clerk roles hold only company.view.
    await admin.query(
      "INSERT INTO app.roles (id, company_id, name, is_system, permissions) VALUES ($1, NULL, $2, true, $3)",
      [f.systemRole, `Owner ${tag}`, [...PERMISSIONS]],
    );
    await admin.query(
      "INSERT INTO app.roles (id, company_id, name, permissions) VALUES ($1, $2, $3, $4), ($5, $6, $7, $8)",
      [
        f.roleX,
        f.companyX,
        `Clerk X ${tag}`,
        ["company.view", "members.view"],
        f.roleY,
        f.companyY,
        `Clerk Y ${tag}`,
        ["company.view", "members.view"],
      ],
    );
    const m = (company: string, user: string, role: string, status: string) =>
      admin.query("INSERT INTO app.memberships (company_id, user_id, role_id, status) VALUES ($1,$2,$3,$4)", [
        company,
        user,
        role,
        status,
      ]);
    await m(f.companyX, f.userA, f.systemRole, "active");
    await m(f.companyX, f.userB, f.roleX, "invited");
    await m(f.companyY, f.userB, f.roleY, "active");
    await m(f.companyS, f.userC, f.systemRole, "suspended");
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK").catch(() => undefined);
    await admin.end();
    throw error;
  }
  await admin.end();

  const cleanup = async () => {
    await withClient("admin", async (c) => {
      const companies = [f.companyX, f.companyY, f.companyZ, f.companyS];
      const users = [f.userA, f.userB, f.userC];
      // Test cleanup is not an application path: it bypasses triggers (the audit log is append-only otherwise) and
      // removes the audit rows the tests themselves created. Superuser only; nothing outside these ids is touched.
      await c.query("SET session_replication_role = replica");
      await c.query(
        "DELETE FROM app.audit_log WHERE company_id = ANY($1::uuid[]) OR actor_user_id = ANY($2::uuid[]) OR entity_id = ANY($3::text[])",
        [companies, users, [...users, ...companies, f.systemRole, f.roleX, f.roleY]],
      );
      await c.query("DELETE FROM app.invitations WHERE company_id = ANY($1::uuid[])", [companies]);
      for (const table of [
        // Phase 3d: the credit/debit note tables reference the invoices, their lines, ledgers, items and tax rates, so they go first
        "credit_debit_note_tax_lines",
        "credit_debit_note_lines",
        "credit_debit_notes",
        // Phase 3c: the quotation/order tables reference ledgers, items, tax rates and vouchers, so they go first
        "business_document_tax_lines",
        "business_document_lines",
        "business_documents",
        "business_document_sequences",
        "stock_layers",
        "stock_positions",
        "stock_movements",
        "stock_sequences",
        "stock_adjustment_lines",
        "stock_settings",
        "items",
        "company_policies",
        "invoice_tax_lines",
        "gst_settings",
        "gst_registration",
        "party_tax_details",
        "invoice_lines",
        "tax_rates",
        "invoices",
        "invoice_settings",
        "voucher_lines",
        "voucher_reversals",
        "voucher_sequences",
        "voucher_number_formats",
        "vouchers",
        "ledgers",
        "account_groups",
        "financial_years",
      ]) {
        await c.query(`DELETE FROM app.${table} WHERE company_id = ANY($1::uuid[])`, [companies]);
      }
      await c.query("DELETE FROM app.memberships WHERE company_id = ANY($1::uuid[]) OR user_id = ANY($2::uuid[])", [
        companies,
        users,
      ]);
      await c.query("DELETE FROM app.roles WHERE id = ANY($1::uuid[])", [[f.systemRole, f.roleX, f.roleY]]);
      await c.query("DELETE FROM app.companies WHERE id = ANY($1::uuid[])", [companies]);
      await c.query("DELETE FROM app.users WHERE id = ANY($1::uuid[])", [users]);
    });
  };
  return { ...f, cleanup };
}

// ------------------------------------------------------------------------------------------------------------
// Scenario: arrange data as the superuser and act as app_runtime INSIDE THE SAME ROLLED-BACK TRANSACTION.
// Nothing persists, so tests need no cleanup. `as()` switches to app_runtime with a transaction-local context
// (exactly what withUser()/withTenant() set); RLS, grants and function ACLs then apply in full, because a
// superuser that SET ROLEs to a non-superuser role is bound by that role's privileges.
// ------------------------------------------------------------------------------------------------------------
export interface Scenario {
  c: pg.Client;
  /** Assurance level of the tokens `as()` mints (default aal2: two-step verified). */
  aal: "aal1" | "aal2";
  /** Arrange (superuser, triggers OFF so setup is not audited and not subject to the last-owner rule). */
  admin(opts?: { triggers?: boolean }): Promise<void>;
  /** Act as app_runtime with this context (user and, optionally, company). */
  as(userId: string | undefined, companyId?: string): Promise<void>;
  user(label?: string): Promise<{ id: string; email: string }>;
  company(label?: string): Promise<string>;
  /** Membership by SYSTEM role name (the real templates) or by role id. */
  member(companyId: string, userId: string, role: string, status?: string): Promise<void>;
  customRole(companyId: string, name: string, permissions: string[]): Promise<string>;
  roleId(systemName: string): Promise<string>;
  q<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Exactly the first row (throws when there is none). */
  one<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T>;
  /** Attempt a statement in a savepoint: "OK", or the kg_* token / SQLSTATE of the failure. */
  kg(sql: string, params?: unknown[]): Promise<string>;
}

const KG = /kg_[a-z_]+/;

export async function scenario<T>(
  fn: (s: Scenario) => Promise<T>,
  opts: { identity?: "verified" | "trusted_context" } = {},
): Promise<T> {
  const c = await connect("admin");
  const roleIds = new Map<string, string>();
  const s: Scenario = {
    c,
    aal: "aal2",
    async admin(opts) {
      await c.query("RESET ROLE");
      await c.query(`SET LOCAL session_replication_role = ${opts?.triggers ? "origin" : "replica"}`);
    },
    async as(userId, companyId) {
      await c.query("RESET ROLE");
      await c.query("SET LOCAL session_replication_role = origin");
      await setContext(c, { userId, companyId, aal: s.aal });
      await c.query("SET LOCAL ROLE app_runtime");
    },
    async user(label = "u") {
      await s.admin();
      const id = uuid();
      const email = `${label.toLowerCase()}-${randomUUID().slice(0, 8)}@example.test`;
      await c.query("INSERT INTO app.users (id, email, full_name) VALUES ($1, $2, $3)", [id, email, `User ${label}`]);
      return { id, email };
    },
    async company(label = "c") {
      await s.admin();
      const id = uuid();
      await c.query("INSERT INTO app.companies (id, name) VALUES ($1, $2)", [id, `Co ${label} ${id.slice(0, 6)}`]);
      return id;
    },
    async roleId(name) {
      // Preloaded when the scenario starts, so calling it never switches the current role or trigger mode.
      const id = roleIds.get(name);
      if (!id) throw new Error(`system role ${name} missing`);
      return id;
    },
    async member(companyId, userId, role, status = "active") {
      const roleId = /^[0-9a-f-]{36}$/.test(role) ? role : await s.roleId(role);
      await s.admin();
      await c.query("INSERT INTO app.memberships (company_id, user_id, role_id, status) VALUES ($1,$2,$3,$4)", [
        companyId,
        userId,
        roleId,
        status,
      ]);
    },
    async customRole(companyId, name, permissions) {
      await s.admin();
      const id = uuid();
      await c.query("INSERT INTO app.roles (id, company_id, name, permissions) VALUES ($1,$2,$3,$4)", [
        id,
        companyId,
        name,
        permissions,
      ]);
      return id;
    },
    async q(sql, params = []) {
      return (await c.query(sql, params)).rows;
    },
    async one(sql, params = []) {
      const rows = (await c.query(sql, params)).rows;
      if (rows.length === 0) throw new Error(`expected a row from: ${sql.slice(0, 60)}`);
      return rows[0];
    },
    async kg(sql, params = []) {
      await c.query("SAVEPOINT s");
      try {
        await c.query(sql, params);
        await c.query("RELEASE SAVEPOINT s");
        return "OK";
      } catch (error) {
        await c.query("ROLLBACK TO SAVEPOINT s");
        const e = error as { code?: string; message?: string };
        return KG.exec(e.message ?? "")?.[0] ?? e.code ?? "NO_CODE";
      }
    },
  };
  try {
    await c.query("BEGIN");
    await s.admin();
    const { rows } = await c.query("SELECT id, name FROM app.roles WHERE company_id IS NULL");
    for (const r of rows) roleIds.set(r.name as string, r.id as string);
    // The suite runs in the strong identity mode the local stack is configured with (db:setup). Tests about the
    // documented guardrail limitation (SD-02) ask for the trusted-context mode: switched back INSIDE this
    // transaction, which is rolled back, so nothing persists.
    if (opts.identity === "trusted_context") await c.query("SELECT app.configure_identity('trusted_context', NULL)");
    return await fn(s);
  } finally {
    await c.query("ROLLBACK").catch(() => undefined);
    await c.end();
  }
}

/** A random invitation token and the SHA-256 the application stores (what the application does). */
export function newToken(): { token: string; hash: Buffer } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: createHash("sha256").update(token).digest() };
}
