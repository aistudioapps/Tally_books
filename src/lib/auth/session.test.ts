import { describe, expect, it, vi } from "vitest";
import { cookieNames, type SessionCookieOptions } from "./cookies";
import {
  clearTokens,
  refreshTokens,
  resolveVerifiedUser,
  signInWithPassword,
  signOut,
  verifyAccessToken,
  writeTokens,
  type AuthPort,
  type CookieJar,
  type SessionDeps,
} from "./session.server";
import { displayNameOf, isVerifiedUser } from "./verified-user.server";

const ID = "3f0c6a52-8d1e-4d8e-9a43-0b6f8f1d2c11";
const SECRET_TOKEN = "SENTINEL-access-token-value";
const SECRET_REFRESH = "SENTINEL-refresh-token-value";
const SECRET_PASSWORD = "SENTINEL-password-value-123";

function fakeJar(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const sets: { name: string; value: string; options: SessionCookieOptions }[] = [];
  const jar: CookieJar = {
    get: (n) => values.get(n),
    set: (n, v, o) => {
      // like a browser: an empty value with Max-Age=0 expires the cookie
      if (o.maxAge === 0 && v === "") values.delete(n);
      else values.set(n, v);
      sets.push({ name: n, value: v, options: o });
    },
  };
  return { jar, values, sets };
}

function fakeAuth(overrides: Partial<AuthPort> = {}): AuthPort {
  return {
    getUser: async () => ({
      data: { user: { id: ID, aud: "authenticated", email: " Alice@Example.TEST ", email_confirmed_at: "2026-01-01" } },
      error: null,
    }),
    signInWithPassword: async () => ({
      data: { session: { access_token: SECRET_TOKEN, refresh_token: SECRET_REFRESH, expires_in: 3600 } },
      error: null,
    }),
    refreshSession: async () => ({
      data: { session: { access_token: "new-at", refresh_token: "new-rt", expires_in: 3600 } },
      error: null,
    }),
    admin: { signOut: async () => ({ error: null }) },
    ...overrides,
  };
}

const names = cookieNames(false);
const deps = (auth: AuthPort, jar: CookieJar, log?: (e: string) => void): SessionDeps => ({
  auth,
  jar,
  isProduction: false,
  log,
});

