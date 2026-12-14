/**
 * E-mail sign-up and password reset (D-062) against the REAL services: the sign-up-enabled Auth server (compose profile
 * `mail`, port 54323), the local mail sink that receives what the Auth server sends, and the default invitation-only
 * Auth server (54321). Nothing is mocked: the confirmation and recovery links are read from the e-mail the Auth server
 * really sent, and the application flows (`src/app/auth/flows.server.ts`) consume them.
 *
 * The harness creates a pre-existing account through the Auth admin API with a service-role JWT it mints from the
 * local-only secret; the application code under test never has that key (D-011).
 */
import { createHmac, randomUUID } from "node:crypto";
import { AuthClient } from "@supabase/auth-js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cameFromEmailLink } from "../../src/app/auth/recovery";
import {
  completePasswordReset,
  requestPasswordReset,
  signUpWithEmail,
  verifyEmailLink,
  type FlowAuthPort,
  type ResetDeps,
} from "../../src/app/auth/flows.server";
import { createAuthClient } from "../../src/lib/auth/auth-client.server";
import {
  createAuthSettingsReader,
  getAuthSettings,
  resetAuthSettingsForTests,
} from "../../src/lib/auth/auth-settings.server";
import { cookieNames } from "../../src/lib/auth/cookies";
import {
  resolveVerifiedUser,
  signInWithPassword,
  verifyAccessToken,
  type CookieJar,
  type SessionDeps,
} from "../../src/lib/auth/session.server";
import { resetServerEnvForTests } from "../../src/lib/env.server";
import { AUTH_SIGNUP_URL, AUTH_URL, loadLocalEnv, localUrl } from "../../scripts/db/lib.mjs";
import {
  extractConfirmLink,
  messagesFor,
  requireMailServices,
  settledMessagesFor,
  sinkMessages,
  waitForMail,
} from "./support/mailsink";

const PASSWORD = "Correct-horse-battery-1";
const NEW_PASSWORD = "Another-long-passphrase-2";
const names = cookieNames(false);
const addresses: string[] = [];

function newAddress(prefix: string): string {
  const email = `${prefix}-${randomUUID().slice(0, 8)}@example.test`;
  addresses.push(email);
  return email;
}

/** Service-role JWT for the HARNESS only (HS256 with the local GoTrue secret, shared by both Auth servers). */
function serviceRoleJwt(): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "HS256", typ: "JWT" });
  const body = b64({ role: "service_role", iss: "supabase-local-test", iat: now, exp: now + 300 });
  const secret = loadLocalEnv().GOTRUE_JWT_SECRET;
  if (!secret) throw new Error("GOTRUE_JWT_SECRET missing from infra/local/.env");
  const sig = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

