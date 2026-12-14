import { afterEach, describe, expect, it, vi } from "vitest";
import { closedPort, startFakeSmtp, type FakeSmtp, type FakeSmtpOptions } from "../../../tests/support/fake-smtp";
import { createLogger } from "@/lib/logging";
import { createMailer } from "@/lib/mail/transport";
import type { AdminAlert } from "@/lib/alerts";
import { SmtpDelivery, invitationEmail, type InvitationMessage } from "./delivery";
import { generateInvitationToken, invitationLink } from "./token";

const servers: FakeSmtp[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});
async function server(options: FakeSmtpOptions = {}): Promise<FakeSmtp> {
  const s = await startFakeSmtp(options);
  servers.push(s);
  return s;
}

/** The body may be quoted-printable on the wire (long lines, `=`): decode it the way a mail client does. */
function decodeQuotedPrintable(text: string): string {
  return text
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-F]{2})/g, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

const ID = "7c1f4b3e-2a52-4f43-9a73-1f6d8b0f9a11";
const INVITEE = "new.person@example.test";

function message(extra: Partial<InvitationMessage> = {}): InvitationMessage {
  return {
    to: INVITEE,
    companyName: "Sharma Traders",
    roleName: "Accountant",
    inviterName: "Alice Sharma",
    link: invitationLink(generateInvitationToken().token, "https://app.example.test"),
    expiresAt: new Date("2026-12-15T09:30:00Z"),
    invitationId: ID,
    ...extra,
  };
}

/** A SmtpDelivery whose mail goes through the REAL transport to a fake relay; every log line and alert is captured. */
function build(port: number, mailer: Partial<Parameters<typeof createMailer>[0]> = {}) {
  const logLines: string[] = [];
  const logger = createLogger({ level: "debug", sink: (_level, line) => logLines.push(line) });
  const alerts: AdminAlert[] = [];
  const real = createMailer(
    {
      host: "127.0.0.1",
      port,
      secure: false,
      from: "no-reply@example.test",
      production: false,
      connectionTimeoutMs: 1500,
      greetingTimeoutMs: 400,
      socketTimeoutMs: 1500,
      overallTimeoutMs: 3000,
      ...mailer,
    },
    logger,
  );
  const delivery = new SmtpDelivery({
    send: (m) => real.send(m),
    notify: async (a) => void alerts.push(a),
    log: logger,
  });
  return { delivery, logLines, alerts };
}

