/**
 * Shared arrangement for the GST database tests (D-065): a company with its accounts, a GST registration, the six GST ledgers,
 * and small helpers to save invoices and read back their header, tax lines and postings. Test-only; NOT CA-verified.
 */
import type { Scenario } from "./db";

export const SAVE = "SELECT app.save_invoice_draft($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10) AS id";
export const POST = "SELECT app.post_voucher($1) AS n";
export const REVERSE = "SELECT app.reverse_voucher($1,$2,$3) AS id";
export const REPLACE = "SELECT app.create_replacement_draft($1) AS id";
export const GROUP = "SELECT app.create_account_group($1,$2,$3) AS id";
export const LEDGER = "SELECT app.create_ledger($1,$2,$3,$4) AS id";
export const POLICY = "SELECT app.set_company_policy($1,$2,$3)";
export const REGISTER = "SELECT app.set_gst_registration($1,$2,$3)";
export const SET_LEDGERS = "SELECT app.set_gst_ledgers($1,$2,$3,$4,$5,$6)";
export const NEW_RATE = "SELECT app.create_tax_rate($1,$2) AS id";
export const SET_RATE = "SELECT app.update_tax_rate($1,$2,$3)";
export const PARTY = "SELECT app.set_party_tax_details($1,$2,$3)";
export const ITEM_TAX = "SELECT app.set_item_tax($1,$2,$3)";

export const GSTIN = "27AAAAA0000A1Z5";
export const PARTY_GSTIN = "29AAAAA0000A1Z5";

export interface GstBooks {
  user: { id: string; email: string };
  company: string;
  customer: string;
  supplier: string;
  sales: string;
  purchases: string;
  roundOff: string;
  outCgst: string;
  outSgst: string;
  outIgst: string;
  inCgst: string;
  inSgst: string;
  inIgst: string;
  inventory: string;
  cogs: string;
  adjustment: string;
  /** Tax rates by the percentage text the test asked for ("18"), created on demand. */
  rates: Map<string, string>;
}

export interface BookOptions {
  /** Registration: default regular with a GSTIN in state 27; "none" = nothing recorded. */
  registration?: "regular" | "composition" | "unregistered" | "regular-no-gstin" | "none";
  /** false: leave the six GST ledgers unchosen. */
  gstLedgers?: boolean;
  /** true: choose the stock ledgers too. */
  stock?: boolean;
  /** false: leave the Round Off ledger unchosen. */
  roundOffLedger?: boolean;
}

export async function gstBooks(s: Scenario, o: BookOptions = {}): Promise<GstBooks> {
  const user = await s.user();
  const company = await s.company();
  await s.member(company, user.id, "Owner");
  await s.as(user.id, company);
  await s.one("SELECT app.create_financial_year('2026-27','2026-04-01','2027-03-31') AS id");
  const group = async (name: string, nature: string) => (await s.one<{ id: string }>(GROUP, [name, null, nature])).id;
  const ledger = async (g: string, name: string) => (await s.one<{ id: string }>(LEDGER, [g, name, null, null])).id;
  const assets = await group("Assets", "asset");
  const liabilities = await group("Liabilities", "liability");
  const income = await group("Income", "income");
  const expenses = await group("Expenses", "expense");
  const duties = await group("Duties and Taxes", "liability");
  const credits = await group("Tax credits", "asset");
  const customer = await ledger(assets, "Customer One");
  await s.one("SELECT app.set_ledger_party_kind($1,'customer')", [customer]);
  const supplier = await ledger(liabilities, "Supplier One");
  await s.one("SELECT app.set_ledger_party_kind($1,'supplier')", [supplier]);
  const roundOff = await ledger(expenses, "Round Off");
  if (o.roundOffLedger !== false) await s.one("SELECT app.set_round_off_ledger($1)", [roundOff]);
  const b: GstBooks = {
    user,
    company,
    customer,
    supplier,
    sales: await ledger(income, "Sales"),
    purchases: await ledger(expenses, "Purchases"),
    roundOff,
    outCgst: await ledger(duties, "Output CGST"),
    outSgst: await ledger(duties, "Output SGST"),
    outIgst: await ledger(duties, "Output IGST"),
    inCgst: await ledger(credits, "Input CGST"),
    inSgst: await ledger(credits, "Input SGST"),
    inIgst: await ledger(credits, "Input IGST"),
    inventory: await ledger(assets, "Inventory"),
    cogs: await ledger(expenses, "Cost of Goods Sold"),
    adjustment: await ledger(expenses, "Stock Adjustments"),
    rates: new Map(),
  };
  const reg = o.registration ?? "regular";
  if (reg === "regular") await s.one(REGISTER, ["regular", GSTIN, "27"]);
  else if (reg === "composition") await s.one(REGISTER, ["composition", GSTIN, "27"]);
  else if (reg === "unregistered") await s.one(REGISTER, ["unregistered", null, "27"]);
  else if (reg === "regular-no-gstin") await s.one(REGISTER, ["regular", null, "27"]);
  if (o.gstLedgers !== false) {
    await s.one(SET_LEDGERS, [b.outCgst, b.outSgst, b.outIgst, b.inCgst, b.inSgst, b.inIgst]);
  }
  if (o.stock) await s.one("SELECT app.set_stock_ledgers($1,$2,$3)", [b.inventory, b.cogs, b.adjustment]);
  return b;
}

