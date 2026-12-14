/**
 * GST masters and gates (Phase 4, D-065; docs/features/4-gst.md). Real PostgreSQL, no mocks.
 * NOT CA-verified: this proves the database does what the brief's rules say (the registration, the six GST ledgers, the tax
 * rates, the party and item tax details, the permission gates), never that those rules are right for a particular business.
 * Every legal input (registration, GSTIN, rates, HSN/SAC) is data the company enters; nothing is seeded.
 * The invoice engine is tested in tests/db/gst-invoices.test.ts; the worked examples are shared with the TypeScript tests.
 */
import { describe, expect, it } from "vitest";
import { GST_STATE_CODES, isGstStateCode } from "../../src/lib/gst/states";
import { TAX_AMOUNT_CASES } from "../support/gst-cases";
import { scenario } from "./support/db";
import {
  GSTIN,
  gstBooks,
  ITEM_TAX,
  NEW_RATE,
  PARTY,
  PARTY_GSTIN,
  REGISTER,
  SET_LEDGERS,
  SET_RATE,
} from "./support/gst-books";

// ------------------------------------------------------------------------------------------------------------
describe("the fixed state-code list is one list: the database function and the TypeScript constant agree", () => {
  it("app.is_gst_state_code accepts exactly the codes of src/lib/gst/states.ts, over every two-digit value and some junk", async () => {
    await scenario(async (s) => {
      const candidates = [
        ...Array.from({ length: 100 }, (_, i) => String(i).padStart(2, "0")),
        "",
        "1",
        "7",
        "027",
        " 27",
        "2 7",
        "AB",
        "2.7",
      ];
      for (const code of candidates) {
        const row = await s.one<{ ok: boolean }>("SELECT app.is_gst_state_code($1) AS ok", [code]);
        expect(row.ok, `code ${JSON.stringify(code)}`).toBe(isGstStateCode(code));
      }
      expect((await s.one<{ ok: boolean | null }>("SELECT app.is_gst_state_code(NULL) AS ok")).ok).toBe(false);
      expect(GST_STATE_CODES).toHaveLength(39);
    });
  });
});

describe("app.gst_tax_amount: half-up to the paisa in exact integers (the shared table)", () => {
  it.each(TAX_AMOUNT_CASES)("%s at %s percent (half rate %s) gives %s", async (taxable, rate, half, tax) => {
    await scenario(async (s) => {
      const r = await s.one<{ t: string }>("SELECT app.gst_tax_amount($1::numeric,$2::numeric,$3)::text AS t", [
        taxable,
        rate,
        half,
      ]);
      expect(Number(r.t)).toBe(Number(tax)); // equal as numbers; the exact text is compared below
      expect(r.t.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "")).toBe(
        tax.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, ""),
      );
    });
  });

  it("zero for a taxable value or rate that is not positive, and for nulls", async () => {
    await scenario(async (s) => {
      const r = await s.one<Record<string, string>>(
        `SELECT app.gst_tax_amount(0,18,false)::text AS a, app.gst_tax_amount(-5,18,false)::text AS b,
                app.gst_tax_amount(10,0,false)::text AS c, app.gst_tax_amount(NULL,18,false)::text AS d,
                app.gst_tax_amount(10,NULL,true)::text AS e`,
      );
      expect(Object.values(r)).toEqual(["0", "0", "0", "0", "0"]);
    });
  });
});

