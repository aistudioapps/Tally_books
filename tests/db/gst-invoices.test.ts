/**
 * GST on invoices and bills: the engine (Phase 4, D-065; docs/features/4-gst.md). Real PostgreSQL, no mocks.
 * NOT CA-verified: this proves the database does what the brief's rules say, never that those rules are right for a particular
 * business. The worked examples are the shared table tests/support/gst-cases.ts (the TypeScript tests use the same rows).
 *   - CGST + SGST (each at half the rate) inside the company's state, IGST (full rate) elsewhere;
 *   - `invoice_total_only`: tax once per rate on the summed taxable value; `per_tax_line`: tax on each line, then added up;
 *     each tax amount rounded half up to the paisa, only the final total rounded to the whole rupee (.50 up);
 *   - sales: Dr party, Cr lines, Cr output GST; purchases: Dr lines, Dr input GST, Cr party; no input-credit rules;
 *   - reversal mirrors, replacement copies, posted tax lines are immutable, untaxed invoices are exactly as before.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { computeGst, Money, roundInvoiceTotal, type TaxRounding } from "../../src/lib/money";
import { GST_INVOICE_CASES, type GstInvoiceCase } from "../support/gst-cases";
import { scenario, type Scenario } from "./support/db";
import {
  balanced,
  gstBooks,
  GSTIN,
  header,
  ITEM_TAX,
  PARTY,
  PARTY_GSTIN,
  POLICY,
  POST,
  postings,
  rateId,
  rateOrder,
  REPLACE,
  REVERSE,
  save,
  SAVE,
  SET_RATE,
  taxedLines,
  taxRows,
  trySave,
  type GstBooks,
} from "./support/gst-books";

const ZEROS = "00000000-0000-4000-8000-000000000000";

/** The postings an invoice of this case must have, in order: party, lines, tax (CGST, SGST, IGST), round-off. */
function expectedPostings(
  b: GstBooks,
  kind: "sales" | "purchase",
  c: GstInvoiceCase,
): [string, string, string, string][] {
  const sales = kind === "sales";
  const out: [string, string, string, string][] = [];
  const side = (amount: string, debitWhenSales: boolean) =>
    (sales === debitWhenSales ? [amount, "0.00"] : ["0.00", amount]) as [string, string];
  out.push([sales ? b.customer : b.supplier, ...side(c.total, true), "normal"]);
  out.push([sales ? b.sales : b.purchases, ...side(c.subtotal, false), "normal"]);
  const ledgers = sales ? [b.outCgst, b.outSgst, b.outIgst] : [b.inCgst, b.inSgst, b.inIgst];
  [c.cgst, c.sgst, c.igst].forEach((amount, i) => {
    if (amount !== "0.00") out.push([ledgers[i]!, ...side(amount, false), "tax"]);
  });
  if (c.roundOff !== "0.00") {
    const up = !c.roundOff.startsWith("-");
    const abs = c.roundOff.replace("-", "");
    // a positive round-off is a credit on sales and a debit on purchases; a negative one the other way round
    out.push([b.roundOff, ...side(abs, !up), "normal"]);
  }
  return out;
}

async function setParty(s: Scenario, b: GstBooks, kind: "sales" | "purchase", state: string | null) {
  const party = kind === "sales" ? b.customer : b.supplier;
  await s.one(PARTY, [party, state === null ? null : `${state}AAAAA0000A1Z5`, state]);
}

describe("the worked examples (shared with the TypeScript tests): both tax-rounding options, both kinds of invoice", () => {
  const runs = GST_INVOICE_CASES.flatMap((c) =>
    (["sales", "purchase"] as const).map((kind) => [kind, c.name, c] as const),
  );
  it.each(runs)("%s: %s", async (kind, _name, c) => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      await s.one(POLICY, [b.company, "tax_rounding", c.rounding]);
      if (c.interstate) await s.one(PARTY, [kind === "sales" ? b.customer : b.supplier, PARTY_GSTIN, "29"]);
      const lines = await taxedLines(
        s,
        b,
        kind,
        c.lines.map((l) => ({ amount: l.amount, rate: l.rate })),
      );
      const id = await save(s, b, lines, { kind });
      expect(await header(s, id)).toEqual({
        subtotal: c.subtotal,
        tax_total: c.tax,
        round_off: c.roundOff,
        total: c.total,
        gst_taxed: true,
        place_of_supply: c.interstate ? "29" : "27",
        company_gstin: GSTIN,
        company_state: "27",
        party_gstin: c.interstate ? PARTY_GSTIN : null,
        party_state: c.interstate ? "29" : null,
        tax_rounding: c.rounding,
      });
      expect(await taxRows(s, id)).toEqual(rateOrder(c.rows));
      expect(await postings(s, id)).toEqual(expectedPostings(b, kind, c));
      expect(await balanced(s, id)).toBe(true);
      // the line's own tax is kept only under the per-line option, and adds up to the tax of the invoice
      const own = await s.q<{ cgst: string | null; sgst: string | null; igst: string | null; rate: string | null }>(
        "SELECT cgst::text AS cgst, sgst::text AS sgst, igst::text AS igst, tax_rate_percent::text AS rate FROM app.invoice_lines WHERE voucher_id = $1 ORDER BY line_no",
        [id],
      );
      if (c.rounding === "per_tax_line") {
        expect(own.every((l) => (l.rate === null) === (l.cgst === null))).toBe(true);
        const sum = Money.sum(
          own.flatMap((l) =>
            l.cgst === null ? [] : [Money.parse(l.cgst), Money.parse(l.sgst!), Money.parse(l.igst!)],
          ),
        );
        expect(sum.toString()).toBe(c.tax);
      } else {
        expect(own.every((l) => l.cgst === null && l.sgst === null && l.igst === null)).toBe(true);
      }
      // the voucher lines carry the tax lines flagged `tax`, in the numbering after the line postings
      const kinds = await s.q<{ line_no: number; line_kind: string }>(
        "SELECT line_no, line_kind FROM app.voucher_lines WHERE voucher_id = $1 ORDER BY line_no",
        [id],
      );
      expect(kinds.map((k) => k.line_no)).toEqual(kinds.map((_, i) => i + 1));
      // posting: the books of the GST ledgers equal the tax of the invoice
      await s.one(POST, [id]);
      const nets = await s.q<{ ledger_id: string; debit: string; credit: string }>(
        "SELECT l.ledger_id, sum(l.debit)::text AS debit, sum(l.credit)::text AS credit FROM app.voucher_lines l WHERE l.voucher_id = $1 GROUP BY l.ledger_id",
        [id],
      );
      const of = (ledger: string) => nets.find((n) => n.ledger_id === ledger);
      const [l1, l2, l3] = kind === "sales" ? [b.outCgst, b.outSgst, b.outIgst] : [b.inCgst, b.inSgst, b.inIgst];
      for (const [ledger, amount] of [
        [l1, c.cgst],
        [l2, c.sgst],
        [l3, c.igst],
      ] as const) {
        const row = of(ledger!);
        if (amount === "0.00") expect(row).toBeUndefined();
        else expect(kind === "sales" ? row!.credit : row!.debit).toBe(amount);
      }
    });
  });
});

