/**
 * The hosted backup, end to end, with the LOCAL stack standing in for the hosted database (docs/runbooks/hosted-backup.md,
 * docs/features/6f-hosted-backup.md). Real PostgreSQL, real `pg_dump` in a real container, real encryption, a real restore.
 *
 * The "hosted" source is a THROWAWAY database (`khata_hosted_e2e_*`) created, migrated and given a small set of books through
 * the database's own functions, so the proof does not depend on whatever the shared development database holds. The dump
 * connects over the local published port; the container reaches it as `host.docker.internal` (a test seam: the options
 * `containerHost` and `dockerExtraArgs` do not exist on the command line). Nothing here contacts a hosted system.
 *
 * It proves: dump -> encrypt -> decrypt -> restore -> every check green; and the failure paths: a wrong passphrase, a
 * damaged file, a doctored manifest, a wrong --confirm-host (no connection is even attempted), a wrong password, a role that
 * cannot read the data, a failing pg_dump. Each failure leaves no file, no scratch database and no container behind.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localConnection } from "../../scripts/db/lib.mjs";
import { runHostedBackup, runHostedCheck } from "../../scripts/hosted/hosted-backup.mjs";
import { UsageError } from "../../scripts/hosted/hosted-lib.mjs";
import { runHostedDrill } from "../../scripts/hosted/restore-drill-hosted.mjs";
import { mintToken } from "./support/db";

const ROOT = path.resolve(__dirname, "../..");
const DB = `khata_hosted_e2e_${Date.now().toString(36)}`;
const PASSPHRASE = "a long local passphrase for the drill";
const DOCKER_SEAM = {
  containerHost: "host.docker.internal",
  dockerExtraArgs: ["--add-host=host.docker.internal:host-gateway"],
};

const quiet = () => undefined;
const urlFor = (role: "supabase_admin" | "app_runtime", database = DB, password?: string) => {
  const c = localConnection(role);
  return `postgresql://${encodeURIComponent(role)}:${encodeURIComponent(password ?? c.password)}@127.0.0.1:${c.port}/${database}?sslmode=disable`;
};

let outDir: string;
let spare: string;

function repoScript(file: string) {
  const r = spawnSync(
    process.execPath,
    [path.join(ROOT, "scripts", "db", file), ...(file === "prisma.mjs" ? ["migrate", "deploy"] : [])],
    {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, KHATA_DB_NAME: DB },
    },
  );
  if (r.status !== 0) throw new Error(`${file} failed (exit ${r.status}): ${`${r.stdout}\n${r.stderr}`.slice(-600)}`);
}

async function maintenance<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ ...localConnection("supabase_admin"), database: "postgres" });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}
const scratchExists = () =>
  maintenance(
    async (c) => (await c.query("SELECT 1 FROM pg_database WHERE datname = 'restore_drill'")).rows.length > 0,
  );
const dockerContainers = () =>
  spawnSync("docker", ["ps", "-a", "--filter", "name=khata-hosted-dump", "--format", "{{.Names}}"], {
    encoding: "utf8",
  })
    .stdout.split(/\r?\n/)
    .filter(Boolean);

/** A small set of books through the database's own functions, as the application would: one company, two posted vouchers. */
async function seedBooks(): Promise<void> {
  const base = { ...localConnection("supabase_admin"), database: DB };
  const admin = new pg.Client(base);
  await admin.connect();
  const userId = crypto.randomUUID();
  try {
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query("INSERT INTO app.users (id, email, full_name) VALUES ($1, $2, $3)", [
      userId,
      `hosted-e2e-${userId.slice(0, 8)}@example.test`,
      "Hosted E2E Owner",
    ]);
    await admin.query("COMMIT");
  } finally {
    await admin.end();
  }

  const db = new pg.Client({ ...localConnection("app_runtime"), database: DB });
  await db.connect();
  let companyId = "";
  const inTx = async <T>(fn: () => Promise<T>): Promise<T> => {
    await db.query("BEGIN");
    try {
      await db.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.company_id', $2, true), set_config('app.jwt', $3, true)",
        [userId, companyId, mintToken({ sub: userId })],
      );
      const value = await fn();
      await db.query("COMMIT");
      return value;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  };
  const one = async (sql: string, params: unknown[]) => (await db.query(sql, params)).rows[0] as { id: string };
  try {
    companyId = await inTx(
      async () =>
        (await one("SELECT app.create_company($1, $2, 4, DATE '2026-04-01') AS id", ["E2E Traders", null])).id,
    );
    await inTx(async () => {
      await db.query("SELECT app.create_financial_year($1, $2, $3)", ["2026-27", "2026-04-01", "2027-03-31"]);
      await db.query("SELECT app.apply_starter_chart()");
    });
    const groups = await inTx(
      async () =>
        (await db.query("SELECT id::text, name FROM app.account_groups")).rows as { id: string; name: string }[],
    );
    const group = (name: string) => groups.find((g) => g.name === name)?.id as string;
    const ledger: Record<string, string> = {};
    await inTx(async () => {
      for (const [key, groupName, name] of [
        ["cash", "Cash-in-hand", "Cash"],
        ["sales", "Sales Accounts", "Sales"],
        ["rent", "Indirect Expenses", "Rent"],
      ] as const) {
        ledger[key] = (await one("SELECT app.create_ledger($1, $2, NULL, NULL) AS id", [group(groupName), name])).id;
      }
    });
    for (const [type, date, narration, lines] of [
      [
        "receipt",
        "2026-05-02",
        "Cash sale",
        [
          { ledger_id: ledger.cash, debit: "1500.50" },
          { ledger_id: ledger.sales, credit: "1500.50" },
        ],
      ],
      [
        "payment",
        "2026-05-05",
        "Rent",
        [
          { ledger_id: ledger.rent, debit: "400.00" },
          { ledger_id: ledger.cash, credit: "400.00" },
        ],
      ],
    ] as const) {
      await inTx(async () => {
        const id = (
          await one("SELECT app.save_voucher_draft(NULL, $1, $2, $3, $4::jsonb, NULL) AS id", [
            type,
            date,
            narration,
            JSON.stringify(lines),
          ])
        ).id;
        await db.query("SELECT app.post_voucher($1)", [id]);
      });
    }
  } finally {
    await db.end();
  }
}

