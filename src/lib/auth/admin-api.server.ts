import "server-only";
import { z } from "zod";
import { getServerEnv } from "@/lib/env.server";

/**
 * The ONLY code that reads `AUTH_ADMIN_KEY` (the Auth service-role / secret key) and the ONLY code that calls the Auth
 * server's admin endpoints (D-062, which amends D-011). A structural test (tests/structure/admin-key.test.ts) fails if
 * the key is read anywhere else or if a browser-side file imports this module.
 *
 * Exactly FOUR operations, nothing else (no delete, no MFA-factor changes, no session minting, nothing for tenant data):
 *   createAuthUser           create a confirmed account with a temporary password and the must-change flag;
 *   setTemporaryPassword     issue a new temporary password (and set the flag);
 *   listAuthUsers            list accounts, returning ONLY: id, e-mail, full name, confirmed, created / last sign-in
 *                            time, must-change flag (every other field and all other metadata is dropped here);
 *   clearMustChangePassword  clear the flag after the person chose their own password.
 *
 * Hygiene: every call has an 8 second timeout, follows no redirect, is never retried (a retried write could create two
 * accounts or issue two passwords), and logs nothing; failures are a small set of generic error kinds that carry no
 * response body, no URL, no header and no value from the request. The key lives only in a closure.
 *
 * Which header carries the key (Supabase docs, "API keys": send publishable and secret keys on the `apikey` header, not
 * on `Authorization: Bearer`, because the new keys are not JWTs): a legacy service-role KEY IS a JWT and goes on both
 * `Authorization: Bearer` and `apikey` (the local GoTrue reads the bearer token); a new `sb_secret_...` key goes on
 * `apikey` only. NOT verified against a hosted project (none was touched, D-018).
 */
export type AdminApiErrorKind =
  | "unavailable" // network error, timeout, the Auth server is down
  | "refused" // the Auth server rejected the key (HTTP 401 / 403)
  | "conflict" // an account with that e-mail address already exists
  | "not_found" // no such account
  | "failed" // any other HTTP failure
  | "bad_response"; // a success status with a body of an unexpected shape

export class AdminApiError extends Error {
  constructor(readonly kind: AdminApiErrorKind) {
    super(`Auth admin request failed (${kind}).`);
    this.name = "AdminApiError";
  }
}

/** What the administrator list may show about one account. Nothing else ever leaves this module. */
export interface AuthUserSummary {
  id: string;
  email: string | null;
  fullName: string | null;
  confirmed: boolean;
  createdAt: string | null;
  lastSignInAt: string | null;
  mustChangePassword: boolean;
}

export interface AuthUserPage {
  users: AuthUserSummary[];
  /** The number of accounts the Auth server reports (header `x-total-count`), or null when it does not say. */
  userCount: number | null;
}

export interface AdminApi {
  createAuthUser(input: { email: string; fullName: string; temporaryPassword: string }): Promise<AuthUserSummary>;
  setTemporaryPassword(userId: string, temporaryPassword: string): Promise<void>;
  listAuthUsers(input: { page: number; perPage: number }): Promise<AuthUserPage>;
  clearMustChangePassword(userId: string): Promise<void>;
}

export interface AdminApiConfig {
  /** AUTH_API_URL: `http://127.0.0.1:54321` locally, `https://<ref>.supabase.co/auth/v1` hosted. */
  baseUrl: string;
  /** The Auth admin key. A secret: held in a closure, never put in an error, a log line or a return value. */
  key: string;
  fetchImpl?: typeof fetch;
}

const TIMEOUT_MS = 8_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

const rawUser = z.object({
  id: z.string().uuid(),
  email: z.string().nullish(),
  email_confirmed_at: z.string().nullish(),
  confirmed_at: z.string().nullish(),
  created_at: z.string().nullish(),
  last_sign_in_at: z.string().nullish(),
  app_metadata: z.object({ must_change_password: z.unknown().optional() }).nullish(),
  user_metadata: z.object({ full_name: z.unknown().optional() }).nullish(),
});
const listBody = z.object({ users: z.array(rawUser) });
const errorBody = z.object({ error_code: z.string().optional() });

/** Reduce an Auth user to the allowed fields. Zod already stripped everything else; this makes the shape explicit. */
function summarise(raw: z.infer<typeof rawUser>): AuthUserSummary {
  const name = raw.user_metadata?.full_name;
  return {
    id: raw.id.toLowerCase(),
    email: raw.email ? raw.email : null,
    fullName: typeof name === "string" && name.trim() !== "" ? name.trim().slice(0, 120) : null,
    confirmed: Boolean(raw.email_confirmed_at ?? raw.confirmed_at),
    createdAt: raw.created_at ?? null,
    lastSignInAt: raw.last_sign_in_at ?? null,
    mustChangePassword: raw.app_metadata?.must_change_password === true,
  };
}