describe("only a regular company with a GSTIN, that has chosen its GST ledgers, can charge tax", () => {
  it.each([
    ["no registration recorded", "none"],
    ["unregistered", "unregistered"],
    ["composition", "composition"],
    ["regular but without a GSTIN", "regular-no-gstin"],
  ] as const)(
    "%s: a line with a rate is refused, and the same invoice without one is the plain invoice",
    async (_label, registration) => {
      await scenario(async (s) => {
        const b = await gstBooks(s, { registration });
        const taxed = await taxedLines(s, b, "sales", [{ amount: "100.00", rate: "18" }]);
        expect(await trySave(s, b, taxed)).toBe("kg_gst_not_registered");
        expect(await trySave(s, b, taxed, { kind: "purchase" })).toBe("kg_gst_not_registered");
        expect(await s.q("SELECT 1 FROM app.vouchers")).toHaveLength(0); // nothing was written by the refusals
        const plain = await taxedLines(s, b, "sales", [{ amount: "100.00", rate: null }]);
        const id = await save(s, b, plain);
        expect(await header(s, id)).toMatchObject({ gst_taxed: false, tax_total: "0.00", total: "100.00" });
      });
    },
  );

  it("a taxed invoice needs the six GST ledgers: refused with a fixed token until they are chosen; plain invoices are not affected", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s, { gstLedgers: false });
      const taxed = await taxedLines(s, b, "sales", [{ amount: "100.00", rate: "18" }]);
      expect(await trySave(s, b, taxed)).toBe("kg_gst_ledgers_required");
      expect(await trySave(s, b, taxed, { kind: "purchase" })).toBe("kg_gst_ledgers_required");
      const plain = await taxedLines(s, b, "sales", [{ amount: "100.00", rate: null }]);
      expect(await trySave(s, b, plain)).toBe("OK");
      await s.one("SELECT app.set_gst_ledgers($1,$2,$3,$4,$5,$6)", [
        b.outCgst,
        b.outSgst,
        b.outIgst,
        b.inCgst,
        b.inSgst,
        b.inIgst,
      ]);
      expect(await trySave(s, b, taxed)).toBe("OK");
    });
  });

  it("refuses an inactive or foreign tax rate, a malformed rate id, a bad place of supply and a bad HSN/SAC code", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const r18 = await rateId(s, b, "18");
      const lines = await taxedLines(s, b, "sales", [{ amount: "100.00", rate: "18" }]);
      await s.one(SET_RATE, [r18, "GST 18", false]);
      expect(await trySave(s, b, lines)).toBe("kg_tax_rate_inactive");
      await s.one(SET_RATE, [r18, "GST 18", true]);
      expect(await trySave(s, b, lines)).toBe("OK");
      const withRate = (v: unknown) => [{ ...lines[0]!, tax_rate_id: v }];
      expect(await trySave(s, b, withRate(ZEROS))).toBe("kg_not_found");
      expect(await trySave(s, b, withRate("not-a-uuid"))).toBe("kg_invalid_invoice_lines");
      expect(await trySave(s, b, withRate(18))).toBe("kg_invalid_invoice_lines");
      expect(await trySave(s, b, withRate(null))).toBe("OK"); // an explicit null is an untaxed line
      const other = await gstBooks(s);
      const foreign = await rateId(s, other, "12");
      await s.as(b.user.id, b.company);
      expect(await trySave(s, b, withRate(foreign))).toBe("kg_not_found");
      for (const place of ["28", "00", "7", "2", "27x", "AB", " "]) {
        expect(await trySave(s, b, lines, { place }), `place ${JSON.stringify(place)}`).toBe(
          place === " " ? "OK" : "kg_invalid_state",
        );
      }
      for (const hsn of ["123", "12345", "ABCD", "12 34"]) {
        expect(await trySave(s, b, [{ ...lines[0]!, hsn_sac: hsn }]), hsn).toBe("kg_invalid_hsn");
      }
      expect(await trySave(s, b, [{ ...lines[0]!, hsn_sac: 1234 }])).toBe("kg_invalid_hsn");
      for (const hsn of ["1234", "123456", "12345678", "", null]) {
        expect(await trySave(s, b, [{ ...lines[0]!, hsn_sac: hsn }]), String(hsn)).toBe("OK");
      }
    });
  });

  it("only the GST ledgers that receive a posting have to be active: an inactive IGST ledger does not stop an intra-state invoice", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const lines = await taxedLines(s, b, "sales", [{ amount: "100.00", rate: "18" }]);
      await s.one("SELECT app.set_ledger_active($1,false)", [b.outIgst]);
      expect(await trySave(s, b, lines)).toBe("OK"); // CGST + SGST
      await setParty(s, b, "sales", "29");
      expect(await trySave(s, b, lines)).toBe("kg_ledger_inactive"); // IGST needed
      await s.one("SELECT app.set_ledger_active($1,true)", [b.outIgst]);
      expect(await trySave(s, b, lines)).toBe("OK");
    });
  });

  it("a GST ledger deactivated after the draft was saved stops posting, and the failed post burns no number", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const id = await save(s, b, await taxedLines(s, b, "sales", [{ amount: "100.00", rate: "18" }]));
      await s.one("SELECT app.set_ledger_active($1,false)", [b.outSgst]);
      expect(await s.kg(POST, [id])).toBe("kg_ledger_inactive");
      await s.one("SELECT app.set_ledger_active($1,true)", [b.outSgst]);
      expect((await s.one<{ n: string }>(POST, [id])).n).toBe("1"); // the first number: nothing was burned
    });
  });

  it("a total that needs a round-off still needs the Round Off ledger, tax or not", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s, { roundOffLedger: false });
      // 100.00 at 18% = 118.00 (whole): fine without a Round Off ledger; 66.66 at 18% = 78.66: needs one
      expect(await trySave(s, b, await taxedLines(s, b, "sales", [{ amount: "100.00", rate: "18" }]))).toBe("OK");
      expect(await trySave(s, b, await taxedLines(s, b, "sales", [{ amount: "66.66", rate: "18" }]))).toBe(
        "kg_round_off_ledger_required",
      );
    });
  });

  it("a refused save writes nothing: an existing taxed draft is exactly as it was", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const id = await save(s, b, await taxedLines(s, b, "sales", [{ amount: "100.00", rate: "18" }]));
      const before = { h: await header(s, id), t: await taxRows(s, id), p: await postings(s, id) };
      const bad = await taxedLines(s, b, "sales", [{ amount: "100.00", rate: "18", hsn: "12" }]);
      expect(await trySave(s, b, bad, { id })).toBe("kg_invalid_hsn");
      expect({ h: await header(s, id), t: await taxRows(s, id), p: await postings(s, id) }).toEqual(before);
    });
  });
});

