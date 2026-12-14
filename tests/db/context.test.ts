/**
 * withUser() / withTenant() against the REAL local PostgreSQL through the REAL Prisma client (AC-E4, AC-E5, AC-E7;
 * D-035). Identities are issued with issueVerifiedUser (the database layer is under test here; the Auth server is
 * exercised in auth.test.ts and the full chain in e2e-auth-db.test.ts).
 *
 * Fixture: A is an active member of company X; B is only INVITED to X and an active member of Y; C has a
 * SUSPENDED membership of S; Z has no members.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TenantAccessError } from "../../src/lib/auth/errors";
import { issueVerifiedUser as issueRaw, type VerifiedUser } from "../../src/lib/auth/verified-user.server";
import { disconnectPrismaForTests } from "../../src/lib/db/client.server";
import { provisionUser, withTenant, withUser, type Tx } from "../../src/lib/db/context.server";
import { resetServerEnvForTests } from "../../src/lib/env.server";
import { localUrl } from "../../scripts/db/lib.mjs";
import { createFixture, uuid, withClient, type Fixture, mintToken } from "./support/db";

/** A VerifiedUser carrying a real-shaped access token: the database verifies it itself (D-047). */
const issue = (f: { id: string; email: string | null; emailConfirmed: boolean }) =>
  issueRaw({ ...f, accessToken: mintToken({ sub: f.id }) });

let f: Fixture;
let A: VerifiedUser, B: VerifiedUser, C: VerifiedUser;
const who = (id: string): VerifiedUser => issue({ id, email: null, emailConfirmed: false });

beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", localUrl("app_runtime"));
  vi.stubEnv("AUTH_API_URL", "http://127.0.0.1:54321");
  resetServerEnvForTests();
  f = await createFixture();
  A = who(f.userA);
  B = who(f.userB);
  C = who(f.userC);
});
afterAll(async () => {
  await disconnectPrismaForTests();
  await f.cleanup();
  vi.unstubAllEnvs();
  resetServerEnvForTests();
});

const ids = (rows: { id: string }[]) => rows.map((r) => r.id).sort();

describe("the connection is the restricted runtime role (AC-E7)", () => {
  it("current_user is app_runtime, not a superuser, not BYPASSRLS, not an owner", async () => {
    const row = await withUser(A, async (tx) => {
      const rows = await tx.$queryRaw<{ u: string; s: boolean; b: boolean; owns: number }[]>`
        SELECT current_user AS u,
               (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS s,
               (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS b,
               (SELECT count(*)::int FROM pg_class WHERE relowner = current_user::regrole AND relpersistence <> 't') AS owns`;
      return rows[0];
    });
    expect(row).toEqual({ u: "app_runtime", s: false, b: false, owns: 0 });
  });
});

describe("identity must be a VerifiedUser", () => {
  it.each([
    ["a string id", f0("string")],
    ["a plain object", f0("object")],
    ["a copy of a real one", f0("copy")],
    ["null", null],
  ])("withUser rejects %s", async (_n, bogus) => {
    const fn = vi.fn();
    await expect(withUser(resolveBogus(bogus), fn)).rejects.toThrow(TypeError);
    expect(fn).not.toHaveBeenCalled();
  });

  it("withTenant and provisionUser reject a forged identity before touching the database", async () => {
    const fn = vi.fn();
    await expect(withTenant({ id: f.userA } as unknown as VerifiedUser, f.companyX, fn)).rejects.toThrow(TypeError);
    await expect(
      provisionUser({ id: f.userA, email: "a@b.test", emailConfirmed: true } as unknown as VerifiedUser),
    ).rejects.toThrow(TypeError);
    expect(fn).not.toHaveBeenCalled();
  });

  it("the compiler also refuses a bare id", () => {
    // @ts-expect-error a user id string is not a VerifiedUser
    void (() => withUser(f.userA, async () => 1));
  });
});

