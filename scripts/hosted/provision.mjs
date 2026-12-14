/**
 * The hosted provisioning tool as a library: `runCheck()`, `runApply()` and `runVerify()`. The command line is
 * provision-hosted.mjs; the runbook is docs/runbooks/hosted-provision.md; the pure decisions are in provision-lib.mjs.
 *
 * It never reads an environment FILE and never touches the local stack (the one local-stack helper, which builds the
 * reference catalog for --verify, lives in provision-reference.mjs and is loaded only by --verify). The administrator URL and
 * the two role passwords come in as arguments from the command line, which takes them from the environment only.
 *
 * Statements the tool runs against the project are, and only are: reads (catalog views, the migration history, a read-only
 * identity probe), the bootstrap statements of provision-lib.mjs (inside ONE transaction), `prisma migrate deploy`, and
 * `app.configure_identity()`. Nothing deletes or updates business data.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { checkConfirmHost, scrub, secretsOf, tail } from "./hosted-lib.mjs";
import {
  API_ROLES,
  SCHEMAS,
  UsageError,
  assertJwtSecret,
  assertRolePasswords,
  checkSecondLatch,
  computePads,
  countStatuses,
  decideIdentity,
  evaluateFacts,
  evaluateMigrationState,
  extraSecrets,
  failedMigrationGuidance,
  formatItem,
  listRepoMigrations,
  parseAdminUrl,
  planBootstrap,
  redactedTarget,
  runBootstrapSteps,
  targetFor,
  TLS_NOTE,
} from "./provision-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const MIGRATIONS_DIR = path.join(ROOT, "prisma", "migrations");
const INSPECTION_SQL = path.join(ROOT, "scripts", "hosted", "readonly-inspection.sql");

/** A refusal or a failed proof: the message is fixed text and was already shown; the exit code is 1. */
export class ProvisionFailure extends Error {
  constructor(message) {
    super(message);
    this.name = "ProvisionFailure";
  }
}

function createClient(target, caFile) {
  let ssl = { rejectUnauthorized: false }; // `require`: encrypted, certificate NOT verified (stated in the runbook)
  if (target.sslmode === "disable") ssl = false;
  else if (caFile) ssl = { ca: readFileSync(caFile, "utf8"), rejectUnauthorized: true };
  const client = new pg.Client({
    host: target.host,
    port: target.port,
    user: target.user,
    password: target.password,
    database: target.database,
    ssl,
    application_name: "khata-hosted-provision",
    connectionTimeoutMillis: 30_000,
  });
  client.on("error", () => undefined); // reported by the operation that needs the session, scrubbed
  return client;
}

/** Everything the run must never print. */
function secretsFor(target, rawUrl, inputs) {
  return [...secretsOf(target, rawUrl), ...extraSecrets(inputs)].sort((a, b) => b.length - a.length);
}

async function scrubbed(secrets, fn) {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof UsageError || error instanceof ProvisionFailure) throw error;
    const clean = new Error(scrub(error?.message ?? "unknown error", secrets));
    clean.code = error?.code;
    throw clean;
  }
}

const connect = async (deps, target, caFile) => {
  const client = (deps.createClient ?? createClient)(target, caFile);
  await client.connect();
  return client;
};

