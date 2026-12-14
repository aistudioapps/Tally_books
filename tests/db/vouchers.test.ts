/**
 * Vouchers and the posting engine (Phase 1C, D-053; INV-01, INV-02, INV-03, INV-04, INV-06, INV-08). Real PostgreSQL.
 * NOT tested because it is not decided (CA-07, CA-14, Q-006b, Q-017): numbering policy beyond the provisional
 * "prefix + gapless number per type and year", rules tying voucher types to ledger kinds, computed amounts, opening
 * balances. Amounts are manual decimal strings.
 */
import { describe, expect, it } from "vitest";
import { connect, createFixture, scenario, setContext, type Scenario } from "./support/db";

const SAVE = "SELECT app.save_voucher_draft($1,$2,$3,$4,$5::jsonb,$6) AS id";
const POST = "SELECT app.post_voucher($1) AS n";
const REVERSE = "SELECT app.reverse_voucher($1,$2,$3) AS id";
const GROUP = "SELECT app.create_account_group($1,$2,$3) AS id";
const LEDGER = "SELECT app.create_ledger($1,$2,$3,$4) AS id";

interface Books {
  user: { id: string; email: string };
  company: string;
  fy: string;
  cash: string;
  bank: string;
  rent: string;
}

/** An Owner of a new company with an open year 2026-27 and three ledgers, acting as app_runtime. */
async function books(s: Scenario): Promise<Books> {
  const user = await s.user();
  const company = await s.company();
  await s.member(company, user.id, "Owner");
  await s.as(user.id, company);
  const fy = (
    await s.one<{ id: string }>("SELECT app.create_financial_year('2026-27','2026-04-01','2027-03-31') AS id")
  ).id;
  const assets = (await s.one<{ id: string }>(GROUP, ["Assets", null, "asset"])).id;
  const expenses = (await s.one<{ id: string }>(GROUP, ["Expenses", null, "expense"])).id;
  const cash = (await s.one<{ id: string }>(LEDGER, [assets, "Cash", null, null])).id;
  const bank = (await s.one<{ id: string }>(LEDGER, [assets, "Bank", null, null])).id;
  const rent = (await s.one<{ id: string }>(LEDGER, [expenses, "Rent", null, null])).id;
  return { user, company, fy, cash, bank, rent };
}

const dr = (ledger: string, amount: string, narration?: string) => ({ ledger_id: ledger, debit: amount, narration });
const cr = (ledger: string, amount: string, narration?: string) => ({ ledger_id: ledger, credit: amount, narration });

async function draft(
  s: Scenario,
  b: Books,
  opts: { type?: string; date?: string; lines?: unknown[]; narration?: string | null; key?: string | null } = {},
): Promise<string> {
  const lines = opts.lines ?? [dr(b.rent, "1000.00"), cr(b.cash, "1000.00")];
  return (
    await s.one<{ id: string }>(SAVE, [
      null,
      opts.type ?? "payment",
      opts.date ?? "2026-06-15",
      opts.narration ?? null,
      JSON.stringify(lines),
      opts.key ?? null,
    ])
  ).id;
}

