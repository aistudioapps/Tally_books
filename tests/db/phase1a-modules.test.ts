/**
 * The Phase 1A modules against the REAL PostgreSQL through withUser/withTenant and the real Prisma client (not the
 * pg driver the other DB tests use). This is the layer where "the function works in SQL" can still fail in the
 * application: parameter typing (uuid, bytea, text[], date), void results, error mapping, JSON-serialisable views.
 * (A void-returning function called through `$queryRaw` was found this way by the browser tests and is pinned here.)
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { issueVerifiedUser as issueRaw, type VerifiedUser } from "../../src/lib/auth/verified-user.server";
import { disconnectPrismaForTests } from "../../src/lib/db/client.server";
import { resetServerEnvForTests } from "../../src/lib/env.server";
import { PERMISSIONS } from "../../src/lib/permissions";
import { changedKeys, getAuditPage, parseAuditQuery, recordUserEvent } from "../../src/modules/audit";
import { createCompany, getCompanyOverview, updateCompanyProfile } from "../../src/modules/companies";
import { createFinancialYear, getFinancialYearsView, setFinancialYearStatus } from "../../src/modules/financial-years";
import {
  acceptInvitation,
  createInvitation,
  listPendingInvitations,
  revokeInvitation,
} from "../../src/modules/invitations";
import {
  changeMemberRole,
  createCustomRole,
  getMembersView,
  getRolesView,
  setMemberStatus,
  updateCustomRole,
} from "../../src/modules/members";
import { localUrl } from "../../scripts/db/lib.mjs";
import { withClient, uuid, mintToken } from "./support/db";

/**
 * The history as the old viewer stub returned it (D-041): the audit viewer of D-063 now serves it as pages of described
 * rows, so this keeps the original assertions (column NAMES that changed, no e-mail, same access rule) on the new layer.
 */
const getAuditEvents = async (user: VerifiedUser, company: string, entity?: string) => {
  const result = await getAuditPage(user, company, parseAuditQuery(entity ? { entity } : {}));
  return result
    ? result.rows.map((r) => ({
        ...r,
        changed: r.action === "update" ? changedKeys(r.before, r.after) : [],
      }))
    : null;
};

/** A VerifiedUser carrying a real-shaped access token: the database verifies it itself (D-047). */
const issue = (f: { id: string; email: string | null; emailConfirmed: boolean }) =>
  issueRaw({ ...f, accessToken: mintToken({ sub: f.id }) });

const tag = uuid().slice(0, 8);
const ids = { users: [] as string[], companies: [] as string[] };
const make = async (label: string): Promise<{ user: VerifiedUser; email: string }> => {
  const id = uuid();
  const email = `${label}-${tag}@example.test`;
  await withClient("admin", async (c) => {
    await c.query("SET session_replication_role = replica");
    await c.query("INSERT INTO app.users (id, email, full_name) VALUES ($1,$2,$3)", [id, email, `Mod ${label}`]);
  });
  ids.users.push(id);
  return { user: issue({ id, email, emailConfirmed: true }), email };
};

let owner: VerifiedUser, outsider: VerifiedUser, invitee: VerifiedUser;
let ownerEmail: string, inviteeEmail: string;
let co: string;
let viewerRoleId: string, auditorRoleId: string;

beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", localUrl("app_runtime"));
  vi.stubEnv("AUTH_API_URL", "http://127.0.0.1:54321");
  resetServerEnvForTests();
  const o = await make("owner");
  [owner, ownerEmail] = [o.user, o.email];
  outsider = (await make("outsider")).user;
  const i = await make("invitee");
  [invitee, inviteeEmail] = [i.user, i.email];
  await withClient("admin", async (c) => {
    const { rows } = await c.query("SELECT id, name FROM app.roles WHERE company_id IS NULL");
    viewerRoleId = rows.find((r) => r.name === "Viewer").id;
    auditorRoleId = rows.find((r) => r.name === "Auditor").id;
  });
});
afterAll(async () => {
  await disconnectPrismaForTests();
  await withClient("admin", async (c) => {
    await c.query("SET session_replication_role = replica"); // test cleanup only: the audit log is append-only otherwise
    const entity = [...ids.users, ...ids.companies];
    await c.query(
      "DELETE FROM app.audit_log WHERE company_id = ANY($1::uuid[]) OR actor_user_id = ANY($2::uuid[]) OR entity_id = ANY($3::text[]) OR (entity_type = 'invitations' AND company_id = ANY($1::uuid[]))",
      [ids.companies, ids.users, entity],
    );
    await c.query("DELETE FROM app.invitations WHERE company_id = ANY($1::uuid[])", [ids.companies]);
    await c.query("DELETE FROM app.financial_years WHERE company_id = ANY($1::uuid[])", [ids.companies]);
    await c.query("DELETE FROM app.memberships WHERE company_id = ANY($1::uuid[])", [ids.companies]);
    await c.query("DELETE FROM app.roles WHERE company_id = ANY($1::uuid[])", [ids.companies]);
    // create_company also writes the company's policy row: without this line every run left one orphan row behind,
    // and a restore of the development database failed on the foreign key (found 2026-12-09)
    await c.query("DELETE FROM app.company_policies WHERE company_id = ANY($1::uuid[])", [ids.companies]);
    await c.query("DELETE FROM app.companies WHERE id = ANY($1::uuid[])", [ids.companies]);
    await c.query("DELETE FROM app.users WHERE id = ANY($1::uuid[])", [ids.users]);
  });
  vi.unstubAllEnvs();
  resetServerEnvForTests();
});

describe("company creation and profile", () => {
  it("creates a company; the creator is its only Owner with every permission; the views are plain JSON", async () => {
    const r = await createCompany(owner, { name: `Mod Co ${tag}`, legalName: "Mod Co Ltd", fyStartMonth: 4 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    co = r.value;
    ids.companies.push(co);
    const overview = await getCompanyOverview(owner, co);
    expect(overview!.profile).toMatchObject({ name: `Mod Co ${tag}`, legalName: "Mod Co Ltd", fyStartMonth: 4 });
    expect([...overview!.permissions]).toEqual([...PERMISSIONS].sort());
    expect(overview!.members).toHaveLength(1);
    expect(JSON.parse(JSON.stringify(overview))).toEqual(overview);
  });

  it("maps database refusals to fixed messages and tokens (never database text)", async () => {
    const bad = await createCompany(owner, { name: "   ", fyStartMonth: 4 });
    expect(bad).toMatchObject({ ok: false, token: "kg_invalid_name" });
    const month = await createCompany(owner, { name: "X", fyStartMonth: 13 });
    expect(month).toMatchObject({ ok: false, token: "kg_invalid_fy_start_month" });
    if (!bad.ok) expect(bad.error).not.toMatch(/kg_|violat|sql/i);
  });

  it("a void-returning function works through Prisma (profile update), and non-members are refused as not found", async () => {
    expect(await updateCompanyProfile(owner, co, { name: `Mod Co ${tag} v2`, legalName: undefined })).toEqual({
      ok: true,
      value: undefined,
    });
    expect((await getCompanyOverview(owner, co))!.profile.name).toBe(`Mod Co ${tag} v2`);
    expect(await updateCompanyProfile(outsider, co, { name: "Hijack" })).toMatchObject({
      ok: false,
      token: "kg_not_found",
    });
    expect(await getCompanyOverview(outsider, co)).toBeNull();
    expect((await getCompanyOverview(owner, co))!.profile.name).toBe(`Mod Co ${tag} v2`);
  });
});

describe("invitations through the application (token hashed, link shown once, delivery disabled)", () => {
  const logged: string[] = [];
  it("creates an invitation, returns the one-time link (nothing delivered), lists it, and never logs the token", async () => {
    const spies = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")].map((s) =>
      s.mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" "))),
    );
    const r = await createInvitation(owner, co, { email: inviteeEmail, roleId: viewerRoleId });
    spies.forEach((s) => s.mockRestore());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.delivered).toBe(false);
    expect(r.value.link).toMatch(/^\/invitations\/accept#t=[A-Za-z0-9_-]{43}$/);
    const token = r.value.link!.split("#t=")[1]!;
    expect(logged.join("\n")).not.toContain(token);
    const pending = await listPendingInvitations(owner, co);
    expect(pending).toHaveLength(1);
    expect(pending![0]).toMatchObject({ email: inviteeEmail, roleName: "Viewer", expired: false });
    expect(JSON.stringify(pending)).not.toContain(token);
    // the invitee redeems it; the wrong account and a replay are refused with the same result
    expect(await acceptInvitation(outsider, token)).toMatchObject({ ok: false, token: "kg_invitation_invalid" });
    // an unconfirmed Auth e-mail, or one that differs from the stored address, never redeems anything
    expect(
      await acceptInvitation(issue({ id: invitee.id, email: inviteeEmail, emailConfirmed: false }), token),
    ).toMatchObject({ ok: false, token: "kg_invitation_invalid" });
    const ok = await acceptInvitation(invitee, token);
    expect(ok).toEqual({ ok: true, value: co });
    expect(await acceptInvitation(invitee, token)).toMatchObject({ ok: false, token: "kg_invitation_invalid" });
    expect(await acceptInvitation(invitee, "not-a-token")).toMatchObject({ ok: false, token: "kg_invitation_invalid" });
    expect(await listPendingInvitations(owner, co)).toHaveLength(0);
  });

  it("revoke makes a link useless; a Viewer may not invite", async () => {
    const r = await createInvitation(owner, co, { email: `later-${tag}@example.test`, roleId: viewerRoleId });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const first = (await listPendingInvitations(owner, co))![0]!;
    const id = first.id;
    expect(await revokeInvitation(owner, co, id)).toEqual({ ok: true, value: undefined });
    expect(await revokeInvitation(owner, co, id)).toMatchObject({ ok: false, token: "kg_not_found" });
    expect(await createInvitation(invitee, co, { email: `x-${tag}@example.test`, roleId: viewerRoleId })).toMatchObject(
      {
        ok: false,
        token: "kg_forbidden",
      },
    );
    expect(await listPendingInvitations(invitee, co)).toBeNull(); // no members.invite: not even the list
  });
});

