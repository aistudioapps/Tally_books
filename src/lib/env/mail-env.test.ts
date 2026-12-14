import { describe, expect, it } from "vitest";
import { EnvValidationError, parseServerEnv } from "./schema";

const BASE = {
  DATABASE_URL: "postgresql://app_runtime:pw-not-real@127.0.0.1:54322/postgres",
  AUTH_API_URL: "http://127.0.0.1:54321",
};
const SENTINEL = "smtp-SENTINEL-pw-7d1e";
const SMTP = { SMTP_HOST: "smtp.relay.example.test", MAIL_FROM: "no-reply@example.test" };

const dev = (extra: Record<string, string>) => parseServerEnv({ ...BASE, NODE_ENV: "development", ...extra });
const prod = (extra: Record<string, string>) => parseServerEnv({ ...BASE, NODE_ENV: "production", ...extra });
const problems = (fn: () => unknown): string[] => {
  try {
    fn();
    return [];
  } catch (error) {
    expect(error).toBeInstanceOf(EnvValidationError);
    return (error as EnvValidationError).issues.map((i) => `${i.name}:${i.problem}`).sort();
  }
};

describe("outgoing mail variables (D-062)", () => {
  it("everything is unset by default: no e-mail, port 587, STARTTLS", () => {
    const e = dev({});
    expect(e.SMTP_HOST).toBeUndefined();
    expect(e.SMTP_PORT).toBe(587);
    expect(e.SMTP_SECURE).toBe(false);
    expect(e.SMTP_USER).toBeUndefined();
    expect(e.SMTP_PASSWORD).toBeUndefined();
    expect(e.MAIL_FROM).toBeUndefined();
    expect(e.ADMIN_ALERT_EMAIL).toBeUndefined();
    expect(e.INVITATION_DELIVERY).toBe("disabled");
  });

  it("empty values count as unset", () => {
    const e = dev({ SMTP_HOST: "", SMTP_PORT: " ", SMTP_USER: "", SMTP_PASSWORD: "", MAIL_FROM: "", SMTP_SECURE: "" });
    expect(e.SMTP_HOST).toBeUndefined();
    expect(e.SMTP_PORT).toBe(587);
  });

  it("accepts a full relay configuration", () => {
    const e = prod({
      ...SMTP,
      SMTP_PORT: "465",
      SMTP_SECURE: "true",
      SMTP_USER: "apikey-user",
      SMTP_PASSWORD: SENTINEL,
      ADMIN_ALERT_EMAIL: "Ops@Example.test",
    });
    expect(e).toMatchObject({
      SMTP_HOST: "smtp.relay.example.test",
      SMTP_PORT: 465,
      SMTP_SECURE: true,
      SMTP_USER: "apikey-user",
      SMTP_PASSWORD: SENTINEL,
      MAIL_FROM: "no-reply@example.test",
      ADMIN_ALERT_EMAIL: "ops@example.test",
    });
  });

  it("a host needs a sender address", () => {
    expect(problems(() => dev({ SMTP_HOST: SMTP.SMTP_HOST }))).toEqual(["MAIL_FROM:missing"]);
  });

  it("user and password come together or not at all", () => {
    expect(problems(() => dev({ ...SMTP, SMTP_USER: "u" }))).toEqual(["SMTP_PASSWORD:missing"]);
    expect(problems(() => dev({ ...SMTP, SMTP_PASSWORD: "p" }))).toEqual(["SMTP_USER:missing"]);
    expect(problems(() => dev({ ...SMTP, SMTP_USER: "u", SMTP_PASSWORD: "p" }))).toEqual([]);
  });

  it.each(["0", "65536", "99999", "12345678", "-1", "5.7", "abc", "58 7", "0587x"])("rejects port %s", (port) => {
    expect(problems(() => dev({ ...SMTP, SMTP_PORT: port }))).toEqual(["SMTP_PORT:invalid"]);
  });
  it.each(["1", "25", "465", "587", "2525", "65535"])("accepts port %s", (port) => {
    expect(dev({ ...SMTP, SMTP_PORT: port }).SMTP_PORT).toBe(Number(port));
  });

  it.each([
    ["a URL", "smtp://smtp.example.test"],
    ["with a port", "smtp.example.test:587"],
    ["with a path", "smtp.example.test/x"],
    ["with credentials", "user:pw@smtp.example.test"],
    ["with a space", "smtp .example.test"],
    ["a trailing dot label", "smtp..example.test"],
    ["a newline", "smtp.example.test\nRCPT TO:<x@y.z>"],
  ])("rejects a host %s", (_name, host) => {
    expect(problems(() => dev({ SMTP_HOST: host, MAIL_FROM: SMTP.MAIL_FROM }))).toEqual(["SMTP_HOST:invalid"]);
  });

  it.each([
    ["a display name", "Khata <a@example.test>"],
    ["a comma list", "a@example.test,b@example.test"],
    ["a newline (header injection)", "a@example.test\nBcc: x@example.test"],
    ["no domain dot", "a@localhost"],
    ["quoted", '"a b"@example.test'],
    ["non-ASCII", "ä@example.test"],
  ])("rejects a sender or alert address with %s", (_name, value) => {
    expect(problems(() => dev({ ...SMTP, MAIL_FROM: value }))).toEqual(["MAIL_FROM:invalid"]);
    expect(problems(() => dev({ ADMIN_ALERT_EMAIL: value }))).toEqual(["ADMIN_ALERT_EMAIL:invalid"]);
  });

  it("rejects control characters in credentials", () => {
    expect(problems(() => dev({ ...SMTP, SMTP_USER: "u\r\nRSET", SMTP_PASSWORD: "p" }))).toEqual(["SMTP_USER:invalid"]);
    expect(problems(() => dev({ ...SMTP, SMTP_USER: "u", SMTP_PASSWORD: "p\nq" }))).toEqual(["SMTP_PASSWORD:invalid"]);
  });

  it("SMTP_SECURE is true or false only", () => {
    expect(dev({ ...SMTP, SMTP_SECURE: "true" }).SMTP_SECURE).toBe(true);
    expect(dev({ ...SMTP, SMTP_SECURE: "false" }).SMTP_SECURE).toBe(false);
    for (const v of ["1", "yes", "TRUE", "tls"]) {
      expect(problems(() => dev({ ...SMTP, SMTP_SECURE: v }))).toEqual(["SMTP_SECURE:invalid"]);
    }
  });

  it("production refuses a developer-machine relay (the local mail sink is for development and test only)", () => {
    for (const host of ["localhost", "127.0.0.1", "mailsink", "10.0.0.5", "192.168.1.9", "relay.internal"]) {
      expect(problems(() => prod({ SMTP_HOST: host, MAIL_FROM: SMTP.MAIL_FROM }))).toEqual(["SMTP_HOST:invalid"]);
      expect(dev({ SMTP_HOST: host, MAIL_FROM: SMTP.MAIL_FROM }).SMTP_HOST).toBe(host); // fine on a developer machine
    }
  });

  it("never echoes a value in an error", () => {
    for (const source of [
      { ...BASE, NODE_ENV: "production", ...SMTP, SMTP_USER: "u", SMTP_PASSWORD: `${SENTINEL}\n` },
      { ...BASE, NODE_ENV: "production", SMTP_HOST: `${SENTINEL} x`, MAIL_FROM: "a@example.test" },
      { ...BASE, NODE_ENV: "production", SMTP_HOST: "smtp.example.test", MAIL_FROM: SENTINEL },
      { ...BASE, NODE_ENV: "production", SMTP_HOST: "smtp.example.test", SMTP_PASSWORD: SENTINEL },
    ]) {
      try {
        parseServerEnv(source);
        throw new Error("expected failure");
      } catch (error) {
        const e = error as EnvValidationError;
        expect(e).toBeInstanceOf(EnvValidationError);
        expect(e.message).not.toContain(SENTINEL);
        expect(JSON.stringify(e.issues)).not.toContain(SENTINEL);
        expect(String(e.stack)).not.toContain(SENTINEL);
      }
    }
  });
});

