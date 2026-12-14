// Type declarations for provision.mjs (used by tests/db/hosted-provision.test.ts).
import type { ReportItem } from "./provision-lib.mjs";

export declare const MIGRATIONS_DIR: string;
export declare class ProvisionFailure extends Error {}

interface Common {
  url: string | undefined;
  confirmHost: string | undefined;
  ownerPassword?: string;
  runtimePassword?: string;
  caFile?: string;
  deps?: Record<string, unknown>;
  log?: (line: string) => void;
  migrationsDir?: string;
}
export interface RunResult {
  ok: boolean;
  items: ReportItem[];
  counts: { PASS: number; WARN: number; FAIL: number };
  facts?: Record<string, unknown>;
}
export declare function runCheck(options: Common): Promise<RunResult>;
export declare function runVerify(options: Common): Promise<RunResult>;
export declare function runApply(
  options: Common & {
    yesConfirm?: string;
    askConfirm?: (host: string) => Promise<string>;
    identity?: string;
    jwtSecret?: string;
  },
): Promise<{ changed: boolean }>;
export declare function probeRuntime(client: unknown): Promise<ReportItem[]>;
export declare function readAdminFacts(client: unknown): Promise<Record<string, unknown>>;
export declare function readOwnerFacts(
  client: unknown,
  options?: { secret?: string },
): Promise<Record<string, unknown>>;
export declare function inspectionSections(): Map<number, string>;