describe("drafts (editable, invisible to the books)", () => {
  it("a draft has no number and no year, is editable (date, narration, lines replaced), and its type never changes", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const id = await draft(s, b, { narration: "  office rent  " });
      expect(
        await s.one("SELECT status, number, fy_id, narration, posted_at FROM app.vouchers WHERE id = $1", [id]),
      ).toEqual({
        status: "draft",
        number: null,
        fy_id: null,
        narration: "office rent",
        posted_at: null,
      });
      expect(await s.q("SELECT 1 FROM app.voucher_lines WHERE voucher_id = $1", [id])).toHaveLength(2);

      expect(
        await s.kg(SAVE, [
          id,
          "payment",
          "2026-07-01",
          "changed",
          JSON.stringify([dr(b.rent, "5.50"), cr(b.bank, "5.50")]),
          null,
        ]),
      ).toBe("OK");
      expect(
        await s.one(
          "SELECT voucher_date::text AS d, narration, (SELECT count(*)::int FROM app.voucher_lines WHERE voucher_id = $1) AS n FROM app.vouchers WHERE id = $1",
          [id],
        ),
      ).toEqual({ d: "2026-07-01", narration: "changed", n: 2 });
      expect(
        await s.kg(SAVE, [id, "receipt", "2026-07-01", null, JSON.stringify([dr(b.cash, "1"), cr(b.bank, "1")]), null]),
      ).toBe("kg_immutable");
    });
  });

  it("a repeated submission with the same idempotency key returns the same voucher", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const first = await draft(s, b, { key: "submit-key-0001" });
      const second = await draft(s, b, { key: "submit-key-0001" });
      expect(second).toBe(first);
      expect(await s.q("SELECT 1 FROM app.vouchers WHERE company_id = $1", [b.company])).toHaveLength(1);
      expect(await s.kg(SAVE, [null, "payment", "2026-06-15", null, "[]", "bad key!"])).toBe("kg_invalid_argument");
    });
  });

  it("discarding is a soft delete: the row stays, cannot be edited or posted, and discarding again is harmless", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const id = await draft(s, b);
      expect(await s.kg("SELECT app.discard_voucher_draft($1)", [id])).toBe("OK");
      expect(await s.kg("SELECT app.discard_voucher_draft($1)", [id])).toBe("OK");
      expect(await s.one("SELECT status, discarded_by FROM app.vouchers WHERE id = $1", [id])).toEqual({
        status: "discarded",
        discarded_by: b.user.id,
      });
      expect(await s.kg(POST, [id])).toBe("kg_voucher_immutable");
      expect(
        await s.kg(SAVE, [id, "payment", "2026-06-15", null, JSON.stringify([dr(b.rent, "1"), cr(b.cash, "1")]), null]),
      ).toBe("kg_voucher_immutable");
    });
  });

  it.each([
    ["both sides on one line", [{ ledger_id: "L", debit: "1.00", credit: "1.00" }], "kg_invalid_amount"],
    ["neither side", [{ ledger_id: "L" }], "kg_invalid_amount"],
    ["zero", [{ ledger_id: "L", debit: "0" }], "kg_invalid_amount"],
    ["zero with decimals", [{ ledger_id: "L", credit: "0.00" }], "kg_invalid_amount"],
    ["three decimals", [{ ledger_id: "L", debit: "1.005" }], "kg_invalid_amount"],
    ["negative", [{ ledger_id: "L", debit: "-1.00" }], "kg_invalid_amount"],
    ["text", [{ ledger_id: "L", debit: "ten" }], "kg_invalid_amount"],
    ["exponent", [{ ledger_id: "L", debit: "1e3" }], "kg_invalid_amount"],
    ["a JSON number instead of a string", [{ ledger_id: "L", debit: 12.5 }], "kg_invalid_amount"],
    ["more than 16 integer digits", [{ ledger_id: "L", debit: "12345678901234567" }], "kg_invalid_amount"],
    ["no ledger", [{ debit: "1.00" }], "kg_invalid_lines"],
    ["a malformed ledger id", [{ ledger_id: "not-a-uuid", debit: "1.00" }], "kg_invalid_lines"],
    ["a line that is not an object", ["x"], "kg_invalid_lines"],
    [
      "control characters in a line narration",
      [{ ledger_id: "L", debit: "1.00", narration: "a\tb" }],
      "kg_invalid_narration",
    ],
  ])("rejects %s", async (_name, lines, token) => {
    await scenario(async (s) => {
      const b = await books(s);
      const filled = JSON.parse(JSON.stringify(lines).replaceAll('"L"', JSON.stringify(b.cash))) as unknown[];
      expect(await s.kg(SAVE, [null, "payment", "2026-06-15", null, JSON.stringify(filled), null])).toBe(token);
    });
  });

  it("accepts whole numbers, one and two decimals; rejects unknown types, dates, narration and shapes", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const ok = [dr(b.rent, "7"), dr(b.rent, "0.5"), dr(b.rent, "10.50"), cr(b.cash, "18.00")];
      expect(await s.kg(SAVE, [null, "journal", "2026-06-15", null, JSON.stringify(ok), null])).toBe("OK");
      expect(await s.kg(SAVE, [null, "sales", "2026-06-15", null, "[]", null])).toBe("kg_invalid_voucher_type");
      expect(await s.kg(SAVE, [null, "payment", "1999-12-31", null, "[]", null])).toBe("kg_invalid_date"); // bounds: 2000-2100
      expect(await s.kg(SAVE, [null, "payment", "2101-01-01", null, "[]", null])).toBe("kg_invalid_date");
      expect(await s.kg(SAVE, [null, "journal", "2000-01-01", null, JSON.stringify(ok), null])).toBe("OK"); // the lower bound itself
      expect(await s.kg(SAVE, [null, "payment", null, null, "[]", null])).toBe("kg_invalid_date");
      expect(await s.kg(SAVE, [null, "payment", "2026-06-15", "x".repeat(501), "[]", null])).toBe(
        "kg_invalid_narration",
      );
      expect(await s.kg(SAVE, [null, "payment", "2026-06-15", null, "{}", null])).toBe("kg_invalid_lines");
      expect(
        await s.kg(SAVE, [
          null,
          "payment",
          "2026-06-15",
          null,
          JSON.stringify(Array.from({ length: 201 }, () => dr(b.rent, "1"))),
          null,
        ]),
      ).toBe("kg_invalid_lines");
    });
  });

  it("a ledger must be an ACTIVE ledger of the company; another company's ledger is 'not found'", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one("SELECT app.set_ledger_active($1,false)", [b.bank]);
      expect(
        await s.kg(SAVE, [
          null,
          "payment",
          "2026-06-15",
          null,
          JSON.stringify([dr(b.rent, "1"), cr(b.bank, "1")]),
          null,
        ]),
      ).toBe("kg_ledger_inactive");
      const other = await books(s);
      await s.as(b.user.id, b.company);
      expect(
        await s.kg(SAVE, [
          null,
          "payment",
          "2026-06-15",
          null,
          JSON.stringify([dr(other.rent, "1"), cr(b.cash, "1")]),
          null,
        ]),
      ).toBe("kg_not_found");
    });
  });
});

