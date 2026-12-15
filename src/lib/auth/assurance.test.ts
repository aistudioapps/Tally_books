import { describe, expect, it } from "vitest";
import { resolveVerifiedUser, type AuthPort, type SessionDeps } from "./session.server";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const TOKEN = "opaque-session-token-aaaaaaaaaaaaaaaaaaaa"; // Neon Auth: not a JWT, carries no `aal` claim

const auth = {
  getUser: async () => ({
    data: { user: { id: USER_ID, email: "a@b.test", email_confirmed_at: "2026-01-01T00:00:00Z" } },
    error: null,
  }),
} as unknown as AuthPort;

function deps(assurance?: SessionDeps["assurance"]): SessionDeps {
  return {
    auth,
    jar: { get: () => TOKEN, set: () => undefined },
    isProduction: false,
    ...(assurance ? { assurance } : {}),
  };
}

describe("assurance level of a verified user", () => {
  it("an opaque token without an assurance source is unknown (null): never aal2", async () => {
    expect((await resolveVerifiedUser(deps()))?.aal).toBeNull();
  });

  it("takes the level from the assurance source, called with the verified user id and the session token", async () => {
    const calls: [string, string][] = [];
    const aal2 = await resolveVerifiedUser(
      deps((id, token) => {
        calls.push([id, token]);
        return "aal2";
      }),
    );
    expect(aal2?.aal).toBe("aal2");
    expect(calls).toEqual([[USER_ID, TOKEN]]);
    expect((await resolveVerifiedUser(deps(() => "aal1")))?.aal).toBe("aal1");
    expect((await resolveVerifiedUser(deps(() => null)))?.aal).toBeNull();
  });

  it("a JWT carrying aal2 is still read from the token when no assurance source is given (GoTrue)", async () => {
    const payload = Buffer.from(JSON.stringify({ aal: "aal2" })).toString("base64url");
    const jwt = `h.${payload}.s-aaaaaaaaaaaaaaaaaaaa`;
    const d = { ...deps(), jar: { get: () => jwt, set: () => undefined } };
    expect((await resolveVerifiedUser(d))?.aal).toBe("aal2");
  });
});
