/**
 * Credit notes and debit notes (Phase 3d, D-068; docs/features/3d-credit-and-debit-notes.md). Real PostgreSQL, no mocks.
 * A credit note answers ONE posted sales invoice, a debit note ONE posted purchase bill. The database copies the party, ledger,
 * item, tax rate and HSN/SAC from the original line, works the tax out on the note's own lines with the ORIGINAL's saved
 * snapshot, posts the opposite pattern, enforces the caps under a lock on the original and keeps the stock equal to the
 * Inventory ledger. Everything is PROVISIONAL and NOT verified by a Chartered Accountant. Every expected number below was worked
 * out by hand from the rules in the migration header, not read back from the code under test.
 */
import { describe, expect, it } from "vitest";
import { connect, createFixture, scenario, setContext, type Scenario } from "./support/db";
import { POST, REPLACE, REVERSE } from "./support/gst-books";
import {
  balanceOf,
  booksBalance,
  invoice,
  ledgerRows,
  movementRows,
  noteHeader,
  noteTaxRows,
  noteBooks,
  position,
  post,
  saveNote,
  stockEqualsLedger,
  tryPost,
  trySaveNote,
  type NoteBooks,
  SAVE_NOTE,
  noteArgs,
} from "./support/note-books";

const reverse = (s: Scenario, id: string, date = "2026-06-30", reason = "Entered in error") =>
  s.one<{ id: string }>(REVERSE, [id, reason, date]);

describe("credit note: the pattern of a purchase bill with the sales ledgers (original: sales invoice)", () => {
  it("an allowance on a service line without tax: Dr Sales, Cr Customer; the original is untouched", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      const note = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "40.00" }]);
      expect(await ledgerRows(s, b, note)).toEqual([
        ["Customer", "0.00", "40.00", "normal"],
        ["Sales", "40.00", "0.00", "normal"],
      ]);
      expect(await noteHeader(s, note)).toMatchObject({
        kind: "credit_note",
        subtotal: "40.00",
        tax_total: "0.00",
        round_off: "0.00",
        total: "40.00",
        gst_taxed: false,
      });
      const number = await post(s, note);
      expect(number).toBe("1"); // its own series, not the invoice's
      expect(await balanceOf(s, b, b.customer)).toBe("60.00");
      expect(await balanceOf(s, b, b.sales)).toBe("-60.00");
      expect(await booksBalance(s, b)).toBe(true);
    });
  });

  it("intra-state tax: the note's own CGST and SGST are debited to the output ledgers; the total is the sum", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "1000.00", rate: "18" }]);
      // the original: Dr Customer 1180, Cr Sales 1000, Cr OutCGST 90, Cr OutSGST 90
      expect(await balanceOf(s, b, b.customer)).toBe("1180.00");
      const note = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "500.00" }]);
      expect(await ledgerRows(s, b, note)).toEqual([
        ["Customer", "0.00", "590.00", "normal"],
        ["Sales", "500.00", "0.00", "normal"],
        ["OutCGST", "45.00", "0.00", "tax"],
        ["OutSGST", "45.00", "0.00", "tax"],
      ]);
      expect(await noteTaxRows(s, note)).toEqual([["18.000", "500.00", "45.00", "45.00", "0.00"]]);
      expect(await noteHeader(s, note)).toMatchObject({
        total: "590.00",
        tax_total: "90.00",
        gst_taxed: true,
        place_of_supply: "27",
        tax_rounding: "invoice_total_only",
      });
      await post(s, note);
      expect(await balanceOf(s, b, b.outCgst)).toBe("-45.00");
      expect(await balanceOf(s, b, b.outSgst)).toBe("-45.00");
    });
  });

  it("inter-state tax: IGST at the full rate, from the ORIGINAL's place of supply", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "1000.00", rate: "18" }], { place: "29" });
      const note = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "500.00" }]);
      expect(await ledgerRows(s, b, note)).toEqual([
        ["Customer", "0.00", "590.00", "normal"],
        ["Sales", "500.00", "0.00", "normal"],
        ["OutIGST", "90.00", "0.00", "tax"],
      ]);
      expect(await noteTaxRows(s, note)).toEqual([["18.000", "500.00", "0.00", "0.00", "90.00"]]);
      expect(await noteHeader(s, note)).toMatchObject({ place_of_supply: "29" });
    });
  });

  it("CA-12: a taxable value of 100.40 rounds the total DOWN to 100 and credits 0.40 to Round Off; 100.50 rounds UP and debits 0.50", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "300.00" }]);
      const down = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "100.40" }]);
      expect(await noteHeader(s, down)).toMatchObject({ total: "100.00", round_off: "-0.40" });
      expect(await ledgerRows(s, b, down)).toEqual([
        ["Customer", "0.00", "100.00", "normal"],
        ["Sales", "100.40", "0.00", "normal"],
        ["RoundOff", "0.00", "0.40", "normal"],
      ]);
      const up = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "100.50" }]);
      expect(await noteHeader(s, up)).toMatchObject({ total: "101.00", round_off: "0.50" });
      expect(await ledgerRows(s, b, up)).toEqual([
        ["Customer", "0.00", "101.00", "normal"],
        ["Sales", "100.50", "0.00", "normal"],
        ["RoundOff", "0.50", "0.00", "normal"],
      ]);
    });
  });

  it("a note whose total would round to zero is refused (kg_invoice_total_zero)", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "300.00" }]);
      expect(await trySaveNote(s, inv, [{ line: 1, mode: "amount", amount: "0.40" }])).toBe("kg_invoice_total_zero");
    });
  });

  it("a rounding amount needs the Round Off ledger (kg_round_off_ledger_required)", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s, { roundOffLedger: false });
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "300.00" }]);
      expect(await trySaveNote(s, inv, [{ line: 1, mode: "amount", amount: "100.40" }])).toBe(
        "kg_round_off_ledger_required",
      );
      expect(await trySaveNote(s, inv, [{ line: 1, mode: "amount", amount: "100.00" }])).toBe("OK");
    });
  });
});

describe("debit note: the pattern of a sales invoice with the purchase ledgers (original: purchase bill)", () => {
  it("goods sent back, untaxed: Dr Supplier, Cr Inventory; the position falls at the original price", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const bill = await invoice(s, b, "purchase", [{ quantity: "10", unit: "5.00", item: b.widget }]);
      const note = await saveNote(s, bill, [{ line: 1, mode: "quantity", quantity: "4" }], {
        reason: "Sent back, damaged",
      });
      expect(await ledgerRows(s, b, note)).toEqual([
        ["Supplier", "20.00", "0.00", "normal"],
        ["Inventory", "0.00", "20.00", "normal"],
      ]);
      expect(await noteHeader(s, note)).toMatchObject({ kind: "debit_note", total: "20.00" });
      await post(s, note);
      expect(await movementRows(s, note)).toEqual([["purchase_return", "Widget", "0.000", "4.000", "0.00", "20.00"]]);
      expect(await position(s, b, b.widget)).toEqual(["6.000", "30.00"]);
      expect(await stockEqualsLedger(s, b)).toEqual({ stock: "30.00", ledger: "30.00" });
      expect(await balanceOf(s, b, b.supplier)).toBe("-30.00");
    });
  });

  it("an allowance on a service line of a bill: Dr Supplier, Cr Purchases (allowed: it is not stocked goods)", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const bill = await invoice(s, b, "purchase", [{ quantity: "1", unit: "100.00" }]);
      const note = await saveNote(s, bill, [{ line: 1, mode: "amount", amount: "25.00" }]);
      expect(await ledgerRows(s, b, note)).toEqual([
        ["Supplier", "25.00", "0.00", "normal"],
        ["Purchases", "0.00", "25.00", "normal"],
      ]);
    });
  });

  it("intra-state input tax: the note's CGST and SGST are CREDITED to the input ledgers", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const bill = await invoice(s, b, "purchase", [{ quantity: "1", unit: "1000.00", rate: "18" }]);
      const note = await saveNote(s, bill, [{ line: 1, mode: "amount", amount: "500.00" }]);
      expect(await ledgerRows(s, b, note)).toEqual([
        ["Supplier", "590.00", "0.00", "normal"],
        ["Purchases", "0.00", "500.00", "normal"],
        ["InCGST", "0.00", "45.00", "tax"],
        ["InSGST", "0.00", "45.00", "tax"],
      ]);
    });
  });

  it("CA-12 mirror: a positive round-off is CREDITED, a negative one DEBITED", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const bill = await invoice(s, b, "purchase", [{ quantity: "1", unit: "300.00" }]);
      const down = await saveNote(s, bill, [{ line: 1, mode: "amount", amount: "100.40" }]);
      expect(await ledgerRows(s, b, down)).toEqual([
        ["Supplier", "100.00", "0.00", "normal"],
        ["Purchases", "0.00", "100.40", "normal"],
        ["RoundOff", "0.40", "0.00", "normal"],
      ]);
      const up = await saveNote(s, bill, [{ line: 1, mode: "amount", amount: "100.50" }]);
      expect(await ledgerRows(s, b, up)).toEqual([
        ["Supplier", "101.00", "0.00", "normal"],
        ["Purchases", "0.00", "100.50", "normal"],
        ["RoundOff", "0.00", "0.50", "normal"],
      ]);
    });
  });
});

