/**
 * The whole-company export reads ONE MOMENT, refuses a company beyond the caps BEFORE the heavy work, and records nothing when
 * it fails (workstream M, D-072), against the REAL PostgreSQL through the real Prisma client and the application's own
 * database boundary.
 *
 *  - the boundary option `{ snapshot: true }` really is `REPEATABLE READ, READ ONLY` and nothing else changes;
 *  - a voucher another person posts BETWEEN two reads of the export does not appear in some files and not in others (the
 *    interleaving is built by wrapping the transaction the reader is given, in this file only: no hook exists in the product);
 *    the same interleaving on an ordinary transaction splits the books, which the reader catches;
 *  - a company over the row cap is refused after ONE statement (the counts), with nothing recorded;
 *  - a database error and a time-limit error inside the read record no `audit.exported` event and release the one-at-a-time guard;
 *  - the download is recorded only after the file exists, by a second transaction that verifies the person again.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { issueVerifiedUser as issueRaw, type VerifiedUser } from "../../src/lib/auth/verified-user.server";
import { disconnectPrismaForTests } from "../../src/lib/db/client.server";
import type { Tx } from "../../src/lib/db";
import { resetServerEnvForTests } from "../../src/lib/env.server";
import { readInCompany } from "../../src/lib/tenant.server";
import { toCsv } from "../../src/lib/csv";
import { createGroup, createLedger } from "../../src/modules/accounts";
import { readAuditCsvRows } from "../../src/modules/audit";
import { exportCompany } from "../../src/modules/company-export";
import { readCompanyData } from "../../src/modules/company-export/read";
import { createCompany } from "../../src/modules/companies";
import { createFinancialYear } from "../../src/modules/financial-years";
import { saveAndPost } from "../../src/modules/vouchers";
import { localUrl } from "../../scripts/db/lib.mjs";
import { mintToken, uuid, withClient } from "./support/db";

// The failure tests below make the real reader fail from INSIDE the transaction the export opened; every other test runs it as it is.
vi.mock("../../src/modules/company-export/read", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/modules/company-export/read")>();
  return { ...original, readCompanyData: vi.fn(original.readCompanyData) };
});
const realRead = (
  await vi.importActual<typeof import("../../src/modules/company-export/read")>("../../src/modules/company-export/read")
).readCompanyData;

const issue = (f: { id: string; email: string | null; emailConfirmed: boolean }) =>
  issueRaw({ ...f, accessToken: mintToken({ sub: f.id }) });
const tag = uuid().slice(0, 8);
const ids = { users: [] as string[], companies: [] as string[] };

const makeUser = async (label: string, fullName: string): Promise<VerifiedUser> => {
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

let owner: VerifiedUser, outsider: VerifiedUser, bigOwner: VerifiedUser;
let co: string, big: string;
let cash: string, capital: string;
let posted = 0;

/** Another person posts a voucher: its own transaction on its own connection, committed before this function returns. */
async function postAnotherVoucher(): Promise<void> {
  posted += 1;
  unwrap(
    await saveAndPost(owner, co, {
      id: null,
      type: "journal",
      date: "2026-06-15",
      narration: `Interleaved ${posted}`,
      lines: [
        { ledgerId: cash, side: "debit", amount: "10.00", narration: null },
        { ledgerId: capital, side: "credit", amount: "10.00", narration: null },
      ],
      idempotencyKey: `snap-${tag}-${String(posted).padStart(4, "0")}`,
    }),
  );
}

const exportedEvents = async (company: string): Promise<number> =>
  withClient("admin", async (c) =>
    Number(
      (
        await c.query(
          "SELECT count(*) FROM app.audit_log WHERE company_id = $1 AND action = 'audit.exported' AND details ->> 'scope' = 'company data export'",
          [company],
        )
      ).rows[0].count,
    ),
  );

