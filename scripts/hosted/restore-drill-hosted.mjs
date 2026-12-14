#!/usr/bin/env node
/**
 * Restore drill for a HOSTED backup.   pnpm db:restore-drill:hosted <file.kgbak>
 *
 * Takes an encrypted backup made by `pnpm db:backup:hosted`, decrypts it to a temporary plain file, restores it into the
 * SCRATCH database `restore_drill` of the LOCAL container exactly as the local drill does (same prerequisites, one
 * transaction, owners and privileges kept), checks the restored copy against the MANIFEST ONLY (there is no live database
 * to compare with), and always removes the temporary plain file and drops the scratch database again. Prints PASS / WARN /
 * FAIL per check; exit code 0 = no FAIL, 1 = a FAIL or the drill could not run (the last line gives the reason).
 *
 * The passphrase comes from KHATA_BACKUP_PASSPHRASE or a hidden prompt. Nothing here connects to the hosted project: it
 * needs only the file, its manifest and the local stack (`pnpm db:up`). Do not run it at the same time as
 * `pnpm db:restore-drill` (both use the scratch database `restore_drill`).
 *
 * The scratch database lives in the local container; the plain dump exists as a file in backups/hosted/ only between the
 * decryption and the copy into the container (deleted on every exit path, including Ctrl-C).
 */
import { mkdirSync, readFileSync, existsSync, statSync, unlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SCRATCH_DB,
  adminClient,
  assertLocalDbContainer,
  collectInventory,
  containerCopyIn,
  containerRemove,
  normaliseSession,
  pgRun,
  sample,
  seconds,
} from "../db/backup-lib.mjs";
import {
  checkAudit,
  checkCatalog,
  checkDefiner,
  checkMigrations,
  checkRls,
  checkSequences,
  checkTables,
  checkVouchers,
  createReporter,
} from "./drill-checks.mjs";
import { DEFAULT_OUT_DIR } from "./hosted-backup.mjs";
import { UsageError, getPassphrase, manifestPathFor, removeFile } from "./hosted-lib.mjs";
import { decryptFile } from "./kgbak.mjs";

/** The single guard in front of every statement that creates, restores into or drops a database. */
function assertScratch(name) {
  if (name !== "restore_drill")
    throw new Error(`refusing to touch database "${name}": the drill only ever uses restore_drill`);
  return name;
}

/** Plain files that exist right now; removed synchronously by the signal handler so Ctrl-C leaves none behind. */
const tempFiles = new Set();
export function cleanupTempFilesSync() {
  for (const file of tempFiles) {
    for (const f of [file, `${file}.partial`]) {
      try {
        unlinkSync(f);
      } catch {
        /* already gone */
      }
    }
  }
  tempFiles.clear();
}

async function sha256File(file) {
  const hash = createHash("sha256");
  for await (const piece of createReadStream(file, { highWaterMark: 1024 * 1024 })) hash.update(piece);
  return hash.digest("hex");
}

async function createScratch(maintenance, manifest) {
  const name = assertScratch(SCRATCH_DB);
  const id = maintenance.escapeIdentifier(name);
  await maintenance.query(`DROP DATABASE IF EXISTS ${id} WITH (FORCE)`); // a leftover of an earlier crashed drill
  await maintenance.query(`CREATE DATABASE ${id} TEMPLATE template0`);
  const { rows } = await maintenance.query(
    `SELECT pg_encoding_to_char(encoding) AS enc, datcollate, datctype FROM pg_database WHERE datname = $1`,
    [name],
  );
  const got = rows[0];
  const want = manifest.database ?? {};
  return {
    encodingOk: got.enc === want.encoding,
    localeSame: got.datcollate === want.collate && got.datctype === want.ctype,
    detail: `${got.enc}, ${got.datcollate}`,
    want: `${want.encoding}, ${want.collate}`,
  };
}

async function dropScratch(maintenance) {
  const name = assertScratch(SCRATCH_DB);
  await maintenance.query(`DROP DATABASE IF EXISTS ${maintenance.escapeIdentifier(name)} WITH (FORCE)`);
  const { rows } = await maintenance.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
  return rows.length === 0;
}