describe("tax: the ORIGINAL's snapshot, the note's own lines, both rounding options (one-paisa consequences)", () => {
  // Three lines of 10.10 at 5%, same state (half rate 2.5% each head).
  it("A (invoice_total_only, shortfall): the invoice rounds the per-rate total once (30.30 -> 0.76 + 0.76 = 1.52); three one-line notes give 0.25 + 0.25 each = 1.50", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [
        { quantity: "1", unit: "10.10", rate: "5" },
        { quantity: "1", unit: "10.10", rate: "5" },
        { quantity: "1", unit: "10.10", rate: "5" },
      ]);
      const orig = await s.one<{ tax_total: string; total: string }>(
        "SELECT tax_total::text, total::text FROM app.invoices WHERE voucher_id = $1",
        [inv],
      );
      expect(orig).toEqual({ tax_total: "1.52", total: "32.00" }); // 30.30 + 1.52 = 31.82 -> 32
      const taxes: string[] = [];
      for (const line of [1, 2, 3]) {
        const n = await saveNote(s, inv, [{ line, mode: "amount", amount: "10.10" }]);
        taxes.push((await noteHeader(s, n)).tax_total);
        expect(await noteTaxRows(s, n)).toEqual([["5.000", "10.10", "0.25", "0.25", "0.00"]]);
        await post(s, n);
      }
      expect(taxes).toEqual(["0.50", "0.50", "0.50"]);
      // the output tax ledger is left holding 0.02 of the original tax after the whole invoice was credited
      expect(await balanceOf(s, b, b.outCgst)).toBe("-0.01");
      expect(await balanceOf(s, b, b.outSgst)).toBe("-0.01");
    });
  });

  it("B (invoice_total_only, excess): three lines of 10.20 -> original 0.77 + 0.77 = 1.54; three notes 0.26 + 0.26 each = 1.56 (over-reversed by 0.02)", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [
        { quantity: "1", unit: "10.20", rate: "5" },
        { quantity: "1", unit: "10.20", rate: "5" },
        { quantity: "1", unit: "10.20", rate: "5" },
      ]);
      const orig = await s.one<{ tax_total: string }>(
        "SELECT tax_total::text FROM app.invoices WHERE voucher_id = $1",
        [inv],
      );
      expect(orig.tax_total).toBe("1.54");
      let sum = 0;
      for (const line of [1, 2, 3]) {
        const n = await saveNote(s, inv, [{ line, mode: "amount", amount: "10.20" }]);
        const h = await noteHeader(s, n);
        expect(h.tax_total).toBe("0.52");
        sum += Number(h.tax_total) * 100;
        await post(s, n);
      }
      expect(sum).toBe(156);
      expect(await balanceOf(s, b, b.outCgst)).toBe("0.01"); // debit balance: more reversed than collected
    });
  });

  it("C (per_tax_line): 3 units at 3.37 = 10.11, per-line tax 0.25 per head; three notes of one unit give 0.08 per head = 0.24 (0.01 left per head)", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s, { rounding: "per_tax_line" });
      const inv = await invoice(s, b, "sales", [{ quantity: "3", unit: "3.37", rate: "5", item: b.widget }], {
        post: false,
      });
      // an item sale needs stock: bring 3 units in first
      const bill = await invoice(s, b, "purchase", [{ quantity: "3", unit: "1.00", item: b.widget }], {
        date: "2026-06-01",
      });
      expect(bill).toBeTruthy();
      await s.one(POST, [inv]);
      const orig = await s.one<{ tax_total: string }>(
        "SELECT tax_total::text FROM app.invoices WHERE voucher_id = $1",
        [inv],
      );
      expect(orig.tax_total).toBe("0.50"); // 10.11 x 2.5% = 0.25275 -> 0.25 per head
      let sum = 0;
      for (let i = 0; i < 3; i++) {
        const n = await saveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "1" }]);
        const h = await noteHeader(s, n);
        expect(h).toMatchObject({ tax_rounding: "per_tax_line", tax_total: "0.16", subtotal: "3.37" }); // 3.37 x 2.5% = 0.08425 -> 0.08
        sum += Number(h.tax_total) * 100;
        await post(s, n);
      }
      expect(sum).toBe(48);
    });
  });

  it("a full-quantity note against the same lines gives the original tax EXACTLY under both options", async () => {
    for (const rounding of ["invoice_total_only", "per_tax_line"] as const) {
      await scenario(async (s) => {
        const b = await noteBooks(s, { rounding });
        const inv = await invoice(s, b, "sales", [
          { quantity: "1", unit: "10.10", rate: "5" },
          { quantity: "1", unit: "10.10", rate: "5" },
          { quantity: "1", unit: "10.10", rate: "12" },
        ]);
        const orig = await s.one<{ tax_total: string; total: string }>(
          "SELECT tax_total::text, total::text FROM app.invoices WHERE voucher_id = $1",
          [inv],
        );
        const n = await saveNote(s, inv, [
          { line: 1, mode: "amount", amount: "10.10" },
          { line: 2, mode: "amount", amount: "10.10" },
          { line: 3, mode: "amount", amount: "10.10" },
        ]);
        const h = await noteHeader(s, n);
        expect({ tax: h.tax_total, total: h.total }).toEqual({ tax: orig.tax_total, total: orig.total });
      });
    }
  });

  it("the note keeps the ORIGINAL's rounding option and place of supply even after the company's policy changed", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [
        { quantity: "1", unit: "10.10", rate: "5" },
        { quantity: "1", unit: "10.10", rate: "5" },
      ]);
      await s.one("SELECT app.set_company_policy($1,'tax_rounding','per_tax_line')", [b.company]);
      const n = await saveNote(s, inv, [
        { line: 1, mode: "amount", amount: "10.10" },
        { line: 2, mode: "amount", amount: "10.10" },
      ]);
      expect(await noteHeader(s, n)).toMatchObject({ tax_rounding: "invoice_total_only", tax_total: "1.02" }); // 20.20 x 2.5% = 0.505 -> 0.51 per head
    });
  });

  it("two rates on one note are grouped per rate, in order of first use", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [
        { quantity: "1", unit: "100.00", rate: "18" },
        { quantity: "1", unit: "200.00", rate: "5" },
      ]);
      const n = await saveNote(s, inv, [
        { line: 1, mode: "amount", amount: "100.00" },
        { line: 2, mode: "amount", amount: "200.00" },
      ]);
      expect(await noteTaxRows(s, n)).toEqual([
        ["5.000", "200.00", "5.00", "5.00", "0.00"],
        ["18.000", "100.00", "9.00", "9.00", "0.00"],
      ]);
      expect(await noteHeader(s, n)).toMatchObject({ subtotal: "300.00", tax_total: "28.00", total: "328.00" });
    });
  });

  it("an untaxed original line gives an untaxed note even when the invoice was taxed (no tax is added later)", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [
        { quantity: "1", unit: "100.00", rate: "18" },
        { quantity: "1", unit: "50.00" },
      ]);
      const n = await saveNote(s, inv, [{ line: 2, mode: "amount", amount: "50.00" }]);
      expect(await noteHeader(s, n)).toMatchObject({
        gst_taxed: false,
        tax_total: "0.00",
        total: "50.00",
        place_of_supply: null,
      });
      expect(await noteTaxRows(s, n)).toEqual([]);
    });
  });
});

