import { describe, expect, it } from "vitest";
import { isNeonAuthUrl } from "./neon-http.server";
import { PasswordError, createNeonPasswordClient, createPasswordClientFor } from "./password.server";

const BASE = "https://ep-test.neonauth.example.test/neondb/auth";
const SIGNED = "signedvalue-aaaaaaaaaaaaaaaaaaaaaaaa.sig";
const COOKIE = "__Secure-neon-auth.session_token";

type Call = { method: string; path: string; headers: Record<string, string>; body: unknown };

function server(handler: (path: string) => Response) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).replace(BASE, "");
    calls.push({
      method: init?.method ?? "GET",
      path,
      headers: init?.headers as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return handler(path);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const json = (body: unknown, status = 200, cookies: string[] = []) => {
  const headers = new Headers();
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(JSON.stringify(body), { status, headers });
};

describe("isNeonAuthUrl", () => {
  it("recognises Neon Auth URLs and nothing else", () => {
    expect(isNeonAuthUrl("https://ep-x.neonauth.c-5.ap-southeast-1.aws.neon.tech/neondb/auth")).toBe(true);
    expect(isNeonAuthUrl("http://127.0.0.1:54321")).toBe(false);
    expect(isNeonAuthUrl("https://abc.supabase.co/auth/v1")).toBe(false);
    expect(isNeonAuthUrl("https://evil.test/neonauth/auth")).toBe(false);
    expect(isNeonAuthUrl("not a url")).toBe(false);
  });
});

describe("createPasswordClientFor", () => {
  it("returns a client for either provider", () => {
    for (const AUTH_API_URL of [BASE, "http://127.0.0.1:54321"]) {
      const c = createPasswordClientFor({ AUTH_API_URL });
      expect(typeof c.verifyCurrent).toBe("function");
      expect(typeof c.updatePassword).toBe("function");
      expect(typeof c.signOutOthers).toBe("function");
    }
  });
});

describe("createNeonPasswordClient", () => {
  it("verifyCurrent signs in, then ends that throw-away session with its own cookie", async () => {
    const s = server((path) =>
      path === "/sign-in/email" ? json({ ok: 1 }, 200, [`${COOKIE}=${SIGNED}; Path=/; HttpOnly`]) : json({}),
    );
    const client = createNeonPasswordClient({
      baseUrl: BASE,
      origin: "https://app.example.test",
      fetchImpl: s.fetchImpl,
    });
    await client.verifyCurrent("a@b.test", "current-password");
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /sign-in/email", "POST /sign-out"]);
    expect(s.calls[0]!.headers.Origin).toBe("https://app.example.test");
    expect(s.calls[1]!.headers.Cookie).toBe(`${COOKIE}=${SIGNED}`);
  });

  it("verifyCurrent fails generically on a refused sign-in or a missing session cookie", async () => {
    for (const response of [json({}, 401), json({ ok: 1 })]) {
      const client = createNeonPasswordClient({
        baseUrl: BASE,
        fetchImpl: (async () => response.clone()) as typeof fetch,
      });
      await expect(client.verifyCurrent("a@b.test", "x")).rejects.toBeInstanceOf(PasswordError);
    }
  });

  it("updatePassword posts both passwords with the user's cookie; signOutOthers revokes the other sessions", async () => {
    const s = server(() => json({ status: true }));
    const client = createNeonPasswordClient({ baseUrl: BASE, fetchImpl: s.fetchImpl });
    await client.updatePassword(SIGNED, "new-password-123", "current-password");
    await client.signOutOthers(SIGNED);
    expect(s.calls[0]).toMatchObject({
      method: "POST",
      path: "/change-password",
      body: { newPassword: "new-password-123", currentPassword: "current-password", revokeOtherSessions: false },
    });
    expect(s.calls[0]!.headers.Cookie).toBe(`${COOKIE}=${SIGNED}`);
    expect(s.calls[1]).toMatchObject({ method: "POST", path: "/revoke-other-sessions" });
  });

  it("refuses to change a password without the current one, and maps any failure to PasswordError", async () => {
    const client = createNeonPasswordClient({ baseUrl: BASE, fetchImpl: (async () => json({}, 400)) as typeof fetch });
    await expect(client.updatePassword(SIGNED, "n")).rejects.toBeInstanceOf(PasswordError);
    await expect(client.updatePassword(SIGNED, "n", "c")).rejects.toBeInstanceOf(PasswordError);
    await expect(client.signOutOthers(SIGNED)).rejects.toBeInstanceOf(PasswordError);
    const down = createNeonPasswordClient({
      baseUrl: BASE,
      fetchImpl: (async () => {
        throw new Error("secret-in-error");
      }) as typeof fetch,
    });
    const error = await down.updatePassword(SIGNED, "n", "c").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PasswordError);
    expect(String((error as Error).message)).not.toContain("secret-in-error");
  });
});