/**
 * Run the drill. Options: `kgbakPath`, `passphrase`; `tempDir` (default backups/hosted), `log`, `migrationsDir` (tests).
 * Returns `{ ok, counts, results, reason }`; never throws for a failed check (it records a FAIL).
 */
export async function runHostedDrill({
  kgbakPath,
  passphrase,
  tempDir = DEFAULT_OUT_DIR,
  log = console.log,
  migrationsDir,
}) {
  const rep = createReporter(log);
  const started = Date.now();
  let maintenance;
  let scratch;
  let plainPath;
  let inContainer;
  let scratchCreated = false;
  const body = async () => {
    assertScratch(SCRATCH_DB);
    assertLocalDbContainer();
    if (!existsSync(kgbakPath)) throw new UsageError("The backup file does not exist.");
    const manifestPath = manifestPathFor(kgbakPath);
    if (!existsSync(manifestPath))
      throw new UsageError(
        "The backup has no manifest next to it (<name>.manifest.json); the drill compares against it.",
      );
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (manifest.manifestVersion !== 3 || manifest.kind !== "hosted-logical-dump") {
      throw new UsageError(
        "This is not the manifest of a hosted backup (manifest version 3). Take a new backup with pnpm db:backup:hosted.",
      );
    }

    log(`Hosted restore drill: ${path.basename(kgbakPath)}`);
    log(
      `  backup taken ${manifest.createdAtUtc} from ${manifest.source?.host ?? "?"}, ${manifest.encryptedSizeBytes} bytes encrypted, ${manifest.tools?.pgDump ?? "pg_dump ?"}`,
    );
    log(`  scratch database: ${SCRATCH_DB} in the local container (the hosted project is not contacted)`);
    log("");

    // 0. The encrypted file is the file the manifest describes.
    const sizeOk = statSync(kgbakPath).size === manifest.encryptedSizeBytes;
    const shaOk = (await sha256File(kgbakPath)) === manifest.encryptedSha256;
    if (sizeOk && shaOk) rep.pass("backup file integrity", "sha256 and size of the encrypted file equal the manifest");
    else {
      rep.fail(
        "backup file integrity",
        "the file does not match its manifest (corrupted, truncated or replaced); not restoring it",
      );
      return;
    }

    // 1. Decrypt (authenticated end to end), then compare the plain dump with the manifest.
    mkdirSync(tempDir, { recursive: true });
    plainPath = path.join(tempDir, `restore-drill-${process.pid}.dump`);
    tempFiles.add(plainPath);
    const decryptStart = Date.now();
    try {
      const out = await decryptFile({
        inFile: kgbakPath,
        outFile: plainPath,
        passphrase,
        expected: { sizeBytes: manifest.dump.sizeBytes, sha256: manifest.dump.sha256 },
      });
      rep.pass(
        "backup decrypts and the dump equals the manifest",
        `AES-256-GCM verified to the end marker, ${out.bytes} bytes, sha256 equals the manifest, ${seconds(Date.now() - decryptStart)}s`,
      );
    } catch (e) {
      rep.fail("backup decrypts and the dump equals the manifest", e.message);
      return;
    }

    maintenance = await adminClient("template1"); // maintenance connection: never the live database
    // 2. Scratch database.
    const created = await createScratch(maintenance, manifest);
    scratchCreated = true;
    if (!created.encodingOk) {
      rep.fail("scratch database created", `encoding ${created.detail} differs from the source (${created.want})`);
      return;
    }
    rep.pass("scratch database created", `${SCRATCH_DB}, ${created.detail}`);
    if (!created.localeSame) {
      rep.warn(
        "database collation differs from the source",
        `source ${created.want}, scratch ${created.detail}; the content digests are collation-independent, indexes are rebuilt in the scratch collation`,
      );
    }

    scratch = await adminClient(assertScratch(SCRATCH_DB));
    // Database-level prerequisites, exactly as the local drill creates them (see scripts/db/restore-drill.mjs).
    await scratch.query("CREATE SCHEMA IF NOT EXISTS extensions");
    await scratch.query("CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions");
    await scratch.query("ALTER DEFAULT PRIVILEGES FOR ROLE app_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC");
    await scratch.query("ALTER DEFAULT PRIVILEGES FOR ROLE app_owner REVOKE USAGE ON TYPES FROM PUBLIC");

    // 3. Restore with owners and privileges, in ONE transaction. The plain file leaves the host as soon as it is copied in.
    inContainer = `/tmp/khata-hosted-drill-${process.pid}.dump`;
    const restoreStart = Date.now();
    let stderr = "";
    try {
      containerCopyIn(tempDir, path.basename(plainPath), inContainer);
      await removeFile(plainPath);
      tempFiles.delete(plainPath);
      stderr = pgRun("pg_restore", [
        "--dbname",
        assertScratch(SCRATCH_DB),
        "--exit-on-error",
        "--single-transaction",
        inContainer,
      ]).stderr;
    } catch (e) {
      rep.fail("pg_restore into the scratch database", e.message);
      return;
    } finally {
      containerRemove(inContainer);
    }
    rep.pass(
      "pg_restore into the scratch database",
      `single transaction, owners and privileges kept, ${seconds(Date.now() - restoreStart)}s`,
    );
    const notes = stderr.split(/\r?\n/).filter((l) => l.trim() !== "");
    if (notes.length > 0) {
      rep.warn(
        "pg_restore printed messages",
        sample(
          notes.map((l) => l.slice(0, 160)),
          3,
        ),
      );
    }

    await normaliseSession(scratch);
    const got = await collectInventory(scratch);
    checkTables(manifest, got, rep);
    await checkVouchers(scratch, rep);
    await checkAudit(scratch, got, rep);
    await checkRls(scratch, manifest, rep);
    checkMigrations(manifest, got, rep, migrationsDir);
    checkCatalog(manifest, got, rep);
    await checkDefiner(scratch, rep);
    await checkSequences(scratch, manifest, got, rep);
  };
  try {
    await body();
  } catch (e) {
    rep.fail(
      "drill aborted",
      e instanceof UsageError || e?.name === "KgbakError" ? e.message : String(e.message).slice(0, 300),
    );
  } finally {
    await scratch?.end().catch(() => undefined);
    if (plainPath) {
      await removeFile(plainPath).catch(() => undefined);
      await removeFile(`${plainPath}.partial`).catch(() => undefined);
      tempFiles.delete(plainPath);
    }
    if (inContainer) containerRemove(inContainer);
    if (maintenance) {
      try {
        if (scratchCreated) {
          const dropped = await dropScratch(maintenance);
          (dropped ? rep.pass : rep.fail)(
            "scratch database dropped",
            dropped ? `${SCRATCH_DB} no longer exists` : `${SCRATCH_DB} still exists`,
          );
        }
      } catch (e) {
        rep.fail("scratch database dropped", e.message);
      }
      await maintenance.end().catch(() => undefined);
    }
  }
  const counts = rep.counts();
  const firstFail = rep.results.find((r) => r.status === "FAIL");
  const reason = firstFail
    ? `${firstFail.name}${firstFail.detail ? ` - ${firstFail.detail}` : ""}`.slice(0, 300)
    : undefined;
  log("");
  log(`Result: ${counts.PASS} PASS, ${counts.WARN} WARN, ${counts.FAIL} FAIL in ${seconds(Date.now() - started)}s`);
  log(counts.FAIL === 0 ? "HOSTED RESTORE DRILL PASSED" : `HOSTED RESTORE DRILL FAILED: ${reason ?? "see above"}`);
  return { ok: counts.FAIL === 0, counts, results: rep.results, reason };
}

async function main() {
  const [file, ...rest] = process.argv.slice(2);
  if (!file || rest.length > 0) throw new UsageError("Usage: pnpm db:restore-drill:hosted <file.kgbak>");
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.once(sig, () => {
      cleanupTempFilesSync();
      console.error(
        "\nInterrupted: the temporary plain file was removed; if restore_drill is left over, the next run drops it.",
      );
      process.exit(130);
    });
  }
  const passphrase = await getPassphrase({ confirm: false });
  const result = await runHostedDrill({ kgbakPath: file, passphrase });
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    const fixed = error instanceof UsageError || error?.name === "KgbakError";
    console.error(
      `hosted restore drill could not run: ${fixed ? error.message : String(error?.message ?? "unknown error").slice(0, 300)}`,
    );
    process.exit(1);
  });
}