describe("stock: a credit note returns goods at the ORIGINAL cost; a debit note sends them back at the original purchase price", () => {
  /** 10 widgets bought at 3.33 (value 33.30), 3 of them... sold at 50 each: cost 9.99. */
  async function sold(s: Scenario, b: NoteBooks, qty = "3") {
    await invoice(s, b, "purchase", [{ quantity: "10", unit: "3.33", item: b.widget }], { date: "2026-06-01" });
    return invoice(s, b, "sales", [{ quantity: qty, unit: "50.00", item: b.widget }], { date: "2026-06-10" });
  }

  it("weighted average: goods back -> Dr Inventory / Cr COGS at the cumulative half-up share; the last return takes the remainder", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await sold(s, b); // 3 units cost 3 x 3.33 = 9.99
      expect(await position(s, b, b.widget)).toEqual(["7.000", "23.31"]);
      const costs: string[] = [];
      for (let i = 0; i < 3; i++) {
        const n = await saveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "1" }]);
        await post(s, n);
        costs.push((await movementRows(s, n))[0]![4]!);
      }
      // 9.99 x 1/3 = 3.33, then 6.66 - 3.33 = 3.33, then 9.99 - 6.66 = 3.33
      expect(costs).toEqual(["3.33", "3.33", "3.33"]);
      expect(await position(s, b, b.widget)).toEqual(["10.000", "33.30"]);
      expect(await stockEqualsLedger(s, b)).toEqual({ stock: "33.30", ledger: "33.30" });
      expect(await balanceOf(s, b, b.cogs)).toBe("0.00");
    });
  });

  it("the cost is a cumulative half-up share: 100.00 for 3 units returns 33.33, 33.34, 33.33 (never more than the original in total)", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      await invoice(s, b, "purchase", [{ quantity: "1", unit: "50.00", item: b.widget }], { date: "2026-06-01" });
      await invoice(s, b, "purchase", [{ quantity: "2", unit: "25.00", item: b.widget }], { date: "2026-06-02" }); // 3 units, 100.00
      const inv = await invoice(s, b, "sales", [{ quantity: "3", unit: "60.00", item: b.widget }], {
        date: "2026-06-10",
      }); // all of it: cost 100.00
      expect((await movementRows(s, inv))[0]![5]).toBe("100.00");
      const costs: string[] = [];
      for (let i = 0; i < 3; i++) {
        const n = await saveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "1" }]);
        await post(s, n);
        costs.push((await movementRows(s, n))[0]![4]!);
      }
      // cumulative: 100 x 1/3 = 33.33; 100 x 2/3 = 66.67 (-> 33.34); 100 x 3/3 = 100.00 (-> 33.33)
      expect(costs).toEqual(["33.33", "33.34", "33.33"]);
      expect(await stockEqualsLedger(s, b)).toEqual({ stock: "100.00", ledger: "100.00" });
    });
  });

  it("a half-up split of 1.00 over a whole unit returned in three parts (0.333 + 0.333 + 0.334) costs 0.33, 0.34, 0.33", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      await invoice(s, b, "purchase", [{ quantity: "1", unit: "1.00", item: b.widget }], { date: "2026-06-01" });
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "10.00", item: b.widget }], {
        date: "2026-06-10",
      }); // cost 1.00
      const costs: string[] = [];
      for (const q of ["0.333", "0.333", "0.334"]) {
        const n = await saveNote(s, inv, [{ line: 1, mode: "quantity", quantity: q }]);
        await post(s, n);
        costs.push((await movementRows(s, n))[0]![4]!);
      }
      // cumulative: 0.333 -> 0.333 (0.33); 0.666 -> 0.666 (0.67, so 0.34); 1.000 -> 1.00 (so 0.33)
      expect(costs).toEqual(["0.33", "0.34", "0.33"]);
      expect(costs.reduce((a, c) => a + Math.round(Number(c) * 100), 0)).toBe(100);
    });
  });

  it("the posted credit note carries the system pair Dr Inventory / Cr COGS next to its sales postings", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await sold(s, b);
      const n = await saveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "2" }]);
      expect(await ledgerRows(s, b, n)).toEqual([
        ["Customer", "0.00", "100.00", "normal"],
        ["Sales", "100.00", "0.00", "normal"],
      ]);
      await post(s, n);
      expect(await ledgerRows(s, b, n)).toEqual([
        ["Customer", "0.00", "100.00", "normal"],
        ["Sales", "100.00", "0.00", "normal"],
        ["Inventory", "6.66", "0.00", "stock_cost"],
        ["COGS", "0.00", "6.66", "stock_cost"],
      ]);
      expect(await movementRows(s, n)).toEqual([["sale_return", "Widget", "2.000", "0.000", "6.66", "0.00"]]);
    });
  });

  it("FIFO: the returned goods become a NEW layer (newest), so they are issued after every older layer", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s, { valuation: "fifo" });
      await invoice(s, b, "purchase", [{ quantity: "2", unit: "10.00", item: b.widget }], { date: "2026-06-01" });
      await invoice(s, b, "purchase", [{ quantity: "2", unit: "20.00", item: b.widget }], { date: "2026-06-02" });
      const inv = await invoice(s, b, "sales", [{ quantity: "2", unit: "50.00", item: b.widget }], {
        date: "2026-06-10",
      }); // takes the 10.00 layer: cost 20.00
      const n = await saveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "2" }]);
      await post(s, n);
      expect(await movementRows(s, n)).toEqual([["sale_return", "Widget", "2.000", "0.000", "20.00", "0.00"]]);
      // layers now: 2 x 20.00 (old), 2 x 10.00 (the returned goods, newest); a sale of 2 takes the 20.00 layer first
      const next = await invoice(s, b, "sales", [{ quantity: "2", unit: "50.00", item: b.widget }], {
        date: "2026-06-25",
      });
      expect((await movementRows(s, next))[0]).toEqual(["sale", "Widget", "0.000", "2.000", "0.00", "40.00"]);
      expect(await stockEqualsLedger(s, b)).toEqual({ stock: "20.00", ledger: "20.00" });
    });
  });

  it("a return of goods whose sale cost nothing (negative stock allowed, never bought) records cost 0.00 and no cost pair", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s, { negative: "allowed" });
      const inv = await invoice(s, b, "sales", [{ quantity: "2", unit: "50.00", item: b.widget }], {
        date: "2026-06-10",
      });
      expect((await movementRows(s, inv))[0]![5]).toBe("0.00");
      const n = await saveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "1" }]);
      await post(s, n);
      expect(await movementRows(s, n)).toEqual([["sale_return", "Widget", "1.000", "0.000", "0.00", "0.00"]]);
      expect((await ledgerRows(s, b, n)).map((r) => r[3])).toEqual(["normal", "normal"]); // no stock_cost lines
    });
  });

  it("an allowance (amount mode) on stocked goods of a SALE has no stock effect and no cost pair", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await sold(s, b);
      const n = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }]);
      await post(s, n);
      expect(await movementRows(s, n)).toEqual([]);
      expect(await position(s, b, b.widget)).toEqual(["7.000", "23.31"]);
      expect(await stockEqualsLedger(s, b)).toEqual({ stock: "23.31", ledger: "23.31" });
    });
  });

  it("debit note, weighted average: the value leaving is the ORIGINAL purchase price, not the current average", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const bill = await invoice(s, b, "purchase", [{ quantity: "10", unit: "10.00", item: b.widget }], {
        date: "2026-06-01",
      });
      await invoice(s, b, "purchase", [{ quantity: "10", unit: "20.00", item: b.widget }], { date: "2026-06-02" }); // average now 15.00
      const n = await saveNote(s, bill, [{ line: 1, mode: "quantity", quantity: "5" }], {
        reason: "Defective, sent back",
      });
      await post(s, n);
      expect(await movementRows(s, n)).toEqual([["purchase_return", "Widget", "0.000", "5.000", "0.00", "50.00"]]);
      expect(await position(s, b, b.widget)).toEqual(["15.000", "250.00"]); // 300 - 50
      expect(await stockEqualsLedger(s, b)).toEqual({ stock: "250.00", ledger: "250.00" });
    });
  });

  it("debit note, FIFO: the bill's own layer is taken first, then the oldest", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s, { valuation: "fifo" });
      await invoice(s, b, "purchase", [{ quantity: "4", unit: "10.00", item: b.widget }], { date: "2026-06-01" });
      const bill = await invoice(s, b, "purchase", [{ quantity: "4", unit: "20.00", item: b.widget }], {
        date: "2026-06-02",
      });
      const n = await saveNote(s, bill, [{ line: 1, mode: "quantity", quantity: "3" }], {
        reason: "Defective, sent back",
      });
      await post(s, n);
      expect(await movementRows(s, n)).toEqual([["purchase_return", "Widget", "0.000", "3.000", "0.00", "60.00"]]);
      // the bill's own layer goes first: 3 of its 4 units at 80.00 x 3/4 = 60.00; the older layer is untouched
      await s.admin();
      const layers = await s.q<{ qty: string; val: string }>(
        `SELECT qty_remaining::text AS qty, value_remaining::text AS val FROM app.stock_layers
          WHERE company_id = $1 AND item_id = $2 AND qty_remaining > 0 ORDER BY seq`,
        [b.company, b.widget],
      );
      expect(layers.map((l) => [l.qty, l.val])).toEqual([
        ["4.000", "40.00"],
        ["1.000", "20.00"],
      ]);
      expect(await stockEqualsLedger(s, b)).toEqual({ stock: "60.00", ledger: "60.00" });
    });
  });

  it("debit note: goods sent back above the quantity on hand are refused (kg_negative_stock) unless negative stock is allowed", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const bill = await invoice(s, b, "purchase", [{ quantity: "10", unit: "10.00", item: b.widget }], {
        date: "2026-06-01",
      });
      await invoice(s, b, "sales", [{ quantity: "8", unit: "30.00", item: b.widget }], { date: "2026-06-10" }); // 2 left
      const n = await saveNote(s, bill, [{ line: 1, mode: "quantity", quantity: "5" }], {
        reason: "Defective, sent back",
      });
      expect(await tryPost(s, n)).toBe("kg_negative_stock");
      // nothing was written: still a draft, no movement, no number consumed
      expect((await s.one<{ status: string }>("SELECT status FROM app.vouchers WHERE id = $1", [n])).status).toBe(
        "draft",
      );
      const ok = await saveNote(s, bill, [{ line: 1, mode: "quantity", quantity: "2" }], {
        reason: "Defective, sent back",
      });
      expect(await post(s, ok)).toBe("1"); // the refused attempt left no gap
    });
  });

  it("debit note with negative stock allowed: the fixed original price leaves; the position may go below zero", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s, { negative: "allowed" });
      const bill = await invoice(s, b, "purchase", [{ quantity: "10", unit: "10.00", item: b.widget }], {
        date: "2026-06-01",
      });
      await invoice(s, b, "sales", [{ quantity: "8", unit: "30.00", item: b.widget }], { date: "2026-06-10" });
      const n = await saveNote(s, bill, [{ line: 1, mode: "quantity", quantity: "5" }], {
        reason: "Defective, sent back",
      });
      await post(s, n);
      expect((await position(s, b, b.widget))[0]).toBe("-3.000");
      expect(await stockEqualsLedger(s, b).then((r) => r.stock === r.ledger)).toBe(true);
    });
  });

  it("reversing a credit note takes the returned goods out again at the recorded cost; reversing a debit note puts them back", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await sold(s, b);
      const credit = await saveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "2" }]);
      await post(s, credit);
      expect(await position(s, b, b.widget)).toEqual(["9.000", "29.97"]);
      const r1 = await reverse(s, credit);
      expect(await position(s, b, b.widget)).toEqual(["7.000", "23.31"]);
      expect((await movementRows(s, r1.id))[0]).toEqual(["reversal", "Widget", "0.000", "2.000", "0.00", "6.66"]);
      const bill = await invoice(s, b, "purchase", [{ quantity: "5", unit: "4.00", item: b.bolt }], {
        date: "2026-06-11",
      });
      const debit = await saveNote(s, bill, [{ line: 1, mode: "quantity", quantity: "2" }], {
        reason: "Sent back, wrong size",
      });
      await post(s, debit);
      expect(await position(s, b, b.bolt)).toEqual(["3.000", "12.00"]);
      const r2 = await reverse(s, debit);
      expect(await position(s, b, b.bolt)).toEqual(["5.000", "20.00"]);
      expect((await movementRows(s, r2.id))[0]).toEqual(["reversal", "Bolt", "2.000", "0.000", "8.00", "0.00"]);
      expect(await stockEqualsLedger(s, b).then((r) => r.stock === r.ledger)).toBe(true);
      expect(await booksBalance(s, b)).toBe(true);
    });
  });

  it("reversing a credit note whose goods were sold on is refused when negative stock is not allowed (like reversing a purchase)", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      await invoice(s, b, "purchase", [{ quantity: "3", unit: "10.00", item: b.widget }], { date: "2026-06-01" });
      const inv = await invoice(s, b, "sales", [{ quantity: "3", unit: "50.00", item: b.widget }], {
        date: "2026-06-10",
      });
      const credit = await saveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "3" }]);
      await post(s, credit);
      await invoice(s, b, "sales", [{ quantity: "3", unit: "50.00", item: b.widget }], { date: "2026-06-22" }); // sold the returned goods again
      expect(await s.kg(REVERSE, [credit, "Entered in error", "2026-06-30"])).toBe("kg_negative_stock");
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("caps: the live notes of an original line never exceed it (quantity and amount, both modes), under a lock", () => {
  /** A sales invoice with one goods line: 10 units at 10.00 (amount 100.00), after buying the stock. */
  async function goodsInvoice(s: Scenario, b: NoteBooks) {
    await invoice(s, b, "purchase", [{ quantity: "20", unit: "2.00", item: b.widget }], { date: "2026-06-01" });
    return invoice(s, b, "sales", [{ quantity: "10", unit: "10.00", item: b.widget }], { date: "2026-06-10" });
  }

  it("quantity: 6 + 5 of 10 is refused already when the second draft is saved; 6 + 4 is accepted", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await goodsInvoice(s, b);
      await post(s, await saveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "6" }]));
      expect(await trySaveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "5" }])).toBe(
        "kg_note_exceeds_original",
      );
      expect(await trySaveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "4" }])).toBe("OK");
    });
  });

  it("amount: an allowance of 60.00 and then 50.00 on a 100.00 line is refused; 40.00 is accepted and uses the line up", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      await post(s, await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "60.00" }]));
      expect(await trySaveNote(s, inv, [{ line: 1, mode: "amount", amount: "50.00" }])).toBe(
        "kg_note_exceeds_original",
      );
      const last = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "40.00" }]);
      await post(s, last);
      expect(await trySaveNote(s, inv, [{ line: 1, mode: "amount", amount: "1.00" }])).toBe("kg_note_exceeds_original");
    });
  });

  it("mixed modes share the amount of the line: 2 units (20.00) then an allowance of 85.00 on 100.00 is refused, 80.00 is accepted; then even one unit is refused", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await goodsInvoice(s, b);
      await post(s, await saveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "2" }]));
      expect(await trySaveNote(s, inv, [{ line: 1, mode: "amount", amount: "85.00" }])).toBe(
        "kg_note_exceeds_original",
      );
      await post(s, await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "80.00" }]));
      // 100.00 is used: even one unit more is refused, although only 2 of 10 units came back
      expect(await trySaveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "1" }])).toBe(
        "kg_note_exceeds_original",
      );
    });
  });

  it("two lines of ONE note are checked together against the same original line", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await goodsInvoice(s, b);
      expect(
        await trySaveNote(s, inv, [
          { line: 1, mode: "quantity", quantity: "6" },
          { line: 1, mode: "amount", amount: "50.00" },
        ]),
      ).toBe("kg_note_exceeds_original"); // 60.00 + 50.00 > 100.00
      expect(
        await trySaveNote(s, inv, [
          { line: 1, mode: "quantity", quantity: "6" },
          { line: 1, mode: "amount", amount: "40.00" },
        ]),
      ).toBe("OK");
    });
  });

  it("drafts do not count: two drafts for the whole line both save; the first posts, the second is then refused at posting and stays a draft", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await goodsInvoice(s, b);
      const first = await saveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "10" }]);
      const second = await saveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "10" }]);
      expect(await post(s, first)).toBe("1");
      expect(await tryPost(s, second)).toBe("kg_note_exceeds_original");
      expect((await s.one<{ status: string }>("SELECT status FROM app.vouchers WHERE id = $1", [second])).status).toBe(
        "draft",
      );
      // nothing of the refused posting stays: no stock movement
      expect(await movementRows(s, second)).toEqual([]);
    });
  });

  it("a reversed note frees its capacity", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await goodsInvoice(s, b);
      const full = await saveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "10" }]);
      await post(s, full);
      expect(await trySaveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "1" }])).toBe(
        "kg_note_exceeds_original",
      );
      await reverse(s, full);
      const again = await saveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "10" }]);
      expect(await post(s, again)).toBe("3"); // the reversal voucher took number 2 of the same series
    });
  });

  it("the cap is per ORIGINAL line: a full note on line 1 leaves line 2 untouched", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [
        { quantity: "1", unit: "100.00" },
        { quantity: "1", unit: "50.00" },
      ]);
      await post(s, await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "100.00" }]));
      expect(await trySaveNote(s, inv, [{ line: 1, mode: "amount", amount: "1.00" }])).toBe("kg_note_exceeds_original");
      expect(await trySaveNote(s, inv, [{ line: 2, mode: "amount", amount: "50.00" }])).toBe("OK");
    });
  });
});

