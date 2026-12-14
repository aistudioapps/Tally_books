import { describe, expect, it, vi } from "vitest";
import { AdminApiError, createAdminApi, type AdminApi } from "./admin-api.server";

const BASE = "http://auth.test:9999";
const ID = "3f0c6a52-8d1e-4d8e-9a43-0b6f8f1d2c11";
// JWT shaped, built at run time so that no secret-shaped literal sits in the repository (the secret scan reads the source text).
const LEGACY_KEY = ["eyJhbGciOiJIUzI1NiJ9", "eyJyb2xlIjoic2VydmljZV9yb2xlIn0", "c2lnbmF0dXJlLXZhbHVlLXNlbnRpbmVs"].join(
  ".",
);
const SECRET_KEY = "sb_secret_SENTINELKEYVALUE0123456789"; // new-style key: not a JWT
const TEMP = "Temp-Pass-SENTINEL-1234";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  init: RequestInit;
}

function fakeServer(respond: (call: Call) => Response | Promise<Response>): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      init: init ?? {},
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** A fat Auth user, like the real server returns: everything beyond the allowed fields must be dropped. */
const fatUser = (extra: Record<string, unknown> = {}) => ({
  id: ID,
  aud: "authenticated",
  role: "authenticated",
  email: "person@example.test",
  phone: "+911234567890",
  email_confirmed_at: "2026-12-01T10:00:00Z",
  confirmed_at: "2026-12-01T10:00:00Z",
  last_sign_in_at: "2026-12-02T10:00:00Z",
  created_at: "2026-12-01T09:00:00Z",
  updated_at: "2026-12-02T10:00:00Z",
  app_metadata: { provider: "email", providers: ["email"], must_change_password: true, secret_note: "do-not-leak" },
  user_metadata: { full_name: "Person Example", email_verified: true, avatar_url: "https://x.test/a.png", extra: "no" },
  identities: [{ id: "x", identity_data: { email: "person@example.test" } }],
  factors: [{ id: "f1" }],
  is_anonymous: false,
  ...extra,
});

function apiWith(respond: (call: Call) => Response | Promise<Response>, key = LEGACY_KEY) {
  const server = fakeServer(respond);
  return { api: createAdminApi({ baseUrl: BASE, key, fetchImpl: server.fetchImpl }), ...server };
}

const rejects = async (promise: Promise<unknown>, kind: string) => {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AdminApiError);
  expect((error as AdminApiError).kind).toBe(kind);
  return error as AdminApiError;
};

describe("createAdminApi: configuration", () => {
  it("refuses to be built without a key of at least 20 characters", () => {
    expect(() => createAdminApi({ baseUrl: BASE, key: "" })).toThrow(TypeError);
    expect(() => createAdminApi({ baseUrl: BASE, key: "short" })).toThrow(TypeError);
  });

  it("offers exactly four operations", () => {
    const api = createAdminApi({
      baseUrl: BASE,
      key: LEGACY_KEY,
      fetchImpl: fakeServer(() => json(200, {})).fetchImpl,
    });
    expect(Object.keys(api).sort()).toEqual(
      ["clearMustChangePassword", "createAuthUser", "listAuthUsers", "setTemporaryPassword"].sort(),
    );
  });
});