describe("SmtpDelivery: invitations by e-mail (D-062)", () => {
  it("success: one plain-text message with company, role, inviter, expiry and the link", async () => {
    const smtp = await server();
    const { delivery, alerts } = build(smtp.port);
    const m = message();
    expect(await delivery.deliver(m)).toEqual({ delivered: true });
    expect(alerts).toEqual([]);
    expect(smtp.messages).toHaveLength(1);
    const raw = smtp.messages[0]!.data;
    const data = decodeQuotedPrintable(raw);
    expect(smtp.messages[0]!.to).toEqual([INVITEE]);
    expect(raw).toMatch(/^Subject: Invitation to join Sharma Traders on Khata Grid$/im);
    expect(data).toContain("Alice Sharma has invited you to join Sharma Traders on Khata Grid as Accountant.");
    expect(data).toContain("2026-12-15 09:30 UTC");
    expect(data).toContain(m.link);
    expect(raw).not.toMatch(/text\/html/i);
    expect(delivery.id).toBe("smtp");
  });

  it("the link is built from the message (APP_ORIGIN), and a path-only link is never e-mailed", async () => {
    const smtp = await server();
    const { delivery, alerts, logLines } = build(smtp.port);
    const pathOnly = message({ link: invitationLink(generateInvitationToken().token, undefined) });
    expect(await delivery.deliver(pathOnly)).toEqual({ delivered: false, reason: "failed" });
    expect(smtp.connections()).toBe(0);
    expect(alerts).toEqual([{ kind: "invitation_delivery_failed", detail: { invitationId: ID } }]);
    expect(logLines.join("\n")).not.toContain("#t=");
  });

  it("timeout: the invitation is not delivered, the inviter keeps the link, the administrator is alerted", async () => {
    const smtp = await server({ behaviour: "silent" });
    const { delivery, alerts } = build(smtp.port);
    expect(await delivery.deliver(message())).toEqual({ delivered: false, reason: "failed" });
    expect(alerts).toEqual([{ kind: "invitation_delivery_failed", detail: { invitationId: ID } }]);
  });

  it("rejection (550 for the recipient): same outcome", async () => {
    const smtp = await server({ rcptReply: "550 5.1.1 no such mailbox" });
    const { delivery, alerts } = build(smtp.port);
    expect(await delivery.deliver(message())).toEqual({ delivered: false, reason: "failed" });
    expect(alerts).toEqual([{ kind: "invitation_delivery_failed", detail: { invitationId: ID } }]);
  });

  it("connection refused and a rejected login: same outcome", async () => {
    const down = build(await closedPort());
    expect(await down.delivery.deliver(message())).toEqual({ delivered: false, reason: "failed" });
    const smtp = await server({ credentials: { user: "u", password: "right" } });
    const badLogin = build(smtp.port, { user: "u", password: "wrong" });
    expect(await badLogin.delivery.deliver(message())).toEqual({ delivered: false, reason: "failed" });
    expect(badLogin.alerts).toHaveLength(1);
  });

  it("no log line, alert or failure path ever contains the link, its token, the invitee's address or the server's reply", async () => {
    const m = message();
    const token = m.link.split("#t=")[1]!;
    const smtp = await server({ rcptReply: "550 5.1.1 REPLY-TEXT-MARKER mailbox unavailable" });
    const failing = build(smtp.port);
    await failing.delivery.deliver(m);
    const hung = build((await server({ behaviour: "silent" })).port);
    await hung.delivery.deliver(m);
    const ok = build((await server()).port);
    await ok.delivery.deliver(m);
    const everything = [
      ...failing.logLines,
      ...hung.logLines,
      ...ok.logLines,
      JSON.stringify([...failing.alerts, ...hung.alerts]),
    ].join("\n");
    expect(failing.logLines.length).toBeGreaterThan(0);
    for (const secret of [token, "#t=", "/invitations/accept", INVITEE, "new.person", "REPLY-TEXT-MARKER"]) {
      expect(everything, secret).not.toContain(secret);
    }
    expect(everything).toContain(ID); // the invitation id is not secret and stays useful
  });

  it("a sender that throws is a failure like any other (never an exception to the caller)", async () => {
    const alerts: AdminAlert[] = [];
    const delivery = new SmtpDelivery({
      send: async () => {
        throw new Error("boom with https://app.example.test/invitations/accept#t=abc");
      },
      notify: async (a) => void alerts.push(a),
      log: { warn: vi.fn() },
    });
    await expect(delivery.deliver(message())).resolves.toEqual({ delivered: false, reason: "failed" });
    expect(alerts).toHaveLength(1);
  });

  it("a failing alert hook does not change the outcome; mail that is not configured is `disabled`, not a failure", async () => {
    const broken = new SmtpDelivery({
      send: async () => ({ ok: false, reason: "timeout", mailId: "x" }),
      notify: async () => {
        throw new Error("alert broke");
      },
      log: { warn: vi.fn() },
    });
    await expect(broken.deliver(message())).resolves.toEqual({ delivered: false, reason: "failed" });
    const notify = vi.fn(async () => undefined);
    const off = new SmtpDelivery({
      send: async () => ({ ok: false, reason: "not_configured", mailId: "none" }),
      notify,
      log: { warn: vi.fn() },
    });
    await expect(off.deliver(message())).resolves.toEqual({ delivered: false, reason: "disabled" });
    expect(notify).not.toHaveBeenCalled();
  });

  it("without an invitation id the alert still goes out, with no detail", async () => {
    const alerts: AdminAlert[] = [];
    const delivery = new SmtpDelivery({
      send: async () => ({ ok: false, reason: "timeout", mailId: "x" }),
      notify: async (a) => void alerts.push(a),
      log: { warn: vi.fn() },
    });
    await delivery.deliver(message({ invitationId: undefined }));
    expect(alerts).toEqual([{ kind: "invitation_delivery_failed", detail: {} }]);
  });
});

describe("invitationEmail: untrusted names cannot break the message", () => {
  it("flattens line breaks in company, role and inviter names (no header injection, no fake paragraphs)", () => {
    const { subject, text } = invitationEmail(
      message({
        companyName: "Evil\r\nBcc: victim@example.test",
        roleName: "Role\n\nClick https://evil.example",
        inviterName: null,
      }),
    );
    expect(subject).not.toMatch(/[\r\n]/);
    expect(subject).toBe("Invitation to join Evil Bcc: victim@example.test on Khata Grid");
    expect(text).toContain("A colleague has invited you");
    expect(text).not.toMatch(/\n\nClick/);
  });
  it("bounds very long names", () => {
    const { subject } = invitationEmail(message({ companyName: "C".repeat(500) }));
    expect(subject.length).toBeLessThan(140);
  });
});
