/**
 * The hosted provisioning tool (docs/runbooks/hosted-provision.md): the pure decisions and the command-line refusals.
 * Nothing here contacts a database or a network; the end-to-end proof against the local stack is
 * tests/db/hosted-provision.test.ts. Fake credentials are assembled at run time (no connection-string-shaped literal).
 */
import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { UsageError, scrub, secretsOf } from "../../scripts/hosted/hosted-lib.mjs";
import {
  APP_ROLE_ATTRS,
  adminRoleName,
  assertJwtSecret,
  assertRolePasswords,
  checkSecondLatch,
  computePads,
  decideIdentity,
  evaluateFacts,
  evaluateMigrationState,
  failedMigrationGuidance,
  listRepoMigrations,
  parseAdminUrl,
  parseProvisionArgs,
  planBootstrap,
  projectRefOf,
  runBootstrapSteps,
  targetFor,
  userFor,
  type BootstrapFacts,
} from "../../scripts/hosted/provision-lib.mjs";
import { inspectionSections, runApply, runCheck, runVerify } from "../../scripts/hosted/provision.mjs";

const ROOT = path.resolve(__dirname, "../..");
const REF = "abcdefghijklmnopqrst";
const HOST = "aws-0-ap-south-1.pooler.supabase.com";
const ADMIN_PW = ["Adm1n", "P@ss/word", "x9"].join("");
const OWNER_PW = "owner-password-0123456789-abcdef";
const RUNTIME_PW = "runtime-password-0123456789-abcd";
const makeUrl = (user = `postgres.${REF}`, host = HOST, port = 5432, pw = ADMIN_PW, extra = "") =>
  [
    "postgresql://",
    encodeURIComponent(user),
    ":",
    encodeURIComponent(pw),
    "@",
    host,
    ":",
    String(port),
    "/postgres",
    extra,
  ].join("");
const quiet = () => undefined;

