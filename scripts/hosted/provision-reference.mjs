/**
 * The reference catalog for `pnpm db:provision:hosted --verify`: this repository's own schema, as the LOCAL stack builds it.
 * This is the ONLY file of the provisioning tool that touches the local stack (127.0.0.1, through scripts/db/*). It creates a
 * throwaway database there, runs the repository's bootstrap and migrations in it (the same scripts `pnpm db:setup` uses), reads
 * the catalog fingerprint and drops the database again on every exit path. Returns null when the local stack is not running.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import pg from "pg";
import { collectCatalog, compareCatalog, normaliseSession } from "../db/backup-lib.mjs";
import { ROOT, localConnection } from "../db/lib.mjs";

export { compareCatalog };

/** The hosted catalog, read with the administrator connection (catalog views need no table privilege). */
export async function collectHostedCatalog(client) {
  await normaliseSession(client);
  return collectCatalog(client);
}

function repoScript(file, extraArgs, database) {
  const r = spawnSync(process.execPath, [path.join(ROOT, "scripts", "db", file), ...extraArgs], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, KHATA_DB_NAME: database },
  });
  if (r.status !== 0) throw new Error(`${file} failed in the reference database (exit ${r.status})`);
}

export async function buildReference({ log = () => undefined } = {}) {
  let admin;
  try {
    admin = new pg.Client({
      ...localConnection("supabase_admin"),
      database: "postgres",
      connectionTimeoutMillis: 5000,
    });
    await admin.connect();
  } catch {
    await admin?.end().catch(() => undefined);
    return null; // no local stack: the caller says the reference was not available
  }
  const database = `khata_prov_ref_${Date.now().toString(36)}`;
  try {
    log("Building the reference catalog on the local stack (a throwaway database) ...");
    await admin.query(`CREATE DATABASE ${database} OWNER postgres`);
    repoScript("bootstrap.mjs", [], database);
    repoScript("prisma.mjs", ["migrate", "deploy"], database);
    const c = new pg.Client({ ...localConnection("supabase_admin"), database });
    await c.connect();
    try {
      await normaliseSession(c);
      return { catalog: await collectCatalog(c), note: "reference built on the local stack" };
    } finally {
      await c.end().catch(() => undefined);
    }
  } finally {
    await admin
      .query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1", [database])
      .catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS ${database}`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
}
