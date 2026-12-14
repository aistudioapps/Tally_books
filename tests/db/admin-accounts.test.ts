/**
 * Administrator-created accounts, temporary passwords and the forced password change (D-062), against the REAL local
 * Auth service (GoTrue) and PostgreSQL: no fake auth, no mocked database (project hard rule 14).
 *
 * The code under test is the application's own: `createAdminApi` (the one module that holds the Auth admin key, here given
 * a service-role JWT that the HARNESS mints from the local-only secret), the session core, the password-change flow and
 * the database boundary. The harness itself (cleanup only) also calls GoTrue's admin API directly, because the module
 * deliberately has no delete operation.
 */
import { createHmac, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AdminApiError, createAdminApi, type AdminApi } from "../../src/lib/auth/admin-api.server";
import { createAuthClient } from "../../src/lib/auth/auth-client.server";
import { cookieNames, type SessionCookieOptions } from "../../src/lib/auth/cookies";
import { PasswordChangeRequiredError } from "../../src/lib/auth/errors";
import { changeOwnPassword, createPasswordClient } from "../../src/lib/auth/password.server";
import {
  resolveVerifiedUser,
  signInWithPassword,
  verifyAccessToken,
  type CookieJar,
  type SessionDeps,
} from "../../src/lib/auth/session.server";
import { generateTemporaryPassword } from "../../src/lib/auth/temp-password";
import { disconnectPrismaForTests } from "../../src/lib/db/client.server";
import { provisionUser, withTenant, withUser } from "../../src/lib/db/context.server";
import { resetServerEnvForTests } from "../../src/lib/env.server";
import { AUTH_URL, loadLocalEnv, localUrl } from "../../scripts/db/lib.mjs";
import { withClient } from "./support/db";

const names = cookieNames(false);
const ALLOWED_FIELDS = ["confirmed", "createdAt", "email", "fullName", "id", "lastSignInAt", "mustChangePassword"];

function mintKey(secret: string, role = "service_role"): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "HS256", typ: "JWT" });
  const body = b64({ role, iss: "supabase-local-test", iat: now, exp: now + 900 });
  return `${head}.${body}.${createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url")}`;
}
const localSecret = (): string => loadLocalEnv().GOTRUE_JWT_SECRET as string;