describe("input: the lines are decimal strings against original lines; everything else is copied from the original", () => {
  it("a quantity that does not give an exact amount at the original rate is refused (kg_line_amount_inexact)", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      await invoice(s, b, "purchase", [{ quantity: "10", unit: "1.00", item: b.widget }], { date: "2026-06-01" });
      const inv = await invoice(s, b, "sales", [{ quantity: "3", unit: "3.33", item: b.widget }], {
        date: "2026-06-10",
      });
      expect(await trySaveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "0.5" }])).toBe(
        "kg_line_amount_inexact",
      ); // 1.665
      expect(await trySaveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "0.500" }])).toBe(
        "kg_line_amount_inexact",
      );
      expect(await trySaveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "2" }])).toBe("OK"); // 6.66
    });
  });

  it("goods mode needs an item line; an allowance carries no quantity", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "5", unit: "10.00" }]); // a service line, no item
      expect(await trySaveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "1" }])).toBe("kg_note_lines_invalid");
      const bad = (extra: Record<string, unknown>) =>
        s.kg(SAVE_NOTE, [
          null,
          inv,
          "2026-06-20",
          "A valid reason",
          JSON.stringify([{ original_line_no: 1, mode: "amount", ...extra }]),
          null,
        ]);
      expect(await bad({ amount: "10.00", quantity: "1" })).toBe("kg_note_lines_invalid");
    });
  });

  it("malformed input is refused with the matching token", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      const lines = (l: unknown) =>
        s.kg(SAVE_NOTE, [
          null,
          inv,
          "2026-06-20",
          "A valid reason",
          typeof l === "string" ? l : JSON.stringify(l),
          null,
        ]);
      const one = (o: Record<string, unknown>) => [{ original_line_no: 1, mode: "amount", amount: "10.00", ...o }];
      expect(await lines(one({ amount: 10 }))).toBe("kg_invalid_amount"); // a JSON number, never accepted for money
      expect(await lines(one({ amount: "10.005" }))).toBe("kg_invalid_amount");
      expect(await lines(one({ amount: "-5.00" }))).toBe("kg_invalid_amount");
      expect(await lines(one({ amount: "1e2" }))).toBe("kg_invalid_amount");
      expect(await lines(one({ amount: "0.00" }))).toBe("kg_line_amount_zero");
      expect(await lines(one({ amount: null }))).toBe("kg_invalid_amount");
      expect(await lines(one({ mode: "bogus" }))).toBe("kg_note_lines_invalid");
      expect(await lines(one({ original_line_no: 9 }))).toBe("kg_note_lines_invalid"); // no such original line
      expect(await lines(one({ original_line_no: "x" }))).toBe("kg_note_lines_invalid");
      expect(await lines(one({ original_line_no: 1.5 }))).toBe("kg_note_lines_invalid");
      expect(await lines([])).toBe("kg_note_lines_invalid");
      expect(await lines('{"a":1}')).toBe("kg_note_lines_invalid");
      expect(await lines(["x"])).toBe("kg_note_lines_invalid");
      expect(await lines([...one({}), ...one({})])).toBe("kg_note_lines_invalid"); // the same line and mode twice
      expect(await lines(Array.from({ length: 101 }, () => one({})[0]))).toBe("kg_note_lines_invalid");
      expect(await lines(one({}))).toBe("OK");
    });
  });

  it("a goods quantity must be a decimal string of at most three decimals", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      await invoice(s, b, "purchase", [{ quantity: "10", unit: "1.00", item: b.widget }], { date: "2026-06-01" });
      const inv = await invoice(s, b, "sales", [{ quantity: "4", unit: "10.00", item: b.widget }], {
        date: "2026-06-10",
      });
      const q = (quantity: unknown) =>
        s.kg(SAVE_NOTE, [
          null,
          inv,
          "2026-06-20",
          "A valid reason",
          JSON.stringify([{ original_line_no: 1, mode: "quantity", quantity }]),
          null,
        ]);
      expect(await q(1)).toBe("kg_invalid_quantity");
      expect(await q("1.0001")).toBe("kg_invalid_quantity");
      expect(await q("0")).toBe("kg_invalid_quantity");
      expect(await q("-1")).toBe("kg_invalid_quantity");
      expect(await q("abc")).toBe("kg_invalid_quantity");
      expect(await q("1.5")).toBe("OK"); // 15.00
    });
  });

  it("the reason is required: 5 to 200 characters after trimming, no control characters", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      const lines = [{ line: 1, mode: "amount" as const, amount: "10.00" }];
      for (const bad of ["", "    ", "abcd", "  abcd  ", "x".repeat(201), "line\nbreak", "tab\there"]) {
        expect(await trySaveNote(s, inv, lines, { reason: bad }), JSON.stringify(bad)).toBe("kg_note_reason_required");
      }
      for (const good of ["abcde", "  abcde  ", "x".repeat(200)]) {
        expect(await trySaveNote(s, inv, lines, { reason: good }), JSON.stringify(good)).toBe("OK");
      }
      const id = await saveNote(s, inv, lines, { reason: "   Damaged in transit   " });
      expect(
        (await s.one<{ reason: string }>("SELECT reason FROM app.credit_debit_notes WHERE voucher_id = $1", [id]))
          .reason,
      ).toBe("Damaged in transit");
    });
  });

  it("the date must be a valid date; an idempotency key must look like one", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      const lines = [{ line: 1, mode: "amount" as const, amount: "10.00" }];
      const json = noteArgs(inv, lines)[4];
      expect(await s.kg(SAVE_NOTE, [null, inv, null, "A valid reason", json, null])).toBe("kg_invalid_date");
      expect(await s.kg(SAVE_NOTE, [null, inv, "1999-12-31", "A valid reason", json, null])).toBe("kg_invalid_date");
      expect(await trySaveNote(s, inv, lines, { key: "short" })).toBe("kg_invalid_argument");
      expect(await trySaveNote(s, inv, lines, { key: "has space in it" })).toBe("kg_invalid_argument");
      expect(await trySaveNote(s, inv, lines, { key: "good-key-0001" })).toBe("OK");
    });
  });

  it("a repeated submission with the same key returns the same note and creates nothing more; a key used by an invoice is a conflict", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      const lines = [{ line: 1, mode: "amount" as const, amount: "10.00" }];
      const a = await saveNote(s, inv, lines, { key: "note-key-0001" });
      const again = await saveNote(s, inv, lines, { key: "note-key-0001" });
      expect(again).toBe(a);
      expect((await s.one<{ n: string }>("SELECT count(*)::text AS n FROM app.credit_debit_notes")).n).toBe("1");
      await s.one("SELECT app.save_invoice_draft($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10) AS id", [
        null,
        "sales",
        b.customer,
        "2026-06-15",
        null,
        null,
        null,
        JSON.stringify([{ description: "Service", quantity: "1", rate: "5.00", ledger_id: b.sales }]),
        "invoice-key-0001",
        null,
      ]);
      expect(await trySaveNote(s, inv, lines, { key: "invoice-key-0001" })).toBe("kg_conflict");
    });
  });

  it("a debit note cannot reduce the price of stocked goods (no value-only stock movement exists): kg_note_amount_on_stock_line; a service line of a bill can", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const bill = await invoice(s, b, "purchase", [
        { quantity: "10", unit: "5.00", item: b.widget },
        { quantity: "1", unit: "40.00" },
      ]);
      expect(await trySaveNote(s, bill, [{ line: 1, mode: "amount", amount: "5.00" }])).toBe(
        "kg_note_amount_on_stock_line",
      );
      expect(await trySaveNote(s, bill, [{ line: 2, mode: "amount", amount: "5.00" }])).toBe("OK");
    });
  });

  it("a debit note's quantity is capped by the quantity bought", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const bill = await invoice(s, b, "purchase", [{ quantity: "10", unit: "5.00", item: b.widget }]);
      expect(await trySaveNote(s, bill, [{ line: 1, mode: "quantity", quantity: "11" }])).toBe(
        "kg_note_exceeds_original",
      );
      expect(await trySaveNote(s, bill, [{ line: 1, mode: "quantity", quantity: "10" }])).toBe("OK");
    });
  });
});

