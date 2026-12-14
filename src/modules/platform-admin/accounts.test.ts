import { describe, expect, it, vi } from "vitest";
import { AdminApiError, type AdminApi, type AuthUserSummary } from "@/lib/auth/admin-api.server";
import { issueVerifiedUser, type VerifiedUser } from "@/lib/auth/verified-user.server";
import {
  LOOKUP_MAX_PAGES,
  MESSAGES,
  USERS_PER_PAGE,
  createAccountSchema,
  createPlatformAdminAccounts,
  pageNumber,
  targetSchema,
  type AccountsDeps,
} from "./accounts";
import { readSignupStatus } from "./overview";

const ADMIN_ID = "3f0c6a52-8d1e-4d8e-9a43-0b6f8f1d2c11";
const TARGET_ID = "11111111-1111-4111-8111-111111111111";
const FIXED_PASSWORD = "Fixed-Temp-Pass-9!x";

const admin = (): VerifiedUser =>
  issueVerifiedUser({ id: ADMIN_ID, email: "owner@example.test", emailConfirmed: true });

const summary = (over: Partial<AuthUserSummary> = {}): AuthUserSummary => ({
  id: TARGET_ID,
  email: "person@example.test",
  fullName: "Person Example",
  confirmed: true,
  createdAt: null,
  lastSignInAt: null,
  mustChangePassword: true,
  ...over,
});

function setup(overrides: Partial<AdminApi> = {}, depsOver: Partial<AccountsDeps> = {}) {
  const api: AdminApi = {
    createAuthUser: vi.fn(async () => summary()),
    setTemporaryPassword: vi.fn(async () => undefined),
    listAuthUsers: vi.fn(async () => ({ users: [summary()], userCount: 1 })),
    clearMustChangePassword: vi.fn(async () => undefined),
    ...overrides,
  };
  const notify = vi.fn(async () => undefined);
  const log = vi.fn();
  const deps: AccountsDeps = {
    api,
    generatePassword: () => FIXED_PASSWORD,
    isAdmin: () => true,
    notify,
    log,
    ...depsOver,
  };
  return { api, notify, log, accounts: createPlatformAdminAccounts(deps) };
}

describe("input validation (zod)", () => {
  it("trims and lower-cases the e-mail address and trims the name", () => {
    expect(createAccountSchema.parse({ email: "  New.Person@Example.TEST ", fullName: "  Ada Lovelace  " })).toEqual({
      email: "new.person@example.test",
      fullName: "Ada Lovelace",
    });
  });

  it.each([
    ["no e-mail", { email: "", fullName: "A" }],
    ["not an e-mail", { email: "not-an-email", fullName: "A" }],
    ["two addresses", { email: "a@b.test,c@d.test", fullName: "A" }],
    ["an e-mail over 254 characters", { email: `${"a".repeat(250)}@b.test`, fullName: "A" }],
    ["no name", { email: "a@b.test", fullName: "" }],
    ["a blank name", { email: "a@b.test", fullName: "   " }],
    ["a name over 120 characters", { email: "a@b.test", fullName: "x".repeat(121) }],
    ["a control character in the name", { email: "a@b.test", fullName: "Bad\u0007Name" }],
    ["a new line in the name", { email: "a@b.test", fullName: "Two\nLines" }],
    ["a non-string e-mail", { email: ["a@b.test"], fullName: "A" }],
    ["missing fields", {}],
    ["null", null],
  ])("rejects %s", (_name, raw) => {
    expect(createAccountSchema.safeParse(raw).success).toBe(false);
  });

  it("accepts a 120-character name and non-Latin names", () => {
    expect(createAccountSchema.safeParse({ email: "a@b.test", fullName: "x".repeat(120) }).success).toBe(true);
    expect(createAccountSchema.safeParse({ email: "a@b.test", fullName: "अनिता शर्मा" }).success).toBe(true);
  });

  it("the target id must be a UUID", () => {
    expect(targetSchema.safeParse({ targetId: TARGET_ID }).success).toBe(true);
    for (const bad of ["", "abc", `${TARGET_ID}x`, "../x", "1; DROP TABLE users", 5, null, undefined]) {
      expect(targetSchema.safeParse({ targetId: bad }).success, String(bad)).toBe(false);
    }
  });

  it("pageNumber accepts 1..1000 and treats everything else as page 1", () => {
    expect(pageNumber("3")).toBe(3);
    expect(pageNumber("1000")).toBe(1000);
    for (const bad of [undefined, "", "0", "-1", "1001", "2.5", "abc", "07", "99999", ["2"], 2]) {
      expect(pageNumber(bad), String(bad)).toBe(1);
    }
  });
});

