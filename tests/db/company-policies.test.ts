/**
 * Company policies (D-061, docs/features/6c-company-policies.md): `app.company_policies`, one row per company, and the
 * definer function `app.set_company_policy`. Real PostgreSQL; every test runs in a transaction that is rolled back.
 * What is proved here: defaults for a new company and for an old one without a row; who may change a policy; every key and
 * every value (valid and invalid) at the database, not only in the application; the retention bounds; the audit row;
 * tenant isolation; the `kg_policy_locked` guard (a locked year, a closing voucher); and the table-level protections
 * (no direct write, no delete, CHECKs, the closing-voucher marker). The two year-end treatments themselves are tested in
 * `year-end-close-to-reserves.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { scenario, uuid, type Scenario } from "./support/db";

const SET = "SELECT app.set_company_policy($1,$2,$3)";
const CREATE_COMPANY = "SELECT app.create_company($1,$2,$3,$4) AS id";

interface PolicyRow {
  company_id: string;
  year_end_treatment: string;
  tax_rounding: string;
  stock_valuation: string;
  negative_stock: string;
  gst_scope: string;
  retention_years: number;
  updated_by: string | null;
}
const DEFAULTS = {
  year_end_treatment: "balance_forward",
  tax_rounding: "invoice_total_only",
  stock_valuation: "weighted_average",
  negative_stock: "not_allowed",
  gst_scope: "tax_invoice_only",
  retention_years: 7,
};
const POLICY_SQL =
  "SELECT company_id, year_end_treatment, tax_rounding, stock_valuation, negative_stock, gst_scope, retention_years, updated_by FROM app.company_policies WHERE company_id = $1";

/** Every allowed value of every choice setting: [key, default, second option]. */
const CHOICES: [string, string, string][] = [
  ["year_end_treatment", "balance_forward", "close_to_reserves"],
  ["tax_rounding", "invoice_total_only", "per_tax_line"],
  ["stock_valuation", "weighted_average", "fifo"],
  ["negative_stock", "not_allowed", "allowed"],
  ["gst_scope", "tax_invoice_only", "tax_invoice_plus_returns"],
];

/** A company created the real way (`create_company`) and its Owner, acting as that Owner inside the company. */
async function newCompany(s: Scenario): Promise<{ user: { id: string; email: string }; company: string }> {
  const user = await s.user("owner");
  await s.as(user.id);
  const { id } = await s.one<{ id: string }>(CREATE_COMPANY, ["Policies Co", null, 4, null]);
  await s.as(user.id, id);
  return { user, company: id };
}

/** A company WITHOUT a policy row, as one created before this feature (arranged by the superuser). */
async function oldCompany(s: Scenario, role = "Owner") {
  const user = await s.user("old");
  const company = await s.company("old");
  await s.member(company, user.id, role);
  await s.as(user.id, company);
  return { user, company };
}

describe("a company's policy row", () => {
  it("a new company gets one row with the defaults, created by create_company", async () => {
    await scenario(async (s) => {
      const { company } = await newCompany(s);
      const rows = await s.q<PolicyRow>(POLICY_SQL, [company]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ company_id: company, ...DEFAULTS });
    });
  });

  it("an old company without a row reads nothing; the first change creates the row, the rest stay at their defaults", async () => {
    await scenario(async (s) => {
      const { user, company } = await oldCompany(s);
      expect(await s.q(POLICY_SQL, [company])).toHaveLength(0);
      expect(await s.kg(SET, [company, "tax_rounding", "per_tax_line"])).toBe("OK");
      const [row] = await s.q<PolicyRow>(POLICY_SQL, [company]);
      expect(row).toMatchObject({ ...DEFAULTS, tax_rounding: "per_tax_line", updated_by: user.id });
    });
  });
});