describe("createAdminApi: how the key is sent (Supabase docs: secret keys go on `apikey`, not on Authorization)", () => {
  it("a legacy service-role JWT goes on Authorization: Bearer AND apikey", async () => {
    const { api, calls } = apiWith(() => json(200, { users: [] }), LEGACY_KEY);
    await api.listAuthUsers({ page: 1, perPage: 5 });
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${LEGACY_KEY}`);
    expect(calls[0]!.headers.apikey).toBe(LEGACY_KEY);
  });

  it("a new sb_secret_ key goes on apikey ONLY (it is not a JWT)", async () => {
    const { api, calls } = apiWith(() => json(200, { users: [] }), SECRET_KEY);
    await api.listAuthUsers({ page: 1, perPage: 5 });
    expect(calls[0]!.headers.apikey).toBe(SECRET_KEY);
    expect(calls[0]!.headers.authorization).toBeUndefined();
  });
});

describe("createAdminApi: request hygiene", () => {
  it("has an 8 second timeout, never follows a redirect, never uses the cache, and is never retried", async () => {
    const { api, calls } = apiWith(() => json(500, {}));
    await rejects(api.createAuthUser({ email: "a@b.test", fullName: "A B", temporaryPassword: TEMP }), "failed");
    expect(calls).toHaveLength(1); // no retry of a write
    const init = calls[0]!.init;
    expect(init.redirect).toBe("error");
    expect(init.cache).toBe("no-store");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("every request is bounded by AbortSignal.timeout(8000)", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const { api } = apiWith(() => json(200, { users: [] }));
    await api.listAuthUsers({ page: 1, perPage: 1 });
    expect(timeoutSpy).toHaveBeenCalledWith(8000);
  });

  it("a network error or timeout is the generic 'unavailable'", async () => {
    const api = createAdminApi({
      baseUrl: BASE,
      key: LEGACY_KEY,
      fetchImpl: (async () => {
        throw new Error(`connect ECONNREFUSED with ${LEGACY_KEY}`);
      }) as typeof fetch,
    });
    const error = await rejects(api.listAuthUsers({ page: 1, perPage: 1 }), "unavailable");
    expect(error.message).not.toContain(LEGACY_KEY);
  });
});

describe("createAdminApi: error kinds are generic and never carry a body, a URL or a secret", () => {
  it.each([
    [401, {}, "refused"],
    [403, {}, "refused"],
    [404, {}, "not_found"],
    [
      422,
      { error_code: "email_exists", msg: "A user with this email address has already been registered" },
      "conflict",
    ],
    [422, { error_code: "user_already_exists" }, "conflict"],
    [422, { error_code: "weak_password" }, "failed"],
    [500, { msg: `boom ${LEGACY_KEY} ${TEMP}` }, "failed"],
  ])("HTTP %i %j is '%s'", async (status, body, kind) => {
    const { api } = apiWith(() => json(status, body));
    const error = await rejects(api.listAuthUsers({ page: 1, perPage: 1 }), kind);
    for (const secret of [LEGACY_KEY, TEMP, BASE, "boom"]) {
      expect(error.message).not.toContain(secret);
      expect(String(error.stack)).not.toContain(TEMP);
    }
  });

  it("a success status with a body of the wrong shape is 'bad_response'", async () => {
    await rejects(apiWith(() => json(200, { nope: true })).api.listAuthUsers({ page: 1, perPage: 1 }), "bad_response");
    await rejects(
      apiWith(() => json(200, { id: "not-a-uuid" })).api.createAuthUser({
        email: "a@b.test",
        fullName: "A B",
        temporaryPassword: TEMP,
      }),
      "bad_response",
    );
  });
});

describe("createAuthUser", () => {
  it("creates a CONFIRMED account with the temporary password, the must-change flag and the name", async () => {
    const { api, calls } = apiWith(() => json(200, fatUser()));
    const user = await api.createAuthUser({
      email: "person@example.test",
      fullName: "Person Example",
      temporaryPassword: TEMP,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe(`${BASE}/admin/users`);
    expect(calls[0]!.body).toEqual({
      email: "person@example.test",
      password: TEMP,
      email_confirm: true,
      app_metadata: { must_change_password: true },
      user_metadata: { full_name: "Person Example" },
    });
    expect(user).toEqual({
      id: ID,
      email: "person@example.test",
      fullName: "Person Example",
      confirmed: true,
      createdAt: "2026-12-01T09:00:00Z",
      lastSignInAt: "2026-12-02T10:00:00Z",
      mustChangePassword: true,
    });
  });

  it("never trusts a silent drop of the flag: a response without it is a failure, not a success", async () => {
    const { api } = apiWith(() => json(200, fatUser({ app_metadata: {} })));
    await rejects(api.createAuthUser({ email: "a@b.test", fullName: "A B", temporaryPassword: TEMP }), "bad_response");
  });

  it("rejects missing arguments before any request", async () => {
    const { api, calls } = apiWith(() => json(200, fatUser()));
    await expect(api.createAuthUser({ email: "", fullName: "A", temporaryPassword: TEMP })).rejects.toThrow(TypeError);
    await expect(api.createAuthUser({ email: "a@b.test", fullName: " ", temporaryPassword: TEMP })).rejects.toThrow(
      TypeError,
    );
    await expect(api.createAuthUser({ email: "a@b.test", fullName: "A", temporaryPassword: "short" })).rejects.toThrow(
      TypeError,
    );
    expect(calls).toHaveLength(0);
  });
});

describe("setTemporaryPassword and clearMustChangePassword", () => {
  it("setTemporaryPassword PUTs the password and sets the flag for that user id", async () => {
    const { api, calls } = apiWith(() => json(200, fatUser()));
    await api.setTemporaryPassword(ID.toUpperCase(), TEMP);
    expect(calls[0]!.method).toBe("PUT");
    expect(calls[0]!.url).toBe(`${BASE}/admin/users/${ID}`);
    expect(calls[0]!.body).toEqual({ password: TEMP, app_metadata: { must_change_password: true } });
  });

  it("clearMustChangePassword sends only the flag, and fails if the server still reports it set", async () => {
    const ok = apiWith(() => json(200, fatUser({ app_metadata: { must_change_password: false } })));
    await ok.api.clearMustChangePassword(ID);
    expect(ok.calls[0]!.body).toEqual({ app_metadata: { must_change_password: false } });
    const stuck = apiWith(() => json(200, fatUser()));
    await rejects(stuck.api.clearMustChangePassword(ID), "bad_response");
  });

  it.each(["", "not-a-uuid", `${ID}/../../x`, `${ID}?admin=1`, "../etc/passwd", `${ID}; DROP`])(
    "refuses the id %j before any request (no path injection)",
    async (id) => {
      const { api, calls } = apiWith(() => json(200, fatUser()));
      await expect(api.setTemporaryPassword(id, TEMP)).rejects.toThrow(TypeError);
      await expect(api.clearMustChangePassword(id)).rejects.toThrow(TypeError);
      expect(calls).toHaveLength(0);
    },
  );

  it("an unknown account is 'not_found'", async () => {
    const { api } = apiWith(() => json(404, { msg: "User not found" }));
    await rejects(api.clearMustChangePassword(ID), "not_found");
  });
});

describe("listAuthUsers: ONLY the allowed fields leave the module", () => {
  const ALLOWED = ["confirmed", "createdAt", "email", "fullName", "id", "lastSignInAt", "mustChangePassword"];

  it("returns exactly id, e-mail, full name, confirmed, created / last sign-in and the flag, and drops everything else", async () => {
    const { api, calls } = apiWith(() =>
      json(
        200,
        {
          users: [
            fatUser(),
            fatUser({
              id: "11111111-1111-4111-8111-111111111111",
              app_metadata: {},
              user_metadata: {},
              last_sign_in_at: null,
            }),
          ],
          aud: "x",
        },
        { "x-total-count": "42" },
      ),
    );
    const page = await api.listAuthUsers({ page: 2, perPage: 50 });
    expect(calls[0]!.url).toBe(`${BASE}/admin/users?page=2&per_page=50`);
    expect(page.userCount).toBe(42);
    expect(page.users).toHaveLength(2);
    for (const user of page.users) expect(Object.keys(user).sort()).toEqual(ALLOWED);
    const text = JSON.stringify(page);
    for (const leaked of [
      "+911234567890",
      "do-not-leak",
      "avatar_url",
      "identities",
      "factors",
      "providers",
      "secret_note",
      "aud",
    ]) {
      expect(text, leaked).not.toContain(leaked);
    }
    expect(page.users[1]).toMatchObject({ fullName: null, lastSignInAt: null, mustChangePassword: false });
  });

  it("the flag is a strict boolean: 'true' (string) or 1 does not flag", async () => {
    const { api } = apiWith(() =>
      json(200, {
        users: [
          fatUser({ app_metadata: { must_change_password: "true" } }),
          fatUser({ app_metadata: { must_change_password: 1 } }),
        ],
      }),
    );
    const page = await api.listAuthUsers({ page: 1, perPage: 10 });
    expect(page.users.map((u) => u.mustChangePassword)).toEqual([false, false]);
  });

  it("an absent or malformed count header is null; an unconfirmed account is reported as such", async () => {
    for (const header of [undefined, "abc", "-1", "1e3", ""]) {
      const { api } = apiWith(() =>
        json(
          200,
          { users: [fatUser({ email_confirmed_at: null, confirmed_at: null })] },
          header === undefined ? {} : { "x-total-count": header },
        ),
      );
      const page = await api.listAuthUsers({ page: 1, perPage: 1 });
      expect(page.userCount, String(header)).toBeNull();
      expect(page.users[0]!.confirmed).toBe(false);
    }
  });

  it.each([
    [0, 10],
    [1.5, 10],
    [-1, 10],
    [1, 0],
    [1, 201],
    [1, 2.5],
    [100_001, 10],
  ])("refuses page %s / size %s before any request", async (page, perPage) => {
    const { api, calls } = apiWith(() => json(200, { users: [] }));
    await expect(api.listAuthUsers({ page, perPage })).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });
});

describe("the module never logs", () => {
  it("writes nothing to the console while handling success and failure", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const ok: AdminApi = apiWith(() => json(200, fatUser())).api;
    await ok.createAuthUser({ email: "a@b.test", fullName: "A B", temporaryPassword: TEMP });
    await apiWith(() => json(500, { msg: TEMP }))
      .api.listAuthUsers({ page: 1, perPage: 1 })
      .catch(() => undefined);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});
