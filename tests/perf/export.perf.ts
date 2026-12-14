/**
 * Whole-company export measurement (workstream M). NOT part of `pnpm test` (the name does not end in `.test.ts`); it is run by
 * `node scripts/perf/export-bench.mjs` through `scripts/perf/vitest.perf.config.ts`, against a SCRATCH database only.
 *
 * It calls the real `exportCompany` as a verified Owner (real-shaped signed token, the application's own Prisma boundary,
 * role `app_runtime`, the same transaction options) with query logging on, and for each company records the wall-clock time of
 * every run, every SQL statement with its duration, the memory growth, and the SHA-256 of every file in the ZIP (from the
 * manifest), so that two code versions can be compared byte for byte on the same data.
 * Environment (set by export-bench.mjs): KHATA_DB_NAME, PERF_TARGETS (JSON file), PERF_OUT (result file), PERF_RUNS,
 * PERF_ONLY (comma separated labels), PERF_TAG (a name for this measurement, "before" or "after").
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { PrismaPg } from "@prisma/adapter-pg";
import { expect, it } from "vitest";
import { issueVerifiedUser } from "@/lib/auth/verified-user.server";
import { disconnectPrismaForTests } from "@/lib/db/client.server";
import { resetServerEnvForTests } from "@/lib/env.server";
import { PrismaClient } from "@/generated/prisma/client";
import { exportCompany } from "@/modules/company-export";
import { localUrl } from "../../scripts/db/lib.mjs";
import { mintToken, scratchName } from "../../scripts/perf/lib.mjs";

interface Target {
  label: string;
  companyId: string;
  ownerId: string;
  lines: number;
  auditRows: number;
}

interface Captured {
  query: string;
  durationMs: number | null;
}

const RUNS = Number.parseInt(process.env.PERF_RUNS ?? "3", 10);
const only = (process.env.PERF_ONLY ?? "").split(",").filter(Boolean);
const events: Captured[] = [];

const now = (): number => performance.now();
const mb = (bytes: number): number => Math.round((bytes / 1024 / 1024) * 10) / 10;

/** Reads the stored (uncompressed) ZIP the application writes: file name -> bytes. */
function readStoredZip(parts: Uint8Array[]): Map<string, Buffer> {
  const buf = Buffer.concat(parts);
  const files = new Map<string, Buffer>();
  let at = 0;
  while (at + 30 <= buf.length && buf.readUInt32LE(at) === 0x04034b50) {
    const size = buf.readUInt32LE(at + 18);
    const nameLength = buf.readUInt16LE(at + 26);
    const extraLength = buf.readUInt16LE(at + 28);
    const name = buf.subarray(at + 30, at + 30 + nameLength).toString("utf8");
    const start = at + 30 + nameLength + extraLength;
    files.set(name, buf.subarray(start, start + size));
    at = start + size;
  }
  return files;
}

/**
 * SHA-256 of every CSV file, so two code versions can be compared byte for byte on the same data. Two kinds of lines are taken
 * out first, because every run of the export adds them to the audit trail by design: the audit file's own export events
 * (and, in the manifest, the row and byte counts that follow from them), so `audit_log.csv` is compared without them.
 */
function fileHashes(files: Map<string, Buffer>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, bytes] of files) {
    if (name === "README.txt" || name === "manifest.json") continue;
    const text =
      name === "audit_log.csv"
        ? bytes
            .toString("utf8")
            .split("\r\n")
            .filter((line) => !line.includes("Exported a copy of the company"))
            .join("\r\n")
        : bytes;
    out[name] = createHash("sha256").update(text).digest("hex");
  }
  return out;
}

it(
  "measures the whole-company export against the scratch database",
  async () => {
    const targets = JSON.parse(readFileSync(process.env.PERF_TARGETS ?? "", "utf8")) as Target[];
    const outFile = process.env.PERF_OUT ?? "";
    const url = localUrl("app_runtime");
    expect(new URL(url).pathname).toBe(`/${scratchName()}`);
    expect(process.env.KHATA_DB_NAME).toBe(scratchName());

    process.env.DATABASE_URL = url;
    process.env.AUTH_API_URL = "http://127.0.0.1:54321";
    (process.env as Record<string, string>).NODE_ENV = "test";
    resetServerEnvForTests();
    const adapter = new PrismaPg(
      { connectionString: url, max: 10, idleTimeoutMillis: 30_000 },
      {
        statementNameGenerator: (q: { sql: string }) => {
          events.push({ query: q.sql, durationMs: null });
          return undefined as unknown as string;
        },
      },
    );
    const prisma = new PrismaClient({ adapter, log: [{ emit: "event", level: "query" }] });
    prisma.$on("query", (e) => {
      for (let i = events.length - 1; i >= 0; i--) {
        const x = events[i];
        if (x && x.durationMs === null && x.query === e.query) {
          x.durationMs = Number(e.duration);
          break;
        }
      }
    });
    (globalThis as unknown as { __khataPrisma?: unknown }).__khataPrisma = prisma;

    const results: unknown[] = [];
    try {
      for (const t of targets) {
        if (only.length > 0 && !only.includes(t.label)) continue;
        const user = issueVerifiedUser({
          id: t.ownerId,
          email: `owner-${t.label.toLowerCase()}@example.test`,
          emailConfirmed: true,
          accessToken: mintToken(t.ownerId, 6 * 3600),
        });
        const runs: {
          wallMs: number;
          statements: { sql: string; ms: number | null }[];
          outcome: string;
          bytes: number;
          rssMb: number;
          hashes: Record<string, string>;
        }[] = [];
        for (let i = 0; i < RUNS; i++) {
          const from = events.length;
          const rssBefore = process.memoryUsage().rss;
          let peak = rssBefore;
          const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 50);
          const t0 = now();
          let outcome = "ready";
          let bytes = 0;
          let hashes: Record<string, string> = {};
          let ready: Uint8Array[] | null = null;
          try {
            const r = await exportCompany(user, t.companyId);
            outcome = r === null ? "null" : r.kind;
            if (r?.kind === "ready") {
              bytes = r.size;
              ready = r.parts;
            }
          } catch (error) {
            outcome = `ERROR ${String((error as Error).message ?? error)
              .replace(/\s+/g, " ")
              .slice(0, 140)}`;
          }
          // the wall time ends HERE: hashing the result for the byte-for-byte comparison is the harness's own work, not the export's
          const wallMs = now() - t0;
          clearInterval(sampler);
          if (ready) hashes = fileHashes(readStoredZip(ready));
          runs.push({
            wallMs,
            statements: events.slice(from).map((e) => ({ sql: e.query.replace(/\s+/g, " ").trim(), ms: e.durationMs })),
            outcome,
            bytes,
            rssMb: mb(peak - rssBefore),
            hashes,
          });
          console.log(
            `${t.label.padEnd(6)} run ${i + 1}: ${(wallMs / 1000).toFixed(2)} s  ${outcome}  statements ${events.length - from}  rss +${mb(peak - rssBefore)} MB`,
          );
        }
        results.push({ target: t, tag: process.env.PERF_TAG ?? "", runs });
        writeFileSync(outFile, JSON.stringify({ database: scratchName(), results }, null, 1));
      }
    } finally {
      await disconnectPrismaForTests();
    }
    expect(results.length).toBeGreaterThan(0);
  },
  6 * 3600 * 1000,
);
