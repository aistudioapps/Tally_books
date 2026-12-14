/**
 * The credit-debit-notes module (src/modules/credit-debit-notes) against the REAL PostgreSQL through withTenant and the real
 * Prisma client (Phase 3d, D-068): the layer where "the function works in SQL" can still fail in the application (parameter
 * typing of uuid, date, jsonb and numeric, validation before the round trip, error mapping, JSON-serialisable views, the list
 * query), and where the notes meet the reports (ageing, the GST working papers) and the whole-company export. The rules of the
 * database itself are in credit-debit-notes.test.ts. Every figure below was worked out by hand. NOT verified by a Chartered
 * Accountant.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { issueVerifiedUser as issueRaw, type VerifiedUser } from "../../src/lib/auth/verified-user.server";
import { toCsv } from "../../src/lib/csv";
import { disconnectPrismaForTests } from "../../src/lib/db/client.server";
import { resetServerEnvForTests } from "../../src/lib/env.server";
import { createGroup, createLedger } from "../../src/modules/accounts";
import { createCompany } from "../../src/modules/companies";
import { exportCompany } from "../../src/modules/company-export";
import {
  getNote,
  getNoteSource,
  listNotes,
  listNotesOfInvoice,
  saveAndPostNote,
  saveNoteDraft,
} from "../../src/modules/credit-debit-notes";
import { createFinancialYear } from "../../src/modules/financial-years";
import {
  createGstLedgers,
  createTaxRate,
  getGstReport,
  getGstWorkingPapers,
  purchaseRegisterCsv,
  salesRegisterCsv,
  setGstRegistration,
} from "../../src/modules/gst";
import { createRoundOffLedger, getAgeing, getInvoice, saveAndPostInvoice } from "../../src/modules/invoices";
import { createParty } from "../../src/modules/parties";
import { setCompanyPolicy } from "../../src/modules/policies";
import { createReplacementDraft, postVoucher, reverseVoucher } from "../../src/modules/vouchers";
import { localUrl } from "../../scripts/db/lib.mjs";
import { mintToken, uuid, withClient } from "./support/db";

const issue = (f: { id: string; email: string | null; emailConfirmed: boolean }) =>
  issueRaw({ ...f, accessToken: mintToken({ sub: f.id }) });

const tag = uuid().slice(0, 8);
const ids = { users: [] as string[], companies: [] as string[] };
const make = async (label: string): Promise<VerifiedUser> => {
  const id = uuid();
  const email = `${label}-${tag}@example.test`;
  await withClient("admin", async (c) => {
    await c.query("SET session_replication_role = replica");
    await c.query("INSERT INTO app.users (id, email, full_name) VALUES ($1,$2,$3)", [id, email, `Note ${label}`]);
  });
  ids.users.push(id);
  return issue({ id, email, emailConfirmed: true });
};

const unwrap = <T>(r: { ok: true; value: T } | { ok: false; token: string }): T => {
  if (!r.ok) throw new Error(`expected ok, got ${r.token}`);
  return r.value;
};

const addMember = (co: string, user: VerifiedUser, role: string) =>
  withClient("admin", async (c) => {
    await c.query("SET session_replication_role = replica");
    const { rows } = await c.query("SELECT id FROM app.roles WHERE company_id IS NULL AND name = $1", [role]);
    await c.query("INSERT INTO app.memberships (company_id, user_id, role_id, status) VALUES ($1,$2,$3,'active')", [
      co,
      user.id,
      rows[0].id,
    ]);
  });

const COMPANY_GSTIN = "27AAAAA0000A1Z5";
const YEAR = { from: "2026-04-01", to: "2027-03-31" };

let owner: VerifiedUser, owner2: VerifiedUser, clerk: VerifiedUser, viewer: VerifiedUser, outsider: VerifiedUser;
let co: string, otherCo: string;
let sales: string, purchases: string, customer: string, supplier: string;
let rate18: string;
const inv = {} as { sales: string; bill: string };
const note = {} as { a: string; clerk: string; debit: string; gst: string; p1: string; scratch: string };

const salesLine = (amount: string, extra: Record<string, unknown> = {}) => ({
  description: "Goods",
  quantity: "1",
  rate: amount,
  ledgerId: sales,
  taxRateId: rate18,
  hsnSac: "7214",
  ...extra,
});

const draft = (original: string, lines: unknown[], extra: Record<string, unknown> = {}) => ({
  originalId: original,
  date: "2026-06-20",
  reason: "Price allowance agreed",
  lines,
  ...extra,
});
const allowance = (line: number, amount: string) => ({ originalLineNo: line, mode: "amount", amount });

beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", localUrl("app_runtime"));
  vi.stubEnv("AUTH_API_URL", "http://127.0.0.1:54321");
  resetServerEnvForTests();
  [owner, owner2, clerk, viewer, outsider] = [
    await make("owner"),
    await make("owner2"),
    await make("clerk"),
    await make("viewer"),
    await make("outsider"),
  ];
  co = unwrap(await createCompany(owner, { name: `Notes Co ${tag}`, fyStartMonth: 4 }));
  otherCo = unwrap(await createCompany(owner2, { name: `Other Notes Co ${tag}`, fyStartMonth: 4 }));
  ids.companies.push(co, otherCo);
  await addMember(co, clerk, "Data Entry");
  await addMember(co, viewer, "Viewer");
  unwrap(await createFinancialYear(owner, co, { label: "2026-27", startDate: "2026-04-01", endDate: "2027-03-31" }));
  const assets = unwrap(await createGroup(owner, co, { name: "Assets", nature: "asset" }));
  const income = unwrap(await createGroup(owner, co, { name: "Income", nature: "income" }));
  const expenses = unwrap(await createGroup(owner, co, { name: "Expenses", nature: "expense" }));
  const outputGroup = unwrap(await createGroup(owner, co, { name: "Duties and Taxes", nature: "liability" }));
  const inputGroup = unwrap(await createGroup(owner, co, { name: "Tax credits", nature: "asset" }));
  sales = unwrap(await createLedger(owner, co, { groupId: income, name: "Sales" }));
  purchases = unwrap(await createLedger(owner, co, { groupId: expenses, name: "Purchases" }));
  customer = unwrap(await createParty(owner, co, { kind: "customer", name: "Local Customer", groupId: assets }));
  supplier = unwrap(await createParty(owner, co, { kind: "supplier", name: "Pune Supplier", groupId: assets }));
  unwrap(await createRoundOffLedger(owner, co, { groupId: expenses }));
  unwrap(await setGstRegistration(owner, co, { type: "regular", gstin: COMPANY_GSTIN, state: "27" }));
  unwrap(await createGstLedgers(owner, co, { outputGroupId: outputGroup, inputGroupId: inputGroup }));
  rate18 = unwrap(await createTaxRate(owner, co, { name: "GST 18%", rate: "18" }));
  // the CSV working papers exist under the second GST scope only (the on-screen report exists under both)
  unwrap(await setCompanyPolicy(owner, co, { key: "gst_scope", value: "tax_invoice_plus_returns" }));
  // One taxed sales invoice (1000.00 at 18%, intra-state: CGST 90 + SGST 90, total 1180) and one purchase bill (400.00 at 18%).
  inv.sales = unwrap(
    await saveAndPostInvoice(owner, co, {
      kind: "sales",
      partyId: customer,
      date: "2026-06-15",
      lines: [salesLine("1000.00")],
    }),
  ).id;
  inv.bill = unwrap(
    await saveAndPostInvoice(owner, co, {
      kind: "purchase",
      partyId: supplier,
      date: "2026-06-16",
      lines: [salesLine("400.00", { ledgerId: purchases })],
    }),
  ).id;
}, 180_000);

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
      "credit_debit_note_tax_lines",
      "credit_debit_note_lines",
      "credit_debit_notes",
      "company_policies",
      "invoice_tax_lines",
      "gst_settings",
      "gst_registration",
      "party_tax_details",
      "invoice_lines",
      "tax_rates",
      "invoices",
      "invoice_settings",
      "voucher_lines",
      "voucher_reversals",
      "voucher_sequences",
      "voucher_number_formats",
      "vouchers",
      "ledgers",
      "account_groups",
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
});

describe("what a note is raised against", () => {
  it("shows the original's lines, what is left of them and the GST snapshot the note will take over", async () => {
    const source = await getNoteSource(owner, co, inv.sales);
    if (!source) throw new Error("expected a source");
    expect(source).toMatchObject({ kind: "credit_note", unavailable: null, today: expect.any(String) });
    expect(source.original).toMatchObject({ number: "1", total: "1180.00", partyName: "Local Customer" });
    expect(source.lines).toHaveLength(1);
    expect(source.lines[0]).toMatchObject({
      lineNo: 1,
      amount: "1000.00",
      taxRatePercent: "18.000",
      hsnSac: "7214",
      usedAmount: "0.00",
      usedQuantity: "0.000",
    });
    expect(source.gst).toMatchObject({ interstate: false, place: "27", taxRounding: "invoice_total_only" });
    expect(source.gst?.rates).toEqual([{ id: rate18, ratePercent: "18.000" }]);
    expect(JSON.parse(JSON.stringify(source))).toEqual(source);
  });

  it("a purchase bill is raised against with a DEBIT note; a malformed id, a viewer and another company's person get nothing", async () => {
    expect((await getNoteSource(owner, co, inv.bill))?.kind).toBe("debit_note");
    expect(await getNoteSource(owner, co, "nope")).toBeNull();
    expect(await getNoteSource(owner, co, uuid())).toBeNull();
    expect(await getNoteSource(viewer, co, inv.sales)).toBeNull(); // needs vouchers.create
    expect(await getNoteSource(outsider, co, inv.sales)).toBeNull();
    expect(await getNoteSource(owner2, co, inv.sales)).toBeNull();
    expect(await getNoteSource(owner2, otherCo, inv.sales)).toBeNull(); // the id of another company's invoice
  });
});

describe("saving a draft", () => {
  it("takes only the original line number and the amount, and works the tax out from the original's snapshot", async () => {
    note.a = unwrap(await saveNoteDraft(owner, co, draft(inv.sales, [allowance(1, "100.00")])));
    const view = await getNote(owner, co, note.a);
    if (!view) throw new Error("expected the note");
    expect(view.note).toMatchObject({
      kind: "credit_note",
      status: "draft",
      number: null,
      reason: "Price allowance agreed",
      subtotal: "100.00",
      taxTotal: "18.00",
      roundOff: "0.00",
      total: "118.00",
    });
    expect(view.note.original).toMatchObject({ id: inv.sales, number: "1", kind: "sales", reversed: false });
    expect(view.note.party.name).toBe("Local Customer");
    expect(view.note.lines).toHaveLength(1);
    expect(view.note.lines[0]).toMatchObject({
      originalLineNo: 1,
      mode: "amount",
      quantity: null,
      rate: null,
      amount: "100.00",
      taxRatePercent: "18.000",
      hsnSac: "7214",
      // the company rounds the tax once per rate ("invoice total only"), so a line carries no tax of its own
      cgst: null,
      sgst: null,
      igst: null,
    });
    expect(view.note.gst?.rows).toEqual([
      { ratePercent: "18.000", taxable: "100.00", cgst: "9.00", sgst: "9.00", igst: "0.00" },
    ]);
    expect(view.note.totalInWords).toMatch(/Rupees/i);
    expect(JSON.parse(JSON.stringify(view))).toEqual(view);
  });

  it("repeating the same idempotency key returns the same draft, and a draft can be saved again with new lines", async () => {
    const key = `key-${tag}-aaaa`;
    const first = unwrap(
      await saveNoteDraft(owner, co, draft(inv.sales, [allowance(1, "10.00")], { idempotencyKey: key })),
    );
    const second = unwrap(
      await saveNoteDraft(owner, co, draft(inv.sales, [allowance(1, "10.00")], { idempotencyKey: key })),
    );
    expect(second).toBe(first);
    const edited = unwrap(
      await saveNoteDraft(
        owner,
        co,
        draft(inv.sales, [allowance(1, "20.00")], { id: first, reason: "A better reason" }),
      ),
    );
    expect(edited).toBe(first);
    expect((await getNote(owner, co, first))?.note).toMatchObject({
      subtotal: "20.00", // 20.00 + 3.60 tax = 23.60, rounded to the whole rupee
      total: "24.00",
      reason: "A better reason",
    });
    note.scratch = first;
  });

  it("refuses with the database's fixed words: the reason, the amount, both fields, a cap, a line that is not there", async () => {
    const refused = async (raw: unknown) => {
      const r = await saveNoteDraft(owner, co, raw);
      return r.ok ? "ok" : r.token;
    };
    expect(await refused(draft(inv.sales, [allowance(1, "10.00")], { reason: "abc" }))).toBe("kg_note_reason_required");
    expect(await refused(draft(inv.sales, [allowance(1, "10.001")]))).toBe("kg_invalid_amount");
    expect(
      await refused(draft(inv.sales, [{ originalLineNo: 1, mode: "amount", amount: "5.00", quantity: "1" }])),
    ).toBe("kg_note_lines_invalid");
    expect(await refused(draft(inv.sales, [allowance(1, "5.00"), allowance(1, "6.00")]))).toBe("kg_note_lines_invalid"); // a repeat
    expect(await refused(draft(inv.sales, [allowance(1, "1000.01")]))).toBe("kg_note_exceeds_original");
    expect(await refused(draft(inv.sales, [allowance(7, "5.00")]))).not.toBe("ok"); // no such original line
    expect(await refused(draft(inv.sales, [{ originalLineNo: 1, mode: "quantity", quantity: "1" }]))).toBe(
      "kg_note_lines_invalid", // goods need an item line
    );
    expect(await refused(draft(uuid(), [allowance(1, "5.00")]))).toBe("kg_not_found");
    expect(await refused({ ...draft(inv.sales, [allowance(1, "5.00")]), originalId: "nope" })).toBe("kg_not_found");
  });

  it("a date before the original is refused", async () => {
    const r = await saveNoteDraft(owner, co, draft(inv.sales, [allowance(1, "5.00")], { date: "2026-06-01" }));
    expect(r).toMatchObject({ ok: false, token: "kg_note_date_before_original" });
  });

  it("who may do what: a viewer cannot save, a clerk saves a draft but cannot post it, a stranger finds nothing", async () => {
    expect(await saveNoteDraft(viewer, co, draft(inv.sales, [allowance(1, "5.00")]))).toMatchObject({
      ok: false,
      token: "kg_forbidden",
    });
    note.clerk = unwrap(await saveNoteDraft(clerk, co, draft(inv.sales, [allowance(1, "30.00")])));
    expect(await saveAndPostNote(clerk, co, draft(inv.sales, [allowance(1, "30.00")]))).toMatchObject({
      ok: false,
      token: "kg_forbidden",
    });
    expect(await postVoucher(clerk, co, { id: note.clerk })).toMatchObject({ ok: false, token: "kg_forbidden" });
    expect(await saveNoteDraft(outsider, co, draft(inv.sales, [allowance(1, "5.00")]))).toMatchObject({ ok: false });
    expect(await getNote(outsider, co, note.a)).toBeNull();
    expect(await listNotes(outsider, co, "credit_note")).toBeNull();
    // another company's owner cannot reach this company's note by its id, nor raise one against its invoice
    expect(await getNote(owner2, otherCo, note.a)).toBeNull();
    expect(await saveNoteDraft(owner2, otherCo, draft(inv.sales, [allowance(1, "5.00")]))).toMatchObject({
      ok: false,
      token: "kg_not_found",
    });
  });
});

describe("posting, the caps and the lists", () => {
  it("saves and posts in one step; the clerk's draft is posted by the owner; the numbers are the note series' own", async () => {
    const posted = unwrap(await saveAndPostNote(owner, co, draft(inv.sales, [allowance(1, "100.00")])));
    expect(posted.number).toBe("1");
    note.p1 = posted.id;
    expect(unwrap(await postVoucher(owner, co, { id: note.clerk }))).toBe("2");
    // the invoice's own number is untouched: "1" is a different series
    expect((await getInvoice(owner, co, inv.sales))?.invoice.number).toBe("1");
  });

  it("the posted note shows its postings: the sales and the two taxes undone, the customer credited", async () => {
    const view = await getNote(owner, co, note.p1);
    if (!view) throw new Error("expected the note");
    expect(view.note).toMatchObject({ status: "posted", number: "1", total: "118.00", reversedBy: null });
    expect(view.note.postedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    const byLedger = new Map(view.note.postings.map((p) => [`${p.ledgerName}|${p.kind}`, [p.debit, p.credit]]));
    expect(byLedger.get("Sales|normal")).toEqual(["100.00", "0.00"]);
    expect(byLedger.get("Output CGST|tax")).toEqual(["9.00", "0.00"]);
    expect(byLedger.get("Output SGST|tax")).toEqual(["9.00", "0.00"]);
    expect(byLedger.get("Local Customer|normal")).toEqual(["0.00", "118.00"]);
  });

  it("what is used shows on the next note's source, and a note beyond what is left is refused", async () => {
    const source = await getNoteSource(owner, co, inv.sales);
    expect(source?.lines[0]).toMatchObject({ usedAmount: "130.00" }); // 100 + the clerk's 30, both posted
    // 1000 - 130 = 870 is left
    expect(await saveNoteDraft(owner, co, draft(inv.sales, [allowance(1, "870.01")]))).toMatchObject({
      ok: false,
      token: "kg_note_exceeds_original",
    });
    unwrap(await saveNoteDraft(owner, co, draft(inv.sales, [allowance(1, "870.00")])));
  });

  it("the invoice's page lists its notes and what the live ones come to; a draft does not reduce it", async () => {
    const notes = await listNotesOfInvoice(owner, co, inv.sales);
    if (!notes) throw new Error("expected notes");
    expect(notes.noteKind).toBe("credit_note");
    expect(notes.liveTotal).toBe("153.00"); // 118.00 + 35.00 (30.00 + 5.40 tax = 35.40, rounded to the whole rupee)
    expect(notes.notes.filter((n) => n.status === "posted")).toHaveLength(2);
    expect(await listNotesOfInvoice(owner, co, inv.bill)).toMatchObject({ noteKind: "debit_note", notes: [] });
    expect(await listNotesOfInvoice(owner, co, "nope")).toBeNull();
    expect(await listNotesOfInvoice(outsider, co, inv.sales)).toBeNull();
  });

  it("lists credit notes only (a debit note is not among them), filters, sorts and counts what matches", async () => {
    const all = await listNotes(owner, co, "credit_note");
    if (!all) throw new Error("expected a list");
    expect(all.notes.every((n) => n.kind === "credit_note")).toBe(true);
    expect(all.matchCount).toBe(all.notes.length);
    expect(all.permissions).toContain("vouchers.view");
    const posted = await listNotes(owner, co, "credit_note", { status: "posted" });
    expect(posted?.notes.map((n) => n.number).sort()).toEqual(["1", "2"]);
    expect(posted?.matchedTotal).toBe("153.00");
    const found = await listNotes(owner, co, "credit_note", { q: "better reason" });
    expect(found?.notes.map((n) => n.id)).toEqual([note.scratch]);
    // the search text is matched literally: a % finds nothing, it is not a wildcard
    expect((await listNotes(owner, co, "credit_note", { q: "%" }))?.matchCount).toBe(0);
    const byTotal = await listNotes(owner, co, "credit_note", { sort: "total", dir: "asc" });
    const totals = byTotal?.notes.map((n) => n.total) ?? [];
    expect(totals).toEqual([...totals].sort((x, y) => Number(x) - Number(y)));
    expect((await listNotes(owner, co, "debit_note"))?.matchCount).toBe(0);
    expect(
      await listNotes(owner, co, "credit_note", { status: "nonsense", sort: "x", page: "-3", size: "7" }),
    ).not.toBeNull();
  });
});

describe("the reports see the notes", () => {
  it("receivables are shown at the invoice's total less the live notes (option B), and say so", async () => {
    const report = await getAgeing(owner, co, { kind: "sales", asOf: "2026-06-30" });
    if (!report) throw new Error("expected the ageing report");
    expect(report.notesApplied).toBe(true);
    // 1180.00 less 118.00 and 35.00 (both posted); no payment was received
    expect(report.totals.outstanding).toBe("1027.00");
    expect(report.totals.earlier).toBe("0.00");
    expect(report.totals.balance).toBe("1027.00");
  });

  it("an as-at date before the notes shows the full invoice and no note sentence", async () => {
    const report = await getAgeing(owner, co, { kind: "sales", asOf: "2026-06-17" });
    expect(report?.notesApplied).toBe(false);
    expect(report?.totals.outstanding).toBe("1180.00");
  });

  it("the GST report counts the note and takes its figures off the outward total, and the six ledgers still agree", async () => {
    const view = await getGstReport(owner, co, YEAR);
    const report = view?.report;
    if (!report) throw new Error("expected a report");
    expect(report.outward.notes).toBe(2);
    expect(report.outward.noteReversals).toBe(0);
    // the invoice's 1000.00 taxable and 90.00 + 90.00 tax, less the two notes (130.00 taxable, 11.70 + 11.70 tax)
    expect(report.outward.total).toMatchObject({ taxable: "870.00", cgst: "78.30", sgst: "78.30", igst: "0.00" });
    expect(report.ledgerCheck?.every((row) => row.difference === "0.00")).toBe(true);
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
  });

  it("the sales register has a labelled credit note row, negative, against the invoice; the purchase register has none yet", async () => {
    const papers = await getGstWorkingPapers(owner, co, YEAR);
    if (!papers) throw new Error("expected papers");
    const sales = toCsv(salesRegisterCsv(papers.events, { gstin: papers.gstin }, YEAR));
    expect(sales).toContain("Credit note,");
    expect(sales).toContain("-100.00");
    expect(sales).toContain("A credit note row is negative");
    const purchase = toCsv(purchaseRegisterCsv(papers.events, { gstin: papers.gstin }, YEAR));
    expect(purchase).not.toContain("Debit note");
    for (const text of [sales, purchase]) expect(text).not.toMatch(/compliant|filing-ready/i);
  });
});

describe("a debit note against a purchase bill", () => {
  it("is raised and posted as an allowance; the bill's input tax is reduced and the supplier debited", async () => {
    const posted = unwrap(
      await saveAndPostNote(owner, co, draft(inv.bill, [allowance(1, "100.00")], { reason: "Supplier credit" })),
    );
    note.debit = posted.id;
    const view = await getNote(owner, co, posted.id);
    expect(view?.note).toMatchObject({
      kind: "debit_note",
      status: "posted",
      total: "118.00",
      subtotal: "100.00",
      taxTotal: "18.00",
    });
    expect(view?.note.original).toMatchObject({ id: inv.bill, kind: "purchase" });
    const byLedger = new Map(view?.note.postings.map((p) => [`${p.ledgerName}|${p.kind}`, [p.debit, p.credit]]));
    expect(byLedger.get("Pune Supplier|normal")).toEqual(["118.00", "0.00"]);
    expect(byLedger.get("Purchases|normal")).toEqual(["0.00", "100.00"]);
    expect(byLedger.get("Input CGST|tax")).toEqual(["0.00", "9.00"]);
    const papers = await getGstWorkingPapers(owner, co, YEAR);
    if (!papers) throw new Error("expected papers");
    const purchase = toCsv(purchaseRegisterCsv(papers.events, { gstin: papers.gstin }, YEAR));
    expect(purchase).toContain("Debit note,");
    // the same company's note cannot be reached through the other kind's list or route
    expect((await listNotes(owner, co, "credit_note", { q: "Supplier credit" }))?.matchCount).toBe(0);
  });
});

describe("corrections: reverse the note, then replace it", () => {
  it("an invoice with a live note cannot be reversed; the note can, and then the invoice's cap is free again", async () => {
    expect(
      await reverseVoucher(owner, co, { id: inv.sales, reason: "Entered in error", date: "2026-06-30" }),
    ).toMatchObject({
      ok: false,
      token: "kg_original_has_notes",
    });
    unwrap(await reverseVoucher(owner, co, { id: note.p1, reason: "Wrong amount agreed", date: "2026-06-25" }));
    const view = await getNote(owner, co, note.p1);
    expect(view?.note.reversedBy).toMatchObject({ reason: "Wrong amount agreed" });
    const notes = await listNotesOfInvoice(owner, co, inv.sales);
    expect(notes?.notes.find((n) => n.id === note.p1)?.reversed).toBe(true);
    expect(notes?.liveTotal).toBe("35.00"); // only the clerk's note is live now
    expect((await getNoteSource(owner, co, inv.sales))?.lines[0]).toMatchObject({ usedAmount: "30.00" });
  });

  it("a replacement draft carries the reversed note's header and lines, links back, and posts as a new note", async () => {
    const replacement = unwrap(await createReplacementDraft(owner, co, { id: note.p1 }));
    const view = await getNote(owner, co, replacement);
    expect(view?.note).toMatchObject({
      status: "draft",
      reason: "Price allowance agreed",
      subtotal: "100.00",
      total: "118.00",
    });
    expect(view?.note.replaces).toMatchObject({ id: note.p1, number: "1" });
    expect((await getNote(owner, co, note.p1))?.note.replacedBy).toMatchObject({ id: replacement, status: "draft" });
    // edited before posting: 80.00 instead of 100.00
    unwrap(await saveNoteDraft(owner, co, draft(inv.sales, [allowance(1, "80.00")], { id: replacement })));
    unwrap(await postVoucher(owner, co, { id: replacement }));
    // 80.00 + 14.40 tax = 94.40, rounded to the whole rupee
    expect((await getNote(owner, co, replacement))?.note).toMatchObject({ status: "posted", total: "94.00" });
    const notes = await listNotesOfInvoice(owner, co, inv.sales);
    expect(notes?.liveTotal).toBe("129.00"); // 35.00 + 94.00
  });

  it("the GST report counts the reversal of the note and still agrees with the six ledgers", async () => {
    const report = (await getGstReport(owner, co, YEAR))?.report;
    expect(report?.outward.noteReversals).toBe(1);
    expect(report?.ledgerCheck?.every((row) => row.difference === "0.00")).toBe(true);
  });
});

describe("the whole-company export carries the notes", () => {
  it("has the three note files with the rows of the tables, the reason as text and the invoice each note is against", async () => {
    const outcome = await exportCompany(owner, co);
    if (outcome?.kind !== "ready") throw new Error(`expected a ready export, got ${outcome?.kind ?? "null"}`);
    const zip = Buffer.concat(outcome.parts).toString("utf8");
    for (const name of ["credit_debit_notes.csv", "credit_debit_note_lines.csv", "credit_debit_note_tax_lines.csv"]) {
      expect(zip, name).toContain(name);
    }
    const counts = await withClient("admin", async (c) => {
      const found: number[] = [];
      for (const table of ["credit_debit_notes", "credit_debit_note_lines", "credit_debit_note_tax_lines"]) {
        found.push(
          Number((await c.query(`SELECT count(*) FROM app.${table} WHERE company_id = $1`, [co])).rows[0].count),
        );
      }
      return found;
    });
    expect(counts[0]).toBeGreaterThanOrEqual(5);
    expect(zip).toContain("Price allowance agreed");
    expect(zip).toContain("Supplier credit");
    expect(zip).toContain(",credit_note,");
    expect(zip).toContain(",debit_note,");
    // someone who is not a member gets no export at all
    expect(await exportCompany(outsider, co)).toBeNull();
  });
});