describe("the place of supply and the choice of CGST + SGST or IGST", () => {
  it("defaults to the party's state, else the company's; a state chosen on the invoice wins", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const lines = await taxedLines(s, b, "sales", [{ amount: "100.00", rate: "18" }]);
      const taxOf = async (id: string) => (await taxRows(s, id))[0]!;
      // no party details at all: the company's state, CGST + SGST
      let id = await save(s, b, lines);
      expect(await header(s, id)).toMatchObject({ place_of_supply: "27", party_state: null, party_gstin: null });
      expect((await taxOf(id)).slice(2)).toEqual(["9.00", "9.00", "0.00"]);
      // a party in the same state: still CGST + SGST
      await setParty(s, b, "sales", "27");
      id = await save(s, b, lines);
      expect(await header(s, id)).toMatchObject({
        place_of_supply: "27",
        party_state: "27",
        party_gstin: "27AAAAA0000A1Z5",
      });
      expect((await taxOf(id)).slice(2)).toEqual(["9.00", "9.00", "0.00"]);
      // a party in another state: IGST
      await setParty(s, b, "sales", "29");
      id = await save(s, b, lines);
      expect(await header(s, id)).toMatchObject({ place_of_supply: "29", party_state: "29" });
      expect((await taxOf(id)).slice(2)).toEqual(["0.00", "0.00", "18.00"]);
      // a state chosen on the invoice wins over the party's, in both directions; the party's own details are still recorded
      id = await save(s, b, lines, { place: "27" });
      expect(await header(s, id)).toMatchObject({ place_of_supply: "27", party_state: "29" });
      expect((await taxOf(id)).slice(2)).toEqual(["9.00", "9.00", "0.00"]);
      id = await save(s, b, lines, { place: "07" });
      expect(await header(s, id)).toMatchObject({ place_of_supply: "07", party_state: "29" });
      expect((await taxOf(id)).slice(2)).toEqual(["0.00", "0.00", "18.00"]);
      // 97 and 99 are codes like any other: not the company's state, so IGST (no export or SEZ rule is built)
      id = await save(s, b, lines, { place: "99" });
      expect((await taxOf(id)).slice(2)).toEqual(["0.00", "0.00", "18.00"]);
    });
  });

  it("the company's own state comes from its registration: a company registered in another state works the same way", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s, { registration: "none" });
      await s.one("SELECT app.set_gst_registration('regular','29AAAAA0000A1Z5','29')");
      const lines = await taxedLines(s, b, "sales", [{ amount: "100.00", rate: "18" }]);
      const id = await save(s, b, lines);
      expect(await header(s, id)).toMatchObject({
        company_state: "29",
        company_gstin: "29AAAAA0000A1Z5",
        place_of_supply: "29",
      });
      expect((await taxRows(s, id))[0]!.slice(2)).toEqual(["9.00", "9.00", "0.00"]);
      expect((await taxRows(s, await save(s, b, lines, { place: "27" })))[0]!.slice(2)).toEqual([
        "0.00",
        "0.00",
        "18.00",
      ]);
    });
  });
});

describe("HSN/SAC codes and the item's default rate", () => {
  it("the line takes the given code, else the item's, copied at save: a later change to the item never alters the invoice", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s, { stock: true });
      const item = (await s.one<{ id: string }>("SELECT app.create_item('Widget','W-1','pcs','200.00','100.00') AS id"))
        .id;
      const r18 = await rateId(s, b, "18");
      await s.one(ITEM_TAX, [item, "6109", r18]);
      const lineHsn = async (id: string) =>
        (
          await s.q<{ hsn_sac: string | null; rate: string | null }>(
            "SELECT hsn_sac, tax_rate_percent::text AS rate FROM app.invoice_lines WHERE voucher_id = $1 ORDER BY line_no",
            [id],
          )
        ).map((r) => [r.hsn_sac, r.rate]);
      // the item's code is copied; the given one wins; a line without an item and without a code has none
      const lines = [
        {
          description: "From the item",
          quantity: "1",
          rate: "10.00",
          ledger_id: b.sales,
          item_id: item,
          tax_rate_id: r18,
        },
        {
          description: "Given",
          quantity: "1",
          rate: "10.00",
          ledger_id: b.sales,
          item_id: item,
          hsn_sac: "998313",
          tax_rate_id: r18,
        },
        { description: "None", quantity: "1", rate: "10.00", ledger_id: b.sales },
        { description: "Cleared", quantity: "1", rate: "10.00", ledger_id: b.sales, hsn_sac: "", tax_rate_id: r18 },
      ];
      const id = await save(s, b, lines);
      expect(await lineHsn(id)).toEqual([
        ["6109", "18.000"],
        ["998313", "18.000"],
        [null, null],
        [null, "18.000"],
      ]);
      await s.one(ITEM_TAX, [item, "7318", null]);
      expect(await lineHsn(id)).toEqual([
        ["6109", "18.000"],
        ["998313", "18.000"],
        [null, null],
        [null, "18.000"],
      ]);
      // the item's DEFAULT RATE is only a suggestion for the form: the database never applies it to a line without a rate
      await s.one(ITEM_TAX, [item, "7318", r18]);
      const plain = await save(s, b, [
        { description: "No rate", quantity: "1", rate: "10.00", ledger_id: b.sales, item_id: item },
      ]);
      expect(await header(s, plain)).toMatchObject({ gst_taxed: false, tax_total: "0.00" });
      expect(await lineHsn(plain)).toEqual([["7318", null]]);
    });
  });

  it("a code on a line of an invoice that is not taxed is allowed (it is only a label), and so is any mix of taxed and untaxed lines", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s, { registration: "unregistered" });
      const id = await save(s, b, [
        { description: "Service", quantity: "1", rate: "100.00", ledger_id: b.sales, hsn_sac: "9983" },
      ]);
      expect(await header(s, id)).toMatchObject({ gst_taxed: false });
      expect(await s.one("SELECT hsn_sac FROM app.invoice_lines WHERE voucher_id = $1", [id])).toEqual({
        hsn_sac: "9983",
      });
    });
  });
});

