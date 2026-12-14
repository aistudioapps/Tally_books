/**
 * The hosted provisioning tool, end to end, with the LOCAL stack standing in for the hosted project
 * (docs/runbooks/hosted-provision.md, docs/features/6g-hosted-provision.md). Real PostgreSQL, a real `prisma migrate deploy`,
 * a real `pg_dump` in a real container. Nothing here contacts a hosted system.
 *
 * The "hosted project" is a THROWAWAY empty database (`khata_prov_e2e_*`) created by the local admin role; the tool itself is
 * given a URL for the `postgres` role (the highest role a hosted Supabase project gives its customers). Roles are cluster-wide,
 * so the three application roles ALREADY exist (made by the local bootstrap) and the tests must not alter them: the stand-in
 * proves the database-level steps (schemas, extension, migrations, identity, verification), and the role-creation statements are
 * proved identical to scripts/db/bootstrap.mjs by the parity test in tests/scripts/hosted-provision.test.ts.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadLocalEnv, localConnection } from "../../scripts/db/lib.mjs";
import { runHostedBackup } from "../../scripts/hosted/hosted-backup.mjs";
import { UsageError } from "../../scripts/hosted/hosted-lib.mjs";
import { ProvisionFailure, runApply, runCheck, runVerify } from "../../scripts/hosted/provision.mjs";
import { runHostedDrill } from "../../scripts/hosted/restore-drill-hosted.mjs";

const DB = `khata_prov_e2e_${Date.now().toString(36)}`;
const PASSPHRASE = "a long local passphrase for provisioning";
const DOCKER_SEAM = {
  containerHost: "host.docker.internal",
  dockerExtraArgs: ["--add-host=host.docker.internal:host-gateway"],
};
const OWNER_PW = localConnection("app_owner").password;
const RUNTIME_PW = localConnection("app_runtime").password;
const ADMIN_PW = localConnection("postgres").password;

const urlFor = (user: "postgres" | "supabase_admin", password: string) =>
  `postgresql://${user}:${encodeURIComponent(password)}@127.0.0.1:${localConnection("postgres").port}/${DB}?sslmode=disable`;
const URL = urlFor("postgres", ADMIN_PW);
const common = { url: URL, confirmHost: "127.0.0.1", ownerPassword: OWNER_PW, runtimePassword: RUNTIME_PW };

async function maintenance<T>(fn: (c: pg.Client) => Promise<T>, database = "postgres"): Promise<T> {
  const c = new pg.Client({ ...localConnection("supabase_admin"), database });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}
const dbQuery = (sql: string, params: unknown[] = []) => maintenance((c) => c.query(sql, params), DB);
const dockerContainers = () =>
  spawnSync("docker", ["ps", "-a", "--filter", "name=khata-hosted-dump", "--format", "{{.Names}}"], {
    encoding: "utf8",
  })
    .stdout.split(/\r?\n/)
    .filter(Boolean);
const lines = () => {
  const out: string[] = [];
  return { out, log: (l: string) => out.push(l) };
};
let outDir = "";

beforeAll(async () => {
  await maintenance((c) => c.query(`CREATE DATABASE ${DB} OWNER postgres`));
  outDir = mkdtempSync(path.join(tmpdir(), "khata-prov-e2e-"));
});

afterAll(async () => {
  if (outDir) rmSync(outDir, { recursive: true, force: true });
  await maintenance(async (c) => {
    await c.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1", [DB]);
    await c.query(`DROP DATABASE IF EXISTS ${DB}`);
  });
});

describe("the empty project", () => {
  it("--check reports 'not provisioned' (warnings, never FAIL) and changes nothing", async () => {
    const l = lines();
    const r = await runCheck({ ...common, log: l.log });
    expect(r.ok, l.out.join("\n")).toBe(true);
    expect(r.counts.FAIL).toBe(0);
    expect(r.items.find((i) => i.name === "schema app")?.status).toBe("WARN");
    expect(l.out.join("\n")).toContain("NOT PROVISIONED");
    expect(l.out.join("\n")).not.toContain(ADMIN_PW);
    const schemas = await dbQuery("SELECT nspname FROM pg_namespace WHERE nspname IN ('app', 'app_meta')");
    expect(schemas.rows).toEqual([]);
  });

  it("a wrong --confirm-host refuses before any connection", async () => {
    let connected = false;
    await expect(
      runApply({
        ...common,
        confirmHost: "somewhere.else",
        deps: {
          createClient: () => {
            connected = true;
            throw new Error("must not connect");
          },
        },
        log: () => undefined,
      }),
    ).rejects.toBeInstanceOf(UsageError);
    expect(connected).toBe(false);
  });

  it("--apply without the second latch (no terminal, no --yes-i-confirm) refuses and changes nothing", async () => {
    await expect(runApply({ ...common, log: () => undefined })).rejects.toThrow(/Type the host at the prompt/);
    await expect(runApply({ ...common, yesConfirm: "not-the-host", log: () => undefined })).rejects.toThrow(
      /does not match the target host/,
    );
    expect((await dbQuery("SELECT 1 FROM pg_namespace WHERE nspname = 'app'")).rows).toEqual([]);
  });

  it("a role whose password does not open it is a refusal before any change", async () => {
    const l = lines();
    await expect(
      runApply({ ...common, ownerPassword: `${OWNER_PW}-wrong`, yesConfirm: "127.0.0.1", log: l.log }),
    ).rejects.toBeInstanceOf(ProvisionFailure);
    expect(l.out.join("\n")).toContain("does not open it");
    expect(l.out.join("\n")).toContain("Nothing was changed.");
    expect(l.out.join("\n")).not.toContain(`${OWNER_PW}-wrong`);
    expect((await dbQuery("SELECT 1 FROM pg_namespace WHERE nspname = 'app'")).rows).toEqual([]);
  });

  it("a schema already owned by someone else is a refusal BEFORE any migration (a tampered stand-in for a tampered role)", async () => {
    await dbQuery("CREATE SCHEMA app AUTHORIZATION postgres");
    try {
      const l = lines();
      await expect(runApply({ ...common, yesConfirm: "127.0.0.1", log: l.log })).rejects.toBeInstanceOf(
        ProvisionFailure,
      );
      expect(l.out.join("\n")).toContain("owned by another role");
      expect(l.out.join("\n")).toContain("Nothing was changed.");
      expect((await dbQuery("SELECT to_regclass('app_meta._prisma_migrations') AS t")).rows[0].t).toBeNull();
    } finally {
      await dbQuery("DROP SCHEMA app");
    }
  });
});

describe("apply, verify, apply again, identity", () => {
  let appliedMs = 0;

  it("--apply provisions the empty project: schemas, extension, every migration; a second --apply changes nothing", async () => {
    const l = lines();
    const started = Date.now();
    const r = await runApply({ ...common, yesConfirm: "127.0.0.1", log: l.log });
    appliedMs = Date.now() - started;
    expect(r.changed, l.out.join("\n")).toBe(true);
    const text = l.out.join("\n");
    expect(text).toContain("Bootstrap done");
    expect(text).toContain("Migrations applied.");
    expect(text).toContain("APPLY DONE");
    expect(text).toContain("<RUNTIME PASSWORD>");
    for (const secret of [ADMIN_PW, OWNER_PW, RUNTIME_PW]) expect(text).not.toContain(secret);
    const migs = await dbQuery(
      "SELECT count(*)::int AS n, count(*) FILTER (WHERE finished_at IS NOT NULL)::int AS done FROM app_meta._prisma_migrations",
    );
    expect(migs.rows[0].n).toBeGreaterThan(15);
    expect(migs.rows[0].done).toBe(migs.rows[0].n);

    const before = await dbQuery(
      "SELECT (SELECT count(*) FROM app_meta._prisma_migrations)::int AS m, (SELECT count(*) FROM app.audit_log)::int AS a, (SELECT identity_mode FROM app.auth_settings) AS mode",
    );
    const again = lines();
    const second = await runApply({ ...common, yesConfirm: "127.0.0.1", log: again.log });
    expect(second.changed, again.out.join("\n")).toBe(false);
    expect(again.out.join("\n")).toContain("Nothing to change");
    const after = await dbQuery(
      "SELECT (SELECT count(*) FROM app_meta._prisma_migrations)::int AS m, (SELECT count(*) FROM app.audit_log)::int AS a, (SELECT identity_mode FROM app.auth_settings) AS mode",
    );
    expect(after.rows[0]).toEqual(before.rows[0]);
    expect(after.rows[0].mode).toBe("trusted_context");
  }, 170_000);

  it("--check on the provisioned project passes with no FAIL, and reads the migration history as app_owner", async () => {
    const l = lines();
    const r = await runCheck({ ...common, log: l.log });
    expect(r.ok, l.out.join("\n")).toBe(true);
    expect(r.items.find((i) => i.name === "migration history")?.detail).toMatch(/\d+ applied, 0 pending/);
    expect(r.items.find((i) => i.name === "identity mode")?.detail).toBe("trusted_context");
  });

  it("--verify passes: roles, row-level security, history, runtime probe, and the catalog fingerprint equals the repository's", async () => {
    const l = lines();
    const started = Date.now();
    const r = await runVerify({ ...common, log: l.log });
    const ms = Date.now() - started;
    expect(r.ok, l.out.join("\n")).toBe(true);
    const by = (name: string) => r.items.find((i) => i.name === name);
    expect(by("catalog fingerprint equals the repository's")?.status).toBe("PASS");
    expect(by("row-level security enabled and forced")?.status).toBe("PASS");
    expect(by("app_runtime cannot SET ROLE app_owner")?.status).toBe("PASS");
    expect(by("app_runtime cannot create a table in app")?.status).toBe("PASS");
    expect(by("app_runtime sees no business rows without a tenant context")?.status).toBe("PASS");
    expect(by("identity mode (behaviour probe)")?.detail).toBe("trusted_context");
    expect(by("app_runtime role timeouts")?.status).toBe("PASS");
    for (const secret of [ADMIN_PW, OWNER_PW, RUNTIME_PW]) expect(l.out.join("\n")).not.toContain(secret);
    console.log(
      `hosted-provision e2e: apply ${(appliedMs / 1000).toFixed(1)}s, verify ${(ms / 1000).toFixed(1)}s (reference built on the local stack included); ` +
        `${r.counts.PASS} PASS, ${r.counts.WARN} WARN, ${r.counts.FAIL} FAIL\n${l.out.join("\n")}`,
    );
  }, 170_000);

  it("identity: verified_hs256 needs the key; the same key again changes nothing; the default never downgrades; an explicit request switches back", async () => {
    const secret = loadLocalEnv().GOTRUE_JWT_SECRET as string;
    const mode = async () =>
      (await dbQuery("SELECT identity_mode FROM app.auth_settings")).rows[0].identity_mode as string;
    const audits = async () => (await dbQuery("SELECT count(*)::int AS n FROM app.audit_log")).rows[0].n as number;

    await expect(
      runApply({ ...common, identity: "verified_hs256", yesConfirm: "127.0.0.1", log: () => undefined }),
    ).rejects.toThrow(/KHATA_HOSTED_JWT_SECRET/);
    const set = lines();
    await runApply({ ...common, identity: "verified_hs256", jwtSecret: secret, yesConfirm: "127.0.0.1", log: set.log });
    expect(await mode()).toBe("verified_hs256");
    expect(set.out.join("\n")).not.toContain(secret);

    const n = await audits();
    const same = lines();
    expect(
      (
        await runApply({
          ...common,
          identity: "verified_hs256",
          jwtSecret: secret,
          yesConfirm: "127.0.0.1",
          log: same.log,
        })
      ).changed,
    ).toBe(false);
    expect(await audits()).toBe(n);

    const def = lines();
    expect((await runApply({ ...common, yesConfirm: "127.0.0.1", log: def.log })).changed).toBe(false);
    expect(def.out.join("\n")).toContain("left in verified_hs256");
    expect(await mode()).toBe("verified_hs256");

    const probe = await runVerify({ ...common, log: () => undefined });
    expect(probe.items.find((i) => i.name === "identity mode (behaviour probe)")?.detail).toBe("verified_hs256");

    await runApply({ ...common, identity: "trusted_context", yesConfirm: "127.0.0.1", log: () => undefined });
    expect(await mode()).toBe("trusted_context");
  }, 170_000);
});

describe("a history the tool must not build on", () => {
  const refuse = async (kind: string, text: RegExp) => {
    const l = lines();
    await expect(runApply({ ...common, yesConfirm: "127.0.0.1", log: l.log })).rejects.toBeInstanceOf(ProvisionFailure);
    const out = l.out.join("\n");
    expect(out, kind).toMatch(text);
    expect(out).toContain("Nothing was changed.");
    return out;
  };
  const first = async () =>
    (
      await dbQuery(
        "SELECT migration_name AS n, checksum FROM app_meta._prisma_migrations ORDER BY migration_name LIMIT 1",
      )
    ).rows[0] as {
      n: string;
      checksum: string;
    };

  it("a FAILED row: refuses, names the exact prisma command, and runs nothing", async () => {
    const m = await first();
    await dbQuery("UPDATE app_meta._prisma_migrations SET finished_at = NULL WHERE migration_name = $1", [m.n]);
    try {
      const out = await refuse("failed", /FAILED earlier/);
      expect(out).toContain(`pnpm exec prisma migrate resolve --rolled-back ${m.n}`);
    } finally {
      await dbQuery("UPDATE app_meta._prisma_migrations SET finished_at = now() WHERE migration_name = $1", [m.n]);
    }
  });

  it("a ROLLED-BACK row, a CHANGED checksum and a migration this checkout does not have are each refused", async () => {
    const m = await first();
    await dbQuery(
      "UPDATE app_meta._prisma_migrations SET finished_at = NULL, rolled_back_at = now() WHERE migration_name = $1",
      [m.n],
    );
    try {
      await refuse("rolled back", /marked as rolled back/);
    } finally {
      await dbQuery(
        "UPDATE app_meta._prisma_migrations SET finished_at = now(), rolled_back_at = NULL WHERE migration_name = $1",
        [m.n],
      );
    }
    await dbQuery("UPDATE app_meta._prisma_migrations SET checksum = $2 WHERE migration_name = $1", [
      m.n,
      "0".repeat(64),
    ]);
    try {
      await refuse("checksum", /checksum changed/);
    } finally {
      await dbQuery("UPDATE app_meta._prisma_migrations SET checksum = $2 WHERE migration_name = $1", [
        m.n,
        m.checksum,
      ]);
    }
    await dbQuery("UPDATE app_meta._prisma_migrations SET migration_name = $1 WHERE migration_name = $2", [
      `29991231000000_from_the_future`,
      m.n,
    ]);
    try {
      await refuse("unknown", /does not have/);
    } finally {
      await dbQuery("UPDATE app_meta._prisma_migrations SET migration_name = $2 WHERE migration_name = $1", [
        `29991231000000_from_the_future`,
        m.n,
      ]);
    }
    const r = await runVerify({ ...common, log: () => undefined });
    expect(r.ok).toBe(true); // everything restored: the history is clean again
  }, 170_000);

  it("a migrate step that fails leaves the failure text and the guidance, and says what exists (stub for the migrate step)", async () => {
    const last = (await dbQuery("SELECT * FROM app_meta._prisma_migrations ORDER BY migration_name DESC LIMIT 1"))
      .rows[0] as Record<string, unknown>;
    await dbQuery("DELETE FROM app_meta._prisma_migrations WHERE migration_name = $1", [last.migration_name]);
    try {
      const l = lines();
      await expect(
        runApply({
          ...common,
          yesConfirm: "127.0.0.1",
          log: l.log,
          deps: { runMigrate: async () => ({ ok: false, output: `stub: migration failed for ${ADMIN_PW}` }) },
        }),
      ).rejects.toBeInstanceOf(ProvisionFailure);
      const out = l.out.join("\n");
      expect(out).toContain("MIGRATION STOPPED");
      expect(out).toContain("Run --check to see where it stands");
      expect(out).toContain("stub: migration failed");
      expect(out).not.toContain(ADMIN_PW);
    } finally {
      await dbQuery(
        "INSERT INTO app_meta._prisma_migrations (id, checksum, finished_at, migration_name, logs, rolled_back_at, started_at, applied_steps_count) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        [
          last.id,
          last.checksum,
          last.finished_at,
          last.migration_name,
          last.logs,
          last.rolled_back_at,
          last.started_at,
          last.applied_steps_count,
        ],
      );
    }
    const r = await runVerify({ ...common, log: () => undefined });
    expect(r.ok).toBe(true);
  }, 170_000);
});

describe("the backup tool runs on a project this tool provisioned (the two tools join up)", () => {
  it("db:backup:hosted takes the dump of the provisioned database and the restore drill passes", async () => {
    // The stand-in's `postgres` cannot read rows (as on the real platform, where the dump role needs BYPASSRLS), so the
    // local superuser stands in for the dumping role, exactly as in tests/db/hosted-backup.test.ts.
    const dumpUrl = urlFor("supabase_admin", localConnection("supabase_admin").password);
    const started = Date.now();
    const backup = await runHostedBackup({
      url: dumpUrl,
      confirmHost: "127.0.0.1",
      passphrase: PASSPHRASE,
      outDir,
      ...DOCKER_SEAM,
      log: () => undefined,
    });
    const backupMs = Date.now() - started;
    expect(Object.keys(backup.manifest.tables)).toContain("app.audit_log");
    expect((backup.manifest.migrations as unknown[]).length).toBeGreaterThan(15);
    const printed: string[] = [];
    const drillStarted = Date.now();
    const drill = await runHostedDrill({
      kgbakPath: backup.kgbakPath,
      passphrase: PASSPHRASE,
      tempDir: outDir,
      log: (l) => printed.push(l),
    });
    expect(drill.counts.FAIL, printed.join("\n")).toBe(0);
    expect(drill.ok).toBe(true);
    expect(dockerContainers()).toEqual([]);
    console.log(
      `hosted-provision + backup: backup ${(backupMs / 1000).toFixed(1)}s, drill ${((Date.now() - drillStarted) / 1000).toFixed(1)}s; ` +
        `${drill.counts.PASS} PASS, ${drill.counts.WARN} WARN, ${drill.counts.FAIL} FAIL`,
    );
  }, 170_000);
});