describe("posting (INV-01, INV-08) and numbering (provisional, Q-008)", () => {
  it("posting assigns the next gapless number per type and year, sets the year and poster, and is idempotent", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const [a, c, r] = [
        await draft(s, b),
        await draft(s, b),
        await draft(s, b, { type: "receipt", lines: [dr(b.cash, "50"), cr(b.rent, "50")] }),
      ];
      expect((await s.one<{ n: string }>(POST, [a])).n).toBe("1");
      expect((await s.one<{ n: string }>(POST, [c])).n).toBe("2");
      expect((await s.one<{ n: string }>(POST, [r])).n).toBe("1"); // another type has its own counter
      expect((await s.one<{ n: string }>(POST, [a])).n).toBe("1"); // posting again returns the same number
      expect(await s.one("SELECT status, number, fy_id, posted_by FROM app.vouchers WHERE id = $1", [a])).toEqual({
        status: "posted",
        number: "1",
        fy_id: b.fy,
        posted_by: b.user.id,
      });
      expect(
        await s.one(
          "SELECT last_number::int AS n FROM app.voucher_sequences WHERE voucher_type = 'payment' AND company_id = $1",
          [b.company],
        ),
      ).toEqual({ n: 2 });
    });
  });

  it("each financial year restarts its own numbering", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      await s.one("SELECT app.create_financial_year('2027-28','2027-04-01','2028-03-31')");
      const [first, second] = [await draft(s, b, { date: "2027-03-31" }), await draft(s, b, { date: "2027-04-01" })];
      expect((await s.one<{ n: string }>(POST, [first])).n).toBe("1");
      expect((await s.one<{ n: string }>(POST, [second])).n).toBe("1");
    });
  });

  it("refuses an unbalanced voucher, a single line, and a date outside every year; nothing is numbered", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const unbalanced = await draft(s, b, { lines: [dr(b.rent, "100.00"), cr(b.cash, "99.99")] });
      expect(await s.kg(POST, [unbalanced])).toBe("kg_voucher_unbalanced");
      const single = await draft(s, b, { lines: [dr(b.rent, "100.00")] });
      expect(await s.kg(POST, [single])).toBe("kg_voucher_unbalanced");
      const empty = await draft(s, b, { lines: [] });
      expect(await s.kg(POST, [empty])).toBe("kg_voucher_unbalanced");
      const outside = await draft(s, b, { date: "2025-12-31" });
      expect(await s.kg(POST, [outside])).toBe("kg_no_financial_year");
      expect(await s.q("SELECT 1 FROM app.voucher_sequences WHERE company_id = $1", [b.company])).toHaveLength(0);
      // exact decimal arithmetic: three amounts of 0.10 equal 0.30 (no floating-point drift)
      const decimals = await draft(s, b, {
        lines: [dr(b.rent, "0.10"), dr(b.rent, "0.10"), dr(b.rent, "0.10"), cr(b.cash, "0.30")],
      });
      expect((await s.one<{ n: string }>(POST, [decimals])).n).toBe("1");
    });
  });

  it("a locked year blocks posting (and a failed post burns no number); re-opening allows it", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const d = await draft(s, b);
      await s.one("SELECT app.set_financial_year_status($1,'locked',NULL)", [b.fy]);
      expect(await s.kg(POST, [d])).toBe("kg_fy_locked");
      await s.one("SELECT app.set_financial_year_status($1,'open','reopened for the test of posting again')", [b.fy]);
      expect((await s.one<{ n: string }>(POST, [d])).n).toBe("1");
    });
  });

  it("a ledger deactivated after the draft was saved blocks posting", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const d = await draft(s, b);
      await s.one("SELECT app.set_ledger_active($1,false)", [b.cash]);
      expect(await s.kg(POST, [d])).toBe("kg_ledger_inactive");
    });
  });

  it("number format: prefix and digits apply to FUTURE numbers only; needs company.update; is validated", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const first = await draft(s, b);
      expect((await s.one<{ n: string }>(POST, [first])).n).toBe("1");
      expect(await s.kg("SELECT app.set_voucher_number_format('payment','PV-',4)")).toBe("OK");
      const second = await draft(s, b);
      expect((await s.one<{ n: string }>(POST, [second])).n).toBe("PV-0002");
      expect(await s.one("SELECT number FROM app.vouchers WHERE id = $1", [first])).toEqual({ number: "1" }); // unchanged
      expect(await s.kg("SELECT app.set_voucher_number_format('payment','bad prefix!',4)")).toBe(
        "kg_invalid_number_format",
      );
      expect(await s.kg("SELECT app.set_voucher_number_format('payment','',11)")).toBe("kg_invalid_number_format");
      // the two invoice types and the two note types (Phase 3d, D-068) are numbered like the others; anything else is not a voucher type
      expect(await s.kg("SELECT app.set_voucher_number_format('sales','',1)")).toBe("OK");
      expect(await s.kg("SELECT app.set_voucher_number_format('purchase','',1)")).toBe("OK");
      expect(await s.kg("SELECT app.set_voucher_number_format('credit_note','CN-',4)")).toBe("OK");
      expect(await s.kg("SELECT app.set_voucher_number_format('debit_note','DN-',4)")).toBe("OK");
      expect(await s.kg("SELECT app.set_voucher_number_format('delivery_note','',1)")).toBe("kg_invalid_voucher_type");
      expect(await s.kg("SELECT app.set_voucher_number_format(NULL,'',1)")).toBe("kg_invalid_voucher_type");
      const accountant = await s.user("acc");
      await s.member(b.company, accountant.id, "Accountant");
      await s.as(accountant.id, b.company);
      expect(await s.kg("SELECT app.set_voucher_number_format('payment','X',1)")).toBe("kg_forbidden");
    });
  });
});