describe("withUser (D-024): user-scoped context", () => {
  it("sees only the user's own memberships and companies", async () => {
    const a = await withUser(A, async (tx) => ({
      companies: ids(await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM app.companies`),
      memberships: ids(await tx.$queryRaw<{ id: string }[]>`SELECT company_id::text AS id FROM app.memberships`),
    }));
    expect(a).toEqual({ companies: [f.companyX], memberships: [f.companyX] });

    const b = await withUser(B, async (tx) => ({
      companies: ids(await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM app.companies`),
      memberships: ids(await tx.$queryRaw<{ id: string }[]>`SELECT company_id::text AS id FROM app.memberships`),
    }));
    expect(b.companies).toEqual([f.companyY]); // X is only an invitation
    expect(b.memberships).toEqual([f.companyX, f.companyY].sort());

    const c = await withUser(C, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM app.companies`);
    expect(c).toEqual([]); // suspended
  });

  it("works with Prisma's typed model API too (RLS applies to it equally)", async () => {
    const companies = await withUser(A, (tx) => tx.company.findMany({ select: { id: true } }));
    expect(companies.map((c) => c.id)).toEqual([f.companyX]);
  });

  it("returns the callback's value and passes the verified user through", async () => {
    const out = await withUser(A, async (_tx, u) => u.id);
    expect(out).toBe(f.userA);
  });
});

describe("withTenant (D-024, AC-E5): verified membership first, then company context", () => {
  it("an ACTIVE member gets the company context; the callback runs", async () => {
    const seen = await withTenant(A, f.companyX, async (tx, ctx) => {
      const setting = await tx.$queryRaw<{ c: string; u: string }[]>`
        SELECT current_setting('app.company_id') AS c, current_setting('app.user_id') AS u`;
      // the shared database may also hold the demo seed's system roles: look only at THIS fixture's roles
      const fixtureRoles = [f.systemRole, f.roleX, f.roleY];
      const roles = ids(await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM app.roles`).filter((id) =>
        fixtureRoles.includes(id),
      );
      return { ctx, setting: setting[0], roles };
    });
    expect(seen.ctx).toEqual({ user: A, companyId: f.companyX });
    expect(seen.setting).toEqual({ c: f.companyX, u: f.userA });
    expect(seen.roles).toEqual([f.systemRole, f.roleX].sort());
  });

  it("accepts an upper-case company id and normalises it", async () => {
    const id = await withTenant(A, f.companyX.toUpperCase(), async (_tx, ctx) => ctx.companyId);
    expect(id).toBe(f.companyX);
  });

  it.each([
    ["not a member at all (company Z)", () => ({ user: A, company: f.companyZ })],
    ["a member of ANOTHER company only (A -> Y)", () => ({ user: A, company: f.companyY })],
    ["an INVITED, not active, membership (B -> X)", () => ({ user: B, company: f.companyX })],
    ["a SUSPENDED membership (C -> S)", () => ({ user: C, company: f.companyS })],
    ["a company that does not exist", () => ({ user: A, company: uuid() })],
  ])("throws TenantAccessError BEFORE the callback for %s", async (_n, make) => {
    const { user, company } = make();
    const fn = vi.fn();
    await expect(withTenant(user, company, fn)).rejects.toBeInstanceOf(TenantAccessError);
    expect(fn).not.toHaveBeenCalled();
  });

  it.each([
    "",
    "not-a-uuid",
    "00000000-0000-0000-0000-00000000000",
    "x' OR '1'='1",
    `${"a".repeat(36)}`,
    "1; DROP TABLE app.users",
  ])("throws TenantAccessError for the malformed company id %j without querying", async (bad) => {
    const fn = vi.fn();
    await expect(withTenant(A, bad, fn)).rejects.toBeInstanceOf(TenantAccessError);
    expect(fn).not.toHaveBeenCalled();
  });

  it("every refusal is INDISTINGUISHABLE: same class and same message (no existence/membership leak, SD-12)", async () => {
    const attempts = [
      withTenant(A, f.companyZ, async () => 1),
      withTenant(A, uuid(), async () => 1),
      withTenant(B, f.companyX, async () => 1),
      withTenant(C, f.companyS, async () => 1),
      withTenant(A, "garbage", async () => 1),
    ];
    const errors = (await Promise.allSettled(attempts)).map((r) =>
      r.status === "rejected" ? (r.reason as Error) : null,
    );
    expect(errors.every((e) => e instanceof TenantAccessError)).toBe(true);
    expect(new Set(errors.map((e) => e!.message)).size).toBe(1);
  });

  it("the company id is only a HINT: a member of X selecting Y still cannot read Y's data", async () => {
    await expect(withTenant(A, f.companyY, async (tx) => tx.company.findMany())).rejects.toBeInstanceOf(
      TenantAccessError,
    );
    // and inside X's context Y's rows stay invisible even by explicit id
    const rows = await withTenant(
      A,
      f.companyX,
      (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM app.companies WHERE id = ${f.companyY}::uuid`,
    );
    expect(rows).toEqual([]);
  });
});

describe("transaction-local context: nothing leaks, everything rolls back", () => {
  it("after a call, a fresh transaction on the pool has NO user and NO company context", async () => {
    await withTenant(A, f.companyX, async () => 1);
    const after = await withClient(
      "runtime",
      async (c) =>
        (
          await c.query(
            "SELECT current_setting('app.user_id', true) AS u, current_setting('app.company_id', true) AS c",
          )
        ).rows[0],
    );
    expect([null, ""]).toContain(after.u);
    expect([null, ""]).toContain(after.c);
  });

  it("an error in the callback rolls everything back and propagates", async () => {
    const marker = `Rolled back ${uuid()}`;
    await expect(
      withUser(A, async (tx) => {
        await tx.$queryRaw`SELECT set_config('app.user_id', ${f.userA}, true)`;
        // runtime can update its own display name; do it, then fail
        await tx.$executeRaw`UPDATE app.users SET full_name = ${marker} WHERE id = ${f.userA}::uuid`;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    const rows = await withClient(
      "admin",
      async (c) => (await c.query("SELECT full_name FROM app.users WHERE id = $1", [f.userA])).rows,
    );
    expect(rows[0].full_name).toBe("User A");
  });

  it("200 interleaved calls on the shared pool never observe each other's context (AC-E4)", async () => {
    const jobs = Array.from({ length: 200 }, (_, i) => {
      const [user, company, expectedRoles] =
        i % 2 === 0
          ? ([A, f.companyX, [f.systemRole, f.roleX].sort()] as const)
          : ([B, f.companyY, [f.systemRole, f.roleY].sort()] as const);
      return withTenant(user, company, async (tx, ctx) => {
        await new Promise((r) => setTimeout(r, Math.random() * 8)); // force interleaving
        const fixtureRoles = [f.systemRole, f.roleX, f.roleY];
        const roles = ids(await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM app.roles`).filter((id) =>
          fixtureRoles.includes(id),
        );
        const me = (
          await tx.$queryRaw<
            { u: string; c: string }[]
          >`SELECT current_setting('app.user_id') AS u, current_setting('app.company_id') AS c`
        )[0]!;
        return (
          me.u === user.id &&
          me.c === company &&
          ctx.companyId === company &&
          JSON.stringify(roles) === JSON.stringify(expectedRoles)
        );
      });
    });
    const results = await Promise.all(jobs);
    expect(results.filter((ok) => !ok)).toEqual([]);
  });
});

