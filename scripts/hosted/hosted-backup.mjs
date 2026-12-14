/**
 * The hosted backup, as a library: `runHostedBackup()` takes an encrypted logical dump of the HOSTED database from the
 * owner's own computer, and `runHostedCheck()` is its read-only rehearsal. The command-line wrapper is backup-hosted.mjs;
 * the runbook is docs/runbooks/hosted-backup.md. Read that first: it says what is verified and what is not.
 *
 * What happens, in order (nothing is written before step 4):
 *   1. The connection string (an environment variable, see hosted-lib.mjs) is parsed; the redacted target is shown; the
 *      operator's `--confirm-host` must equal the target host. Any failure here happens BEFORE any connection is made.
 *   2. One read-only REPEATABLE READ transaction is opened with the connection string and its snapshot is exported.
 *      Row counts, per-table content digests, the catalog fingerprint, sequences and the migration history are read in it.
 *   3. `pg_dump` (the same pinned image as the local database) runs in a throw-away container, importing that snapshot, so
 *      the manifest describes exactly the data in the dump. Schemas `app` and `app_meta` only, custom format, owners and
 *      privileges kept. The connection values reach the container as environment variables, never as arguments; the
 *      session is read-only (PGOPTIONS).
 *   4. pg_dump's standard output is piped through the encryptor (AES-256-GCM, kgbak.mjs) straight into
 *      `<name>.kgbak.partial`. THE PLAIN DUMP IS NEVER WRITTEN TO DISK. Only when pg_dump exited 0 and the finished file
 *      reads back (decrypts, same size and SHA-256 as what pg_dump produced) is it moved to `<name>.kgbak` and the
 *      manifest written. The partial file is removed on every other exit path.
 *
 * The `auth` schema (people's e-mail addresses and password hashes), roles and extensions are NOT in the dump (as in the
 * local backup); the manifest says so.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, createWriteStream, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import pg from "pg";
import { ROOT, collectInventory, normaliseSession, seconds } from "../db/backup-lib.mjs";
import { DEFAULT_CHUNK_LOG2, DEFAULT_KDF, encryptStream, readEncryptedFile, tap } from "./kgbak.mjs";
import {
  HOSTED_SCHEMAS,
  PASSPHRASE_ENV,
  PG_IMAGE,
  URL_ENV,
  UsageError,
  buildPgDumpDockerArgs,
  buildPgEnv,
  checkConfirmHost,
  assertPassphrase,
  hostedFileNames,
  imageMajor,
  moveNoOverwrite,
  parseTargetUrl,
  redactedTarget,
  removeFile,
  scrub,
  secretsOf,
  tail,
} from "./hosted-lib.mjs";

export const DEFAULT_OUT_DIR = path.join(ROOT, "backups", "hosted");

function defaultCreateClient(target) {
  const client = new pg.Client({
    host: target.host,
    port: target.port,
    user: target.user,
    password: target.password,
    database: target.database,
    // `require` = encrypted, server certificate not verified (the same as libpq's `require`); see the runbook.
    ssl: target.sslmode === "disable" ? false : { rejectUnauthorized: false },
    application_name: "khata-hosted-backup",
    connectionTimeoutMillis: 30_000,
    keepAlive: true,
  });
  // A connection error on this session must not crash the process with a stack trace: the operations that need the
  // session report their own (scrubbed) error.
  client.on("error", () => undefined);
  return client;
}

/** Re-throw any error with every secret removed from its text; fixed-message errors pass through untouched. */
async function scrubbed(secrets, fn) {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof UsageError || error?.name === "KgbakError") throw error;
    const clean = new Error(scrub(error?.message ?? "unknown error", secrets));
    clean.code = error?.code;
    throw clean;
  }
}

/** The environment of every child process: ours, WITHOUT the two secret variables (docker has no use for them). */
function childEnv(extra = {}) {
  const env = { ...process.env };
  delete env[URL_ENV];
  delete env[PASSPHRASE_ENV];
  return { ...env, ...extra };
}