describe("immutability (INV-03): nobody can change or remove a posted voucher or its lines", () => {
  it("CA-07: a voucher number is never reassigned: the counter only moves up by one, the number cannot be duplicated, even for a superuser", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const first = await draft(s, b);
      const second = await draft(s, b);
      const n1 = (await s.one<{ n: string }>(POST, [first])).n;
      const n2 = (await s.one<{ n: string }>(POST, [second])).n;
      expect(n1).not.toBe(n2); // two vouchers of one type and year never share a number
      await s.admin({ triggers: true });
      const counter = "UPDATE app.voucher_sequences SET last_number = $2 WHERE company_id = $1";
      expect(await s.kg(counter, [b.company, 1])).toBe("kg_number_never_reused"); // lowering it would reissue a number
      expect(await s.kg(counter, [b.company, 2])).toBe("kg_number_never_reused"); // no change at all is not a step either
      expect(await s.kg(counter, [b.company, 9])).toBe("kg_number_never_reused"); // and no gaps
      expect(
        await s.kg("UPDATE app.voucher_sequences SET voucher_type = 'payment' WHERE company_id = $1", [b.company]),
      ).toBe("kg_number_never_reused"); // the counter cannot be re-pointed at another series
      // a duplicate number in the same company, year and type is refused by the unique index
      expect(await s.kg("UPDATE app.vouchers SET number = $2 WHERE id = $1", [second, n1])).not.toBe("OK"); // (immutability trigger and unique index both stand in the way)
      // the legitimate path still works: the next posting takes counter + 1
      const third = await draft(s, b);
      expect((await s.one<{ n: string }>(POST, [third])).n).not.toBe(n2);
    });
  });

  it("even a superuser with triggers on cannot update, delete or add to a posted voucher; drafts cannot be deleted either", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const posted = await draft(s, b);
      await s.one(POST, [posted]);
      const pending = await draft(s, b);
      await s.admin({ triggers: true });
      await s.q("SET CONSTRAINTS ALL IMMEDIATE"); // a TRUNCATE refuses to run while deferred trigger events are pending
      expect(await s.kg("UPDATE app.vouchers SET narration = 'tamper' WHERE id = $1", [posted])).toBe(
        "kg_voucher_immutable",
      );
      expect(await s.kg("UPDATE app.vouchers SET status = 'draft', number = NULL WHERE id = $1", [posted])).not.toBe(
        "OK",
      );
      expect(await s.kg("UPDATE app.voucher_lines SET debit = 1 WHERE voucher_id = $1 AND debit > 0", [posted])).toBe(
        "kg_voucher_immutable",
      );
      expect(await s.kg("DELETE FROM app.voucher_lines WHERE voucher_id = $1", [posted])).toBe("kg_voucher_immutable");
      expect(
        await s.kg(
          "INSERT INTO app.voucher_lines (company_id, voucher_id, line_no, ledger_id, debit) VALUES ($1,$2,9,$3,5)",
          [b.company, posted, b.cash],
        ),
      ).toBe("kg_voucher_immutable");
      expect(await s.kg("DELETE FROM app.vouchers WHERE id = $1", [posted])).toBe("kg_no_delete");
      expect(await s.kg("DELETE FROM app.vouchers WHERE id = $1", [pending])).toBe("kg_no_delete");
      expect(await s.kg("TRUNCATE app.vouchers CASCADE")).toBe("kg_no_delete");
      expect(await s.kg("TRUNCATE app.voucher_lines")).toBe("kg_no_delete");
      expect(
        await s.kg(
          "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date, status, number, fy_id, posted_at, posted_by) VALUES ($1,'journal','2026-06-01','posted','9',$2,now(),$3)",
          [b.company, b.fy, b.user.id],
        ),
      ).toBe("kg_voucher_immutable");
      expect(await s.one("SELECT narration, status FROM app.vouchers WHERE id = $1", [posted])).toEqual({
        narration: null,
        status: "posted",
      });
    });
  });

  it("the application role has no direct write access to any voucher table (only the functions write)", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const d = await draft(s, b);
      for (const sql of [
        "UPDATE app.vouchers SET narration = 'x' WHERE id = $1",
        "DELETE FROM app.vouchers WHERE id = $1",
        "UPDATE app.voucher_lines SET debit = 1 WHERE voucher_id = $1",
        "DELETE FROM app.voucher_lines WHERE voucher_id = $1",
        "DELETE FROM app.voucher_reversals WHERE original_id = $1",
        "UPDATE app.voucher_sequences SET last_number = 1 WHERE company_id = app.current_company_id() AND $1::uuid IS NOT NULL",
      ]) {
        expect(await s.kg(sql, [d]), sql).toBe("42501");
      }
      expect(
        await s.kg(
          "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES (app.current_company_id(), 'journal', '2026-06-01')",
        ),
      ).toBe("42501");
    });
  });

  it("INV-01 backstop: a posted voucher that does not balance cannot COMMIT, even if the immediate guard were bypassed", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const d = await draft(s, b, { lines: [dr(b.rent, "100.00"), cr(b.cash, "60.00")] });
      await s.admin({ triggers: true });
      await s.q("SET CONSTRAINTS ALL IMMEDIATE");
      await s.q("ALTER TABLE app.vouchers DISABLE TRIGGER vouchers_guard"); // simulate a bypass; rolled back with the test
      await s.q("SET CONSTRAINTS ALL DEFERRED");
      await s.q(
        "UPDATE app.vouchers SET status = 'posted', number = '1', fy_id = $2, posted_at = now(), posted_by = $3 WHERE id = $1",
        [d, b.fy, b.user.id],
      );
      expect(await s.kg("SET CONSTRAINTS app.vouchers_balanced IMMEDIATE")).toBe("kg_voucher_unbalanced");
    });
  });

  it("structural CHECKs: a posted row needs number, year and poster; one side per line; positive amounts", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const d = await draft(s, b);
      await s.admin({ triggers: true });
      await s.q("SET CONSTRAINTS ALL IMMEDIATE");
      await s.q("ALTER TABLE app.vouchers DISABLE TRIGGER vouchers_guard"); // the CHECKs are the second layer behind the guard
      expect(await s.kg("UPDATE app.vouchers SET status = 'posted' WHERE id = $1", [d])).toBe("23514");
      expect(await s.kg("UPDATE app.voucher_lines SET credit = 5 WHERE voucher_id = $1 AND debit > 0", [d])).toBe(
        "23514",
      );
      expect(await s.kg("UPDATE app.voucher_lines SET debit = 0 WHERE voucher_id = $1 AND debit > 0", [d])).toBe(
        "23514",
      );
      expect(
        await s.kg("UPDATE app.voucher_lines SET debit = 1.005 WHERE voucher_id = $1 AND debit > 0", [d]),
      ).not.toBe("OK");
    });
  });
});