describe("verifyAccessToken (identity = the Auth server's answer, D-034)", () => {
  it("returns a VerifiedUser with a lower-cased, trimmed e-mail", async () => {
    const u = await verifyAccessToken(fakeAuth(), "tok");
    expect(u).toEqual({
      id: ID,
      email: "alice@example.test",
      emailConfirmed: true,
      aal: null,
      mustChangePassword: false,
    }); // the fake token has no aal claim
    expect(isVerifiedUser(u)).toBe(true);
  });

  it("hands the Auth user_metadata full_name to the display name (a label for the audit trail, never an identity)", async () => {
    const auth = fakeAuth({
      getUser: async () =>
        ({
          data: {
            user: {
              id: ID,
              aud: "authenticated",
              email: "a@b.test",
              email_confirmed_at: "2026-01-01",
              user_metadata: { full_name: "  Asha  Kulkarni " },
            },
          },
          error: null,
        }) as never,
    });
    const u = await verifyAccessToken(auth, "t");
    expect(u && displayNameOf(u)).toBe("Asha Kulkarni");
  });

  describe("the administrator's must-change-password flag (D-062)", () => {
    const withMetadata = (app_metadata: unknown) =>
      fakeAuth({
        getUser: async () =>
          ({
            data: {
              user: { id: ID, aud: "authenticated", email: "a@b.test", email_confirmed_at: "2026-01-01", app_metadata },
            },
            error: null,
          }) as never,
      });

    it("is true only for the strict boolean true in app_metadata.must_change_password", async () => {
      expect((await verifyAccessToken(withMetadata({ must_change_password: true }), "t"))?.mustChangePassword).toBe(
        true,
      );
    });

    it.each([
      ["false", { must_change_password: false }],
      ["absent", {}],
      ["null", { must_change_password: null }],
      ["the string 'true'", { must_change_password: "true" }],
      ["the number 1", { must_change_password: 1 }],
      ["an object", { must_change_password: {} }],
      ["no app_metadata at all", undefined],
      ["null app_metadata", null],
      ["a differently named key", { mustChangePassword: true }],
    ])("is false for %s", async (_name, metadata) => {
      expect((await verifyAccessToken(withMetadata(metadata), "t"))?.mustChangePassword).toBe(false);
    });

    it("ignores user_metadata: only the service key can write app_metadata, so a user-writable field never counts", async () => {
      const auth = fakeAuth({
        getUser: async () =>
          ({
            data: {
              user: { id: ID, aud: "authenticated", user_metadata: { must_change_password: true }, app_metadata: {} },
            },
            error: null,
          }) as never,
      });
      expect((await verifyAccessToken(auth, "t"))?.mustChangePassword).toBe(false);
    });
  });

  it("asks the Auth server (getUser) with exactly the token it was given", async () => {
    const getUser = vi.fn(fakeAuth().getUser);
    await verifyAccessToken({ getUser }, "the-token");
    expect(getUser).toHaveBeenCalledExactlyOnceWith("the-token");
  });

  it("emailConfirmed is false when the Auth user has no confirmation", async () => {
    const auth = fakeAuth({
      getUser: async () => ({ data: { user: { id: ID, aud: "authenticated", email: "a@b.test" } }, error: null }),
    });
    expect((await verifyAccessToken(auth, "t"))?.emailConfirmed).toBe(false);
  });

  it.each([
    ["an error from the Auth server", { data: { user: { id: ID } }, error: { message: "invalid JWT" } }],
    ["no user in the response", { data: { user: null }, error: null }],
    [
      "an anonymous user (SD-10)",
      { data: { user: { id: ID, is_anonymous: true, aud: "authenticated" } }, error: null },
    ],
    ["a wrong audience", { data: { user: { id: ID, aud: "service_role" } }, error: null }],
    ["an id that is not a UUID", { data: { user: { id: "admin", aud: "authenticated" } }, error: null }],
  ])("is null for %s (fail closed)", async (_name, response) => {
    const auth = fakeAuth({ getUser: async () => response as never });
    expect(await verifyAccessToken(auth, "t")).toBeNull();
  });

  it("is null, and logs only an event name, when the Auth server is unreachable", async () => {
    const log = vi.fn();
    const auth = fakeAuth({ getUser: async () => Promise.reject(new Error(`connect ECONNREFUSED ${SECRET_TOKEN}`)) });
    expect(await verifyAccessToken(auth, SECRET_TOKEN, log)).toBeNull();
    expect(log).toHaveBeenCalledExactlyOnceWith("auth.verify.unavailable");
  });

  it("logs 'unavailable' when auth-js RETURNS (not throws) a retryable-fetch or 5xx error, and still fails closed", async () => {
    for (const error of [
      { name: "AuthRetryableFetchError", status: 0 },
      { name: "AuthApiError", status: 503 },
    ]) {
      const log = vi.fn();
      const auth = fakeAuth({ getUser: async () => ({ data: { user: null }, error }) });
      expect(await verifyAccessToken(auth, "t", log)).toBeNull();
      expect(log).toHaveBeenCalledExactlyOnceWith("auth.verify.unavailable");
    }
  });

  it("does NOT log 'unavailable' for an ordinary invalid-token answer (4xx)", async () => {
    const log = vi.fn();
    const auth = fakeAuth({
      getUser: async () => ({ data: { user: null }, error: { name: "AuthApiError", status: 401 } }),
    });
    expect(await verifyAccessToken(auth, "t", log)).toBeNull();
    expect(log).not.toHaveBeenCalled();
  });

  it("never calls the server for an empty or absurdly long token", async () => {
    const getUser = vi.fn(fakeAuth().getUser);
    expect(await verifyAccessToken({ getUser }, "")).toBeNull();
    expect(await verifyAccessToken({ getUser }, "x".repeat(9000))).toBeNull();
    expect(getUser).not.toHaveBeenCalled();
  });
});