/** Harness-only raw call to the local Auth server (cleanup and probes). */
async function raw(method: string, path: string, token: string | null, body?: unknown): Promise<Response> {
  return fetch(`${AUTH_URL}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function fakeJar() {
  const values = new Map<string, string>();
  const jar: CookieJar = {
    get: (n) => values.get(n),
    set: (n, v, o: SessionCookieOptions) => {
      if (o.maxAge === 0 && v === "") values.delete(n);
      else values.set(n, v);
    },
  };
  return { jar, values };
}

let api: AdminApi;
let authDeps: (jar: CookieJar) => SessionDeps;
const createdAuthUsers: string[] = [];
const createdAppUsers: string[] = [];

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", localUrl("app_runtime"));
  vi.stubEnv("AUTH_API_URL", AUTH_URL);
  resetServerEnvForTests();
  const auth = createAuthClient();
  authDeps = (jar) => ({ auth, jar, isProduction: false });
  api = createAdminApi({ baseUrl: AUTH_URL, key: mintKey(localSecret()) });
});
afterAll(async () => {
  for (const id of createdAuthUsers)
    await raw("DELETE", `/admin/users/${id}`, mintKey(localSecret())).catch(() => undefined);
  await withClient("admin", async (c) => {
    if (createdAppUsers.length) await c.query("DELETE FROM app.users WHERE id = ANY($1::uuid[])", [createdAppUsers]);
  });
  await disconnectPrismaForTests();
  vi.unstubAllEnvs();
  resetServerEnvForTests();
});

/** Create an account through the application's own admin module, exactly as the Admin page does. */
async function newAccount(prefix = "acct") {
  const email = `${prefix}-${randomUUID().slice(0, 8)}@example.test`;
  const temporaryPassword = generateTemporaryPassword();
  const created = await api.createAuthUser({ email, fullName: "Test Person", temporaryPassword });
  createdAuthUsers.push(created.id);
  return { ...created, email, temporaryPassword };
}

async function signIn(email: string, password: string) {
  const { jar, values } = fakeJar();
  const ok = await signInWithPassword(authDeps(jar), email, password);
  return { ok, jar, values, token: () => values.get(names.access) ?? "" };
}

const passwordClient = () => createPasswordClient({ baseUrl: AUTH_URL });

describe("creating an account through the admin module (D-062)", () => {
  it("creates a confirmed account carrying the must-change flag, and returns only the allowed fields", async () => {
    const a = await newAccount();
    expect(Object.keys(a).sort()).toEqual([...ALLOWED_FIELDS, "temporaryPassword"].sort());
    expect(a).toMatchObject({ confirmed: true, mustChangePassword: true, fullName: "Test Person" });
    expect(a.temporaryPassword).toHaveLength(16);
  });

  it("the person signs in with the temporary password and the VERIFIED user carries mustChangePassword = true", async () => {
    const a = await newAccount();
    const s = await signIn(a.email, a.temporaryPassword);
    expect(s.ok).toBe(true);
    const verified = await resolveVerifiedUser(authDeps(s.jar));
    expect(verified).toMatchObject({ id: a.id, email: a.email, emailConfirmed: true, mustChangePassword: true });
  });

  it("a second account with the same e-mail address is a 'conflict' and creates nothing", async () => {
    const a = await newAccount();
    const error = await api
      .createAuthUser({ email: a.email, fullName: "Someone Else", temporaryPassword: generateTemporaryPassword() })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AdminApiError);
    expect((error as AdminApiError).kind).toBe("conflict");
  });
});

describe("a flagged user reaches no data: the database boundary fails closed", () => {
  it("withUser, withTenant and provisionUser refuse the real verified user with PasswordChangeRequiredError", async () => {
    const a = await newAccount("flagged");
    const s = await signIn(a.email, a.temporaryPassword);
    const verified = (await resolveVerifiedUser(authDeps(s.jar)))!;
    expect(verified.mustChangePassword).toBe(true);
    const fn = vi.fn();
    await expect(withUser(verified, fn)).rejects.toBeInstanceOf(PasswordChangeRequiredError);
    await expect(withTenant(verified, "00000000-0000-4000-8000-00000000a001", fn)).rejects.toBeInstanceOf(
      PasswordChangeRequiredError,
    );
    await expect(provisionUser(verified)).rejects.toBeInstanceOf(PasswordChangeRequiredError);
    expect(fn).not.toHaveBeenCalled();
    // and no app.users row was created for them
    const rows = await withClient("admin", (c) => c.query("SELECT 1 FROM app.users WHERE id = $1", [a.id]));
    expect(rows.rowCount).toBe(0);
  });
});

describe("a user CANNOT clear their own flag", () => {
  it("self-updates of app_metadata, or of user_metadata / data in any shape, leave the flag set (the Auth server answers 403)", async () => {
    const a = await newAccount("selfedit");
    const s = await signIn(a.email, a.temporaryPassword);
    const token = s.token();

    const attempts: [string, unknown][] = [
      ["app_metadata", { app_metadata: { must_change_password: false } }],
      ["data (user_metadata)", { data: { must_change_password: false } }],
      ["nested app_metadata inside data", { data: { app_metadata: { must_change_password: false } } }],
      ["both together", { app_metadata: { must_change_password: false }, data: { must_change_password: false } }],
      ["null", { app_metadata: { must_change_password: null } }],
    ];
    for (const [name, body] of attempts) {
      const res = await raw("PUT", "/user", token, body);
      if (name.startsWith("app_metadata") || name === "both together" || name === "null") {
        expect(res.status, name).toBe(403); // "Updating app_metadata requires admin privileges"
      }
      const verified = await verifyAccessToken(authDeps(s.jar).auth, token);
      expect(verified?.mustChangePassword, `after: ${name}`).toBe(true);
    }
  });

  it("a user's own token is refused by every admin endpoint, and cannot reach the admin list", async () => {
    const a = await newAccount("tokenonadmin");
    const s = await signIn(a.email, a.temporaryPassword);
    for (const [method, path] of [
      ["GET", "/admin/users?page=1&per_page=1"],
      ["PUT", `/admin/users/${a.id}`],
      ["POST", "/admin/users"],
    ] as const) {
      const res = await raw(
        method,
        path,
        s.token(),
        method === "GET" ? undefined : { app_metadata: { must_change_password: false } },
      );
      expect(res.status, `${method} ${path}`).toBeGreaterThanOrEqual(400);
    }
    expect((await verifyAccessToken(authDeps(s.jar).auth, s.token()))?.mustChangePassword).toBe(true);
  });
});

describe("a wrong or missing admin key is refused by the Auth server", () => {
  it("the admin module with a key signed by another secret, or with the wrong role, or with garbage, is 'refused'", async () => {
    const forged = [
      mintKey("some-other-secret-that-is-not-the-real-gotrue-secret"), // right shape and role, wrong signature
      mintKey(localSecret(), "authenticated"), // right signature, not the service role
      "this-is-not-a-key-but-it-is-long-enough-to-pass-the-length-check",
    ];
    for (const key of forged) {
      const bad = createAdminApi({ baseUrl: AUTH_URL, key });
      for (const call of [
        () => bad.listAuthUsers({ page: 1, perPage: 1 }),
        () =>
          bad.createAuthUser({
            email: `x-${randomUUID()}@example.test`,
            fullName: "X",
            temporaryPassword: generateTemporaryPassword(),
          }),
        () => bad.clearMustChangePassword(randomUUID()),
      ]) {
        const error = await call().catch((e: unknown) => e);
        expect(error, key.slice(0, 12)).toBeInstanceOf(AdminApiError);
        expect(["refused", "not_found"]).toContain((error as AdminApiError).kind);
        expect((error as AdminApiError).message).not.toContain(key);
      }
    }
  });

  it("no key at all (a raw call without credentials) is 401, and the module cannot even be built without one", async () => {
    expect((await raw("GET", "/admin/users?page=1&per_page=1", null)).status).toBe(401);
    expect(() => createAdminApi({ baseUrl: AUTH_URL, key: "" })).toThrow(TypeError);
  });

  it("with the wrong key nothing was created or changed", async () => {
    const email = `ghost-${randomUUID().slice(0, 8)}@example.test`;
    const bad = createAdminApi({ baseUrl: AUTH_URL, key: mintKey("wrong-secret-wrong-secret-wrong") });
    await bad
      .createAuthUser({ email, fullName: "Ghost", temporaryPassword: generateTemporaryPassword() })
      .catch(() => undefined);
    const attempt = await signIn(email, "Whatever-password-123");
    expect(attempt.ok).toBe(false);
  });
});

describe("the list returns ONLY the allowed fields", () => {
  it("every account on a page has exactly the seven allowed keys and none of the rest of the Auth record", async () => {
    const a = await newAccount("listed");
    let found: Awaited<ReturnType<AdminApi["listAuthUsers"]>>["users"][number] | undefined;
    let sawAny = false;
    for (let page = 1; page <= 30 && !found; page++) {
      const result = await api.listAuthUsers({ page, perPage: 200 });
      expect(result.userCount === null || result.userCount >= 1).toBe(true);
      for (const user of result.users) {
        sawAny = true;
        expect(Object.keys(user).sort()).toEqual(ALLOWED_FIELDS);
      }
      const text = JSON.stringify(result.users);
      for (const leaked of [
        "phone",
        "identities",
        "app_metadata",
        "user_metadata",
        "providers",
        "factors",
        "role",
        "aud",
        "updated_at",
      ]) {
        expect(text, leaked).not.toContain(`"${leaked}"`);
      }
      found = result.users.find((u) => u.id === a.id);
      if (result.users.length < 200) break;
    }
    expect(sawAny).toBe(true);
    expect(found).toMatchObject({
      id: a.id,
      email: a.email,
      fullName: "Test Person",
      confirmed: true,
      mustChangePassword: true,
    });
  });
});

describe("changing the password through the flow's own function", () => {
  it("replaces the temporary password, clears the flag, ends the OTHER sessions and lets the person in", async () => {
    const a = await newAccount("change");
    const first = await signIn(a.email, a.temporaryPassword);
    const second = await signIn(a.email, a.temporaryPassword); // another device
    expect((await resolveVerifiedUser(authDeps(first.jar)))?.mustChangePassword).toBe(true);
    expect((await resolveVerifiedUser(authDeps(second.jar)))?.mustChangePassword).toBe(true);

    const NEW = `New-${randomUUID()}-pw`;
    const outcome = await changeOwnPassword(
      { client: passwordClient(), releaseAccount: (id) => api.clearMustChangePassword(id) },
      { userId: a.id, email: a.email, mustChangePassword: true, accessToken: first.token() },
      { current: a.temporaryPassword, next: NEW, confirm: NEW },
    );
    expect(outcome).toEqual({ ok: true, released: true, otherSessionsEnded: true });

    // the flag is clear for the session that changed it (the Auth server is asked afresh)
    const after = (await resolveVerifiedUser(authDeps(first.jar)))!;
    expect(after.mustChangePassword).toBe(false);
    // the other device's session is gone
    expect(await resolveVerifiedUser(authDeps(second.jar))).toBeNull();
    // the temporary password no longer works; the new one does
    expect((await signIn(a.email, a.temporaryPassword)).ok).toBe(false);
    expect((await signIn(a.email, NEW)).ok).toBe(true);
    // and now the person reaches the database: provisioning works, and they see only their own row
    await provisionUser(after);
    createdAppUsers.push(a.id);
    const rows = await withUser(after, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM app.users`);
    expect(rows).toEqual([{ id: a.id }]);
  });

  it("a WRONG current password changes nothing: the temporary password still works and the flag stays", async () => {
    const a = await newAccount("wrongcurrent");
    const s = await signIn(a.email, a.temporaryPassword);
    const NEW = `New-${randomUUID()}-pw`;
    const outcome = await changeOwnPassword(
      { client: passwordClient(), releaseAccount: (id) => api.clearMustChangePassword(id) },
      { userId: a.id, email: a.email, mustChangePassword: true, accessToken: s.token() },
      { current: "Not-the-right-password-1", next: NEW, confirm: NEW },
    );
    expect(outcome).toEqual({ ok: false, reason: "failed" });
    expect((await signIn(a.email, NEW)).ok).toBe(false);
    const again = await signIn(a.email, a.temporaryPassword);
    expect(again.ok).toBe(true);
    expect((await resolveVerifiedUser(authDeps(again.jar)))?.mustChangePassword).toBe(true);
  });

  it("the new password must differ from the current one and be at least 12 characters (the Auth server agrees)", async () => {
    const a = await newAccount("policy");
    const s = await signIn(a.email, a.temporaryPassword);
    const deps = { client: passwordClient(), releaseAccount: (id: string) => api.clearMustChangePassword(id) };
    const subject = { userId: a.id, email: a.email, mustChangePassword: true, accessToken: s.token() };
    expect(
      await changeOwnPassword(deps, subject, {
        current: a.temporaryPassword,
        next: a.temporaryPassword,
        confirm: a.temporaryPassword,
      }),
    ).toMatchObject({ ok: false, reason: "invalid" });
    expect(
      await changeOwnPassword(deps, subject, { current: a.temporaryPassword, next: "short", confirm: "short" }),
    ).toMatchObject({
      ok: false,
      reason: "invalid",
    });
    // and the Auth server itself rejects a same / short password even if a client skipped our checks
    expect((await raw("PUT", "/user", s.token(), { password: a.temporaryPassword })).status).toBe(422);
    expect((await raw("PUT", "/user", s.token(), { password: "short" })).status).toBe(422);
  });

  it("a voluntary change by an ordinary (unflagged) user works the same way and needs no admin key", async () => {
    const a = await newAccount("voluntary");
    await api.clearMustChangePassword(a.id); // an ordinary account
    const s = await signIn(a.email, a.temporaryPassword);
    const NEW = `New-${randomUUID()}-pw`;
    const outcome = await changeOwnPassword(
      { client: passwordClient(), releaseAccount: null },
      { userId: a.id, email: a.email, mustChangePassword: false, accessToken: s.token() },
      { current: a.temporaryPassword, next: NEW, confirm: NEW },
    );
    expect(outcome).toEqual({ ok: true, released: false, otherSessionsEnded: true });
    expect((await signIn(a.email, NEW)).ok).toBe(true);
  });

  it("a flagged account with no admin key configured is stopped BEFORE the password changes", async () => {
    const a = await newAccount("nokey");
    const s = await signIn(a.email, a.temporaryPassword);
    const NEW = `New-${randomUUID()}-pw`;
    const outcome = await changeOwnPassword(
      { client: passwordClient(), releaseAccount: null },
      { userId: a.id, email: a.email, mustChangePassword: true, accessToken: s.token() },
      { current: a.temporaryPassword, next: NEW, confirm: NEW },
    );
    expect(outcome).toEqual({ ok: false, reason: "contact_administrator" });
    expect((await signIn(a.email, a.temporaryPassword)).ok).toBe(true); // nothing changed
    expect((await signIn(a.email, NEW)).ok).toBe(false);
  });
});