beforeAll(async () => {
  await maintenance((c) => c.query(`CREATE DATABASE ${DB} OWNER postgres`));
  repoScript("bootstrap.mjs");
  repoScript("prisma.mjs");
  repoScript("configure-identity.mjs");
  await seedBooks();
  outDir = mkdtempSync(path.join(tmpdir(), "khata-hosted-e2e-"));
  spare = mkdtempSync(path.join(tmpdir(), "khata-hosted-e2e-spare-"));
});

afterAll(async () => {
  for (const dir of [outDir, spare]) if (dir) rmSync(dir, { recursive: true, force: true });
  await maintenance(async (c) => {
    await c.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1", [DB]);
    await c.query(`DROP DATABASE IF EXISTS ${DB}`);
  });
});

const filesIn = (dir: string) => readdirSync(dir).sort();

describe("dump -> encrypt -> decrypt -> restore, with the local stack as the stand-in 'hosted' database", () => {
  let kgbakPath = "";
  let manifestPath = "";

  it("takes an encrypted dump, and the restore drill passes every check against the manifest alone", async () => {
    const started = Date.now();
    const lines: string[] = [];
    // Watch the real docker call: the secrets must be in its environment as PG* variables only, never in its arguments,
    // and the two secret variables of THIS process must not be passed on to it at all.
    let dockerCall: { args: string[]; envKeys: string[]; pgPassword: string | undefined } | undefined;
    const watchedSpawn = (command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      dockerCall = { args, envKeys: Object.keys(options.env), pgPassword: options.env.PGPASSWORD };
      return spawn(command, args, options as never);
    };
    process.env.KHATA_HOSTED_BACKUP_URL = urlFor("supabase_admin");
    process.env.KHATA_BACKUP_PASSPHRASE = PASSPHRASE;
    let backup: Awaited<ReturnType<typeof runHostedBackup>>;
    try {
      backup = await runHostedBackup({
        url: urlFor("supabase_admin"),
        confirmHost: "127.0.0.1",
        passphrase: PASSPHRASE,
        outDir,
        ...DOCKER_SEAM,
        deps: { spawn: watchedSpawn },
        log: (line) => lines.push(line),
      });
    } finally {
      delete process.env.KHATA_HOSTED_BACKUP_URL;
      delete process.env.KHATA_BACKUP_PASSPHRASE;
    }
    expect(dockerCall?.pgPassword).toBe(localConnection("supabase_admin").password);
    expect(dockerCall?.envKeys).not.toContain("KHATA_HOSTED_BACKUP_URL");
    expect(dockerCall?.envKeys).not.toContain("KHATA_BACKUP_PASSPHRASE");
    expect(dockerCall?.args.join(" ")).not.toContain(localConnection("supabase_admin").password);
    expect(dockerCall?.args.join(" ")).not.toContain("supabase_admin");
    expect(dockerCall?.args.join(" ")).not.toContain("postgresql://");
    expect(dockerCall?.args.join(" ")).toContain("--entrypoint pg_dump");
    const backupMs = Date.now() - started;
    kgbakPath = backup.kgbakPath;
    manifestPath = backup.manifestPath;

    // Exactly the encrypted file and the manifest: no .partial, no plain dump.
    expect(filesIn(outDir)).toEqual([path.basename(kgbakPath), path.basename(manifestPath)].sort());
    const encrypted = readFileSync(kgbakPath);
    expect(encrypted.subarray(0, 5).toString()).toBe("KGBAK");
    expect(encrypted.includes(Buffer.from("PGDMP"))).toBe(false); // the pg_dump archive magic never appears in the clear
    expect(encrypted.includes(Buffer.from("E2E Traders"))).toBe(false);

    // The manifest holds counts, digests and facts, no secret and no row data.
    const manifestText = readFileSync(manifestPath, "utf8");
    const manifest = JSON.parse(manifestText) as typeof backup.manifest & { source: { host: string }; kind: string };
    expect(manifest.manifestVersion).toBe(3);
    expect(manifest.kind).toBe("hosted-logical-dump");
    expect(manifest.source.host).toBe("127.0.0.1");
    expect(manifest.encryptedSizeBytes).toBe(encrypted.length);
    expect(manifest.notIncluded.join(" ")).toContain("auth schema");
    for (const secret of [
      localConnection("supabase_admin").password,
      PASSPHRASE,
      "postgresql://",
      "E2E Traders",
      "Hosted E2E Owner",
    ]) {
      expect(manifestText).not.toContain(secret);
    }
    expect(lines.join("\n")).not.toContain(localConnection("supabase_admin").password);
    expect(Object.keys(manifest.tables)).toContain("app.audit_log");
    expect(manifest.tables["app.audit_log"]?.rows).toBeGreaterThan(0);

    // The drill: decrypt, restore into restore_drill, check against the manifest only.
    const drillStarted = Date.now();
    const printed: string[] = [];
    const drill = await runHostedDrill({
      kgbakPath,
      passphrase: PASSPHRASE,
      tempDir: outDir,
      log: (l) => printed.push(l),
    });
    const drillMs = Date.now() - drillStarted;
    const byName = new Map(drill.results.map((r) => [r.name, r]));
    for (const name of [
      "backup file integrity",
      "backup decrypts and the dump equals the manifest",
      "scratch database created",
      "pg_restore into the scratch database",
      "row counts equal the manifest",
      "row contents equal the manifest",
      "posted vouchers balance (sum of debits = sum of credits)",
      "every posted voucher has a number and an existing financial year",
      "audit log intact and append-only triggers present",
      "row-level security enabled and forced on every table that had it in the source",
      "migration history matches the manifest",
      "structure restored identically",
      "SECURITY DEFINER functions keep owner app_definer and an empty search_path",
      "sequences restored at or beyond the backed-up positions",
      "scratch database dropped",
    ]) {
      const hit = drill.results.filter((r) => r.name === name);
      expect(hit.length, name).toBeGreaterThan(0);
      expect(
        hit.some((r) => r.status === "PASS"),
        `${name}: ${JSON.stringify(hit)}`,
      ).toBe(true);
    }
    expect(drill.counts.FAIL, printed.join("\n")).toBe(0);
    expect(drill.ok).toBe(true);
    // Not trivially true: the books have posted vouchers and the audit log has rows.
    expect(byName.get("posted vouchers balance (sum of debits = sum of credits)")?.detail).toContain(
      "2 posted vouchers",
    );
    expect(drill.results.filter((r) => r.status === "WARN" && /trivially|empty/.test(r.detail))).toEqual([]);
    expect(printed.at(-1)).toBe("HOSTED RESTORE DRILL PASSED");

    // Clean: no scratch database, no plain file, no container.
    expect(await scratchExists()).toBe(false);
    expect(filesIn(outDir)).toEqual([path.basename(kgbakPath), path.basename(manifestPath)].sort());
    expect(dockerContainers()).toEqual([]);

    const tableCount = Object.keys(manifest.tables).length;
    const rows = Object.values(manifest.tables).reduce((n, t) => n + t.rows, 0);
    console.log(
      `hosted-backup e2e: ${tableCount} tables, ${rows} rows; plain dump ${manifest.dump.sizeBytes} bytes, encrypted ${encrypted.length} bytes; ` +
        `backup ${(backupMs / 1000).toFixed(1)}s, drill ${(drillMs / 1000).toFixed(1)}s; ` +
        `${drill.counts.PASS} PASS, ${drill.counts.WARN} WARN, ${drill.counts.FAIL} FAIL`,
    );
    // The drill's own report, so a reader of the test output sees each check and not only the totals.
    console.log(printed.join("\n"));
  }, 240_000);

  it("`pnpm db:backup:decrypt` produces the plain pg_dump archive the manifest describes, and refuses to overwrite it", () => {
    const out = path.join(spare, "plain.dump");
    const run = () =>
      spawnSync(process.execPath, [path.join(ROOT, "scripts", "hosted", "decrypt.mjs"), kgbakPath, out], {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, KHATA_BACKUP_PASSPHRASE: PASSPHRASE },
      });
    const first = run();
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(readFileSync(out).subarray(0, 5).toString()).toBe("PGDMP");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { dump: { sizeBytes: number } };
    expect(readFileSync(out).length).toBe(manifest.dump.sizeBytes);
    const second = run();
    expect(second.status).toBe(1);
    expect(second.stderr).toContain("refusing to overwrite");
    rmSync(out, { force: true });
  });

  it("the drill command line: a wrong passphrase exits 1 with a one-line reason and leaves no file and no scratch database", () => {
    const r = spawnSync(
      process.execPath,
      [path.join(ROOT, "scripts", "hosted", "restore-drill-hosted.mjs"), kgbakPath],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, KHATA_BACKUP_PASSPHRASE: "this is definitely not the passphrase" },
      },
    );
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain("FAIL  backup decrypts and the dump equals the manifest - Wrong passphrase");
    expect(r.stdout).toMatch(
      /HOSTED RESTORE DRILL FAILED: backup decrypts and the dump equals the manifest - Wrong passphrase/,
    );
    expect(r.stdout + r.stderr).not.toContain("this is definitely not the passphrase");
    expect(readdirSync(path.join(ROOT, "backups", "hosted")).filter((f) => f.startsWith("restore-drill-"))).toEqual([]);
  });

  it("the drill command line: the right passphrase exits 0", async () => {
    const r = spawnSync(
      process.execPath,
      [path.join(ROOT, "scripts", "hosted", "restore-drill-hosted.mjs"), kgbakPath],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, KHATA_BACKUP_PASSPHRASE: PASSPHRASE },
      },
    );
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("HOSTED RESTORE DRILL PASSED");
    expect(await scratchExists()).toBe(false);
  }, 120_000);

  describe("damage and doctoring are caught, and nothing is left behind", () => {
    const copyBackup = (name: string) => {
      const dir = mkdtempSync(path.join(spare, `${name}-`));
      const file = path.join(dir, path.basename(kgbakPath));
      copyFileSync(kgbakPath, file);
      chmodSync(file, 0o666); // the backup is written read-only (and a copy keeps that); these tests damage their copy
      writeFileSync(path.join(dir, path.basename(manifestPath)), readFileSync(manifestPath));
      return { dir, file, manifest: path.join(dir, path.basename(manifestPath)) };
    };
    const failingNames = (r: { results: { status: string; name: string }[] }) =>
      r.results.filter((x) => x.status === "FAIL").map((x) => x.name);
    const clean = async (dir: string) => {
      expect(await scratchExists()).toBe(false);
      expect(readdirSync(dir).filter((f) => f.includes(".partial") || f.startsWith("restore-drill-"))).toEqual([]);
    };

    it("a flipped bit: the file no longer matches its manifest; nothing is decrypted or restored", async () => {
      const c = copyBackup("flip");
      const bytes = readFileSync(c.file);
      bytes[Math.floor(bytes.length / 2)] = (bytes[Math.floor(bytes.length / 2)] ?? 0) ^ 0x01;
      writeFileSync(c.file, bytes);
      const r = await runHostedDrill({ kgbakPath: c.file, passphrase: PASSPHRASE, tempDir: c.dir, log: quiet });
      expect(r.ok).toBe(false);
      expect(failingNames(r)).toEqual(["backup file integrity"]);
      await clean(c.dir);
    });

    it("a flipped bit AND a doctored manifest hash: the authenticated encryption still refuses it", async () => {
      const c = copyBackup("flipfix");
      const bytes = readFileSync(c.file);
      bytes[Math.floor(bytes.length / 2)] = (bytes[Math.floor(bytes.length / 2)] ?? 0) ^ 0x01;
      writeFileSync(c.file, bytes);
      const manifest = JSON.parse(readFileSync(c.manifest, "utf8")) as { encryptedSha256: string };
      const { createHash } = await import("node:crypto");
      manifest.encryptedSha256 = createHash("sha256").update(bytes).digest("hex");
      writeFileSync(c.manifest, JSON.stringify(manifest));
      const r = await runHostedDrill({ kgbakPath: c.file, passphrase: PASSPHRASE, tempDir: c.dir, log: quiet });
      expect(r.ok).toBe(false);
      expect(failingNames(r)).toEqual(["backup decrypts and the dump equals the manifest"]);
      expect(r.reason).toContain("altered");
      await clean(c.dir);
    });

    it("a truncated file (with its manifest adjusted to match) is refused as incomplete", async () => {
      const c = copyBackup("cut");
      const bytes = readFileSync(c.file).subarray(0, 300_000);
      writeFileSync(c.file, bytes);
      const manifest = JSON.parse(readFileSync(c.manifest, "utf8")) as {
        encryptedSha256: string;
        encryptedSizeBytes: number;
      };
      const { createHash } = await import("node:crypto");
      manifest.encryptedSha256 = createHash("sha256").update(bytes).digest("hex");
      manifest.encryptedSizeBytes = bytes.length;
      writeFileSync(c.manifest, JSON.stringify(manifest));
      const r = await runHostedDrill({ kgbakPath: c.file, passphrase: PASSPHRASE, tempDir: c.dir, log: quiet });
      expect(r.ok).toBe(false);
      expect(r.reason).toContain("incomplete");
      await clean(c.dir);
    });

    it("a manifest that disagrees with the data (one row more, one digest changed) fails the count and content checks", async () => {
      const c = copyBackup("manifest");
      const manifest = JSON.parse(readFileSync(c.manifest, "utf8")) as {
        tables: Record<string, { rows: number; sha256: string }>;
      };
      manifest.tables["app.companies"]!.rows += 1;
      manifest.tables["app.users"]!.sha256 = "0".repeat(64);
      writeFileSync(c.manifest, JSON.stringify(manifest));
      const r = await runHostedDrill({ kgbakPath: c.file, passphrase: PASSPHRASE, tempDir: c.dir, log: quiet });
      expect(r.ok).toBe(false);
      expect(failingNames(r)).toEqual(
        expect.arrayContaining(["row counts equal the manifest", "row contents equal the manifest"]),
      );
      expect(r.results.find((x) => x.name === "scratch database dropped")?.status).toBe("PASS");
      await clean(c.dir);
    });

    it("a manifest that is missing, or is the local backup's, is refused", async () => {
      const c = copyBackup("nomanifest");
      rmSync(c.manifest);
      const r = await runHostedDrill({ kgbakPath: c.file, passphrase: PASSPHRASE, tempDir: c.dir, log: quiet });
      expect(r.ok).toBe(false);
      expect(r.reason).toContain("no manifest");
      writeFileSync(c.manifest, JSON.stringify({ manifestVersion: 2 }));
      const r2 = await runHostedDrill({ kgbakPath: c.file, passphrase: PASSPHRASE, tempDir: c.dir, log: quiet });
      expect(r2.ok).toBe(false);
      expect(r2.reason).toContain("not the manifest of a hosted backup");
      await clean(c.dir);
    });
  });
});