describe("resolveVerifiedUser", () => {
  it("is null without an access cookie, and does not call the Auth server", async () => {
    const { jar } = fakeJar();
    const getUser = vi.fn(fakeAuth().getUser);
    expect(await resolveVerifiedUser(deps(fakeAuth({ getUser }), jar))).toBeNull();
    expect(getUser).not.toHaveBeenCalled();
  });

  it("verifies the access cookie (and ignores the refresh cookie)", async () => {
    const { jar } = fakeJar({ [names.access]: "cookie-token", [names.refresh]: "r" });
    const getUser = vi.fn(fakeAuth().getUser);
    const user = await resolveVerifiedUser(deps(fakeAuth({ getUser }), jar));
    expect(user?.id).toBe(ID);
    expect(getUser).toHaveBeenCalledExactlyOnceWith("cookie-token");
  });
});

describe("signInWithPassword", () => {
  it("success: writes httpOnly cookies and returns true", async () => {
    const { jar, sets } = fakeJar();
    expect(await signInWithPassword(deps(fakeAuth(), jar), "  Alice@Example.test ", SECRET_PASSWORD)).toBe(true);
    // The two session cookies, then the two-step token cleared: a new sign-in is always aal1.
    expect(sets.map((s) => s.name)).toEqual([names.access, names.refresh, names.assurance]);
    for (const s of sets) expect(s.options).toMatchObject({ httpOnly: true, sameSite: "lax", path: "/" });
    expect(sets[0]!.options.maxAge).toBe(3600);
    expect(sets[1]!.options.maxAge).toBe(14 * 24 * 3600);
    expect(sets[2]).toMatchObject({ value: "", options: { maxAge: 0 } });
  });

  it("sends a normalised e-mail and the password unchanged to the Auth server", async () => {
    const { jar } = fakeJar();
    const signIn = vi.fn(fakeAuth().signInWithPassword);
    await signInWithPassword(
      deps(fakeAuth({ signInWithPassword: signIn }), jar),
      "  Alice@Example.test ",
      " keep spaces ",
    );
    expect(signIn).toHaveBeenCalledExactlyOnceWith({ email: "alice@example.test", password: " keep spaces " });
  });

  it("failure is ONE generic outcome and writes nothing, whatever the cause", async () => {
    const causes: Partial<AuthPort>[] = [
      {
        signInWithPassword: async () => ({ data: { session: null }, error: { message: "Invalid login credentials" } }),
      },
      { signInWithPassword: async () => ({ data: { session: null }, error: null }) },
      { signInWithPassword: async () => Promise.reject(new Error("network")) },
    ];
    for (const cause of causes) {
      const { jar, sets, values } = fakeJar();
      expect(await signInWithPassword(deps(fakeAuth(cause), jar), "a@b.test", "pw")).toBe(false);
      expect(sets).toEqual([]);
      expect(values.size).toBe(0);
    }
  });

  it.each([
    ["non-string e-mail", 42, "pw"],
    ["missing e-mail", undefined, "pw"],
    ["not an e-mail", "alice", "pw"],
    ["too long e-mail", `${"a".repeat(250)}@b.test`, "pw"],
    ["empty password", "a@b.test", ""],
    ["non-string password", "a@b.test", { toString: (): string => "pw" }],
    ["huge password", "a@b.test", "p".repeat(257)],
  ])("rejects %s WITHOUT contacting the Auth server", async (_n, email, password) => {
    const { jar } = fakeJar();
    const signIn = vi.fn(fakeAuth().signInWithPassword);
    expect(await signInWithPassword(deps(fakeAuth({ signInWithPassword: signIn }), jar), email, password)).toBe(false);
    expect(signIn).not.toHaveBeenCalled();
  });

  it("never logs tokens, the e-mail or the password", async () => {
    const log = vi.fn();
    const { jar } = fakeJar();
    await signInWithPassword(deps(fakeAuth(), jar, log), "alice@example.test", SECRET_PASSWORD);
    await signInWithPassword(
      deps(fakeAuth({ signInWithPassword: async () => Promise.reject(new Error(SECRET_PASSWORD)) }), jar, log),
      "alice@example.test",
      SECRET_PASSWORD,
    );
    const logged = JSON.stringify(log.mock.calls);
    for (const secret of [SECRET_TOKEN, SECRET_REFRESH, SECRET_PASSWORD, "alice@example.test"]) {
      expect(logged).not.toContain(secret);
    }
    expect(log.mock.calls.map((c) => c[0])).toEqual(["auth.signin.ok", "auth.signin.unavailable"]);
  });
});