describe("reversal and replacement (INV-04, D-008)", () => {
  it("reversal posts a mirror-image voucher, links it, keeps the original untouched, and nets to zero", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const original = await draft(s, b, { lines: [dr(b.rent, "1500.00", "rent"), cr(b.cash, "1500.00")] });
      await s.one(POST, [original]);
      const before = await s.one("SELECT to_jsonb(v) AS j FROM app.vouchers v WHERE id = $1", [original]);
      const reversal = (await s.one<{ id: string }>(REVERSE, [original, "entered in error", "2026-06-20"])).id;

      expect(
        await s.one("SELECT status, number, voucher_type, voucher_date::text AS d FROM app.vouchers WHERE id = $1", [
          reversal,
        ]),
      ).toEqual({ status: "posted", number: "2", voucher_type: "payment", d: "2026-06-20" });
      expect(
        await s.q(
          "SELECT ledger_id, debit::text AS debit, credit::text AS credit FROM app.voucher_lines WHERE voucher_id = $1 ORDER BY line_no",
          [reversal],
        ),
      ).toEqual([
        { ledger_id: b.rent, debit: "0.00", credit: "1500.00" },
        { ledger_id: b.cash, debit: "1500.00", credit: "0.00" },
      ]);
      expect(
        await s.one(
          "SELECT original_id, reversal_id, reason, reversed_by FROM app.voucher_reversals WHERE original_id = $1",
          [original],
        ),
      ).toEqual({ original_id: original, reversal_id: reversal, reason: "entered in error", reversed_by: b.user.id });
      expect(await s.one("SELECT to_jsonb(v) AS j FROM app.vouchers v WHERE id = $1", [original])).toEqual(before); // original untouched
      // across both vouchers every ledger nets to zero
      const net = await s.q<{ ledger_id: string; net: string }>(
        "SELECT ledger_id, sum(debit - credit)::text AS net FROM app.voucher_lines l JOIN app.vouchers v ON v.id = l.voucher_id WHERE v.status = 'posted' AND v.company_id = $1 GROUP BY ledger_id",
        [b.company],
      );
      expect(net.every((n) => Number(n.net) === 0)).toBe(true);
    });
  });

  it("refuses: reversing twice, reversing a reversal, reversing a draft, a short reason, a locked year; permission is separate", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const a = await draft(s, b);
      expect(await s.kg(REVERSE, [a, "it is a draft", "2026-06-20"])).toBe("kg_not_reversible");
      await s.one(POST, [a]);
      expect(await s.kg(REVERSE, [a, "bad", "2026-06-20"])).toBe("kg_reason_required");
      expect(await s.kg(REVERSE, [a, "valid reason", null])).toBe("kg_invalid_date");
      await s.one("SELECT app.create_financial_year('2025-26','2025-04-01','2026-03-31')");
      await s.one(
        "SELECT app.set_financial_year_status((SELECT id FROM app.financial_years WHERE label = '2025-26'),'locked',NULL)",
      );
      expect(await s.kg(REVERSE, [a, "valid reason", "2026-03-15"])).toBe("kg_fy_locked");
      expect(await s.kg(REVERSE, [a, "valid reason", "2030-01-01"])).toBe("kg_no_financial_year");
      const reversal = (await s.one<{ id: string }>(REVERSE, [a, "valid reason", "2026-06-20"])).id;
      expect(await s.kg(REVERSE, [a, "valid reason", "2026-06-21"])).toBe("kg_already_reversed");
      expect(await s.kg(REVERSE, [reversal, "reverse the reversal", "2026-06-21"])).toBe("kg_not_reversible");

      const clerk = await s.user("clerk");
      await s.member(b.company, clerk.id, "Data Entry");
      await s.as(clerk.id, b.company);
      const another = await s.one<{ id: string }>(SAVE, [
        null,
        "payment",
        "2026-06-15",
        null,
        JSON.stringify([dr(b.rent, "1"), cr(b.cash, "1")]),
        null,
      ]);
      expect(another.id).toBeTruthy();
      expect(await s.kg(REVERSE, [a, "valid reason", "2026-06-22"])).toBe("kg_forbidden");
    });
  });

  it("a retired ledger does not make a correction impossible", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const a = await draft(s, b);
      await s.one(POST, [a]);
      await s.one("SELECT app.set_ledger_active($1,false)", [b.cash]);
      expect(await s.kg(REVERSE, [a, "ledger retired later", "2026-06-20"])).toBe("OK");
    });
  });

  it("replacement: only after the reversal, one per original, pre-filled, editable, then posted; chain stays visible", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const original = await draft(s, b, { narration: "wrong amount" });
      await s.one(POST, [original]);
      expect(await s.kg("SELECT app.create_replacement_draft($1)", [original])).toBe("kg_original_not_reversed");
      await s.one(REVERSE, [original, "wrong amount entered", "2026-06-20"]);
      const replacement = (await s.one<{ id: string }>("SELECT app.create_replacement_draft($1) AS id", [original])).id;
      expect(
        await s.one(
          "SELECT status, number, replaces_voucher_id, narration, voucher_date::text AS d FROM app.vouchers WHERE id = $1",
          [replacement],
        ),
      ).toEqual({
        status: "draft",
        number: null,
        replaces_voucher_id: original,
        narration: "wrong amount",
        d: "2026-06-15",
      });
      expect(await s.q("SELECT 1 FROM app.voucher_lines WHERE voucher_id = $1", [replacement])).toHaveLength(2);
      expect(await s.kg("SELECT app.create_replacement_draft($1)", [original])).toBe("kg_replacement_exists");

      // fix the amount and post it
      expect(
        await s.kg(SAVE, [
          replacement,
          "payment",
          "2026-06-15",
          "corrected",
          JSON.stringify([dr(b.rent, "1200.00"), cr(b.cash, "1200.00")]),
          null,
        ]),
      ).toBe("OK");
      expect((await s.one<{ n: string }>(POST, [replacement])).n).toBe("3"); // original 1, reversal 2, replacement 3
      expect(await s.one("SELECT replaces_voucher_id FROM app.vouchers WHERE id = $1", [replacement])).toEqual({
        replaces_voucher_id: original,
      });

      // a discarded replacement frees the slot; a replacement cannot be created for an unreversed or reversal voucher
      const other = await draft(s, b);
      await s.one(POST, [other]);
      await s.one(REVERSE, [other, "second correction", "2026-06-21"]);
      const r1 = (await s.one<{ id: string }>("SELECT app.create_replacement_draft($1) AS id", [other])).id;
      await s.one("SELECT app.discard_voucher_draft($1)", [r1]);
      expect(await s.kg("SELECT app.create_replacement_draft($1)", [other])).toBe("OK");
      const reversalOfOther = (
        await s.one<{ reversal_id: string }>("SELECT reversal_id FROM app.voucher_reversals WHERE original_id = $1", [
          other,
        ])
      ).reversal_id;
      expect(await s.kg("SELECT app.create_replacement_draft($1)", [reversalOfOther])).toBe("kg_original_not_reversed");
    });
  });
});