/** The id of the company's tax rate with this percentage (created the first time it is asked for). */
export async function rateId(s: Scenario, b: GstBooks, rate: string): Promise<string> {
  const have = b.rates.get(rate);
  if (have) return have;
  const id = (await s.one<{ id: string }>(NEW_RATE, [`Rate ${rate}`, rate])).id;
  b.rates.set(rate, id);
  return id;
}

export interface LineSpec {
  amount: string; // quantity 1 at this rate: the taxable value is exactly this
  rate: string | null;
  hsn?: string | null;
  ledger?: string;
  item?: string;
  quantity?: string;
  unit?: string;
}

export async function taxedLines(s: Scenario, b: GstBooks, kind: "sales" | "purchase", lines: LineSpec[]) {
  const out: Record<string, unknown>[] = [];
  for (const l of lines) {
    const one: Record<string, unknown> = {
      description: "Goods",
      quantity: l.quantity ?? "1",
      rate: l.unit ?? l.amount,
    };
    if (l.item) one.item_id = l.item;
    if (!(l.item && kind === "purchase")) one.ledger_id = l.ledger ?? (kind === "sales" ? b.sales : b.purchases);
    if (l.rate !== null) one.tax_rate_id = await rateId(s, b, l.rate);
    if (l.hsn !== undefined) one.hsn_sac = l.hsn;
    out.push(one);
  }
  return out;
}

export interface SaveOptions {
  id?: string | null;
  kind?: "sales" | "purchase";
  party?: string;
  date?: string;
  place?: string | null;
}

export async function saveWith(
  s: Scenario,
  b: GstBooks,
  lines: Record<string, unknown>[],
  o: SaveOptions = {},
): Promise<{ args: unknown[] }> {
  const kind = o.kind ?? "sales";
  return {
    args: [
      o.id ?? null,
      kind,
      o.party ?? (kind === "sales" ? b.customer : b.supplier),
      o.date ?? "2026-06-15",
      null,
      null,
      null,
      JSON.stringify(lines),
      null,
      o.place ?? null,
    ],
  };
}

export async function save(
  s: Scenario,
  b: GstBooks,
  lines: Record<string, unknown>[],
  o: SaveOptions = {},
): Promise<string> {
  const { args } = await saveWith(s, b, lines, o);
  return (await s.one<{ id: string }>(SAVE, args)).id;
}

export async function trySave(s: Scenario, b: GstBooks, lines: Record<string, unknown>[], o: SaveOptions = {}) {
  const { args } = await saveWith(s, b, lines, o);
  return s.kg(SAVE, args);
}

export async function header(s: Scenario, id: string) {
  return s.one<{
    subtotal: string;
    tax_total: string;
    round_off: string;
    total: string;
    gst_taxed: boolean;
    place_of_supply: string | null;
    company_gstin: string | null;
    company_state: string | null;
    party_gstin: string | null;
    party_state: string | null;
    tax_rounding: string | null;
  }>(
    `SELECT subtotal::text, tax_total::text, round_off::text, total::text, gst_taxed, place_of_supply, company_gstin,
            company_state, party_gstin, party_state, tax_rounding FROM app.invoices WHERE voucher_id = $1`,
    [id],
  );
}

export async function taxRows(s: Scenario, id: string): Promise<string[][]> {
  const rows = await s.q<{ rate: string; taxable: string; cgst: string; sgst: string; igst: string }>(
    `SELECT rate_percent::text AS rate, taxable::text AS taxable, cgst::text AS cgst, sgst::text AS sgst, igst::text AS igst
       FROM app.invoice_tax_lines WHERE voucher_id = $1 ORDER BY rate_percent`,
    [id],
  );
  return rows.map((r) => [r.rate, r.taxable, r.cgst, r.sgst, r.igst]);
}

/** The postings as [ledger, debit, credit, kind] in line order. */
export async function postings(s: Scenario, id: string): Promise<[string, string, string, string][]> {
  const rows = await s.q<{ ledger_id: string; debit: string; credit: string; line_kind: string }>(
    "SELECT ledger_id, debit::text AS debit, credit::text AS credit, line_kind FROM app.voucher_lines WHERE voucher_id = $1 ORDER BY line_no",
    [id],
  );
  return rows.map((r) => [r.ledger_id, r.debit, r.credit, r.line_kind]);
}

export async function balanced(s: Scenario, id: string): Promise<boolean> {
  const r = await s.one<{ ok: boolean }>(
    "SELECT sum(debit) = sum(credit) AS ok FROM app.voucher_lines WHERE voucher_id = $1",
    [id],
  );
  return r.ok;
}

export const byRate = (rows: readonly (readonly string[])[]) =>
  [...rows].sort((a, c) => (a[0]! < c[0]! ? -1 : a[0]! > c[0]! ? 1 : 0)).map((r) => [...r]);
export const rateOrder = (rows: readonly (readonly string[])[]) =>
  [...rows].sort((a, c) => Number(a[0]) - Number(c[0])).map((r) => [...r]);