describe("signOut", () => {
  it("revokes the session at the Auth server (local scope) and clears BOTH cookies", async () => {
    const { jar, values } = fakeJar({ [names.access]: "at", [names.refresh]: "rt" });
    const revoke = vi.fn(async () => ({ error: null }));
    await signOut(deps(fakeAuth({ admin: { signOut: revoke } }), jar));
    expect(revoke).toHaveBeenCalledExactlyOnceWith("at", "local");
    expect(values.size).toBe(0);
  });

  it("clears the cookies EVEN IF revocation fails or the Auth server is down", async () => {
    const { jar, values } = fakeJar({ [names.access]: "at", [names.refresh]: "rt" });
    const log = vi.fn();
    await signOut(deps(fakeAuth({ admin: { signOut: async () => Promise.reject(new Error("down")) } }), jar, log));
    expect(values.size).toBe(0);
    expect(log).toHaveBeenCalledWith("auth.signout.unavailable");
  });

  it("with no session it still clears (idempotent) and does not call the server", async () => {
    const { jar } = fakeJar();
    const revoke = vi.fn(async () => ({ error: null }));
    await signOut(deps(fakeAuth({ admin: { signOut: revoke } }), jar));
    expect(revoke).not.toHaveBeenCalled();
  });
});

describe("refreshTokens", () => {
  it("returns the rotated tokens", async () => {
    expect(await refreshTokens(fakeAuth(), "rt")).toEqual({
      accessToken: "new-at",
      refreshToken: "new-rt",
      expiresIn: 3600,
    });
  });

  it.each([
    ["an error", { data: { session: null }, error: { message: "Invalid Refresh Token" } }],
    ["no session", { data: { session: null }, error: null }],
  ])("is null on %s", async (_n, response) => {
    expect(await refreshTokens(fakeAuth({ refreshSession: async () => response as never }), "rt")).toBeNull();
  });

  it("is null when the server is unreachable, and for empty/huge tokens without a call", async () => {
    expect(
      await refreshTokens(fakeAuth({ refreshSession: async () => Promise.reject(new Error("x")) }), "rt"),
    ).toBeNull();
    const spy = vi.fn(fakeAuth().refreshSession);
    expect(await refreshTokens({ refreshSession: spy }, "")).toBeNull();
    expect(await refreshTokens({ refreshSession: spy }, "r".repeat(5000))).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("token cookie helpers", () => {
  it("writeTokens uses production names and Secure in production", () => {
    const { jar, sets } = fakeJar();
    writeTokens(jar, true, { accessToken: "a", refreshToken: "r", expiresIn: 60 });
    expect(sets.map((s) => s.name)).toEqual(["__Host-kg_at", "__Host-kg_rt"]);
    expect(sets.every((s) => s.options.secure)).toBe(true);
  });

  it("clearTokens expires both cookies", () => {
    const { jar, values } = fakeJar({ kg_at: "a", kg_rt: "r" });
    clearTokens(jar, false);
    expect(values.size).toBe(0);
  });

  it("clearTokens re-sets the cookies with the FULL attribute set, Secure in production (a bare delete is ignored for __Host- cookies)", () => {
    const { jar, sets } = fakeJar({ "__Host-kg_at": "a", "__Host-kg_rt": "r", "__Host-kg_aal": "v1.1.x" });
    clearTokens(jar, true);
    expect(sets.map((s) => s.name)).toEqual(["__Host-kg_at", "__Host-kg_rt", "__Host-kg_aal"]);
    for (const s of sets) {
      expect(s.value).toBe("");
      expect(s.options).toEqual({
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: "/",
        maxAge: 0,
        expires: new Date(0),
      });
    }
  });
});
