// Type declarations for lib.mjs (used by the performance harness in tests/perf).
import type pg from "pg";

export declare const ROOT: string;
export declare const PERF_DIR: string;
export declare const DEFAULT_OUT_DIR: string;
export declare function scratchName(): string;
export declare function connectScratch(
  role: "postgres" | "supabase_admin" | "app_owner" | "app_runtime",
  application?: string,
): Promise<pg.Client>;
export declare function connectMaintenance(): Promise<pg.Client>;
export declare function createScratch(options?: { replace?: boolean }): Promise<void>;
export declare function dropScratch(): Promise<boolean>;
export declare function mintToken(sub: string, ttlSeconds?: number): string;
export declare function scratchEnv(): NodeJS.ProcessEnv;
export declare function sleep(ms: number): Promise<void>;
export declare function fmtMs(ms: number): string;
