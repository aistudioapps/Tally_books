// Type declarations for provision-lib.mjs (used by the tests in tests/scripts and tests/db).
import type { Target } from "./hosted-lib.mjs";
export { UsageError, redactedTarget } from "./hosted-lib.mjs";
export type { Target };

export declare const ADMIN_URL_ENV: string;
export declare const OWNER_PASSWORD_ENV: string;
export declare const RUNTIME_PASSWORD_ENV: string;
export declare const JWT_SECRET_ENV: string;
export declare const MIN_ROLE_PASSWORD_LENGTH: number;
export declare const IDENTITY_MODES: string[];
export declare const MODES: string[];
export declare const SCHEMAS: string[];
export declare const API_ROLES: string[];
export declare const DANGEROUS_EXTENSIONS: string[];
export declare const USAGE: string;
export declare const APP_ROLE_ATTRS: string;
export declare const DEFINER_ROLE_ATTRS: string;
export declare const RUNTIME_SETTINGS: [string, string, string][];
export declare const TLS_NOTE: string;

export interface ProvisionArgs {
  mode: "check" | "apply" | "verify" | undefined;
  confirmHost: string | undefined;
  yesConfirm: string | undefined;
  identity: string | undefined;
  caFile: string | undefined;
  help: boolean;
}
export declare function parseProvisionArgs(argv: string[]): ProvisionArgs;
export declare function parseAdminUrl(raw: unknown): Target;
export declare function adminRoleName(user: string): string;
export declare function projectRefOf(user: string): string;
export declare function userFor(admin: Target, role: string): string;
export declare function targetFor(admin: Target, role: string, password: string): Target;
export declare function assertRolePasswords(p: { owner: unknown; runtime: unknown; adminPassword: string }): void;
export declare function assertJwtSecret(secret: unknown): void;
export declare function extraSecrets(p?: {
  ownerPassword?: string;
  runtimePassword?: string;
  jwtSecret?: string;
}): string[];
export declare function checkSecondLatch(typed: unknown, host: string): void;

export interface RoleRow {
  rolcanlogin: boolean;
  rolsuper: boolean;
  rolcreatedb: boolean;
  rolcreaterole: boolean;
  rolreplication: boolean;
  rolbypassrls: boolean;
  rolinherit: boolean;
  rolconfig?: string[] | null;
}
export declare function roleProblems(name: string, row: RoleRow): string[];
export interface BootstrapFacts {
  roles: Record<string, RoleRow | null>;
  passwordOk: Record<string, boolean | null>;
  definerGrant: boolean;
  btreeGistSchema: string | null;
  schemas: Record<string, { owner: string; publicAcl: boolean; runtimeUsage: boolean } | null>;
}
export interface Plan {
  refusals: string[];
  steps: { id: string; label: string; todo: boolean; sql?: string }[];
  todo: { id: string; label: string; todo: boolean }[];
}
export declare function planBootstrap(facts: BootstrapFacts): Plan;
export declare function runBootstrapSteps(
  client: { query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> },
  plan: Plan,
  passwords: { ownerPassword: string; runtimePassword: string },
): Promise<void>;

export interface Migration {
  name: string;
  checksum: string;
}
export interface HistoryRow {
  name: string;
  checksum: string;
  finished: boolean;
  rolled_back: boolean;
}
export declare function listRepoMigrations(dir: string): Migration[];
export declare function evaluateMigrationState(
  rows: HistoryRow[],
  repo: Migration[],
): { problems: { kind: string; name: string; text: string }[]; applied: number; pending: string[] };
export declare function failedMigrationGuidance(name: string): string[];
export declare function computePads(secret: string): { ipad: Buffer; opad: Buffer };
export declare function decideIdentity(p: {
  current: string | null;
  requested?: string;
  explicit?: boolean;
  sameKey?: boolean;
}): { action: "none" | "set"; mode: string | null; note: string };

export interface ReportItem {
  status: "PASS" | "WARN" | "FAIL";
  name: string;
  detail: string;
}
export declare function evaluateFacts(facts: Record<string, unknown>, options?: { strict?: boolean }): ReportItem[];
export declare function countStatuses(items: { status: string }[]): { PASS: number; WARN: number; FAIL: number };
export declare function formatItem(i: { status: string; name: string; detail?: string }): string;