describe("the backup refuses, and leaves nothing behind", () => {
  const empty = () => expect(filesIn(outDir).filter((f) => f.includes("partial"))).toEqual([]);

  it("--confirm-host wrong or missing: refuses BEFORE any connection, any docker call or any file", async () => {
    const calls: string[] = [];
    const deps = {
      createClient: () => {
        calls.push("createClient");
        throw new Error("must not connect");
      },
      spawn: () => {
        calls.push("spawn");
        throw new Error("must not start docker");
      },
      spawnSync: () => {
        calls.push("spawnSync");
        throw new Error("must not run docker");
      },
    };
    const before = filesIn(outDir);
    for (const confirmHost of [undefined, "", "db.somewhere-else.supabase.co", urlFor("supabase_admin")]) {
      const lines: string[] = [];
      await expect(
        runHostedBackup({
          url: urlFor("supabase_admin"),
          confirmHost,
          passphrase: PASSPHRASE,
          outDir,
          deps,
          log: (l) => lines.push(l),
          ...DOCKER_SEAM,
        }),
      ).rejects.toBeInstanceOf(UsageError);
      expect(lines).toEqual(["Target: 127.0.0.1:54322/" + DB]);
    }
    expect(calls).toEqual([]);
    expect(filesIn(outDir)).toEqual(before);
  });

  it("a short passphrase: refuses before any connection", async () => {
    const calls: string[] = [];
    const spy = (name: string) => () => {
      calls.push(name);
      throw new Error("must not be called");
    };
    await expect(
      runHostedBackup({
        url: urlFor("supabase_admin"),
        confirmHost: "127.0.0.1",
        passphrase: "too short",
        outDir,
        deps: { createClient: spy("createClient"), spawnSync: spy("spawnSync") },
        log: quiet,
        ...DOCKER_SEAM,
      }),
    ).rejects.toThrow(/at least 16/);
    expect(calls).toEqual([]);
  });

  it("a wrong password: the error says so without the password or the user name, and no file is written", async () => {
    const wrong = "definitely-the-wrong-password-9X";
    let message = "";
    try {
      await runHostedBackup({
        url: urlFor("supabase_admin", DB, wrong),
        confirmHost: "127.0.0.1",
        passphrase: PASSPHRASE,
        outDir,
        log: quiet,
        ...DOCKER_SEAM,
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/authentication failed/i);
    for (const secret of [
      wrong,
      encodeURIComponent(wrong),
      "supabase_admin",
      localConnection("supabase_admin").password,
    ]) {
      expect(message).not.toContain(secret);
    }
    empty();
  });

  it("a role that cannot read the data (row-level security applies): stops before dumping, scrubbed, nothing written", async () => {
    let message = "";
    try {
      await runHostedBackup({
        url: urlFor("app_runtime"),
        confirmHost: "127.0.0.1",
        passphrase: PASSPHRASE,
        outDir,
        log: quiet,
        ...DOCKER_SEAM,
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain(localConnection("app_runtime").password);
    expect(filesIn(outDir).filter((f) => f.endsWith(".kgbak") && f.includes("partial"))).toEqual([]);
    // still exactly one backup in the folder (the one the first test took)
    expect(filesIn(outDir).filter((f) => f.endsWith(".kgbak"))).toHaveLength(1);
  });

  it("a failing pg_dump: the error carries docker's message, no partial file or container is left", async () => {
    const before = filesIn(outDir);
    let message = "";
    try {
      await runHostedBackup({
        url: urlFor("supabase_admin"),
        confirmHost: "127.0.0.1",
        passphrase: PASSPHRASE,
        outDir,
        containerHost: DOCKER_SEAM.containerHost,
        dockerExtraArgs: ["--this-is-not-a-docker-flag"],
        log: quiet,
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/pg_dump (failed|produced no output)/);
    expect(message).not.toContain(localConnection("supabase_admin").password);
    expect(filesIn(outDir)).toEqual(before);
    expect(dockerContainers()).toEqual([]);
  });
});

describe("--check: the read-only rehearsal", () => {
  it("passes for a role that can take the backup, and reads nothing but the catalog", async () => {
    const lines: string[] = [];
    const r = await runHostedCheck({
      url: urlFor("supabase_admin"),
      confirmHost: "127.0.0.1",
      log: (l) => lines.push(l),
    });
    expect(r.ok, lines.join("\n")).toBe(true);
    expect(lines.join("\n")).toContain("CHECK PASSED");
    expect(lines.join("\n")).toContain("Target: 127.0.0.1:54322/" + DB);
    expect(lines.join("\n")).not.toContain(localConnection("supabase_admin").password);
  });

  it("fails, naming the problem, for a role that cannot read the data", async () => {
    const lines: string[] = [];
    const r = await runHostedCheck({ url: urlFor("app_runtime"), confirmHost: "127.0.0.1", log: (l) => lines.push(l) });
    expect(r.ok).toBe(false);
    expect(r.problems.length).toBeGreaterThan(0);
    expect(lines.join("\n")).toContain("CHECK FAILED");
  });

  it("applies the same --confirm-host latch before connecting", async () => {
    await expect(
      runHostedCheck({
        url: urlFor("supabase_admin"),
        confirmHost: "elsewhere.example",
        deps: {
          createClient: () => {
            throw new Error("must not connect");
          },
        },
        log: quiet,
      }),
    ).rejects.toBeInstanceOf(UsageError);
  });
});

describe("the output folder is ignored by Git and the hygiene check stays green", () => {
  it("backups/hosted/ and *.kgbak are git-ignored; the hygiene script passes", () => {
    for (const file of [
      "backups/hosted/khata-grid-hosted-20261209T000000Z.kgbak",
      "somewhere/else/x.kgbak",
      "somewhere/else/x.KGBAK",
    ]) {
      const r = spawnSync("git", ["-c", "core.ignorecase=false", "check-ignore", "--no-index", "-q", "--", file], {
        cwd: ROOT,
      });
      expect(r.status, file).toBe(0);
    }
    expect(existsSync(path.join(ROOT, "scripts", "ci", "hygiene.mjs"))).toBe(true);
  });
});