describe("an invoice without tax is exactly what it was before GST existed", () => {
  it("a company that is registered and has GST ledgers, and one with no GST at all, produce the same header, lines and postings for an invoice without a rate", async () => {
    await scenario(async (s) => {
      const a = await gstBooks(s);
      const plain = (b: GstBooks, kind: "sales" | "purchase") => [
        { description: "Widget", quantity: "3", rate: "33.33", ledger_id: kind === "sales" ? b.sales : b.purchases },
        { description: "Service", quantity: "1", rate: "100.00", ledger_id: kind === "sales" ? b.sales : b.purchases },
      ];
      const shape = async (b: GstBooks, kind: "sales" | "purchase") => {
        const id = await save(s, b, plain(b, kind), { kind });
        const names = new Map<string, string>([
          [b.customer, "party"],
          [b.supplier, "party"],
          [b.sales, "income"],
          [b.purchases, "expense"],
          [b.roundOff, "round-off"],
        ]);
        return {
          header: await header(s, id),
          taxLines: await taxRows(s, id),
          lines: await s.q(
            "SELECT line_no, description, quantity::text AS q, rate::text AS r, amount::text AS a, tax_rate_id, tax_rate_percent, hsn_sac, cgst, sgst, igst FROM app.invoice_lines WHERE voucher_id = $1 ORDER BY line_no",
            [id],
          ),
          postings: (
            await s.q<{
              line_no: number;
              ledger_id: string;
              debit: string;
              credit: string;
              line_kind: string;
              narration: string | null;
            }>(
              "SELECT line_no, ledger_id, debit::text AS debit, credit::text AS credit, line_kind, narration FROM app.voucher_lines WHERE voucher_id = $1 ORDER BY line_no",
              [id],
            )
          ).map((p) => ({ ...p, ledger_id: names.get(p.ledger_id) })),
        };
      };
      const aSales = await shape(a, "sales");
      const aPurchase = await shape(a, "purchase");
      const c = await gstBooks(s, { registration: "none", gstLedgers: false });
      const cSales = await shape(c, "sales");
      const cPurchase = await shape(c, "purchase");
      expect(aSales).toEqual(cSales);
      expect(aPurchase).toEqual(cPurchase);
      // and it is the plain invoice: no snapshot, no tax, numbering 1, 2, 3, every posting a plain `normal` line
      expect(aSales.header).toEqual({
        subtotal: "199.99",
        tax_total: "0.00",
        round_off: "0.01",
        total: "200.00",
        gst_taxed: false,
        place_of_supply: null,
        company_gstin: null,
        company_state: null,
        party_gstin: null,
        party_state: null,
        tax_rounding: null,
      });
      expect(aSales.taxLines).toEqual([]);
      expect(aSales.postings.map((p) => [p.line_no, p.ledger_id, p.debit, p.credit, p.line_kind, p.narration])).toEqual(
        [
          [1, "party", "200.00", "0.00", "normal", null],
          [2, "income", "0.00", "199.99", "normal", null],
          [3, "round-off", "0.00", "0.01", "normal", null],
        ],
      );
      expect(aPurchase.postings.map((p) => [p.line_no, p.ledger_id, p.debit, p.credit])).toEqual([
        [1, "party", "0.00", "200.00"],
        [2, "expense", "199.99", "0.00"],
        [3, "round-off", "0.01", "0.00"],
      ]);
    });
  });

  it("a taxed invoice whose lines all have no rate stored nothing of GST even when the company is registered", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const id = await save(
        s,
        b,
        await taxedLines(s, b, "sales", [
          { amount: "100.00", rate: null },
          { amount: "50.00", rate: null },
        ]),
      );
      expect(await header(s, id)).toMatchObject({
        gst_taxed: false,
        tax_total: "0.00",
        total: "150.00",
        place_of_supply: null,
        tax_rounding: null,
      });
      expect(await taxRows(s, id)).toEqual([]);
      expect((await postings(s, id)).map((p) => p[3])).toEqual(["normal", "normal"]);
    });
  });
});

describe("the tax_rounding option is read when the draft is saved and kept on the invoice", () => {
  it("changing the company option later does not change a saved draft; saving it again uses the new option", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      await setParty(s, b, "sales", "29");
      const lines = await taxedLines(s, b, "sales", [
        { amount: "10.10", rate: "5" },
        { amount: "10.10", rate: "5" },
      ]);
      const id = await save(s, b, lines);
      expect(await header(s, id)).toMatchObject({ tax_rounding: "invoice_total_only", tax_total: "1.01" });
      await s.one(POLICY, [b.company, "tax_rounding", "per_tax_line"]);
      expect(await header(s, id)).toMatchObject({ tax_rounding: "invoice_total_only", tax_total: "1.01" }); // unchanged
      await save(s, b, lines, { id });
      expect(await header(s, id)).toMatchObject({
        tax_rounding: "per_tax_line",
        tax_total: "1.02",
        total: "21.00",
        round_off: "-0.22",
      });
      expect(await taxRows(s, id)).toEqual([["5.000", "20.20", "0.00", "0.00", "1.02"]]);
      expect(await balanced(s, id)).toBe(true);
    });
  });

  it("saving a draft again replaces the tax lines and the tax postings completely (no leftovers), also when the tax goes away", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const id = await save(
        s,
        b,
        await taxedLines(s, b, "sales", [
          { amount: "100.00", rate: "5" },
          { amount: "200.00", rate: "18" },
        ]),
      );
      expect(await taxRows(s, id)).toHaveLength(2);
      await save(s, b, await taxedLines(s, b, "sales", [{ amount: "100.00", rate: "5" }]), { id });
      expect(await taxRows(s, id)).toEqual([["5.000", "100.00", "2.50", "2.50", "0.00"]]);
      expect((await postings(s, id)).filter((p) => p[3] === "tax")).toHaveLength(2);
      await save(s, b, await taxedLines(s, b, "sales", [{ amount: "100.00", rate: null }]), { id });
      expect(await taxRows(s, id)).toEqual([]);
      expect(await header(s, id)).toMatchObject({
        gst_taxed: false,
        tax_total: "0.00",
        place_of_supply: null,
        company_gstin: null,
      });
      expect((await postings(s, id)).map((p) => p[3])).toEqual(["normal", "normal"]);
      expect(await balanced(s, id)).toBe(true);
    });
  });

  it("a deactivated rate does not stop an already saved draft from being posted (the rate is copied onto the line)", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const id = await save(s, b, await taxedLines(s, b, "sales", [{ amount: "100.00", rate: "18" }]));
      await s.one(SET_RATE, [await rateId(s, b, "18"), "GST 18", false]);
      expect((await s.one<{ n: string }>(POST, [id])).n).toBe("1");
      expect(
        await s.one("SELECT tax_rate_percent::text AS r FROM app.invoice_lines WHERE voucher_id = $1", [id]),
      ).toEqual({ r: "18.000" });
    });
  });
});