/** The first run on a computer downloads the pinned image (about 1.5 GB); say so instead of looking frozen. */
function ensureImage(image, log, spawnSyncImpl = spawnSync) {
  const have = spawnSyncImpl("docker", ["image", "inspect", image], {
    stdio: "ignore",
    env: childEnv(),
    windowsHide: true,
  });
  if (have.error)
    throw new Error(`Could not run docker: ${have.error.message}. Is Docker Desktop installed and running?`);
  if (have.status === 0) return;
  log("Downloading the PostgreSQL image that holds pg_dump (about 1.5 GB, first run only) ...");
  const pull = spawnSyncImpl("docker", ["pull", image], { stdio: "inherit", env: childEnv(), windowsHide: true });
  if (pull.status !== 0)
    throw new Error("Could not download the PostgreSQL image. Check Docker Desktop and the internet connection.");
}

function pgDumpVersion(image, spawnSyncImpl = spawnSync) {
  const r = spawnSyncImpl("docker", ["run", "--rm", "--entrypoint", "pg_dump", image, "--version"], {
    encoding: "utf8",
    env: childEnv(),
    windowsHide: true,
  });
  if (r.error) throw new Error(`Could not run docker: ${r.error.message}. Is Docker Desktop installed and running?`);
  if (r.status !== 0)
    throw new Error(`Could not run pg_dump from the image (exit ${r.status}): ${tail(r.stderr, 300)}`);
  return r.stdout.trim();
}

function removeContainer(name) {
  spawnSync("docker", ["rm", "-f", name], { stdio: "ignore", env: childEnv(), windowsHide: true });
}

/** A fixed hint for the failures a first run on a hosted project is most likely to hit. */
function hintFor(text) {
  if (/row-level security/i.test(text)) {
    return " Hint: the role cannot read every row (row-level security is forced on the tables). It needs BYPASSRLS; see the runbook.";
  }
  if (/permission denied/i.test(text)) {
    return " Hint: the role cannot read everything pg_dump needs. Run again with --check to see which objects; see the runbook.";
  }
  if (/startup parameter|unsupported.*options?/i.test(text)) {
    return " Hint: the pooler may not accept the read-only startup option. See the runbook (--no-startup-options) before changing anything.";
  }
  if (/server version mismatch/i.test(text)) {
    return " Hint: the hosted server is newer than the pg_dump in the pinned image. This needs a reviewed image bump.";
  }
  return "";
}

const RLS_SQL = `SELECT n.nspname || '.' || c.relname AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
                   FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = ANY($1::text[]) AND c.relkind IN ('r', 'p') AND (c.relrowsecurity OR c.relforcerowsecurity)
                  ORDER BY (n.nspname || '.' || c.relname) COLLATE "C"`;

const FACTS_SQL = `SELECT version() AS version, current_setting('server_version_num')::int AS num,
                          pg_encoding_to_char(d.encoding) AS encoding, d.datcollate AS collate, d.datctype AS ctype,
                          coalesce((SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user), false) AS reads_all_rows
                     FROM pg_database d WHERE d.datname = current_database()`;

/** Settings for the snapshot connection that keep a long, quiet transaction alive and make a hidden RLS filter an error. */
async function prepareSession(client) {
  await client.query("SET statement_timeout = 0");
  await client.query("SET idle_in_transaction_session_timeout = 0");
  await normaliseSession(client);
  // pg_dump runs with row_security off, which makes a read that RLS would filter FAIL instead of silently returning fewer
  // rows. The manifest queries get the same behaviour, so the manifest can never describe rows the dump does not hold.
  await client.query("SET row_security = off");
}

/**
 * Take the encrypted dump. Returns `{ kgbakPath, manifestPath, manifest }`. Options:
 *   url, confirmHost, passphrase   the secrets/inputs (the CLI gets them from the environment, the terminal and argv)
 *   outDir                         default backups/hosted (git-ignored)
 *   readOnlySession                false = omit PGOPTIONS (`--no-startup-options`); the dump is still read-only (pg_dump
 *                                  opens a READ ONLY transaction itself) but the session is not pinned read-only
 *   signal                         AbortSignal: stops the container and removes the partial file
 *   image, containerHost, dockerExtraArgs, kdf, deps, now   test seams (the local end-to-end proof); not reachable from the CLI
 */
