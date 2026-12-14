/**
 * `--no-index`: judge the pattern itself, not whether the file happens to be tracked already (check-ignore skips
 * tracked files, which once hid a rule that would have ignored a NEW `.env.example` on Linux).
 *
 * Linux checkouts match .gitignore patterns case-SENSITIVELY, Windows/macOS ones case-insensitively. These tests
 * force the case-sensitive behaviour (`core.ignorecase=false`) so the mistake a Windows developer cannot see
 * (`.ENV` ignored here, tracked on the CI server) fails on every platform.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
function ignored(file: string): boolean {
  const r = spawnSync("git", ["-c", "core.ignorecase=false", "check-ignore", "--no-index", "-q", "--", file], {
    cwd: root,
  });
  return r.status === 0;
}

describe(".gitignore on a case-SENSITIVE filesystem (Linux CI, servers)", () => {
  it.each([
    ".env",
    ".ENV",
    ".Env",
    ".env.local",
    ".ENV.local",
    ".Env.Production",
    "infra/local/.ENV",
    "apps/web/.ENV.production",
    "prod.ENV",
    "config.Env",
    "server.PEM",
    "server.Key",
    "cert.P12",
    "bundle.PFX",
    "keystore.JKS",
    "ID_RSA",
    "Id_Ed25519",
    "Credentials.JSON",
    "Service-Account-prod.json",
    "my-Secret-config.json",
    ".NETRC",
    "customer.SQLITE",
    "customer.DB",
    "prod.DUMP",
    "nightly.BAK",
    "khata-grid-hosted-20261209T000000Z.kgbak",
    "copy.KGBAK",
    "ledger.XLSX",
    "ledger.Xls",
    "clients.CSV",
  ])("ignores %s", (file) => {
    expect(ignored(file), file).toBe(true);
  });

  it.each([
    ".env.example",
    "infra/local/.env.example",
    "tests/fixtures/ledger/sample.csv",
    "tests/fixtures/ledger/sample.xlsx",
    "supabase/.env.example",
  ])("still allows the committed template / fixture %s", (file) => {
    expect(ignored(file), file).toBe(false);
  });
});
