import { afterEach, describe, expect, it } from "vitest";
import { closedPort, startFakeSmtp, type FakeSmtp, type FakeSmtpOptions } from "../../../tests/support/fake-smtp";
import { buildTransportOptions, classifyMailError, createMailer, type MailerConfig } from "./transport";
import { isPlainEmailAddress, isSafeSubject, singleLine } from "./validate";

const PASSWORD = "relay-PASSWORD-s3cret-91ac";
const USER = "relay-user-77";
const RECIPIENT = "recipient.person@example.test";
const BODY = "BODY-MARKER-4471 plain text body";

const servers: FakeSmtp[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function server(options: FakeSmtpOptions = {}): Promise<FakeSmtp> {
  const s = await startFakeSmtp(options);
  servers.push(s);
  return s;
}

function capture() {
  const lines: string[] = [];
  const record = (level: string) => (msg: string, fields?: Readonly<Record<string, unknown>>) =>
    void lines.push(JSON.stringify({ level, msg, ...fields }));
  return { log: { info: record("info"), warn: record("warn") }, lines };
}

function config(port: number, extra: Partial<MailerConfig> = {}): MailerConfig {
  return {
    host: "127.0.0.1",
    port,
    secure: false,
    from: "no-reply@example.test",
    production: false,
    connectionTimeoutMs: 1500,
    greetingTimeoutMs: 1500,
    socketTimeoutMs: 1500,
    overallTimeoutMs: 5000,
    ...extra,
  };
}

const message = { to: RECIPIENT, subject: "Hello there", text: BODY };

describe("sending plain text through an SMTP relay", () => {
  it("delivers one plain-text message with the fixed display name and no HTML part", async () => {
    const smtp = await server();
    const { log } = capture();
    const result = await createMailer(config(smtp.port), log).send(message);
    expect(result).toMatchObject({ ok: true });
    expect(smtp.messages).toHaveLength(1);
    const m = smtp.messages[0]!;
    expect(m.from).toBe("no-reply@example.test");
    expect(m.to).toEqual([RECIPIENT]);
    expect(m.data).toMatch(/^From: "?Khata Grid"? <no-reply@example\.test>$/im);
    expect(m.data).toMatch(/^Subject: Hello there$/im);
    expect(m.data).toMatch(/^Content-Type: text\/plain/im);
    expect(m.data).not.toMatch(/text\/html|multipart/i);
    expect(m.data).toContain(BODY);
  });

  it("uses our own sending domain as the EHLO name, never this machine's host name", async () => {
    const smtp = await server();
    await createMailer(config(smtp.port), capture().log).send(message);
    expect(smtp.commands.find((c) => c.toUpperCase().startsWith("EHLO"))).toBe("EHLO example.test");
  });

  it("logs in with the configured credentials", async () => {
    const smtp = await server({ credentials: { user: USER, password: PASSWORD } });
    const result = await createMailer(config(smtp.port, { user: USER, password: PASSWORD }), capture().log).send(
      message,
    );
    expect(result.ok).toBe(true);
    expect(smtp.messages).toHaveLength(1);
  });

  it("a rejected login is reported as `auth` and nothing is delivered", async () => {
    const smtp = await server({ credentials: { user: USER, password: PASSWORD } });
    const result = await createMailer(
      config(smtp.port, { user: USER, password: "wrong-password" }),
      capture().log,
    ).send(message);
    expect(result).toMatchObject({ ok: false, reason: "auth" });
    expect(smtp.messages).toHaveLength(0);
  });

  it("a refused connection is reported as `connection`", async () => {
    const result = await createMailer(config(await closedPort()), capture().log).send(message);
    expect(result).toMatchObject({ ok: false, reason: "connection" });
  });

  it("a server that never greets is a `timeout` (greeting timeout), and it returns promptly", async () => {
    const smtp = await server({ behaviour: "silent" });
    const started = Date.now();
    const result = await createMailer(config(smtp.port, { greetingTimeoutMs: 300 }), capture().log).send(message);
    expect(result).toMatchObject({ ok: false, reason: "timeout" });
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it("the overall cap ends a send even when the library's own timeouts are long", async () => {
    const smtp = await server({ behaviour: "silent" });
    const started = Date.now();
    const result = await createMailer(
      config(smtp.port, { greetingTimeoutMs: 20_000, connectionTimeoutMs: 20_000, socketTimeoutMs: 20_000 }),
      capture().log,
    ).send(message, { timeoutMs: 300 });
    expect(result).toMatchObject({ ok: false, reason: "timeout" });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("a rejected recipient (550) is `rejected`", async () => {
    const smtp = await server({ rcptReply: "550 5.1.1 no such user" });
    expect(await createMailer(config(smtp.port), capture().log).send(message)).toMatchObject({
      ok: false,
      reason: "rejected",
    });
    expect(smtp.messages).toHaveLength(0);
  });

  it("4xx replies are `temporary`, 5xx replies are `permanent`", async () => {
    const cases: [FakeSmtpOptions, string][] = [
      [{ mailReply: "451 4.3.0 try again later" }, "temporary"],
      [{ rcptReply: "450 4.2.1 mailbox busy" }, "temporary"],
      [{ dataReply: "451 4.3.0 local error" }, "temporary"],
      [{ dataReply: "554 5.7.1 message refused" }, "permanent"],
    ];
    for (const [options, reason] of cases) {
      const smtp = await server(options);
      const result = await createMailer(config(smtp.port), capture().log).send(message);
      expect(result, JSON.stringify(options)).toMatchObject({ ok: false, reason });
      expect(smtp.messages).toHaveLength(0);
    }
  });

  it("a 421 greeting (service busy) is a failure, never a success", async () => {
    const smtp = await server({ greeting: "421 4.3.2 service shutting down" });
    const result = await createMailer(config(smtp.port), capture().log).send(message);
    expect(result.ok).toBe(false);
  });
});

describe("header injection and malformed input are refused before any connection is made", () => {
  const refused: [string, { to: string; subject: string; text: string }][] = [
    ["a recipient with CRLF and a Bcc header", { ...message, to: `${RECIPIENT}\r\nBcc: victim@example.test` }],
    ["a recipient with a bare LF", { ...message, to: `${RECIPIENT}\nRCPT TO:<x@example.test>` }],
    ["two recipients", { ...message, to: `${RECIPIENT},second@example.test` }],
    ["a display name", { ...message, to: `Person <${RECIPIENT}>` }],
    ["a quoted local part", { ...message, to: '"a b"@example.test' }],
    ["an empty recipient", { ...message, to: "" }],
    ["a subject with CRLF", { ...message, subject: "Hi\r\nBcc: victim@example.test" }],
    ["a subject with a bare CR", { ...message, subject: "Hi\rthere" }],
    ["a subject with a Unicode line separator", { ...message, subject: "Hi\u2028there" }],
    ["an empty subject", { ...message, subject: "  " }],
    ["an empty body", { ...message, text: "   " }],
    ["an oversized body", { ...message, text: "x".repeat(20_001) }],
    ["a body with NUL", { ...message, text: "a\0b" }],
  ];
  it.each(refused)("%s", async (_name, input) => {
    const smtp = await server();
    const { log, lines } = capture();
    const result = await createMailer(config(smtp.port), log).send(input);
    expect(result).toMatchObject({ ok: false, reason: "invalid" });
    expect(smtp.connections()).toBe(0);
    expect(lines.join("\n")).not.toContain("victim");
  });

  it("a body may contain newlines (and lines that start with a dot survive transparently)", async () => {
    const smtp = await server();
    const text = "line one\n.line starting with a dot\n\nline four";
    expect((await createMailer(config(smtp.port), capture().log).send({ ...message, text })).ok).toBe(true);
    expect(smtp.messages[0]!.data).toContain(".line starting with a dot");
  });
});

describe("what reaches the log", () => {
  it("no secret, address or body text appears in any line, on success or on any failure", async () => {
    const { log, lines } = capture();
    const ok = await server({ credentials: { user: USER, password: PASSWORD } });
    const bad = await server({ credentials: { user: USER, password: PASSWORD }, rcptReply: "550 no such user" });
    const secrets = { user: USER, password: PASSWORD };
    await createMailer(config(ok.port, secrets), log).send(message); // success
    await createMailer(config(ok.port, { ...secrets, password: "wrong" }), log).send(message); // auth failure
    await createMailer(config(bad.port, secrets), log).send(message); // rejected recipient
    await createMailer(config(await closedPort(), secrets), log).send(message); // connection refused
    await createMailer(config(ok.port, secrets), log).send({ ...message, to: "a@b.c\r\nBcc: x@y.z" }); // refused locally
    const text = lines.join("\n");
    expect(lines.length).toBeGreaterThanOrEqual(5);
    for (const secret of [
      PASSWORD,
      "wrong",
      USER,
      RECIPIENT,
      "recipient.person",
      BODY,
      "BODY-MARKER",
      "example.test",
    ]) {
      expect(text, secret).not.toContain(secret);
    }
    // what IS logged: an event name, a short random id and (for failures) a class
    expect(text).toMatch(/"msg":"mail\.sent","mailId":"[0-9a-f]{12}"/);
    expect(text).toMatch(/"msg":"mail\.failed","mailId":"[0-9a-f]{12}","reason":"auth"/);
    expect(text).toMatch(/"reason":"rejected"/);
    expect(text).toMatch(/"reason":"connection"/);
    expect(text).toMatch(/"msg":"mail\.refused"/);
  });

  it("every send gets its own message id", async () => {
    const smtp = await server();
    const mailer = createMailer(config(smtp.port), capture().log);
    const a = await mailer.send(message);
    const b = await mailer.send(message);
    expect(a.mailId).not.toBe(b.mailId);
  });
});

describe("TLS policy (D-062: in production never plaintext)", () => {
  it("production over STARTTLS ports REQUIRES the upgrade and verifies the certificate (TLS 1.2 or newer)", () => {
    const o = buildTransportOptions(config(587, { production: true, secure: false }));
    expect(o).toMatchObject({ secure: false, requireTLS: true, ignoreTLS: false });
    expect(o.tls).toMatchObject({ rejectUnauthorized: true, minVersion: "TLSv1.2" });
  });
  it("production with implicit TLS is secure from the first byte, certificate verified", () => {
    const o = buildTransportOptions(config(465, { production: true, secure: true }));
    expect(o).toMatchObject({ secure: true, ignoreTLS: false });
    expect(o.tls).toMatchObject({ rejectUnauthorized: true });
  });
  it("development may talk to a plaintext local sink", () => {
    expect(buildTransportOptions(config(2525, { production: false }))).toMatchObject({
      requireTLS: false,
      secure: false,
    });
  });
  it("message content can never make the library read a file or fetch a URL", () => {
    expect(buildTransportOptions(config(587))).toMatchObject({ disableFileAccess: true, disableUrlAccess: true });
  });
  it("timeouts: connect 10 s, greeting 10 s, socket 15 s by default", () => {
    const base = { host: "h.example.test", port: 587, secure: false, from: "a@example.test", production: true };
    expect(buildTransportOptions(base)).toMatchObject({
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });
  });
  it("a production send to a server that does not offer STARTTLS FAILS and delivers nothing", async () => {
    const smtp = await server(); // plaintext only, no STARTTLS offered
    const result = await createMailer(config(smtp.port, { production: true }), capture().log).send(message);
    expect(result.ok).toBe(false);
    expect(smtp.messages).toHaveLength(0);
    expect(smtp.wire()).not.toContain(BODY); // the message body never went over the plaintext connection
  });
});

describe("error classification looks at codes only", () => {
  it.each([
    [{ code: "EAUTH" }, "auth"],
    [{ code: "ETIMEDOUT" }, "timeout"],
    [{ code: "ETLS" }, "tls"],
    [{ code: "EENVELOPE", responseCode: 550 }, "rejected"],
    [{ code: "EENVELOPE", responseCode: 452 }, "temporary"],
    [{ code: "EMESSAGE", responseCode: 554 }, "permanent"],
    [{ code: "EMESSAGE", responseCode: 451 }, "temporary"],
    [{ code: "ECONNECTION" }, "connection"],
    [{ code: "ESOCKET" }, "connection"],
    [{}, "failed"],
    [null, "failed"],
    ["boom", "failed"],
  ])("%j -> %s", (error, reason) => {
    expect(classifyMailError(error)).toBe(reason);
  });
  it("never reads the message text: a secret inside it cannot become a class", () => {
    expect(classifyMailError(new Error(`auth failed for ${PASSWORD}`))).toBe("failed");
  });
});

describe("pure validators", () => {
  it.each(["a@example.test", "first.last+tag@sub.example.co.in", "x_y@example.test"])("accepts %s", (v) => {
    expect(isPlainEmailAddress(v)).toBe(true);
  });
  it.each([
    "",
    "a",
    "a@b",
    "a@b.c",
    "a@@example.test",
    ".a@example.test",
    "a.@example.test",
    "a..b@example.test",
    "a b@example.test",
    "a@exa_mple.test",
    "a@example.test\n",
    "a@-example.test",
    "<a@example.test>",
    "ü@example.test",
  ])("rejects %j", (v) => {
    expect(isPlainEmailAddress(v)).toBe(false);
  });
  it("subjects: one line only", () => {
    expect(isSafeSubject("Invitation to join Acme on Khata Grid")).toBe(true);
    expect(isSafeSubject("a\nb")).toBe(false);
  });
  it("singleLine flattens untrusted names and bounds them", () => {
    expect(singleLine("Acme\r\nBcc: x@y.z\t Ltd")).toBe("Acme Bcc: x@y.z Ltd");
    expect(singleLine("x".repeat(200)).length).toBe(80);
    expect(singleLine(null)).toBe("");
  });
});