describe("createAccount", () => {
  it("creates the account with a generated temporary password and returns it ONCE, in the result only", async () => {
    const { accounts, api } = setup();
    const result = await accounts.createAccount(admin(), {
      email: " Person@Example.test ",
      fullName: "Person Example",
    });
    expect(result).toEqual({
      ok: true,
      value: {
        id: TARGET_ID,
        email: "person@example.test",
        fullName: "Person Example",
        temporaryPassword: FIXED_PASSWORD,
      },
    });
    expect(api.createAuthUser).toHaveBeenCalledExactlyOnceWith({
      email: "person@example.test",
      fullName: "Person Example",
      temporaryPassword: FIXED_PASSWORD,
    });
  });

  it("logs and alerts with the TARGET ID ONLY: no e-mail, no name, no password", async () => {
    const { accounts, notify, log } = setup();
    await accounts.createAccount(admin(), { email: "person@example.test", fullName: "Person Example" });
    expect(notify).toHaveBeenCalledExactlyOnceWith({ kind: "admin_account_created", detail: { targetId: TARGET_ID } });
    expect(log).toHaveBeenCalledExactlyOnceWith("admin.account_created", { targetId: TARGET_ID });
    const everything = JSON.stringify([notify.mock.calls, log.mock.calls]);
    for (const secret of [FIXED_PASSWORD, "person@example.test", "Person Example"])
      expect(everything).not.toContain(secret);
  });

  it("is refused when the caller is not (any longer) a platform administrator: nothing is created", async () => {
    const { accounts, api, notify } = setup({}, { isAdmin: () => false });
    expect(await accounts.createAccount(admin(), { email: "a@b.test", fullName: "A" })).toEqual({
      ok: false,
      error: MESSAGES.notAllowed,
    });
    expect(api.createAuthUser).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("is refused for a hand-built user object (the verified brand is required)", async () => {
    const { accounts } = setup();
    await expect(
      accounts.createAccount({ id: ADMIN_ID } as never, { email: "a@b.test", fullName: "A" }),
    ).rejects.toThrow(TypeError);
  });

  it("says so when the administrator key is not configured (feature off)", async () => {
    const { accounts, notify } = setup({}, { api: null });
    expect(await accounts.createAccount(admin(), { email: "a@b.test", fullName: "A" })).toEqual({
      ok: false,
      error: MESSAGES.keyOff,
    });
    expect(notify).not.toHaveBeenCalled();
  });

  it("invalid input never reaches the Auth server", async () => {
    const { accounts, api } = setup();
    expect(await accounts.createAccount(admin(), { email: "nope", fullName: "A" })).toEqual({
      ok: false,
      error: MESSAGES.invalid,
    });
    expect(api.createAuthUser).not.toHaveBeenCalled();
  });

  it.each([
    ["conflict", MESSAGES.exists],
    ["refused", MESSAGES.keyRefused],
    ["unavailable", MESSAGES.unavailable],
    ["failed", MESSAGES.failed],
    ["bad_response", MESSAGES.failed],
    ["not_found", MESSAGES.notFound],
  ] as const)("an Auth '%s' answer becomes a fixed, harmless message and no alert", async (kind, message) => {
    const { accounts, notify } = setup({ createAuthUser: vi.fn(async () => Promise.reject(new AdminApiError(kind))) });
    expect(await accounts.createAccount(admin(), { email: "a@b.test", fullName: "A" })).toEqual({
      ok: false,
      error: message,
    });
    expect(notify).not.toHaveBeenCalled();
  });

  it("an unexpected error is the generic failure and leaks nothing", async () => {
    const { accounts } = setup({
      createAuthUser: vi.fn(async () => Promise.reject(new Error(`secret ${FIXED_PASSWORD}`))),
    });
    const result = await accounts.createAccount(admin(), { email: "a@b.test", fullName: "A" });
    expect(result).toEqual({ ok: false, error: MESSAGES.failed });
  });

  it("a failing alert or log never hides the result (the account exists; the one-time password must be shown)", async () => {
    const { accounts } = setup(
      {},
      {
        notify: vi.fn(async () => Promise.reject(new Error("smtp down"))),
        log: vi.fn(() => {
          throw new Error("log down");
        }),
      },
    );
    const result = await accounts.createAccount(admin(), { email: "a@b.test", fullName: "A B" });
    expect(result.ok).toBe(true);
  });
});

describe("issueTemporaryPassword (the target id comes from the browser)", () => {
  it("sets a new temporary password for an account that is in the Auth list, and alerts with the target id only", async () => {
    const { accounts, api, notify } = setup();
    const result = await accounts.issueTemporaryPassword(admin(), { targetId: TARGET_ID.toUpperCase() });
    expect(result).toEqual({
      ok: true,
      value: { id: TARGET_ID, email: "person@example.test", temporaryPassword: FIXED_PASSWORD },
    });
    expect(api.setTemporaryPassword).toHaveBeenCalledExactlyOnceWith(TARGET_ID, FIXED_PASSWORD);
    expect(notify).toHaveBeenCalledExactlyOnceWith({ kind: "admin_password_reset", detail: { targetId: TARGET_ID } });
    expect(JSON.stringify(notify.mock.calls)).not.toContain("person@example.test");
  });

  it.each(["", "not-a-uuid", "../x", `${TARGET_ID}; DROP`, 12, null, undefined])(
    "a malformed target %j is 'not found' and nothing is looked up or changed",
    async (bad) => {
      const { accounts, api } = setup();
      expect(await accounts.issueTemporaryPassword(admin(), { targetId: bad })).toEqual({
        ok: false,
        error: MESSAGES.notFound,
      });
      expect(api.listAuthUsers).not.toHaveBeenCalled();
      expect(api.setTemporaryPassword).not.toHaveBeenCalled();
    },
  );

  it("a well-formed id that is NOT in the Auth list is 'not found': no password is set", async () => {
    const { accounts, api, notify } = setup({
      listAuthUsers: vi.fn(async () => ({
        users: [summary({ id: "22222222-2222-4222-8222-222222222222" })],
        userCount: 1,
      })),
    });
    expect(await accounts.issueTemporaryPassword(admin(), { targetId: TARGET_ID })).toEqual({
      ok: false,
      error: MESSAGES.notFound,
    });
    expect(api.setTemporaryPassword).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("finds the account on a later page of the list (pages of 200, bounded)", async () => {
    const filler = (n: number) =>
      Array.from({ length: 200 }, (_, i) =>
        summary({ id: `00000000-0000-4000-8000-${String(n * 1000 + i).padStart(12, "0")}` }),
      );
    const listAuthUsers = vi.fn(async ({ page }: { page: number; perPage: number }) =>
      page < 3 ? { users: filler(page), userCount: 450 } : { users: [summary()], userCount: 450 },
    );
    const { accounts, api } = setup({ listAuthUsers });
    const result = await accounts.issueTemporaryPassword(admin(), { targetId: TARGET_ID });
    expect(result.ok).toBe(true);
    expect(listAuthUsers).toHaveBeenCalledTimes(3);
    expect(listAuthUsers.mock.calls.map((c) => c[0].page)).toEqual([1, 2, 3]);
    expect(api.setTemporaryPassword).toHaveBeenCalledOnce();
  });

  it("gives up after the page bound instead of scanning forever", async () => {
    const listAuthUsers = vi.fn(async ({ page }: { page: number; perPage: number }) => ({
      users: Array.from({ length: 200 }, (_, i) =>
        summary({ id: `00000000-0000-4000-8000-${String(page * 1000 + i).padStart(12, "0")}` }),
      ),
      userCount: 99999,
    }));
    const { accounts } = setup({ listAuthUsers });
    expect(await accounts.issueTemporaryPassword(admin(), { targetId: TARGET_ID })).toEqual({
      ok: false,
      error: MESSAGES.notFound,
    });
    expect(listAuthUsers).toHaveBeenCalledTimes(LOOKUP_MAX_PAGES);
  });

  it("is refused for a non-administrator, and when the key is off", async () => {
    const refused = setup({}, { isAdmin: () => false });
    expect(await refused.accounts.issueTemporaryPassword(admin(), { targetId: TARGET_ID })).toEqual({
      ok: false,
      error: MESSAGES.notAllowed,
    });
    expect(refused.api.listAuthUsers).not.toHaveBeenCalled();
    const off = setup({}, { api: null });
    expect(await off.accounts.issueTemporaryPassword(admin(), { targetId: TARGET_ID })).toEqual({
      ok: false,
      error: MESSAGES.keyOff,
    });
  });

  it("an Auth failure while setting the password is a fixed message and no alert", async () => {
    const { accounts, notify } = setup({
      setTemporaryPassword: vi.fn(async () => Promise.reject(new AdminApiError("unavailable"))),
    });
    expect(await accounts.issueTemporaryPassword(admin(), { targetId: TARGET_ID })).toEqual({
      ok: false,
      error: MESSAGES.unavailable,
    });
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("listUsers", () => {
  it("returns one page of the allowed fields, 50 per page", async () => {
    const { accounts, api } = setup();
    const result = await accounts.listUsers(admin(), "2");
    expect(result).toMatchObject({ ok: true, value: { page: 2, perPage: USERS_PER_PAGE, userCount: 1 } });
    expect(api.listAuthUsers).toHaveBeenCalledExactlyOnceWith({ page: 2, perPage: USERS_PER_PAGE });
  });

  it("is refused for a non-administrator and when the key is off", async () => {
    expect(await setup({}, { isAdmin: () => false }).accounts.listUsers(admin(), "1")).toEqual({
      ok: false,
      error: MESSAGES.notAllowed,
    });
    expect(await setup({}, { api: null }).accounts.listUsers(admin(), "1")).toEqual({
      ok: false,
      error: MESSAGES.keyOff,
    });
  });
});

describe("readSignupStatus (fail closed)", () => {
  const respond = (status: number, body: unknown) =>
    (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  const read = (fetchImpl: typeof fetch) => readSignupStatus({ baseUrl: "http://auth.test", fetchImpl });

  it("reports what the Auth server says", async () => {
    expect(await read(respond(200, { disable_signup: false }))).toEqual({ state: "open", checked: true });
    expect(await read(respond(200, { disable_signup: true }))).toEqual({ state: "closed", checked: true });
  });

  it.each([
    ["a server error", respond(500, {})],
    ["an unexpected shape", respond(200, { other: 1 })],
    ["a non-boolean value", respond(200, { disable_signup: "false" })],
    [
      "a network error",
      (async () => {
        throw new Error("down");
      }) as unknown as typeof fetch,
    ],
  ])("%s is 'closed', and says it could not be checked", async (_name, fetchImpl) => {
    expect(await read(fetchImpl)).toEqual({ state: "closed", checked: false });
  });
});
