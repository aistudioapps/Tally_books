import { describe, expect, it, vi } from "vitest";
import {
  completePasswordReset,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  requestPasswordReset,
  signUpWithEmail,
  validateEmail,
  validateNewPassword,
  validateSignUp,
  verifyEmailLink,
  type FlowAuthPort,
  type ResetDeps,
} from "./flows.server";

const NOW = 1_800_000_000;
const GOOD_PASSWORD = "correct horse battery staple";
const HASH = "a".repeat(40);
const USER_ID = "3f0c6a52-8d1e-4d8e-9a43-0b6f8f1d2c11";

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}
function jwt(payload: unknown): string {
  return `${b64url({ alg: "none" })}.${b64url(payload)}.sig`;
}
const LINK_TOKEN = jwt({ amr: [{ method: "otp", timestamp: NOW }] });
const PASSWORD_TOKEN = jwt({ amr: [{ method: "password", timestamp: NOW }] });

function port(overrides: Partial<FlowAuthPort> = {}): FlowAuthPort & {
  signUp: ReturnType<typeof vi.fn>;
  resetPasswordForEmail: ReturnType<typeof vi.fn>;
  verifyOtp: ReturnType<typeof vi.fn>;
  admin: { signOut: ReturnType<typeof vi.fn> };
} {
  return {
    signUp: vi.fn().mockResolvedValue({ data: {}, error: null }),
    resetPasswordForEmail: vi.fn().mockResolvedValue({ data: {}, error: null }),
    verifyOtp: vi.fn().mockResolvedValue({
      data: { session: { access_token: LINK_TOKEN, refresh_token: "r", expires_in: 3600 } },
      error: null,
    }),
    admin: { signOut: vi.fn().mockResolvedValue({ error: null }) },
    ...overrides,
  } as never;
}

describe("validateSignUp", () => {
  const good = {
    email: " Person@Example.COM ",
    fullName: "  Asha   Rao ",
    password: GOOD_PASSWORD,
    confirm: GOOD_PASSWORD,
  };

  it("normalises the address and the name", () => {
    expect(validateSignUp(good)).toEqual({
      ok: true,
      value: { email: "person@example.com", fullName: "Asha Rao", password: GOOD_PASSWORD },
    });
  });

  it("line breaks in the name are flattened to one space, never kept (the name is later used in e-mail text)", () => {
    expect(validateSignUp({ ...good, fullName: "A\r\nB\u2028C" })).toMatchObject({
      ok: true,
      value: { fullName: "A B C" },
    });
  });

  it("a password is never trimmed or changed", () => {
    const spaced = `  ${GOOD_PASSWORD}  `;
    const result = validateSignUp({ ...good, password: spaced, confirm: spaced });
    expect(result).toMatchObject({ ok: true, value: { password: spaced } });
  });

  it.each([
    ["not an address", { email: "nobody" }, "email"],
    ["a non-string address", { email: 42 }, "email"],
    ["an empty name", { fullName: "   " }, "fullName"],
    ["a name with a NUL character", { fullName: "A\u0000B" }, "fullName"],
    ["a name with DEL", { fullName: "A\u007fB" }, "fullName"],
    ["a 121-character name", { fullName: "x".repeat(121) }, "fullName"],
    ["a short password", { password: "short", confirm: "short" }, "password"],
    ["a mismatched confirmation", { confirm: `${GOOD_PASSWORD}!` }, "confirm"],
  ])("refuses %s", (_name, patch, field) => {
    const result = validateSignUp({ ...good, ...patch });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(Object.keys(result.errors)).toContain(field);
  });

  it("the password limits are 12 and 256 characters", () => {
    expect(PASSWORD_MIN_LENGTH).toBe(12);
    expect(PASSWORD_MAX_LENGTH).toBe(256);
    const min = "p".repeat(PASSWORD_MIN_LENGTH);
    const max = "p".repeat(PASSWORD_MAX_LENGTH);
    expect(validateNewPassword(min, min).ok).toBe(true);
    expect(validateNewPassword(max, max).ok).toBe(true);
    expect(validateNewPassword(min.slice(1), min.slice(1)).ok).toBe(false);
    expect(validateNewPassword(`${max}p`, `${max}p`).ok).toBe(false);
  });

  it("an error message never contains the password", () => {
    const secret = "tiny-secret";
    const result = validateSignUp({ ...good, password: secret, confirm: secret });
    expect(JSON.stringify(result)).not.toContain(secret);
  });
});

