/**
 * Pure helpers for the HOSTED provisioning tool (`pnpm db:provision:hosted`; docs/runbooks/hosted-provision.md). No
 * network, no database connection and no local-stack file is touched here (a test enforces that), so everything in this
 * file is unit-tested without a database.
 *
 * What the tool decides here: how its arguments are read (exactly one mode), how the three connection targets are derived
 * from the ONE administrator URL (including the pooler's `.<project-ref>` user suffix), which password rules apply, the
 * two confirmation latches, which bootstrap steps are still to do (idempotence) or must be REFUSED (a role with unexpected
 * attributes is a finding, never silently fixed), what the migration history in the database means, the identity-mode
 * decision, and how the facts read from the database are turned into a PASS / WARN / FAIL list.
 *
 * Secrets: the administrator URL and the two role passwords come from the environment only (never argv, never a file).
 * Every error thrown here is a `UsageError` whose text is fixed and cannot contain any part of them.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { UsageError, parseTargetUrl, redactedTarget } from "./hosted-lib.mjs";

export { UsageError, redactedTarget };

export const ADMIN_URL_ENV = "KHATA_HOSTED_ADMIN_URL";
export const OWNER_PASSWORD_ENV = "KHATA_HOSTED_OWNER_PASSWORD";
export const RUNTIME_PASSWORD_ENV = "KHATA_HOSTED_RUNTIME_PASSWORD";
export const JWT_SECRET_ENV = "KHATA_HOSTED_JWT_SECRET";
export const MIN_ROLE_PASSWORD_LENGTH = 24;
export const MIN_JWT_SECRET_LENGTH = 32; // app.configure_identity() refuses a key shorter than 32 bytes
export const IDENTITY_MODES = ["trusted_context", "verified_hs256"];
export const MODES = ["check", "apply", "verify"];
export const SCHEMAS = ["app", "app_meta"];
export const API_ROLES = ["anon", "authenticated", "service_role"];
/** Extensions that can reach outside the database; if the platform lets a normal role create them it is SD-13. */
export const DANGEROUS_EXTENSIONS = ["http", "pg_net", "dblink", "postgres_fdw", "pg_cron"];

// ---------------------------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------------------------

export const USAGE = `Usage: pnpm db:provision:hosted <mode> --confirm-host <host> [options]
  Modes (exactly one):
    --check     read-only report of what exists on the project (PASS / WARN / FAIL)
    --apply     create the roles and schemas, apply the migrations, set the identity mode (changes the project)
    --verify    read-only proof that the project matches this repository
  Options:
    --confirm-host <host>    the host part of the target the tool prints (required for every mode)
    --yes-i-confirm <host>   --apply only: the second latch for a run without a terminal
    --identity <mode>        --apply only: trusted_context (default) or verified_hs256 (needs ${JWT_SECRET_ENV})
    --ca-file <path>         verify the server certificate against this CA file (downloaded from the dashboard)
  Environment (never arguments): ${ADMIN_URL_ENV}, ${OWNER_PASSWORD_ENV}, ${RUNTIME_PASSWORD_ENV}.
  Runbook: docs/runbooks/hosted-provision.md`;

