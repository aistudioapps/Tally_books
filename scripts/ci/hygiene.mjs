#!/usr/bin/env node
/**
 * Repository hygiene gate (queue item Q6). Looks only at the NAMES of tracked files (`git ls-files`), so it is
 * fast and safe to run anywhere. It fails when the repository contains something that must never be committed
 * or that breaks on a different operating system:
 *
 *  - secret-shaped files, matched CASE-INSENSITIVELY (`.ENV`, `KEY.PEM`, `Credentials.JSON`): a Linux checkout is
 *    case-sensitive, so a `.gitignore` written for Windows silently fails there;
 *  - database dumps / local databases / spreadsheets (customer or financial data);
 *  - build output, installed dependencies and generated code that is regenerated, never tracked;
 *  - two tracked paths that differ only by case (they collide on Windows and macOS checkouts).
 *
 * Gitleaks (content scan) is a separate step; this is the cheap name-based backstop in front of it.
 * Usage: node scripts/ci/hygiene.mjs
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ALLOWED_TEMPLATES = /(^|\/)\.env\.example$/; // exact, lower-case: the only .env* file that may be committed

/** @type {{ id: string, test: (file: string) => boolean, why: string }[]} */
export const RULES = [
  {
    id: "env-file",
    test: (f) => /(^|\/)\.env(\..*)?$/i.test(f) && !ALLOWED_TEMPLATES.test(f),
    why: "environment file (only `.env.example` templates with placeholders may be committed)",
  },
  { id: "env-suffix", test: (f) => /\.env$/i.test(f), why: "file ending in .env" },
  {
    id: "key-or-certificate",
    test: (f) => /\.(pem|key|p12|pfx|crt|cer|der|jks|keystore|age|gpg|secrets)$/i.test(f),
    why: "private key / certificate / keystore / secrets file",
  },
  {
    id: "ssh-or-credential-file",
    test: (f) =>
      /(^|\/)(id_rsa|id_ed25519|id_ecdsa)/i.test(f) ||
      /(^|\/)(credentials|service-account)[^/]*\.json$/i.test(f) ||
      /(^|\/)[^/]*secret[^/]*\.json$/i.test(f) ||
      /(^|\/)\.netrc$/i.test(f),
    why: "credential file",
  },
  {
    id: "database-or-dump",
    test: (f) => /\.(sqlite3?|db|db-journal|dump|backup|bak|pgdump|kgbak)$/i.test(f) || /\.sql\.(gz|zst)$/i.test(f),
    why: "database file, dump or backup (may contain customer/financial data)",
  },
  {
    id: "spreadsheet-outside-fixtures",
    test: (f) => /\.(xlsx|xls|xlsm|csv)$/i.test(f) && !/^tests\/fixtures\//.test(f),
    why: "spreadsheet outside tests/fixtures (spreadsheets are import/export only, never data in the repo)",
  },
  {
    id: "generated-or-installed",
    test: (f) => /^(node_modules|\.next|src\/generated|\.vitest)\//.test(f) || /(^|\/)\.pnpm-store\//.test(f),
    why: "build output, installed dependency or generated code (regenerated, never tracked)",
  },
  {
    id: "local-secrets-dir",
    test: (f) => /(^|\/)(\.secrets|data-private)\//i.test(f),
    why: "local secrets / private data directory",
  },
];

/**
 * @param {string[]} files tracked paths (forward slashes)
 * @returns {{ file: string, rule: string, why: string }[]}
 */
export function findProblems(files) {
  const problems = [];
  for (const file of files) {
    for (const rule of RULES) {
      if (rule.test(file)) problems.push({ file, rule: rule.id, why: rule.why });
    }
  }
  const byLower = new Map();
  for (const file of files) {
    const key = file.toLowerCase();
    const other = byLower.get(key);
    if (other !== undefined && other !== file) {
      problems.push({
        file,
        rule: "case-collision",
        why: `differs only by case from \`${other}\` (collides on Windows/macOS checkouts)`,
      });
    }
    byLower.set(key, file);
  }
  return problems;
}

/** Files whose BYTES matter: a CR in a migration changes Prisma's checksum between OSes; a CR in a hook breaks its shebang. */
const LF_ONLY = /^(prisma\/migrations\/.*\.sql|\.githooks\/.+|\.github\/workflows\/.+\.ya?ml)$/;

/**
 * @param {string[]} files tracked paths
 * @param {(file: string) => Buffer} read
 * @returns {{ file: string, rule: string, why: string }[]}
 */
export function findLineEndingProblems(files, read = (f) => readFileSync(f)) {
  const problems = [];
  for (const file of files) {
    if (!LF_ONLY.test(file)) continue;
    let bytes;
    try {
      bytes = read(file);
    } catch {
      continue; // deleted in the working tree but still in the index
    }
    if (bytes.includes(13)) {
      problems.push({
        file,
        rule: "crlf",
        why: "contains CR characters; this file must use LF line endings (migration checksum / hook shebang / workflow)",
      });
    }
  }
  return problems;
}

function trackedFiles() {
  const out = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return out.split("\0").filter(Boolean);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = trackedFiles();
  const problems = [...findProblems(files), ...findLineEndingProblems(files)];
  if (problems.length > 0) {
    console.error(`hygiene: ${problems.length} problem(s) in the ${files.length} tracked files:`);
    for (const p of problems) console.error(`  ${p.file}  [${p.rule}] ${p.why}`);
    process.exit(1);
  }
  console.log(
    `hygiene: OK - ${files.length} tracked files, no secret-shaped, data, generated or case-colliding paths.`,
  );
}