describe("posting, reversal and replacement carry the tax exactly", () => {
  it("a reversal mirrors every posting, tax lines included, and the books of every ledger net to zero; the original is untouched", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      await setParty(s, b, "sales", "29");
      for (const kind of ["sales", "purchase"] as const) {
        if (kind === "purchase") await setParty(s, b, "purchase", "29");
        const original = await save(
          s,
          b,
          await taxedLines(s, b, kind, [
            { amount: "100.00", rate: "5" },
            { amount: "33.33", rate: "18" },
            { amount: "7.00", rate: null },
          ]),
          { kind },
        );
        const before = await postings(s, original);
        await s.one(POST, [original]);
        const reversal = (await s.one<{ id: string }>(REVERSE, [original, "wrong customer", "2026-06-20"])).id;
        const mirrored = (await postings(s, reversal)).map(([ledger, debit, credit, k]) => [ledger, credit, debit, k]);
        expect(mirrored).toEqual(before);
        expect((await postings(s, reversal)).filter((p) => p[3] === "tax").length).toBeGreaterThan(0);
        expect(await postings(s, original)).toEqual(before);
        expect(await s.q("SELECT 1 FROM app.invoices WHERE voucher_id = $1", [reversal])).toHaveLength(0);
        expect(await s.q("SELECT 1 FROM app.invoice_tax_lines WHERE voucher_id = $1", [reversal])).toHaveLength(0); // no rows are written by a reversal
      }
      const net = await s.q<{ ledger_id: string; net: string }>(
        "SELECT l.ledger_id, sum(l.debit - l.credit)::text AS net FROM app.voucher_lines l JOIN app.vouchers v ON v.id = l.voucher_id WHERE v.status = 'posted' AND v.company_id = $1 GROUP BY l.ledger_id",
        [b.company],
      );
      expect(net.length).toBeGreaterThan(5);
      expect(net.every((n) => n.net === "0.00")).toBe(true);
    });
  });

  it("a replacement copies the whole taxed invoice (header snapshot, lines, tax lines, postings), is editable, and posts again", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      await s.one(POLICY, [b.company, "tax_rounding", "per_tax_line"]);
      await setParty(s, b, "sales", "29");
      const original = await save(
        s,
        b,
        await taxedLines(s, b, "sales", [
          { amount: "10.10", rate: "5", hsn: "6109" },
          { amount: "10.10", rate: "5" },
          { amount: "50.00", rate: null },
        ]),
      );
      await s.one(POST, [original]);
      await s.one(REVERSE, [original, "fix it", "2026-06-20"]);
      // the company's option changes between the two: the replacement still carries what the original carried
      await s.one(POLICY, [b.company, "tax_rounding", "invoice_total_only"]);
      const replacement = (await s.one<{ id: string }>(REPLACE, [original])).id;
      expect(await header(s, replacement)).toEqual(await header(s, original));
      expect(await taxRows(s, replacement)).toEqual(await taxRows(s, original));
      expect(await postings(s, replacement)).toEqual(await postings(s, original));
      const lineRows = (id: string) =>
        s.q(
          "SELECT line_no, description, amount::text AS amount, tax_rate_id, tax_rate_percent::text AS pct, hsn_sac, cgst::text AS cgst, sgst::text AS sgst, igst::text AS igst FROM app.invoice_lines WHERE voucher_id = $1 ORDER BY line_no",
          [id],
        );
      expect(await lineRows(replacement)).toEqual(await lineRows(original));
      expect(await balanced(s, replacement)).toBe(true);
      // editing the replacement uses the company's CURRENT option (it is saved again), posting needs nothing else
      await save(
        s,
        b,
        await taxedLines(s, b, "sales", [
          { amount: "10.10", rate: "5" },
          { amount: "10.10", rate: "5" },
          { amount: "50.00", rate: null },
        ]),
        { id: replacement },
      );
      expect(await header(s, replacement)).toMatchObject({ tax_rounding: "invoice_total_only", tax_total: "1.01" });
      await s.one(POST, [replacement]);
      expect(await header(s, original)).toMatchObject({ tax_rounding: "per_tax_line", tax_total: "1.02" }); // the original is never touched
      expect(await s.kg(REPLACE, [original])).toBe("kg_replacement_exists");
    });
  });

  it("a replacement posted without editing still balances (the tax postings are copied, not regenerated); a purchase bill likewise", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      for (const kind of ["sales", "purchase"] as const) {
        const original = await save(s, b, await taxedLines(s, b, kind, [{ amount: "199.99", rate: "12" }]), { kind });
        await s.one(POST, [original]);
        await s.one(REVERSE, [original, "again", "2026-06-20"]);
        const replacement = (await s.one<{ id: string }>(REPLACE, [original])).id;
        expect(await s.kg(POST, [replacement])).toBe("OK");
        expect(await balanced(s, replacement)).toBe(true);
        expect(await s.one("SELECT voucher_type, status FROM app.vouchers WHERE id = $1", [replacement])).toEqual({
          voucher_type: kind,
          status: "posted",
        });
      }
    });
  });
});

