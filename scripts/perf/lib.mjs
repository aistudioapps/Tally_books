/**
 * Shared helpers for the LOCAL performance baseline (workstream J). Everything here targets a SCRATCH database on the
 * local Docker PostgreSQL, never the shared development database:
 *
 *  - the scratch database has a fixed, recognisable name (`khata_perf`, or `khata_perf_<suffix>`);
 *  - every connection is opened with that database name set explicitly and then CHECKED with `current_database()`;
 *  - the connection settings (host 127.0.0.1 only, passwords from the git-ignored infra/local/.env) come from
 *    scripts/db/lib.mjs, which refuses any non-local host. No credential is printed or written anywhere.
 */
import { createHmac } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { ROOT, loadLocalEnv, localConnection } from "../db/lib.mjs";

export { ROOT };
export const PERF_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_OUT_DIR = path.join(PERF_DIR, "out");

const SCRATCH_NAME = /^khata_perf(_[a-z0-9]{1,16})?$/;

/** The scratch database name: `khata_perf` unless PERF_DB_NAME names another `khata_perf_*` database. */
export function scratchName() {
  const name = process.env.PERF_DB_NAME ?? "khata_perf";
  if (!SCRATCH_NAME.test(name)) throw new Error("PERF_DB_NAME must be `khata_perf` or `khata_perf_<letters/digits>`");
  return name;
}

// From here on, anything in this process that asks the repo's db helpers for "the" database gets the scratch one,
// never the shared development database (whose name is the helpers' default).
process.env.KHATA_DB_NAME = scratchName();

/** Refuse to continue unless the connection really is on the scratch database. */
async function assertScratch(client, name) {
  const { rows } = await client.query("SELECT current_database() AS db");
  if (rows[0].db !== name || !SCRATCH_NAME.test(rows[0].db)) {
    await client.end().catch(() => undefined);
    throw new Error(`refusing to continue: connected to an unexpected database (${rows[0].db})`);
  }
}

/** A connected client as `role` on the scratch database (verified). */
export async function connectScratch(role, application = "khata-perf") {
  const name = scratchName();
  const client = new pg.Client({ ...localConnection(role), database: name, application_name: application });
  await client.connect();
  await assertScratch(client, name);
  return client;
}

/** A client on the maintenance database `postgres` as the local superuser: ONLY for CREATE / DROP DATABASE of the scratch name. */
export async function connectMaintenance() {
  const client = new pg.Client({
    ...localConnection("supabase_admin"),
    database: "postgres",
    application_name: "khata-perf-admin",
  });
  await client.connect();
  return client;
}

/** CREATE DATABASE <scratch> (refuses when it already exists, unless `replace`). */
export async function createScratch({ replace = false } = {}) {
  const name = scratchName();
  const admin = await connectMaintenance();
  try {
    const { rows } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (rows.length > 0) {
      if (!replace) throw new Error(`database ${name} already exists (a previous run?). Use --replace or --drop.`);
      await dropWith(admin, name);
    }
    await admin.query(`CREATE DATABASE ${name} OWNER postgres`);
  } finally {
    await admin.end();
  }
}

async function dropWith(admin, name) {
  if (!SCRATCH_NAME.test(name)) throw new Error("refusing to drop a database that is not a scratch name");
  await admin.query(
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
    [name],
  );
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
}

/** DROP DATABASE <scratch>, whatever state it is in. Safe to call when it does not exist. */
export async function dropScratch() {
  const name = scratchName();
  const admin = await connectMaintenance();
  try {
    await dropWith(admin, name);
    const { rows } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    return rows.length === 0;
  } finally {
    await admin.end();
  }
}

/** A real-shaped, HS256-signed Auth access token for `sub` (aal2), signed with the LOCAL secret (never printed). */
export function mintToken(sub, ttlSeconds = 3600) {
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "HS256", typ: "JWT" });
  const body = b64({ aud: "authenticated", role: "authenticated", sub, aal: "aal2", iat: now, exp: now + ttlSeconds });
  const sig = createHmac("sha256", loadLocalEnv().GOTRUE_JWT_SECRET).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

/** Child-process environment for the repo's db scripts, pointed at the scratch database. */
export function scratchEnv() {
  return { ...process.env, KHATA_DB_NAME: scratchName() };
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function fmtMs(ms) {
  return ms < 1000
    ? `${ms.toFixed(0)} ms`
    : ms < 60_000
      ? `${(ms / 1000).toFixed(1)} s`
      : `${(ms / 60_000).toFixed(1)} min`;
}
