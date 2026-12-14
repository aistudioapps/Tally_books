/**
 * A frozen copy of the CODE under test, so a measurement run does not depend on what other people are editing at that
 * moment. `git archive` reads the committed objects only (it changes no git state): the snapshot holds `src/`, `prisma/`
 * (schema and every committed migration), `prisma.config.ts` and `tests/support` of one commit (default HEAD). Only the
 * generated Prisma client (`src/generated`, never committed) is copied from the working tree.
 *
 * It lives in the operating system's temporary folder, NOT in the repository: inside the repository it would be linted,
 * type-checked and formatted by everybody else's `pnpm lint` / `pnpm typecheck`. Dependencies are resolved through a
 * directory junction `node_modules` -> the repository's own node_modules; `removeSnapshot` deletes the junction itself
 * first (never its target).
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, rmdirSync, symlinkSync, unlinkSync, lstatSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT } from "./lib.mjs";

function git(args) {
  const r = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${String(r.stderr).trim().slice(0, 200)}`);
  return r.stdout.trim();
}

const SNAPSHOT_DIR = path.join(os.tmpdir(), "khata-perf-snapshot");

/** Deletes the snapshot folder. The `node_modules` junction is removed as a link first, so the repository's own node_modules is never touched. */
export function removeSnapshot(dir = SNAPSHOT_DIR) {
  const link = path.join(dir, "node_modules");
  if (existsSync(link)) {
    try {
      if (lstatSync(link).isSymbolicLink()) {
        try {
          unlinkSync(link);
        } catch {
          rmdirSync(link); // a Windows junction is removed like an empty directory
        }
      }
    } catch {
      /* fall through: the check below refuses to recurse into a link that is still there */
    }
    if (existsSync(link) && lstatSync(link).isSymbolicLink())
      throw new Error("Could not remove the node_modules link of the snapshot; delete " + dir + " by hand.");
  }
  rmSync(dir, { recursive: true, force: true });
  if (!existsSync(path.join(ROOT, "node_modules")))
    throw new Error("The repository's node_modules is missing after removing the snapshot (unexpected).");
}

/** Returns { dir, commit, dirtyFiles } and (re)creates the snapshot folder in the OS temp folder. */
export function makeSnapshot(ref = "HEAD") {
  const commit = git(["rev-parse", ref]);
  const dir = SNAPSHOT_DIR;
  removeSnapshot(dir);
  mkdirSync(dir, { recursive: true });
  const outDir = os.tmpdir();
  const tarFile = path.join(outDir, "khata-perf-snapshot.tar");
  git([
    "archive",
    "--format=tar",
    "-o",
    tarFile,
    ref,
    "src",
    "prisma",
    "prisma.config.ts",
    "tsconfig.json",
    "tests/support",
  ]);
  // Relative paths and cwd = outDir: GNU tar reads "D:\..." as a remote host ("D:" + path); this works with every tar flavour.
  const x = spawnSync("tar", ["-xf", "khata-perf-snapshot.tar", "-C", "khata-perf-snapshot"], {
    cwd: outDir,
    encoding: "utf8",
  });
  rmSync(tarFile, { force: true });
  if (x.status !== 0) throw new Error(`tar failed: ${String(x.stderr).trim().slice(0, 200)}`);
  const generated = path.join(ROOT, "src", "generated");
  if (!existsSync(generated))
    throw new Error("src/generated is missing: run `pnpm db:generate` once (the generated Prisma client)");
  cpSync(generated, path.join(dir, "src", "generated"), { recursive: true });
  symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"), "junction");
  // Informational: files of the working tree that differ from the commit (not part of the snapshot).
  // (not through git(): its trim() would eat the leading space of the first status line)
  const dirty = String(
    spawnSync("git", ["status", "--porcelain", "--", "src", "prisma"], { cwd: ROOT, encoding: "utf8" }).stdout,
  )
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => l.slice(3));
  return { dir, commit, dirtyFiles: dirty };
}