describe("the registration: only a regular company with a GSTIN can charge tax", () => {
  it("records a regular, composition or unregistered registration; the GSTIN is checked for FORMAT and state only", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s, { registration: "none" });
      const row = () =>
        s.q<{ registration_type: string; gstin: string | null; state_code: string | null }>(
          "SELECT registration_type, gstin, state_code FROM app.gst_registration WHERE company_id = $1",
          [b.company],
        );
      expect(await row()).toEqual([]);
      expect(await s.kg(REGISTER, ["regular", "27aaaaa0000a1z5", "27"])).toBe("OK"); // upper-cased
      expect(await row()).toEqual([{ registration_type: "regular", gstin: GSTIN, state_code: "27" }]);
      expect(await s.kg(REGISTER, ["composition", null, "29"])).toBe("OK");
      expect(await row()).toEqual([{ registration_type: "composition", gstin: null, state_code: "29" }]);
      expect(await s.kg(REGISTER, ["unregistered", "", ""])).toBe("OK");
      expect(await row()).toEqual([{ registration_type: "unregistered", gstin: null, state_code: null }]);
      // the check digit is NOT validated: any alphanumeric last character has the right shape
      expect(await s.kg(REGISTER, ["regular", "27AAAAA0000A1ZZ", "27"])).toBe("OK");
      expect(await s.q("SELECT 1 FROM app.gst_registration WHERE company_id = $1", [b.company])).toHaveLength(1); // one row per company
    });
  });

  it("refuses an unknown type or state, a malformed GSTIN, a GSTIN without a state, and a GSTIN whose first digits differ from the state", async () => {
    await scenario(async (s) => {
      await gstBooks(s, { registration: "none" });
      expect(await s.kg(REGISTER, ["exempt", null, "27"])).toBe("kg_invalid_registration");
      expect(await s.kg(REGISTER, [null, null, "27"])).toBe("kg_invalid_registration");
      expect(await s.kg(REGISTER, ["regular", GSTIN, "28"])).toBe("kg_invalid_state"); // 28 is not a listed code
      expect(await s.kg(REGISTER, ["regular", GSTIN, "99x"])).toBe("kg_invalid_state");
      expect(await s.kg(REGISTER, ["regular", "27AAAAA0000A1Z", "27"])).toBe("kg_invalid_gstin"); // 14 characters
      expect(await s.kg(REGISTER, ["regular", "27AAAAA0000A0Z5", "27"])).toBe("kg_invalid_gstin"); // entity number 0
      expect(await s.kg(REGISTER, ["regular", "27AAAAA0000A1X5", "27"])).toBe("kg_invalid_gstin"); // 14th is not Z
      expect(await s.kg(REGISTER, ["regular", GSTIN, null])).toBe("kg_invalid_gstin"); // no state
      expect(await s.kg(REGISTER, ["regular", GSTIN, "29"])).toBe("kg_invalid_gstin"); // state differs from the first digits
      expect(await s.q("SELECT 1 FROM app.gst_registration")).toHaveLength(0);
    });
  });

  it("the table repeats the rules: a bad GSTIN, state or pair cannot be stored even by direct SQL", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s, { registration: "none" });
      await s.admin({ triggers: true });
      const insert = (type: string, gstin: string | null, state: string | null) =>
        s.kg(
          "INSERT INTO app.gst_registration (company_id, registration_type, gstin, state_code) VALUES ($1,$2,$3,$4)",
          [b.company, type, gstin, state],
        );
      expect(await insert("regular", "27AAAAA0000A1Z", "27")).toBe("23514");
      expect(await insert("regular", GSTIN, "29")).toBe("23514");
      expect(await insert("regular", GSTIN, null)).toBe("23514");
      expect(await insert("regular", null, "28")).toBe("23514");
      expect(await insert("exempt", null, "27")).toBe("23514");
      expect(await insert("regular", GSTIN, "27")).toBe("OK");
    });
  });

  it("needs company.update: Owner and Admin may; Accountant, Data Entry, Viewer, Auditor and outsiders may not", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s, { registration: "none" });
      const roles = [
        ["Owner", true],
        ["Admin", true],
        ["Accountant", false],
        ["Data Entry", false],
        ["Viewer", false],
        ["Auditor", false],
      ] as const;
      for (const [i, [role, ok]] of roles.entries()) {
        const person = await s.user(role.replace(/\W/g, ""));
        if (role !== "Owner") await s.member(b.company, person.id, role);
        await s.as(role === "Owner" ? b.user.id : person.id, b.company);
        expect(await s.kg(REGISTER, ["regular", GSTIN, "27"]), role).toBe(ok ? "OK" : "kg_forbidden");
        expect(await s.kg(SET_LEDGERS, [b.outCgst, b.outSgst, b.outIgst, b.inCgst, b.inSgst, b.inIgst]), role).toBe(
          ok ? "OK" : "kg_forbidden",
        );
        expect(await s.kg(NEW_RATE, [`R ${role}`, String(i + 1)]), role).toBe(ok ? "OK" : "kg_forbidden");
      }
      const outsider = await s.user("outsider");
      await s.as(outsider.id, b.company);
      expect(await s.kg(REGISTER, ["regular", GSTIN, "27"])).toBe("kg_forbidden");
      await s.as(undefined);
      expect(await s.kg(REGISTER, ["regular", GSTIN, "27"])).not.toBe("OK");
    });
  });
});