export async function runHostedBackup(options) {
  const {
    url,
    confirmHost,
    passphrase,
    outDir = DEFAULT_OUT_DIR,
    readOnlySession = true,
    signal,
    image = PG_IMAGE,
    containerHost,
    dockerExtraArgs = [],
    kdf,
    deps = {},
    now = () => new Date(),
    log = console.log,
  } = options;

  const target = parseTargetUrl(url);
  const secrets = secretsOf(target, url);
  log(`Target: ${redactedTarget(target)}`);
  checkConfirmHost(target, confirmHost);
  assertPassphrase(passphrase);

  return scrubbed(secrets, async () => {
    const started = Date.now();
    const created = now();
    const names = hostedFileNames(created);
    const kgbakPath = path.join(outDir, names.kgbak);
    const partialPath = path.join(outDir, names.partial);
    const manifestPath = path.join(outDir, names.manifest);
    mkdirSync(outDir, { recursive: true });
    for (const f of [kgbakPath, partialPath, manifestPath]) {
      if (existsSync(f))
        throw new Error(
          `${path.basename(f)} already exists; a backup is never overwritten. Wait a second and run again.`,
        );
    }

    ensureImage(image, log, deps.spawnSync);
    const toolVersion = pgDumpVersion(image, deps.spawnSync);
    const client = (deps.createClient ?? defaultCreateClient)(target);
    const containerName = `khata-hosted-dump-${process.pid}-${randomBytes(3).toString("hex")}`;
    const onAbort = () => removeContainer(containerName);
    signal?.addEventListener("abort", onAbort, { once: true });
    let moved = false;
    let keepAlive;
    try {
      await client.connect();
      keepAlive = setInterval(() => client.query("SELECT 1").catch(() => undefined), 30_000);
      keepAlive.unref();
      await prepareSession(client);

      // One consistent point in time for the counts, the digests, the catalog AND the dump.
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const snapshot = (await client.query("SELECT pg_export_snapshot() AS s")).rows[0].s;
      const facts = (await client.query(FACTS_SQL)).rows[0];
      const rls = (await client.query(RLS_SQL, [HOSTED_SCHEMAS])).rows;
      const major = Math.floor(facts.num / 10000);
      const toolMajor = imageMajor(image);
      if (toolMajor !== undefined && major > toolMajor) {
        throw new UsageError(
          `The hosted server is PostgreSQL ${major}; the pinned pg_dump is ${toolMajor}. pg_dump cannot dump a newer server. A reviewed image bump is needed.`,
        );
      }
      log(
        `Server: ${String(facts.version).split(" on ")[0]}; the role ${facts.reads_all_rows ? "bypasses" : "does NOT bypass"} row-level security.`,
      );
      log("Reading the manifest (row counts and content digests) inside the snapshot ...");
      const inventory = await collectInventory(client);
      const inventoryAt = Date.now();

      // The dump: pg_dump's standard output goes through the encryptor into the partial file. No plain file exists.
      const env = buildPgEnv(target, { readOnlySession, containerHost });
      const args = buildPgDumpDockerArgs({
        image,
        containerName,
        envNames: Object.keys(env),
        snapshot,
        extraDockerArgs: dockerExtraArgs,
      });
      log("Dumping and encrypting (the plain dump is never written to disk) ...");
      const child = (deps.spawn ?? spawn)("docker", args, {
        env: childEnv(env),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let stderr = "";
      child.stderr.on("data", (piece) => {
        stderr = (stderr + piece.toString("utf8")).slice(-4000);
      });
      const exited = new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) => resolve(code));
      });
      exited.catch(() => undefined);

      const plainHash = createHash("sha256");
      const encHash = createHash("sha256");
      let plainBytes = 0;
      let encBytes = 0;
      try {
        await pipeline(
          child.stdout,
          tap((piece) => {
            plainHash.update(piece);
            plainBytes += piece.length;
          }),
          (source) => encryptStream(source, passphrase, { kdf }),
          tap((piece) => {
            encHash.update(piece);
            encBytes += piece.length;
          }),
          createWriteStream(partialPath, { flags: "wx", mode: 0o600 }),
          { signal },
        );
        const code = await exited;
        if (code !== 0) {
          const text = scrub(tail(stderr), secrets);
          throw new Error(`pg_dump failed (exit ${code}): ${text}${hintFor(text)}`);
        }
      } catch (error) {
        removeContainer(containerName);
        throw error;
      }
      if (plainBytes === 0) throw new Error("pg_dump produced no output; nothing was kept.");
      await client.query("ROLLBACK").catch(() => undefined);
      const dumpedAt = Date.now();
      const plainSha256 = plainHash.digest("hex");
      const encryptedSha256 = encHash.digest("hex");

      // The finished file must read back: decrypt it again and compare with what pg_dump produced.
      log("Reading the encrypted file back to check it ...");
      const verify = createHash("sha256");
      const verifiedBytes = await readEncryptedFile(partialPath, passphrase, (piece) => verify.update(piece));
      if (verifiedBytes !== plainBytes || verify.digest("hex") !== plainSha256) {
        throw new Error("The encrypted file did not read back to the same bytes pg_dump produced; nothing was kept.");
      }

      moveNoOverwrite(partialPath, kgbakPath);
      moved = true;
      const manifest = {
        manifestVersion: 3,
        kind: "hosted-logical-dump",
        createdAtUtc: created.toISOString(),
        file: names.kgbak,
        encryptedSizeBytes: encBytes,
        encryptedSha256,
        encryption: {
          format: "KGBAK v1 (scripts/hosted/kgbak.mjs)",
          cipher: "AES-256-GCM, authenticated chunks and end marker",
          keyDerivation: `scrypt N=${2 ** (kdf ?? DEFAULT_KDF).logN} r=${(kdf ?? DEFAULT_KDF).r} p=${(kdf ?? DEFAULT_KDF).p}, random salt and nonce per file`,
          chunkBytes: 2 ** DEFAULT_CHUNK_LOG2,
          passphrase: "not stored anywhere; if it is lost the file cannot be read",
        },
        dump: {
          format: "pg_dump custom archive (--format=custom), streamed to the encryptor, never written unencrypted",
          sizeBytes: plainBytes,
          sha256: plainSha256,
        },
        source: { host: target.host, port: target.port, database: target.database },
        schemas: HOSTED_SCHEMAS,
        consistency:
          "counts, digests and catalog were read inside the exported snapshot that pg_dump imported (--snapshot)",
        session: readOnlySession
          ? "read-only (PGOPTIONS default_transaction_read_only=on)"
          : "pg_dump's own READ ONLY transaction (startup option not set)",
        database: { encoding: facts.encoding, collate: facts.collate, ctype: facts.ctype },
        tools: {
          pgDump: toolVersion,
          server: String(facts.version).split(" on ")[0],
          serverVersionNum: facts.num,
          image: image.split("@")[0],
          imageDigest: image.split("@")[1] ?? null,
          node: process.version,
        },
        notIncluded: [
          "auth schema (people's e-mail addresses, password hashes, MFA secrets): accounts are re-created by the platform administrator after a recovery",
          "roles and passwords (cluster level)",
          "extensions (created by the bootstrap)",
        ],
        sensitive: "The encrypted file holds the whole business database. Without the passphrase it cannot be read.",
        tables: inventory.tables,
        sequences: inventory.sequences,
        migrations: inventory.migrations,
        catalog: inventory.catalog,
        rls: rls.map((r) => ({ name: r.name, enabled: r.enabled, forced: r.forced })),
      };
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
      for (const f of [kgbakPath, manifestPath]) chmodSync(f, 0o444);

      const tableCount = Object.keys(inventory.tables).length;
      const rowCount = Object.values(inventory.tables).reduce((n, t) => n + t.rows, 0);
      log(
        `Hosted backup written in ${seconds(Date.now() - started)}s (manifest ${seconds(inventoryAt - started)}s, dump ${seconds(dumpedAt - inventoryAt)}s)`,
      );
      log(`  encrypted  ${path.basename(kgbakPath)}  (${encBytes} bytes; the plain dump was ${plainBytes} bytes)`);
      log(`  manifest   ${path.basename(manifestPath)}`);
      log(`  sha256     ${encryptedSha256}   (of the encrypted file)`);
      log(`  contents   ${tableCount} tables, ${rowCount} rows, ${inventory.migrations.length} migrations recorded`);
      log("  Not included: the auth schema (accounts) - see docs/runbooks/hosted-backup.md.");
      log(
        "  Next: copy the .kgbak and the manifest to a second place, then run: pnpm db:restore-drill:hosted <file.kgbak>",
      );
      return { kgbakPath, manifestPath, manifest };
    } finally {
      if (keepAlive) clearInterval(keepAlive);
      signal?.removeEventListener("abort", onAbort);
      await client.end().catch(() => undefined);
      if (!moved) await removeFile(partialPath);
    }
  });
}

