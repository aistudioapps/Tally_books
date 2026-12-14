// Type declarations for restore-drill-hosted.mjs (used by the end-to-end test in tests/db).
export declare function cleanupTempFilesSync(): void;
export declare function runHostedDrill(options: {
  kgbakPath: string;
  passphrase: string;
  tempDir?: string;
  log?: (line: string) => void;
  migrationsDir?: string;
}): Promise<{
  ok: boolean;
  counts: { PASS: number; WARN: number; FAIL: number };
  results: { status: "PASS" | "WARN" | "FAIL"; name: string; detail: string }[];
  reason: string | undefined;
}>;
