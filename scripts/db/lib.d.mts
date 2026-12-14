// Type declarations for lib.mjs (used by the database tests in tests/db).
export declare const ROOT: string;
export declare const LOCAL_DIR: string;
export declare const ENV_FILE: string;
export declare const COMPOSE_FILE: string;
export declare const DB_HOST: string;
export declare const DB_PORT: number;
export declare const AUTH_URL: string;
export declare const AUTH_SIGNUP_URL: string;
export declare const MAILSINK_URL: string;
export declare const MAILSINK_SMTP_PORT: number;
export declare const DB_NAME: string;
export declare function dbName(): string;
export declare function ensureLocalEnv(): boolean;
export declare function demoPassword(): string;
export declare function loadLocalEnv(): Record<string, string>;
export interface LocalConnection {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
}
export declare function localConnection(
  role: "postgres" | "supabase_admin" | "app_owner" | "app_runtime",
): LocalConnection;
export declare function localUrl(
  role: "postgres" | "supabase_admin" | "app_owner" | "app_runtime",
  params?: string,
): string;
