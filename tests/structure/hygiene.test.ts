import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findLineEndingProblems, findProblems } from "../../scripts/ci/hygiene.mjs";

const rules = (files: string[]) => findProblems(files).map((p) => `${p.file}:${p.rule}`);

describe("repository hygiene (case-insensitive, name-based)", () => {
  it("passes the real repository", () => {
    const r = spawnSync(process.execPath, [path.resolve(__dirname, "../../scripts/ci/hygiene.mjs")], {
      cwd: path.resolve(__dirname, "../.."),
      encoding: "utf8",
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("hygiene: OK");
  });

  it.each([
    ".env",
    ".ENV",
    ".Env.local",
    ".env.production",
    "infra/local/.env",
    "infra/local/.ENV",
    "prod.ENV",
    "config.env",
    "KEY.PEM",
    "certs/server.key",
    "id_rsa",
    "keys/ID_RSA.pub",
    "Credentials.JSON",
    "gcp/service-account-prod.json",
    "my-secret-config.json",
    ".netrc",
    "backup.BAK",
    "prod.dump",
    "data/books.sqlite3",
    "dump.sql.gz",
    "khata-grid-hosted-20261209T000000Z.kgbak",
    "backups/hosted/copy.KGBAK",
    "exports/ledger.XLSX",
    "report.csv",
    "node_modules/x/index.js",
    ".next/server/app.js",
    "src/generated/prisma/client.ts",
    ".secrets/token",
    "data-private/clients.txt",
  ])("flags %s", (file) => {
    expect(findProblems([file]).length, file).toBeGreaterThan(0);
  });

  it.each([
    ".env.example",
    "infra/local/.env.example",
    "tests/fixtures/ledger/sample.csv",
    "tests/fixtures/ledger/sample.XLSX",
    "prisma/migrations/20261127000000_baseline_app_schema/migration.sql",
    "src/lib/env/schema.ts",
    "docs/runbooks/migrations.md",
    "pnpm-lock.yaml",
    "src/lib/security-headers.ts",
  ])("allows %s", (file) => {
    expect(findProblems([file])).toEqual([]);
  });

  it("flags two tracked paths that differ only by case (they collide on Windows/macOS)", () => {
    expect(rules(["src/Lib/a.ts", "src/lib/a.ts"])).toEqual(["src/lib/a.ts:case-collision"]);
    expect(rules(["README.md", "readme.md", "Readme.md"]).filter((r) => r.endsWith("case-collision"))).toHaveLength(2);
  });

  it("does not flag identical duplicates or distinct names", () => {
    expect(rules(["a.ts", "b.ts", "A_other.ts"])).toEqual([]);
  });
});

describe("line endings that must be LF", () => {
  const read = (map: Record<string, string>) => (f: string) => Buffer.from(map[f] ?? "");
  const CRLF = "a\r\nb\r\n";
  const LF = "a\nb\n";

  it("flags a CRLF migration, hook or workflow (checksum / shebang / YAML)", () => {
    const files = ["prisma/migrations/1_x/migration.sql", ".githooks/pre-commit", ".github/workflows/ci.yml"];
    const bad = findLineEndingProblems(files, read(Object.fromEntries(files.map((f) => [f, CRLF])))).map((p) => p.file);
    expect(bad).toEqual(files);
  });

  it("accepts LF, and ignores files where line endings do not matter", () => {
    const sql = "prisma/migrations/1_x/migration.sql";
    expect(findLineEndingProblems([sql], read({ [sql]: LF }))).toEqual([]);
    expect(findLineEndingProblems(["README.md"], read({ "README.md": CRLF }))).toEqual([]);
  });
});