describe("validateEmail / validateNewPassword", () => {
  it("validateEmail lower-cases and trims", () => {
    expect(validateEmail("  A@B.Test ")).toEqual({ ok: true, value: "a@b.test" });
    expect(validateEmail("a b@c.test").ok).toBe(false);
    expect(validateEmail(undefined).ok).toBe(false);
  });

  it("validateNewPassword needs a matching confirmation", () => {
    expect(validateNewPassword(GOOD_PASSWORD, GOOD_PASSWORD)).toEqual({ ok: true, value: GOOD_PASSWORD });
    expect(validateNewPassword(GOOD_PASSWORD, "different password!")).toMatchObject({ ok: false });
    expect(validateNewPassword(undefined, undefined)).toMatchObject({ ok: false });
  });
});

describe("signUpWithEmail", () => {
  const input = { email: "a@b.test", fullName: "Asha", password: GOOD_PASSWORD };

  it("passes the name as metadata and reports `sent`", async () => {
    const auth = port();
    expect(await signUpWithEmail({ auth }, input)).toBe("sent");
    expect(auth.signUp).toHaveBeenCalledWith({
      email: "a@b.test",
      password: GOOD_PASSWORD,
      options: { data: { full_name: "Asha" } },
    });
  });

  it("passes the confirmation redirect only when given", async () => {
    const auth = port();
    await signUpWithEmail({ auth }, input, { emailRedirectTo: "http://localhost:3000/login" });
    expect(auth.signUp.mock.calls[0]?.[0].options).toEqual({
      data: { full_name: "Asha" },
      emailRedirectTo: "http://localhost:3000/login",
    });
  });

  it("an address that already exists, a rate limit, a 500 and a thrown error ALL answer `sent` (no enumeration)", async () => {
    for (const error of [
      { code: "user_already_exists" },
      { code: "over_email_send_rate_limit" },
      { code: "unexpected_failure" },
      { name: "AuthRetryableFetchError" },
    ]) {
      expect(
        await signUpWithEmail({ auth: port({ signUp: vi.fn().mockResolvedValue({ data: null, error }) }) }, input),
      ).toBe("sent");
    }
    const throwing = port({ signUp: vi.fn().mockRejectedValue(new Error("boom")) });
    expect(await signUpWithEmail({ auth: throwing }, input)).toBe("sent");
  });

  it("reports a refused password and a closed registration, and nothing else", async () => {
    const weak = port({ signUp: vi.fn().mockResolvedValue({ data: null, error: { code: "weak_password" } }) });
    expect(await signUpWithEmail({ auth: weak }, input)).toBe("weak_password");
    const weakByName = port({
      signUp: vi.fn().mockResolvedValue({ data: null, error: { name: "AuthWeakPasswordError" } }),
    });
    expect(await signUpWithEmail({ auth: weakByName }, input)).toBe("weak_password");
    const closed = port({ signUp: vi.fn().mockResolvedValue({ data: null, error: { code: "signup_disabled" } }) });
    expect(await signUpWithEmail({ auth: closed }, input)).toBe("closed");
  });

  it("logs event names and error classes only: no address, name or password", async () => {
    const lines: unknown[] = [];
    const log = (event: string, fields?: unknown) => lines.push([event, fields]);
    await signUpWithEmail({ auth: port(), log }, input);
    await signUpWithEmail(
      {
        auth: port({ signUp: vi.fn().mockResolvedValue({ data: null, error: { code: "user_already_exists" } }) }),
        log,
      },
      input,
    );
    const text = JSON.stringify(lines);
    expect(text).toContain("auth.signup.requested");
    expect(text).not.toContain("a@b.test");
    expect(text).not.toContain("Asha");
    expect(text).not.toContain(GOOD_PASSWORD);
  });
});

