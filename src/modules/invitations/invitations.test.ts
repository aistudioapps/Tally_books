import { describe, expect, it } from "vitest";
import { createLogger } from "@/lib/logging";
import { REDACTED, scrubString } from "@/lib/logging/redact";
import { CaptureDelivery, createDelivery, disabledDelivery, type InvitationMessage } from "./delivery";
import {
  TOKEN_PATTERN,
  generateInvitationToken,
  hashInvitationToken,
  invitationLink,
  isWellFormedToken,
} from "./token";

describe("invitation tokens (AC-7)", () => {
  it("are 256 bits of base64url (43 chars) and never repeat", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const { token, hash } = generateInvitationToken();
      expect(token).toMatch(TOKEN_PATTERN);
      expect(hash).toHaveLength(32);
      seen.add(token);
    }
    expect(seen.size).toBe(2000);
  });

  it("the stored value is the SHA-256 of the token (known vector) and cannot be turned back into it", () => {
    expect(hashInvitationToken("abc").toString("hex")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    const { token, hash } = generateInvitationToken();
    expect(hash.equals(hashInvitationToken(token))).toBe(true);
    expect(hash.toString("hex")).not.toContain(token);
    expect(hash.toString("base64url")).not.toBe(token);
  });

  it.each([
    ["short", "a".repeat(42)],
    ["long", "a".repeat(44)],
    ["padding", `${"a".repeat(42)}=`],
    ["plus", `${"a".repeat(42)}+`],
    ["slash", `${"a".repeat(42)}/`],
    ["space", `${"a".repeat(42)} `],
    ["newline", `${"a".repeat(43)}\n`],
    ["unicode", `${"a".repeat(42)}é`],
    ["empty", ""],
  ])("rejects a malformed token (%s) before it reaches the database", (_label, value) => {
    expect(isWellFormedToken(value)).toBe(false);
  });
  it("rejects non-strings", () => {
    for (const v of [null, undefined, 1, {}, [], ["a".repeat(43)]]) expect(isWellFormedToken(v)).toBe(false);
  });

  it("the link carries the token in the FRAGMENT only (never sent to a server), with or without an origin", () => {
    const { token } = generateInvitationToken();
    for (const link of [invitationLink(token, undefined), invitationLink(token, "https://app.example.test/")]) {
      const url = new URL(link, "https://app.example.test");
      expect(url.hash).toBe(`#t=${token}`);
      expect(url.pathname).toBe("/invitations/accept");
      expect(url.search).toBe(""); // not in the query string either
      expect(link).not.toContain("//invitations");
    }
    expect(invitationLink(token, "https://app.example.test/")).toBe(
      `https://app.example.test/invitations/accept#t=${token}`,
    );
  });
});

describe("invitation delivery abstraction (D-039, D-018)", () => {
  const message = (): InvitationMessage => ({
    to: "a@example.test",
    companyName: "Acme",
    roleName: "Viewer",
    inviterName: null,
    link: invitationLink(generateInvitationToken().token, undefined),
    expiresAt: new Date(),
  });

  it("disabled (the default) sends nothing and says so", async () => {
    expect(await disabledDelivery.deliver(message())).toEqual({ delivered: false, reason: "disabled" });
    expect(createDelivery("disabled", "production")).toBe(disabledDelivery);
    expect(createDelivery("disabled", "development")).toBe(disabledDelivery);
  });

  it("capture holds the message in memory (tests only)", async () => {
    const d = createDelivery("capture", "test");
    expect(d).toBeInstanceOf(CaptureDelivery);
    const m = message();
    expect(await d.deliver(m)).toEqual({ delivered: true });
    expect((d as CaptureDelivery).outbox).toEqual([m]);
  });

  it("capture is NEVER used in production, even if misconfigured (fails closed to disabled)", async () => {
    const d = createDelivery("capture", "production");
    expect(d).toBe(disabledDelivery);
    expect(await d.deliver(message())).toEqual({ delivered: false, reason: "disabled" });
  });

  it("three deliveries exist: disabled (default), the test outbox, and `smtp` (any relay, D-062; see smtp-delivery.test.ts)", () => {
    expect(createDelivery("disabled", "production").id).toBe("disabled");
    expect(new CaptureDelivery().id).toBe("capture");
    expect(createDelivery("smtp", "production").id).toBe("smtp");
  });
});

describe("invitation links and tokens never reach a log line (AC-7)", () => {
  const { token } = generateInvitationToken();
  const link = invitationLink(token, "https://app.example.test");

  it("scrubString masks the token after #t= in any text", () => {
    const out = scrubString(`failed for ${link} and also /invitations/accept#t=${token}`);
    expect(out).not.toContain(token);
    expect(out).toContain(`#t=${REDACTED}`);
  });

  it("a structured field named link, token or inviteLink is replaced whole", () => {
    const lines: string[] = [];
    const log = createLogger({ level: "debug", sink: (_l, line) => lines.push(line) });
    log.info("sent", { link, token, inviteLink: link, invitationId: "00000000-0000-4000-8000-000000000001" });
    const text = lines.join("\n");
    expect(text).not.toContain(token);
    expect(text).toContain("00000000-0000-4000-8000-000000000001"); // the invitation ID is not secret and stays useful
  });
});
