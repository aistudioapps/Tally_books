import { describe, expect, it, vi } from "vitest";
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  changeOwnPassword,
  createPasswordClient,
  validatePasswordInput,
  type ChangePasswordDeps,
  type PasswordClient,
  type PasswordSubject,
} from "./password.server";

const BASE = "http://auth.test:9999";
const TOKEN = "SENTINEL-access-token-aaaaaaaaaaaaaaaa";
const CURRENT = "Temp-Password-SENTINEL-1";
const NEXT = "A-brand-new-password-9";
const ID = "3f0c6a52-8d1e-4d8e-9a43-0b6f8f1d2c11";

const subject = (over: Partial<PasswordSubject> = {}): PasswordSubject => ({
  userId: ID,
  email: "person@example.test",
  mustChangePassword: false,
  accessToken: TOKEN,
  ...over,
});
const input = (over: Partial<{ current: string; next: string; confirm: string }> = {}) => ({
  current: CURRENT,
  next: NEXT,
  confirm: NEXT,
  ...over,
});

function fakeClient(over: Partial<PasswordClient> = {}) {
  const order: string[] = [];
  const client: PasswordClient = {
    verifyCurrent: vi.fn(async () => void order.push("verify")),
    updatePassword: vi.fn(async () => void order.push("update")),
    signOutOthers: vi.fn(async () => void order.push("others")),
    ...over,
  };
  return { client, order };
}

describe("validatePasswordInput", () => {
  it("accepts 12 to 256 characters that match and differ from the current password", () => {
    expect(validatePasswordInput(input())).toBeNull();
    expect(validatePasswordInput(input({ next: "x".repeat(PASSWORD_MIN_LENGTH), confirm: "x".repeat(12) }))).toBeNull();
    expect(
      validatePasswordInput(input({ next: "y".repeat(PASSWORD_MAX_LENGTH), confirm: "y".repeat(PASSWORD_MAX_LENGTH) })),
    ).toBeNull();
  });

  it.each([
    ["no current password", { current: "" }],
    ["a current password over 256 characters", { current: "c".repeat(257) }],
    ["a new password of 11 characters", { next: "x".repeat(11), confirm: "x".repeat(11) }],
    ["a new password over 256 characters", { next: "x".repeat(257), confirm: "x".repeat(257) }],
    ["a confirmation that differs", { confirm: `${NEXT}!` }],
    ["a new password equal to the current one", { next: CURRENT, confirm: CURRENT }],
  ])("refuses %s with a message", (_name, over) => {
    const message = validatePasswordInput(input(over));
    expect(message).toEqual(expect.any(String));
    expect(message).not.toContain(CURRENT);
    expect(message).not.toContain(NEXT);
  });
});