describe("the original: only a posted, not reversed sales invoice (credit note) or purchase bill (debit note)", () => {
  it("a draft invoice, a reversed invoice, a reversal voucher, another note, a plain voucher and a missing id are all refused", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const lines = [{ line: 1, mode: "amount" as const, amount: "10.00" }];
      const draft = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }], { post: false });
      expect(await trySaveNote(s, draft, lines)).toBe("kg_note_original_unavailable");
      const reversed = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      const reversal = await reverse(s, reversed);
      expect(await trySaveNote(s, reversed, lines)).toBe("kg_note_original_unavailable");
      expect(await trySaveNote(s, reversal.id, lines)).toBe("kg_not_found"); // a reversal has no invoice header
      const good = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      const note = await saveNote(s, good, lines);
      await post(s, note);
      expect(await trySaveNote(s, note, lines)).toBe("kg_not_found"); // a note is not an original
      await s.admin();
      const journal = (
        await s.one<{ id: string }>(
          "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'journal','2026-06-01') RETURNING id",
          [b.company],
        )
      ).id;
      await s.as(b.user.id, b.company);
      expect(await trySaveNote(s, journal, lines)).toBe("kg_not_found");
      expect(await trySaveNote(s, "00000000-0000-4000-8000-000000000000", lines)).toBe("kg_not_found");
      expect(await s.kg(SAVE_NOTE, [null, null, "2026-06-20", "A valid reason", noteArgs(good, lines)[4], null])).toBe(
        "kg_not_found",
      );
    });
  });

  it("the kind follows the original: an invoice gives a credit note, a bill a debit note; the party is the original's", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      const bill = await invoice(s, b, "purchase", [{ quantity: "1", unit: "100.00" }]);
      const lines = [{ line: 1, mode: "amount" as const, amount: "10.00" }];
      const credit = await saveNote(s, inv, lines);
      const debit = await saveNote(s, bill, lines);
      const rows = await s.q<{ voucher_id: string; kind: string; party_ledger_id: string; type: string }>(
        `SELECT n.voucher_id, n.kind, n.party_ledger_id, v.voucher_type AS type FROM app.credit_debit_notes n
           JOIN app.vouchers v ON v.id = n.voucher_id WHERE n.voucher_id = ANY($1::uuid[])`,
        [[credit, debit]],
      );
      const by = new Map(rows.map((r) => [r.voucher_id, r]));
      expect(by.get(credit)).toMatchObject({ kind: "credit_note", type: "credit_note", party_ledger_id: b.customer });
      expect(by.get(debit)).toMatchObject({ kind: "debit_note", type: "debit_note", party_ledger_id: b.supplier });
      const narration = async (id: string) =>
        (await s.one<{ narration: string }>("SELECT narration FROM app.vouchers WHERE id = $1", [id])).narration;
      expect(await narration(credit)).toMatch(/^Credit note against invoice /);
      expect(await narration(debit)).toMatch(/^Debit note against bill /);
    });
  });

  it("a note cannot be dated before its original (kg_note_date_before_original), at saving", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }], { date: "2026-06-15" });
      const lines = [{ line: 1, mode: "amount" as const, amount: "10.00" }];
      expect(await trySaveNote(s, inv, lines, { date: "2026-06-14" })).toBe("kg_note_date_before_original");
      expect(await trySaveNote(s, inv, lines, { date: "2026-06-15" })).toBe("OK"); // the same day is allowed
      // an edit of a draft to an earlier date is refused too
      const draft = await saveNote(s, inv, lines, { date: "2026-06-16" });
      expect(await trySaveNote(s, inv, lines, { id: draft, date: "2026-06-01" })).toBe("kg_note_date_before_original");
    });
  });

  it("an original that is reversed AFTER a draft note was saved: the draft can no longer be posted", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      const draft = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }]);
      await reverse(s, inv); // only a DRAFT note exists, so the original may be reversed
      expect(await tryPost(s, draft)).toBe("kg_note_original_unavailable");
    });
  });

  it("an original that still has a live note cannot be reversed (kg_original_has_notes); reverse the note first, then the original", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      const note = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }]);
      await post(s, note);
      expect(await s.kg(REVERSE, [inv, "Entered in error", "2026-06-30"])).toBe("kg_original_has_notes");
      await reverse(s, note);
      expect(await s.kg(REVERSE, [inv, "Entered in error", "2026-06-30"])).toBe("OK");
      expect(await booksBalance(s, b)).toBe(true);
    });
  });
});