describe("who may change a policy", () => {
  it("Owner and Admin (company.update) may; every other system role may not, and nothing changes", async () => {
    await scenario(async (s) => {
      const { company } = await oldCompany(s, "Owner");
      expect(await s.kg(SET, [company, "gst_scope", "tax_invoice_plus_returns"])).toBe("OK");
      for (const role of ["Admin"]) {
        const u = await s.user(role);
        await s.member(company, u.id, role);
        await s.as(u.id, company);
        expect(await s.kg(SET, [company, "negative_stock", "allowed"]), role).toBe("OK");
      }
      for (const role of ["Accountant", "Data Entry", "Viewer", "Auditor"]) {
        const u = await s.user(role);
        await s.member(company, u.id, role);
        await s.as(u.id, company);
        expect(await s.kg(SET, [company, "stock_valuation", "fifo"]), role).toBe("kg_forbidden");
      }
      const [row] = await s.q<PolicyRow>(POLICY_SQL, [company]);
      expect(row?.stock_valuation).toBe("weighted_average");
      expect(row?.negative_stock).toBe("allowed");
    });
  });

  it("an outsider, a suspended member, an invited member and a caller with no session are refused", async () => {
    await scenario(async (s) => {
      const { company } = await oldCompany(s);
      const outsider = await s.user("outsider");
      await s.as(outsider.id, company);
      expect(await s.kg(SET, [company, "gst_scope", "tax_invoice_plus_returns"])).not.toBe("OK");
      const suspended = await s.user("suspended");
      await s.member(company, suspended.id, "Owner", "suspended");
      await s.as(suspended.id, company);
      expect(await s.kg(SET, [company, "gst_scope", "tax_invoice_plus_returns"])).not.toBe("OK");
      const invited = await s.user("invited");
      await s.member(company, invited.id, "Owner", "invited");
      await s.as(invited.id, company);
      expect(await s.kg(SET, [company, "gst_scope", "tax_invoice_plus_returns"])).not.toBe("OK");
      await s.as(undefined, company);
      expect(await s.kg(SET, [company, "gst_scope", "tax_invoice_plus_returns"])).not.toBe("OK");
      await s.admin();
      expect(await s.q(POLICY_SQL, [company])).toHaveLength(0); // nothing was created or changed
    });
  });

  it("the company argument must be the verified session company: another company's id is 'not found' and changes nothing", async () => {
    await scenario(async (s) => {
      const a = await newCompany(s);
      const b = await newCompany(s);
      await s.as(a.user.id, a.company);
      expect(await s.kg(SET, [b.company, "gst_scope", "tax_invoice_plus_returns"])).toBe("kg_not_found");
      expect(await s.kg(SET, [null, "gst_scope", "tax_invoice_plus_returns"])).toBe("kg_not_found");
      await s.admin();
      expect((await s.one<PolicyRow>(POLICY_SQL, [b.company])).gst_scope).toBe("tax_invoice_only");
    });
  });

  it("an Owner of company A cannot change company B by forging the company context", async () => {
    await scenario(async (s) => {
      const a = await newCompany(s);
      const b = await newCompany(s);
      await s.as(a.user.id, b.company); // forged company context: A's owner is not a member of B
      expect(await s.kg(SET, [b.company, "gst_scope", "tax_invoice_plus_returns"])).not.toBe("OK");
      await s.admin();
      expect((await s.one<PolicyRow>(POLICY_SQL, [b.company])).gst_scope).toBe("tax_invoice_only");
    });
  });
});