export function createAdminApi(config: AdminApiConfig): AdminApi {
  if (typeof config.key !== "string" || config.key.length < 20) throw new TypeError("An Auth admin key is required.");
  const doFetch = config.fetchImpl ?? fetch;
  const base = config.baseUrl.replace(/\/$/, "");
  const key = config.key;
  const credentials: Record<string, string> = JWT_SHAPE.test(key)
    ? { authorization: `Bearer ${key}`, apikey: key }
    : { apikey: key };

  async function call(method: string, path: string, body?: unknown): Promise<{ response: Response; json: unknown }> {
    let response: Response;
    try {
      response = await doFetch(`${base}${path}`, {
        method,
        headers: { "content-type": "application/json", ...credentials },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "error",
        cache: "no-store",
      });
    } catch {
      throw new AdminApiError("unavailable");
    }
    let json: unknown = null;
    try {
      json = await response.json();
    } catch {
      json = null;
    }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw new AdminApiError("refused");
      if (response.status === 404) throw new AdminApiError("not_found");
      if (response.status === 422 && /exists|registered/i.test(errorBody.safeParse(json).data?.error_code ?? "")) {
        throw new AdminApiError("conflict");
      }
      throw new AdminApiError("failed");
    }
    return { response, json };
  }

  const parseUser = (json: unknown): AuthUserSummary => {
    const parsed = rawUser.safeParse(json);
    if (!parsed.success) throw new AdminApiError("bad_response");
    return summarise(parsed.data);
  };
  const userPath = (userId: string): string => {
    if (!UUID.test(userId)) throw new TypeError("An Auth user id must be a UUID.");
    return `/admin/users/${userId.toLowerCase()}`;
  };

  return {
    async createAuthUser({ email, fullName, temporaryPassword }) {
      if (email.trim() === "" || fullName.trim() === "" || temporaryPassword.length < 12) {
        throw new TypeError("An e-mail address, a name and a temporary password are required.");
      }
      const { json } = await call("POST", "/admin/users", {
        email,
        password: temporaryPassword,
        email_confirm: true,
        app_metadata: { must_change_password: true },
        user_metadata: { full_name: fullName },
      });
      const user = parseUser(json);
      if (!user.mustChangePassword) throw new AdminApiError("bad_response"); // the flag is what forces the change: never trust a silent drop
      return user;
    },

    async setTemporaryPassword(userId, temporaryPassword) {
      if (temporaryPassword.length < 12) throw new TypeError("A temporary password is required.");
      const { json } = await call("PUT", userPath(userId), {
        password: temporaryPassword,
        app_metadata: { must_change_password: true },
      });
      if (!parseUser(json).mustChangePassword) throw new AdminApiError("bad_response");
    },

    async listAuthUsers({ page, perPage }) {
      if (!Number.isInteger(page) || page < 1 || page > 100_000) throw new TypeError("Invalid page.");
      if (!Number.isInteger(perPage) || perPage < 1 || perPage > 200) throw new TypeError("Invalid page size.");
      const { response, json } = await call("GET", `/admin/users?page=${page}&per_page=${perPage}`);
      const parsed = listBody.safeParse(json);
      if (!parsed.success) throw new AdminApiError("bad_response");
      const header = response.headers.get("x-total-count");
      const userCount = header !== null && /^[0-9]{1,9}$/.test(header) ? Number.parseInt(header, 10) : null;
      return { users: parsed.data.users.map(summarise), userCount };
    },

    async clearMustChangePassword(userId) {
      const { json } = await call("PUT", userPath(userId), { app_metadata: { must_change_password: false } });
      if (parseUser(json).mustChangePassword) throw new AdminApiError("bad_response");
    },
  };
}

/** Is in-app account creation switched on (the key is configured)? Says nothing about whether the key is valid. */
export function isAdminApiConfigured(): boolean {
  return getServerEnv().AUTH_ADMIN_KEY !== undefined;
}

/** The admin API for the configured key, or `null` when the feature is off (key unset). */
export function getAdminApi(): AdminApi | null {
  const env = getServerEnv();
  if (env.AUTH_ADMIN_KEY === undefined) return null;
  return createAdminApi({ baseUrl: env.AUTH_API_URL, key: env.AUTH_ADMIN_KEY });
}
