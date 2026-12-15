import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetServerEnvForTests } from "@/lib/env.server";
import { createAuthClient } from "./auth-client.server";

const AUTH = "https://ep-test.neonauth.example.test/neondb/auth";
const COOKIE = "__Secure-neon-auth.session_token";
const SIGNED = "abc123.signature%2Bvalue";
const USER = { id: "11111111-1111-4111-8111-111111111111", email: "a@b.test", emailVerified: true, name: "Ann" };

type Call = { url: string; init: RequestInit };
let calls: Call[];

function respond(body: unknown, init: { status?: number; setCookie?: string[] } = {}): Response {
  const headers = new Headers({ "Content-Type": "application/json" });
  for (const c of init.setCookie ?? []) headers.append("set-cookie", c);
  return new Response(JSON.stringify(body), { status: init.status ?? 200, headers });
}

function stubFetch(handler: (url: string, init: RequestInit) => Response) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return handler(url, init);
    }),
  );
}

const header = (call: Call | undefined, name: string) => (call?.init.headers as Record<string, string>)[name];

beforeEach(() => {
  vi.stubEnv("DATABASE_URL", "postgresql://app_runtime:pw-not-real@127.0.0.1:54322/postgres");
  vi.stubEnv("AUTH_API_URL", `${AUTH}/`);
  vi.stubEnv("APP_ORIGIN", "https://app.example.test");
  resetServerEnvForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetServerEnvForTests();
});

const session = { session: { expiresAt: new Date(Date.now() + 7200_000).toISOString() }, user: USER };

describe("Neon Auth adapter", () => {
  it("signs in, keeps the SIGNED cookie value as the token, and always sends Origin", async () => {
    stubFetch((url) =>
      url.endsWith("/sign-in/email")
        ? respond({ token: "unsigned", user: USER }, { setCookie: [`${COOKIE}=${SIGNED}; Path=/; HttpOnly; Secure`] })
        : respond(session),
    );
    const { data, error } = await createAuthClient().signInWithPassword({ email: "a@b.test", password: "pw" });
    expect(error).toBeNull();
    expect(data.session?.access_token).toBe(SIGNED);
    expect(data.session?.refresh_token).toBe(SIGNED);
    expect(data.session?.expires_in).toBeGreaterThan(7000);
    expect(calls[0]?.url).toBe(`${AUTH}/sign-in/email`); // trailing slash of AUTH_API_URL is normalised
    expect(header(calls[0], "Origin")).toBe("https://app.example.test");
    expect(header(calls[1], "Cookie")).toBe(`${COOKIE}=${SIGNED}`);
  });

  it("falls back to the localhost origin when APP_ORIGIN is unset", async () => {
    vi.unstubAllEnvs();
    vi.stubEnv("DATABASE_URL", "postgresql://app_runtime:pw-not-real@127.0.0.1:54322/postgres");
    vi.stubEnv("AUTH_API_URL", AUTH);
    resetServerEnvForTests();
    stubFetch(() => respond(session));
    await createAuthClient().getUser(SIGNED);
    expect(header(calls[0], "Origin")).toBe("http://localhost:3000");
  });

  it("fails sign-in on a rejected password, and when no session cookie comes back", async () => {
    stubFetch(() => respond({ message: "Invalid" }, { status: 401 }));
    const bad = await createAuthClient().signInWithPassword({ email: "a@b.test", password: "x" });
    expect(bad.data.session).toBeNull();
    expect(bad.error).toBeTruthy();

    stubFetch(() => respond({ token: "t", user: USER }));
    const none = await createAuthClient().signInWithPassword({ email: "a@b.test", password: "x" });
    expect(none.data.session).toBeNull();
    expect(none.error).toBeTruthy();
  });

  it("reports an unreachable Auth server as a returned error, not a throw", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    const r = await createAuthClient().signInWithPassword({ email: "a@b.test", password: "x" });
    expect(r.data.session).toBeNull();
    expect(r.error).toBeTruthy();
  });

  it("getUser maps a live session and replays the cookie, never a Bearer header", async () => {
    stubFetch(() => respond(session));
    const { data, error } = await createAuthClient().getUser(SIGNED);
    expect(error).toBeNull();
    expect(data.user).toMatchObject({ id: USER.id, email: "a@b.test", user_metadata: { full_name: "Ann" } });
    expect(data.user?.email_confirmed_at).toBeTruthy();
    expect(header(calls[0], "Cookie")).toBe(`${COOKIE}=${SIGNED}`);
    expect(header(calls[0], "Authorization")).toBeUndefined();
  });

  it("an unconfirmed e-mail is not reported as confirmed", async () => {
    stubFetch(() => respond({ ...session, user: { ...USER, emailVerified: false } }));
    const { data } = await createAuthClient().getUser(SIGNED);
    expect(data.user?.email_confirmed_at).toBeUndefined();
  });

  it("getUser and refreshSession treat a null session as no user", async () => {
    stubFetch(() => respond(null));
    const g = await createAuthClient().getUser(SIGNED);
    expect(g.data.user).toBeNull();
    expect(g.error).toBeTruthy();
    const r = await createAuthClient().refreshSession({ refresh_token: SIGNED });
    expect(r.data.session).toBeNull();
    expect(r.error).toBeTruthy();
  });

  it("refreshSession returns the same signed value with the new lifetime", async () => {
    stubFetch(() => respond(session));
    const r = await createAuthClient().refreshSession({ refresh_token: SIGNED });
    expect(r.error).toBeNull();
    expect(r.data.session).toMatchObject({ access_token: SIGNED, refresh_token: SIGNED });
  });

  it("signOut posts to /sign-out with the cookie and reports a failure", async () => {
    stubFetch(() => respond({ success: true }));
    expect((await createAuthClient().admin.signOut(SIGNED)).error).toBeNull();
    expect(calls[0]?.url).toBe(`${AUTH}/sign-out`);
    expect(calls[0]?.init.method).toBe("POST");
    expect(header(calls[0], "Cookie")).toBe(`${COOKIE}=${SIGNED}`);

    stubFetch(() => respond({}, { status: 500 }));
    expect((await createAuthClient().admin.signOut(SIGNED)).error).toBeTruthy();
  });
});