describe("changeOwnPassword: the order of the flow", () => {
  it("a voluntary change: verify the current password, update it, end the other sessions (no flag involved)", async () => {
    const { client, order } = fakeClient();
    const release = vi.fn(async () => undefined);
    const outcome = await changeOwnPassword({ client, releaseAccount: release }, subject(), input());
    expect(outcome).toEqual({ ok: true, released: false, otherSessionsEnded: true });
    expect(order).toEqual(["verify", "update", "others"]);
    expect(release).not.toHaveBeenCalled();
    expect(client.verifyCurrent).toHaveBeenCalledWith("person@example.test", CURRENT);
    expect(client.updatePassword).toHaveBeenCalledWith(TOKEN, NEXT, CURRENT);
    expect(client.signOutOthers).toHaveBeenCalledWith(TOKEN);
  });

  it("a forced change: verify, update, clear the flag for the VERIFIED user's id, then end the other sessions", async () => {
    const { client, order } = fakeClient();
    const release = vi.fn(async () => void order.push("release"));
    const outcome = await changeOwnPassword(
      { client, releaseAccount: release },
      subject({ mustChangePassword: true }),
      input(),
    );
    expect(outcome).toEqual({ ok: true, released: true, otherSessionsEnded: true });
    expect(order).toEqual(["verify", "update", "release", "others"]);
    expect(release).toHaveBeenCalledExactlyOnceWith(ID);
  });

  it("a flagged account with NO admin key stops before changing anything (no loop)", async () => {
    const { client } = fakeClient();
    const outcome = await changeOwnPassword(
      { client, releaseAccount: null },
      subject({ mustChangePassword: true }),
      input(),
    );
    expect(outcome).toEqual({ ok: false, reason: "contact_administrator" });
    expect(client.verifyCurrent).not.toHaveBeenCalled();
    expect(client.updatePassword).not.toHaveBeenCalled();
  });

  it("an unflagged account does not need the admin key", async () => {
    const { client } = fakeClient();
    const outcome = await changeOwnPassword({ client, releaseAccount: null }, subject(), input());
    expect(outcome.ok).toBe(true);
  });

  it("invalid input is refused before any call to the Auth server", async () => {
    const { client } = fakeClient();
    const outcome = await changeOwnPassword(
      { client, releaseAccount: null },
      subject(),
      input({ confirm: "nope-nope-nope" }),
    );
    expect(outcome).toMatchObject({ ok: false, reason: "invalid" });
    expect(client.verifyCurrent).not.toHaveBeenCalled();
  });
});

describe("changeOwnPassword: failures are generic and safe", () => {
  it("a wrong current password and an Auth failure on update are the SAME outcome, and nothing further happens", async () => {
    const wrong = fakeClient({ verifyCurrent: vi.fn(async () => Promise.reject(new Error(CURRENT))) });
    const refused = fakeClient({ updatePassword: vi.fn(async () => Promise.reject(new Error(NEXT))) });
    const release = vi.fn();
    const a = await changeOwnPassword(
      { client: wrong.client, releaseAccount: release },
      subject({ mustChangePassword: true }),
      input(),
    );
    const b = await changeOwnPassword(
      { client: refused.client, releaseAccount: release },
      subject({ mustChangePassword: true }),
      input(),
    );
    expect(a).toEqual({ ok: false, reason: "failed" });
    expect(b).toEqual(a);
    expect(wrong.client.updatePassword).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(refused.client.signOutOthers).not.toHaveBeenCalled();
  });

  it("a user without an e-mail address cannot be verified: generic failure, nothing changed", async () => {
    const { client } = fakeClient();
    expect(await changeOwnPassword({ client, releaseAccount: null }, subject({ email: null }), input())).toEqual({
      ok: false,
      reason: "failed",
    });
    expect(client.updatePassword).not.toHaveBeenCalled();
  });

  it("if the flag cannot be cleared the password HAS changed: report that distinctly and do not claim success", async () => {
    const { client } = fakeClient();
    const outcome = await changeOwnPassword(
      { client, releaseAccount: vi.fn(async () => Promise.reject(new Error("boom"))) },
      subject({ mustChangePassword: true }),
      input(),
    );
    expect(outcome).toEqual({ ok: false, reason: "released_failed" });
    expect(client.updatePassword).toHaveBeenCalled();
  });

  it("failing to end the other sessions is reported but does not undo the change", async () => {
    const { client } = fakeClient({ signOutOthers: vi.fn(async () => Promise.reject(new Error("down"))) });
    expect(await changeOwnPassword({ client, releaseAccount: null }, subject(), input())).toEqual({
      ok: true,
      released: false,
      otherSessionsEnded: false,
    });
  });

  it("logs event names only: never a password, a token or an e-mail address", async () => {
    const log = vi.fn();
    const { client } = fakeClient({ updatePassword: vi.fn(async () => Promise.reject(new Error("x"))) });
    await changeOwnPassword({ client, releaseAccount: null, log }, subject(), input());
    const ok = fakeClient();
    await changeOwnPassword(
      { client: ok.client, releaseAccount: async () => undefined, log },
      subject({ mustChangePassword: true }),
      input(),
    );
    const text = JSON.stringify(log.mock.calls);
    for (const secret of [CURRENT, NEXT, TOKEN, "person@example.test"]) expect(text).not.toContain(secret);
    expect(log.mock.calls.every((c) => /^auth\.password\.[a-z_]+$/.test(String(c[0])) && c.length === 1)).toBe(true);
  });
});