describe("authorisation tables cannot be changed through the boundary (SD-05)", () => {
  // Each attempt runs in its OWN withTenant transaction (a failed statement aborts its transaction, so later
  // statements in the same one would fail for a different reason and the test could pass vacuously).
  const attempts: [string, (tx: Tx) => Promise<unknown>][] = [
    [
      "promote a membership",
      (tx) => tx.$executeRaw`UPDATE app.memberships SET role_id = ${f.systemRole}::uuid, status = 'active'`,
    ],
    [
      "add a membership",
      (tx) =>
        tx.$executeRaw`INSERT INTO app.memberships (company_id, user_id, role_id, status) VALUES (${f.companyX}::uuid, ${f.userC}::uuid, ${f.systemRole}::uuid, 'active')`,
    ],
    ["delete memberships", (tx) => tx.$executeRaw`DELETE FROM app.memberships`],
    ["rename a role", (tx) => tx.$executeRaw`UPDATE app.roles SET name = 'Hacked'`],
    [
      "create a role",
      (tx) => tx.$executeRaw`INSERT INTO app.roles (company_id, name) VALUES (${f.companyX}::uuid, 'Admin2')`,
    ],
    ["rename a company", (tx) => tx.$executeRaw`UPDATE app.companies SET name = 'Hacked'`],
    ["create a company", (tx) => tx.$executeRaw`INSERT INTO app.companies (name) VALUES ('Evil')`],
    ["change an e-mail address", (tx) => tx.$executeRaw`UPDATE app.users SET email = 'hijack@example.test'`],
  ];

  it.each(attempts)("an active member cannot: %s (no write grant)", async (_name, attempt) => {
    await expect(withTenant(A, f.companyX, async (tx) => attempt(tx))).rejects.toThrow(/permission denied|42501/);
  });

  it("and after all of those attempts the data is unchanged", async () => {
    const rows = await withClient("admin", async (c) => ({
      status: (
        await c.query("SELECT status FROM app.memberships WHERE company_id = $1 AND user_id = $2", [
          f.companyX,
          f.userB,
        ])
      ).rows[0].status,
      company: (await c.query("SELECT name FROM app.companies WHERE id = $1", [f.companyX])).rows[0].name as string,
      memberships: (await c.query("SELECT count(*)::int AS n FROM app.memberships WHERE company_id = $1", [f.companyX]))
        .rows[0].n,
    }));
    expect(rows.status).toBe("invited");
    expect(rows.company).toMatch(/^Company X /);
    expect(rows.memberships).toBe(2);
  });
});