describe("members and roles", () => {
  it("lists members with roles; changes a role (uuid params), suspends and reactivates", async () => {
    const view = await getMembersView(owner, co);
    expect(view!.members.map((m) => m.email).sort()).toEqual([inviteeEmail, ownerEmail].sort());
    expect(await changeMemberRole(owner, co, invitee.id, auditorRoleId)).toEqual({ ok: true, value: undefined });
    expect((await getMembersView(owner, co))!.members.find((m) => m.userId === invitee.id)!.role).toBe("Auditor");
    expect(await setMemberStatus(owner, co, invitee.id, "suspended")).toEqual({ ok: true, value: undefined });
    expect(await getMembersView(invitee, co)).toBeNull(); // suspended: the same null as a stranger
    expect(await setMemberStatus(owner, co, invitee.id, "active")).toEqual({ ok: true, value: undefined });
    expect(await setMemberStatus(owner, co, invitee.id, "removed")).toMatchObject({
      ok: false,
      token: "kg_invalid_status",
    });
    expect(await changeMemberRole(owner, co, "not-a-uuid", auditorRoleId)).toMatchObject({
      ok: false,
      token: "kg_not_found",
    });
    expect(await changeMemberRole(owner, co, owner.id, viewerRoleId)).toMatchObject({
      ok: false,
      token: "kg_self_change",
    });
  });

  it("creates and edits a custom role (text[] params) and refuses escalation", async () => {
    const created = await createCustomRole(owner, co, { name: "Bookkeeper", permissions: ["company.view", "fy.view"] });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(
      await updateCustomRole(owner, co, created.value, { name: "Bookkeeper 2", permissions: ["company.view"] }),
    ).toEqual({ ok: true, value: undefined });
    const roles = (await getRolesView(owner, co))!.roles;
    expect(roles.find((r) => r.id === created.value)).toMatchObject({
      name: "Bookkeeper 2",
      isSystem: false,
      permissions: ["company.view"],
    });
    expect(
      roles
        .filter((r) => r.isSystem)
        .map((r) => r.name)
        .sort(),
    ).toEqual(["Accountant", "Admin", "Auditor", "Data Entry", "Owner", "Viewer"]);
    // a member who is a Viewer cannot manage roles
    await changeMemberRole(owner, co, invitee.id, viewerRoleId);
    expect(await createCustomRole(invitee, co, { name: "Nope", permissions: ["company.view"] })).toMatchObject({
      ok: false,
      token: "kg_forbidden",
    });
    expect(await createCustomRole(owner, co, { name: "Bookkeeper 2", permissions: ["company.view"] })).toMatchObject({
      ok: false,
      token: "kg_conflict",
    });
  });
});