describe("createPasswordClient: the calls it makes", () => {
  function server(respond: (url: string, init: RequestInit) => Response) {
    const calls: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      });
      return respond(String(input), init ?? {});
    }) as typeof fetch;
    return { fetchImpl, calls };
  }
  const ok = (body: unknown = {}) => new Response(JSON.stringify(body), { status: 200 });

  it("verifyCurrent signs in with the password grant, then ends that throw-away session", async () => {
    const throwaway = "throwaway-access-token-xxxxxxxxxxxxxxxx";
    const s = server((url) => (url.includes("/token") ? ok({ access_token: throwaway }) : ok()));
    const client = createPasswordClient({ baseUrl: BASE, apikey: "pub", fetchImpl: s.fetchImpl });
    await client.verifyCurrent("person@example.test", CURRENT);
    expect(s.calls.map((c) => `${c.method} ${c.url.replace(BASE, "")}`)).toEqual([
      "POST /token?grant_type=password",
      "POST /logout?scope=local",
    ]);
    expect(s.calls[0]!.body).toEqual({ email: "person@example.test", password: CURRENT });
    expect(s.calls[0]!.headers.authorization).toBeUndefined();
    expect(s.calls[0]!.headers.apikey).toBe("pub");
    expect(s.calls[1]!.headers.authorization).toBe(`Bearer ${throwaway}`);
  });

  it("verifyCurrent fails (generically) on a refused sign-in or an unexpected answer", async () => {
    for (const response of [new Response("{}", { status: 400 }), ok({ nope: 1 }), ok({ access_token: "short" })]) {
      const client = createPasswordClient({ baseUrl: BASE, fetchImpl: (async () => response.clone()) as typeof fetch });
      const error = await client.verifyCurrent("a@b.test", CURRENT).then(
        () => null,
        (e: Error) => e,
      );
      expect(error?.name).toBe("PasswordError");
      expect(error?.message).not.toContain(CURRENT);
    }
  });

  it("updatePassword is PUT /user with the user's OWN token; signOutOthers is POST /logout?scope=others with it", async () => {
    const s = server(() => ok());
    const client = createPasswordClient({ baseUrl: BASE, fetchImpl: s.fetchImpl });
    await client.updatePassword(TOKEN, NEXT);
    await client.signOutOthers(TOKEN);
    expect(s.calls[0]).toMatchObject({ method: "PUT", url: `${BASE}/user`, body: { password: NEXT } });
    expect(s.calls[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(s.calls[1]).toMatchObject({ method: "POST", url: `${BASE}/logout?scope=others` });
    expect(s.calls[1]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("a network error is the generic PasswordError and carries no secret", async () => {
    const client = createPasswordClient({
      baseUrl: BASE,
      fetchImpl: (async () => {
        throw new Error(`ECONNREFUSED ${TOKEN} ${NEXT}`);
      }) as typeof fetch,
    });
    const error = await client.updatePassword(TOKEN, NEXT).then(
      () => null,
      (e: Error) => e,
    );
    expect(error?.name).toBe("PasswordError");
    expect(error?.message).not.toContain(TOKEN);
    expect(error?.message).not.toContain(NEXT);
  });
});

describe("the flow types", () => {
  it("ChangePasswordDeps needs only a client, a release function (or null) and an optional logger", () => {
    const deps: ChangePasswordDeps = { client: fakeClient().client, releaseAccount: null };
    expect(Object.keys(deps).sort()).toEqual(["client", "releaseAccount"]);
  });
});
