/**
 * Shared helpers for the LOCAL backup and restore-drill scripts (`pnpm db:backup`, `pnpm db:restore-drill`).
 *
 * LOCAL stack only (D-018): every database connection goes through `localConnection()` (127.0.0.1) and every
 * PostgreSQL client tool runs INSIDE the local database container with `docker exec`, so no hosted project can be
 * reached and no PostgreSQL client has to be installed on the host. Passwords come from the git-ignored
 * infra/local/.env; they are never printed, never put on a command line, never written to a manifest or a log.
 *
 * What a backup contains and why (docs/runbooks/backup-restore.md):
 *   - schemas `app` and `app_meta` ONLY: every application table (business data, the append-only audit log),
 *     the SECURITY DEFINER functions, triggers, policies, grants, the money domain and the Prisma migration history.
 *     The schema is self-contained: no foreign key and no function in it points into the `auth` schema.
 *   - NOT `auth` (GoTrue's users, password hashes, MFA secrets: far more sensitive, owned by the identity service),
 *     NOT roles or passwords (cluster level; `pg_dump` never dumps them), NOT extensions (the bootstrap creates them).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import pg from "pg";
import { DB_HOST, DB_PORT, ROOT, dbName, localConnection } from "./lib.mjs";

export { ROOT };
export const BACKUP_DIR = path.join(ROOT, "backups");
export const SCHEMAS = ["app", "app_meta"];
export const DUMP_PREFIX = "khata-grid-app-";
export const DUMP_SUFFIX = ".dump";
export const MANIFEST_SUFFIX = ".manifest.json";
export const SCRATCH_DB = "restore_drill";
/** The superuser of the local image. Only the local stack has it; it is how the database tests arrange fixtures. */
export const ADMIN_ROLE = "supabase_admin";

const CONTAINER = process.env.KHATA_DB_CONTAINER ?? "khata-grid-local-db-1";
if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(CONTAINER))
  throw new Error("KHATA_DB_CONTAINER is not a container name");

/** The database the backup reads (the live local one). */
export function liveDatabase() {
  return dbName();
}

export function utcStamp(date = new Date()) {
  return date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z"); // 20261201T101500Z
}

export function seconds(ms) {
  return (ms / 1000).toFixed(1);
}