describe("financial years and the audit log", () => {
  it("creates, refuses an overlap, locks, refuses a reason-less re-open, re-opens with a reason", async () => {
    const created = await createFinancialYear(owner, co, {
      label: "2026-27",
      startDate: "2026-04-01",
      endDate: "2027-03-31",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(
      await createFinancialYear(owner, co, { label: "dup", startDate: "2027-01-01", endDate: "2027-12-31" }),
    ).toMatchObject({ ok: false, token: "kg_fy_overlap" });
    expect(await setFinancialYearStatus(owner, co, created.value, "locked", "")).toEqual({
      ok: true,
      value: undefined,
    });
    expect(await setFinancialYearStatus(owner, co, created.value, "open", "")).toMatchObject({
      ok: false,
      token: "kg_reason_required",
    });
    expect(
      await setFinancialYearStatus(owner, co, created.value, "open", "Corrected an entry in the books today"),
    ).toEqual({
      ok: true,
      value: undefined,
    });
    const view = await getFinancialYearsView(owner, co, new Date("2026-11-29T00:00:00Z"));
    expect(view!.years).toHaveLength(1);
    expect(view!.years[0]).toMatchObject({
      label: "2026-27",
      startDate: "2026-04-01",
      endDate: "2027-03-31",
      status: "open",
    });
    expect(view!.suggestion).toEqual({ label: "2026-27", startDate: "2026-04-01", endDate: "2027-03-31" });
    // an Auditor holds fy.view but neither fy.manage nor fy.unlock
    await changeMemberRole(owner, co, invitee.id, auditorRoleId);
    expect(
      await createFinancialYear(invitee, co, { label: "x", startDate: "2030-04-01", endDate: "2031-03-31" }),
    ).toMatchObject({ ok: false, token: "kg_forbidden" });
    expect(await setFinancialYearStatus(invitee, co, created.value, "locked", "")).toMatchObject({
      ok: false,
      token: "kg_forbidden",
    });
    expect(await getFinancialYearsView(outsider, co)).toBeNull();
  });

  it("the audit viewer shows the history with column NAMES only, to an Auditor/Owner, and to nobody else", async () => {
    const events = (await getAuditEvents(owner, co))!;
    const kinds = events.map((e) => `${e.entityType}:${e.action}`);
    expect(kinds).toEqual(
      expect.arrayContaining([
        "companies:insert",
        "memberships:insert",
        "financial_years:insert",
        "financial_years:update",
        "invitations:insert",
        "invitations:update",
        "roles:insert",
        "roles:update",
      ]),
    );
    const rename = events.find((e) => e.entityType === "companies" && e.action === "update")!;
    expect(rename.changed).toContain("name");
    expect(JSON.stringify(events)).not.toMatch(/@example\.test/); // no e-mail anywhere
    expect((await getAuditEvents(owner, co, "financial_years"))!.every((e) => e.entityType === "financial_years")).toBe(
      true,
    );
    expect(await getAuditEvents(invitee, co)).not.toBeNull(); // currently an Auditor
    await changeMemberRole(owner, co, invitee.id, viewerRoleId);
    expect(await getAuditEvents(invitee, co)).toBeNull();
    expect(await getAuditEvents(outsider, co)).toBeNull();
  });
});

describe("application events", () => {
  it("sign-in and sign-out are recorded for the user (no company), through a void function, and are not shown in any company's log", async () => {
    await recordUserEvent(owner, "auth.sign_in");
    await recordUserEvent(owner, "auth.sign_out");
    const rows = await withClient(
      "admin",
      async (c) =>
        (
          await c.query(
            "SELECT action, company_id, source, db_role, details FROM app.audit_log WHERE actor_user_id = $1 AND action IN ('auth.sign_in', 'auth.sign_out') ORDER BY id",
            [owner.id],
          )
        ).rows,
    );
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(["auth.sign_in", "auth.sign_out"]));
    expect(rows.every((r) => r.company_id === null && r.db_role === "app_runtime")).toBe(true);
    const shown = (await getAuditEvents(owner, co))!.map((e) => e.action);
    expect(shown).not.toContain("auth.sign_in");
  });
});