describe("the six GST ledgers", () => {
  it("accepts three liability-class output ledgers and three asset-class input ledgers, all different", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s, { gstLedgers: false });
      expect(await s.q("SELECT 1 FROM app.gst_settings")).toHaveLength(0);
      expect(await s.kg(SET_LEDGERS, [b.outCgst, b.outSgst, b.outIgst, b.inCgst, b.inSgst, b.inIgst])).toBe("OK");
      expect(
        await s.one(
          `SELECT output_cgst_ledger_id AS a, output_sgst_ledger_id AS b, output_igst_ledger_id AS c,
                  input_cgst_ledger_id AS d, input_sgst_ledger_id AS e, input_igst_ledger_id AS f FROM app.gst_settings`,
        ),
      ).toEqual({ a: b.outCgst, b: b.outSgst, c: b.outIgst, d: b.inCgst, e: b.inSgst, f: b.inIgst });
      // they can be changed, still one row
      expect(await s.kg(SET_LEDGERS, [b.outSgst, b.outCgst, b.outIgst, b.inSgst, b.inCgst, b.inIgst])).toBe("OK");
      expect(await s.q("SELECT 1 FROM app.gst_settings")).toHaveLength(1);
    });
  });

  it("refuses the wrong class, a repeated ledger, the Inventory ledger, an inactive ledger, another company's, and a missing one", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s, { gstLedgers: false, stock: true });
      const all = [b.outCgst, b.outSgst, b.outIgst, b.inCgst, b.inSgst, b.inIgst];
      const withAt = (i: number, id: string | null) => all.map((x, k) => (k === i ? id : x));
      expect(await s.kg(SET_LEDGERS, withAt(0, b.sales))).toBe("kg_invalid_gst_ledger"); // income, not liability
      expect(await s.kg(SET_LEDGERS, withAt(2, b.inIgst))).toBe("kg_invalid_gst_ledger"); // an input (asset) ledger as an output
      expect(await s.kg(SET_LEDGERS, withAt(3, b.sales))).toBe("kg_invalid_gst_ledger"); // income, not asset
      expect(await s.kg(SET_LEDGERS, withAt(3, b.outCgst))).toBe("kg_invalid_gst_ledger"); // an output (liability) ledger as an input
      expect(await s.kg(SET_LEDGERS, withAt(5, b.inventory))).toBe("kg_invalid_gst_ledger"); // the Inventory ledger carries stock only
      expect(await s.kg(SET_LEDGERS, withAt(1, b.outCgst))).toBe("kg_invalid_gst_ledger"); // the same ledger twice
      expect(await s.kg(SET_LEDGERS, withAt(4, b.inCgst))).toBe("kg_invalid_gst_ledger");
      expect(await s.kg(SET_LEDGERS, withAt(0, null))).toBe("kg_invalid_argument");
      await s.one("SELECT app.set_ledger_active($1,false)", [b.inIgst]);
      expect(await s.kg(SET_LEDGERS, all)).toBe("kg_ledger_inactive");
      await s.one("SELECT app.set_ledger_active($1,true)", [b.inIgst]);
      const other = await gstBooks(s, { gstLedgers: false });
      await s.as(b.user.id, b.company);
      expect(await s.kg(SET_LEDGERS, withAt(0, other.outCgst))).toBe("kg_not_found"); // another company's ledger
      expect(await s.q("SELECT 1 FROM app.gst_settings")).toHaveLength(0); // nothing was written by the refusals
      expect(await s.kg(SET_LEDGERS, all)).toBe("OK");
    });
  });

  it("the table repeats the distinctness rule: two of the six cannot be the same ledger even by direct SQL", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s, { gstLedgers: false });
      await s.admin({ triggers: true });
      expect(
        await s.kg(
          `INSERT INTO app.gst_settings (company_id, output_cgst_ledger_id, output_sgst_ledger_id, output_igst_ledger_id,
                                         input_cgst_ledger_id, input_sgst_ledger_id, input_igst_ledger_id)
           VALUES ($1,$2,$2,$3,$4,$5,$6)`,
          [b.company, b.outCgst, b.outIgst, b.inCgst, b.inSgst, b.inIgst],
        ),
      ).toBe("23514");
    });
  });
});

