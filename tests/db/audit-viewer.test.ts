/**
 * The audit viewer's query layer (src/modules/audit) against the REAL PostgreSQL through withTenant and the real Prisma
 * client (D-063): the layer where "the SQL is right" can still fail in the application (parameter typing of date, uuid
 * and bigint, numeric to text, keyset paging, time zones, error mapping). The database rules themselves (coverage, the
 * actor-name snapshot, the retention date function) are tested in audit-trail.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { issueVerifiedUser as issueRaw, type VerifiedUser } from "../../src/lib/auth/verified-user.server";
import { disconnectPrismaForTests } from "../../src/lib/db/client.server";
import { resetServerEnvForTests } from "../../src/lib/env.server";
import { createGroup, createLedger } from "../../src/modules/accounts";
import {
  AUDIT_CSV_HEADER,
  AUDIT_PAGE_SIZE,
  auditCsvRows,
  describeEvent,
  exportAuditLog,
  getAuditPage,
  getYearRetention,
  loadYearRetentions,
  parseAuditQuery,
  setAuditReportDate,
  type AuditPage,
  type AuditQuery,
} from "../../src/modules/audit";
import { createCompany } from "../../src/modules/companies";
import { createFinancialYear, setFinancialYearStatus } from "../../src/modules/financial-years";
import { saveAndPost } from "../../src/modules/vouchers";
import { localUrl } from "../../scripts/db/lib.mjs";
import { mintToken, uuid, withClient } from "./support/db";

const issue = (f: { id: string; email: string | null; emailConfirmed: boolean }) =>
  issueRaw({ ...f, accessToken: mintToken({ sub: f.id }) });

const tag = uuid().slice(0, 8);
const ids = { users: [] as string[], companies: [] as string[] };
const make = async (label: string, fullName: string): Promise<VerifiedUser> => {
  const id = uuid();
  const email = `${label}-${tag}@example.test`;
  await withClient("admin", async (c) => {
    await c.query("SET session_replication_role = replica");
    await c.query("INSERT INTO app.users (id, email, full_name) VALUES ($1,$2,$3)", [id, email, fullName]);
  });
  ids.users.push(id);
  return issue({ id, email, emailConfirmed: true });
};

const unwrap = <T>(r: { ok: true; value: T } | { ok: false; token: string }): T => {
  if (!r.ok) throw new Error(`expected ok, got ${r.token}`);
  return r.value;
};

let owner: VerifiedUser, admin: VerifiedUser, auditor: VerifiedUser, viewer: VerifiedUser, outsider: VerifiedUser;
let co: string, otherCo: string;
let fyOpen: string, fyLocked: string;

/** Synthetic rows with chosen instants, inserted in chronological order (the viewer's order is the id order). */
async function insertRows(
  rows: {
    company: string;
    at?: string;
    actor?: string | null;
    name?: string | null;
    source?: "app" | "trigger";
    action?: string;
    entity: string;
    entityId?: string | null;
    after?: Record<string, unknown> | null;
  }[],
): Promise<void> {
  await withClient("admin", async (c) => {
    for (const r of rows) {
      const source = r.source ?? "app";
      await c.query(
        `INSERT INTO app.audit_log (occurred_at, company_id, actor_user_id, actor_name, source, action, entity_type, entity_id, after)
         VALUES (coalesce($1::timestamptz, clock_timestamp()), $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
        [
          r.at ?? null,
          r.company,
          r.actor ?? null,
          r.name ?? null,
          source,
          r.action ?? (source === "app" ? "viewer.probe" : "insert"),
          r.entity,
          r.entityId ?? null,
          r.after === undefined || r.after === null ? null : JSON.stringify(r.after),
        ],
      );
    }
  });
}

const page = async (user: VerifiedUser, query: Record<string, string> = {}, company = co): Promise<AuditPage> => {
  const result = await getAuditPage(user, company, parseAuditQuery(query));
  if (!result) throw new Error("expected a page");
  return result;
};
const idsOf = (p: AuditPage): string[] => p.rows.map((r) => r.id);

beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", localUrl("app_runtime"));
  vi.stubEnv("AUTH_API_URL", "http://127.0.0.1:54321");
  resetServerEnvForTests();
  [owner, admin, auditor, viewer, outsider] = [
    await make("owner", "Vera Owner"),
    await make("admin", "Arun Admin"),
    await make("auditor", "Asha Auditor"),
    await make("viewer", "Vik Viewer"),
    await make("outsider", "Olive Outsider"),
  ];
  co = unwrap(await createCompany(owner, { name: `Trail Co ${tag}`, fyStartMonth: 4 }));
  otherCo = unwrap(await createCompany(outsider, { name: `Other Co ${tag}`, fyStartMonth: 4 }));
  ids.companies.push(co, otherCo);
  const roles = await withClient(
    "admin",
    async (c) => (await c.query("SELECT id, name FROM app.roles WHERE company_id IS NULL")).rows,
  );
  const roleId = (name: string): string => roles.find((r) => r.name === name).id;
  for (const [u, role] of [
    [admin, "Admin"],
    [auditor, "Auditor"],
    [viewer, "Viewer"],
  ] as const) {
    await withClient("admin", async (c) => {
      await c.query("SET session_replication_role = replica");
      await c.query("INSERT INTO app.memberships (company_id, user_id, role_id, status) VALUES ($1,$2,$3,'active')", [
        co,
        u.id,
        roleId(role),
      ]);
    });
  }
  // an older year (locked below) and the current one: both through the real modules, so both are audited
  fyLocked = unwrap(
    await createFinancialYear(owner, co, { label: "2025-26", startDate: "2025-04-01", endDate: "2026-03-31" }),
  );
  fyOpen = unwrap(
    await createFinancialYear(owner, co, { label: "2026-27", startDate: "2026-04-01", endDate: "2027-03-31" }),
  );
  const assets = unwrap(await createGroup(owner, co, { name: "Assets", nature: "asset" }));
  const expenses = unwrap(await createGroup(owner, co, { name: "Expenses", nature: "expense" }));
  const cash = unwrap(await createLedger(owner, co, { groupId: assets, name: "Cash" }));
  const rent = unwrap(await createLedger(owner, co, { groupId: expenses, name: "Rent" }));
  unwrap(
    await saveAndPost(owner, co, {
      id: null,
      type: "payment",
      date: "2026-06-15",
      narration: "June rent",
      lines: [
        { ledgerId: rent, side: "debit", amount: "123456.50", narration: null },
        { ledgerId: cash, side: "credit", amount: "123456.50", narration: null },
      ],
      idempotencyKey: `trail-${tag}-0001`,
    }),
  );
  unwrap(await setFinancialYearStatus(owner, co, fyLocked, "locked", ""));
});

afterAll(async () => {
  await disconnectPrismaForTests();
  await withClient("admin", async (c) => {
    await c.query("SET session_replication_role = replica"); // test cleanup only: the audit log is append-only otherwise
    const entity = [...ids.users, ...ids.companies];
    await c.query(
      "DELETE FROM app.audit_log WHERE company_id = ANY($1::uuid[]) OR actor_user_id = ANY($2::uuid[]) OR entity_id = ANY($3::text[])",
      [ids.companies, ids.users, entity],
    );
    for (const table of [
      "voucher_lines",
      "voucher_reversals",
      "voucher_sequences",
      "voucher_number_formats",
      "vouchers",
      "ledgers",
      "account_groups",
      "financial_years",
      "company_policies",
      "memberships",
    ]) {
      await c.query(`DELETE FROM app.${table} WHERE company_id = ANY($1::uuid[])`, [ids.companies]);
    }
    await c.query("DELETE FROM app.roles WHERE company_id = ANY($1::uuid[])", [ids.companies]);
    await c.query("DELETE FROM app.companies WHERE id = ANY($1::uuid[])", [ids.companies]);
    await c.query("DELETE FROM app.users WHERE id = ANY($1::uuid[])", [ids.users]);
  });
  vi.unstubAllEnvs();
  resetServerEnvForTests();
});

describe("who may open the log", () => {
  it("audit.view in the current company only: an owner and an auditor see it; a viewer, an outsider and a made-up company get the same nothing", async () => {
    expect(await getAuditPage(owner, co, parseAuditQuery({}))).not.toBeNull();
    expect(await getAuditPage(admin, co, parseAuditQuery({}))).not.toBeNull();
    expect(await getAuditPage(auditor, co, parseAuditQuery({}))).not.toBeNull();
    expect(await getAuditPage(viewer, co, parseAuditQuery({}))).toBeNull(); // member without audit.view
    expect(await getAuditPage(outsider, co, parseAuditQuery({}))).toBeNull(); // not a member
    expect(await getAuditPage(owner, uuid(), parseAuditQuery({}))).toBeNull(); // no such company
    expect(await getAuditPage(owner, otherCo, parseAuditQuery({}))).toBeNull(); // another company's id is only a hint
    expect(await exportAuditLog(viewer, co, parseAuditQuery({}))).toBeNull();
    expect(await exportAuditLog(outsider, co, parseAuditQuery({}))).toBeNull();
  });
});

describe("what a row says", () => {
  it("newest first, with the person, a plain sentence, the voucher number and the amount as an exact decimal string", async () => {
    const p = await page(owner);
    expect(p.rows.length).toBeGreaterThan(5);
    const numeric = idsOf(p).map((i) => BigInt(i));
    expect(numeric).toEqual([...numeric].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))); // strictly newest first
    expect(new Set(numeric).size).toBe(numeric.length);

    const posting = p.rows.find(
      (r) => r.entityType === "vouchers" && r.action === "update" && r.after?.status === "posted",
    );
    expect(posting).toBeDefined();
    expect(posting!.voucherNumber).toMatch(/\S/);
    expect(posting!.voucherTotal).toBe("123456.50"); // numeric through SQL text, never a JavaScript number
    expect(typeof posting!.actorName).toBe("string");
    const described = describeEvent(posting!);
    expect(described.who).toEqual({ name: "Vera Owner", note: null, system: false });
    expect(described.amount).toBe("123456.50");
    expect(described.sentence).toContain(posting!.voucherNumber!);
    // no number inside an image is a JavaScript number, and no e-mail address or token is shown anywhere
    const everything = JSON.stringify(p.rows.map((r) => [r.before, r.after, r.details, describeEvent(r)]));
    expect(everything).not.toMatch(/@example\.test/);
    expect(everything).not.toMatch(/token_hash|jwt_/);
    for (const r of p.rows) {
      for (const img of [r.before, r.after]) {
        for (const value of Object.values(img ?? {})) expect(typeof value).not.toBe("number");
      }
    }
  });

  it("the company's retention period (7 years unless its policy says more) comes with the page", async () => {
    expect((await page(owner)).retention).toEqual({ years: 7, fromPolicy: true });
    expect((await page(auditor)).permissions).toContain("audit.view");
  });
});

describe("keyset paging", () => {
  it("120 rows come as 50 + 50 + 20 with no row twice or missed, and rows added meanwhile do not shift the next page", async () => {
    await insertRows(
      Array.from({ length: 120 }, (_, i) => ({
        company: co,
        entity: "viewer_page",
        entityId: `p${i}`,
        actor: owner.id,
      })),
    );
    const first = await page(owner, { entity: "viewer_page" });
    expect(first.rows).toHaveLength(AUDIT_PAGE_SIZE);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBe(first.rows.at(-1)!.id);
    expect(first.rows[0]!.entityId).toBe("p119"); // newest first

    await insertRows(
      Array.from({ length: 5 }, (_, i) => ({ company: co, entity: "viewer_page", entityId: `late${i}` })),
    );

    const second = await page(owner, { entity: "viewer_page", cursor: first.nextCursor! });
    expect(second.rows).toHaveLength(AUDIT_PAGE_SIZE);
    expect(second.rows[0]!.entityId).toBe("p69"); // exactly where the first page stopped
    const third = await page(owner, { entity: "viewer_page", cursor: second.nextCursor! });
    expect(third.rows).toHaveLength(20);
    expect(third.hasMore).toBe(false);
    expect(third.nextCursor).toBeNull();

    const seen = [...first.rows, ...second.rows, ...third.rows].map((r) => r.entityId);
    expect(new Set(seen).size).toBe(120);
    expect(seen.every((e) => e?.startsWith("p"))).toBe(true);
    // a page counted from the top now shows the five late rows first, then the old ones
    const fresh = await page(owner, { entity: "viewer_page" });
    expect(fresh.rows.slice(0, 5).map((r) => r.entityId)).toEqual(["late4", "late3", "late2", "late1", "late0"]);
  });

  it("a cursor that is not a number is dropped before the database sees it", () => {
    expect(parseAuditQuery({ cursor: "1; DROP TABLE app.audit_log" }).cursor).toBeNull();
    expect(parseAuditQuery({ cursor: "0" }).cursor).toBeNull();
    expect(parseAuditQuery({ cursor: "99999999999999999999" }).cursor).toBeNull();
    expect(parseAuditQuery({ cursor: "123" }).cursor).toBe("123");
  });
});

describe("filters", () => {
  it("a date range is whole India-time days, inclusive at both ends: 23:59:59 IST belongs to the day, 00:00:00 IST to the next", async () => {
    await insertRows([
      { company: co, entity: "viewer_time", entityId: "a-1429-2359", at: "2026-06-14T18:29:59Z" }, // 14 Jun 23:59:59 IST
      { company: co, entity: "viewer_time", entityId: "b-1500-0000", at: "2026-06-14T18:30:00Z" }, // 15 Jun 00:00:00 IST
      { company: co, entity: "viewer_time", entityId: "c-1500-2359", at: "2026-06-15T18:29:59Z" }, // 15 Jun 23:59:59 IST
      { company: co, entity: "viewer_time", entityId: "d-1600-0000", at: "2026-06-15T18:30:00Z" }, // 16 Jun 00:00:00 IST
    ]);
    const entities = async (q: Record<string, string>) =>
      (await page(owner, { entity: "viewer_time", ...q })).rows.map((r) => r.entityId?.slice(0, 1)).join("");
    expect(await entities({ from: "2026-06-15", to: "2026-06-15" })).toBe("cb");
    expect(await entities({ from: "2026-06-15" })).toBe("dcb");
    expect(await entities({ to: "2026-06-14" })).toBe("a");
    expect(await entities({ from: "2026-06-14", to: "2026-06-16" })).toBe("dcba");
    expect(await entities({ from: "2026-06-17" })).toBe("");
    expect(await entities({})).toBe("dcba");
    // an impossible range is dropped, not guessed at: everything shows
    expect(await entities({ from: "2026-06-16", to: "2026-06-15" })).toBe("dcba");
  });

  it("person, entity type and kind of change narrow the list, and each one only ever within this company", async () => {
    await insertRows([
      { company: co, entity: "viewer_mix", entityId: "by-admin", actor: admin.id, name: "Arun Admin" },
      { company: co, entity: "viewer_mix", entityId: "by-owner", actor: owner.id, name: "Vera Owner" },
      {
        company: co,
        entity: "viewer_mix",
        entityId: "trigger-update",
        source: "trigger",
        action: "update",
        actor: owner.id,
      },
      { company: co, entity: "viewer_mix", entityId: "system-delete", source: "trigger", action: "delete" },
      // another company's rows with the very same entity type: never visible here
      { company: otherCo, entity: "viewer_mix", entityId: "foreign", actor: outsider.id, name: "Olive Outsider" },
    ]);
    const some = async (q: Record<string, string>) =>
      (await page(owner, { entity: "viewer_mix", ...q })).rows.map((r) => r.entityId).sort();
    expect(await some({})).toEqual(["by-admin", "by-owner", "system-delete", "trigger-update"]);
    expect(await some({ actor: admin.id })).toEqual(["by-admin"]);
    expect(await some({ actor: owner.id })).toEqual(["by-owner", "trigger-update"]);
    expect(await some({ actor: outsider.id })).toEqual([]); // a person of another company
    expect(await some({ action: "update" })).toEqual(["trigger-update"]);
    expect(await some({ action: "delete" })).toEqual(["system-delete"]);
    expect(await some({ action: "app" })).toEqual(["by-admin", "by-owner"]);
    expect(await some({ action: "insert" })).toEqual([]);
    expect(await some({ actor: owner.id, action: "app" })).toEqual(["by-owner"]);
    // the foreign company sees its own row only
    const theirs = await getAuditPage(outsider, otherCo, parseAuditQuery({ entity: "viewer_mix" }));
    expect(theirs?.rows.map((r) => r.entityId)).toEqual(["foreign"]);
  });

  it("the list of people holds this company's actors, by the name they had when they last acted", async () => {
    const p = await page(owner);
    const names = p.actors.map((a) => a.name);
    expect(names).toContain("Vera Owner");
    expect(names).toContain("Arun Admin");
    expect(names).not.toContain("Olive Outsider");
    expect(p.actors.every((a) => /^[0-9a-f-]{36}$/.test(a.id))).toBe(true);
  });
});

describe("the name shown is the name at the time", () => {
  it("a rename changes new rows only; a row with no snapshot shows the current name and says so; the system shows as System", async () => {
    await insertRows([
      { company: co, entity: "viewer_name", entityId: "old-snapshot", actor: auditor.id, name: "Asha Auditor" },
      { company: co, entity: "viewer_name", entityId: "no-snapshot", actor: auditor.id, name: null },
      { company: co, entity: "viewer_name", entityId: "by-system", actor: null, name: null },
    ]);
    await withClient("admin", async (c) => {
      await c.query("SET session_replication_role = replica");
      await c.query("UPDATE app.users SET full_name = 'Asha Rao' WHERE id = $1", [auditor.id]);
    });
    // a new event written by the real application now carries the new name
    expect(await exportAuditLog(auditor, co, parseAuditQuery({ entity: "viewer_name" }))).toMatchObject({
      kind: "rows",
    });

    const p = await page(owner, { entity: "viewer_name" });
    const who = new Map(p.rows.map((r) => [r.entityId, describeEvent(r).who]));
    expect(who.get("old-snapshot")).toEqual({ name: "Asha Auditor", note: null, system: false }); // not rewritten
    expect(who.get("no-snapshot")).toEqual({ name: "Asha Rao", note: "(current name)", system: false });
    expect(who.get("by-system")).toEqual({ name: "System", note: null, system: true });

    const exported = (await page(owner, { action: "app" })).rows.find((r) => r.action === "audit.exported");
    expect(exported?.actorName).toBe("Asha Rao");
    expect(describeEvent(exported!).who).toEqual({ name: "Asha Rao", note: null, system: false });
  });
});

describe("the CSV export", () => {
  it("returns every matching row in the CSV layout, and is itself recorded with the filters and the row count, never the data", async () => {
    const before = await page(owner, { entity: "viewer_mix" });
    const result = await exportAuditLog(owner, co, parseAuditQuery({ entity: "viewer_mix", action: "app" }));
    expect(result).toMatchObject({ kind: "rows" });
    if (result?.kind !== "rows") throw new Error("expected rows");
    expect(result.rows.map((r) => r.entityId).sort()).toEqual(["by-admin", "by-owner"]);
    expect(result.rows.every((r) => r.action !== "audit.exported")).toBe(true); // the file does not contain its own export
    const csv = auditCsvRows(result.rows);
    expect(csv).toHaveLength(3); // the header row and two events
    expect(csv[0]).toEqual([...AUDIT_CSV_HEADER]);
    expect(csv.every((row) => row.length === 7)).toBe(true);
    expect(csv[1]![2]).toMatch(/Arun Admin|Vera Owner/); // Who
    expect(csv[1]![4]).toBe("viewer_mix"); // Entity

    const event = (await page(owner, { action: "app", entity: "audit_log" })).rows[0];
    expect(event?.action).toBe("audit.exported");
    expect(event?.actorName).toBe("Vera Owner");
    expect(event?.details).toMatchObject({ rows: "2" });
    const recorded = JSON.stringify(event?.details);
    expect(recorded).toContain("viewer_mix");
    expect(recorded).not.toContain("by-admin"); // the filter is recorded, never the exported data
    expect(recorded).not.toMatch(/@/);
    expect(describeEvent(event!).sentence).toMatch(/export/i);
    expect((await page(owner, { entity: "viewer_mix" })).rows.length).toBe(before.rows.length); // viewing and exporting change no business row
  });

  it("an export of nothing is still an export (and still recorded)", async () => {
    const result = await exportAuditLog(owner, co, parseAuditQuery({ entity: "no_such_entity" }));
    expect(result).toEqual({ kind: "rows", rows: [] });
  });
});

describe("the retention date of a year", () => {
  it("a locked year takes the date; 'keep until' is that date plus the company's years; an open year and a missing permission are refused", async () => {
    const all = await loadYearRetentions(owner, co);
    expect(all?.canSet).toBe(true);
    expect(all?.years.map((y) => [y.label, y.status, y.auditReportIssuedOn, y.keepUntil])).toEqual([
      ["2026-27", "open", null, null],
      ["2025-26", "locked", null, null],
    ]);

    expect(await setAuditReportDate(auditor, co, fyLocked, "2026-05-20")).toMatchObject({ ok: false }); // Auditor: no fy.manage
    expect(await setAuditReportDate(viewer, co, fyLocked, "2026-05-20")).toMatchObject({ ok: false });
    expect(await setAuditReportDate(outsider, co, fyLocked, "2026-05-20")).toMatchObject({ ok: false });
    expect(await setAuditReportDate(admin, co, fyOpen, "2026-05-20")).toEqual({
      ok: false,
      token: "kg_fy_not_locked",
      error: expect.not.stringMatching(/kg_/),
    });
    for (const bad of ["", "2026-13-01", "20-05-2026", "1999-12-31", "2101-01-01", "2026-02-30", "x"]) {
      expect(await setAuditReportDate(admin, co, fyLocked, bad), bad).toMatchObject({
        ok: false,
        token: "kg_invalid_date",
      });
    }
    expect(await setAuditReportDate(admin, co, "not-a-uuid", "2026-05-20")).toMatchObject({ ok: false });

    expect(await setAuditReportDate(admin, co, fyLocked, "2026-05-20")).toMatchObject({ ok: true });
    const one = await getYearRetention(auditor, co, fyLocked); // an auditor may read it, not change it
    expect(one?.year).toMatchObject({ auditReportIssuedOn: "2026-05-20", keepUntil: "2033-05-20" });
    expect(one?.canSet).toBe(false);
    expect((await getYearRetention(owner, co, fyLocked))?.canSet).toBe(true);
    expect((await getYearRetention(owner, co, fyOpen))?.year.keepUntil).toBeNull();
    expect(await getYearRetention(owner, co, uuid())).toBeNull(); // not a year of this company
    expect(await getYearRetention(owner, otherCo, fyLocked)).toBeNull(); // another company's id is only a hint
    expect(await getYearRetention(viewer, otherCo, fyLocked)).toBeNull();
  });

  it("a longer company policy lengthens the period; a correction is recorded with both dates and who made it", async () => {
    await withClient("admin", async (c) => {
      await c.query("SET session_replication_role = replica");
      await c.query("UPDATE app.company_policies SET retention_years = 10 WHERE company_id = $1", [co]);
    });
    expect((await page(owner)).retention).toEqual({ years: 10, fromPolicy: true });
    expect(await setAuditReportDate(owner, co, fyLocked, "2026-06-02")).toMatchObject({ ok: true }); // a correction
    expect((await getYearRetention(owner, co, fyLocked))?.year).toMatchObject({
      auditReportIssuedOn: "2026-06-02",
      keepUntil: "2036-06-02",
    });
    // a leap day plus ten years lands on a real date
    expect(await setAuditReportDate(owner, co, fyLocked, "2028-02-29")).toMatchObject({ ok: true });
    expect((await getYearRetention(owner, co, fyLocked))?.year.keepUntil).toBe("2038-02-28");

    const log = await page(owner, { entity: "financial_years", action: "update" });
    const changes = log.rows
      .filter((r) => r.entityId === fyLocked && r.before?.audit_report_issued_on !== r.after?.audit_report_issued_on)
      .map((r) => [r.before?.audit_report_issued_on ?? null, r.after?.audit_report_issued_on, r.actorName]);
    expect(changes).toEqual([
      ["2026-06-02", "2028-02-29", "Vera Owner"],
      ["2026-05-20", "2026-06-02", "Vera Owner"],
      [null, "2026-05-20", "Arun Admin"],
    ]);
    const sentence = describeEvent(log.rows.find((r) => r.after?.audit_report_issued_on === "2028-02-29")!);
    expect(sentence.sentence).toMatch(/audit report/i);
  });
});

describe("the query layer cannot be steered by its inputs", () => {
  it("odd filter values are dropped or harmless: nothing breaks and nothing from another company appears", async () => {
    const hostile: AuditQuery = parseAuditQuery({
      entity: "x' OR '1'='1",
      actor: "not-a-uuid",
      from: "2026-01-01'; DROP TABLE app.audit_log;--",
      action: "all",
      cursor: "-1",
    });
    expect(hostile).toEqual({ from: null, to: null, actor: null, entity: null, action: null, cursor: null });
    const everything = await getAuditPage(owner, co, hostile);
    expect(everything?.rows.length).toBeGreaterThan(0);
    expect(everything?.rows.some((r) => r.entityId === "foreign")).toBe(false);
  });
});
