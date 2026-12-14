/**
 * Create the scratch database and bring it to the schema of the code under test the same way `pnpm db:setup` does for the
 * shared one: bootstrap (roles / schemas / extension) -> `prisma migrate deploy` -> configure the strong identity mode.
 * The repo's own scripts do the work; this file only points them at the scratch database (KHATA_DB_NAME) and checks that
 * the result is what it should be. It does NOT run `prisma generate` and it does NOT touch `.env.local`.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { localUrl } from "../db/lib.mjs";
import { ROOT, connectScratch, createScratch, scratchEnv, scratchName } from "./lib.mjs";

const require = createRequire(import.meta.url);

function tailOf(result) {
  return `${result.stdout}\n${result.stderr}`.trim().split(/\r?\n/).slice(-12).join("\n");
}

function runRepoScript(args, label) {
  const result = spawnSync(process.execPath, args, { cwd: ROOT, env: scratchEnv(), encoding: "utf8" });
  // The scripts never print secrets; the tail of their output is enough to see what failed.
  if (result.status !== 0) throw new Error(`${label} failed (exit ${result.status}):\n${tailOf(result)}`);
  return result.stdout;
}

/**
 * `prisma migrate deploy` for the migrations of the SNAPSHOT (the committed ones), the same call scripts/db/prisma.mjs makes
 * (role app_owner, bookkeeping table in app_meta) but run from the snapshot folder so working-tree edits do not matter.
 */
function migrateFrom(snapshotDir) {
  const cli = require.resolve("prisma/build/index.js");
  const result = spawnSync(process.execPath, [cli, "migrate", "deploy"], {
    cwd: snapshotDir,
    encoding: "utf8",
    env: {
      ...scratchEnv(),
      MIGRATION_DATABASE_URL: localUrl("app_owner", "?schema=app_meta"),
      PRISMA_HIDE_UPDATE_MESSAGE: "1",
      CHECKPOINT_DISABLE: "1",
    },
  });
  if (result.status !== 0) throw new Error(`prisma migrate deploy failed (exit ${result.status}):\n${tailOf(result)}`);
  return result.stdout;
}

export async function provision({ replace = false, snapshotDir = null } = {}) {
  const name = scratchName();
  await createScratch({ replace });
  runRepoScript([path.join("scripts", "db", "bootstrap.mjs")], "bootstrap");
  const migrate = snapshotDir
    ? migrateFrom(snapshotDir)
    : runRepoScript([path.join("scripts", "db", "prisma.mjs"), "migrate", "deploy"], "prisma migrate deploy");
  runRepoScript([path.join("scripts", "db", "configure-identity.mjs")], "configure-identity");

  // Sanity: the scratch database has the app schema and every migration finished.
  const admin = await connectScratch("supabase_admin");
  try {
    const { rows: m } = await admin.query(
      "SELECT count(*)::int AS applied, count(*) FILTER (WHERE finished_at IS NULL OR rolled_back_at IS NOT NULL)::int AS bad FROM app_meta._prisma_migrations",
    );
    if (m[0].bad !== 0) throw new Error("some migrations did not finish");
    const { rows: t } = await admin.query(
      "SELECT count(*)::int AS tables FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'app' AND c.relkind = 'r'",
    );
    const { rows: v } = await admin.query("SHOW server_version");
    return {
      database: name,
      migrations: m[0].applied,
      tables: t[0].tables,
      serverVersion: v[0].server_version,
      migrateTail: migrate.trim().split(/\r?\n/).slice(-2).join(" "),
    };
  } finally {
    await admin.end();
  }
}
