import "server-only";
import { z } from "zod";
import { getServerEnv } from "@/lib/env.server";

/**
 * What the Auth server itself says about e-mail accounts (D-062): ONE switch for "may people create an account?".
 * The app reads the Auth server's public `GET {AUTH_API_URL}/settings` (locally `GOTRUE_DISABLE_SIGNUP`, hosted: the
 * dashboard's "Allow new users to sign up") and keeps no duplicate flag of its own.
 *
 *  - `emailAuthEnabled`: the Auth server accepts e-mail + password accounts.
 *  - `signupOpen`: a stranger may create one. Requires sign-up enabled AND e-mail confirmation REQUIRED
 *    (`mailer_autoconfirm` false). With auto-confirmation on, anybody could register someone else's address as a
 *    "confirmed" account and then accept an invitation sent to it (invitations trust the confirmed e-mail, SD-10), so
 *    that combination counts as closed.
 *
 * FAIL CLOSED: any failure (network, timeout, HTTP error, unexpected shape) is `{ signupOpen: false, emailAuthEnabled: false }`.
 * The answer is cached for 60 seconds (a failure for 10), so a page view never waits for the Auth server twice a minute.
 */
export interface AuthSettings {
  readonly signupOpen: boolean;
  readonly emailAuthEnabled: boolean;
}

export const AUTH_SETTINGS_CLOSED: AuthSettings = Object.freeze({ signupOpen: false, emailAuthEnabled: false });
export const AUTH_SETTINGS_TTL_MS = 60_000;
export const AUTH_SETTINGS_FAILURE_TTL_MS = 10_000;
const REQUEST_TIMEOUT_MS = 3_000;

const settingsSchema = z.object({
  disable_signup: z.boolean(),
  mailer_autoconfirm: z.boolean(),
  external: z.object({ email: z.boolean() }),
});

/** Interpret a `/settings` body. Anything unexpected is closed. */
export function parseAuthSettings(body: unknown): AuthSettings {
  const parsed = settingsSchema.safeParse(body);
  if (!parsed.success) return AUTH_SETTINGS_CLOSED;
  const { disable_signup, mailer_autoconfirm, external } = parsed.data;
  const emailAuthEnabled = external.email;
  return Object.freeze({
    emailAuthEnabled,
    signupOpen: emailAuthEnabled && !disable_signup && !mailer_autoconfirm,
  });
}

export interface AuthSettingsReaderConfig {
  /** AUTH_API_URL. */
  readonly baseUrl: string;
  /** The publishable key (not a secret): sent as `apikey` when set. */
  readonly apikey?: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

export function createAuthSettingsReader(config: AuthSettingsReaderConfig) {
  const doFetch = config.fetchImpl ?? fetch;
  const now = config.now ?? Date.now;
  const url = `${config.baseUrl.replace(/\/$/, "")}/settings`;
  let cached: { readonly at: number; readonly ttl: number; readonly value: AuthSettings } | undefined;
  let inFlight: Promise<AuthSettings> | undefined;

  async function load(): Promise<AuthSettings> {
    try {
      const response = await doFetch(url, {
        method: "GET",
        headers: config.apikey ? { apikey: config.apikey } : {},
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: "error",
        cache: "no-store",
      });
      if (!response.ok) throw new Error("status");
      const value = parseAuthSettings(await response.json());
      cached = { at: now(), ttl: AUTH_SETTINGS_TTL_MS, value };
      return value;
    } catch {
      cached = { at: now(), ttl: AUTH_SETTINGS_FAILURE_TTL_MS, value: AUTH_SETTINGS_CLOSED };
      return AUTH_SETTINGS_CLOSED;
    }
  }

  return {
    async get(): Promise<AuthSettings> {
      if (cached && now() - cached.at < cached.ttl) return cached.value;
      inFlight ??= load().finally(() => {
        inFlight = undefined;
      });
      return inFlight;
    },
    /** For tests: forget the cache. */
    reset(): void {
      cached = undefined;
      inFlight = undefined;
    },
  };
}

let reader: { readonly key: string; readonly instance: ReturnType<typeof createAuthSettingsReader> } | undefined;

/** The Auth server's current policy, cached for a minute. Never throws. */
export async function getAuthSettings(): Promise<AuthSettings> {
  try {
    const env = getServerEnv();
    const key = `${env.AUTH_API_URL}|${env.SUPABASE_PUBLISHABLE_KEY ?? ""}`;
    if (reader?.key !== key) {
      reader = {
        key,
        instance: createAuthSettingsReader({ baseUrl: env.AUTH_API_URL, apikey: env.SUPABASE_PUBLISHABLE_KEY }),
      };
    }
    return await reader.instance.get();
  } catch {
    return AUTH_SETTINGS_CLOSED;
  }
}

/** For tests only. */
export function resetAuthSettingsForTests(): void {
  reader = undefined;
}
