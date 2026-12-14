import { describe, expect, it, vi } from "vitest";
import {
  AUTH_SETTINGS_CLOSED,
  AUTH_SETTINGS_FAILURE_TTL_MS,
  AUTH_SETTINGS_TTL_MS,
  createAuthSettingsReader,
  parseAuthSettings,
} from "./auth-settings.server";

const OPEN_BODY = { disable_signup: false, mailer_autoconfirm: false, external: { email: true } };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("parseAuthSettings", () => {
  it("is open only for: e-mail enabled, sign-up enabled, confirmation REQUIRED", () => {
    expect(parseAuthSettings(OPEN_BODY)).toEqual({ signupOpen: true, emailAuthEnabled: true });
  });

  it("the default local stack (sign-up disabled) is closed", () => {
    expect(parseAuthSettings({ ...OPEN_BODY, disable_signup: true })).toEqual({
      signupOpen: false,
      emailAuthEnabled: true,
    });
  });

  it("auto-confirm counts as closed (an unconfirmed stranger would otherwise look confirmed)", () => {
    expect(parseAuthSettings({ ...OPEN_BODY, mailer_autoconfirm: true }).signupOpen).toBe(false);
  });

  it("e-mail login switched off is closed", () => {
    expect(parseAuthSettings({ ...OPEN_BODY, external: { email: false } })).toEqual({
      signupOpen: false,
      emailAuthEnabled: false,
    });
  });

  it.each([
    ["null", null],
    ["a string", "open"],
    ["an array", []],
    ["empty", {}],
    ["missing external", { disable_signup: false, mailer_autoconfirm: false }],
    [
      "strings instead of booleans",
      { disable_signup: "false", mailer_autoconfirm: "false", external: { email: "true" } },
    ],
    ["a missing flag", { mailer_autoconfirm: false, external: { email: true } }],
  ])("%s is closed", (_name, body) => {
    expect(parseAuthSettings(body)).toEqual(AUTH_SETTINGS_CLOSED);
  });

  it("returns frozen values", () => {
    expect(Object.isFrozen(parseAuthSettings(OPEN_BODY))).toBe(true);
    expect(Object.isFrozen(AUTH_SETTINGS_CLOSED)).toBe(true);
  });
});

describe("createAuthSettingsReader", () => {
  it("asks GET {base}/settings, sends the publishable key, never follows redirects", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(OPEN_BODY));
    const reader = createAuthSettingsReader({ baseUrl: "http://auth.test/", apikey: "pub-key", fetchImpl });
    expect(await reader.get()).toEqual({ signupOpen: true, emailAuthEnabled: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe("http://auth.test/settings");
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("error");
    expect(init?.headers).toEqual({ apikey: "pub-key" });
  });

  it("caches a good answer for 60 seconds, then asks again", async () => {
    let clock = 1_000;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() => Promise.resolve(jsonResponse(OPEN_BODY)));
    const reader = createAuthSettingsReader({ baseUrl: "http://auth.test", fetchImpl, now: () => clock });
    await reader.get();
    clock += AUTH_SETTINGS_TTL_MS - 1;
    await reader.get();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    clock += 1;
    await reader.get();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("a policy change is seen after the cache expires", async () => {
    let clock = 0;
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(OPEN_BODY))
      .mockResolvedValueOnce(jsonResponse({ ...OPEN_BODY, disable_signup: true }));
    const reader = createAuthSettingsReader({ baseUrl: "http://auth.test", fetchImpl, now: () => clock });
    expect((await reader.get()).signupOpen).toBe(true);
    clock += AUTH_SETTINGS_TTL_MS;
    expect((await reader.get()).signupOpen).toBe(false);
  });

  it("fails CLOSED on a network error, and retries after 10 seconds, not 60", async () => {
    let clock = 0;
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("ECONNREFUSED"))
      .mockResolvedValueOnce(jsonResponse(OPEN_BODY));
    const reader = createAuthSettingsReader({ baseUrl: "http://auth.test", fetchImpl, now: () => clock });
    expect(await reader.get()).toEqual(AUTH_SETTINGS_CLOSED);
    clock += AUTH_SETTINGS_FAILURE_TTL_MS - 1;
    expect(await reader.get()).toEqual(AUTH_SETTINGS_CLOSED);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    clock += 1;
    expect((await reader.get()).signupOpen).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["an HTTP error", () => Promise.resolve(jsonResponse(OPEN_BODY, 500))],
    ["a non-JSON body", () => Promise.resolve(new Response("<html>", { status: 200 }))],
    ["an unexpected shape", () => Promise.resolve(jsonResponse({ hello: "world" }))],
  ])("fails closed on %s", async (_name, answer) => {
    const reader = createAuthSettingsReader({ baseUrl: "http://auth.test", fetchImpl: vi.fn<typeof fetch>(answer) });
    expect(await reader.get()).toEqual(AUTH_SETTINGS_CLOSED);
  });

  it("concurrent callers share one request", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() => Promise.resolve(jsonResponse(OPEN_BODY)));
    const reader = createAuthSettingsReader({ baseUrl: "http://auth.test", fetchImpl });
    const answers = await Promise.all([reader.get(), reader.get(), reader.get()]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(answers.every((a) => a.signupOpen)).toBe(true);
  });

  it("reset() forgets the cache", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() => Promise.resolve(jsonResponse(OPEN_BODY)));
    const reader = createAuthSettingsReader({ baseUrl: "http://auth.test", fetchImpl });
    await reader.get();
    reader.reset();
    await reader.get();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