/**
 * The read-only rehearsal (`--check`): connects, reads catalog facts only (no table is read, no file is written, no
 * container is started) and says whether the connection could take the backup. Returns `{ ok, problems, facts }`.
 */
export async function runHostedCheck(options) {
  const { url, confirmHost, image = PG_IMAGE, deps = {}, log = console.log } = options;
  const target = parseTargetUrl(url);
  const secrets = secretsOf(target, url);
  log(`Target: ${redactedTarget(target)}`);
  checkConfirmHost(target, confirmHost);

  return scrubbed(secrets, async () => {
    const client = (deps.createClient ?? defaultCreateClient)(target);
    try {
      await client.connect();
      await client.query("BEGIN READ ONLY");
      const f = (
        await client.query(
          `SELECT version() AS version, current_setting('server_version_num')::int AS num,
                  r.rolsuper, r.rolbypassrls, pg_has_role(current_user, 'pg_read_all_data', 'MEMBER') AS read_all_data
             FROM pg_roles r WHERE r.rolname = current_user`,
        )
      ).rows[0];
      const schemas = (
        await client.query(
          `SELECT nspname AS name, has_schema_privilege(oid, 'USAGE') AS usage FROM pg_namespace WHERE nspname = ANY($1::text[])`,
          [HOSTED_SCHEMAS],
        )
      ).rows;
      const objects = (
        await client.query(
          `SELECT n.nspname || '.' || c.relname AS name, c.relkind AS kind,
                  CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(c.oid, 'SELECT') ELSE has_table_privilege(c.oid, 'SELECT') END AS can_select,
                  (c.relrowsecurity OR c.relforcerowsecurity) AS rls
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = ANY($1::text[]) AND c.relkind IN ('r', 'p', 'S')
            ORDER BY (n.nspname || '.' || c.relname) COLLATE "C"`,
          [HOSTED_SCHEMAS],
        )
      ).rows;
      await client.query("ROLLBACK");

      const tables = objects.filter((o) => o.kind !== "S");
      const readsAllRows = f.rolsuper || f.rolbypassrls;
      const major = Math.floor(f.num / 10000);
      const toolMajor = imageMajor(image);
      const problems = [];
      for (const name of HOSTED_SCHEMAS) {
        const s = schemas.find((x) => x.name === name);
        if (!s) problems.push(`schema ${name} does not exist here: is this the right project and database?`);
        else if (!s.usage) problems.push(`the role has no USAGE on schema ${name}`);
      }
      if (!tables.some((t) => t.name.startsWith("app.")))
        problems.push("schema app has no tables: is this the right project?");
      const unreadable = objects.filter((o) => !o.can_select).map((o) => o.name);
      if (unreadable.length > 0) {
        problems.push(
          `the role cannot read ${unreadable.length} object(s) pg_dump needs, for example ${unreadable.slice(0, 3).join(", ")}`,
        );
      }
      if (tables.some((t) => t.rls) && !readsAllRows) {
        problems.push(
          "row-level security is forced on the tables and the role does not bypass it: the dump would stop at the first table",
        );
      }
      if (toolMajor !== undefined && major > toolMajor) {
        problems.push(`the server is PostgreSQL ${major}, newer than the pinned pg_dump ${toolMajor}`);
      }

      log(`Server: ${String(f.version).split(" on ")[0]} (pinned pg_dump is ${toolMajor ?? "?"})`);
      log(
        `Role: superuser ${f.rolsuper}, bypasses row-level security ${f.rolbypassrls}, member of pg_read_all_data ${f.read_all_data}`,
      );
      log(
        `Objects: ${tables.length} tables and ${objects.length - tables.length} sequences in ${HOSTED_SCHEMAS.join(", ")}`,
      );
      if (problems.length === 0)
        log("CHECK PASSED: this connection can take the backup (nothing was read or written).");
      else {
        for (const p of problems) log(`PROBLEM: ${p}`);
        log("CHECK FAILED: see docs/runbooks/hosted-backup.md.");
      }
      return { ok: problems.length === 0, problems, facts: { ...f, tables: tables.length } };
    } finally {
      await client.end().catch(() => undefined);
    }
  });
}