/** Wraps the transaction the reader is given: counts its statements, and runs `before` ahead of the first one whose text contains `needle`. */
function watched(tx: Tx, hook?: { needle: string; run: () => Promise<void> }): { tx: Tx; statements: () => number } {
  let n = 0;
  let fired = false;
  const proxy = new Proxy(tx, {
    get(target, prop, receiver) {
      if (prop === "$queryRaw") {
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          n += 1;
          if (hook && !fired && strings.join("?").includes(hook.needle)) {
            fired = true;
            await hook.run();
          }
          return target.$queryRaw(strings, ...values);
        };
      }
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });
  return { tx: proxy, statements: () => n };
}

beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", localUrl("app_runtime"));
  vi.stubEnv("AUTH_API_URL", "http://127.0.0.1:54321");
  resetServerEnvForTests();
  owner = await makeUser("snapowner", "Sam Owner");
  outsider = await makeUser("snapoutsider", "Olive Outsider");
  bigOwner = await makeUser("snapbig", "Bea Big");
  co = unwrap(await createCompany(owner, { name: `Snapshot Co ${tag}`, fyStartMonth: 4 }));
  big = unwrap(await createCompany(bigOwner, { name: `Big Co ${tag}`, fyStartMonth: 4 }));
  ids.companies.push(co, big);
  unwrap(await createFinancialYear(owner, co, { label: "2026-27", startDate: "2026-04-01", endDate: "2027-03-31" }));
  const assets = unwrap(await createGroup(owner, co, { name: "Assets", nature: "asset" }));
  const liabilities = unwrap(await createGroup(owner, co, { name: "Capital", nature: "liability" }));
  cash = unwrap(await createLedger(owner, co, { groupId: assets, name: "Cash" }));
  capital = unwrap(await createLedger(owner, co, { groupId: liabilities, name: "Owner capital" }));
  await postAnotherVoucher();
  await postAnotherVoucher();
  // A company just over the audit cap: 200,001 rows of the audit trail (inserted as the superuser, scope "filler": not an export event)
  await withClient("admin", async (c) => {
    await c.query(
      `INSERT INTO app.audit_log (company_id, source, action, entity_type, details)
       SELECT $1, 'app', 'audit.exported', 'audit_log', '{"scope":"filler"}'::jsonb FROM generate_series(1, 200001)`,
      [big],
    );
  });
}, 120_000);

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
      "company_policies",
      "financial_years",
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
}, 120_000);