describe("requestPasswordReset", () => {
  it("asks the Auth server and returns nothing, whatever happened", async () => {
    const ok = port();
    await expect(requestPasswordReset({ auth: ok }, "a@b.test")).resolves.toBeUndefined();
    expect(ok.resetPasswordForEmail).toHaveBeenCalledWith("a@b.test", {});
    const refused = port({ resetPasswordForEmail: vi.fn().mockResolvedValue({ data: null, error: { code: "x" } }) });
    await expect(requestPasswordReset({ auth: refused }, "a@b.test")).resolves.toBeUndefined();
    const thrown = port({ resetPasswordForEmail: vi.fn().mockRejectedValue(new Error("down")) });
    await expect(
      requestPasswordReset({ auth: thrown }, "a@b.test", { redirectTo: "http://x.test/" }),
    ).resolves.toBeUndefined();
  });
});

describe("verifyEmailLink", () => {
  it("signup: confirms, signs nobody in (the minted session is revoked), returns no tokens", async () => {
    const auth = port();
    const outcome = await verifyEmailLink({ auth }, { tokenHash: HASH, type: "signup" });
    expect(outcome).toEqual({ ok: true, purpose: "signup" });
    expect(auth.verifyOtp).toHaveBeenCalledWith({ token_hash: HASH, type: "signup" });
    expect(auth.admin.signOut).toHaveBeenCalledWith(LINK_TOKEN, "local");
  });

  it("`email` (newer template name) behaves like signup", async () => {
    const outcome = await verifyEmailLink({ auth: port() }, { tokenHash: HASH, type: "email" });
    expect(outcome).toEqual({ ok: true, purpose: "signup" });
  });

  it("signup: a failing revocation does not fail the confirmation", async () => {
    const auth = port({ admin: { signOut: vi.fn().mockRejectedValue(new Error("down")) } });
    expect(await verifyEmailLink({ auth }, { tokenHash: HASH, type: "signup" })).toEqual({
      ok: true,
      purpose: "signup",
    });
  });

  it("recovery: returns the tokens for the httpOnly cookies and revokes nothing yet", async () => {
    const auth = port();
    const outcome = await verifyEmailLink({ auth }, { tokenHash: HASH, type: "recovery" });
    expect(outcome).toEqual({
      ok: true,
      purpose: "recovery",
      tokens: { accessToken: LINK_TOKEN, refreshToken: "r", expiresIn: 3600 },
    });
    expect(auth.admin.signOut).not.toHaveBeenCalled();
  });

  it.each([
    ["no hash", { tokenHash: undefined, type: "signup" }],
    ["a short hash", { tokenHash: "abc", type: "signup" }],
    ["a hash with a slash", { tokenHash: `${"a".repeat(30)}/../x`, type: "signup" }],
    ["a 300-character hash", { tokenHash: "a".repeat(300), type: "signup" }],
    ["an unknown type", { tokenHash: HASH, type: "magiclink" }],
    ["invite as a type", { tokenHash: HASH, type: "invite" }],
    ["email_change as a type", { tokenHash: HASH, type: "email_change" }],
    ["no type", { tokenHash: HASH, type: null }],
  ])("%s is refused without calling the Auth server", async (_name, raw) => {
    const auth = port();
    expect(await verifyEmailLink({ auth }, raw)).toEqual({ ok: false });
    expect(auth.verifyOtp).not.toHaveBeenCalled();
  });

  it("an expired / used / unknown link, an empty session and a thrown error are all `{ ok: false }`", async () => {
    const refused = port({
      verifyOtp: vi.fn().mockResolvedValue({ data: { session: null }, error: { code: "otp_expired" } }),
    });
    expect(await verifyEmailLink({ auth: refused }, { tokenHash: HASH, type: "recovery" })).toEqual({ ok: false });
    const noSession = port({ verifyOtp: vi.fn().mockResolvedValue({ data: { session: null }, error: null }) });
    expect(await verifyEmailLink({ auth: noSession }, { tokenHash: HASH, type: "signup" })).toEqual({ ok: false });
    const thrown = port({ verifyOtp: vi.fn().mockRejectedValue(new Error("down")) });
    expect(await verifyEmailLink({ auth: thrown }, { tokenHash: HASH, type: "signup" })).toEqual({ ok: false });
  });

  it("never logs the token hash or a token", async () => {
    const lines: string[] = [];
    const log = (event: string, fields?: unknown) => lines.push(JSON.stringify([event, fields]));
    await verifyEmailLink({ auth: port(), log }, { tokenHash: HASH, type: "recovery" });
    await verifyEmailLink({ auth: port(), log }, { tokenHash: HASH, type: "signup" });
    const text = lines.join("\n");
    expect(text).not.toContain(HASH);
    expect(text).not.toContain(LINK_TOKEN);
  });
});