export async function sha256File(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** Keep error text short: a failing PostgreSQL tool can echo a data line, so never dump whole stderr. */
function tail(text, max = 700) {
  const t = String(text ?? "").trim();
  return t.length > max ? `...${t.slice(-max)}` : t;
}

export function docker(args, { env = {}, cwd } = {}) {
  const r = spawnSync("docker", args, {
    encoding: "utf8",
    cwd,
    env: { ...process.env, ...env },
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error) throw new Error(`Could not run docker: ${r.error.message}. Is Docker Desktop installed and running?`);
  return r;
}

export function dockerOk(args, opts) {
  const r = docker(args, opts);
  if (r.status !== 0)
    throw new Error(`docker ${args.slice(0, 3).join(" ")} ... failed (exit ${r.status}): ${tail(r.stderr)}`);
  return r.stdout;
}

/**
 * Refuse to continue unless the target is the local stack's database container: running, a supabase/postgres image
 * and PostgreSQL published on 127.0.0.1:54322 only. Returns the server image reference.
 */
export function assertLocalDbContainer() {
  const info = docker(["inspect", "-f", "{{.State.Running}}|{{.Config.Image}}", CONTAINER]);
  if (info.status !== 0) {
    throw new Error(`Database container "${CONTAINER}" not found. Start the local stack: pnpm db:up && pnpm db:setup`);
  }
  const [running, image = ""] = info.stdout.trim().split("|");
  if (running !== "true") throw new Error(`Database container "${CONTAINER}" is not running. Start it: pnpm db:up`);
  if (!image.startsWith("supabase/postgres:"))
    throw new Error(`Container "${CONTAINER}" is not the local database image.`);
  const port = docker(["port", CONTAINER, "5432/tcp"]).stdout;
  if (!port.split(/\r?\n/).some((l) => l.trim().endsWith(`${DB_HOST}:${DB_PORT}`))) {
    throw new Error(
      `Container "${CONTAINER}" does not publish PostgreSQL on ${DB_HOST}:${DB_PORT}; refusing to use it.`,
    );
  }
  return image;
}

/**
 * Run a PostgreSQL client tool (pg_dump, pg_restore) inside the container, connecting as the local superuser.
 * Returns the spawn result (stdout and stderr, status already checked: a non-zero exit throws).
 */
export function pgRun(tool, args) {
  const password = localConnection(ADMIN_ROLE).password;
  // `-e PGPASSWORD` without a value: docker takes it from this process's environment, so it is never on a command line.
  const r = docker(["exec", "-e", "PGPASSWORD", CONTAINER, tool, "-U", ADMIN_ROLE, ...args], {
    env: { PGPASSWORD: password },
  });
  if (r.status !== 0) throw new Error(`${tool} failed (exit ${r.status}): ${tail(r.stderr)}`);
  return r;
}

export function pgTool(tool, args) {
  return pgRun(tool, args).stdout;
}

/** e.g. "pg_dump (PostgreSQL) 17.12" (`--version` must be the only argument). */
export function pgToolVersion(tool) {
  return dockerOk(["exec", CONTAINER, tool, "--version"]).trim();
}

export function containerCopyOut(containerPath, hostDir, hostName) {
  dockerOk(["cp", `${CONTAINER}:${containerPath}`, `./${hostName}`], { cwd: hostDir });
}

export function containerCopyIn(hostDir, hostName, containerPath) {
  dockerOk(["cp", `./${hostName}`, `${CONTAINER}:${containerPath}`], { cwd: hostDir });
}

export function containerRemove(containerPath) {
  docker(["exec", CONTAINER, "rm", "-f", containerPath]);
}

/** A superuser connection to `database` on the local stack (the connection helper refuses anything but 127.0.0.1). */
export async function adminClient(database) {
  const client = new pg.Client({ ...localConnection(ADMIN_ROLE), database, application_name: "khata-backup" });
  await client.connect();
  return client;
}

/**
 * Make text renderings comparable between two databases: the content digests compare `row::text`, which depends on
 * these session settings, and catalog deparsing depends on the search path.
 */
export async function normaliseSession(client) {
  await client.query("SET TIME ZONE 'UTC'");
  await client.query("SET DateStyle = 'ISO, MDY'");
  await client.query("SET IntervalStyle = 'postgres'");
  await client.query("SET bytea_output = 'hex'");
  await client.query("SET extra_float_digits = 1");
  await client.query("SET search_path = pg_catalog");
}

// ---------------------------------------------------------------------------------------------------------------
// Inventory: everything the manifest records and the restore drill re-computes on the restored copy.
// ---------------------------------------------------------------------------------------------------------------

const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");

/**
 * ACL arrays printed in a stable order. A NULL ACL means "the object's default privileges" and pg_dump does not
 * emit a GRANT for an ACL that equals the default, so NULL and the explicit default (acldefault) are the same thing
 * and are normalised to the same text. `defaultExpr` is the matching acldefault(...) call, or NULL for column ACLs.
 */
const acl = (col, defaultExpr) =>
  `(SELECT coalesce(string_agg(a::text, ',' ORDER BY a::text COLLATE "C"), '') FROM unnest(coalesce(${col}, ${defaultExpr})) AS a)`;

/**
 * One row per catalog item of the two schemas. `h` is the hash of the exact description; `l` hashes the description
 * with every parenthesis and whitespace character removed: PostgreSQL re-parses the dumped text of a CHECK constraint
 * and may group a chain of AND/OR terms differently ("a AND (b AND c)" vs "a AND b AND c"), which is the same
 * expression. The comparison uses `l` only to recognise that case, and reports it (see compareCatalog).
 */
const CATALOG_SQL = `
WITH ns AS (SELECT oid, nspname FROM pg_namespace WHERE nspname = ANY($1::text[]))
SELECT cat, item,
       encode(sha256(convert_to(descr, 'UTF8')), 'hex') AS h,
       encode(sha256(convert_to(regexp_replace(descr, '[()[:space:]]', '', 'g'), 'UTF8')), 'hex') AS l
FROM (
  SELECT 'schema' AS cat, nspname::text AS item,
         format('owner=%s acl=%s', nspowner::regrole, ${acl("nspacl", `acldefault('n'::"char", nspowner)`)}) AS descr
    FROM pg_namespace WHERE oid IN (SELECT oid FROM ns)
  UNION ALL
  SELECT 'relation', n.nspname || '.' || c.relname,
         format('kind=%s owner=%s acl=%s rls=%s forced=%s options=%s', c.relkind, c.relowner::regrole,
                ${acl("c.relacl", `acldefault((CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END)::"char", c.relowner)`)},
                c.relrowsecurity, c.relforcerowsecurity, coalesce(c.reloptions::text, ''))
    FROM pg_class c JOIN ns n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
  UNION ALL
  SELECT 'column', n.nspname || '.' || c.relname || '.' || a.attname,
         format('position=%s type=%s notnull=%s default=%s collation=%s generated=%s identity=%s acl=%s',
                row_number() OVER (PARTITION BY a.attrelid ORDER BY a.attnum),
                format_type(a.atttypid, a.atttypmod), a.attnotnull, coalesce(pg_get_expr(d.adbin, d.adrelid), ''),
                a.attcollation::regcollation, a.attgenerated::int, a.attidentity::int, ${acl("a.attacl", "NULL::aclitem[]")})
    FROM pg_class c JOIN ns n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
   WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
  UNION ALL
  SELECT 'constraint', coalesce(k.conrelid::regclass::text, 'domain ' || k.contypid::regtype::text) || '.' || k.conname,
         format('type=%s def=%s validated=%s deferrable=%s deferred=%s', k.contype, pg_get_constraintdef(k.oid),
                k.convalidated, k.condeferrable, k.condeferred)
    FROM pg_constraint k JOIN ns n ON n.oid = k.connamespace
  UNION ALL
  SELECT 'index', schemaname || '.' || indexname, tablename || ' ' || indexdef
    FROM pg_indexes WHERE schemaname = ANY($1::text[])
  UNION ALL
  SELECT 'trigger', t.tgrelid::regclass::text || '.' || t.tgname, format('%s enabled=%s', pg_get_triggerdef(t.oid), t.tgenabled)
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN ns n ON n.oid = c.relnamespace WHERE NOT t.tgisinternal
  UNION ALL
  SELECT 'policy', schemaname || '.' || tablename || '.' || policyname,
         format('cmd=%s permissive=%s roles=%s qual=%s check=%s', cmd, permissive, roles::text, coalesce(qual, ''), coalesce(with_check, ''))
    FROM pg_policies WHERE schemaname = ANY($1::text[])
  UNION ALL
  SELECT 'function', p.oid::regprocedure::text,
         format('owner=%s secdef=%s leakproof=%s volatility=%s acl=%s config=%s def=%s', p.proowner::regrole, p.prosecdef,
                p.proleakproof, p.provolatile, ${acl("p.proacl", `acldefault('f'::"char", p.proowner)`)},
                coalesce(p.proconfig::text, ''), pg_get_functiondef(p.oid))
    FROM pg_proc p JOIN ns n ON n.oid = p.pronamespace WHERE p.prokind IN ('f', 'p')
  UNION ALL
  SELECT 'type', n.nspname || '.' || t.typname,
         format('kind=%s owner=%s acl=%s base=%s notnull=%s default=%s', t.typtype, t.typowner::regrole,
                ${acl("t.typacl", `acldefault('T'::"char", t.typowner)`)},
                format_type(t.typbasetype, t.typtypmod), t.typnotnull, coalesce(t.typdefault, ''))
    FROM pg_type t JOIN ns n ON n.oid = t.typnamespace WHERE t.typtype IN ('d', 'e')
  UNION ALL
  SELECT 'default_acl', defaclrole::regrole::text || ':' || defaclnamespace::regnamespace::text || ':' || defaclobjtype::text,
         ${acl("defaclacl", "NULL::aclitem[]")}
    FROM pg_default_acl
   WHERE defaclrole IN (SELECT oid FROM pg_roles WHERE rolname IN ('app_owner', 'app_definer', 'app_runtime'))
      OR defaclnamespace IN (SELECT oid FROM ns)
) x
ORDER BY cat, item COLLATE "C"`;

/**
 * Everything worth comparing between the live database (at backup time) and the restored copy. Runs on whatever
 * database / snapshot the given client is in. The table list is read at run time, so tables added by later
 * migrations are included automatically.
 */
export async function collectInventory(client) {
  const tablesRes = await client.query(
    `SELECT n.nspname AS schema, c.relname AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY($1::text[]) AND c.relkind IN ('r', 'p')
      ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"`,
    [SCHEMAS],
  );
  const tables = {};
  for (const { schema, name } of tablesRes.rows) {
    const qualified = `${client.escapeIdentifier(schema)}.${client.escapeIdentifier(name)}`;
    // Content digest: sha256 of the per-row sha256 values in a collation-independent order. Independent of primary keys
    // and physical order, so it is the same on any copy that holds the same rows.
    const { rows } = await client.query(
      `SELECT count(*)::text AS n,
              encode(sha256(convert_to(coalesce(string_agg(h, '' ORDER BY h COLLATE "C"), ''), 'UTF8')), 'hex') AS d
         FROM (SELECT encode(sha256(convert_to(t::text, 'UTF8')), 'hex') AS h FROM ${qualified} t) s`,
    );
    tables[`${schema}.${name}`] = { rows: Number(rows[0].n), sha256: rows[0].d };
  }

  const seqRes = await client.query(
    `SELECT schemaname || '.' || sequencename AS name, last_value::text AS last_value
       FROM pg_sequences WHERE schemaname = ANY($1::text[]) ORDER BY (schemaname || '.' || sequencename) COLLATE "C"`,
    [SCHEMAS],
  );
  const sequences = Object.fromEntries(seqRes.rows.map((r) => [r.name, r.last_value]));

  let migrations = [];
  const hasHistory = await client.query("SELECT to_regclass('app_meta._prisma_migrations') IS NOT NULL AS ok");
  if (hasHistory.rows[0].ok) {
    const { rows } = await client.query(
      `SELECT migration_name AS name, checksum, finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS rolled_back
         FROM app_meta._prisma_migrations ORDER BY migration_name COLLATE "C"`,
    );
    migrations = rows;
  }

  const catalog = await collectCatalog(client);
  return { tables, sequences, migrations, catalog };
}

/**
 * The catalog fingerprint alone (no row is read, so any role that can read the system catalogs may call it). Split out of
 * collectInventory unchanged, for the hosted provisioning tool's `--verify` (scripts/hosted/provision.mjs).
 */
export async function collectCatalog(client) {
  const catRes = await client.query(CATALOG_SQL, [SCHEMAS]);
  const catalog = {};
  for (const { cat, item, h, l } of catRes.rows) {
    const c = (catalog[cat] ??= { count: 0, sha256: "", items: {} });
    c.count += 1;
    // "<exact>/<grouping-insensitive>"; function bodies are stored text and always compared exactly.
    c.items[item] = cat === "function" ? h.slice(0, 16) : `${h.slice(0, 16)}/${l.slice(0, 16)}`;
  }
  for (const c of Object.values(catalog)) {
    const lines = Object.entries(c.items).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    c.sha256 = sha256Hex(lines.map(([k, v]) => `${k}=${v}`).join("\n"));
  }
  return catalog;
}

/** Names that differ between two item maps, as short readable lists. */
function diffItems(expected, actual) {
  const missing = Object.keys(expected).filter((k) => !(k in actual));
  const extra = Object.keys(actual).filter((k) => !(k in expected));
  const changed = Object.keys(expected).filter((k) => k in actual && expected[k] !== actual[k]);
  return { missing, extra, changed };
}

export const sample = (list, max = 5) =>
  list.length > max ? `${list.slice(0, max).join(", ")} (+${list.length - max} more)` : list.join(", ");

/** Compare the per-table counts and digests of two inventories. */
export function compareTables(expected, actual) {
  const names = diffItems(
    Object.fromEntries(Object.keys(expected).map((k) => [k, 1])),
    Object.fromEntries(Object.keys(actual).map((k) => [k, 1])),
  );
  const countDiff = [];
  const digestDiff = [];
  for (const [name, e] of Object.entries(expected)) {
    const a = actual[name];
    if (!a) continue;
    if (a.rows !== e.rows) countDiff.push(`${name} (backup ${e.rows}, restored ${a.rows})`);
    else if (a.sha256 !== e.sha256) digestDiff.push(name);
  }
  return { missing: names.missing, extra: names.extra, countDiff, digestDiff };
}

/**
 * Compare the catalog fingerprints. Returns `problems` (one line per category with a real difference) and
 * `equivalent` (items whose text differs ONLY by parentheses/whitespace, i.e. PostgreSQL re-grouped the same boolean
 * expression when it re-parsed the dumped text; not counted as a failure but always reported).
 */
export function compareCatalog(expected, actual) {
  const problems = [];
  const equivalent = [];
  for (const cat of [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort()) {
    const e = expected[cat];
    const a = actual[cat];
    if (!e || !a) {
      problems.push(`${cat}: ${!e ? "not in the backup" : "missing after restore"}`);
      continue;
    }
    if (e.sha256 === a.sha256) continue;
    const d = diffItems(e.items, a.items);
    const changed = [];
    for (const item of d.changed) {
      const el = e.items[item].split("/")[1];
      const al = a.items[item].split("/")[1];
      if (el !== undefined && el === al) equivalent.push(`${cat} ${item}`);
      else changed.push(item);
    }
    const parts = [];
    if (d.missing.length) parts.push(`missing: ${sample(d.missing)}`);
    if (d.extra.length) parts.push(`unexpected: ${sample(d.extra)}`);
    if (changed.length) parts.push(`changed: ${sample(changed)}`);
    if (parts.length) problems.push(`${cat}: ${parts.join("; ")}`);
  }
  return { problems, equivalent };
}
