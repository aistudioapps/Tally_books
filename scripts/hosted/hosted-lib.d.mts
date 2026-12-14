// Type declarations for hosted-lib.mjs (used by the tests in tests/scripts and tests/db).
export declare const URL_ENV: string;
export declare const PASSPHRASE_ENV: string;
export declare const MIN_PASSPHRASE_LENGTH: number;
export declare const MAX_PASSPHRASE_LENGTH: number;
export declare const PG_IMAGE: string;
export declare const HOSTED_PREFIX: string;
export declare const KGBAK_SUFFIX: string;
export declare const MANIFEST_SUFFIX: string;
export declare const HOSTED_SCHEMAS: string[];

export declare class UsageError extends Error {
  constructor(message: string);
}

export interface Target {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  sslmode: "require" | "disable";
}

export declare function parseTargetUrl(raw: unknown, options?: { envName?: string; backupPooler?: boolean }): Target;
export declare function redactedTarget(target: Target): string;
export declare function checkConfirmHost(target: Target, confirmHost: unknown): void;
export declare function secretsOf(target: Target | undefined, rawUrl: unknown): string[];
export declare function scrub(text: unknown, secrets?: string[]): string;
export declare function tail(text: unknown, max?: number): string;
export declare function buildPgEnv(
  target: Target,
  options?: { readOnlySession?: boolean; containerHost?: string },
): Record<string, string>;
export declare function buildPgDumpDockerArgs(options: {
  image?: string;
  containerName: string;
  envNames: string[];
  snapshot: string;
  schemas?: string[];
  extraDockerArgs?: string[];
}): string[];
export declare function imageMajor(image?: string): number | undefined;
export declare function assertPassphrase(passphrase: unknown): string;

export interface KeyState {
  chars: string[];
  done: boolean;
  aborted: boolean;
}
export declare function applyKeys(state: KeyState, text: string): KeyState;
export declare function readHiddenLine(label: string, options?: { input?: unknown; output?: unknown }): Promise<string>;
export declare function getPassphrase(options?: {
  confirm?: boolean;
  env?: Record<string, string | undefined>;
  ask?: (label: string) => Promise<string>;
}): Promise<string>;

export declare function utcStamp(date?: Date): string;
export declare function hostedFileNames(date?: Date): {
  stamp: string;
  kgbak: string;
  partial: string;
  manifest: string;
};
export declare function isHostedBackupName(name: string): boolean;
export declare function manifestPathFor(kgbakPath: string): string;
export declare function moveNoOverwrite(from: string, to: string): void;
export declare function removeFile(file: string): Promise<void>;