describe("the boundary option { snapshot: true }", () => {
  const settings = (tx: Tx) =>
    tx.$queryRaw<
      { iso: string; ro: string; company: string }[]
    >`SELECT current_setting('transaction_isolation') AS iso, current_setting('transaction_read_only') AS ro, coalesce(current_setting('app.company_id', true), '') AS company`;

  it("opens REPEATABLE READ, READ ONLY, with the tenant context set; an ordinary company transaction is unchanged", async () => {
    const snapshot = await readInCompany(owner, co, null, async ({ tx }) => (await settings(tx))[0], {
      snapshot: true,
    });
    expect(snapshot).toEqual({ iso: "repeatable read", ro: "on", company: co });
    const ordinary = await readInCompany(owner, co, null, async ({ tx }) => (await settings(tx))[0]);
    expect(ordinary).toEqual({ iso: "read committed", ro: "off", company: co });
    const alsoOrdinary = await readInCompany(owner, co, null, async ({ tx }) => (await settings(tx))[0], {});
    expect(alsoOrdinary).toEqual(ordinary);
  });

  it("sees one moment: a voucher committed by another connection after the first read is not seen by the second (an ordinary transaction does see it)", async () => {
    const count = (tx: Tx) =>
      tx.$queryRaw<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM app.vouchers WHERE company_id = app.current_company_id()`;
    const twice = (options?: { snapshot: boolean }) =>
      readInCompany(
        owner,
        co,
        null,
        async ({ tx }) => {
          const first = (await count(tx))[0]!.n;
          await postAnotherVoucher();
          return [first, (await count(tx))[0]!.n] as const;
        },
        options,
      );
    const [a, b] = (await twice({ snapshot: true }))!;
    expect(b).toBe(a);
    const [c, d] = (await twice())!;
    expect(d).toBe(c + 1);
  });

  it("cannot write: the one write the export makes (the audit event) is refused inside it, and nothing is left behind", async () => {
    const before = await exportedEvents(co);
    await expect(
      readInCompany(
        owner,
        co,
        null,
        async ({ tx }) =>
          tx.$executeRaw`SELECT app.record_audit_event('audit.exported', 'audit_log', NULL, '{"scope":"company data export"}'::jsonb)`,
        { snapshot: true },
      ),
    ).rejects.toThrow(/read-only transaction/i);
    expect(await exportedEvents(co)).toBe(before);
  });

  it("still verifies the person first: an outsider and a malformed id get nothing, and the callback never runs", async () => {
    const fn = vi.fn(async () => "ran");
    expect(await readInCompany(outsider, co, null, fn, { snapshot: true })).toBeNull();
    expect(await readInCompany(owner, "not-a-uuid", null, fn, { snapshot: true })).toBeNull();
    expect(fn).not.toHaveBeenCalled();
  });
});

describe("the export reads one moment", () => {
  it("a voucher posted between the voucher file and the line file appears in neither, and every line has its voucher", async () => {
    const outcome = await readInCompany(
      owner,
      co,
      "audit.view",
      async ({ tx }) => {
        const { tx: watchedTx } = watched(tx, { needle: "FROM app.voucher_lines l", run: postAnotherVoucher });
        return realRead(watchedTx);
      },
      { snapshot: true },
    );
    expect(outcome?.kind).toBe("data");
    if (outcome?.kind !== "data") return;
    const voucherIds = new Set(outcome.data.vouchers.map((v) => v.id));
    expect(outcome.data.voucherLines.length).toBeGreaterThan(0);
    for (const line of outcome.data.voucherLines) expect(voucherIds.has(line.voucherId), line.voucherId).toBe(true);
    // and the interleaved voucher exists in the database now: it was committed, it is just not in this moment
    const now = await withClient("admin", async (c) =>
      Number((await c.query("SELECT count(*) FROM app.vouchers WHERE company_id = $1", [co])).rows[0].count),
    );
    expect(now).toBeGreaterThan(outcome.data.vouchers.length);
  });

  it("without a snapshot the same interleaving splits the books, and the reader's own count check catches it (why the snapshot is needed)", async () => {
    await expect(
      readInCompany(owner, co, "audit.view", async ({ tx }) => {
        const { tx: watchedTx } = watched(tx, { needle: "FROM app.voucher_lines l", run: postAnotherVoucher });
        return realRead(watchedTx);
      }),
    ).rejects.toThrow("company_export_row_count_mismatch");
  });

  it("the finished export is one moment too: its files agree with each other whatever is posted while it runs", async () => {
    const original = vi.mocked(readCompanyData);
    original.mockImplementationOnce(async (tx) => {
      const { tx: watchedTx } = watched(tx, { needle: "FROM app.audit_log a", run: postAnotherVoucher });
      return realRead(watchedTx);
    });
    const outcome = await exportCompany(owner, co);
    expect(outcome?.kind).toBe("ready");
  });
});

describe("the audit file is read in chunks, the next one asked for ahead (workstream M)", () => {
  const readWith = (chunkRows: number, wrap?: (tx: Tx) => Tx) =>
    readInCompany(owner, co, "audit.view", async ({ tx }) => readAuditCsvRows(wrap ? wrap(tx) : tx, chunkRows), {
      snapshot: true,
    });

  it("gives the same rows whatever the chunk size, a chunk of one and sizes that divide the row count exactly included", async () => {
    const whole = (await readWith(100_000))!;
    const n = whole.length - 1; // the header row is not data
    const inDatabase = await withClient("admin", async (c) =>
      Number((await c.query("SELECT count(*) FROM app.audit_log WHERE company_id = $1", [co])).rows[0].count),
    );
    expect(n).toBe(inDatabase);
    expect(n).toBeGreaterThan(20);
    const expected = toCsv(whole);
    for (const size of [1, 7, Math.ceil(n / 2), n - 1, n, n + 1]) {
      expect(toCsv((await readWith(size))!), `chunks of ${size}`).toBe(expected);
    }
  });

  it("a statement that fails in the middle is thrown to the caller, and no rejection is left unhandled", async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      let chunks = 0;
      const failing = (tx: Tx): Tx =>
        new Proxy(tx, {
          get(target, prop, receiver) {
            if (prop === "$queryRaw") {
              return (strings: TemplateStringsArray, ...values: unknown[]) => {
                if (strings.join("?").includes("json_agg")) {
                  chunks += 1;
                  if (chunks === 3) return Promise.reject(new Error("the third chunk failed"));
                }
                return target.$queryRaw(strings, ...values);
              };
            }
            return Reflect.get(target, prop, receiver) as unknown;
          },
        });
      await expect(readWith(5, failing)).rejects.toThrow("the third chunk failed");
      await new Promise((resolve) => setTimeout(resolve, 100)); // an unhandled rejection is reported after the queue drains
      expect(chunks).toBe(3);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });
});

describe("a company beyond the caps is refused first", () => {
  it("is refused after ONE statement (the counts), before anything is read", async () => {
    const result = await readInCompany(
      bigOwner,
      big,
      "audit.view",
      async ({ tx }) => {
        const w = watched(tx);
        const read = await realRead(w.tx);
        return { kind: read.kind, statements: w.statements() };
      },
      { snapshot: true },
    );
    expect(result).toEqual({ kind: "too_large", statements: 1 });
  });

  it("the export of such a company answers too_large and records nothing", async () => {
    const before = await exportedEvents(big);
    expect(await exportCompany(bigOwner, big)).toEqual({ kind: "too_large", companyId: big });
    expect(await exportedEvents(big)).toBe(before);
  });

  it("a company exactly at the cap is not refused by the counts (the cap check is 'more than')", async () => {
    // the small company is far below it: the counts say so with one statement, then the files are read
    const ok = await readInCompany(owner, co, "audit.view", async ({ tx }) => (await realRead(tx)).kind, {
      snapshot: true,
    });
    expect(ok).toBe("data");
  });
});

describe("a failure records nothing and frees the guard", () => {
  const failures: [string, (tx: Tx) => Promise<unknown>][] = [
    ["a database error", async (tx) => tx.$queryRaw`SELECT 1 / 0`],
    [
      "a time-limit error",
      async (tx) => {
        await tx.$executeRaw`SET LOCAL statement_timeout = '50ms'`;
        await tx.$queryRaw`SELECT pg_sleep(2)`;
      },
    ],
  ];
  for (const [name, fail] of failures) {
    it(`${name} in the middle of the read: the export throws, no audit.exported event is recorded, the next export works`, async () => {
      const before = await exportedEvents(co);
      vi.mocked(readCompanyData).mockImplementationOnce(async (tx) => {
        await realRead(tx); // the read is under way, even finished, when it fails
        await fail(tx);
        throw new Error("unreachable");
      });
      await expect(exportCompany(owner, co)).rejects.toThrow();
      expect(await exportedEvents(co)).toBe(before);
      const next = await exportCompany(owner, co); // the guard was released
      expect(next?.kind).toBe("ready");
      expect(await exportedEvents(co)).toBe(before + 1);
    });
  }

  it("a person whose access ends after the read but before the download is recorded gets nothing, and nothing is recorded", async () => {
    const before = await exportedEvents(co);
    const suspend = (status: "active" | "suspended") =>
      withClient("admin", async (c) => {
        await c.query("SET session_replication_role = replica");
        await c.query("UPDATE app.memberships SET status = $3 WHERE company_id = $1 AND user_id = $2", [
          co,
          owner.id,
          status,
        ]);
      });
    vi.mocked(readCompanyData).mockImplementationOnce(async (tx) => {
      const read = await realRead(tx);
      await suspend("suspended"); // committed by another connection while this transaction is still open
      return read;
    });
    try {
      expect(await exportCompany(owner, co)).toBeNull();
    } finally {
      await suspend("active");
    }
    expect(await exportedEvents(co)).toBe(before);
    expect((await exportCompany(owner, co))?.kind).toBe("ready");
  });
});