/** Does `target` log in? Only a refusal of the password counts as "no"; any other error is a real failure. */
async function canLogin(deps, target, caFile) {
  let client;
  try {
    client = await connect(deps, target, caFile);
    await client.query("SELECT 1");
    return true;
  } catch (error) {
    if (
      error?.code === "28P01" ||
      /password authentication failed|authentication failed|invalid password/i.test(error?.message ?? "")
    ) {
      return false;
    }
    throw error;
  } finally {
    await client?.end().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Reading facts (strictly read-only: READ ONLY transactions that end with ROLLBACK)
// ---------------------------------------------------------------------------------------------------------------

/** The sections of scripts/hosted/readonly-inspection.sql that are safe on a project that is not provisioned yet (2 to 6). */
export function inspectionSections() {
  const text = readFileSync(INSPECTION_SQL, "utf8");
  const parts = text.split(/^-- (\d)\. /m); // ["head", "1", "body1", "2", "body2", ...]
  const out = new Map();
  for (let i = 1; i < parts.length; i += 2) out.set(Number(parts[i]), parts[i + 1]);
  return out;
}

const ONE_OF = (result, field) =>
  (Array.isArray(result) ? result : [result]).find((r) => r.fields?.[0]?.name === field);

export async function readAdminFacts(client) {
  await client.query("BEGIN READ ONLY");
  try {
    const server = (
      await client.query(
        `SELECT version() AS version, current_setting('server_version_num')::int AS num, current_user AS u,
                r.rolsuper, r.rolcreaterole
           FROM pg_roles r WHERE r.rolname = current_user`,
      )
    ).rows[0];
    const roleNames = ["app_owner", "app_runtime", "app_definer", ...API_ROLES, "supabase_admin", "authenticator"];
    const roleRows = (
      await client.query(
        `SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit, rolconfig
           FROM pg_roles WHERE rolname = ANY($1::text[])`,
        [roleNames],
      )
    ).rows;
    const roles = Object.fromEntries(roleNames.map((n) => [n, roleRows.find((r) => r.rolname === n) ?? null]));
    const major = Math.floor(server.num / 10000);
    const definerGrant =
      major >= 16
        ? (
            await client.query(
              `SELECT EXISTS (SELECT 1 FROM pg_auth_members am
                                JOIN pg_roles m ON m.oid = am.member JOIN pg_roles g ON g.oid = am.roleid
                               WHERE m.rolname = 'app_owner' AND g.rolname = 'app_definer'
                                 AND am.set_option AND NOT am.inherit_option) AS ok`,
            )
          ).rows[0].ok
        : false;
    const schemaRows = (
      await client.query(
        `SELECT n.nspname AS name, pg_get_userbyid(n.nspowner) AS owner,
                EXISTS (SELECT 1 FROM aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a WHERE a.grantee = 0) AS public_acl
           FROM pg_namespace n WHERE n.nspname = ANY($1::text[])`,
        [SCHEMAS],
      )
    ).rows;
    const schemas = {};
    for (const s of SCHEMAS) {
      const row = schemaRows.find((r) => r.name === s);
      schemas[s] = row
        ? {
            owner: row.owner,
            publicAcl: row.public_acl,
            runtimeUsage: roles.app_runtime
              ? (
                  await client.query(
                    "SELECT has_schema_privilege('app_runtime', $1::text::regnamespace, 'USAGE') AS u",
                    [s],
                  )
                ).rows[0].u
              : false,
          }
        : null;
    }
    const extensionsInstalled = (
      await client.query(
        "SELECT e.extname, n.nspname AS schema FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace ORDER BY 1",
      )
    ).rows;
    const btreeGistSchema = extensionsInstalled.find((e) => e.extname === "btree_gist")?.schema ?? null;
    const tableRows = (
      await client.query(
        `SELECT n.nspname AS schema, c.relname AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
                pg_get_userbyid(c.relowner) AS owner
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = ANY($1::text[]) AND c.relkind IN ('r', 'p') ORDER BY 1, 2`,
        [SCHEMAS],
      )
    ).rows;

    // Settings and the platform's list of extensions a normal role may create: from the read-only inspection pack.
    let privilegedExtensions = null;
    const sections = inspectionSections();
    await client.query("SAVEPOINT inspection");
    try {
      // The pack's section text starts after its "-- n. " marker: put the comment marker back so the heading is a comment.
      const settings = ONE_OF(await client.query(`-- ${sections.get(2)}`), "name");
      const row = settings?.rows.find((r) => r.name === "supautils.privileged_extensions");
      if (row)
        privilegedExtensions = String(row.setting)
          .split(",")
          .map((x) => x.trim());
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT inspection");
      privilegedExtensions = null;
    }
    const platform = Boolean(roles.supabase_admin || roles.authenticator);

    const apiAccess = [];
    for (const role of API_ROLES) {
      if (!roles[role]) continue;
      for (const s of SCHEMAS) {
        if (!schemas[s]) continue;
        const r = (
          await client.query(
            `SELECT has_schema_privilege($1::text, $2::text::regnamespace, 'USAGE') AS usage,
                    (SELECT count(*)::int FROM pg_class c WHERE c.relnamespace = $2::text::regnamespace
                        AND ((c.relkind IN ('r','p','v','m','f') AND has_table_privilege($1::text, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
                          OR (c.relkind = 'S' AND has_sequence_privilege($1::text, c.oid, 'USAGE,SELECT,UPDATE')))) AS tables,
                    (SELECT count(*)::int FROM pg_proc p WHERE p.pronamespace = $2::text::regnamespace
                        AND has_function_privilege($1::text, p.oid, 'EXECUTE')) AS functions`,
            [role, s],
          )
        ).rows[0];
        apiAccess.push({ role, schema: s, usage: r.usage, tables: r.tables, functions: r.functions });
      }
    }
    const authCfg = roles.authenticator?.rolconfig ?? [];
    const dataApi = authCfg.find((c) => c.startsWith("pgrst.db_schemas="));
    return {
      server,
      admin: { user: server.u, rolsuper: server.rolsuper, rolcreaterole: server.rolcreaterole },
      platform,
      roles,
      definerGrant,
      schemas,
      extensionsInstalled,
      btreeGistSchema,
      tables: tableRows,
      appTables: tableRows.filter((t) => t.schema === "app").length,
      privilegedExtensions,
      apiAccess,
      dataApiSchemas: dataApi ? dataApi.slice("pgrst.db_schemas=".length) : null,
    };
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
  }
}

/** As `app_owner`: the migration history, and the identity mode through the definer role (read-only). */
export async function readOwnerFacts(client, { secret } = {}) {
  await client.query("BEGIN READ ONLY");
  try {
    const has = (await client.query("SELECT to_regclass('app_meta._prisma_migrations') IS NOT NULL AS ok")).rows[0].ok;
    const rows = has
      ? (
          await client.query(
            `SELECT migration_name AS name, checksum, finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS rolled_back
               FROM app_meta._prisma_migrations ORDER BY started_at, migration_name`,
          )
        ).rows
      : null;
    let identity = null;
    await client.query("SAVEPOINT identity");
    try {
      await client.query("SET LOCAL ROLE app_definer");
      const pads = secret ? computePads(secret) : null;
      const r = pads
        ? await client.query(
            "SELECT identity_mode, (jwt_ipad = $1::bytea AND jwt_opad = $2::bytea) AS same FROM app.auth_settings WHERE id = 1",
            [pads.ipad, pads.opad],
          )
        : await client.query("SELECT identity_mode, false AS same FROM app.auth_settings WHERE id = 1");
      if (r.rows[0]) identity = { mode: r.rows[0].identity_mode, same: Boolean(r.rows[0].same) };
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT identity").catch(() => undefined);
    }
    return { rows, identity };
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Prisma
// ---------------------------------------------------------------------------------------------------------------

/** `prisma migrate deploy` as app_owner. The URL goes into the CHILD's environment only; its output is scrubbed. */
export function defaultRunMigrate({ ownerTarget, caFile, secrets }) {
  const require = createRequire(import.meta.url);
  const cli = require.resolve("prisma/build/index.js");
  const params = new URLSearchParams({ schema: "app_meta" });
  if (ownerTarget.sslmode === "disable") params.set("sslmode", "disable");
  else {
    params.set("sslmode", "require");
    if (caFile) params.set("sslcert", path.resolve(caFile));
  }
  const url = `postgresql://${encodeURIComponent(ownerTarget.user)}:${encodeURIComponent(ownerTarget.password)}@${ownerTarget.host.includes(":") ? `[${ownerTarget.host}]` : ownerTarget.host}:${ownerTarget.port}/${encodeURIComponent(ownerTarget.database)}?${params}`;
  const env = { ...process.env };
  for (const k of [
    "KHATA_HOSTED_ADMIN_URL",
    "KHATA_HOSTED_OWNER_PASSWORD",
    "KHATA_HOSTED_RUNTIME_PASSWORD",
    "KHATA_HOSTED_JWT_SECRET",
  ]) {
    delete env[k];
  }
  Object.assign(env, { MIGRATION_DATABASE_URL: url, PRISMA_HIDE_UPDATE_MESSAGE: "1", CHECKPOINT_DISABLE: "1" });
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, "migrate", "deploy"], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "";
    const take = (piece) => {
      out = (out + piece.toString("utf8")).slice(-6000);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.once("error", (e) => resolve({ ok: false, output: scrub(e.message, [...secrets, url]) }));
    child.once("close", (code) => resolve({ ok: code === 0, output: scrub(out, [...secrets, url]) }));
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Shared start: parse, show the target, the first latch
// ---------------------------------------------------------------------------------------------------------------

function begin({ url, confirmHost, log }) {
  const target = parseAdminUrl(url);
  log(`Target: ${redactedTarget(target)}`);
  log(TLS_NOTE);
  checkConfirmHost(target, confirmHost);
  return target;
}

function report(items, log) {
  for (const i of items) log(formatItem(i));
  return countStatuses(items);
}

/** Facts the three modes share, read with the administrator connection and (when it can be opened) the owner's. */
async function gather({ deps, target, caFile, ownerPassword, secret, repo }) {
  const admin = await connect(deps, target, caFile);
  let facts;
  try {
    facts = await readAdminFacts(admin);
  } finally {
    await admin.end().catch(() => undefined);
  }
  let owner = { rows: null, identity: null, readable: false };
  if (facts.roles.app_owner && ownerPassword) {
    const ownerTarget = targetFor(target, "app_owner", ownerPassword);
    if (await canLogin(deps, ownerTarget, caFile)) {
      const c = await connect(deps, ownerTarget, caFile);
      try {
        owner = { ...(await readOwnerFacts(c, { secret })), readable: true };
      } finally {
        await c.end().catch(() => undefined);
      }
    }
  }
  const migrations = owner.readable
    ? owner.rows === null
      ? "none"
      : evaluateMigrationState(owner.rows, repo)
    : facts.roles.app_owner
      ? null
      : "none";
  facts.migrations = migrations;
  facts.identityMode = owner.identity?.mode ?? null;
  return { facts, owner };
}

// ---------------------------------------------------------------------------------------------------------------
// --check
// ---------------------------------------------------------------------------------------------------------------

/** Read-only report. Returns `{ ok, items, counts }`; `ok` is false on any FAIL. */
export async function runCheck(options) {
  const {
    url,
    confirmHost,
    ownerPassword,
    caFile,
    deps = {},
    log = console.log,
    migrationsDir = MIGRATIONS_DIR,
  } = options;
  const target = begin({ url, confirmHost, log });
  const secrets = secretsFor(target, url, { ownerPassword });
  return scrubbed(secrets, async () => {
    const { facts } = await gather({ deps, target, caFile, ownerPassword, repo: listRepoMigrations(migrationsDir) });
    const items = evaluateFacts(facts, { strict: false });
    const counts = report(items, log);
    log(
      facts.schemas.app
        ? `CHECK ${counts.FAIL === 0 ? "PASSED" : "FAILED"}: ${counts.PASS} PASS, ${counts.WARN} WARN, ${counts.FAIL} FAIL (nothing was changed).`
        : `NOT PROVISIONED: nothing from Khata Grid exists on this project yet (${counts.PASS} PASS, ${counts.WARN} WARN, ${counts.FAIL} FAIL; nothing was changed).`,
    );
    return { ok: counts.FAIL === 0, items, counts, facts };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// --apply
// ---------------------------------------------------------------------------------------------------------------

export async function runApply(options) {
  const {
    url,
    confirmHost,
    yesConfirm,
    askConfirm,
    ownerPassword,
    runtimePassword,
    identity,
    jwtSecret,
    caFile,
    deps = {},
    log = console.log,
    migrationsDir = MIGRATIONS_DIR,
  } = options;
  const target = begin({ url, confirmHost, log });
  assertRolePasswords({ owner: ownerPassword, runtime: runtimePassword, adminPassword: target.password });
  const requested = identity ?? "trusted_context";
  if (requested === "verified_hs256") assertJwtSecret(jwtSecret);
  const secrets = secretsFor(target, url, { ownerPassword, runtimePassword, jwtSecret });

  return scrubbed(secrets, async () => {
    const repo = listRepoMigrations(migrationsDir);
    const ownerTarget = targetFor(target, "app_owner", ownerPassword);
    const runtimeTarget = targetFor(target, "app_runtime", runtimePassword);
    // 1. Read what is there. Existing roles are tried with the given passwords (a role that exists must open with them).
    const admin = await connect(deps, target, caFile);
    let facts;
    try {
      facts = await readAdminFacts(admin);
    } finally {
      await admin.end().catch(() => undefined);
    }
    const passwordOk = { app_owner: null, app_runtime: null };
    if (facts.roles.app_owner) passwordOk.app_owner = await canLogin(deps, ownerTarget, caFile);
    if (facts.roles.app_runtime) passwordOk.app_runtime = await canLogin(deps, runtimeTarget, caFile);
    const plan = planBootstrap({ ...facts, passwordOk });

    let ownerFacts = { rows: null, identity: null };
    if (facts.roles.app_owner && passwordOk.app_owner) {
      const c = await connect(deps, ownerTarget, caFile);
      try {
        ownerFacts = await readOwnerFacts(c, { secret: requested === "verified_hs256" ? jwtSecret : undefined });
      } finally {
        await c.end().catch(() => undefined);
      }
    }
    const state = evaluateMigrationState(ownerFacts.rows ?? [], repo);
    const current = ownerFacts.identity?.mode ?? "trusted_context"; // a database without the function starts in the migration default
    const idDecision = decideIdentity({
      current,
      requested,
      explicit: identity !== undefined,
      sameKey: ownerFacts.identity?.same ?? false,
    });

    // 2. Show the plan.
    log("Planned steps:");
    for (const s of plan.steps) log(`  ${s.todo ? "TO DO" : "done "}  ${s.label}`);
    log(
      `  ${state.pending.length > 0 ? "TO DO" : "done "}  migrations: ${state.pending.length} to apply, ${state.applied} already applied`,
    );
    log(`  ${idDecision.action === "set" ? "TO DO" : "done "}  identity mode: ${idDecision.note}`);

    // 3. Refusals: nothing has been changed.
    const refusals = [...plan.refusals];
    for (const p of state.problems) refusals.push(p.text);
    if (facts.admin.user !== "postgres") refusals.push("The connection is not the postgres role.");
    if (Math.floor(facts.server.num / 10000) < 16)
      refusals.push("The server is older than PostgreSQL 16; the bootstrap and migrations need 16 or newer.");
    if (refusals.length > 0) {
      for (const r of refusals) log(`REFUSED: ${r}`);
      for (const p of state.problems.filter((x) => x.kind === "failed"))
        for (const l of failedMigrationGuidance(p.name)) log(l);
      log("Nothing was changed.");
      throw new ProvisionFailure("refused");
    }
    if (plan.todo.length === 0 && state.pending.length === 0 && idDecision.action === "none") {
      log("Nothing to change: the project is already provisioned as this tool would do it (a second run is safe).");
      return { changed: false };
    }

    // 4. The second latch: the owner types the host again (or passes --yes-i-confirm for a run without a terminal).
    let typed = yesConfirm;
    if (typed === undefined) {
      if (!askConfirm) {
        throw new UsageError(
          "This run changes the project. Type the host at the prompt, or pass --yes-i-confirm <host> when no terminal is attached.",
        );
      }
      typed = await askConfirm(target.host);
    }
    checkSecondLatch(typed, target.host);

    // 5. Do it: the bootstrap (one transaction), then the migrations, then the identity mode.
    if (plan.todo.length > 0) {
      const c = await connect(deps, target, caFile);
      try {
        await runBootstrapSteps(c, plan, { ownerPassword, runtimePassword });
      } finally {
        await c.end().catch(() => undefined);
      }
      log("Bootstrap done (roles, schemas, extension, settings; all in one transaction).");
    }
    if (state.pending.length > 0) {
      log(`Applying ${state.pending.length} migration(s) as app_owner ...`);
      const result = await (deps.runMigrate ?? defaultRunMigrate)({ ownerTarget, caFile, secrets });
      if (!result.ok) {
        log(scrub(tail(result.output, 1500), secrets));
        let failed = null;
        try {
          const c = await connect(deps, ownerTarget, caFile);
          try {
            const after = await readOwnerFacts(c, {});
            failed = evaluateMigrationState(after.rows ?? [], repo).problems.find((p) => p.kind === "failed") ?? null;
          } finally {
            await c.end().catch(() => undefined);
          }
        } catch {
          failed = null;
        }
        log(
          "MIGRATION STOPPED. The roles and schemas exist; some migrations may be applied; the rest were not. Run --check to see where it stands.",
        );
        if (failed) for (const l of failedMigrationGuidance(failed.name)) log(l);
        throw new ProvisionFailure("migrate failed");
      }
      log("Migrations applied.");
    }
    if (idDecision.action === "set" || requested === "verified_hs256") {
      const c = await connect(deps, ownerTarget, caFile);
      try {
        const now = (await readOwnerFacts(c, { secret: requested === "verified_hs256" ? jwtSecret : undefined }))
          .identity;
        const d = decideIdentity({
          current: now?.mode ?? "trusted_context",
          requested,
          explicit: identity !== undefined,
          sameKey: now?.same ?? false,
        });
        if (d.action === "set") {
          const secret = d.mode === "verified_hs256" ? Buffer.from(jwtSecret, "utf8") : null;
          await c.query("SELECT app.configure_identity($1, $2::bytea)", [d.mode, secret]);
          log(`Identity mode: ${d.mode}.`);
        } else log(`Identity mode: ${d.note}.`);
      } finally {
        await c.end().catch(() => undefined);
      }
    }
    log("APPLY DONE. Next: run --verify. Then:");
    log("  Vercel DATABASE_URL (shape only; check it against the Connect screen of your project):");
    log("    postgresql://app_runtime.<project-ref>:<RUNTIME PASSWORD>@<pooler host>:6543/postgres");
    log(
      "    (transaction-mode pooler, port 6543, user app_runtime.<project-ref>; this was written from the vendor documentation)",
    );
    log("  Store both role passwords in your password manager now; this tool cannot show them again.");
    return { changed: true };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// --verify
// ---------------------------------------------------------------------------------------------------------------

/** What the runtime role can and cannot do, in one transaction that always rolls back. Returns report items. */
export async function probeRuntime(client) {
  const out = [];
  const add = (status, name, detail = "") => out.push({ status, name, detail });
  const attempt = async (sql) => {
    await client.query("SAVEPOINT probe");
    try {
      const r = await client.query(sql);
      await client.query("ROLLBACK TO SAVEPOINT probe");
      return { ok: true, rows: r.rows };
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT probe");
      return { ok: false, code: error.code };
    }
  };
  await client.query("BEGIN");
  try {
    const one = await attempt("SELECT 1 AS x");
    add(one.ok ? "PASS" : "FAIL", "app_runtime can connect and SELECT 1");
    const create = await attempt("CREATE TABLE app.kg_provision_probe (x integer)");
    add(
      create.ok ? "FAIL" : "PASS",
      "app_runtime cannot create a table in app",
      create.ok ? "it could" : `refused (${create.code})`,
    );
    const createPublic = await attempt("CREATE TABLE public.kg_provision_probe (x integer)");
    add(
      createPublic.ok ? "WARN" : "PASS",
      "app_runtime cannot create a table in public",
      createPublic.ok
        ? "it could; check the platform's default privileges on public"
        : `refused (${createPublic.code})`,
    );
    const setRole = await attempt("SET LOCAL ROLE app_owner");
    add(
      setRole.ok ? "FAIL" : "PASS",
      "app_runtime cannot SET ROLE app_owner",
      setRole.ok ? "it could" : `refused (${setRole.code})`,
    );
    const read = await attempt("SELECT count(*)::int AS n FROM app.companies");
    add(
      !read.ok || read.rows[0].n === 0 ? "PASS" : "FAIL",
      "app_runtime sees no business rows without a tenant context",
      read.ok ? `${read.rows[0].n} rows` : `refused (${read.code})`,
    );
    const shown = [];
    for (const [name, want] of [
      ["statement_timeout", "15s"],
      ["lock_timeout", "5s"],
      ["idle_in_transaction_session_timeout", "30s"],
      ["log_parameter_max_length", "0"],
    ]) {
      const v = (await client.query(`SHOW ${name}`)).rows[0]?.[name];
      shown.push(`${name}=${v}`);
      if (v !== want) add("FAIL", `app_runtime ${name}`, `is ${v}, expected ${want}`);
    }
    if (
      !out.some(
        (i) => i.status === "FAIL" && i.name.startsWith("app_runtime ") && /_timeout|log_parameter/.test(i.name),
      )
    ) {
      add("PASS", "app_runtime role timeouts", shown.join(", "));
    }
    // Identity mode, by behaviour: with no token, a database in trusted_context believes app.user_id; the strong mode does not.
    const probeId = "00000000-0000-4000-8000-000000000001";
    await client.query("SAVEPOINT idprobe");
    try {
      await client.query("SELECT set_config('app.user_id', $1, true), set_config('app.jwt', '', true)", [probeId]);
      const r = await client.query("SELECT app.current_user_id()::text AS u");
      add(
        "PASS",
        "identity mode (behaviour probe)",
        r.rows[0].u === probeId ? "trusted_context" : r.rows[0].u === null ? "verified_hs256" : "unexpected answer",
      );
    } catch (error) {
      add("FAIL", "identity mode (behaviour probe)", `the probe failed (${error.code})`);
    }
    await client.query("ROLLBACK TO SAVEPOINT idprobe");
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
  }
  return out;
}

/** Read-only proof. Returns `{ ok, items, counts }`. */
export async function runVerify(options) {
  const {
    url,
    confirmHost,
    ownerPassword,
    runtimePassword,
    caFile,
    deps = {},
    log = console.log,
    migrationsDir = MIGRATIONS_DIR,
  } = options;
  const target = begin({ url, confirmHost, log });
  assertRolePasswords({ owner: ownerPassword, runtime: runtimePassword, adminPassword: target.password });
  const secrets = secretsFor(target, url, { ownerPassword, runtimePassword });
  return scrubbed(secrets, async () => {
    const repo = listRepoMigrations(migrationsDir);
    const { facts } = await gather({ deps, target, caFile, ownerPassword, repo });
    const items = evaluateFacts(facts, { strict: true });
    // (b) row-level security on every table, and the runtime role owns nothing.
    const exempt = new Set(["app_meta._prisma_migrations"]);
    const noRls = facts.tables.filter((t) => !exempt.has(`${t.schema}.${t.name}`) && !(t.enabled && t.forced));
    items.push(
      facts.tables.length === 0
        ? { status: "FAIL", name: "row-level security", detail: "no tables" }
        : noRls.length === 0
          ? {
              status: "PASS",
              name: "row-level security enabled and forced",
              detail: `${facts.tables.length - exempt.size} tables (Prisma's _prisma_migrations is exempt)`,
            }
          : {
              status: "FAIL",
              name: "row-level security enabled and forced",
              detail: `missing on ${noRls
                .map((t) => `${t.schema}.${t.name}`)
                .slice(0, 5)
                .join(", ")}`,
            },
    );
    const ownedByRuntime = facts.tables.filter((t) => t.owner === "app_runtime");
    items.push(
      ownedByRuntime.length === 0
        ? { status: "PASS", name: "app_runtime owns no table" }
        : { status: "FAIL", name: "app_runtime owns no table", detail: `owns ${ownedByRuntime.length}` },
    );
    // (d) the runtime role, as the application would connect.
    const runtimeTarget = targetFor(target, "app_runtime", runtimePassword);
    let runtime;
    try {
      runtime = await connect(deps, runtimeTarget, caFile);
      items.push(...(await probeRuntime(runtime)));
    } catch (error) {
      items.push({
        status: "FAIL",
        name: "app_runtime can connect",
        detail: scrub(error.message, secrets).slice(0, 200),
      });
    } finally {
      await runtime?.end().catch(() => undefined);
    }
    // (b2) the catalog fingerprint against a reference built on the local stack.
    const ref = deps.reference ?? (await import("./provision-reference.mjs"));
    let reference = null;
    try {
      reference = await ref.buildReference({ log });
    } catch (error) {
      log(`(the reference catalog could not be built: ${scrub(error.message, secrets).slice(0, 200)})`);
    }
    if (!reference) {
      items.push({
        status: "WARN",
        name: "catalog fingerprint",
        detail: "the reference was not available (local stack not running); only the facts above were checked",
      });
    } else {
      const adminClient = await connect(deps, target, caFile);
      try {
        const hosted = await ref.collectHostedCatalog(adminClient);
        const { problems, equivalent } = ref.compareCatalog(reference.catalog, hosted);
        items.push(
          problems.length === 0
            ? {
                status: "PASS",
                name: "catalog fingerprint equals the repository's",
                detail: `${Object.keys(hosted).length} categories${reference.note ? `; ${reference.note}` : ""}`,
              }
            : {
                status: "FAIL",
                name: "catalog fingerprint equals the repository's",
                detail: problems.join(" | ").slice(0, 600),
              },
        );
        if (equivalent.length > 0)
          items.push({ status: "WARN", name: "catalog items equal up to brackets", detail: `${equivalent.length}` });
      } finally {
        await adminClient.end().catch(() => undefined);
      }
    }
    const counts = report(items, log);
    log(
      counts.FAIL === 0
        ? `VERIFY PASSED: ${counts.PASS} PASS, ${counts.WARN} WARN, 0 FAIL (nothing was changed).`
        : `VERIFY FAILED: ${counts.FAIL} FAIL (nothing was changed).`,
    );
    return { ok: counts.FAIL === 0, items, counts };
  });
}
