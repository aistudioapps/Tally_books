/**
 * Randomised checks of the credit / debit note arithmetic against the REAL database (Phase 3d, D-068). Seeded, so a failure
 * reproduces. For random taxed invoices and bills (1 to 4 lines, 5 / 12 / 18 / 28 per cent, intra- or inter-state, either tax
 * rounding option) and random partial allowances against them:
 *   - every note balances (debits equal credits) and its header is exactly what the TypeScript model gives for the note's own
 *     lines under the ORIGINAL's snapshot (subtotal, tax, round-off, whole-rupee total);
 *   - what the live notes use of an original line never exceeds the line (the cap), whatever the order of the notes;
 *   - a note that takes EVERY line of an invoice in full has the same subtotal, tax, round-off and total as the invoice.
 * The model is `@/lib/money` (BigInt); the amounts below are paise held in BigInt, never JavaScript numbers. Not verified by a
 * Chartered Accountant.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { computeGst, Money, roundInvoiceTotal, type TaxRounding } from "../../src/lib/money";
import { scenario, type Scenario } from "./support/db";
import { POLICY } from "./support/gst-books";
import { invoice, ledgerRows, noteBooks, noteHeader, post, saveNote, type NoteBooks } from "./support/note-books";

const paise = (text: string): bigint => BigInt(text.replace(".", ""));
const rupees = (p: bigint): string => `${p / 100n}.${(p % 100n).toString().padStart(2, "0")}`;

const amountArb = fc.integer({ min: 100, max: 999_999 }).map((n) => rupees(BigInt(n)));
const lineArb = fc.record({ amount: amountArb, rate: fc.constantFrom("5", "12", "18", "28") });
const caseArb = fc.record({
  kind: fc.constantFrom<"sales" | "purchase">("sales", "purchase"),
  interstate: fc.boolean(),
  rounding: fc.constantFrom<TaxRounding>("invoice_total_only", "per_tax_line"),
  lines: fc.array(lineArb, { minLength: 1, maxLength: 4 }),
  // for each note, for each line, a share of what is left in tenths (0 = leave the line alone)
  shares: fc.array(fc.array(fc.integer({ min: 0, max: 10 }), { minLength: 4, maxLength: 4 }), {
    minLength: 1,
    maxLength: 3,
  }),
});

/** What the model says a note of these (taxable, rate) lines comes to under the original's rounding option. */
function model(lines: { value: bigint; rate: string }[], rounding: TaxRounding, interstate: boolean) {
  const gst = computeGst({
    lines: lines.map((l) => ({ taxable: Money.parse(rupees(l.value)), rate: l.rate })),
    rounding,
    interstate,
  });
  const subtotal = Money.sum(lines.map((l) => Money.parse(rupees(l.value))));
  const rounded = roundInvoiceTotal(subtotal.add(gst.tax));
  return {
    subtotal: subtotal.toString(),
    tax: gst.tax.toString(),
    roundOff: rounded.total.sub(subtotal).sub(gst.tax).toString(),
    total: rounded.total.toString(),
  };
}

async function invoiceHeader(s: Scenario, id: string) {
  return s.one<{ subtotal: string; tax_total: string; round_off: string; total: string }>(
    "SELECT subtotal::text, tax_total::text, round_off::text, total::text FROM app.invoices WHERE voucher_id = $1",
    [id],
  );
}

async function balanced(s: Scenario, b: NoteBooks, id: string): Promise<boolean> {
  const rows = await ledgerRows(s, b, id);
  const sum = (index: 1 | 2) => rows.reduce((acc, r) => acc + paise(r[index]), 0n);
  return sum(1) === sum(2);
}

