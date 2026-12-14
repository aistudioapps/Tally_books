/**
 * Shared arrangement for the credit/debit note database tests (D-068): a GST company with stock, two items, and small helpers
 * to post an original invoice or bill, save a note, and read back the postings with ledger NAMES. Test-only; NOT CA-verified.
 */
import type { Scenario } from "./db";
import { gstBooks, POLICY, POST, SAVE, rateId, type BookOptions as GstOptions, type GstBooks } from "./gst-books";

export const SAVE_NOTE = "SELECT app.save_credit_debit_note_draft($1,$2,$3,$4,$5::jsonb,$6) AS id";
export const ITEM = "SELECT app.create_item($1,$2,$3,$4,$5) AS id";

export interface NoteBooks extends GstBooks {
  widget: string;
  bolt: string;
  /** ledger id -> name, to compare postings readably */
  names: Map<string, string>;
}

export interface NoteOptions extends GstOptions {
  valuation?: "weighted_average" | "fifo";
  negative?: "not_allowed" | "allowed";
  rounding?: "invoice_total_only" | "per_tax_line";
}

export async function noteBooks(s: Scenario, o: NoteOptions = {}): Promise<NoteBooks> {
  const base = await gstBooks(s, { stock: true, ...o });
  if (o.valuation) await s.one(POLICY, [base.company, "stock_valuation", o.valuation]);
  if (o.negative) await s.one(POLICY, [base.company, "negative_stock", o.negative]);
  if (o.rounding) await s.one(POLICY, [base.company, "tax_rounding", o.rounding]);
  const widget = (await s.one<{ id: string }>(ITEM, ["Widget", "W-1", "pcs", null, null])).id;
  const bolt = (await s.one<{ id: string }>(ITEM, ["Bolt", "B-1", "kg", null, null])).id;
  const b: NoteBooks = { ...base, widget, bolt, names: new Map() };
  const named: [string, string][] = [
    [b.customer, "Customer"],
    [b.supplier, "Supplier"],
    [b.sales, "Sales"],
    [b.purchases, "Purchases"],
    [b.roundOff, "RoundOff"],
    [b.outCgst, "OutCGST"],
    [b.outSgst, "OutSGST"],
    [b.outIgst, "OutIGST"],
    [b.inCgst, "InCGST"],
    [b.inSgst, "InSGST"],
    [b.inIgst, "InIGST"],
    [b.inventory, "Inventory"],
    [b.cogs, "COGS"],
  ];
  for (const [id, name] of named) b.names.set(id, name);
  return b;
}

export interface InvLine {
  /** quantity x unit = the taxable value of the line */
  quantity: string;
  unit: string;
  item?: string;
  /** percentage text ("18") of a tax rate, created on demand; null/undefined = an untaxed line */
  rate?: string | null;
  hsn?: string;
  description?: string;
}

/** The JSON of an invoice (sales) or bill (purchase) line. */
export async function invLines(s: Scenario, b: NoteBooks, kind: "sales" | "purchase", lines: InvLine[]) {
  const out: Record<string, unknown>[] = [];
  for (const l of lines) {
    const one: Record<string, unknown> = {
      description: l.description ?? (l.item ? "Goods" : "Service"),
      quantity: l.quantity,
      rate: l.unit,
    };
    if (l.item) one.item_id = l.item;
    if (!(l.item && kind === "purchase")) one.ledger_id = kind === "sales" ? b.sales : b.purchases;
    if (l.rate) one.tax_rate_id = await rateId(s, b, l.rate);
    if (l.hsn) one.hsn_sac = l.hsn;
    out.push(one);
  }
  return out;
}

export interface PostOptions {
  date?: string;
  place?: string | null;
  post?: boolean;
}

/** Save (and post, unless post is false) an invoice or bill; returns the voucher id. */
export async function invoice(
  s: Scenario,
  b: NoteBooks,
  kind: "sales" | "purchase",
  lines: InvLine[],
  o: PostOptions = {},
): Promise<string> {
  const json = await invLines(s, b, kind, lines);
  const id = (
    await s.one<{ id: string }>(SAVE, [
      null,
      kind,
      kind === "sales" ? b.customer : b.supplier,
      o.date ?? "2026-06-15",
      null,
      null,
      null,
      JSON.stringify(json),
      null,
      o.place ?? null,
    ])
  ).id;
  if (o.post !== false) await s.one(POST, [id]);
  return id;
}

export interface NoteLine {
  line: number;
  mode: "quantity" | "amount";
  quantity?: string;
  amount?: string;
}

export const noteJson = (lines: NoteLine[]) =>
  JSON.stringify(
    lines.map((l) => ({
      original_line_no: l.line,
      mode: l.mode,
      ...(l.quantity !== undefined ? { quantity: l.quantity } : {}),
      ...(l.amount !== undefined ? { amount: l.amount } : {}),
    })),
  );

export interface NoteOpts {
  id?: string | null;
  date?: string;
  reason?: string;
  key?: string | null;
}

export function noteArgs(original: string | null, lines: NoteLine[], o: NoteOpts = {}): unknown[] {
  return [
    o.id ?? null,
    original,
    o.date ?? "2026-06-20",
    o.reason ?? "Goods returned by the customer",
    noteJson(lines),
    o.key ?? null,
  ];
}

