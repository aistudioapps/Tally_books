import { afterEach, describe, expect, it, vi } from "vitest";
import { createAlerts, formatAlertBody, isUnthrottled, safeDetail, type AlertDeps, type AlertMessage } from "./alerts";
import { describeRequestError, isControlFlowError } from "./request-error";

// Built at run time so that no secret-shaped literal sits in the repository (the secret scan reads the source text).
const FAKE_JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "abcdefghijklmnop"].join(".");
const FAKE_PASSWORD = ["hunter2", "SECRET"].join("-");

const T0 = new Date("2026-12-08T10:15:30.456Z");
const ADMIN = "owner.admin@example.test";

interface Harness {
  deps: AlertDeps;
  sent: AlertMessage[];
  logs: { level: string; msg: string; fields?: Record<string, unknown> }[];
  clock: { now: number };
}

function harness(overrides: Partial<AlertDeps> = {}): Harness {
  const sent: AlertMessage[] = [];
  const logs: Harness["logs"] = [];
  const clock = { now: T0.getTime() };
  const deps: AlertDeps = {
    now: () => new Date(clock.now),
    environment: () => "production",
    recipient: () => ADMIN,
    send: async (message) => {
      sent.push(message);
      return { ok: true };
    },
    log: {
      info: (msg, fields) => void logs.push({ level: "info", msg, fields: fields as Record<string, unknown> }),
      warn: (msg, fields) => void logs.push({ level: "warn", msg, fields: fields as Record<string, unknown> }),
    },
    defer: async (work) => work(),
    ...overrides,
  };
  return { deps, sent, logs, clock };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("what an alert says", () => {
  it("e-mails the recipient: subject, kind, UTC time, environment, the safe facts and where to look", async () => {
    const h = harness();
    await createAlerts(h.deps).notifyAdmin({
      kind: "server_error",
      detail: {
        route: "/companies/[companyId]/reports",
        routeType: "render",
        errorName: "TypeError",
        digest: "1234567",
      },
    });
    expect(h.sent).toHaveLength(1);
    const m = h.sent[0]!;
    expect(m.to).toBe(ADMIN);
    expect(m.subject).toBe("[Khata Grid] server_error");
    expect(m.text).toContain("Kind: server_error");
    expect(m.text).toContain("Time (UTC): 2026-12-08T10:15:30Z");
    expect(m.text).toContain("Environment: production");
    expect(m.text).toContain("route: /companies/[companyId]/reports");
    expect(m.text).toContain("errorName: TypeError");
    expect(m.text).toContain("digest: 1234567");
    expect(m.text).toMatch(/Where to look: the application host log/);
    expect(m.text).toMatch(/no personal or financial data and no error text/);
  });

  it("always logs a structured event, even when mail is not configured, and then sends nothing", async () => {
    const h = harness({ recipient: () => null });
    await createAlerts(h.deps).notifyAdmin({ kind: "health_check_failed" });
    expect(h.sent).toHaveLength(0);
    expect(h.logs).toEqual([{ level: "warn", msg: "admin.alert", fields: { kind: "health_check_failed" } }]);
  });

  it("carries NO personal data: sensitive keys, addresses, tokens, error text and query strings never appear", async () => {
    const h = harness();
    await createAlerts(h.deps).notifyAdmin({
      kind: "server_error",
      detail: {
        route: "/companies/abc/reports?token=SECRETTOKEN&email=victim@example.test#frag",
        email: "victim@example.test",
        userEmail: "victim2@example.test",
        password: FAKE_PASSWORD,
        message: "ERRORTEXT: could not read row for Acme Traders",
        stack: "at secret (file.ts:1:1)",
        error: "boom",
        note: "contact victim3@example.test now",
        jwt: FAKE_JWT,
        value: FAKE_JWT,
        "bad key!": "x",
        amount: "1234.50",
        link: "https://app.example.test/invitations/accept#t=abc",
        errorName: "TypeError",
      },
    });
    const everything = `${h.sent[0]!.text}\n${JSON.stringify(h.logs)}`;
    for (const forbidden of [
      "victim",
      "SECRETTOKEN",
      "hunter2",
      "ERRORTEXT",
      "Acme Traders",
      "at secret",
      "boom",
      "eyJhbGci",
      "1234.50",
      "invitations/accept",
      "bad key",
      "frag",
    ]) {
      expect(everything, forbidden).not.toContain(forbidden);
    }
    expect(h.sent[0]!.text).toContain("route: /companies/abc/reports"); // query and fragment cut
    expect(h.sent[0]!.text).toContain("errorName: TypeError");
    expect(h.sent[0]!.text).toContain("note: [omitted]"); // a value that contains an address is dropped
  });

  it("safeDetail keeps only plain scalars, at most 12, bounded in length", () => {
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i]));
    expect(safeDetail(many)).toHaveLength(12);
    expect(safeDetail({ long: "x".repeat(500) })[0]![1].length).toBeLessThanOrEqual(203);
    expect(safeDetail({ ok: true, n: 3, nan: Number.NaN, inf: Number.POSITIVE_INFINITY })).toEqual([
      ["ok", "true"],
      ["n", "3"],
    ]);
    expect(safeDetail({ nested: { a: 1 } } as never)).toEqual([]);
    expect(safeDetail(undefined)).toEqual([]);
    expect(safeDetail({ route: "/a\r\nBcc: x\u2028y" })).toEqual([["route", "/a Bcc: x y"]]);
  });

  it("the body is plain text with no markup", () => {
    const body = formatAlertBody({
      kind: "mail_test",
      time: T0,
      environment: "development",
      detail: [],
      suppressed: 0,
      throttleMs: 600_000,
    });
    expect(body).not.toMatch(/<[a-z]/i);
  });
});

