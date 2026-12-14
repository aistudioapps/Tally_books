/**
 * The application's own outgoing mail (D-062) against a REAL SMTP server: the local mail sink (compose profile `mail`,
 * SMTP on 127.0.0.1:1025). The real nodemailer transport sends; the sink records what it received; we read it back over
 * the sink's HTTP API. Covers: the mailer, the administrator alert e-mail (and its "no personal data" rule), and the
 * invitation e-mail adapter.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { createAlerts } from "../../src/lib/alerts/alerts";
import { createMailer, type MailerConfig, type MailLog } from "../../src/lib/mail/transport";
import { SmtpDelivery } from "../../src/modules/invitations/delivery";
import { MAILSINK_SMTP_PORT } from "../../scripts/db/lib.mjs";
import { messagesFor, requireMailServices, settledMessagesFor, waitForMail } from "./support/mailsink";

const CONFIG: MailerConfig = {
  host: "127.0.0.1",
  port: MAILSINK_SMTP_PORT,
  secure: false,
  from: "no-reply@khata.test",
  production: false,
  overallTimeoutMs: 10_000,
};

const logged: { level: string; msg: string; fields?: unknown }[] = [];
const log: MailLog = {
  info: (msg, fields) => logged.push({ level: "info", msg, fields }),
  warn: (msg, fields) => logged.push({ level: "warn", msg, fields }),
};

function address(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}@example.test`;
}

/** Quoted-printable soft line breaks and escapes, so a long link can be read back from the raw message. */
function decodeQuotedPrintable(value: string): string {
  return value
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-F]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

beforeAll(async () => {
  await requireMailServices();
});

describe("the SMTP mailer against a real server", () => {
  it("delivers one plain-text message with the fixed display name, and the log carries no address or body", async () => {
    const to = address("mailer");
    const mailer = createMailer(CONFIG, log);
    const result = await mailer.send({ to, subject: "A plain subject", text: "Line one\nLine two" });
    expect(result.ok).toBe(true);

    const [mail] = await waitForMail(to);
    expect(mail?.subject).toBe("A plain subject");
    expect(mail?.from).toContain("no-reply@khata.test");
    expect(mail?.contentType).toMatch(/^text\/plain/);
    expect(mail?.text).toContain("Line one");
    expect(mail?.raw).toMatch(/From: "?Khata Grid"?\s*<no-reply@khata\.test>/);

    const text = JSON.stringify(logged);
    expect(text).not.toContain(to);
    expect(text).not.toContain("Line one");
  });

  it("refuses a header-injection attempt locally: nothing reaches the server", async () => {
    const to = address("inject");
    const mailer = createMailer(CONFIG, log);
    const result = await mailer.send({ to: `${to}\r\nBcc: other@example.test`, subject: "x", text: "body" });
    expect(result).toMatchObject({ ok: false, reason: "invalid" });
    const subject = await mailer.send({ to, subject: "x\r\nBcc: other@example.test", text: "body" });
    expect(subject).toMatchObject({ ok: false, reason: "invalid" });
    expect(await settledMessagesFor(to)).toEqual([]);
  });

  it("reports a refused connection as `connection`, quickly", async () => {
    const mailer = createMailer({ ...CONFIG, port: 9, overallTimeoutMs: 5_000 }, log);
    const started = Date.now();
    const result = await mailer.send({ to: address("down"), subject: "x", text: "body" });
    expect(result).toMatchObject({ ok: false, reason: "connection" });
    expect(Date.now() - started).toBeLessThan(6_000);
  });
});