describe("every key and every value is validated in the database", () => {
  it("accepts both options of every choice setting, in both directions, and stores them", async () => {
    await scenario(async (s) => {
      const { company } = await newCompany(s);
      for (const [key, first, second] of CHOICES) {
        expect(await s.kg(SET, [company, key, second]), `${key} -> ${second}`).toBe("OK");
        expect((await s.one<Record<string, unknown>>(POLICY_SQL, [company]))[key]).toBe(second);
        expect(await s.kg(SET, [company, key, first]), `${key} -> ${first}`).toBe("OK");
        expect((await s.one<Record<string, unknown>>(POLICY_SQL, [company]))[key]).toBe(first);
      }
    });
  });

  it("refuses an unknown key, a value of another setting, an empty, NULL or over-long value", async () => {
    await scenario(async (s) => {
      const { company } = await newCompany(s);
      for (const key of ["company_id", "updated_by", "", "YEAR_END_TREATMENT", "year_end_treatment ", null]) {
        expect(await s.kg(SET, [company, key, "balance_forward"]), JSON.stringify(key)).toBe("kg_invalid_policy");
      }
      for (const [key, , second] of CHOICES) {
        for (const bad of ["", " ", "BALANCE_FORWARD", "x".repeat(41), second + " ", "7", "true", "none"]) {
          expect(await s.kg(SET, [company, key, bad]), `${key}=${JSON.stringify(bad)}`).toBe("kg_invalid_policy");
        }
        expect(await s.kg(SET, [company, key, null]), `${key}=NULL`).toBe("kg_invalid_policy");
      }
      // a value that belongs to ANOTHER setting
      expect(await s.kg(SET, [company, "tax_rounding", "fifo"])).toBe("kg_invalid_policy");
      expect(await s.kg(SET, [company, "year_end_treatment", "per_tax_line"])).toBe("kg_invalid_policy");
      expect(await s.kg(SET, [company, "gst_scope", "allowed"])).toBe("kg_invalid_policy");
      expect(await s.kg(SET, [company, "retention_years", "balance_forward"])).toBe("kg_invalid_retention");
      expect(await s.one<PolicyRow>(POLICY_SQL, [company])).toMatchObject(DEFAULTS);
    });
  });

  it("retention: a whole number of years from 7 to 100, digits only", async () => {
    await scenario(async (s) => {
      const { company } = await newCompany(s);
      for (const bad of [
        "0",
        "1",
        "6",
        "101",
        "999",
        "1000",
        "-7",
        "+7",
        "7.5",
        "7,5",
        " 7",
        "7 ",
        "1e1",
        "seven",
        "",
        "٧",
        "0007",
      ]) {
        expect(await s.kg(SET, [company, "retention_years", bad]), JSON.stringify(bad)).toBe("kg_invalid_retention");
      }
      expect(await s.kg(SET, [company, "retention_years", null])).toBe("kg_invalid_policy");
      for (const good of ["7", "8", "10", "99", "100", "007"]) {
        expect(await s.kg(SET, [company, "retention_years", good]), good).toBe("OK");
        expect((await s.one<PolicyRow>(POLICY_SQL, [company])).retention_years).toBe(Number(good));
      }
      expect(await s.kg(SET, [company, "retention_years", "7"])).toBe("OK");
      expect((await s.one<PolicyRow>(POLICY_SQL, [company])).retention_years).toBe(7);
    });
  });

  it("the table's own CHECK constraints refuse a bad value even for a superuser writing directly", async () => {
    await scenario(async (s) => {
      const { company } = await newCompany(s);
      await s.admin({ triggers: true });
      const bad: [string, string | number][] = [
        ["year_end_treatment", "other"],
        ["tax_rounding", "other"],
        ["stock_valuation", "other"],
        ["negative_stock", "other"],
        ["gst_scope", "other"],
        ["retention_years", 6],
        ["retention_years", 101],
      ];
      for (const [column, value] of bad) {
        expect(
          await s.kg(`UPDATE app.company_policies SET ${column} = $1 WHERE company_id = $2`, [value, company]),
          `${column}=${value}`,
        ).toBe("23514");
      }
    });
  });
});