describe("permissions (provisional matrix, CA-09) and tenant isolation (INV-06)", () => {
  it("Data Entry drafts but cannot post or reverse; Viewer and Auditor only read; outsiders and the suspended see and do nothing", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const expected: Record<string, { read: boolean; create: boolean; post: boolean; reverse: boolean }> = {
        Owner: { read: true, create: true, post: true, reverse: true },
        Admin: { read: true, create: true, post: true, reverse: true },
        Accountant: { read: true, create: true, post: true, reverse: true },
        "Data Entry": { read: true, create: true, post: false, reverse: false },
        Viewer: { read: true, create: false, post: false, reverse: false },
        Auditor: { read: true, create: false, post: false, reverse: false },
      };
      let lastDraft = "";
      for (const [role, want] of Object.entries(expected)) {
        // fresh material for this role, prepared by the Owner: a draft to post and a posted voucher to reverse
        await s.as(b.user.id, b.company);
        const toPost = await draft(s, b);
        const toDiscard = await draft(s, b);
        const toReverse = await draft(s, b);
        await s.one(POST, [toReverse]);
        lastDraft = toDiscard;
        const person = await s.user(role.replace(/\W/g, ""));
        await s.member(b.company, person.id, role);
        await s.as(person.id, b.company);
        expect((await s.q("SELECT 1 FROM app.vouchers")).length > 0, `${role} reads`).toBe(want.read);
        expect((await s.q("SELECT 1 FROM app.voucher_lines")).length > 0, `${role} reads lines`).toBe(want.read);
        const own = await s.kg(SAVE, [
          null,
          "payment",
          "2026-06-15",
          null,
          JSON.stringify([dr(b.rent, "1"), cr(b.cash, "1")]),
          null,
        ]);
        expect(own, `${role} creates`).toBe(want.create ? "OK" : "kg_forbidden");
        expect(await s.kg("SELECT app.discard_voucher_draft($1)", [toDiscard]), `${role} discards`).toBe(
          want.create ? "OK" : "kg_forbidden",
        );
        expect(await s.kg(POST, [toPost]), `${role} posts`).toBe(want.post ? "OK" : "kg_forbidden");
        expect(await s.kg(REVERSE, [toReverse, "role matrix check", "2026-06-20"]), `${role} reverses`).toBe(
          want.reverse ? "OK" : "kg_forbidden",
        );
      }
      expect(lastDraft).toBeTruthy();
      const outsider = await s.user("o");
      await s.as(outsider.id, b.company);
      expect(await s.q("SELECT 1 FROM app.vouchers")).toHaveLength(0);
      expect(await s.kg(POST, [lastDraft])).toBe("kg_forbidden");
      const suspended = await s.user("s");
      await s.member(b.company, suspended.id, "Owner", "suspended");
      await s.as(suspended.id, b.company);
      expect(await s.q("SELECT 1 FROM app.vouchers")).toHaveLength(0);
      expect(await s.kg(SAVE, [null, "payment", "2026-06-15", null, "[]", null])).toBe("kg_forbidden");
    });
  });

  it("one company never sees or touches another company's vouchers", async () => {
    await scenario(async (s) => {
      const a = await books(s);
      const mine = await draft(s, a);
      const posted = await draft(s, a);
      await s.one(POST, [posted]);
      const b = await books(s); // switches the context to company B's Owner
      expect(await s.q("SELECT 1 FROM app.vouchers WHERE id = ANY($1::uuid[])", [[mine, posted]])).toHaveLength(0);
      expect(
        await s.q("SELECT 1 FROM app.voucher_lines WHERE voucher_id = ANY($1::uuid[])", [[mine, posted]]),
      ).toHaveLength(0);
      expect(await s.kg(POST, [mine])).toBe("kg_not_found");
      expect(await s.kg("SELECT app.discard_voucher_draft($1)", [mine])).toBe("kg_not_found");
      expect(await s.kg(REVERSE, [posted, "cross company", "2026-06-20"])).toBe("kg_not_found");
      expect(await s.kg("SELECT app.create_replacement_draft($1)", [posted])).toBe("kg_not_found");
      expect(
        await s.kg(SAVE, [
          mine,
          "payment",
          "2026-06-15",
          null,
          JSON.stringify([dr(b.rent, "1"), cr(b.cash, "1")]),
          null,
        ]),
      ).toBe("kg_not_found");
      await s.as(a.user.id, a.company);
      expect(await s.q("SELECT 1 FROM app.vouchers WHERE company_id = $1", [a.company])).toHaveLength(2);
    });
  });
});