describe("lifecycle: numbering, discard, reversal, replacement, locked year", () => {
  it("each type has its own gapless series per financial year; a refused posting consumes no number", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      const bill = await invoice(s, b, "purchase", [{ quantity: "1", unit: "100.00" }]);
      const credit = (n: string) => saveNote(s, inv, [{ line: 1, mode: "amount", amount: n }]);
      expect(await post(s, await credit("10.00"))).toBe("1");
      expect(await post(s, await credit("10.00"))).toBe("2");
      expect(await post(s, await saveNote(s, bill, [{ line: 1, mode: "amount", amount: "10.00" }]))).toBe("1");
      const over1 = await credit("50.00");
      const over2 = await credit("50.00");
      expect(await post(s, over1)).toBe("3");
      expect(await tryPost(s, over2)).toBe("kg_note_exceeds_original"); // 10 + 10 + 50 + 50 > 100
      expect(await post(s, await credit("30.00"))).toBe("4");
      const seq = await s.q<{ voucher_type: string; last_number: string }>(
        "SELECT voucher_type, last_number::text FROM app.voucher_sequences WHERE company_id = $1 AND voucher_type IN ('credit_note','debit_note') ORDER BY voucher_type",
        [b.company],
      );
      expect(seq).toEqual([
        { voucher_type: "credit_note", last_number: "4" },
        { voucher_type: "debit_note", last_number: "1" },
      ]);
    });
  });

  it("the number format can be set per note type", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      await s.one("SELECT app.set_voucher_number_format('credit_note','CN-',4)");
      await s.one("SELECT app.set_voucher_number_format('debit_note','DN/',3)");
      expect(await s.kg("SELECT app.set_voucher_number_format('bogus','X',3)")).toBe("kg_invalid_voucher_type");
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      const bill = await invoice(s, b, "purchase", [{ quantity: "1", unit: "100.00" }]);
      expect(await post(s, await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }]))).toBe("CN-0001");
      expect(await post(s, await saveNote(s, bill, [{ line: 1, mode: "amount", amount: "10.00" }]))).toBe("DN/001");
    });
  });

  it("a draft is edited in place (lines replaced, postings rebuilt); its original and kind never change", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [
        { quantity: "1", unit: "100.00", rate: "18" },
        { quantity: "1", unit: "200.00" },
      ]);
      const other = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      const id = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "50.00" }]);
      expect(await noteHeader(s, id)).toMatchObject({ total: "59.00", tax_total: "9.00" });
      const edit = [{ line: 2, mode: "amount" as const, amount: "20.00" }];
      const edited = await saveNote(s, inv, edit, { id, date: "2026-06-25", reason: "Allowance agreed" });
      expect(edited).toBe(id);
      expect(await noteHeader(s, id)).toMatchObject({
        total: "20.00",
        tax_total: "0.00",
        gst_taxed: false,
        place_of_supply: null,
      });
      expect(await noteTaxRows(s, id)).toEqual([]);
      expect(await ledgerRows(s, b, id)).toEqual([
        ["Customer", "0.00", "20.00", "normal"],
        ["Sales", "20.00", "0.00", "normal"],
      ]);
      const lines = await s.q<{ line_no: number; original_line_no: number }>(
        "SELECT line_no, original_line_no FROM app.credit_debit_note_lines WHERE voucher_id = $1",
        [id],
      );
      expect(lines).toEqual([{ line_no: 1, original_line_no: 2 }]);
      expect(
        (await s.one<{ voucher_date: string }>("SELECT voucher_date::text FROM app.vouchers WHERE id = $1", [id]))
          .voucher_date,
      ).toBe("2026-06-25");
      // another original is refused; leaving the original out when editing is fine
      expect(await trySaveNote(s, other, [{ line: 1, mode: "amount", amount: "5.00" }], { id })).toBe("kg_immutable");
      expect(await s.kg(SAVE_NOTE, [id, null, "2026-06-25", "A valid reason", noteArgs(inv, edit)[4], null])).toBe(
        "OK",
      );
    });
  });

  it("a posted note is never edited in place (kg_voucher_immutable)", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      const id = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }]);
      await post(s, id);
      expect(await trySaveNote(s, inv, [{ line: 1, mode: "amount", amount: "20.00" }], { id })).toBe(
        "kg_voucher_immutable",
      );
    });
  });

  it("a draft is discarded like any other voucher and cannot be posted or edited afterwards", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      const id = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }]);
      await s.one("SELECT app.discard_voucher_draft($1)", [id]);
      expect((await s.one<{ status: string }>("SELECT status FROM app.vouchers WHERE id = $1", [id])).status).toBe(
        "discarded",
      );
      expect(await tryPost(s, id)).not.toBe("OK");
      expect(await trySaveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }], { id })).toBe(
        "kg_voucher_immutable",
      );
    });
  });

  it("a reversal is a new posted voucher of the same type with the sides swapped; the original note and its header stay", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "1000.00", rate: "18" }]);
      const note = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "500.00" }]);
      await post(s, note);
      const rev = await reverse(s, note);
      expect(await ledgerRows(s, b, rev.id)).toEqual([
        ["Customer", "590.00", "0.00", "normal"],
        ["Sales", "0.00", "500.00", "normal"],
        ["OutCGST", "0.00", "45.00", "tax"],
        ["OutSGST", "0.00", "45.00", "tax"],
      ]);
      const v = await s.one<{ status: string; voucher_type: string }>(
        "SELECT status, voucher_type FROM app.vouchers WHERE id = $1",
        [rev.id],
      );
      expect(v).toEqual({ status: "posted", voucher_type: "credit_note" });
      expect((await s.q("SELECT 1 FROM app.credit_debit_notes WHERE voucher_id = $1", [rev.id])).length).toBe(0); // the reversal has no header
      expect((await s.q("SELECT 1 FROM app.credit_debit_notes WHERE voucher_id = $1", [note])).length).toBe(1);
      expect(await balanceOf(s, b, b.customer)).toBe("1180.00");
      expect(await balanceOf(s, b, b.outCgst)).toBe("-90.00");
      expect(await s.kg(REVERSE, [note, "Entered in error", "2026-06-30"])).not.toBe("OK"); // never twice
      expect(await s.kg(REVERSE, [rev.id, "Entered in error", "2026-06-30"])).not.toBe("OK"); // a reversal is not reversed
    });
  });

  it("the replacement of a reversed note copies header, lines and tax lines and posts as a new note", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [
        { quantity: "1", unit: "100.00", rate: "18" },
        { quantity: "1", unit: "50.00", rate: "5" },
      ]);
      const note = await saveNote(s, inv, [
        { line: 1, mode: "amount", amount: "40.00" },
        { line: 2, mode: "amount", amount: "20.00" },
      ]);
      await post(s, note);
      expect(await s.kg(REPLACE, [note])).toBe("kg_original_not_reversed");
      await reverse(s, note);
      const repl = (await s.one<{ id: string }>(REPLACE, [note])).id;
      expect(await noteHeader(s, repl)).toEqual(await noteHeader(s, note));
      expect(await noteTaxRows(s, repl)).toEqual(await noteTaxRows(s, note));
      expect(await ledgerRows(s, b, repl)).toEqual(await ledgerRows(s, b, note));
      const copy = async (id: string) =>
        s.q(
          "SELECT original_line_no, mode, amount::text, tax_rate_percent::text FROM app.credit_debit_note_lines WHERE voucher_id = $1 ORDER BY line_no",
          [id],
        );
      expect(await copy(repl)).toEqual(await copy(note));
      expect(
        (await s.one<{ r: string }>("SELECT replaces_voucher_id::text AS r FROM app.vouchers WHERE id = $1", [repl])).r,
      ).toBe(note);
      expect(await s.kg(REPLACE, [note])).toBe("kg_replacement_exists");
      // the replacement is posted like any note: the reversed note freed its capacity
      expect(await post(s, repl)).toBe("3"); // note 1, its reversal 2, the replacement 3
      expect(await booksBalance(s, b)).toBe(true);
    });
  });

  it("the replacement of a reversed STOCK note is posted again with the cost recomputed, not copied", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      await invoice(s, b, "purchase", [{ quantity: "10", unit: "3.00", item: b.widget }], { date: "2026-06-01" });
      const inv = await invoice(s, b, "sales", [{ quantity: "4", unit: "20.00", item: b.widget }], {
        date: "2026-06-10",
      });
      const note = await saveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "2" }]);
      await post(s, note);
      await reverse(s, note);
      const repl = (await s.one<{ id: string }>(REPLACE, [note])).id;
      expect((await ledgerRows(s, b, repl)).map((r) => r[3])).toEqual(["normal", "normal"]); // no stored cost pair on a draft
      await post(s, repl);
      expect(await movementRows(s, repl)).toEqual([["sale_return", "Widget", "2.000", "0.000", "6.00", "0.00"]]);
      expect(await stockEqualsLedger(s, b)).toEqual({ stock: "24.00", ledger: "24.00" });
    });
  });

  it("a locked financial year refuses posting and reversing a note", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      const a = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }]);
      const c = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }]);
      await post(s, c);
      const fy = (await s.one<{ id: string }>("SELECT id FROM app.financial_years WHERE company_id = $1", [b.company]))
        .id;
      await s.one("SELECT app.set_financial_year_status($1,'locked',NULL) AS x", [fy]);
      expect(await tryPost(s, a)).toBe("kg_fy_locked");
      expect(await s.kg(REVERSE, [c, "Entered in error", "2026-06-30"])).toBe("kg_fy_locked");
    });
  });

  it("a note in another financial year than its original is allowed and numbered in ITS year", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      await s.one("SELECT app.create_financial_year('2027-28','2027-04-01','2028-03-31') AS id");
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }], { date: "2026-06-15" });
      const n = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }], { date: "2027-05-02" });
      expect(await post(s, n)).toBe("1");
      const m = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }], { date: "2026-07-02" });
      expect(await post(s, m)).toBe("1"); // 2026-27 has its own series
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("direct SQL: the database itself refuses what the functions never do", () => {
  /** A taxed sales invoice with a goods line and a service line, a posted credit note (goods) and a draft one (service). */
  async function arrange(s: Scenario) {
    const b = await noteBooks(s);
    await invoice(s, b, "purchase", [{ quantity: "10", unit: "10.00", item: b.widget }], { date: "2026-06-01" });
    const inv = await invoice(s, b, "sales", [
      { quantity: "4", unit: "100.00", item: b.widget, rate: "18" },
      { quantity: "1", unit: "50.00" },
    ]);
    const posted = await saveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "1" }]);
    await post(s, posted);
    const draft = await saveNote(s, inv, [{ line: 2, mode: "amount", amount: "10.00" }]);
    return { b, inv, posted, draft };
  }

  it("the application role has no direct write access to any note table (only the functions write)", async () => {
    await scenario(async (s) => {
      const { posted } = await arrange(s);
      for (const sql of [
        "UPDATE app.credit_debit_notes SET reason = 'tampered note' WHERE voucher_id = $1",
        "DELETE FROM app.credit_debit_notes WHERE voucher_id = $1",
        "UPDATE app.credit_debit_note_lines SET amount = 1.00 WHERE voucher_id = $1",
        "DELETE FROM app.credit_debit_note_lines WHERE voucher_id = $1",
        "UPDATE app.credit_debit_note_tax_lines SET taxable = 1.00 WHERE voucher_id = $1",
        "DELETE FROM app.credit_debit_note_tax_lines WHERE voucher_id = $1",
      ]) {
        expect(await s.kg(sql, [posted]), sql).toBe("42501");
      }
      for (const table of ["credit_debit_notes", "credit_debit_note_lines", "credit_debit_note_tax_lines"]) {
        expect(await s.kg(`TRUNCATE app.${table}`), table).toBe("42501");
      }
      for (const sql of [
        "INSERT INTO app.credit_debit_notes (voucher_id, company_id, kind, original_voucher_id, party_ledger_id, reason, subtotal, round_off, total) VALUES ($1, app.current_company_id(), 'credit_note', $1, $1, 'forged note', 1, 0, 1)",
        "INSERT INTO app.credit_debit_note_lines (voucher_id, line_no, company_id, original_voucher_id, original_line_no, mode, description, amount, ledger_id) VALUES ($1, 9, app.current_company_id(), $1, 1, 'amount', 'x', 1, $1)",
        "INSERT INTO app.credit_debit_note_tax_lines (voucher_id, rate_percent, company_id, taxable, cgst, sgst, igst) VALUES ($1, 5, app.current_company_id(), 1, 0, 0, 0)",
      ]) {
        expect(await s.kg(sql, [posted]), sql).toBe("42501");
      }
    });
  });

  it("even a superuser with triggers on cannot change a posted note: nothing is updated, deleted or truncated", async () => {
    await scenario(async (s) => {
      const { posted } = await arrange(s);
      await s.admin({ triggers: true });
      await s.q("SET CONSTRAINTS ALL IMMEDIATE");
      const t = async (sql: string) => s.kg(sql, [posted]);
      expect(await t("UPDATE app.credit_debit_notes SET reason = 'tampered note' WHERE voucher_id = $1")).toBe(
        "kg_voucher_immutable",
      );
      expect(
        await t(
          "UPDATE app.credit_debit_notes SET total = 1.00, subtotal = 1.00, tax_total = 0.00, round_off = 0.00 WHERE voucher_id = $1",
        ),
      ).toBe("kg_voucher_immutable");
      expect(await t("DELETE FROM app.credit_debit_notes WHERE voucher_id = $1")).toBe("kg_no_delete");
      expect(await t("UPDATE app.credit_debit_note_lines SET amount = 1.00 WHERE voucher_id = $1")).toBe(
        "kg_voucher_immutable",
      );
      expect(await t("DELETE FROM app.credit_debit_note_lines WHERE voucher_id = $1")).toBe("kg_voucher_immutable");
      expect(await t("UPDATE app.credit_debit_note_tax_lines SET taxable = 1.00 WHERE voucher_id = $1")).toBe(
        "kg_voucher_immutable",
      );
      expect(await t("DELETE FROM app.credit_debit_note_tax_lines WHERE voucher_id = $1")).toBe("kg_voucher_immutable");
      expect(
        await t(
          `INSERT INTO app.credit_debit_note_lines (voucher_id, line_no, company_id, original_voucher_id, original_line_no, mode, description, amount, ledger_id)
           SELECT voucher_id, 9, company_id, original_voucher_id, 2, 'amount', 'extra', 1.00, ledger_id FROM app.credit_debit_note_lines WHERE voucher_id = $1 LIMIT 1`,
        ),
      ).toBe("kg_voucher_immutable");
      for (const table of ["credit_debit_notes", "credit_debit_note_lines", "credit_debit_note_tax_lines"]) {
        expect(await s.kg(`TRUNCATE app.${table} CASCADE`), table).toBe("kg_no_delete");
      }
    });
  });

  it("a draft is editable only through the function: its identity is fixed, nothing is deleted, the table checks bind", async () => {
    await scenario(async (s) => {
      const { b, inv, draft } = await arrange(s);
      await s.admin({ triggers: true });
      await s.q("SET CONSTRAINTS ALL IMMEDIATE");
      const t = (sql: string, params: unknown[] = [draft]) => s.kg(sql, params);
      expect(await t("DELETE FROM app.credit_debit_notes WHERE voucher_id = $1")).toBe("kg_no_delete");
      expect(await t("UPDATE app.credit_debit_notes SET kind = 'debit_note' WHERE voucher_id = $1")).toBe(
        "kg_immutable",
      );
      expect(
        await t(
          "UPDATE app.credit_debit_notes SET original_voucher_id = (SELECT voucher_id FROM app.invoices WHERE voucher_id <> $2 LIMIT 1) WHERE voucher_id = $1",
          [draft, inv],
        ),
      ).toBe("kg_immutable");
      expect(
        await t("UPDATE app.credit_debit_notes SET party_ledger_id = $2 WHERE voucher_id = $1", [draft, b.supplier]),
      ).toBe("kg_immutable");
      expect(await t("UPDATE app.credit_debit_note_lines SET description = 'tamper' WHERE voucher_id = $1")).toBe(
        "kg_immutable",
      );
      // the table checks: CA-12 total, reason, GST snapshot shape
      expect(await t("UPDATE app.credit_debit_notes SET total = 11.00 WHERE voucher_id = $1")).toBe("23514");
      expect(await t("UPDATE app.credit_debit_notes SET reason = 'abc' WHERE voucher_id = $1")).toBe("23514");
      expect(await t("UPDATE app.credit_debit_notes SET reason = ' padded reason ' WHERE voucher_id = $1")).toBe(
        "23514",
      );
      expect(await t("UPDATE app.credit_debit_notes SET gst_taxed = true WHERE voucher_id = $1")).toBe("23514");
      expect(
        await t(
          "UPDATE app.credit_debit_notes SET tax_total = 1.00, total = 11.00, round_off = 0.00 WHERE voucher_id = $1",
        ),
      ).toBe("23514"); // untaxed note with tax
    });
  });

  it("a header needs a voucher of its own type, an original of the matching kind and the original's party", async () => {
    await scenario(async (s) => {
      const { b, inv } = await arrange(s);
      const bill = await invoice(s, b, "purchase", [{ quantity: "1", unit: "100.00" }]);
      await s.admin({ triggers: true });
      const mkVoucher = async (type: string) =>
        (
          await s.one<{ id: string }>(
            "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,$2,'2026-06-20') RETURNING id",
            [b.company, type],
          )
        ).id;
      const header = (id: string, kind: string, original: string, party: string) =>
        s.kg(
          `INSERT INTO app.credit_debit_notes (voucher_id, company_id, kind, original_voucher_id, party_ledger_id, reason, subtotal, round_off, total)
           VALUES ($1,$2,$3,$4,$5,'A valid reason',10.00,0.00,10.00)`,
          [id, b.company, kind, original, party],
        );
      const journal = await mkVoucher("journal");
      const credit = await mkVoucher("credit_note");
      const debit = await mkVoucher("debit_note");
      expect(await header(journal, "credit_note", inv, b.customer)).toBe("kg_invalid_voucher_type"); // the voucher is a journal
      expect(await header(credit, "debit_note", inv, b.customer)).toBe("kg_invalid_voucher_type"); // kind differs from the voucher type
      expect(await header(credit, "credit_note", bill, b.supplier)).toBe("kg_invalid_invoice_kind"); // a credit note on a bill
      expect(await header(debit, "debit_note", inv, b.customer)).toBe("kg_invalid_invoice_kind"); // a debit note on an invoice
      expect(await header(credit, "credit_note", inv, b.supplier)).toBe("kg_invalid_party"); // not the original's party
      expect(await header(credit, "credit_note", credit, b.customer)).not.toBe("OK"); // itself as its original
      expect(await header(credit, "credit_note", "00000000-0000-4000-8000-000000000000", b.customer)).not.toBe("OK");
      expect(await header(credit, "credit_note", inv, b.customer)).toBe("OK");
    });
  });

  it("a line must equal its original line in ledger, item, description, HSN/SAC, tax rate and (for goods) rate: another ledger or rate is refused", async () => {
    await scenario(async (s) => {
      const { b, inv, draft } = await arrange(s);
      const other = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00", rate: "5" }]);
      await s.admin({ triggers: true });
      // line 1 of the invoice is the goods line at 18%; try to add a line for it with one fact changed
      const insert = (over: {
        ledger?: string;
        item?: string;
        description?: string;
        hsn?: string;
        percent?: string;
        rate?: string;
        mode?: string;
        orig?: string;
      }) =>
        s.kg(
          `INSERT INTO app.credit_debit_note_lines (voucher_id, line_no, company_id, original_voucher_id, original_line_no, mode, description, quantity, rate, amount,
                                                    ledger_id, item_id, tax_rate_id, tax_rate_percent, hsn_sac)
           SELECT $1, 9, il.company_id, il.voucher_id, il.line_no, $8,
                  coalesce($4::text, il.description),
                  CASE WHEN $8 = 'quantity' THEN 1 END, CASE WHEN $8 = 'quantity' THEN coalesce($7::numeric, il.rate) END,
                  CASE WHEN $8 = 'quantity' THEN coalesce($7::numeric, il.rate) ELSE 1.00 END,
                  coalesce($2::uuid, il.ledger_id), coalesce($3::uuid, il.item_id), il.tax_rate_id, coalesce($6::numeric, il.tax_rate_percent),
                  coalesce($5::text, il.hsn_sac)
             FROM app.invoice_lines il WHERE il.voucher_id = $9 AND il.line_no = 1`,
          [
            draft,
            over.ledger ?? null,
            over.item ?? null,
            over.description ?? null,
            over.hsn ?? null,
            over.percent ?? null,
            over.rate ?? null,
            over.mode ?? "amount",
            over.orig ?? inv,
          ],
        );
      expect(await insert({ ledger: b.purchases })).toBe("kg_note_lines_invalid"); // another ledger
      expect(await insert({ item: b.bolt })).toBe("kg_note_lines_invalid"); // another item
      expect(await insert({ description: "Something else" })).toBe("kg_note_lines_invalid");
      expect(await insert({ hsn: "998314" })).toBe("kg_note_lines_invalid");
      expect(await insert({ percent: "5" })).toBe("kg_note_lines_invalid"); // another rate on the same rate row
      expect(await insert({ mode: "quantity", rate: "11.00" })).toBe("kg_note_lines_invalid"); // another unit rate for goods
      // a line cannot name another invoice than its header does (the composite foreign key)
      expect(await insert({ orig: other })).not.toBe("OK");
      // the faithful copy is accepted (an allowance on the goods line of a CREDIT note)
      expect(await insert({})).toBe("OK");
    });
  });

  it("a debit note line with an allowance on stocked goods is refused by the table too (not only by the function)", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const bill = await invoice(s, b, "purchase", [{ quantity: "10", unit: "5.00", item: b.widget }]);
      const draft = await saveNote(s, bill, [{ line: 1, mode: "quantity", quantity: "1" }]);
      await s.admin({ triggers: true });
      expect(
        await s.kg(
          `INSERT INTO app.credit_debit_note_lines (voucher_id, line_no, company_id, original_voucher_id, original_line_no, mode, description, amount, ledger_id, item_id)
           SELECT $1, 9, il.company_id, il.voucher_id, il.line_no, 'amount', il.description, 1.00, il.ledger_id, il.item_id
             FROM app.invoice_lines il WHERE il.voucher_id = $2 AND il.line_no = 1`,
          [draft, bill],
        ),
      ).toBe("kg_note_amount_on_stock_line");
    });
  });

  it("the posting guard binds direct SQL: an over-cap note, a note on a reversed original, a note without header and a note dated before its original", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }], { date: "2026-06-15" });
      const first = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "70.00" }]);
      const second = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "70.00" }]);
      const early = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }]);
      await post(s, first);
      await s.admin({ triggers: true });
      const publish = (id: string) =>
        s.kg("UPDATE app.vouchers SET status = 'posted', number = 'X-1', posted_at = clock_timestamp() WHERE id = $1", [
          id,
        ]);
      expect(await publish(second)).toBe("kg_note_exceeds_original");
      // the date before the original: move a small draft's date directly, then try to publish it
      await s.q("UPDATE app.vouchers SET voucher_date = '2026-06-01' WHERE id = $1", [early]);
      expect(await publish(early)).toBe("kg_note_date_before_original");
      // no header at all
      const bare = (
        await s.one<{ id: string }>(
          "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'credit_note','2026-06-20') RETURNING id",
          [b.company],
        )
      ).id;
      expect(await publish(bare)).toBe("kg_not_found");
    });
  });

  it("the posting guard checks the original: a note whose original was reversed meanwhile cannot be published", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      const draft = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }]);
      await reverse(s, inv);
      await s.admin({ triggers: true });
      expect(
        await s.kg(
          "UPDATE app.vouchers SET status = 'posted', number = 'X-1', posted_at = clock_timestamp() WHERE id = $1",
          [draft],
        ),
      ).toBe("kg_note_original_unavailable");
    });
  });

  it("the reversal guard binds direct SQL: a reversal row for an original with a live note is refused", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      await post(s, await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }]));
      await s.admin({ triggers: true });
      const rev = (
        await s.one<{ id: string }>(
          "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'sales','2026-06-30') RETURNING id",
          [b.company],
        )
      ).id;
      expect(
        await s.kg(
          "INSERT INTO app.voucher_reversals (company_id, original_id, reversal_id, reason, reversed_by) VALUES ($1,$2,$3,'direct attempt',$4)",
          [b.company, inv, rev, b.user.id],
        ),
      ).toBe("kg_original_has_notes");
    });
  });

  it("the stock movement types sale_return and purchase_return exist only with the matching direction", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      await invoice(s, b, "purchase", [{ quantity: "5", unit: "10.00", item: b.widget }]);
      const inv = await invoice(s, b, "sales", [{ quantity: "2", unit: "20.00", item: b.widget }], {
        date: "2026-06-16",
      });
      const n = await saveNote(s, inv, [{ line: 1, mode: "quantity", quantity: "1" }]);
      await post(s, n);
      await s.admin({ triggers: true });
      const base = (type: string, qi: string, qo: string) =>
        s.kg(
          `INSERT INTO app.stock_movements (company_id, item_id, voucher_id, line_no, movement_date, movement_type, qty_in, qty_out, value_in, value_out, posting_seq)
           VALUES ($1,$2,$3,9,'2026-06-20',$4,$5,$6,0,0,99999)`,
          [b.company, b.widget, n, type, qi, qo],
        );
      // immutable and guarded: a posted voucher takes no new movement, and a wrong direction fails the table check first
      expect(await base("sale_return", "0", "1")).not.toBe("OK");
      expect(await base("purchase_return", "1", "0")).not.toBe("OK");
      expect(await base("bogus_type", "1", "0")).not.toBe("OK");
    });
  });
});