/** Save a note draft; returns its voucher id. */
export async function saveNote(s: Scenario, original: string, lines: NoteLine[], o: NoteOpts = {}): Promise<string> {
  return (await s.one<{ id: string }>(SAVE_NOTE, noteArgs(original, lines, o))).id;
}

/** Try to save a note draft: "OK" or the kg_* token. */
export async function trySaveNote(s: Scenario, original: string, lines: NoteLine[], o: NoteOpts = {}): Promise<string> {
  return s.kg(SAVE_NOTE, noteArgs(original, lines, o));
}

export async function post(s: Scenario, id: string): Promise<string> {
  return (await s.one<{ n: string }>(POST, [id])).n;
}

export async function tryPost(s: Scenario, id: string): Promise<string> {
  return s.kg(POST, [id]);
}

/** The postings as [ledger name, debit, credit, kind] in line order. */
export async function ledgerRows(s: Scenario, b: NoteBooks, id: string): Promise<[string, string, string, string][]> {
  const rows = await s.q<{ ledger_id: string; debit: string; credit: string; line_kind: string }>(
    "SELECT ledger_id, debit::text AS debit, credit::text AS credit, line_kind FROM app.voucher_lines WHERE voucher_id = $1 ORDER BY line_no",
    [id],
  );
  return rows.map((r) => [b.names.get(r.ledger_id) ?? r.ledger_id, r.debit, r.credit, r.line_kind]);
}

export async function noteHeader(s: Scenario, id: string) {
  return s.one<{
    kind: string;
    subtotal: string;
    tax_total: string;
    round_off: string;
    total: string;
    gst_taxed: boolean;
    place_of_supply: string | null;
    tax_rounding: string | null;
  }>(
    `SELECT kind, subtotal::text, tax_total::text, round_off::text, total::text, gst_taxed, place_of_supply, tax_rounding
       FROM app.credit_debit_notes WHERE voucher_id = $1`,
    [id],
  );
}

export async function noteTaxRows(s: Scenario, id: string): Promise<string[][]> {
  const rows = await s.q<{ rate: string; taxable: string; cgst: string; sgst: string; igst: string }>(
    `SELECT rate_percent::text AS rate, taxable::text AS taxable, cgst::text AS cgst, sgst::text AS sgst, igst::text AS igst
       FROM app.credit_debit_note_tax_lines WHERE voucher_id = $1 ORDER BY rate_percent`,
    [id],
  );
  return rows.map((r) => [r.rate, r.taxable, r.cgst, r.sgst, r.igst]);
}

/** The movements of a voucher as [type, item name, qty_in, qty_out, value_in, value_out] in posting order. */
export async function movementRows(s: Scenario, id: string): Promise<string[][]> {
  const rows = await s.q<Record<string, string>>(
    `SELECT m.movement_type AS t, i.name AS item, m.qty_in::text AS qi, m.qty_out::text AS qo, m.value_in::numeric(15,2)::text AS vi, m.value_out::numeric(15,2)::text AS vo
       FROM app.stock_movements m JOIN app.items i ON i.company_id = m.company_id AND i.id = m.item_id
      WHERE m.voucher_id = $1 ORDER BY m.posting_seq`,
    [id],
  );
  return rows.map((r) => [r.t!, r.item!, r.qi!, r.qo!, r.vi!, r.vo!]);
}

/** The position of an item as [qty, value]. */
export async function position(s: Scenario, b: NoteBooks, item: string): Promise<[string, string]> {
  const r = await s.one<{ qty: string; value: string }>(
    'SELECT qty::text AS qty, "value"::text AS value FROM app.stock_positions WHERE company_id = $1 AND item_id = $2',
    [b.company, item],
  );
  return [r.qty, r.value];
}

/** The balance (debit - credit) of a ledger over every POSTED voucher. */
export async function balanceOf(s: Scenario, b: NoteBooks, ledger: string): Promise<string> {
  const r = await s.one<{ n: string }>(
    `SELECT coalesce(sum(l.debit - l.credit), 0)::text AS n FROM app.voucher_lines l
       JOIN app.vouchers v ON v.company_id = l.company_id AND v.id = l.voucher_id
      WHERE l.company_id = $1 AND l.ledger_id = $2 AND v.status = 'posted'`,
    [b.company, ledger],
  );
  return r.n;
}

/** Every posted voucher balances, ledger side by ledger side (INV-01). */
export async function booksBalance(s: Scenario, b: NoteBooks): Promise<boolean> {
  const r = await s.one<{ ok: boolean }>(
    `SELECT coalesce(sum(l.debit) = sum(l.credit), true) AS ok FROM app.voucher_lines l
       JOIN app.vouchers v ON v.company_id = l.company_id AND v.id = l.voucher_id
      WHERE l.company_id = $1 AND v.status = 'posted'`,
    [b.company],
  );
  return r.ok;
}

/** Stock proof: the sum of every item's value equals the Inventory ledger balance of the posted vouchers. */
export async function stockEqualsLedger(s: Scenario, b: NoteBooks): Promise<{ stock: string; ledger: string }> {
  const r = await s.one<{ v: string }>(
    'SELECT coalesce(sum("value"), 0)::text AS v FROM app.stock_positions WHERE company_id = $1',
    [b.company],
  );
  return { stock: r.v, ledger: await balanceOf(s, b, b.inventory) };
}