describe("issuing a NEW temporary password", () => {
  it("sets the flag again, replaces the password, and locks an already-open session out of data until it is changed", async () => {
    const a = await newAccount("reissue");
    await api.clearMustChangePassword(a.id);
    const open = await signIn(a.email, a.temporaryPassword); // a normal, signed-in person
    const before = (await resolveVerifiedUser(authDeps(open.jar)))!;
    expect(before.mustChangePassword).toBe(false);
    await provisionUser(before);
    createdAppUsers.push(a.id);
    await expect(withUser(before, async () => "ok")).resolves.toBe("ok");

    const fresh = generateTemporaryPassword();
    await api.setTemporaryPassword(a.id, fresh);

    // the old password is dead; the new temporary one works
    expect((await signIn(a.email, a.temporaryPassword)).ok).toBe(false);
    const viaNew = await signIn(a.email, fresh);
    expect(viaNew.ok).toBe(true);
    expect((await resolveVerifiedUser(authDeps(viaNew.jar)))?.mustChangePassword).toBe(true);
    // The session that was already open reaches NO data, by either of two independent mechanisms: the local Auth server
    // (GoTrue v2.198.0) revokes the user's sessions when an administrator sets a password, so the old token no longer
    // verifies at all; and if a server version did not, getUser would report the flag and the database boundary refuses.
    const reverified = await resolveVerifiedUser(authDeps(open.jar));
    if (reverified === null) {
      expect(reverified).toBeNull(); // revoked outright
    } else {
      expect(reverified.mustChangePassword).toBe(true);
      await expect(withUser(reverified, async () => "ok")).rejects.toBeInstanceOf(PasswordChangeRequiredError);
    }
  });

  it("an unknown account id is 'not_found'", async () => {
    const error = await api.setTemporaryPassword(randomUUID(), generateTemporaryPassword()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AdminApiError);
    expect((error as AdminApiError).kind).toBe("not_found");
  });
});