describe("ADMIN_ALERT_EMAIL default", () => {
  it("is the first platform administrator when not set", () => {
    expect(dev({ PLATFORM_ADMIN_EMAILS: " Root@Example.test , second@example.test" }).ADMIN_ALERT_EMAIL).toBe(
      "root@example.test",
    );
  });
  it("an explicit value wins", () => {
    expect(
      dev({ PLATFORM_ADMIN_EMAILS: "root@example.test", ADMIN_ALERT_EMAIL: "alerts@example.test" }).ADMIN_ALERT_EMAIL,
    ).toBe("alerts@example.test");
  });
  it("stays unset when there is neither", () => {
    expect(dev({}).ADMIN_ALERT_EMAIL).toBeUndefined();
  });
});

describe("INVITATION_DELIVERY=smtp", () => {
  it("is accepted once SMTP is configured (development needs no origin)", () => {
    expect(dev({ ...SMTP, INVITATION_DELIVERY: "smtp" }).INVITATION_DELIVERY).toBe("smtp");
  });
  it("requires SMTP to be configured", () => {
    expect(problems(() => dev({ INVITATION_DELIVERY: "smtp" }))).toEqual(["SMTP_HOST:missing"]);
  });
  it("in production also requires APP_ORIGIN, and it must be https", () => {
    expect(problems(() => prod({ ...SMTP, INVITATION_DELIVERY: "smtp" }))).toEqual(["APP_ORIGIN:missing"]);
    expect(
      problems(() => prod({ ...SMTP, INVITATION_DELIVERY: "smtp", APP_ORIGIN: "http://app.example.test" })),
    ).toEqual(["APP_ORIGIN:invalid"]);
    expect(
      prod({ ...SMTP, INVITATION_DELIVERY: "smtp", APP_ORIGIN: "https://app.example.test" }).INVITATION_DELIVERY,
    ).toBe("smtp");
  });
  it("reports each missing variable once", () => {
    expect(problems(() => prod({ INVITATION_DELIVERY: "smtp" }))).toEqual(["APP_ORIGIN:missing", "SMTP_HOST:missing"]);
  });
});