describe("completePasswordReset", () => {
  function deps(overrides: Partial<ResetDeps> = {}, response?: Response) {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(() =>
        Promise.resolve(response ?? new Response(JSON.stringify({ id: USER_ID }), { status: 200 })),
      );
    const auth = port();
    const value: ResetDeps = {
      auth,
      baseUrl: "http://auth.test/",
      apikey: "pub-key",
      fetchImpl,
      nowSeconds: () => NOW,
      ...overrides,
    };
    return { value, fetchImpl, auth };
  }

  it("changes the password with the user's own token, then revokes the others and itself", async () => {
    const { value, fetchImpl, auth } = deps();
    expect(await completePasswordReset(value, LINK_TOKEN, GOOD_PASSWORD)).toBe(true);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe("http://auth.test/user");
    expect(init?.method).toBe("PUT");
    expect(init?.headers).toMatchObject({ authorization: `Bearer ${LINK_TOKEN}`, apikey: "pub-key" });
    expect(init?.redirect).toBe("error");
    expect(JSON.parse(String(init?.body))).toEqual({ password: GOOD_PASSWORD });
    expect(auth.admin.signOut.mock.calls).toEqual([
      [LINK_TOKEN, "others"],
      [LINK_TOKEN, "local"],
    ]);
  });

  it("an ordinary password session may NOT use the reset path: nothing is sent", async () => {
    const { value, fetchImpl, auth } = deps();
    expect(await completePasswordReset(value, PASSWORD_TOKEN, GOOD_PASSWORD)).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(auth.admin.signOut).not.toHaveBeenCalled();
  });

  it("a recovery session older than 15 minutes is refused", async () => {
    const { value, fetchImpl } = deps({ nowSeconds: () => NOW + 15 * 60 + 1 });
    expect(await completePasswordReset(value, LINK_TOKEN, GOOD_PASSWORD)).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("a password outside the length limits is refused before any request", async () => {
    const { value, fetchImpl } = deps();
    expect(await completePasswordReset(value, LINK_TOKEN, "short")).toBe(false);
    expect(await completePasswordReset(value, LINK_TOKEN, "p".repeat(PASSWORD_MAX_LENGTH + 1))).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("when the Auth server refuses the change (two-step account, weak password, 4xx) nothing is revoked", async () => {
    const { value, auth } = deps({}, new Response(JSON.stringify({ code: "insufficient_aal" }), { status: 400 }));
    expect(await completePasswordReset(value, LINK_TOKEN, GOOD_PASSWORD)).toBe(false);
    expect(auth.admin.signOut).not.toHaveBeenCalled();
  });

  it("an unexpected success body, or a network error, is a failure", async () => {
    const odd = deps({}, new Response(JSON.stringify({ hello: 1 }), { status: 200 }));
    expect(await completePasswordReset(odd.value, LINK_TOKEN, GOOD_PASSWORD)).toBe(false);
    const down = deps({ fetchImpl: vi.fn<typeof fetch>().mockRejectedValue(new Error("down")) });
    expect(await completePasswordReset(down.value, LINK_TOKEN, GOOD_PASSWORD)).toBe(false);
  });

  it("the password is changed even if revoking the other sessions fails; the failure is logged by class", async () => {
    const lines: string[] = [];
    const { value } = deps({
      auth: port({ admin: { signOut: vi.fn().mockRejectedValue(new Error("down")) } }),
      log: (event) => lines.push(event),
    });
    expect(await completePasswordReset(value, LINK_TOKEN, GOOD_PASSWORD)).toBe(true);
    expect(lines).toEqual(
      expect.arrayContaining([
        "auth.reset.revoke_others_failed",
        "auth.reset.revoke_own_failed",
        "auth.reset.completed",
      ]),
    );
  });

  it("never logs the password or the token", async () => {
    const lines: string[] = [];
    const { value } = deps({ log: (event, fields) => lines.push(JSON.stringify([event, fields])) });
    await completePasswordReset(value, LINK_TOKEN, GOOD_PASSWORD);
    const text = lines.join("\n");
    expect(text).not.toContain(GOOD_PASSWORD);
    expect(text).not.toContain(LINK_TOKEN);
  });
});