/** Never echoes an argument value: it could be a pasted connection string or a password. */
export function parseProvisionArgs(argv) {
  const out = {
    mode: undefined,
    confirmHost: undefined,
    yesConfirm: undefined,
    identity: undefined,
    caFile: undefined,
    help: false,
  };
  const modes = [];
  const value = (i) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new UsageError(`An option is missing its value. ${USAGE}`);
    return v;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check" || arg === "--apply" || arg === "--verify") modes.push(arg.slice(2));
    else if (arg === "--confirm-host") out.confirmHost = value(i++);
    else if (arg === "--yes-i-confirm") out.yesConfirm = value(i++);
    else if (arg === "--identity") out.identity = value(i++);
    else if (arg === "--ca-file") out.caFile = value(i++);
    else if (arg === "--help" || arg === "-h") out.help = true;
    else throw new UsageError(`Unknown argument. ${USAGE}`);
  }
  if (out.help) return out;
  if (modes.length === 0) throw new UsageError(`Choose exactly one mode: --check, --apply or --verify. ${USAGE}`);
  if (new Set(modes).size !== 1 || modes.length !== 1) {
    throw new UsageError(`Choose exactly one mode (two or more were given). ${USAGE}`);
  }
  out.mode = modes[0];
  if (out.identity !== undefined) {
    if (!IDENTITY_MODES.includes(out.identity)) {
      throw new UsageError("--identity must be trusted_context or verified_hs256.");
    }
    if (out.mode !== "apply") throw new UsageError("--identity is only used with --apply.");
  }
  if (out.yesConfirm !== undefined && out.mode !== "apply") {
    throw new UsageError("--yes-i-confirm is only used with --apply.");
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Targets: one administrator URL, three roles
// ---------------------------------------------------------------------------------------------------------------

/**
 * The administrator URL: the project's `postgres` role, a session-mode pooler or direct connection. The transaction-mode
 * pooler (port 6543) is refused for every host: Prisma's migrate takes advisory locks, which do not survive it.
 */
export function parseAdminUrl(raw) {
  const target = parseTargetUrl(raw, { envName: ADMIN_URL_ENV, backupPooler: false });
  if (target.port === 6543) {
    throw new UsageError(
      "Port 6543 is the transaction-mode pooler. Provisioning needs a SESSION-mode pooler string (port 5432) or the direct connection; see the runbook.",
    );
  }
  if (adminRoleName(target.user) !== "postgres") {
    throw new UsageError(
      `${ADMIN_URL_ENV} must use the project's postgres role (user "postgres", or "postgres.<project-ref>" on the pooler).`,
    );
  }
  return target;
}

/** `postgres.abcdef` -> `postgres`; `app_owner.abcdef` -> `app_owner`; a plain role name stays. */
export function adminRoleName(user) {
  const dot = user.indexOf(".");
  return dot === -1 ? user : user.slice(0, dot);
}

/** The pooler's tenant suffix: `postgres.<ref>` -> `<ref>`; a direct connection (`postgres`) has none. */
export function projectRefOf(user) {
  const dot = user.indexOf(".");
  const ref = dot === -1 ? "" : user.slice(dot + 1);
  return ref;
}

/** The user name to connect as for `role`: `role.<ref>` behind the pooler, the plain name on a direct connection. */
export function userFor(adminTarget, role) {
  const ref = projectRefOf(adminTarget.user);
  return ref === "" ? role : `${role}.${ref}`;
}

/** The connection target for another role, on the administrator's host, port, database and TLS mode. */
export function targetFor(adminTarget, role, password) {
  return { ...adminTarget, user: userFor(adminTarget, role), password };
}

/**
 * The two role passwords: at least 24 characters, no whitespace, different from each other and from the administrator's.
 * `adminPassword` is the password inside the administrator URL. Messages never contain a password.
 */
export function assertRolePasswords({ owner, runtime, adminPassword }) {
  const check = (value, envName) => {
    if (typeof value !== "string" || value === "") throw new UsageError(`${envName} is not set.`);
    if ([...value].length < MIN_ROLE_PASSWORD_LENGTH) {
      throw new UsageError(`${envName} must be at least ${MIN_ROLE_PASSWORD_LENGTH} characters long.`);
    }
    if (/\s/.test(value)) throw new UsageError(`${envName} must not contain spaces or other whitespace.`);
  };
  check(owner, OWNER_PASSWORD_ENV);
  check(runtime, RUNTIME_PASSWORD_ENV);
  if (owner === runtime) throw new UsageError("The owner and runtime passwords must be different from each other.");
  if (owner === adminPassword || runtime === adminPassword) {
    throw new UsageError("The owner and runtime passwords must be different from the administrator password.");
  }
}

export function assertJwtSecret(secret) {
  if (typeof secret !== "string" || secret === "") {
    throw new UsageError(`--identity verified_hs256 needs ${JWT_SECRET_ENV} (the project's legacy JWT secret).`);
  }
  if (Buffer.byteLength(secret, "utf8") < MIN_JWT_SECRET_LENGTH) {
    throw new UsageError(
      `${JWT_SECRET_ENV} is shorter than ${MIN_JWT_SECRET_LENGTH} bytes; it cannot be a JWT secret.`,
    );
  }
}

/** Every string that must never reach a screen: the shared list of hosted-lib plus the passwords and the JWT secret. */
export function extraSecrets({ ownerPassword, runtimePassword, jwtSecret } = {}) {
  const out = new Set();
  for (const v of [ownerPassword, runtimePassword, jwtSecret]) {
    if (typeof v === "string" && v.length >= 1) {
      out.add(v);
      out.add(encodeURIComponent(v));
    }
  }
  return [...out];
}

// ---------------------------------------------------------------------------------------------------------------
// The two latches
// ---------------------------------------------------------------------------------------------------------------

/** The second latch (--apply): what the owner typed at the prompt, or `--yes-i-confirm`, must equal the host. */
export function checkSecondLatch(typed, host) {
  const t = typeof typed === "string" ? typed.trim().toLowerCase() : "";
  if (t === "" || t !== host) {
    throw new UsageError("The host typed to confirm does not match the target host. Nothing was changed.");
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The bootstrap, as a plan (idempotent) and as statements (the same as scripts/db/bootstrap.mjs)
// ---------------------------------------------------------------------------------------------------------------

const UNPRIVILEGED = "NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT";
export const APP_ROLE_ATTRS = `LOGIN ${UNPRIVILEGED}`;
export const DEFINER_ROLE_ATTRS = `NOLOGIN ${UNPRIVILEGED}`;
/** What the runtime role must carry (rolconfig entries, as PostgreSQL prints them). */
export const RUNTIME_SETTINGS = [
  ["log_parameter_max_length", "0", "log_parameter_max_length = 0"],
  ["statement_timeout", "15s", "statement_timeout = '15s'"],
  ["lock_timeout", "5s", "lock_timeout = '5s'"],
  ["idle_in_transaction_session_timeout", "30s", "idle_in_transaction_session_timeout = '30s'"],
];

/** Is a role row (from pg_roles) the role we designed? `definer` roles are NOLOGIN, the other two LOGIN. */
export function roleProblems(name, row) {
  const problems = [];
  const wantLogin = name !== "app_definer";
  if (Boolean(row.rolcanlogin) !== wantLogin) problems.push(wantLogin ? "cannot log in" : "can log in");
  for (const [col, label] of [
    ["rolsuper", "superuser"],
    ["rolcreatedb", "createdb"],
    ["rolcreaterole", "createrole"],
    ["rolreplication", "replication"],
    ["rolbypassrls", "bypassrls"],
    ["rolinherit", "inherit"],
  ]) {
    if (row[col]) problems.push(label);
  }
  return problems;
}

const hasSetting = (config, key, value) =>
  Array.isArray(config) && config.some((c) => c === `${key}=${value}` || c === `${key}=${value.toLowerCase()}`);

/**
 * Turn the facts read from the database into the list of bootstrap steps still to do. A step whose result already exists is
 * `done` and nothing is executed for it. Anything unexpected is a REFUSAL (the run stops before it changes anything).
 *
 * facts: { roles: {app_owner,app_runtime,app_definer: row|null}, passwordOk: {app_owner,app_runtime: boolean|null},
 *          definerGrant: boolean, extensionsSchema: boolean, btreeGistSchema: string|null,
 *          schemas: {app,app_meta: {owner, publicAcl, runtimeUsage}|null} }
 */
export function planBootstrap(facts) {
  const refusals = [];
  const steps = [];
  for (const name of ["app_owner", "app_runtime", "app_definer"]) {
    const row = facts.roles[name];
    if (row) {
      const bad = roleProblems(name, row);
      if (bad.length > 0) {
        refusals.push(
          `Role ${name} exists with unexpected attributes (${bad.join(", ")}). This tool never changes an existing role; ask for a review before anything else is done.`,
        );
      } else if (name !== "app_definer" && facts.passwordOk[name] !== true) {
        refusals.push(
          `Role ${name} exists but the password in ${name === "app_owner" ? OWNER_PASSWORD_ENV : RUNTIME_PASSWORD_ENV} does not open it. This tool does not rotate passwords; use the password that was set when the role was created.`,
        );
      }
    }
    steps.push({ id: `role:${name}`, label: `role ${name}`, todo: row === null });
  }
  steps.push({
    id: "definer-grant",
    label: "app_owner may SET ROLE to app_definer (without inheriting its rights)",
    todo: !facts.definerGrant,
  });
  const gistOk = facts.btreeGistSchema === "extensions";
  if (facts.btreeGistSchema !== null && !gistOk) {
    refusals.push(
      `Extension btree_gist is installed in schema ${facts.btreeGistSchema}, not extensions. This tool does not move extensions.`,
    );
  }
  steps.push({ id: "extension", label: "schema extensions and extension btree_gist", todo: !gistOk });
  const cfg = facts.roles.app_runtime?.rolconfig ?? null;
  for (const [key, value, sql] of RUNTIME_SETTINGS) {
    steps.push({
      id: `setting:${key}`,
      label: `app_runtime setting ${sql}`,
      todo: !(facts.roles.app_runtime && hasSetting(cfg, key, value)),
      sql,
    });
  }
  let schemasTodo = false;
  for (const s of SCHEMAS) {
    const row = facts.schemas[s];
    if (!row) schemasTodo = true;
    else if (row.owner !== "app_owner") {
      refusals.push(`Schema ${s} exists but is owned by another role. This tool does not take over a schema.`);
    } else if (row.publicAcl || (s === "app" && !row.runtimeUsage)) schemasTodo = true;
  }
  steps.push({
    id: "schemas",
    label: "schemas app and app_meta owned by app_owner, closed to PUBLIC",
    todo: schemasTodo,
  });
  return { refusals, steps, todo: steps.filter((s) => s.todo) };
}

/**
 * Execute the `todo` steps of a plan on `client` (the administrator's connection), inside ONE transaction: a failure rolls
 * the whole bootstrap back. The statements are the ones of scripts/db/bootstrap.mjs, in the same order (a test runs both
 * against a recording client and compares them). Passwords are formatted by the database (`format(%L)`), never by string
 * concatenation here.
 */
export async function runBootstrapSteps(client, plan, { ownerPassword, runtimePassword }) {
  const todo = new Set(plan.todo.map((s) => s.id));
  const passwords = { app_owner: ownerPassword, app_runtime: runtimePassword };
  await client.query("BEGIN");
  try {
    for (const name of ["app_owner", "app_runtime"]) {
      if (!todo.has(`role:${name}`)) continue;
      await client.query(`CREATE ROLE ${name} ${APP_ROLE_ATTRS}`);
      const { rows } = await client.query("SELECT format('ALTER ROLE %I PASSWORD %L', $1::text, $2::text) AS sql", [
        name,
        passwords[name],
      ]);
      await client.query(rows[0].sql);
    }
    if (todo.has("role:app_definer")) await client.query(`CREATE ROLE app_definer ${DEFINER_ROLE_ATTRS}`);
    if (todo.has("definer-grant")) await client.query("GRANT app_definer TO app_owner WITH INHERIT FALSE, SET TRUE");
    if (todo.has("extension")) {
      await client.query("CREATE SCHEMA IF NOT EXISTS extensions");
      await client.query("CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions");
    }
    for (const [key, , sql] of RUNTIME_SETTINGS) {
      if (todo.has(`setting:${key}`)) await client.query(`ALTER ROLE app_runtime SET ${sql}`);
    }
    if (todo.has("schemas")) {
      await client.query("GRANT app_owner TO postgres WITH INHERIT FALSE, SET TRUE");
      await client.query("CREATE SCHEMA IF NOT EXISTS app AUTHORIZATION app_owner");
      await client.query("CREATE SCHEMA IF NOT EXISTS app_meta AUTHORIZATION app_owner");
      await client.query("SET ROLE app_owner");
      await client.query("REVOKE ALL ON SCHEMA app, app_meta FROM PUBLIC");
      await client.query("GRANT USAGE ON SCHEMA app TO app_runtime");
      await client.query("RESET ROLE");
      await client.query("REVOKE app_owner FROM postgres");
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Migrations
// ---------------------------------------------------------------------------------------------------------------

/** The repository's migrations: folder name and the SHA-256 of `migration.sql` (what Prisma stores as the checksum). */
export function listRepoMigrations(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const file = path.join(dir, name, "migration.sql");
    if (!existsSync(file)) continue;
    out.push({ name, checksum: createHash("sha256").update(readFileSync(file)).digest("hex") });
  }
  return out;
}

/**
 * What `app_meta._prisma_migrations` means against the repository. `rows` are in the order they were started. Per name the
 * LAST row counts (after `migrate resolve --rolled-back` and a new run, an older rolled-back row of the same name stays as
 * history). Returns `problems` (each stops --apply), the `applied` count and the `pending` names.
 */
export function evaluateMigrationState(rows, repo) {
  const repoByName = new Map(repo.map((m) => [m.name, m]));
  const last = new Map();
  for (const r of rows) last.set(r.name, r);
  const problems = [];
  for (const [name, r] of last) {
    const known = repoByName.get(name);
    if (!known) {
      problems.push({
        kind: "unknown",
        name,
        text: `The database has the migration ${name}, which this checkout does not have. The checkout is older than the database; update it, or you are on the wrong project.`,
      });
    } else if (!r.finished && !r.rolled_back) {
      problems.push({
        kind: "failed",
        name,
        text: `The migration ${name} FAILED earlier and was not resolved.`,
      });
    } else if (r.rolled_back && !r.finished) {
      problems.push({
        kind: "rolled-back",
        name,
        text: `The migration ${name} is marked as rolled back and was not applied again.`,
      });
    } else if (r.checksum !== known.checksum) {
      problems.push({
        kind: "checksum",
        name,
        text: `The migration ${name} was applied with different contents than this checkout has (checksum changed). An applied migration is never edited; fix forward with a new migration.`,
      });
    }
  }
  const pending = repo.filter((m) => !last.has(m.name)).map((m) => m.name);
  const applied = [...last.values()].filter((r) => r.finished).length;
  return { problems, applied, pending };
}

/** The exact guidance for the owner after a failed migration. It is TEXT only; the tool never runs `migrate resolve`. */
export function failedMigrationGuidance(name) {
  return [
    `The migration ${name} failed. Each migration runs in one transaction, so what it changed was rolled back, but Prisma now records it as failed and will not continue.`,
    "Do NOT run anything yet. Read the error above, fix it in the repository as a normal change (a migration that was never applied may be corrected; see docs/runbooks/migrations.md section 3.6) and take a backup first (docs/runbooks/hosted-backup.md).",
    "Then, in a PowerShell window where the owner connection string is set (docs/runbooks/hosted-provision.md section 8), the owner runs:",
    `  pnpm exec prisma migrate resolve --rolled-back ${name}`,
    "  pnpm exec prisma migrate deploy",
    "and finally this tool again with --check and --verify.",
  ];
}

// ---------------------------------------------------------------------------------------------------------------
// Identity mode
// ---------------------------------------------------------------------------------------------------------------

/** The HMAC pads `app.configure_identity()` stores for a secret (D-047), computed the same way, to compare without reading the secret back. */
export function computePads(secret) {
  let key = Buffer.from(secret, "utf8");
  if (key.length > 64) key = createHash("sha256").update(key).digest();
  const padded = Buffer.alloc(64);
  key.copy(padded);
  const ipad = Buffer.from(padded.map((b) => b ^ 0x36));
  const opad = Buffer.from(padded.map((b) => b ^ 0x5c));
  return { ipad, opad };
}

/**
 * What to do about the identity mode. `current` is what the database says now (trusted_context | verified_hs256);
 * `requested` what was asked (default trusted_context, `explicit` false). A DEFAULT run never switches a database that is in
 * the stronger mode back (a silent downgrade); an explicit `--identity trusted_context` does. `sameKey` says whether the
 * stored key equals the secret given (verified mode only).
 */
export function decideIdentity({ current, requested = "trusted_context", explicit = false, sameKey = false }) {
  if (requested === "trusted_context") {
    if (current === "trusted_context") return { action: "none", mode: current, note: "already trusted_context" };
    if (!explicit) {
      return {
        action: "none",
        mode: current,
        note: "left in verified_hs256 (add --identity trusted_context to switch back on purpose)",
      };
    }
    return { action: "set", mode: "trusted_context", note: "switching to trusted_context" };
  }
  if (current === "verified_hs256" && sameKey)
    return { action: "none", mode: current, note: "already verified_hs256 with this key" };
  return { action: "set", mode: "verified_hs256", note: "setting verified_hs256" };
}

// ---------------------------------------------------------------------------------------------------------------
// Check / verify report
// ---------------------------------------------------------------------------------------------------------------

const item = (status, name, detail = "") => ({ status, name, detail });

/**
 * Facts -> PASS / WARN / FAIL items. `strict` (the --verify mode) turns "not provisioned yet" into FAIL: after --apply
 * everything must exist. In plain --check a thing that simply does not exist yet is WARN, not FAIL.
 *
 * facts: { server:{num,version}, admin:{user,rolsuper,rolcreaterole}, platform:boolean, roles, definerGrant, schemas,
 *   extensionsInstalled:[{extname,schema}], btreeGistSchema, appTables:number, privilegedExtensions:string[]|null,
 *   apiAccess:[{role,schema,usage,tables,functions}], dataApiSchemas:string|null, migrations:{state}|null,
 *   identityMode: string|null }
 */
export function evaluateFacts(facts, { strict = false } = {}) {
  const out = [];
  const missing = (name, detail) => out.push(item(strict ? "FAIL" : "WARN", name, `${detail} (not provisioned yet)`));
  const major = Math.floor(facts.server.num / 10000);
  out.push(
    major >= 16
      ? item("PASS", "server version", String(facts.server.version).split(" on ")[0])
      : item("FAIL", "server version", `PostgreSQL ${major}; the bootstrap and the migrations need 16 or newer`),
  );
  out.push(
    facts.platform
      ? item("PASS", "platform", "looks like a Supabase project (supabase_admin / supautils present)")
      : item(
          "WARN",
          "platform",
          "does not look like a Supabase project; the tool was proved only against the Supabase image",
        ),
  );
  out.push(
    facts.admin.rolcreaterole || facts.admin.rolsuper
      ? item("PASS", "administrator can create roles", `connected as ${facts.admin.user}`)
      : item(
          "FAIL",
          "administrator can create roles",
          `${facts.admin.user} lacks CREATEROLE; the bootstrap cannot run`,
        ),
  );
  for (const name of ["app_owner", "app_runtime", "app_definer"]) {
    const row = facts.roles[name];
    if (!row) {
      missing(`role ${name}`, "does not exist");
      continue;
    }
    const bad = roleProblems(name, row);
    out.push(
      bad.length === 0
        ? item("PASS", `role ${name}`, name === "app_definer" ? "NOLOGIN, unprivileged" : "LOGIN, unprivileged")
        : item("FAIL", `role ${name}`, `unexpected attributes: ${bad.join(", ")}`),
    );
  }
  if (facts.roles.app_owner && facts.roles.app_definer) {
    out.push(
      facts.definerGrant
        ? item("PASS", "app_owner may SET ROLE app_definer (no inherit)")
        : item("FAIL", "app_owner may SET ROLE app_definer (no inherit)", "grant is missing or inherits"),
    );
  }
  if (facts.roles.app_runtime) {
    const cfg = facts.roles.app_runtime.rolconfig;
    const absent = RUNTIME_SETTINGS.filter(([k, v]) => !hasSetting(cfg, k, v)).map(([k]) => k);
    out.push(
      absent.length === 0
        ? item(
            "PASS",
            "app_runtime settings",
            "log_parameter_max_length 0, statement 15s, lock 5s, idle-in-transaction 30s",
          )
        : item("FAIL", "app_runtime settings", `missing: ${absent.join(", ")}`),
    );
  }
  for (const s of SCHEMAS) {
    const row = facts.schemas[s];
    if (!row) {
      missing(`schema ${s}`, "does not exist");
      continue;
    }
    const ok = row.owner === "app_owner" && !row.publicAcl && (s !== "app" || row.runtimeUsage);
    out.push(
      ok
        ? item("PASS", `schema ${s}`, "owned by app_owner, closed to PUBLIC")
        : item(
            "FAIL",
            `schema ${s}`,
            `owner ${row.owner}${row.publicAcl ? ", open to PUBLIC" : ""}${s === "app" && !row.runtimeUsage ? ", app_runtime has no USAGE" : ""}`,
          ),
    );
  }
  if (facts.btreeGistSchema === "extensions") {
    out.push(item("PASS", "extension btree_gist", "installed in schema extensions"));
  } else if (facts.btreeGistSchema === null) {
    missing("extension btree_gist", "not installed");
  } else {
    out.push(item("FAIL", "extension btree_gist", `installed in schema ${facts.btreeGistSchema}`));
  }
  const exts = facts.extensionsInstalled.map((e) => e.extname).filter((n) => n !== "plpgsql");
  out.push(item("PASS", "extensions installed", exts.length > 0 ? exts.join(", ") : "none besides plpgsql"));
  if (facts.privilegedExtensions === null) {
    out.push(item("WARN", "extensions a normal role may create (SD-13)", "not readable here, check the dashboard"));
  } else {
    const danger = DANGEROUS_EXTENSIONS.filter((e) => facts.privilegedExtensions.includes(e));
    out.push(
      danger.length === 0
        ? item("PASS", "extensions a normal role may create (SD-13)", "none of the dangerous ones is listed")
        : item(
            "WARN",
            "extensions a normal role may create (SD-13)",
            `the platform lists ${danger.join(", ")}; SD-13 stays open`,
          ),
    );
  }
  out.push(
    facts.appTables > 0
      ? item("PASS", "tables in schema app", `${facts.appTables}`)
      : item("WARN", "tables in schema app", "none (not provisioned yet)"),
  );
  if (facts.migrations === null) {
    out.push(
      item(
        "WARN",
        "migration history",
        "not readable as the administrator; set the owner password to read it as app_owner",
      ),
    );
  } else if (facts.migrations === "none") {
    missing("migration history", "no _prisma_migrations table");
  } else {
    const st = facts.migrations;
    for (const p of st.problems) out.push(item("FAIL", `migration ${p.name}`, p.text));
    out.push(
      st.problems.length === 0
        ? item(
            st.pending.length === 0 ? "PASS" : strict ? "FAIL" : "WARN",
            "migration history",
            `${st.applied} applied, ${st.pending.length} pending`,
          )
        : item(
            "FAIL",
            "migration history",
            `${st.applied} applied, ${st.pending.length} pending, ${st.problems.length} problem(s)`,
          ),
    );
  }
  out.push(
    facts.identityMode === null || facts.identityMode === undefined
      ? item("WARN", "identity mode", "not readable here; --verify reads it as the runtime role (behaviour probe)")
      : item("PASS", "identity mode", facts.identityMode),
  );
  for (const row of facts.apiAccess) {
    const bad = row.usage || row.tables > 0 || row.functions > 0;
    out.push(
      bad
        ? item(
            "FAIL",
            `${row.role} on ${row.schema}`,
            `has privileges (usage ${row.usage}, tables ${row.tables}, functions ${row.functions}); the Data API could reach it`,
          )
        : item("PASS", `${row.role} on ${row.schema}`, "no privilege"),
    );
  }
  if (facts.dataApiSchemas === null || facts.dataApiSchemas === undefined) {
    out.push(item("WARN", "Data API exposed schemas", "not readable here, check the dashboard"));
  } else {
    const exposed = facts.dataApiSchemas.split(",").map((x) => x.trim());
    out.push(
      exposed.some((x) => SCHEMAS.includes(x))
        ? item("FAIL", "Data API exposed schemas", "app or app_meta is exposed (D-004)")
        : item("PASS", "Data API exposed schemas", exposed.join(", ")),
    );
  }
  return out;
}

export function countStatuses(items) {
  const counts = { PASS: 0, WARN: 0, FAIL: 0 };
  for (const i of items) counts[i.status] += 1;
  return counts;
}

export function formatItem(i) {
  return `${i.status.padEnd(4)}  ${i.name}${i.detail ? ` - ${i.detail}` : ""}`;
}

/** Fixed text for the Prisma step's TLS mode, because Prisma's own handling of `sslmode=require` is not verified here. */
export const TLS_NOTE =
  "TLS: the connection is encrypted; the server certificate is NOT verified unless --ca-file is given. (The migrate step's own TLS behaviour on the hosted platform is not verified.)";