describe("arguments: exactly one mode, no secret in any message", () => {
  it("no mode: UsageError that carries the usage text", () => {
    expect(() => parseProvisionArgs([])).toThrow(/exactly one mode/);
    expect(() => parseProvisionArgs(["--confirm-host", "x"])).toThrow(UsageError);
  });
  it("two modes, even the same one twice: refused", () => {
    expect(() => parseProvisionArgs(["--check", "--apply"])).toThrow(/exactly one mode/);
    expect(() => parseProvisionArgs(["--verify", "--verify"])).toThrow(/exactly one mode/);
  });
  it("reads each option; --identity and --yes-i-confirm belong to --apply only", () => {
    const a = parseProvisionArgs([
      "--apply",
      "--confirm-host",
      "H",
      "--yes-i-confirm",
      "H",
      "--identity",
      "verified_hs256",
      "--ca-file",
      "c.pem",
    ]);
    expect(a).toMatchObject({
      mode: "apply",
      confirmHost: "H",
      yesConfirm: "H",
      identity: "verified_hs256",
      caFile: "c.pem",
    });
    expect(() => parseProvisionArgs(["--check", "--identity", "trusted_context"])).toThrow(/only used with --apply/);
    expect(() => parseProvisionArgs(["--verify", "--yes-i-confirm", "H"])).toThrow(/only used with --apply/);
    expect(() => parseProvisionArgs(["--apply", "--identity", "nonsense"])).toThrow(
      /trusted_context or verified_hs256/,
    );
    expect(parseProvisionArgs(["--help"]).help).toBe(true);
  });
  it("an unknown argument or a missing value is refused WITHOUT echoing the value (it could be a pasted URL)", () => {
    const url = makeUrl();
    for (const argv of [
      ["--check", "--url", url],
      ["--check", url],
      ["--check", "--confirm-host"],
    ]) {
      let message = "";
      try {
        parseProvisionArgs(argv);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain(ADMIN_PW);
      expect(message).not.toContain(url);
    }
  });
});

describe("targets: one administrator URL, three roles (the pooler's .<project-ref> suffix)", () => {
  it("reads the real pooler and direct shapes", () => {
    const pooled = parseAdminUrl(makeUrl());
    expect(pooled).toMatchObject({ host: HOST, port: 5432, user: `postgres.${REF}`, database: "postgres" });
    const direct = parseAdminUrl(makeUrl("postgres", `db.${REF}.supabase.co`));
    expect(direct.user).toBe("postgres");
  });
  it("derives the user names: postgres.<ref> -> app_owner.<ref>, app_runtime.<ref>; a direct connection uses plain names", () => {
    const pooled = parseAdminUrl(makeUrl());
    expect(userFor(pooled, "app_owner")).toBe(`app_owner.${REF}`);
    expect(userFor(pooled, "app_runtime")).toBe(`app_runtime.${REF}`);
    expect(projectRefOf(`postgres.${REF}`)).toBe(REF);
    expect(projectRefOf("postgres")).toBe("");
    expect(adminRoleName(`app_owner.${REF}`)).toBe("app_owner");
    const direct = parseAdminUrl(makeUrl("postgres", `db.${REF}.supabase.co`));
    expect(userFor(direct, "app_owner")).toBe("app_owner");
    const t = targetFor(pooled, "app_runtime", RUNTIME_PW);
    expect(t).toMatchObject({
      host: HOST,
      port: 5432,
      database: "postgres",
      user: `app_runtime.${REF}`,
      password: RUNTIME_PW,
    });
  });
  it("refuses the transaction-mode pooler port 6543 on any host, with a fixed message", () => {
    for (const host of [HOST, "127.0.0.1", "db.example.test"]) {
      expect(() => parseAdminUrl(makeUrl(`postgres.${REF}`, host, 6543))).toThrow(/transaction-mode pooler/);
    }
  });
  it("refuses a user that is not the postgres role, a missing value, and a smuggled option; none echoes the password", () => {
    for (const [raw, pattern] of [
      [makeUrl(`app_owner.${REF}`), /postgres role/],
      [undefined, /KHATA_HOSTED_ADMIN_URL is not set/],
      [makeUrl("postgres", HOST, 5432, ADMIN_PW, "?options=-c%20x%3D1"), /only sslmode is allowed/],
      ["not a url " + ADMIN_PW, /could not be read/],
    ] as const) {
      let message = "";
      try {
        parseAdminUrl(raw);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(pattern);
      expect(message).not.toContain(ADMIN_PW);
    }
  });
});

describe("passwords and the second latch", () => {
  const ok = { owner: OWNER_PW, runtime: RUNTIME_PW, adminPassword: ADMIN_PW };
  it("accepts two different long passwords without whitespace", () => {
    expect(() => assertRolePasswords(ok)).not.toThrow();
  });
  it.each([
    ["owner too short", { ...ok, owner: "short-but-no-space-1234" }, /at least 24/],
    ["runtime too short", { ...ok, runtime: "x".repeat(23) }, /at least 24/],
    ["whitespace", { ...ok, owner: `${OWNER_PW} x` }, /whitespace/],
    ["same as each other", { ...ok, runtime: OWNER_PW }, /different from each other/],
    [
      "same as the administrator's",
      { ...ok, owner: ADMIN_PW.padEnd(30, "z"), adminPassword: ADMIN_PW.padEnd(30, "z") },
      /administrator/,
    ],
    ["owner missing", { ...ok, owner: undefined }, /KHATA_HOSTED_OWNER_PASSWORD is not set/],
  ])("%s: refused, the message holds no password", (_n, input, pattern) => {
    let message = "";
    try {
      assertRolePasswords(input as never);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(pattern);
    for (const s of [OWNER_PW, RUNTIME_PW, ADMIN_PW]) expect(message).not.toContain(s);
  });
  it("the JWT secret needs 32 bytes and is never echoed", () => {
    expect(() => assertJwtSecret("")).toThrow(/KHATA_HOSTED_JWT_SECRET/);
    expect(() => assertJwtSecret("short-secret")).toThrow(/shorter than 32/);
    expect(() => assertJwtSecret("x".repeat(32))).not.toThrow();
  });
  it("the second latch needs the host typed again (case and spaces ignored); anything else is refused", () => {
    expect(() => checkSecondLatch(` ${HOST.toUpperCase()} `, HOST)).not.toThrow();
    for (const typed of [undefined, "", "yes", makeUrl(), "other.example"]) {
      expect(() => checkSecondLatch(typed, HOST)).toThrow(/does not match the target host/);
    }
  });
});

const role = (over: Record<string, unknown> = {}) => ({
  rolcanlogin: true,
  rolsuper: false,
  rolcreatedb: false,
  rolcreaterole: false,
  rolreplication: false,
  rolbypassrls: false,
  rolinherit: false,
  rolconfig: null,
  ...over,
});
const EMPTY: BootstrapFacts = {
  roles: { app_owner: null, app_runtime: null, app_definer: null },
  passwordOk: { app_owner: null, app_runtime: null },
  definerGrant: false,
  btreeGistSchema: null,
  schemas: { app: null, app_meta: null },
};
const FULL: BootstrapFacts = {
  roles: {
    app_owner: role(),
    app_runtime: role({
      rolconfig: [
        "log_parameter_max_length=0",
        "statement_timeout=15s",
        "lock_timeout=5s",
        "idle_in_transaction_session_timeout=30s",
      ],
    }),
    app_definer: role({ rolcanlogin: false }),
  },
  passwordOk: { app_owner: true, app_runtime: true },
  definerGrant: true,
  btreeGistSchema: "extensions",
  schemas: {
    app: { owner: "app_owner", publicAcl: false, runtimeUsage: true },
    app_meta: { owner: "app_owner", publicAcl: false, runtimeUsage: false },
  },
};

describe("the bootstrap plan: idempotent, and an unexpected role is a refusal", () => {
  it("an empty project: every step is to do, nothing is refused", () => {
    const plan = planBootstrap(EMPTY);
    expect(plan.refusals).toEqual([]);
    expect(plan.todo.length).toBe(plan.steps.length);
  });
  it("a fully provisioned project: nothing to do (a second run changes nothing)", () => {
    const plan = planBootstrap(FULL);
    expect(plan.refusals).toEqual([]);
    expect(plan.todo).toEqual([]);
  });
  it("only what is missing is to do (a partly provisioned project)", () => {
    const plan = planBootstrap({
      ...FULL,
      roles: { ...FULL.roles, app_runtime: role({ rolconfig: ["statement_timeout=15s"] }) },
      btreeGistSchema: null,
    });
    expect(plan.todo.map((s) => s.id)).toEqual([
      "extension",
      "setting:log_parameter_max_length",
      "setting:lock_timeout",
      "setting:idle_in_transaction_session_timeout",
    ]);
  });
  it.each([
    ["superuser", { rolsuper: true }],
    ["bypassrls", { rolbypassrls: true }],
    ["createrole", { rolcreaterole: true }],
    ["createdb", { rolcreatedb: true }],
    ["replication", { rolreplication: true }],
    ["inherit", { rolinherit: true }],
    ["no login", { rolcanlogin: false }],
  ])("app_runtime with a tampered attribute (%s): refused, never fixed", (label, over) => {
    const plan = planBootstrap({
      ...FULL,
      roles: { ...FULL.roles, app_runtime: role({ ...over, rolconfig: FULL.roles.app_runtime?.rolconfig }) },
    });
    expect(plan.refusals.join(" ")).toContain("unexpected attributes");
    expect(plan.refusals.join(" ")).toContain("never changes an existing role");
    void label;
  });
  it("app_definer that can log in is refused; a password that does not open an existing role is refused", () => {
    expect(planBootstrap({ ...FULL, roles: { ...FULL.roles, app_definer: role() } }).refusals.join(" ")).toContain(
      "app_definer",
    );
    const bad = planBootstrap({ ...FULL, passwordOk: { app_owner: false, app_runtime: true } }).refusals.join(" ");
    expect(bad).toContain("does not open it");
    expect(bad).toContain("does not rotate passwords");
  });
  it("a schema owned by someone else, btree_gist in another schema: refused", () => {
    const p1 = planBootstrap({
      ...FULL,
      schemas: { ...FULL.schemas, app: { owner: "postgres", publicAcl: false, runtimeUsage: true } },
    });
    expect(p1.refusals.join(" ")).toContain("Schema app exists but is owned by another role");
    const p2 = planBootstrap({ ...FULL, btreeGistSchema: "public" });
    expect(p2.refusals.join(" ")).toContain("btree_gist");
  });
  it("a schema open to PUBLIC, or without USAGE for app_runtime, is to do (the closing statements are repeatable)", () => {
    expect(
      planBootstrap({
        ...FULL,
        schemas: { ...FULL.schemas, app_meta: { owner: "app_owner", publicAcl: true, runtimeUsage: false } },
      }).todo.map((s) => s.id),
    ).toEqual(["schemas"]);
    expect(
      planBootstrap({
        ...FULL,
        schemas: { ...FULL.schemas, app: { owner: "app_owner", publicAcl: false, runtimeUsage: false } },
      }).todo.map((s) => s.id),
    ).toEqual(["schemas"]);
  });
});

/** A recording client: answers just enough for the two bootstrap programs and records every statement. */
function recorder() {
  const sql: string[] = [];
  return {
    sql,
    client: {
      query: async (text: string, params?: unknown[]) => {
        sql.push(text);
        if (text.startsWith("SELECT 1 FROM pg_roles")) return { rows: [] };
        if (text.includes("rolcanlogin") || text.includes("AS nologin"))
          return { rows: [{ rolcanlogin: true, nologin: true, unprivileged: true }] };
        if (text.startsWith("SELECT format('ALTER ROLE"))
          return { rows: [{ sql: `ALTER ROLE ${String(params?.[0])} PASSWORD <literal>` }] };
        return { rows: [] };
      },
    },
  };
}

const bootstrapRecording: string[] = [];
vi.mock("pg", () => ({
  default: {
    Client: class {
      async connect() {}
      async end() {}
      async query(text: string, params?: unknown[]) {
        bootstrapRecording.push(text);
        if (text.startsWith("SELECT 1 FROM pg_roles")) return { rows: [] };
        if (text.includes("rolcanlogin") || text.includes("AS nologin"))
          return { rows: [{ rolcanlogin: true, nologin: true, unprivileged: true }] };
        if (text.startsWith("SELECT format('ALTER ROLE"))
          return { rows: [{ sql: `ALTER ROLE ${String(params?.[0])} PASSWORD <literal>` }] };
        return { rows: [] };
      }
    },
  },
}));
vi.mock("../../scripts/db/lib.mjs", () => ({
  localConnection: (user: string) => ({
    host: "127.0.0.1",
    port: 1,
    database: "x",
    user,
    password: "unit-test-only-not-secret",
  }),
}));

describe("parity with scripts/db/bootstrap.mjs: the same statements, in the same order", () => {
  it("running bootstrap.mjs and the provisioning bootstrap on an empty project issues identical DDL", async () => {
    const bootstrapModule = "../../scripts/db/bootstrap.mjs"; // a variable: it has no type declaration file
    await import(/* @vite-ignore */ bootstrapModule);
    await vi.waitFor(() => expect(bootstrapRecording).toContain("REVOKE app_owner FROM postgres"), { timeout: 5000 });
    const isDdl = (s: string) => !/^(SELECT|BEGIN|COMMIT|ROLLBACK)/.test(s);
    const fromBootstrap = bootstrapRecording.filter(isDdl);

    const rec = recorder();
    await runBootstrapSteps(rec.client, planBootstrap(EMPTY), { ownerPassword: OWNER_PW, runtimePassword: RUNTIME_PW });
    const mine = rec.sql.filter(isDdl);
    expect(mine).toEqual(fromBootstrap);
    expect(mine.length).toBeGreaterThan(15);
    // The role attribute sets are the same constants, and no password is ever put into a statement by string concatenation.
    expect(APP_ROLE_ATTRS).toBe("LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT");
    expect(rec.sql.join("\n")).not.toContain(OWNER_PW);
    expect(rec.sql[0]).toBe("BEGIN");
    expect(rec.sql.at(-1)).toBe("COMMIT");
  });
  it("a failure inside the bootstrap rolls the whole transaction back", async () => {
    const sql: string[] = [];
    const client = {
      query: async (text: string) => {
        sql.push(text);
        if (text.startsWith("CREATE SCHEMA IF NOT EXISTS app ")) throw new Error("boom");
        return { rows: [{ sql: "x" }] };
      },
    };
    await expect(
      runBootstrapSteps(client, planBootstrap(EMPTY), { ownerPassword: OWNER_PW, runtimePassword: RUNTIME_PW }),
    ).rejects.toThrow("boom");
    expect(sql.at(-1)).toBe("ROLLBACK");
    expect(sql).not.toContain("COMMIT");
  });
});

describe("the migration history against the repository", () => {
  const repo = [
    { name: "20260101000000_a", checksum: "aa" },
    { name: "20260102000000_b", checksum: "bb" },
    { name: "20260103000000_c", checksum: "cc" },
  ];
  const row = (name: string, checksum: string, finished = true, rolled_back = false) => ({
    name,
    checksum,
    finished,
    rolled_back,
  });
  it("empty database: all pending, no problem", () => {
    expect(evaluateMigrationState([], repo)).toEqual({ problems: [], applied: 0, pending: repo.map((m) => m.name) });
  });
  it("partly applied: the rest is pending", () => {
    const s = evaluateMigrationState([row(repo[0]!.name, "aa"), row(repo[1]!.name, "bb")], repo);
    expect(s.problems).toEqual([]);
    expect(s.pending).toEqual([repo[2]!.name]);
    expect(s.applied).toBe(2);
  });
  it("a failed migration stops everything", () => {
    const s = evaluateMigrationState([row(repo[0]!.name, "aa"), row(repo[1]!.name, "bb", false, false)], repo);
    expect(s.problems.map((p) => p.kind)).toEqual(["failed"]);
  });
  it("a rolled-back migration that was not applied again stops everything; one applied again later is only history", () => {
    expect(evaluateMigrationState([row(repo[0]!.name, "aa", false, true)], repo).problems.map((p) => p.kind)).toEqual([
      "rolled-back",
    ]);
    expect(
      evaluateMigrationState([row(repo[0]!.name, "old", false, true), row(repo[0]!.name, "aa")], repo).problems,
    ).toEqual([]);
  });
  it("a migration the checkout does not have, and a changed checksum, stop everything", () => {
    expect(evaluateMigrationState([row("20269999000000_future", "zz")], repo).problems.map((p) => p.kind)).toEqual([
      "unknown",
    ]);
    const s = evaluateMigrationState([row(repo[0]!.name, "changed")], repo);
    expect(s.problems.map((p) => p.kind)).toEqual(["checksum"]);
    expect(s.problems[0]!.text).toContain("fix forward");
  });
  it("the failure guidance names the exact prisma command and is text only", () => {
    const text = failedMigrationGuidance("20260102000000_b").join("\n");
    expect(text).toContain("pnpm exec prisma migrate resolve --rolled-back 20260102000000_b");
    expect(text).toContain("pnpm exec prisma migrate deploy");
  });
  it("lists the repository's own migrations with the SHA-256 of the file bytes (what Prisma stores)", () => {
    const real = listRepoMigrations(path.join(ROOT, "prisma", "migrations"));
    expect(real.length).toBeGreaterThan(15);
    const first = real[0]!;
    const bytes = readFileSync(path.join(ROOT, "prisma", "migrations", first.name, "migration.sql"));
    expect(first.checksum).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(real.map((m) => m.name)).toEqual([...real.map((m) => m.name)].sort());
    const dir = mkdtempSync(path.join(tmpdir(), "khata-prov-mig-"));
    try {
      mkdirSync(path.join(dir, "20260101000000_x"));
      writeFileSync(path.join(dir, "20260101000000_x", "migration.sql"), "SELECT 1;\n");
      writeFileSync(path.join(dir, "migration_lock.toml"), 'provider = "postgresql"\n');
      expect(listRepoMigrations(dir).map((m) => m.name)).toEqual(["20260101000000_x"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("identity mode decisions", () => {
  it("a fresh database is already in the default mode: nothing to do", () => {
    expect(decideIdentity({ current: "trusted_context" }).action).toBe("none");
  });
  it("the default never downgrades a database in the stronger mode; an explicit request does", () => {
    expect(decideIdentity({ current: "verified_hs256" }).action).toBe("none");
    expect(decideIdentity({ current: "verified_hs256", requested: "trusted_context", explicit: true }).action).toBe(
      "set",
    );
  });
  it("verified_hs256: set when new or the key differs, nothing when the same key is already loaded", () => {
    expect(decideIdentity({ current: "trusted_context", requested: "verified_hs256", explicit: true }).action).toBe(
      "set",
    );
    expect(
      decideIdentity({ current: "verified_hs256", requested: "verified_hs256", explicit: true, sameKey: false }).action,
    ).toBe("set");
    expect(
      decideIdentity({ current: "verified_hs256", requested: "verified_hs256", explicit: true, sameKey: true }).action,
    ).toBe("none");
  });
  it("the pads are the HMAC pads: HMAC(key, m) = sha256(opad || sha256(ipad || m)), for short and long secrets", () => {
    for (const secret of ["s".repeat(40), "k".repeat(90)]) {
      const { ipad, opad } = computePads(secret);
      expect(ipad.length).toBe(64);
      const m = Buffer.from("header.payload");
      const inner = createHash("sha256")
        .update(Buffer.concat([ipad, m]))
        .digest();
      const viaPads = createHash("sha256")
        .update(Buffer.concat([opad, inner]))
        .digest("hex");
      expect(viaPads).toBe(createHmac("sha256", secret).update(m).digest("hex"));
    }
  });
});

describe("the check/verify report", () => {
  const platformFacts = (over: Record<string, unknown> = {}) => ({
    server: { num: 170012, version: "PostgreSQL 17.12 on x86_64" },
    admin: { user: "postgres", rolsuper: false, rolcreaterole: true },
    platform: true,
    roles: { app_owner: null, app_runtime: null, app_definer: null },
    definerGrant: false,
    schemas: { app: null, app_meta: null },
    extensionsInstalled: [{ extname: "plpgsql", schema: "pg_catalog" }],
    btreeGistSchema: null,
    appTables: 0,
    privilegedExtensions: [],
    apiAccess: [],
    dataApiSchemas: null,
    migrations: "none",
    identityMode: null,
    ...over,
  });
  it("an empty project is NOT PROVISIONED: warnings, never FAIL, in --check", () => {
    const items = evaluateFacts(platformFacts());
    expect(items.every((i) => i && typeof i.status === "string")).toBe(true);
    expect(items.filter((i) => i.status === "FAIL")).toEqual([]);
    expect(items.filter((i) => i.status === "WARN").map((i) => i.name)).toEqual(
      expect.arrayContaining(["role app_owner", "schema app", "extension btree_gist", "migration history"]),
    );
  });
  it("the same empty project is a FAIL in --verify (strict)", () => {
    const names = evaluateFacts(platformFacts(), { strict: true })
      .filter((i) => i.status === "FAIL")
      .map((i) => i.name);
    expect(names).toEqual(expect.arrayContaining(["role app_owner", "schema app", "extension btree_gist"]));
  });
  it("a tampered role, an API role with privileges, an exposed schema, a dangerous extension: reported", () => {
    const items = evaluateFacts(
      platformFacts({
        roles: {
          app_owner: role(),
          app_runtime: role({ rolbypassrls: true }),
          app_definer: role({ rolcanlogin: false }),
        },
        apiAccess: [{ role: "anon", schema: "app", usage: true, tables: 2, functions: 0 }],
        dataApiSchemas: "public, app",
        privilegedExtensions: ["pg_net", "citext"],
      }),
    );
    const by = (n: string) => items.find((i) => i.name === n);
    expect(by("role app_runtime")?.status).toBe("FAIL");
    expect(by("anon on app")?.status).toBe("FAIL");
    expect(by("Data API exposed schemas")?.status).toBe("FAIL");
    expect(by("extensions a normal role may create (SD-13)")?.status).toBe("WARN");
  });
  it("what cannot be read says so instead of guessing", () => {
    const items = evaluateFacts(platformFacts({ privilegedExtensions: null, migrations: null }));
    expect(items.find((i) => i.name === "Data API exposed schemas")?.detail).toContain("check the dashboard");
    expect(items.find((i) => i.name === "migration history")?.status).toBe("WARN");
    expect(items.find((i) => i.name === "identity mode")?.status).toBe("WARN");
  });
  it("a server older than PostgreSQL 16 fails", () => {
    expect(
      evaluateFacts(platformFacts({ server: { num: 150004, version: "PostgreSQL 15.4" } })).find(
        (i) => i.name === "server version",
      )?.status,
    ).toBe("FAIL");
  });
  it("reuses the read-only inspection pack: its sections 2 to 6 are runnable on an empty project (no cast of the app schema)", () => {
    const s = inspectionSections();
    for (const n of [2, 3, 4, 5, 6]) expect(s.get(n)).toBeTruthy();
    for (const n of [2, 3, 4, 5, 6]) expect(s.get(n)).not.toMatch(/'app'::regnamespace|ROLLBACK/);
    expect(s.get(2)).toContain("supautils.privileged_extensions");
  });
});

describe("no secret in any thrown message or output; the latches come before any connection", () => {
  const url = makeUrl();
  const spy = () => {
    const calls: string[] = [];
    return {
      calls,
      deps: {
        createClient: () => {
          calls.push("createClient");
          throw new Error("must not connect");
        },
      },
    };
  };
  const base = { url, confirmHost: HOST, ownerPassword: OWNER_PW, runtimePassword: RUNTIME_PW, log: quiet };
  it("wrong or missing --confirm-host: refused before any connection, on every mode", async () => {
    for (const run of [runCheck, runVerify, runApply] as const) {
      for (const confirmHost of [undefined, "", "other.example", url]) {
        const s = spy();
        const lines: string[] = [];
        await expect(
          run({ ...base, confirmHost, deps: s.deps, log: (l: string) => lines.push(l) } as never),
        ).rejects.toBeInstanceOf(UsageError);
        expect(s.calls).toEqual([]);
        expect(lines.join("\n")).not.toContain(ADMIN_PW);
        expect(lines[0]).toBe(`Target: ${HOST}:5432/postgres`);
      }
    }
  });
  it("--apply with weak or equal passwords: refused before any connection", async () => {
    const s = spy();
    await expect(runApply({ ...base, ownerPassword: "short", deps: s.deps })).rejects.toThrow(/at least 24/);
    await expect(runApply({ ...base, runtimePassword: OWNER_PW, deps: s.deps })).rejects.toThrow(
      /different from each other/,
    );
    await expect(runApply({ ...base, identity: "verified_hs256", deps: s.deps })).rejects.toThrow(
      /KHATA_HOSTED_JWT_SECRET/,
    );
    expect(s.calls).toEqual([]);
  });
  it("a connection error that echoes the URL, the user and the passwords is scrubbed", async () => {
    const leak = `could not connect to ${url} as postgres.${REF} password=${ADMIN_PW} ${encodeURIComponent(ADMIN_PW)} ${OWNER_PW}`;
    const deps = {
      createClient: () => ({
        on: () => undefined,
        connect: async () => {
          throw new Error(leak);
        },
        end: async () => undefined,
      }),
    };
    for (const run of [runCheck, runVerify, runApply] as const) {
      let message = "";
      try {
        await run({ ...base, deps } as never);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).not.toBe("");
      for (const secret of [ADMIN_PW, encodeURIComponent(ADMIN_PW), OWNER_PW, RUNTIME_PW, url, REF])
        expect(message).not.toContain(secret);
    }
    expect(scrub(leak, secretsOf(parseAdminUrl(url), url))).not.toContain(ADMIN_PW);
  });
});

describe("source hygiene: no environment file, no local stack, no shell", () => {
  const files = ["provision-lib.mjs", "provision.mjs", "provision-hosted.mjs"];
  it.each(files)("scripts/hosted/%s", (name) => {
    const text = readFileSync(path.join(ROOT, "scripts", "hosted", name), "utf8");
    expect(text).not.toMatch(
      /(^|[^.\w])\.env\b|infra\/local|ENV_FILE|loadLocalEnv|localConnection|localUrl|ensureLocalEnv|from\s+"\.\.\/db\//,
    );
    expect(text).not.toMatch(/shell:\s*true|(^|[^.\w])exec(Sync)?\(/);
    expect(text).not.toMatch(/--password|PGPASSWORD=/);
  });
  it("only provision-reference.mjs touches the local stack, and provision.mjs loads it only for --verify", () => {
    const ref = readFileSync(path.join(ROOT, "scripts", "hosted", "provision-reference.mjs"), "utf8");
    expect(ref).toContain("localConnection");
    const main = readFileSync(path.join(ROOT, "scripts", "hosted", "provision.mjs"), "utf8");
    expect(main).toContain('await import("./provision-reference.mjs")');
    expect(main).not.toMatch(/^import .*provision-reference/m);
  });
  it("the bootstrap script and the local guard are untouched in behaviour: still 127.0.0.1 only", () => {
    const lib = readFileSync(path.join(ROOT, "scripts", "db", "lib.mjs"), "utf8");
    expect(lib).toContain('export const DB_HOST = "127.0.0.1";');
  });
});

describe("the command line (no database: every case ends before any connection)", () => {
  const SCRIPT = path.join(ROOT, "scripts", "hosted", "provision-hosted.mjs");
  const REMOTE = "203.0.113.9"; // TEST-NET-3: a connection attempt would hang, which these tests would notice
  const run = (args: string[], extra: Record<string, string> = {}) => {
    const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
    for (const k of [
      "KHATA_HOSTED_ADMIN_URL",
      "KHATA_HOSTED_OWNER_PASSWORD",
      "KHATA_HOSTED_RUNTIME_PASSWORD",
      "KHATA_HOSTED_JWT_SECRET",
    ]) {
      if (!(k in extra)) delete env[k];
    }
    const started = Date.now();
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, env, encoding: "utf8", timeout: 20_000 });
    return { status: r.status, out: `${r.stdout}\n${r.stderr}`, ms: Date.now() - started };
  };
  const adminUrl = makeUrl(`postgres.${REF}`, REMOTE);
  const ENV = {
    KHATA_HOSTED_ADMIN_URL: adminUrl,
    KHATA_HOSTED_OWNER_PASSWORD: OWNER_PW,
    KHATA_HOSTED_RUNTIME_PASSWORD: RUNTIME_PW,
  };
  const noSecrets = (out: string) => {
    for (const s of [ADMIN_PW, encodeURIComponent(ADMIN_PW), OWNER_PW, RUNTIME_PW, adminUrl, REF])
      expect(out).not.toContain(s);
  };
  it("no mode: prints the usage and exits 2", () => {
    const r = run([], ENV);
    expect(r.status).toBe(2);
    expect(r.out).toContain("Choose exactly one mode");
    expect(r.out).toContain("Usage: pnpm db:provision:hosted");
    noSecrets(r.out);
  });
  it("two modes: exits 2", () => {
    expect(run(["--check", "--apply"], ENV).status).toBe(2);
  });
  it("--help exits 0", () => {
    expect(run(["--help"]).status).toBe(0);
  });
  it("without the administrator URL: names the variable", () => {
    const r = run(["--check", "--confirm-host", REMOTE]);
    expect(r.status).toBe(2);
    expect(r.out).toContain("KHATA_HOSTED_ADMIN_URL is not set");
  });
  it.each(["--check", "--apply", "--verify"])(
    "%s without --confirm-host: shows only the redacted target, refuses, no connection",
    (mode) => {
      const r = run([mode], ENV);
      expect(r.status).toBe(2);
      expect(r.out).toContain(`Target: ${REMOTE}:5432/postgres`);
      expect(r.out).toContain("--confirm-host");
      expect(r.ms).toBeLessThan(8000);
      noSecrets(r.out);
    },
  );
  it("a wrong --confirm-host, even a pasted URL: refuses without echoing it", () => {
    for (const typed of ["198.51.100.1", adminUrl]) {
      const r = run(["--apply", "--confirm-host", typed], ENV);
      expect(r.status).toBe(2);
      expect(r.out).toContain("does not match the target host");
      noSecrets(r.out);
    }
  });
  it("the transaction-mode pooler port is refused", () => {
    const r = run(["--check", "--confirm-host", REMOTE], {
      ...ENV,
      KHATA_HOSTED_ADMIN_URL: makeUrl(`postgres.${REF}`, REMOTE, 6543),
    });
    expect(r.status).toBe(2);
    expect(r.out).toContain("transaction-mode pooler");
    noSecrets(r.out);
  });
  it("--apply with a short owner password: refused before any connection, the password is not echoed", () => {
    const r = run(["--apply", "--confirm-host", REMOTE], { ...ENV, KHATA_HOSTED_OWNER_PASSWORD: "tooshort" });
    expect(r.status).toBe(2);
    expect(r.out).toContain("at least 24");
    expect(r.out).not.toContain("tooshort");
    expect(r.ms).toBeLessThan(8000);
    noSecrets(r.out);
  });
  it("an unknown argument is refused without echoing it", () => {
    const r = run(["--check", "--url", adminUrl], ENV);
    expect(r.status).toBe(2);
    noSecrets(r.out);
  });
});