describe("provisionUser (SD-10): keyed by the Auth id, only for a confirmed e-mail", () => {
  it("creates the user's row once, idempotently, and the user can read only that row", async () => {
    const id = uuid();
    const email = `new-${id}@example.test`;
    const u = issue({ id, email, emailConfirmed: true });
    try {
      await provisionUser(u);
      await provisionUser(u); // idempotent
      const rows = await withUser(
        u,
        (tx) => tx.$queryRaw<{ id: string; email: string }[]>`SELECT id::text, email FROM app.users`,
      );
      expect(rows).toEqual([{ id, email }]);
    } finally {
      await withClient("admin", (c) => c.query("DELETE FROM app.users WHERE id = $1", [id]));
    }
  });

  it("records the display name for the audit trail once: a later change of the Auth metadata never rewrites it, a row without a name takes it when known (D-063)", async () => {
    const id = uuid();
    const email = `named-${id}@example.test`;
    const as = (fullName: unknown) =>
      issueRaw({ id, email, emailConfirmed: true, accessToken: mintToken({ sub: id }), fullName });
    const nameInDb = () =>
      withClient("admin", async (c) => {
        const rows = (await c.query("SELECT full_name FROM app.users WHERE id = $1", [id])).rows;
        return rows.length === 0 ? "(no row)" : (rows[0].full_name as string | null);
      });
    try {
      await provisionUser(as(undefined)); // no name known at the first sign-in
      expect(await nameInDb()).toBeNull();
      await provisionUser(as("  Asha   Kulkarni \u0007 ")); // the name arrives later: taken once, cleaned
      expect(await nameInDb()).toBe("Asha Kulkarni");
      await provisionUser(as("Someone Else")); // history is not rewritten
      expect(await nameInDb()).toBe("Asha Kulkarni");
      await provisionUser(as(undefined));
      expect(await nameInDb()).toBe("Asha Kulkarni");
    } finally {
      await withClient("admin", (c) => c.query("DELETE FROM app.users WHERE id = $1", [id]));
    }
  });

  it("refuses an unconfirmed or missing e-mail (no row is created)", async () => {
    for (const user of [
      issue({ id: uuid(), email: "x@example.test", emailConfirmed: false }),
      issue({ id: uuid(), email: null, emailConfirmed: true }),
    ]) {
      await expect(provisionUser(user)).rejects.toBeInstanceOf(TenantAccessError);
      const rows = await withClient(
        "admin",
        async (c) => (await c.query("SELECT 1 FROM app.users WHERE id = $1", [user.id])).rows,
      );
      expect(rows).toEqual([]);
    }
  });

  it("an e-mail already owned by ANOTHER Auth id is NOT linked (no account takeover by e-mail): the insert fails", async () => {
    const attacker = issue({
      id: uuid(),
      email: "a-" + f.userA.slice(0, 8) + "@example.test",
      emailConfirmed: true,
    });
    // find user A's real email
    const real = await withClient(
      "admin",
      async (c) => (await c.query("SELECT email FROM app.users WHERE id = $1", [f.userA])).rows[0].email as string,
    );
    const clash = issue({ id: attacker.id, email: real, emailConfirmed: true });
    await expect(provisionUser(clash)).rejects.toThrow();
    const rows = await withClient(
      "admin",
      async (c) => (await c.query("SELECT 1 FROM app.users WHERE id = $1", [clash.id])).rows,
    );
    expect(rows).toEqual([]);
  });
});

// --- helpers for the "bogus identity" table (kept below the tests that use them) ---
function f0(kind: "string" | "object" | "copy"): unknown {
  return kind;
}
function resolveBogus(kind: unknown): VerifiedUser {
  const real = issue({ id: "3f0c6a52-8d1e-4d8e-9a43-0b6f8f1d2c11", email: null, emailConfirmed: false });
  if (kind === "string") return real.id as unknown as VerifiedUser;
  if (kind === "object") return { id: real.id, email: null, emailConfirmed: false } as VerifiedUser;
  if (kind === "copy") return { ...real };
  return kind as VerifiedUser;
}