describe("items: tax and stock together", () => {
  it("a purchase of an item with input tax and a sale with output tax: the stock cost pair is unaffected, the stock value equals the Inventory ledger", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s, { stock: true });
      const item = (await s.one<{ id: string }>("SELECT app.create_item('Widget','W-1','pcs','200.00','100.00') AS id"))
        .id;
      const r18 = await rateId(s, b, "18");
      // purchase: 10 x 100.00 = 1000.00 at 18%: Dr Inventory 1000.00, Dr input CGST 90.00, Dr input SGST 90.00, Cr supplier 1180.00
      const purchase = await save(
        s,
        b,
        [{ description: "Widgets", quantity: "10", rate: "100.00", item_id: item, tax_rate_id: r18 }],
        { kind: "purchase", date: "2026-06-10" },
      );
      expect(await postings(s, purchase)).toEqual([
        [b.supplier, "0.00", "1180.00", "normal"],
        [b.inventory, "1000.00", "0.00", "normal"],
        [b.inCgst, "90.00", "0.00", "tax"],
        [b.inSgst, "90.00", "0.00", "tax"],
      ]);
      await s.one(POST, [purchase]);
      // sale: 4 x 200.00 = 800.00 at 18%: Dr customer 944.00, Cr sales 800.00, Cr output CGST 72.00, Cr output SGST 72.00,
      // and the stock cost pair appended at posting: Dr COGS 400.00, Cr Inventory 400.00
      const sale = await save(
        s,
        b,
        [
          {
            description: "Widgets",
            quantity: "4",
            rate: "200.00",
            item_id: item,
            ledger_id: b.sales,
            tax_rate_id: r18,
          },
        ],
        { date: "2026-06-12" },
      );
      await s.one(POST, [sale]);
      expect(await postings(s, sale)).toEqual([
        [b.customer, "944.00", "0.00", "normal"],
        [b.sales, "0.00", "800.00", "normal"],
        [b.outCgst, "0.00", "72.00", "tax"],
        [b.outSgst, "0.00", "72.00", "tax"],
        [b.cogs, "400.00", "0.00", "stock_cost"],
        [b.inventory, "0.00", "400.00", "stock_cost"],
      ]);
      expect(await balanced(s, sale)).toBe(true);
      const inventory = await s.one<{ net: string }>(
        "SELECT sum(l.debit - l.credit)::text AS net FROM app.voucher_lines l JOIN app.vouchers v ON v.id = l.voucher_id WHERE v.status = 'posted' AND l.ledger_id = $1",
        [b.inventory],
      );
      const stock = await s.one<{ value: string }>(
        'SELECT "value"::text AS value FROM app.stock_positions WHERE item_id = $1',
        [item],
      );
      expect(inventory.net).toBe("600.00");
      expect(stock.value).toBe("600.00"); // tax never enters the stock
      // reversing the sale mirrors the tax lines and the cost pair alike; replacing it copies the tax but not the cost pair
      const reversal = (await s.one<{ id: string }>(REVERSE, [sale, "returned", "2026-06-20"])).id;
      expect((await postings(s, reversal)).map((p) => p[3])).toEqual([
        "normal",
        "normal",
        "tax",
        "tax",
        "stock_cost",
        "stock_cost",
      ]);
      const replacement = (await s.one<{ id: string }>(REPLACE, [sale])).id;
      expect((await postings(s, replacement)).map((p) => p[3])).toEqual(["normal", "normal", "tax", "tax"]);
      await s.one(POST, [replacement]);
      expect(await balanced(s, replacement)).toBe(true);
      expect((await postings(s, replacement)).map((p) => p[3])).toEqual([
        "normal",
        "normal",
        "tax",
        "tax",
        "stock_cost",
        "stock_cost",
      ]);
    });
  });

  it("the GST ledgers can never be the Inventory ledger, and the Inventory ledger can never be chosen as one (also after the fact)", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s, { stock: true });
      // stock ledgers chosen first: refused as a GST ledger (see tests/db/gst.test.ts); the inverse order is covered by the
      // save function, which refuses a taxed invoice whose GST ledger is the Inventory ledger
      await s.admin();
      await s.q("UPDATE app.gst_settings SET input_cgst_ledger_id = $2 WHERE company_id = $1", [
        b.company,
        b.inventory,
      ]);
      await s.as(b.user.id, b.company);
      const lines = await taxedLines(s, b, "purchase", [{ amount: "100.00", rate: "18" }]);
      expect(await trySave(s, b, lines, { kind: "purchase" })).toBe("kg_invalid_gst_ledger");
    });
  });
});