describe("audit and concurrency", () => {
  it("every voucher, line and reversal change is captured in the audit log with the actor and company", async () => {
    await scenario(async (s) => {
      const b = await books(s);
      const d = await draft(s, b);
      await s.one(POST, [d]);
      await s.one(REVERSE, [d, "audit trail check", "2026-06-20"]);
      await s.admin();
      const rows = await s.q<{ entity_type: string; action: string }>(
        "SELECT entity_type, action FROM app.audit_log WHERE company_id = $1 AND entity_type IN ('vouchers','voucher_lines','voucher_reversals') ORDER BY id",
        [b.company],
      );
      const count = (t: string, a: string) => rows.filter((r) => r.entity_type === t && r.action === a).length;
      expect(count("vouchers", "insert")).toBe(2); // the draft and the reversal
      expect(count("vouchers", "update")).toBe(2); // each posted
      expect(count("voucher_lines", "insert")).toBe(4);
      expect(count("voucher_reversals", "insert")).toBe(1);
    });
  });

  it("two CONCURRENT postings get distinct gapless numbers (real committed transactions)", async () => {
    const f = await createFixture();
    try {
      const admin = await connect("admin");
      let ids: string[] = [];
      try {
        await admin.query("BEGIN");
        await admin.query("SET LOCAL session_replication_role = replica");
        const fy = (
          await admin.query(
            "INSERT INTO app.financial_years (company_id, label, start_date, end_date) VALUES ($1,'c-fy','2026-04-01','2027-03-31') RETURNING id",
            [f.companyX],
          )
        ).rows[0].id as string;
        const grp = (
          await admin.query(
            "INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,'G','asset') RETURNING id",
            [f.companyX],
          )
        ).rows[0].id as string;
        const [l1, l2] = [
          (
            await admin.query("INSERT INTO app.ledgers (company_id, group_id, name) VALUES ($1,$2,'L1') RETURNING id", [
              f.companyX,
              grp,
            ])
          ).rows[0].id as string,
          (
            await admin.query("INSERT INTO app.ledgers (company_id, group_id, name) VALUES ($1,$2,'L2') RETURNING id", [
              f.companyX,
              grp,
            ])
          ).rows[0].id as string,
        ];
        for (let i = 0; i < 2; i++) {
          const v = (
            await admin.query(
              "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'journal','2026-06-01') RETURNING id",
              [f.companyX],
            )
          ).rows[0].id as string;
          await admin.query(
            "INSERT INTO app.voucher_lines (company_id, voucher_id, line_no, ledger_id, debit) VALUES ($1,$2,1,$3,10)",
            [f.companyX, v, l1],
          );
          await admin.query(
            "INSERT INTO app.voucher_lines (company_id, voucher_id, line_no, ledger_id, credit) VALUES ($1,$2,2,$3,10)",
            [f.companyX, v, l2],
          );
          ids.push(v);
        }
        expect(fy).toBeTruthy();
        await admin.query("COMMIT");
      } finally {
        await admin.end();
      }
      const post = async (id: string) => {
        const c = await connect("runtime");
        try {
          await c.query("BEGIN");
          await setContext(c, { userId: f.userA, companyId: f.companyX });
          const r = await c.query("SELECT app.post_voucher($1) AS n", [id]);
          await new Promise((res) => setTimeout(res, 300)); // hold the transaction open so the two overlap
          await c.query("COMMIT");
          return r.rows[0].n as string;
        } catch (error) {
          await c.query("ROLLBACK").catch(() => undefined);
          return (error as Error).message;
        } finally {
          await c.end();
        }
      };
      const numbers = await Promise.all(ids.map(post));
      expect([...numbers].sort()).toEqual(["1", "2"]);
      ids = [];
    } finally {
      await f.cleanup();
    }
  });
});