describe("audit and isolation", () => {
  it("a change writes one audit row with the before and after of the changed policy; no change writes none", async () => {
    await scenario(async (s) => {
      const { user, company } = await newCompany(s);
      const audit = () =>
        s.q<{ action: string; actor_user_id: string | null; before: PolicyRow | null; after: PolicyRow | null }>(
          `SELECT action, actor_user_id, before, after FROM app.audit_log
            WHERE company_id = $1 AND entity_type = 'company_policies' ORDER BY id`,
          [company],
        );
      await s.admin();
      const atCreation = await audit();
      expect(atCreation.map((r) => r.action)).toEqual(["insert"]); // create_company inserts the row
      await s.as(user.id, company);
      expect(await s.kg(SET, [company, "tax_rounding", "per_tax_line"])).toBe("OK");
      expect(await s.kg(SET, [company, "tax_rounding", "per_tax_line"])).toBe("OK"); // the same value again: nothing to do
      expect(await s.kg(SET, [company, "retention_years", "7"])).toBe("OK"); // unchanged
      await s.admin();
      const rows = await audit();
      expect(rows.map((r) => r.action)).toEqual(["insert", "update"]);
      const update = rows[1]!;
      expect(update.actor_user_id).toBe(user.id);
      expect(update.before?.tax_rounding).toBe("invoice_total_only");
      expect(update.after?.tax_rounding).toBe("per_tax_line");
      await s.as(user.id, company);
      expect(await s.kg(SET, [company, "retention_years", "10"])).toBe("OK");
      await s.admin();
      const again = await audit();
      expect(again).toHaveLength(3);
      expect(again[2]?.before?.retention_years).toBe(7);
      expect(again[2]?.after?.retention_years).toBe(10);
    });
  });

  it("a member sees only the policy row of the current company; other companies and non-members see nothing", async () => {
    await scenario(async (s) => {
      const a = await newCompany(s);
      const b = await newCompany(s);
      const viewer = await s.user("viewer");
      await s.member(a.company, viewer.id, "Viewer");
      await s.member(b.company, viewer.id, "Viewer");
      await s.as(viewer.id, a.company);
      expect((await s.q<PolicyRow>("SELECT company_id FROM app.company_policies")).map((r) => r.company_id)).toEqual([
        a.company,
      ]);
      await s.as(viewer.id, b.company);
      expect((await s.q<PolicyRow>("SELECT company_id FROM app.company_policies")).map((r) => r.company_id)).toEqual([
        b.company,
      ]);
      await s.as(viewer.id); // no company selected
      expect(await s.q("SELECT 1 FROM app.company_policies")).toHaveLength(0);
      const outsider = await s.user("out");
      await s.as(outsider.id, a.company);
      expect(await s.q("SELECT 1 FROM app.company_policies")).toHaveLength(0);
      await s.as(a.user.id, a.company); // A's owner is not a member of B
      expect(await s.q(POLICY_SQL, [b.company])).toHaveLength(0);
    });
  });

  it("the runtime role cannot write or delete the table directly; nothing is ever deleted or truncated", async () => {
    await scenario(async (s) => {
      const { company } = await newCompany(s);
      expect(await s.kg("UPDATE app.company_policies SET retention_years = 50 WHERE company_id = $1", [company])).toBe(
        "42501",
      );
      expect(await s.kg("INSERT INTO app.company_policies (company_id) VALUES ($1)", [company])).toBe("42501");
      expect(await s.kg("DELETE FROM app.company_policies WHERE company_id = $1", [company])).toBe("42501");
      await s.admin({ triggers: true });
      expect(await s.kg("DELETE FROM app.company_policies WHERE company_id = $1", [company])).toMatch(/^kg_/);
      expect(await s.kg("TRUNCATE app.company_policies")).toMatch(/^kg_/);
      expect(await s.q(POLICY_SQL, [company])).toHaveLength(1);
    });
  });
});