describe("posted tax lines are immutable; the table CHECKs repeat the arithmetic", () => {
  it("nobody can change, add or delete the tax of a posted invoice, not even a superuser with the triggers on", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const posted = await save(s, b, await taxedLines(s, b, "sales", [{ amount: "100.00", rate: "18", hsn: "6109" }]));
      await s.one(POST, [posted]);
      const draft = await save(s, b, await taxedLines(s, b, "sales", [{ amount: "100.00", rate: "18" }]));
      await s.admin({ triggers: true });
      await s.q("SET CONSTRAINTS ALL IMMEDIATE");
      expect(
        await s.kg("UPDATE app.invoice_tax_lines SET cgst = 1.00, sgst = 1.00 WHERE voucher_id = $1", [posted]),
      ).toBe("kg_voucher_immutable");
      expect(await s.kg("DELETE FROM app.invoice_tax_lines WHERE voucher_id = $1", [posted])).toBe(
        "kg_voucher_immutable",
      );
      expect(
        await s.kg(
          "INSERT INTO app.invoice_tax_lines (voucher_id, rate_percent, company_id, taxable, cgst, sgst, igst) VALUES ($1, 5, $2, 1.00, 0, 0, 0)",
          [posted, b.company],
        ),
      ).toBe("kg_voucher_immutable");
      expect(await s.kg("UPDATE app.invoices SET tax_total = 0.00 WHERE voucher_id = $1", [posted])).toBe(
        "kg_voucher_immutable",
      );
      expect(
        await s.kg("UPDATE app.invoices SET place_of_supply = '29', company_state = '29' WHERE voucher_id = $1", [
          posted,
        ]),
      ).toBe("kg_voucher_immutable");
      expect(
        await s.kg("UPDATE app.invoice_lines SET tax_rate_percent = 5, tax_rate_id = NULL WHERE voucher_id = $1", [
          posted,
        ]),
      ).toBe("kg_voucher_immutable");
      expect(await s.kg("UPDATE app.invoice_lines SET hsn_sac = '1234' WHERE voucher_id = $1", [posted])).toBe(
        "kg_voucher_immutable",
      );
      expect(
        await s.kg("UPDATE app.voucher_lines SET credit = 1.00 WHERE voucher_id = $1 AND line_kind = 'tax'", [posted]),
      ).not.toBe("OK");
      expect(
        await s.kg("DELETE FROM app.voucher_lines WHERE voucher_id = $1 AND line_kind = 'tax'", [posted]),
      ).not.toBe("OK");
      expect(await s.kg("TRUNCATE app.invoice_tax_lines")).toBe("kg_no_delete");
      // a draft's tax lines are never edited in place (the function replaces them), only added or removed
      expect(await s.kg("UPDATE app.invoice_tax_lines SET taxable = 5.00 WHERE voucher_id = $1", [draft])).toBe(
        "kg_immutable",
      );
      expect(await taxRows(s, posted)).toEqual([["18.000", "100.00", "9.00", "9.00", "0.00"]]);
    });
  });

  it("an inconsistent invoice, line or tax row cannot be stored even if a function were bypassed", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      await s.admin();
      const voucher = async () =>
        (
          await s.one<{ id: string }>(
            "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'sales','2026-06-01') RETURNING id",
            [b.company],
          )
        ).id;
      const insertHeader = (id: string, extra: string, values: string) =>
        s.kg(
          `INSERT INTO app.invoices (voucher_id, company_id, kind, party_ledger_id, subtotal, round_off, total, tax_total, gst_taxed ${extra})
           VALUES ($1,$2,'sales',$3,${values})`,
          [id, b.company, b.customer],
        );
      const snapshot = ", place_of_supply, company_gstin, company_state, tax_rounding";
      const snapValues = ",'27','27AAAAA0000A1Z5','27','invoice_total_only'";
      // taxed: total = floor(subtotal + tax + 0.5), round_off = total - subtotal - tax
      expect(await insertHeader(await voucher(), snapshot, `100.00, 0.00, 118.00, 18.00, true ${snapValues}`)).toBe(
        "OK",
      );
      expect(await insertHeader(await voucher(), snapshot, `100.00, 0.00, 100.00, 18.00, true ${snapValues}`)).toBe(
        "23514",
      ); // total ignores the tax
      expect(await insertHeader(await voucher(), snapshot, `100.00, 0.30, 118.00, 18.00, true ${snapValues}`)).toBe(
        "23514",
      ); // wrong round-off
      expect(
        await insertHeader(
          await voucher(),
          snapshot,
          `100.00, 0.00, 118.00, 18.00, true ,'28','27AAAAA0000A1Z5','27','invoice_total_only'`,
        ),
      ).toBe("23514"); // unknown place
      expect(
        await insertHeader(
          await voucher(),
          snapshot,
          `100.00, 0.00, 118.00, 18.00, true ,'27','27AAAAA0000A1Z','27','invoice_total_only'`,
        ),
      ).toBe("23514"); // malformed GSTIN
      expect(
        await insertHeader(
          await voucher(),
          snapshot,
          `100.00, 0.00, 118.00, 18.00, true ,'27','27AAAAA0000A1Z5','27','by_hand'`,
        ),
      ).toBe("23514"); // unknown option
      expect(await insertHeader(await voucher(), "", `100.00, 0.00, 118.00, 18.00, true`)).toBe("23514"); // taxed without the snapshot
      // untaxed: no snapshot and no tax
      expect(await insertHeader(await voucher(), "", `100.00, 0.00, 100.00, 0.00, false`)).toBe("OK");
      expect(await insertHeader(await voucher(), "", `100.00, 0.00, 118.00, 18.00, false`)).toBe("23514"); // tax on an untaxed invoice
      expect(await insertHeader(await voucher(), ", place_of_supply", `100.00, 0.00, 100.00, 0.00, false ,'27'`)).toBe(
        "23514",
      ); // snapshot on an untaxed invoice
      expect(await insertHeader(await voucher(), "", `100.00, 0.00, 99.00, -1.00, false`)).toBe("23514"); // negative tax
      // tax lines
      const taxed = await voucher();
      await insertHeader(taxed, snapshot, `100.00, 0.00, 118.00, 18.00, true ${snapValues}`);
      const row = (cgst: string, sgst: string, igst: string, rate = "18", taxable = "100.00") =>
        s.kg(
          `INSERT INTO app.invoice_tax_lines (voucher_id, rate_percent, company_id, taxable, cgst, sgst, igst) VALUES ($1, ${rate}, $2, ${taxable}, ${cgst}, ${sgst}, ${igst})`,
          [taxed, b.company],
        );
      expect(await row("9.00", "8.99", "0.00")).toBe("23514"); // CGST and SGST are always equal
      expect(await row("9.00", "9.00", "1.00")).toBe("23514"); // never both CGST/SGST and IGST
      expect(await row("0", "0", "-1.00")).toBe("23514");
      expect(await row("0", "0", "0", "101")).toBe("23514");
      expect(await row("0", "0", "0", "18", "0.00")).toBe("23514"); // a rate row has a positive taxable value
      expect(await row("0", "0", "18.005")).not.toBe("OK"); // more than two decimals: refused by the money domain
      expect(await row("9.00", "9.00", "0.00")).toBe("OK");
      expect(await row("9.00", "9.00", "0.00")).toBe("23505"); // one row per rate per invoice
      // lines
      const lineRow = (cols: string, vals: string) =>
        s.kg(
          `INSERT INTO app.invoice_lines (voucher_id, line_no, company_id, description, quantity, rate, amount, ledger_id ${cols}) VALUES ($1, 1, $2, 'x', 1, 100.00, 100.00, $3 ${vals})`,
          [taxed, b.company, b.sales],
        );
      expect(await lineRow(", tax_rate_percent", ", 18")).toBe("23514"); // a percentage without its rate
      expect(await lineRow(", hsn_sac", ", '12345'")).toBe("23514");
      expect(await lineRow(", hsn_sac", ", '1234'")).toBe("OK");
    });
  });
});

describe("permissions: a taxed invoice follows the same gates as any invoice", () => {
  it("Data Entry may draft a taxed invoice but not post it; Viewer and Auditor may do neither; the tax lines are readable by all of them", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const lines = await taxedLines(s, b, "sales", [{ amount: "100.00", rate: "18" }]);
      const first = await save(s, b, lines);
      for (const [role, create, post] of [
        ["Accountant", true, true],
        ["Data Entry", true, false],
        ["Viewer", false, false],
        ["Auditor", false, false],
      ] as const) {
        await s.as(b.user.id, b.company);
        const draft = await save(s, b, lines);
        const person = await s.user(role.replace(/\W/g, ""));
        await s.member(b.company, person.id, role);
        await s.as(person.id, b.company);
        expect(await trySave(s, b, lines), `${role} drafts`).toBe(create ? "OK" : "kg_forbidden");
        expect(await s.kg(POST, [draft]), `${role} posts`).toBe(post ? "OK" : "kg_forbidden");
        expect(
          (await s.q("SELECT 1 FROM app.invoice_tax_lines WHERE voucher_id = $1", [first])).length,
          `${role} reads tax lines`,
        ).toBe(1);
      }
    });
  });

  it("another company never sees the tax lines of an invoice and cannot use its rates, ledgers or party details", async () => {
    await scenario(async (s) => {
      const a = await gstBooks(s);
      const id = await save(s, a, await taxedLines(s, a, "sales", [{ amount: "100.00", rate: "18" }]));
      const c = await gstBooks(s);
      expect(await s.q("SELECT 1 FROM app.invoice_tax_lines WHERE voucher_id = $1", [id])).toHaveLength(0);
      expect(await trySave(s, c, await taxedLines(s, c, "sales", [{ amount: "10.00", rate: "5" }]), { id })).toBe(
        "kg_not_found",
      );
      await s.as(a.user.id, a.company);
      expect(await s.q("SELECT 1 FROM app.invoice_tax_lines WHERE voucher_id = $1", [id])).toHaveLength(1);
    });
  });

  it("the tax lines are part of the audit trail with the voucher as the entity", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const id = await save(s, b, await taxedLines(s, b, "sales", [{ amount: "100.00", rate: "18" }]));
      await s.admin();
      const rows = await s.q<{ entity_type: string; action: string; entity_id: string }>(
        "SELECT entity_type, action, entity_id FROM app.audit_log WHERE company_id = $1 AND entity_type IN ('invoice_tax_lines','tax_rates','gst_registration','gst_settings') ORDER BY id",
        [b.company],
      );
      expect(rows.some((r) => r.entity_type === "invoice_tax_lines" && r.entity_id === id)).toBe(true);
      expect(rows.some((r) => r.entity_type === "tax_rates")).toBe(true);
      expect(rows.some((r) => r.entity_type === "gst_registration")).toBe(true);
      expect(rows.some((r) => r.entity_type === "gst_settings")).toBe(true);
    });
  });
});