describe("permissions and tenant isolation", () => {
  it("Owner, Admin and Accountant create, post and reverse notes; Data Entry drafts only; Viewer and Auditor only read", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "1000.00" }]);
      const expected: Record<string, { create: boolean; post: boolean; reverse: boolean }> = {
        Owner: { create: true, post: true, reverse: true },
        Admin: { create: true, post: true, reverse: true },
        Accountant: { create: true, post: true, reverse: true },
        "Data Entry": { create: true, post: false, reverse: false },
        Viewer: { create: false, post: false, reverse: false },
        Auditor: { create: false, post: false, reverse: false },
      };
      const line = [{ line: 1, mode: "amount" as const, amount: "5.00" }];
      for (const [role, want] of Object.entries(expected)) {
        await s.as(b.user.id, b.company);
        const toPost = await saveNote(s, inv, line);
        const toDiscard = await saveNote(s, inv, line);
        const toReverse = await saveNote(s, inv, line);
        await post(s, toReverse);
        const person = await s.user(role.replace(/\W/g, ""));
        await s.member(b.company, person.id, role);
        await s.as(person.id, b.company);
        expect((await s.q("SELECT 1 FROM app.credit_debit_notes")).length > 0, `${role} reads headers`).toBe(true);
        expect((await s.q("SELECT 1 FROM app.credit_debit_note_lines")).length > 0, `${role} reads lines`).toBe(true);
        expect(await trySaveNote(s, inv, line), `${role} creates`).toBe(want.create ? "OK" : "kg_forbidden");
        expect(await trySaveNote(s, inv, line, { id: toPost }), `${role} edits`).toBe(
          want.create ? "OK" : "kg_forbidden",
        );
        expect(await s.kg("SELECT app.discard_voucher_draft($1)", [toDiscard]), `${role} discards`).toBe(
          want.create ? "OK" : "kg_forbidden",
        );
        expect(await tryPost(s, toPost), `${role} posts`).toBe(want.post ? "OK" : "kg_forbidden");
        expect(await s.kg(REVERSE, [toReverse, "role matrix check", "2026-06-20"]), `${role} reverses`).toBe(
          want.reverse ? "OK" : "kg_forbidden",
        );
        expect(await s.kg(REPLACE, [toReverse]), `${role} replaces`).toBe(
          want.create ? (want.reverse ? "OK" : "kg_original_not_reversed") : "kg_forbidden",
        );
      }
    });
  });

  it("outsiders and suspended members see nothing and can neither save nor post a note; no company context does nothing", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      const draft = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }]);
      const outsider = await s.user("outsider");
      await s.as(outsider.id, b.company); // a forged company context
      for (const table of ["credit_debit_notes", "credit_debit_note_lines", "credit_debit_note_tax_lines"]) {
        expect(await s.q(`SELECT 1 FROM app.${table}`), table).toHaveLength(0);
      }
      expect(await trySaveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }])).toBe("kg_forbidden");
      expect(await tryPost(s, draft)).toBe("kg_forbidden");
      const suspended = await s.user("suspended");
      await s.member(b.company, suspended.id, "Owner", "suspended");
      await s.as(suspended.id, b.company);
      expect(await s.q("SELECT 1 FROM app.credit_debit_notes")).toHaveLength(0);
      expect(await trySaveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }])).toBe("kg_forbidden");
      await s.as(b.user.id); // no company selected
      expect(await s.q("SELECT 1 FROM app.credit_debit_notes")).toHaveLength(0);
      expect(await trySaveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }])).toBe("kg_forbidden");
    });
  });

  it("a role without vouchers.view sees no note rows even as a member", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00", rate: "18" }]);
      await post(s, await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }]));
      const role = await s.customRole(b.company, "Ledger viewer", ["company.view"]);
      const person = await s.user("ledgers");
      await s.member(b.company, person.id, role);
      await s.as(person.id, b.company);
      for (const table of ["credit_debit_notes", "credit_debit_note_lines", "credit_debit_note_tax_lines"]) {
        expect(await s.q(`SELECT 1 FROM app.${table}`), table).toHaveLength(0);
      }
      await s.as(b.user.id, b.company);
      for (const table of ["credit_debit_notes", "credit_debit_note_lines", "credit_debit_note_tax_lines"]) {
        expect((await s.q(`SELECT 1 FROM app.${table}`)).length, table).toBeGreaterThan(0);
      }
    });
  });

  it("one company never sees or touches another company's notes or originals", async () => {
    await scenario(async (s) => {
      const a = await noteBooks(s);
      const invA = await invoice(s, a, "sales", [{ quantity: "1", unit: "100.00", rate: "18" }]);
      const draft = await saveNote(s, invA, [{ line: 1, mode: "amount", amount: "10.00" }]);
      const posted = await saveNote(s, invA, [{ line: 1, mode: "amount", amount: "20.00" }]);
      await post(s, posted);
      const b = await noteBooks(s); // switches the context to company B's Owner
      for (const table of ["credit_debit_notes", "credit_debit_note_lines", "credit_debit_note_tax_lines"]) {
        expect(await s.q(`SELECT 1 FROM app.${table}`), table).toHaveLength(0);
      }
      const lines = [{ line: 1, mode: "amount" as const, amount: "10.00" }];
      expect(await trySaveNote(s, invA, lines)).toBe("kg_not_found"); // another company's original
      expect(await trySaveNote(s, invA, lines, { id: draft })).toBe("kg_not_found");
      expect(await tryPost(s, draft)).toBe("kg_not_found");
      expect(await s.kg(REVERSE, [posted, "cross company", "2026-06-30"])).toBe("kg_not_found");
      expect(await s.kg(REPLACE, [posted])).toBe("kg_not_found");
      expect(await s.kg("SELECT app.discard_voucher_draft($1)", [draft])).toBe("kg_not_found");
      const invB = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      expect(await trySaveNote(s, invB, lines)).toBe("OK");
      await s.as(a.user.id, a.company);
      expect(await s.q("SELECT 1 FROM app.credit_debit_notes WHERE company_id = $1", [a.company])).toHaveLength(2);
    });
  });
});

