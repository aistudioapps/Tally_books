// Type declarations for hosted-backup.mjs (used by the end-to-end test in tests/db).
import type { Kdf } from "./kgbak.mjs";

export declare const DEFAULT_OUT_DIR: string;

export interface HostedBackupOptions {
  url: string | undefined;
  confirmHost: string | undefined;
  passphrase: string;
  outDir?: string;
  readOnlySession?: boolean;
  signal?: AbortSignal;
  /** Test seams (the local end-to-end proof); the command line cannot set them. */
  image?: string;
  containerHost?: string;
  dockerExtraArgs?: string[];
  kdf?: Kdf;
  deps?: {
    createClient?: (target: unknown) => unknown;
    spawn?: unknown;
    spawnSync?: unknown;
  };
  now?: () => Date;
  log?: (line: string) => void;
}

export declare function runHostedBackup(options: HostedBackupOptions): Promise<{
  kgbakPath: string;
  manifestPath: string;
  manifest: Record<string, unknown> & {
    tables: Record<string, { rows: number; sha256: string }>;
    dump: { sizeBytes: number; sha256: string };
    encryptedSizeBytes: number;
    encryptedSha256: string;
    notIncluded: string[];
  };
}>;

export declare function runHostedCheck(options: {
  url: string | undefined;
  confirmHost: string | undefined;
  image?: string;
  deps?: { createClient?: (target: unknown) => unknown };
  log?: (line: string) => void;
}): Promise<{ ok: boolean; problems: string[]; facts: Record<string, unknown> }>;