describe("throttling (one e-mail per kind and route per 10 minutes, per process)", () => {
  const alert = { kind: "server_error" as const, detail: { route: "/a" } };

  it("a repeat inside the window is logged but not e-mailed", async () => {
    const h = harness();
    const alerts = createAlerts(h.deps);
    await alerts.notifyAdmin(alert);
    h.clock.now += 9 * 60_000;
    await alerts.notifyAdmin(alert);
    await alerts.notifyAdmin(alert);
    expect(h.sent).toHaveLength(1);
    expect(h.logs.filter((l) => l.msg === "admin.alert")).toHaveLength(3); // every occurrence is logged
  });

  it("after the window it sends again and says how many were held back", async () => {
    const h = harness();
    const alerts = createAlerts(h.deps);
    await alerts.notifyAdmin(alert);
    await alerts.notifyAdmin(alert);
    await alerts.notifyAdmin(alert);
    h.clock.now += 10 * 60_000;
    await alerts.notifyAdmin(alert);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]!.text).toContain("2 similar alert(s)");
    expect(h.sent[0]!.text).not.toContain("similar alert(s)");
  });

  it("another route or another kind is a separate bucket", async () => {
    const h = harness();
    const alerts = createAlerts(h.deps);
    await alerts.notifyAdmin(alert);
    await alerts.notifyAdmin({ kind: "server_error", detail: { route: "/b" } });
    await alerts.notifyAdmin({ kind: "health_check_failed", detail: { route: "/a" } });
    expect(h.sent).toHaveLength(3);
  });

  it("administrator actions and the mail test are never throttled", async () => {
    const h = harness();
    const alerts = createAlerts(h.deps);
    for (const kind of ["admin_account_created", "admin_password_reset", "admin_sign_in", "mail_test"] as const) {
      await alerts.notifyAdmin({ kind });
      await alerts.notifyAdmin({ kind });
    }
    expect(h.sent).toHaveLength(8);
    expect(isUnthrottled("server_error")).toBe(false);
    expect(isUnthrottled("invitation_delivery_failed")).toBe(false);
    expect(isUnthrottled("health_check_failed")).toBe(false);
  });

  it("a custom window applies, and the memory of kinds is bounded", async () => {
    const h = harness();
    const alerts = createAlerts(h.deps, { throttleMs: 1000, maxTracked: 3 });
    await alerts.notifyAdmin(alert);
    h.clock.now += 1000;
    await alerts.notifyAdmin(alert);
    expect(h.sent).toHaveLength(2);
    for (let i = 0; i < 50; i++) await alerts.notifyAdmin({ kind: "server_error", detail: { route: `/r${i}` } });
    expect(h.sent).toHaveLength(52);
  });

  it("reset forgets the throttle state", async () => {
    const h = harness();
    const alerts = createAlerts(h.deps);
    await alerts.notifyAdmin(alert);
    alerts.reset();
    await alerts.notifyAdmin(alert);
    expect(h.sent).toHaveLength(2);
  });
});