describe("randomised credit and debit notes", () => {
  it("40 random originals with partial notes: each note balances and equals the model, the caps hold", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const samples = fc.sample(caseArb, { numRuns: 40, seed: 20261210 });
      for (const [i, c] of samples.entries()) {
        await s.one(POLICY, [b.company, "tax_rounding", c.rounding]);
        const original = await invoice(
          s,
          b,
          c.kind,
          c.lines.map((l) => ({ quantity: "1", unit: l.amount, rate: l.rate })),
          { place: c.interstate ? "29" : null },
        );
        const left = c.lines.map((l) => paise(l.amount));
        for (const [n, shares] of c.shares.entries()) {
          const taken = c.lines.flatMap((l, index) => {
            const value = (left[index]! * BigInt(shares[index]!)) / 10n;
            return value >= 100n ? [{ index, value, rate: l.rate }] : [];
          });
          if (taken.length === 0) continue;
          const id = await saveNote(
            s,
            original,
            taken.map((t) => ({ line: t.index + 1, mode: "amount" as const, amount: rupees(t.value) })),
            { key: null },
          );
          const expected = model(taken, c.rounding, c.interstate);
          const header = await noteHeader(s, id);
          const label = `case ${i} note ${n}`;
          expect(header.subtotal, `${label} subtotal`).toBe(expected.subtotal);
          expect(header.tax_total, `${label} tax`).toBe(expected.tax);
          expect(header.round_off, `${label} round-off`).toBe(expected.roundOff);
          expect(header.total, `${label} total`).toBe(expected.total);
          expect(header.kind).toBe(c.kind === "sales" ? "credit_note" : "debit_note");
          expect(await balanced(s, b, id), `${label} balances`).toBe(true);
          await post(s, id);
          for (const t of taken) left[t.index] = left[t.index]! - t.value;
          // the cap: what the posted notes use of each original line, taken from the database, never exceeds the line
          const used = await s.q<{ line_no: number; used: string; amount: string }>(
            `SELECT nl.original_line_no AS line_no, sum(nl.amount)::text AS used, il.amount::text AS amount
               FROM app.credit_debit_note_lines nl
               JOIN app.vouchers v ON v.company_id = nl.company_id AND v.id = nl.voucher_id
               JOIN app.invoice_lines il ON il.voucher_id = nl.original_voucher_id AND il.line_no = nl.original_line_no
              WHERE nl.original_voucher_id = $1 AND v.status = 'posted'
                AND NOT EXISTS (SELECT 1 FROM app.voucher_reversals r WHERE r.original_id = v.id)
              GROUP BY nl.original_line_no, il.amount`,
            [original],
          );
          for (const row of used) {
            expect(paise(row.used) <= paise(row.amount), `${label} line ${row.line_no} cap`).toBe(true);
            expect(paise(row.amount) - paise(row.used), `${label} line ${row.line_no} left`).toBe(
              left[row.line_no - 1]!,
            );
          }
        }
      }
    });
  }, 600_000);

  it("30 random originals: a note that takes every line in full equals the invoice (subtotal, tax, round-off, total)", async () => {
    await scenario(async (s) => {
      const b = await noteBooks(s);
      const samples = fc.sample(caseArb, { numRuns: 30, seed: 20261211 });
      for (const [i, c] of samples.entries()) {
        await s.one(POLICY, [b.company, "tax_rounding", c.rounding]);
        const original = await invoice(
          s,
          b,
          c.kind,
          c.lines.map((l) => ({ quantity: "1", unit: l.amount, rate: l.rate })),
          { place: c.interstate ? "29" : null },
        );
        const id = await saveNote(
          s,
          original,
          c.lines.map((l, index) => ({ line: index + 1, mode: "amount" as const, amount: l.amount })),
        );
        const note = await noteHeader(s, id);
        const inv = await invoiceHeader(s, original);
        const label = `case ${i}`;
        expect(note.subtotal, `${label} subtotal`).toBe(inv.subtotal);
        expect(note.tax_total, `${label} tax`).toBe(inv.tax_total);
        expect(note.round_off, `${label} round-off`).toBe(inv.round_off);
        expect(note.total, `${label} total`).toBe(inv.total);
        expect(await balanced(s, b, id), `${label} balances`).toBe(true);
      }
    });
  }, 600_000);
});