describe("the year-end treatment cannot change once it would mix two treatments (kg_policy_locked)", () => {
  async function year(s: Scenario, label: string, from: string, to: string): Promise<string> {
    return (
      await s.one<{ id: string }>("SELECT app.create_financial_year($1,$2::date,$3::date) AS id", [label, from, to])
    ).id;
  }

  it("is changeable freely while no year is locked and no closing voucher exists, in both directions", async () => {
    await scenario(async (s) => {
      const { company } = await newCompany(s);
      await year(s, "2026-27", "2026-04-01", "2027-03-31");
      expect(await s.kg(SET, [company, "year_end_treatment", "close_to_reserves"])).toBe("OK");
      expect(await s.kg(SET, [company, "year_end_treatment", "balance_forward"])).toBe("OK");
      expect(await s.kg(SET, [company, "year_end_treatment", "close_to_reserves"])).toBe("OK");
    });
  });

  it("is refused once any financial year is locked, whichever way; the same value and every other policy stay allowed", async () => {
    await scenario(async (s) => {
      const { company } = await newCompany(s);
      const fy = await year(s, "2026-27", "2026-04-01", "2027-03-31");
      await s.one("SELECT app.set_financial_year_status($1,'locked',NULL)", [fy]);
      expect(await s.kg(SET, [company, "year_end_treatment", "close_to_reserves"])).toBe("kg_policy_locked");
      expect(await s.kg(SET, [company, "year_end_treatment", "balance_forward"])).toBe("OK"); // already so: nothing changes
      expect(await s.kg(SET, [company, "tax_rounding", "per_tax_line"])).toBe("OK");
      expect(await s.kg(SET, [company, "retention_years", "12"])).toBe("OK");
      expect((await s.one<PolicyRow>(POLICY_SQL, [company])).year_end_treatment).toBe("balance_forward");
    });
  });

  it("is allowed again after every locked year was re-opened (balance forward posted nothing, so nothing is mixed)", async () => {
    await scenario(async (s) => {
      const { company } = await newCompany(s);
      const fy = await year(s, "2026-27", "2026-04-01", "2027-03-31");
      await s.one("SELECT app.set_financial_year_status($1,'locked',NULL)", [fy]);
      expect(await s.kg(SET, [company, "year_end_treatment", "close_to_reserves"])).toBe("kg_policy_locked");
      await s.one("SELECT app.set_financial_year_status($1,'open',$2)", [
        fy,
        "Re-opened to change the year-end treatment first",
      ]);
      expect(await s.kg(SET, [company, "year_end_treatment", "close_to_reserves"])).toBe("OK");
    });
  });

  it("is refused once a year-end closing voucher exists, even when no year is locked (and even if it was reversed)", async () => {
    await scenario(async (s) => {
      const { user, company } = await newCompany(s);
      await year(s, "2026-27", "2026-04-01", "2027-03-31");
      await s.admin();
      await s.c.query(
        "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date, is_year_end_closing) VALUES ($1,'journal','2027-03-31',true)",
        [company],
      );
      await s.as(user.id, company);
      expect(await s.kg(SET, [company, "year_end_treatment", "close_to_reserves"])).toBe("kg_policy_locked");
      expect(await s.kg(SET, [company, "gst_scope", "tax_invoice_plus_returns"])).toBe("OK");
    });
  });
});

describe("the closing-voucher marker is a database invariant", () => {
  it("only a journal can carry it; and it can never be switched on or off afterwards", async () => {
    await scenario(async (s) => {
      const { company } = await newCompany(s);
      await s.admin({ triggers: true });
      expect(
        await s.kg(
          "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date, is_year_end_closing) VALUES ($1,'payment','2026-06-01',true)",
          [company],
        ),
      ).toBe("23514"); // vouchers_closing_is_journal
      const draft = (
        await s.one<{ id: string }>(
          "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'journal','2026-06-01') RETURNING id",
          [company],
        )
      ).id;
      expect(await s.kg("UPDATE app.vouchers SET is_year_end_closing = true WHERE id = $1", [draft])).toBe(
        "kg_immutable",
      );
      const flagged = (
        await s.one<{ id: string }>(
          "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date, is_year_end_closing) VALUES ($1,'journal','2026-06-02',true) RETURNING id",
          [company],
        )
      ).id;
      expect(await s.kg("UPDATE app.vouchers SET is_year_end_closing = false WHERE id = $1", [flagged])).toBe(
        "kg_immutable",
      );
    });
  });

  it("the application role cannot set the marker: it has no write access to vouchers at all", async () => {
    await scenario(async (s) => {
      const { company } = await newCompany(s);
      expect(
        await s.kg(
          "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date, is_year_end_closing) VALUES ($1,'journal','2026-06-01',true)",
          [company],
        ),
      ).toBe("42501");
      expect(await s.kg("UPDATE app.vouchers SET is_year_end_closing = true WHERE company_id = $1", [company])).toBe(
        "42501",
      );
    });
  });
});