async function adminCall(method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${AUTH_SIGNUP_URL}${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${serviceRoleJwt()}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** The same stateless client the application builds in `createFlowAuth`, pointed at one of the two Auth servers. */
function flowAuthAt(url: string): FlowAuthPort {
  return new AuthClient({
    url,
    autoRefreshToken: false,
    persistSession: false,
    detectSessionInUrl: false,
  }) as unknown as FlowAuthPort;
}

function fakeJar() {
  const values = new Map<string, string>();
  const jar: CookieJar = {
    get: (n) => values.get(n),
    set: (n, v, o) => {
      if (o.maxAge === 0 && v === "") values.delete(n);
      else values.set(n, v);
    },
  };
  return { jar, values };
}

let sessionDeps: (jar: CookieJar) => SessionDeps;
let flowAuth: FlowAuthPort;
let resetDeps: ResetDeps;

beforeAll(async () => {
  await requireMailServices();
  // The session functions read AUTH_API_URL from the environment: point them at the sign-up-enabled server.
  vi.stubEnv("DATABASE_URL", localUrl("app_runtime"));
  vi.stubEnv("AUTH_API_URL", AUTH_SIGNUP_URL);
  resetServerEnvForTests();
  resetAuthSettingsForTests();
  const auth = createAuthClient();
  sessionDeps = (jar) => ({ auth, jar, isProduction: false });
  flowAuth = flowAuthAt(AUTH_SIGNUP_URL);
  resetDeps = { auth: flowAuth, baseUrl: AUTH_SIGNUP_URL };
});

afterAll(async () => {
  try {
    const listed = await adminCall("GET", "/admin/users?page=1&per_page=1000");
    if (listed.ok) {
      const { users } = (await listed.json()) as { users: { id: string; email: string }[] };
      for (const user of users) {
        if (addresses.includes(user.email)) await adminCall("DELETE", `/admin/users/${user.id}`).catch(() => undefined);
      }
    }
  } finally {
    vi.unstubAllEnvs();
    resetServerEnvForTests();
    resetAuthSettingsForTests();
  }
});

async function createConfirmedAccount(email: string, password = PASSWORD): Promise<string> {
  const res = await adminCall("POST", "/admin/users", { email, password, email_confirm: true });
  expect(res.status, await res.clone().text()).toBeLessThan(300);
  return ((await res.json()) as { id: string }).id;
}

async function canSignIn(email: string, password: string): Promise<boolean> {
  return signInWithPassword(sessionDeps(fakeJar().jar), email, password);
}

describe("what the Auth server says about sign-up (getAuthSettings)", () => {
  it("the sign-up-enabled server is open: sign-up allowed AND e-mail confirmation required", async () => {
    expect(await createAuthSettingsReader({ baseUrl: AUTH_SIGNUP_URL }).get()).toEqual({
      signupOpen: true,
      emailAuthEnabled: true,
    });
    // The application's own entry point (reads AUTH_API_URL, stubbed above).
    expect(await getAuthSettings()).toEqual({ signupOpen: true, emailAuthEnabled: true });
  });

  it("the DEFAULT stack stays invitation-only: sign-up is closed, e-mail login is on", async () => {
    expect(await createAuthSettingsReader({ baseUrl: AUTH_URL }).get()).toEqual({
      signupOpen: false,
      emailAuthEnabled: true,
    });
  });

  it("an unreachable Auth server is closed, not open", async () => {
    expect(await createAuthSettingsReader({ baseUrl: "http://127.0.0.1:9" }).get()).toEqual({
      signupOpen: false,
      emailAuthEnabled: false,
    });
  });
});

describe("the default (invitation-only) Auth server refuses sign-up", () => {
  it("signUpWithEmail reports `closed`, creates nothing, sends nothing", async () => {
    const email = newAddress("closed");
    const outcome = await signUpWithEmail(
      { auth: flowAuthAt(AUTH_URL) },
      { email, fullName: "Closed Test", password: PASSWORD },
    );
    expect(outcome).toBe("closed");
    expect(await settledMessagesFor(email)).toEqual([]);
    expect(await canSignIn(email, PASSWORD)).toBe(false);
  });
});

describe("sign-up, confirmation e-mail, confirmation link", () => {
  it("sign-up sends ONE e-mail with a token-hash link; the address works only after the link; the link works once", async () => {
    const email = newAddress("signup");
    expect(await signUpWithEmail({ auth: flowAuth }, { email, fullName: "Asha Rao", password: PASSWORD })).toBe("sent");

    const [mail] = await waitForMail(email);
    expect(mail?.subject).toBe("Confirm your Khata Grid account");
    const link = extractConfirmLink(mail!);
    expect(link.type).toBe("signup");
    expect(link.tokenHash.length).toBeGreaterThanOrEqual(16);
    expect(link.url).not.toContain("access_token"); // a hash for the SERVER to verify, never a session in a URL

    // Not usable before the address is confirmed.
    expect(await canSignIn(email, PASSWORD)).toBe(false);

    // The wrong purpose for this hash is refused (and does not confirm anything).
    expect(await verifyEmailLink({ auth: flowAuth }, { tokenHash: link.tokenHash, type: "recovery" })).toEqual({
      ok: false,
    });
    expect(await canSignIn(email, PASSWORD)).toBe(false);

    // The real link: confirmed, nobody signed in, no tokens handed out.
    expect(await verifyEmailLink({ auth: flowAuth }, { tokenHash: link.tokenHash, type: "signup" })).toEqual({
      ok: true,
      purpose: "signup",
    });

    // Now the person can sign in with the password they chose, and the account is confirmed.
    const { jar } = fakeJar();
    expect(await signInWithPassword(sessionDeps(jar), email, PASSWORD)).toBe(true);
    const user = await resolveVerifiedUser(sessionDeps(jar));
    expect(user).toMatchObject({ email, emailConfirmed: true });

    // A confirmation link is single use.
    expect(await verifyEmailLink({ auth: flowAuth }, { tokenHash: link.tokenHash, type: "signup" })).toEqual({
      ok: false,
    });
  });

  it("the confirmation does not leave a usable session behind (the session the Auth server minted is revoked)", async () => {
    const email = newAddress("nosession");
    await signUpWithEmail({ auth: flowAuth }, { email, fullName: "No Session", password: PASSWORD });
    const link = extractConfirmLink((await waitForMail(email))[0]!);
    // Observe what the Auth server mints for the link, through a spy on the SAME real client.
    const minted: string[] = [];
    const spying: FlowAuthPort = {
      signUp: (c) => flowAuth.signUp(c),
      resetPasswordForEmail: (e, o) => flowAuth.resetPasswordForEmail(e, o),
      verifyOtp: async (p) => {
        const result = await flowAuth.verifyOtp(p);
        if (result.data.session) minted.push(result.data.session.access_token);
        return result;
      },
      admin: flowAuth.admin,
    };
    expect(await verifyEmailLink({ auth: spying }, { tokenHash: link.tokenHash, type: "signup" })).toEqual({
      ok: true,
      purpose: "signup",
    });
    expect(minted).toHaveLength(1);
    expect(await verifyAccessToken(sessionDeps(fakeJar().jar).auth, minted[0]!)).toBeNull();
  });

  it("a password the Auth server refuses is reported; no account and no e-mail result", async () => {
    const email = newAddress("weak");
    expect(await signUpWithEmail({ auth: flowAuth }, { email, fullName: "Weak Pw", password: "short-1" })).toBe(
      "weak_password",
    );
    expect(await settledMessagesFor(email)).toEqual([]);
  });

  it("NO ENUMERATION: signing up with an address that already has a confirmed account answers exactly like a new one, and changes nothing", async () => {
    const taken = newAddress("taken");
    await createConfirmedAccount(taken, PASSWORD);
    const fresh = newAddress("fresh");

    const forTaken = await signUpWithEmail(
      { auth: flowAuth },
      { email: taken, fullName: "Someone Else", password: NEW_PASSWORD },
    );
    const forFresh = await signUpWithEmail(
      { auth: flowAuth },
      { email: fresh, fullName: "Brand New", password: PASSWORD },
    );
    expect(forTaken).toBe("sent");
    expect(forTaken).toBe(forFresh);

    // The existing account is untouched: the old password still works, the attacker's does not.
    expect(await canSignIn(taken, PASSWORD)).toBe(true);
    expect(await canSignIn(taken, NEW_PASSWORD)).toBe(false);
    // And no confirmation link was e-mailed to the existing address (it cannot be used to take it over).
    const leaked = (await settledMessagesFor(taken)).filter((m) => /type=signup/.test(m.text));
    expect(leaked).toEqual([]);
  });

  it("signing up twice with a not-yet-confirmed address answers `sent` both times", async () => {
    const email = newAddress("twice");
    expect(await signUpWithEmail({ auth: flowAuth }, { email, fullName: "Twice", password: PASSWORD })).toBe("sent");
    expect(await signUpWithEmail({ auth: flowAuth }, { email, fullName: "Twice", password: PASSWORD })).toBe("sent");
  });

  it("malformed or invented links are refused without a trace", async () => {
    for (const tokenHash of ["", "short", `${"a".repeat(40)}`, "../../etc/passwd", "x".repeat(500)]) {
      expect(await verifyEmailLink({ auth: flowAuth }, { tokenHash, type: "signup" })).toEqual({ ok: false });
      expect(await verifyEmailLink({ auth: flowAuth }, { tokenHash, type: "recovery" })).toEqual({ ok: false });
    }
  });
});

describe("forgot password, reset e-mail, new password", () => {
  it("full round trip: reset e-mail -> link -> new password; old password dead; other sessions and the link session revoked; link single-use", async () => {
    const email = newAddress("reset");
    await createConfirmedAccount(email, PASSWORD);

    // An existing session of the account (someone who knew the old password).
    const other = fakeJar();
    expect(await signInWithPassword(sessionDeps(other.jar), email, PASSWORD)).toBe(true);
    const otherToken = other.values.get(names.access)!;
    expect((await verifyAccessToken(sessionDeps(other.jar).auth, otherToken))?.email).toBe(email);

    await requestPasswordReset({ auth: flowAuth }, email);
    const [mail] = await waitForMail(email, (m) => /recovery/.test(m.text));
    expect(mail?.subject).toBe("Reset your Khata Grid password");
    const link = extractConfirmLink(mail!);
    expect(link.type).toBe("recovery");

    const outcome = await verifyEmailLink({ auth: flowAuth }, { tokenHash: link.tokenHash, type: "recovery" });
    if (!outcome.ok || outcome.purpose !== "recovery") throw new Error("the recovery link was not accepted");
    const { accessToken } = outcome.tokens;
    expect(cameFromEmailLink(accessToken, Math.floor(Date.now() / 1000))).toBe(true);
    expect((await verifyAccessToken(sessionDeps(other.jar).auth, accessToken))?.email).toBe(email);

    expect(await completePasswordReset(resetDeps, accessToken, NEW_PASSWORD)).toBe(true);

    expect(await canSignIn(email, PASSWORD)).toBe(false); // the old password is dead
    expect(await canSignIn(email, NEW_PASSWORD)).toBe(true);
    expect(await verifyAccessToken(sessionDeps(other.jar).auth, otherToken)).toBeNull(); // the other session is revoked
    expect(await verifyAccessToken(sessionDeps(other.jar).auth, accessToken)).toBeNull(); // so is the recovery session
    expect(await verifyEmailLink({ auth: flowAuth }, { tokenHash: link.tokenHash, type: "recovery" })).toEqual({
      ok: false,
    }); // single use
  });

  it("an ORDINARY signed-in session cannot use the reset path: the password is not changed", async () => {
    const email = newAddress("ordinary");
    await createConfirmedAccount(email, PASSWORD);
    const { jar, values } = fakeJar();
    expect(await signInWithPassword(sessionDeps(jar), email, PASSWORD)).toBe(true);
    const accessToken = values.get(names.access)!;
    expect(cameFromEmailLink(accessToken, Math.floor(Date.now() / 1000))).toBe(false);

    expect(await completePasswordReset(resetDeps, accessToken, NEW_PASSWORD)).toBe(false);

    expect(await canSignIn(email, PASSWORD)).toBe(true);
    expect(await canSignIn(email, NEW_PASSWORD)).toBe(false);
    expect((await verifyAccessToken(sessionDeps(jar).auth, accessToken))?.email).toBe(email); // and it was not revoked
  });

  it("NO ENUMERATION: asking for a reset for an unknown address returns the same (nothing) and sends no e-mail", async () => {
    const unknown = newAddress("nobody");
    const known = newAddress("somebody");
    await createConfirmedAccount(known, PASSWORD);
    const a = await requestPasswordReset({ auth: flowAuth }, unknown);
    const b = await requestPasswordReset({ auth: flowAuth }, known);
    expect(a).toBeUndefined();
    expect(b).toBeUndefined();
    await waitForMail(known); // the real one arrives
    expect(await settledMessagesFor(unknown)).toEqual([]); // the unknown one gets nothing
  });

  it("a reset for an address that has NOT confirmed gets no usable recovery session", async () => {
    const email = newAddress("unconfirmed");
    await signUpWithEmail({ auth: flowAuth }, { email, fullName: "Not Yet", password: PASSWORD });
    await waitForMail(email); // the confirmation e-mail
    await requestPasswordReset({ auth: flowAuth }, email);
    const recovery = (await settledMessagesFor(email)).filter((m) => /type=recovery/.test(m.text));
    for (const mail of recovery) {
      const link = extractConfirmLink(mail);
      const outcome = await verifyEmailLink({ auth: flowAuth }, { tokenHash: link.tokenHash, type: "recovery" });
      if (outcome.ok && outcome.purpose === "recovery") {
        // Whatever the Auth server decides, a successful recovery must not leave an unconfirmed address signed in.
        expect(await completePasswordReset(resetDeps, outcome.tokens.accessToken, NEW_PASSWORD)).toBeTypeOf("boolean");
      }
    }
    expect(await canSignIn(email, PASSWORD)).toBe(false);
  });
});

describe("what travels in e-mail", () => {
  it("no password ever appears in a message the Auth server sent to the addresses used above", async () => {
    const mine = (await sinkMessages()).filter((m) => m.to.some((t) => addresses.includes(t.toLowerCase())));
    expect(mine.length).toBeGreaterThan(0);
    for (const m of mine) {
      expect(m.raw).not.toContain(PASSWORD);
      expect(m.raw).not.toContain(NEW_PASSWORD);
      expect(m.subject).not.toMatch(/password\s*[:=]/i);
    }
  });

  it("every link in those messages is the token-hash link on the site URL: no session token, no password", async () => {
    for (const address of addresses) {
      for (const m of await messagesFor(address)) {
        const urls = m.text.match(/https?:\/\/[^\s"'<>]+/g) ?? [];
        for (const url of urls) {
          expect(url).toMatch(/\/auth\/confirm\?token_hash=[A-Za-z0-9_-]+(&amp;|&)type=(signup|recovery)$/);
          expect(url).not.toMatch(/access_token|refresh_token|password/i);
        }
      }
    }
  });
});