describe("administrator alerts through the real mailer", () => {
  function alertsTo(recipient: string) {
    const mailer = createMailer(CONFIG, log);
    const alertLog: string[] = [];
    const alerts = createAlerts(
      {
        now: () => new Date(),
        environment: () => "test",
        recipient: () => recipient,
        send: (message, options) => mailer.send(message, options),
        log: {
          info: (msg, fields) => alertLog.push(JSON.stringify([msg, fields])),
          warn: (msg, fields) => alertLog.push(JSON.stringify([msg, fields])),
        },
        defer: (work) => work(),
      },
      { throttleMs: 60_000 },
    );
    return { alerts, alertLog };
  }

  it("a server error reaches the administrator with the route and error class only; repeats are throttled", async () => {
    const admin = address("admin");
    const { alerts } = alertsTo(admin);
    const detail = {
      route: "/companies/[companyId]/vouchers?token=SECRET123",
      errorName: "TypeError",
      email: "person@example.test", // must be dropped
      message: "Cannot read properties of undefined", // free text must be dropped
    };
    await alerts.notifyAdmin({ kind: "server_error", detail });
    await alerts.notifyAdmin({ kind: "server_error", detail });
    await alerts.notifyAdmin({ kind: "server_error", detail });

    const mails = await waitForMail(admin);
    await settledMessagesFor(admin);
    const received = await messagesFor(admin);
    expect(received).toHaveLength(1); // three alerts, one e-mail (throttled)
    const body = decodeQuotedPrintable(mails[0]!.raw);
    expect(mails[0]!.subject).toMatch(/server_error|server error/i);
    expect(body).toContain("/companies/[companyId]/vouchers");
    expect(body).toContain("TypeError");
    for (const forbidden of ["SECRET123", "person@example.test", "Cannot read properties"]) {
      expect(body).not.toContain(forbidden);
    }
  });

  it("administrator actions are never throttled", async () => {
    const admin = address("admin2");
    const { alerts } = alertsTo(admin);
    await alerts.notifyAdmin({
      kind: "admin_password_reset",
      detail: { targetUserId: "3f0c6a52-8d1e-4d8e-9a43-0b6f8f1d2c11" },
    });
    await alerts.notifyAdmin({
      kind: "admin_password_reset",
      detail: { targetUserId: "3f0c6a52-8d1e-4d8e-9a43-0b6f8f1d2c11" },
    });
    expect(await waitForMail(admin, () => true, { count: 2 })).toHaveLength(2);
  });

  it("a mail server that is down never throws into the caller", async () => {
    const mailer = createMailer({ ...CONFIG, port: 9, overallTimeoutMs: 3_000 }, log);
    const alerts = createAlerts({
      now: () => new Date(),
      environment: () => "test",
      recipient: () => "admin@example.test",
      send: (message, options) => mailer.send(message, options),
      log: { info: () => undefined, warn: () => undefined },
      defer: (work) => work(),
    });
    await expect(
      alerts.notifyAdmin({ kind: "health_check_failed", detail: { route: "/api/health" } }),
    ).resolves.toBeUndefined();
  });
});

describe("the invitation e-mail adapter through the real mailer", () => {
  it("delivers the invitation with the accept link; the failure path logs no link or address", async () => {
    const to = address("invitee");
    const mailer = createMailer(CONFIG, log);
    const failures: string[] = [];
    const delivery = new SmtpDelivery({
      send: (message) => mailer.send(message),
      notify: () => Promise.resolve(),
      log: { warn: (msg, fields) => failures.push(JSON.stringify([msg, fields])) },
    });
    const link = `http://localhost:3000/invitations/accept?token=${"t".repeat(43)}`;
    const result = await delivery.deliver({
      to,
      companyName: "Mehta Traders",
      roleName: "Accountant",
      inviterName: "Asha Rao",
      link,
      expiresAt: new Date("2030-01-02T03:04:00Z"),
      invitationId: randomUUID(),
    });
    expect(result).toEqual({ delivered: true });

    const [mail] = await waitForMail(to);
    const body = decodeQuotedPrintable(mail!.raw);
    expect(body).toContain(link);
    expect(body).toContain("Mehta Traders");
    expect(body).toContain("2030-01-02 03:04 UTC");
    expect(failures).toEqual([]);

    // Same adapter, mail server down: a failure result, and nothing sensitive in the failure log.
    const down = createMailer({ ...CONFIG, port: 9, overallTimeoutMs: 3_000 }, log);
    const notices: unknown[] = [];
    const failing = new SmtpDelivery({
      send: (message) => down.send(message),
      notify: (alert) => {
        notices.push(alert);
        return Promise.resolve();
      },
      log: { warn: (msg, fields) => failures.push(JSON.stringify([msg, fields])) },
    });
    const invitationId = randomUUID();
    const failed = await failing.deliver({
      to,
      companyName: "Mehta Traders",
      roleName: "Accountant",
      inviterName: null,
      link,
      expiresAt: new Date("2030-01-02T03:04:00Z"),
      invitationId,
    });
    expect(failed).toEqual({ delivered: false, reason: "failed" });
    const text = JSON.stringify([failures, notices]);
    expect(text).not.toContain(link);
    expect(text).not.toContain("t".repeat(43));
    expect(text).not.toContain(to);
    expect(text).toContain(invitationId);
    expect(notices).toEqual([{ kind: "invitation_delivery_failed", detail: { invitationId } }]);
  });
});