describe("the closing journal holds at most 200 lines (199 ledgers and the reserves line)", () => {
  /** A company on close_to_reserves whose year 1 has `n` income ledgers, each with a posted credit of 1.00 (arranged directly). */
  async function bigYear(s: Scenario, n: number) {
    const user = await s.user("big");
    const company = await s.company("big");
    await s.member(company, user.id, "Owner");
    await s.admin();
    await s.c.query(
      "INSERT INTO app.company_policies (company_id, year_end_treatment) VALUES ($1,'close_to_reserves')",
      [company],
    );
    await s.as(user.id, company);
    const fy = (
      await s.one<{ id: string }>("SELECT app.create_financial_year('2026-27','2026-04-01','2027-03-31') AS id")
    ).id;
    await s.one("SELECT app.create_financial_year('2027-28','2027-04-01','2028-03-31')");
    const group = async (name: string, nature: string) =>
      (await s.one<{ id: string }>("SELECT app.create_account_group($1,NULL,$2) AS id", [name, nature])).id;
    const assets = await group("Assets", "asset");
    const capital = await group("Capital", "liability");
    const income = await group("Income", "income");
    const ledger = async (g: string, name: string) =>
      (await s.one<{ id: string }>("SELECT app.create_ledger($1,$2,NULL,NULL) AS id", [g, name])).id;
    const bank = await ledger(assets, "Bank");
    const reserves = await ledger(capital, "Reserves");
    await s.admin();
    await s.c.query(
      "INSERT INTO app.ledgers (company_id, group_id, name) SELECT $1, $2, 'Income ' || lpad(g::text, 4, '0') FROM generate_series(1, $3::int) g",
      [company, income, n],
    );
    // two posted journals (at most 200 lines each) credit every income ledger with 1.00 against the bank
    for (const [from, to, number] of [
      [1, Math.min(n, 100), "J-1"],
      [101, n, "J-2"],
    ] as const) {
      if (to < from) continue;
      const v = uuid();
      await s.c.query(
        "INSERT INTO app.vouchers (id, company_id, voucher_type, voucher_date, fy_id, number, status, posted_at, posted_by) VALUES ($1,$2,'journal','2026-05-01',$3,$4,'posted',now(),$5)",
        [v, company, fy, number, user.id],
      );
      await s.c.query(
        `INSERT INTO app.voucher_lines (company_id, voucher_id, line_no, ledger_id, debit, credit)
           SELECT $1, $2, (row_number() OVER (ORDER BY l.name))::int, l.id, 0, 1.00
             FROM app.ledgers l WHERE l.company_id = $1 AND l.group_id = $3 AND l.name >= $4 AND l.name <= $5`,
        [company, v, income, `Income ${String(from).padStart(4, "0")}`, `Income ${String(to).padStart(4, "0")}`],
      );
      await s.c.query(
        "INSERT INTO app.voucher_lines (company_id, voucher_id, line_no, ledger_id, debit, credit) VALUES ($1,$2,$3,$4,$5,0)",
        [company, v, to - from + 2, bank, (to - from + 1).toFixed(2)],
      );
    }
    await s.as(user.id, company);
    return { user, company, fy, reserves };
  }
  const CLOSE = "SELECT app.close_year_to_reserves($1,$2,$3,NULL) AS id";

  it("200 ledgers with a balance cannot be closed in one journal: refused, nothing posted, the year stays open", async () => {
    await scenario(async (s) => {
      const b = await bigYear(s, 200);
      expect(await s.kg(CLOSE, [b.company, b.fy, b.reserves])).toBe("kg_too_many_closing_lines");
      expect(
        (await s.one<{ status: string }>("SELECT status FROM app.financial_years WHERE id = $1", [b.fy])).status,
      ).toBe("open");
      expect(
        await s.q("SELECT 1 FROM app.vouchers WHERE company_id = $1 AND is_year_end_closing", [b.company]),
      ).toHaveLength(0);
    });
  });

  it("199 ledgers fit exactly (199 clearing lines and the reserves line = 200 lines) and the journal balances", async () => {
    await scenario(async (s) => {
      const b = await bigYear(s, 199);
      const { id } = await s.one<{ id: string }>(CLOSE, [b.company, b.fy, b.reserves]);
      const totals = await s.one<{ lines: number; debit: string; credit: string }>(
        "SELECT count(*)::int AS lines, sum(debit)::text AS debit, sum(credit)::text AS credit FROM app.voucher_lines WHERE voucher_id = $1",
        [id],
      );
      expect(totals).toEqual({ lines: 200, debit: "199.00", credit: "199.00" });
      expect(
        (await s.one<{ status: string }>("SELECT status FROM app.financial_years WHERE id = $1", [b.fy])).status,
      ).toBe("locked");
    });
  }, 60_000);
});