describe("randomised: every saved invoice balances, the tax reconciles to the TypeScript model and to the GST ledgers", () => {
  const amountArb = fc.integer({ min: 1, max: 9_999_999 }).map((n) => {
    const t = n.toString().padStart(3, "0");
    return `${t.slice(0, -2)}.${t.slice(-2)}`;
  });
  const rateArb = fc.constantFrom<string | null>(null, "0", "0.125", "1", "2.5", "5", "12", "18", "28", "0.1");
  const invoiceArb = fc.record({
    lines: fc.array(fc.record({ amount: amountArb, rate: rateArb }), { minLength: 1, maxLength: 6 }),
    kind: fc.constantFrom<"sales" | "purchase">("sales", "purchase"),
    interstate: fc.boolean(),
    rounding: fc.constantFrom<TaxRounding>("invoice_total_only", "per_tax_line"),
  });

  it("80 random invoices: Dr = Cr, the tax rows and the total equal the model, the GST ledgers equal the sum of the tax", async () => {
    await scenario(async (s) => {
      const b = await gstBooks(s);
      const samples = fc.sample(invoiceArb, { numRuns: 80, seed: 20261209 });
      const expected = { out: [0n, 0n, 0n], inn: [0n, 0n, 0n] };
      const units = (m: Money) => BigInt(m.toString().replace(".", ""));
      for (const [i, c] of samples.entries()) {
        await s.one(POLICY, [b.company, "tax_rounding", c.rounding]);
        await setParty(s, b, c.kind, c.interstate ? "29" : null);
        const lines = await taxedLines(s, b, c.kind, c.lines);
        // a line product can never be inexact here (quantity 1) and totals stay far inside the range: a refusal would throw
        const args = [
          null,
          c.kind,
          c.kind === "sales" ? b.customer : b.supplier,
          "2026-06-15",
          null,
          null,
          null,
          JSON.stringify(lines),
          null,
          null,
        ];
        const model = computeGst({
          lines: c.lines.map((l) => ({ taxable: Money.parse(l.amount), rate: l.rate })),
          rounding: c.rounding,
          interstate: c.interstate,
        });
        const subtotal = Money.sum(c.lines.map((l) => Money.parse(l.amount)));
        const rounded = roundInvoiceTotal(subtotal.add(model.tax));
        if (rounded.total.isZero()) {
          // a total that rounds to zero is refused, tax or not (nothing is written)
          expect(await s.kg(SAVE, args), `invoice ${i}`).toBe("kg_invoice_total_zero");
          continue;
        }
        const id = (await s.one<{ id: string }>(SAVE, args)).id;
        const h = await header(s, id);
        expect(h.tax_total, `invoice ${i} tax`).toBe(model.tax.toString());
        expect(h.subtotal).toBe(subtotal.toString());
        expect(h.total).toBe(rounded.total.toString());
        expect(h.round_off).toBe(rounded.total.sub(subtotal).sub(model.tax).toString());
        expect(await balanced(s, id), `invoice ${i} balances`).toBe(true);
        expect(await taxRows(s, id)).toEqual(
          rateOrder(
            model.rows.map((r) => [
              r.rate,
              r.taxable.toString(),
              r.cgst.toString(),
              r.sgst.toString(),
              r.igst.toString(),
            ]),
          ),
        );
        const rowSum = Money.sum(model.rows.flatMap((r) => [r.cgst, r.sgst, r.igst]));
        expect(rowSum.toString()).toBe(h.tax_total);
        await s.one(POST, [id]);
        const target = c.kind === "sales" ? expected.out : expected.inn;
        target[0] = target[0]! + units(model.cgst);
        target[1] = target[1]! + units(model.sgst);
        target[2] = target[2]! + units(model.igst);
      }
      const net = async (ledger: string, sales: boolean) =>
        (
          await s.one<{ v: string | null }>(
            `SELECT sum(${sales ? "credit - debit" : "debit - credit"})::text AS v FROM app.voucher_lines l JOIN app.vouchers x ON x.id = l.voucher_id WHERE x.status = 'posted' AND l.ledger_id = $1`,
            [ledger],
          )
        ).v ?? "0.00";
      const text = (n: bigint) => `${(n / 100n).toString()}.${(n % 100n).toString().padStart(2, "0")}`;
      expect(await net(b.outCgst, true)).toBe(text(expected.out[0]!));
      expect(await net(b.outSgst, true)).toBe(text(expected.out[1]!));
      expect(await net(b.outIgst, true)).toBe(text(expected.out[2]!));
      expect(await net(b.inCgst, false)).toBe(text(expected.inn[0]!));
      expect(await net(b.inSgst, false)).toBe(text(expected.inn[1]!));
      expect(await net(b.inIgst, false)).toBe(text(expected.inn[2]!));
      // and the books as a whole balance
      const all = await s.one<{ ok: boolean }>(
        "SELECT sum(debit) = sum(credit) AS ok FROM app.voucher_lines l JOIN app.vouchers v ON v.id = l.voucher_id WHERE v.status = 'posted' AND v.company_id = $1",
        [b.company],
      );
      expect(all.ok).toBe(true);
    });
  }, 120_000);
});