describe("the tax rates master: entered by the company, nothing seeded, the percentage never changes", () => {
  it("there are no rates until the company enters them", async () => {
    await scenario(async (s) => {
      await gstBooks(s);
      expect(await s.q("SELECT 1 FROM app.tax_rates")).toHaveLength(0);
    });
  });

  it("creates a rate with a name and a percentage of 0 to 100 with at most three decimals", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const id = (await s.one<{ id: string }>(NEW_RATE, ["  GST 18  ", "18"])).id;
      expect(
        await s.one("SELECT name, rate_percent::text AS rate, is_active FROM app.tax_rates WHERE id = $1", [id]),
      ).toEqual({ name: "GST 18", rate: "18.000", is_active: true });
      for (const [name, rate, stored] of [
        ["zero", "0", "0.000"],
        ["full", "100", "100.000"],
        ["tiny", "0.001", "0.001"],
        ["half", "2.5", "2.500"],
        ["three", "99.999", "99.999"],
      ] as const) {
        const rid = (await s.one<{ id: string }>(NEW_RATE, [name, rate])).id;
        expect(await s.one("SELECT rate_percent::text AS r FROM app.tax_rates WHERE id = $1", [rid]), rate).toEqual({
          r: stored,
        });
      }
      expect(b.company).toBeTruthy();
    });
  });

  it("refuses a bad name or percentage with a fixed token", async () => {
    await scenario(async (s) => {
      await gstBooks(s);
      for (const [name, rate] of [
        ["", "5"],
        ["   ", "5"],
        ["x".repeat(41), "5"],
        ["bad\u0007name", "5"],
        ["ok", ""],
        ["ok", "abc"],
        ["ok", "-1"],
        ["ok", "100.001"],
        ["ok", "101"],
        ["ok", "1.2345"],
        ["ok", "1e1"],
        ["ok", ".5"],
        ["ok", "5."],
        ["ok", "1,5"],
        ["ok", null],
      ] as const) {
        expect(await s.kg(NEW_RATE, [name, rate]), `${JSON.stringify(name)} ${JSON.stringify(rate)}`).toBe(
          "kg_invalid_tax_rate",
        );
      }
      expect(await s.kg(NEW_RATE, [null, "5"])).toBe("kg_invalid_tax_rate");
      expect(await s.kg(NEW_RATE, ["x".repeat(40), "5"])).toBe("OK"); // 40 characters is the limit
      expect(await s.q("SELECT 1 FROM app.tax_rates")).toHaveLength(1);
    });
  });

  it("a name is unique ignoring capitals and a percentage is unique: a second one is a conflict", async () => {
    await scenario(async (s) => {
      await gstBooks(s);
      await s.one(NEW_RATE, ["GST 18", "18"]);
      expect(await s.kg(NEW_RATE, ["gst 18", "12"])).toBe("kg_conflict");
      expect(await s.kg(NEW_RATE, ["Other name", "18"])).toBe("kg_conflict");
      expect(await s.kg(NEW_RATE, ["Another", "18.0"])).toBe("kg_conflict"); // the same percentage written differently
      expect(await s.kg(NEW_RATE, ["Another", "18.001"])).toBe("OK");
      // another company may use the same name and percentage
      await gstBooks(s);
      expect(await s.kg(NEW_RATE, ["GST 18", "18"])).toBe("OK");
    });
  });

  it("renames or (de)activates a rate; the percentage is never changed; a conflict or a bad value is refused", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const id = (await s.one<{ id: string }>(NEW_RATE, ["GST 18", "18"])).id;
      const other = (await s.one<{ id: string }>(NEW_RATE, ["GST 5", "5"])).id;
      expect(await s.kg(SET_RATE, [id, "Standard rate", false])).toBe("OK");
      expect(
        await s.one("SELECT name, rate_percent::text AS r, is_active FROM app.tax_rates WHERE id = $1", [id]),
      ).toEqual({
        name: "Standard rate",
        r: "18.000",
        is_active: false,
      });
      expect(await s.kg(SET_RATE, [id, "GST 5", true])).toBe("kg_conflict");
      expect(await s.kg(SET_RATE, [id, "", true])).toBe("kg_invalid_tax_rate");
      expect(await s.kg(SET_RATE, [id, "Fine", null])).toBe("kg_invalid_status");
      expect(await s.kg(SET_RATE, ["00000000-0000-4000-8000-000000000000", "Fine", true])).toBe("kg_not_found");
      // the percentage and the identity are protected by trigger and by column grant, even for the table owner path
      await s.admin({ triggers: true });
      expect(await s.kg("UPDATE app.tax_rates SET rate_percent = 19 WHERE id = $1", [other])).toBe("kg_immutable");
      expect(await s.kg("UPDATE app.tax_rates SET company_id = gen_random_uuid() WHERE id = $1", [other])).toBe(
        "kg_immutable",
      );
      expect(await s.kg("DELETE FROM app.tax_rates WHERE id = $1", [other])).toBe("kg_no_delete");
      await s.q("SET CONSTRAINTS ALL IMMEDIATE"); // a TRUNCATE refuses to run while deferred trigger events are pending
      expect(await s.kg("TRUNCATE app.tax_rates CASCADE")).toBe("kg_no_delete");
      expect(b.company).toBeTruthy();
    });
  });

  it("the technical cap is 100 rates per company", async () => {
    await scenario(async (s) => {
      await gstBooks(s);
      for (let i = 0; i < 100; i += 1) {
        await s.one(NEW_RATE, [`R${i}`, `0.${String(i).padStart(3, "0")}`]);
      }
      expect(await s.kg(NEW_RATE, ["One too many", "50"])).toBe("kg_limit_reached");
      const other = await gstBooks(s);
      expect(other.company).toBeTruthy();
      expect(await s.kg(NEW_RATE, ["Fresh company", "50"])).toBe("OK");
    });
  });

  it("the application role has no direct write access to any GST table (only the functions write)", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const id = (await s.one<{ id: string }>(NEW_RATE, ["GST 18", "18"])).id;
      for (const sql of [
        "INSERT INTO app.tax_rates (company_id, name, rate_percent) VALUES ($1,'x',3)",
        "UPDATE app.tax_rates SET name = 'x'",
        "DELETE FROM app.tax_rates",
        "TRUNCATE app.tax_rates",
        "INSERT INTO app.gst_registration (company_id, registration_type) VALUES ($1,'regular')",
        "UPDATE app.gst_registration SET registration_type = 'unregistered'",
        "DELETE FROM app.gst_registration",
        "UPDATE app.gst_settings SET output_cgst_ledger_id = output_sgst_ledger_id",
        "DELETE FROM app.gst_settings",
        "INSERT INTO app.party_tax_details (company_id, ledger_id) VALUES ($1, gen_random_uuid())",
        "UPDATE app.party_tax_details SET gstin = NULL",
        "INSERT INTO app.invoice_tax_lines (voucher_id, rate_percent, company_id, taxable, cgst, sgst, igst) VALUES (gen_random_uuid(),1,$1,1,0,0,0)",
        "DELETE FROM app.invoice_tax_lines",
        "UPDATE app.invoices SET tax_total = 1",
        "UPDATE app.invoice_lines SET tax_rate_id = NULL",
        "UPDATE app.items SET hsn_sac = '1234'",
      ]) {
        expect(await s.kg(sql, sql.includes("$1") ? [b.company] : []), sql).toBe("42501");
      }
      expect(id).toBeTruthy();
    });
  });
});