describe("best effort: never throws, never waits long, never delays the response", () => {
  it("never throws when the mail send rejects, fails, or a collaborator throws", async () => {
    const cases: Partial<AlertDeps>[] = [
      {
        send: async () => {
          throw new Error("SMTP down");
        },
      },
      { send: async () => ({ ok: false }) },
      {
        recipient: () => {
          throw new Error("env invalid");
        },
      },
      {
        defer: async () => {
          throw new Error("scheduler broke");
        },
      },
      {
        log: {
          info: () => undefined,
          warn: () => {
            throw new Error("log broke");
          },
        },
      },
      {
        now: () => {
          throw new Error("clock broke");
        },
      },
    ];
    for (const override of cases) {
      const h = harness(override);
      await expect(
        createAlerts(h.deps).notifyAdmin({ kind: "server_error", detail: { route: "/x" } }),
      ).resolves.toBeUndefined();
    }
  });

  it("a failed send is logged by class, without the address", async () => {
    const h = harness({ send: async () => ({ ok: false }) });
    await createAlerts(h.deps).notifyAdmin({ kind: "server_error", detail: { route: "/x" } });
    expect(h.logs.at(-1)).toEqual({ level: "warn", msg: "admin.alert.email_failed", fields: { kind: "server_error" } });
    expect(JSON.stringify(h.logs)).not.toContain(ADMIN);
  });

  it("a sender that never answers is abandoned after the deadline (a few seconds, never forever)", async () => {
    vi.useFakeTimers();
    const h = harness({ send: () => new Promise(() => undefined) });
    const done = createAlerts(h.deps, { sendTimeoutMs: 2_000 }).notifyAdmin({
      kind: "server_error",
      detail: { route: "/x" },
    });
    await vi.advanceTimersByTimeAsync(3_100);
    await expect(done).resolves.toBeUndefined();
    expect(h.logs.some((l) => l.msg === "admin.alert.email_failed")).toBe(true);
  });

  it("the send timeout is handed to the sender", async () => {
    const send = vi.fn(async () => ({ ok: true }));
    await createAlerts(harness({ send }).deps).notifyAdmin({ kind: "mail_test" });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: ADMIN }), { timeoutMs: 5000 });
  });

  it("when the framework can run work after the response, the caller does not wait for the send", async () => {
    let finishSend: (() => void) | undefined;
    let deferred: (() => Promise<void>) | undefined;
    const h = harness({
      send: () => new Promise((resolve) => (finishSend = () => resolve({ ok: true }))),
      defer: async (work) => {
        deferred = work; // like `after()`: registered now, run later
      },
    });
    await createAlerts(h.deps).notifyAdmin({ kind: "server_error", detail: { route: "/x" } });
    expect(deferred).toBeDefined();
    expect(finishSend).toBeUndefined(); // nothing has been sent yet: the response was not delayed
    const running = deferred!();
    await Promise.resolve();
    finishSend!();
    await running;
  });
});

describe("which request errors are alerts (instrumentation onRequestError filter)", () => {
  const context = { routePath: "/companies/[companyId]/reports", routeType: "render" };

  it.each([
    "NEXT_REDIRECT;replace;/login;307;",
    "NEXT_REDIRECT;push;/companies;303;",
    "NEXT_HTTP_ERROR_FALLBACK;404",
    "NEXT_HTTP_ERROR_FALLBACK;401",
    "NEXT_HTTP_ERROR_FALLBACK;403",
    "NEXT_NOT_FOUND",
    "DYNAMIC_SERVER_USAGE",
    "BAILOUT_TO_CLIENT_SIDE_RENDERING",
  ])("control flow %s is NOT a failure", (digest) => {
    const error = Object.assign(new Error("x"), { digest });
    expect(isControlFlowError(error)).toBe(true);
    expect(describeRequestError(error, { path: "/x" }, context)).toBeNull();
  });

  it.each(["UnauthenticatedError", "TenantAccessError", "PasswordChangeRequiredError"])(
    "the application's own access refusal %s is NOT a failure",
    (name) => {
      const error = Object.assign(new Error("x"), { name });
      expect(describeRequestError(error, { path: "/x" }, context)).toBeNull();
    },
  );

  it("a real failure becomes a server_error with route pattern, route type, error class and digest only", () => {
    const error = Object.assign(new TypeError("Cannot read property 'x' of row for Acme Traders <a@b.test>"), {
      digest: "3141592653",
    });
    expect(describeRequestError(error, { path: "/companies/1234/reports?token=abc" }, context)).toEqual({
      kind: "server_error",
      detail: {
        route: "/companies/[companyId]/reports",
        routeType: "render",
        errorName: "TypeError",
        digest: "3141592653",
      },
    });
  });

  it("without a route pattern it uses the path WITHOUT its query string or fragment", () => {
    const alert = describeRequestError(
      new Error("x"),
      { path: "/api/thing?email=a@b.test&token=abc#x" },
      { routeType: "route" },
    );
    expect(alert?.detail).toEqual({ route: "/api/thing", routeType: "route", errorName: "Error" });
  });

  it("never copies the message or stack, and sanitises hostile names, types and digests", () => {
    const error = Object.assign(new Error("SECRET MESSAGE"), {
      name: "Bad Name\nwith newline",
      digest: "has spaces; and ;;",
    });
    const alert = describeRequestError(error, { path: 12 }, { routePath: "x".repeat(500), routeType: "Render!" });
    expect(JSON.stringify(alert)).not.toContain("SECRET");
    expect(alert?.detail).toEqual({ route: "unknown", routeType: "unknown", errorName: "Error" });
  });

  it("non-Error values (strings, null) are failures too, reported as a class `Error` with no text", () => {
    expect(describeRequestError("boom SECRET", { path: "/x" }, {})?.detail).toEqual({
      route: "/x",
      routeType: "unknown",
      errorName: "Error",
    });
    expect(describeRequestError(null, { path: "/x" }, {})).not.toBeNull();
  });
});
