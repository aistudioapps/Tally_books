import { describe, expect, it } from "vitest";
import { EnvValidationError, isHttpOrigin, parseServerEnv } from "./schema";

const BASE = {
  DATABASE_URL: "postgresql://app_runtime:pw-not-real@127.0.0.1:54322/postgres",
  AUTH_API_URL: "http://127.0.0.1:54321",
};
const prod = (extra: Record<string, string>) => parseServerEnv({ ...BASE, NODE_ENV: "production", ...extra });
const dev = (extra: Record<string, string>) => parseServerEnv({ ...BASE, NODE_ENV: "development", ...extra });
const problems = (fn: () => unknown): string[] => {
  try {
    fn();
    return [];
  } catch (error) {
    return (error as EnvValidationError).issues.map((i) => `${i.name}:${i.problem}`);
  }
};

describe("INVITATION_DELIVERY (D-039): delivery is disabled unless explicitly, and safely, configured", () => {
  it("defaults to disabled in every environment", () => {
    expect(dev({}).INVITATION_DELIVERY).toBe("disabled");
    expect(prod({}).INVITATION_DELIVERY).toBe("disabled");
  });
  it("accepts the test outbox outside production only", () => {
    expect(dev({ INVITATION_DELIVERY: "capture" }).INVITATION_DELIVERY).toBe("capture");
    expect(problems(() => prod({ INVITATION_DELIVERY: "capture" }))).toEqual(["INVITATION_DELIVERY:invalid"]);
  });
  it.each(["ses", "sendgrid", "enabled", "true", "1"])(
    "rejects %s: only a provider with an adapter is accepted (`smtp` has one since D-062; see mail-env.test.ts)",
    (value) => {
      expect(problems(() => dev({ INVITATION_DELIVERY: value }))).toEqual(["INVITATION_DELIVERY:invalid"]);
    },
  );
});

describe("APP_ORIGIN: only a bare http(s) origin; https in production; never echoed", () => {
  it.each(["http://localhost:3000", "https://app.example.test", "https://app.example.test/"])("accepts %s", (v) => {
    expect(isHttpOrigin(v)).toBe(true);
  });
  it.each([
    "https://app.example.test/path",
    "https://app.example.test?x=1",
    "https://app.example.test#frag",
    "https://user:pw@app.example.test",
    "ftp://app.example.test",
    "javascript:alert(1)",
    "app.example.test",
    "https://app.example.test//",
  ])("rejects %s", (v) => {
    expect(isHttpOrigin(v)).toBe(false);
    expect(problems(() => dev({ APP_ORIGIN: v }))).toEqual(["APP_ORIGIN:invalid"]);
  });
  it("requires https in production", () => {
    expect(prod({ APP_ORIGIN: "https://app.example.test" }).APP_ORIGIN).toBe("https://app.example.test");
    expect(problems(() => prod({ APP_ORIGIN: "http://app.example.test" }))).toEqual(["APP_ORIGIN:invalid"]);
  });
});

describe("LOG_RETENTION_DAYS (D-038 rule 7): operational log retention only", () => {
  it("defaults to 800 (owner-confirmed CA register, 2026-12-01) and accepts 1..3650", () => {
    expect(dev({}).LOG_RETENTION_DAYS).toBe(800);
    expect(dev({ LOG_RETENTION_DAYS: "1" }).LOG_RETENTION_DAYS).toBe(1);
    expect(dev({ LOG_RETENTION_DAYS: "3650" }).LOG_RETENTION_DAYS).toBe(3650);
  });
  it.each(["0", "-1", "3651", "9999", "10000", "1.5", "abc", "30d", "030", "1e3"])("rejects %s", (v) => {
    expect(problems(() => dev({ LOG_RETENTION_DAYS: v }))).toEqual(["LOG_RETENTION_DAYS:invalid"]);
  });
});