describe("audit: every header, line and tax line change is captured with the actor, the company and the voucher id", () => {
  it("saving, editing and posting a taxed note leaves before and after images", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00", rate: "18" }]);
      const id = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }]);
      await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "50.00" }], { id, reason: "Edited reason" });
      await post(s, id);
      await s.admin();
      const rows = await s.q<{
        entity_type: string;
        action: string;
        entity_id: string | null;
        actor_user_id: string | null;
        company_id: string | null;
        before: Record<string, unknown> | null;
        after: Record<string, unknown> | null;
      }>(
        `SELECT entity_type, action, entity_id, actor_user_id, company_id, before, after FROM app.audit_log
          WHERE company_id = $1 AND entity_type IN ('credit_debit_notes','credit_debit_note_lines','credit_debit_note_tax_lines') ORDER BY id`,
        [b.company],
      );
      const count = (t: string, a: string) => rows.filter((r) => r.entity_type === t && r.action === a).length;
      expect(count("credit_debit_notes", "insert")).toBe(1);
      expect(count("credit_debit_notes", "update")).toBe(1); // the edit; posting changes the voucher, not the header
      expect(count("credit_debit_note_lines", "insert")).toBe(2);
      expect(count("credit_debit_note_lines", "delete")).toBe(1);
      expect(count("credit_debit_note_tax_lines", "insert")).toBe(2);
      expect(count("credit_debit_note_tax_lines", "delete")).toBe(1);
      for (const r of rows) {
        expect(r.company_id, r.entity_type).toBe(b.company);
        expect(r.actor_user_id, r.entity_type).toBe(b.user.id);
        expect(r.entity_id, r.entity_type).toBe(id);
      }
      const edit = rows.find((r) => r.entity_type === "credit_debit_notes" && r.action === "update");
      expect(edit?.before).toMatchObject({ reason: "Goods returned by the customer", total: 12 });
      expect(edit?.after).toMatchObject({ reason: "Edited reason", total: 59 });
    });
  });

  it("a reversal and its voucher rows are captured like any other voucher; the posted note's header is not rewritten", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const inv = await invoice(s, b, "sales", [{ quantity: "1", unit: "100.00" }]);
      const id = await saveNote(s, inv, [{ line: 1, mode: "amount", amount: "10.00" }]);
      await post(s, id);
      await reverse(s, id);
      await s.admin();
      const rows = await s.q<{ entity_type: string; action: string }>(
        "SELECT entity_type, action FROM app.audit_log WHERE company_id = $1 AND entity_id = $2 ORDER BY id",
        [b.company, id],
      );
      const count = (t: string, a: string) => rows.filter((r) => r.entity_type === t && r.action === a).length;
      expect(count("credit_debit_notes", "insert")).toBe(1);
      expect(count("credit_debit_notes", "update")).toBe(0);
      expect(count("credit_debit_notes", "delete")).toBe(0);
      expect(count("vouchers", "update")).toBeGreaterThanOrEqual(1);
    });
  });
});

describe("concurrency (real committed transactions)", () => {
  /** A committed company with one open year, a customer, a sales ledger, and one posted invoice of 100.00 (no tax, no stock). */
  async function committedInvoice() {
    const f = await createFixture();
    const admin = await connect("admin");
    let invoiceId = "";
    try {
      await admin.query("BEGIN");
      await admin.query("SET LOCAL session_replication_role = replica");
      await admin.query(
        "INSERT INTO app.financial_years (company_id, label, start_date, end_date) VALUES ($1,'c-fy','2026-04-01','2027-03-31')",
        [f.companyX],
      );
      const grp = async (name: string, nature: string) =>
        (
          await admin.query(
            "INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,$2,$3) RETURNING id",
            [f.companyX, name, nature],
          )
        ).rows[0].id as string;
      const led = async (group: string, name: string, party: string | null = null) =>
        (
          await admin.query(
            "INSERT INTO app.ledgers (company_id, group_id, name, party_kind) VALUES ($1,$2,$3,$4) RETURNING id",
            [f.companyX, group, name, party],
          )
        ).rows[0].id as string;
      const customer = await led(await grp("Assets", "asset"), "Cust", "customer");
      const sales = await led(await grp("Income", "income"), "Sales");
      await admin.query("COMMIT");
      const run = async <T>(fn: (c: import("pg").Client) => Promise<T>, hold = 0): Promise<T> => {
        const c = await connect("runtime");
        try {
          await c.query("BEGIN");
          await setContext(c, { userId: f.userA, companyId: f.companyX });
          const r = await fn(c);
          if (hold) await new Promise((res) => setTimeout(res, hold));
          await c.query("COMMIT");
          return r;
        } catch (error) {
          await c.query("ROLLBACK").catch(() => undefined);
          throw error;
        } finally {
          await c.end();
        }
      };
      invoiceId = await run(async (c) => {
        const r = await c.query("SELECT app.save_invoice_draft($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10) AS id", [
          null,
          "sales",
          customer,
          "2026-06-10",
          null,
          null,
          null,
          JSON.stringify([{ description: "Service", quantity: "1", rate: "100.00", ledger_id: sales }]),
          null,
          null,
        ]);
        await c.query("SELECT app.post_voucher($1)", [r.rows[0].id]);
        return r.rows[0].id as string;
      });
      return { f, run, invoiceId };
    } catch (error) {
      await admin.query("ROLLBACK").catch(() => undefined);
      await f.cleanup();
      throw error;
    } finally {
      await admin.end();
    }
  }

  it("two simultaneous notes for the last 100.00: exactly one is posted, the other is refused (kg_note_exceeds_original)", async () => {
    const { f, run, invoiceId } = await committedInvoice();
    try {
      const draft = () =>
        run(async (c) => {
          const r = await c.query(SAVE_NOTE, noteArgs(invoiceId, [{ line: 1, mode: "amount", amount: "100.00" }]));
          return r.rows[0].id as string;
        });
      const ids = [await draft(), await draft()]; // drafts do not count, so both save
      const post = (id: string) =>
        run(async (c) => (await c.query("SELECT app.post_voucher($1) AS n", [id])).rows[0].n as string, 400).then(
          (n) => `OK:${n}`,
          (error: Error) => error.message,
        );
      const results = await Promise.all(ids.map(post));
      expect(results.filter((r) => r.startsWith("OK:"))).toHaveLength(1);
      expect(results.filter((r) => /kg_note_exceeds_original/.test(r))).toHaveLength(1);
      const admin = await connect("admin");
      try {
        const live = await admin.query(
          `SELECT count(*)::int AS n FROM app.credit_debit_notes h JOIN app.vouchers v ON v.id = h.voucher_id
            WHERE h.original_voucher_id = $1 AND v.status = 'posted'`,
          [invoiceId],
        );
        expect(live.rows[0].n).toBe(1);
      } finally {
        await admin.end();
      }
    } finally {
      await f.cleanup();
    }
  }, 60_000);

  it("posting a note while its original is being reversed: exactly one wins, and the books never hold a live note on a reversed invoice", async () => {
    const { f, run, invoiceId } = await committedInvoice();
    try {
      const noteId = await run(async (c) => {
        const r = await c.query(SAVE_NOTE, noteArgs(invoiceId, [{ line: 1, mode: "amount", amount: "10.00" }]));
        return r.rows[0].id as string;
      });
      const posting = run(
        async (c) => (await c.query("SELECT app.post_voucher($1) AS n", [noteId])).rows[0].n as string,
        300,
      ).then(
        (n) => `OK:${n}`,
        (error: Error) => error.message,
      );
      const reversing = run(
        async (c) =>
          (await c.query("SELECT app.reverse_voucher($1,$2,$3) AS id", [invoiceId, "Entered in error", "2026-06-30"]))
            .rows[0].id as string,
        300,
      ).then(
        (id) => `OK:${id}`,
        (error: Error) => error.message,
      );
      const [p, r] = await Promise.all([posting, reversing]);
      const oks = [p, r].filter((x) => x.startsWith("OK:")).length;
      expect(oks, `${p} / ${r}`).toBe(1);
      expect([p, r].join(" ")).toMatch(/kg_note_original_unavailable|kg_original_has_notes/);
      const admin = await connect("admin");
      try {
        const bad = await admin.query(
          `SELECT count(*)::int AS n FROM app.credit_debit_notes h
             JOIN app.vouchers v ON v.id = h.voucher_id AND v.status = 'posted'
             JOIN app.voucher_reversals r ON r.original_id = h.original_voucher_id
            WHERE h.original_voucher_id = $1 AND NOT EXISTS (SELECT 1 FROM app.voucher_reversals rr WHERE rr.original_id = h.voucher_id)`,
          [invoiceId],
        );
        expect(bad.rows[0].n).toBe(0);
      } finally {
        await admin.end();
      }
    } finally {
      await f.cleanup();
    }
  }, 60_000);
});