describe("a party's optional GSTIN and state, and an item's HSN/SAC code and default rate", () => {
  it("sets, changes and clears the tax details of a customer or supplier ledger", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const read = (id: string) =>
        s.q("SELECT gstin, state_code FROM app.party_tax_details WHERE ledger_id = $1", [id]);
      expect(await read(b.customer)).toEqual([]);
      expect(await s.kg(PARTY, [b.customer, PARTY_GSTIN.toLowerCase(), "29"])).toBe("OK");
      expect(await read(b.customer)).toEqual([{ gstin: PARTY_GSTIN, state_code: "29" }]);
      expect(await s.kg(PARTY, [b.supplier, null, "07"])).toBe("OK"); // a state without a GSTIN is fine
      expect(await read(b.supplier)).toEqual([{ gstin: null, state_code: "07" }]);
      expect(await s.kg(PARTY, [b.customer, "", ""])).toBe("OK"); // cleared: the party is then treated as being in the company's state
      expect(await read(b.customer)).toEqual([{ gstin: null, state_code: null }]);
      expect(await s.q("SELECT 1 FROM app.party_tax_details WHERE company_id = $1", [b.company])).toHaveLength(2);
    });
  });

  it("refuses a malformed GSTIN, a GSTIN without or against its state, an unknown state, a ledger that is not a party, and another company's", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      expect(await s.kg(PARTY, [b.customer, "29AAAAA0000A1Z", "29"])).toBe("kg_invalid_gstin");
      expect(await s.kg(PARTY, [b.customer, PARTY_GSTIN, null])).toBe("kg_invalid_gstin");
      expect(await s.kg(PARTY, [b.customer, PARTY_GSTIN, "27"])).toBe("kg_invalid_gstin");
      expect(await s.kg(PARTY, [b.customer, null, "28"])).toBe("kg_invalid_state");
      expect(await s.kg(PARTY, [b.customer, null, "1"])).toBe("kg_invalid_state");
      expect(await s.kg(PARTY, [b.sales, null, "29"])).toBe("kg_invalid_party"); // an income ledger is not a party
      expect(await s.kg(PARTY, ["00000000-0000-4000-8000-000000000000", null, "29"])).toBe("kg_not_found");
      const other = await gstBooks(s);
      await s.as(b.user.id, b.company);
      expect(await s.kg(PARTY, [other.customer, null, "29"])).toBe("kg_not_found");
      expect(await s.q("SELECT 1 FROM app.party_tax_details")).toHaveLength(0);
    });
  });

  it("sets an item's HSN/SAC code (4, 6 or 8 digits) and default tax rate; refuses anything else", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const item = (await s.one<{ id: string }>("SELECT app.create_item('Widget','W-1','pcs','200.00','100.00') AS id"))
        .id;
      const r18 = (await s.one<{ id: string }>(NEW_RATE, ["GST 18", "18"])).id;
      const read = () => s.one("SELECT hsn_sac, default_tax_rate_id AS rate FROM app.items WHERE id = $1", [item]);
      expect(await read()).toEqual({ hsn_sac: null, rate: null });
      for (const hsn of ["6109", "610910", "61091000"]) {
        expect(await s.kg(ITEM_TAX, [item, hsn, r18]), hsn).toBe("OK");
        expect(await read()).toEqual({ hsn_sac: hsn, rate: r18 });
      }
      for (const hsn of ["123", "12345", "1234567", "123456789", "ABCD", "12 34", "12.34"]) {
        expect(await s.kg(ITEM_TAX, [item, hsn, null]), hsn).toBe("kg_invalid_hsn");
      }
      expect(await read()).toEqual({ hsn_sac: "61091000", rate: r18 }); // refusals changed nothing
      expect(await s.kg(ITEM_TAX, [item, "", null])).toBe("OK"); // cleared
      expect(await read()).toEqual({ hsn_sac: null, rate: null });
      expect(await s.kg(ITEM_TAX, [item, null, "00000000-0000-4000-8000-000000000000"])).toBe("kg_not_found");
      expect(await s.kg(ITEM_TAX, ["00000000-0000-4000-8000-000000000000", null, null])).toBe("kg_not_found");
      // an inactive rate cannot be newly chosen, but an item that already has it may keep it
      await s.one(ITEM_TAX, [item, "6109", r18]);
      await s.one(SET_RATE, [r18, "GST 18", false]);
      expect(await s.kg(ITEM_TAX, [item, "6110", r18])).toBe("OK"); // unchanged rate, new code
      const item2 = (await s.one<{ id: string }>("SELECT app.create_item('Bolt','B-1','kg',NULL,NULL) AS id")).id;
      expect(await s.kg(ITEM_TAX, [item2, "7318", r18])).toBe("kg_tax_rate_inactive");
      // another company's item or rate is not found
      const other = await gstBooks(s);
      const otherRate = (await s.one<{ id: string }>(NEW_RATE, ["GST 12", "12"])).id;
      await s.as(b.user.id, b.company);
      expect(await s.kg(ITEM_TAX, [item, null, otherRate])).toBe("kg_not_found");
      expect(other.company).toBeTruthy();
    });
  });

  it("party and item details need accounts.manage (Owner, Admin, Accountant); rates and registration need company.update", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const item = (await s.one<{ id: string }>("SELECT app.create_item('Widget','W-1','pcs',NULL,NULL) AS id")).id;
      for (const [role, ok] of [
        ["Admin", true],
        ["Accountant", true],
        ["Data Entry", false],
        ["Viewer", false],
        ["Auditor", false],
      ] as const) {
        const person = await s.user(role.replace(/\W/g, ""));
        await s.member(b.company, person.id, role);
        await s.as(person.id, b.company);
        expect(await s.kg(PARTY, [b.customer, null, "29"]), `${role} party`).toBe(ok ? "OK" : "kg_forbidden");
        expect(await s.kg(ITEM_TAX, [item, "6109", null]), `${role} item`).toBe(ok ? "OK" : "kg_forbidden");
      }
    });
  });

  it("who can READ: the rates, the registration, the ledgers and the tax lines need vouchers.view; party details need accounts.view", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      await s.one(NEW_RATE, ["GST 18", "18"]);
      await s.one(PARTY, [b.customer, PARTY_GSTIN, "29"]);
      const readers = [
        ["viewer", await s.customRole(b.company, "Voucher reader", ["company.view", "vouchers.view"]), [1, 1, 1, 0]],
        ["accounts", await s.customRole(b.company, "Account reader", ["company.view", "accounts.view"]), [0, 0, 0, 1]],
        ["neither", await s.customRole(b.company, "Neither", ["company.view"]), [0, 0, 0, 0]],
      ] as const;
      for (const [label, role, expected] of readers) {
        const person = await s.user(label);
        await s.member(b.company, person.id, role);
        await s.as(person.id, b.company);
        const counts = [
          (await s.q("SELECT 1 FROM app.tax_rates")).length,
          (await s.q("SELECT 1 FROM app.gst_registration")).length,
          (await s.q("SELECT 1 FROM app.gst_settings")).length,
          (await s.q("SELECT 1 FROM app.party_tax_details")).length,
        ];
        expect(counts, label).toEqual([...expected]);
      }
    });
  });

  it("one company never sees another company's rates, registration, GST ledgers or party details", async () => {
    await scenario(async (s) => {
      const a = await gstBooks(s);
      await s.one(NEW_RATE, ["GST 18", "18"]);
      await s.one(PARTY, [a.customer, PARTY_GSTIN, "29"]);
      const c = await gstBooks(s, { registration: "none", gstLedgers: false });
      for (const table of ["tax_rates", "gst_registration", "gst_settings", "party_tax_details"]) {
        expect(await s.q(`SELECT 1 FROM app.${table}`), `${table} as company C`).toHaveLength(0);
      }
      await s.as(a.user.id, a.company);
      expect(await s.q("SELECT 1 FROM app.tax_rates")).toHaveLength(1);
      expect(c.company).not.toBe(a.company);
    });
  });
});
