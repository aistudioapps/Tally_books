/**
 * The business-documents module (src/modules/business-documents) against the REAL PostgreSQL through withTenant and the real
 * Prisma client: the layer where "the function works in SQL" can still fail in the application (parameter typing of uuid, date,
 * jsonb and numeric, validation before the round trip, error mapping, JSON-serialisable views, the list query). The rules of the
 * database itself are tested in business-documents.test.ts. THESE ARE NOT ACCOUNTING ENTRIES; NOT CA-verified.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { issueVerifiedUser as issueRaw, type VerifiedUser } from "../../src/lib/auth/verified-user.server";
import { disconnectPrismaForTests } from "../../src/lib/db/client.server";
import { resetServerEnvForTests } from "../../src/lib/env.server";
import { createGroup, createLedger } from "../../src/modules/accounts";
import {
  availableActions,
  convertDocument,
  discardDocumentDraft,
  getDocument,
  getDocumentFormData,
  issueDocument,
  listDocuments,
  reviseDocument,
  saveAndIssueDocument,
  saveDocumentDraft,
  setDocumentStatus,
  type DocumentAction,
  type DocumentView,
} from "../../src/modules/business-documents";
import { createCompany } from "../../src/modules/companies";
import { createFinancialYear } from "../../src/modules/financial-years";
import { createTaxRate, setGstRegistration } from "../../src/modules/gst";
import { createRoundOffLedger, getInvoice, saveAndPostInvoice } from "../../src/modules/invoices";
import { createParty } from "../../src/modules/parties";
import { getTrialBalance } from "../../src/modules/reports";
import { createItem, getStockSummary } from "../../src/modules/stock";
import { discardDraft } from "../../src/modules/vouchers";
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
    await c.query("INSERT INTO app.users (id, email, full_name) VALUES ($1,$2,$3)", [id, email, `Doc ${label}`]);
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

interface World {
  co: string;
  sales: string;
  purchases: string;
  alpha: string;
  beta: string;
  vendor: string;
}

/** A company with one open year, a sales and a purchases ledger, two customers, a supplier and a Round Off ledger. */
async function makeWorld(label: string, creator: VerifiedUser): Promise<World> {
  const co = unwrap(await createCompany(creator, { name: `${label} ${tag}`, fyStartMonth: 4 }));
  ids.companies.push(co);
  unwrap(await createFinancialYear(creator, co, { label: "2026-27", startDate: "2026-04-01", endDate: "2027-03-31" }));
  const assets = unwrap(await createGroup(creator, co, { name: "Assets", nature: "asset" }));
  const income = unwrap(await createGroup(creator, co, { name: "Income", nature: "income" }));
  const expenses = unwrap(await createGroup(creator, co, { name: "Expenses", nature: "expense" }));
  const w: World = {
    co,
    sales: unwrap(await createLedger(creator, co, { groupId: income, name: "Sales" })),
    purchases: unwrap(await createLedger(creator, co, { groupId: expenses, name: "Purchases" })),
    alpha: unwrap(await createParty(creator, co, { kind: "customer", name: "Alpha Traders", groupId: assets })),
    beta: unwrap(await createParty(creator, co, { kind: "customer", name: "Beta Stores", groupId: assets })),
    vendor: unwrap(await createParty(creator, co, { kind: "supplier", name: "Vendor Supplies", groupId: assets })),
  };
  unwrap(await createRoundOffLedger(creator, co, { groupId: expenses }));
  return w;
}

let owner: VerifiedUser, owner2: VerifiedUser, dataEntry: VerifiedUser, viewer: VerifiedUser, outsider: VerifiedUser;
let w: World; // the main company
let other: World; // another company, owned by someone else

const doc = (world: World, extra: Record<string, unknown> = {}) => ({
  kind: "quotation",
  partyId: world.alpha,
  date: "2026-06-15",
  lines: [{ description: "Goods", quantity: "2", rate: "100.00" }],
  ...extra,
});
const order = (world: World, extra: Record<string, unknown> = {}) => doc(world, { kind: "sales_order", ...extra });
const purchaseOrder = (world: World, extra: Record<string, unknown> = {}) =>
  doc(world, { kind: "purchase_order", partyId: world.vendor, ...extra });

const view = async (id: string, user = owner, world = w): Promise<DocumentView> => {
  const v = await getDocument(user, world.co, id);
  if (!v) throw new Error("expected a document view");
  return v;
};
const issued = async (raw: Record<string, unknown>, world = w, user = owner): Promise<{ id: string; number: string }> =>
  unwrap(await saveAndIssueDocument(user, world.co, raw));

beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", localUrl("app_runtime"));
  vi.stubEnv("AUTH_API_URL", "http://127.0.0.1:54321");
  resetServerEnvForTests();
  [owner, owner2, dataEntry, viewer, outsider] = [
    await make("owner"),
    await make("owner2"),
    await make("clerk"),
    await make("viewer"),
    await make("outsider"),
  ];
  w = await makeWorld("Docs Co", owner);
  other = await makeWorld("Other Co", owner2);
  await addMember(w.co, dataEntry, "Data Entry");
  await addMember(w.co, viewer, "Viewer");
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
      "business_document_tax_lines",
      "business_document_lines",
      "business_documents",
      "business_document_sequences",
      "stock_layers",
      "stock_positions",
      "stock_movements",
      "stock_sequences",
      "stock_adjustment_lines",
      "stock_settings",
      "items",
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

describe("saving: validated before the round trip, refused with fixed messages, amounts as decimal strings", () => {
  it("refuses malformed input with fixed tokens that never leak SQL or the validator's text", async () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ["an unknown kind", doc(w, { kind: "invoice" }), "kg_invalid_document_kind"],
      ["no lines", doc(w, { lines: [] }), "kg_invalid_document_lines"],
      [
        "a quantity that is text",
        doc(w, { lines: [{ description: "G", quantity: "abc", rate: "1.00" }] }),
        "kg_invalid_quantity",
      ],
      [
        "a blank quantity",
        doc(w, { lines: [{ description: "G", quantity: "", rate: "1.00" }] }),
        "kg_invalid_quantity",
      ],
      [
        "a rate with three decimals",
        doc(w, { lines: [{ description: "G", quantity: "1", rate: "1.234" }] }),
        "kg_invalid_rate",
      ],
      ["a blank rate", doc(w, { lines: [{ description: "G", quantity: "1", rate: "" }] }), "kg_invalid_rate"],
      [
        "a line amount with more than two decimals",
        doc(w, { lines: [{ description: "G", quantity: "0.5", rate: "33.33" }] }),
        "kg_line_amount_inexact",
      ],
      [
        "a zero line amount",
        doc(w, { lines: [{ description: "G", quantity: "1", rate: "0.00" }] }),
        "kg_line_amount_zero",
      ],
      ["an impossible date", doc(w, { date: "2026-02-30" }), "kg_invalid_date"],
      ["valid-until on a sales order", order(w, { validUntil: "2026-07-01" }), "kg_invalid_valid_until"],
      ["delivery date on a quotation", doc(w, { deliveryDate: "2026-07-01" }), "kg_invalid_delivery_date"],
      ["valid-until before the date", doc(w, { validUntil: "2026-06-01" }), "kg_invalid_valid_until"],
      ["a state code that is not on the list", doc(w, { placeOfSupply: "28" }), "kg_invalid_state"],
      ["a party that is not an id", doc(w, { partyId: "not-an-id" }), "kg_invalid_party"],
      [
        "a tax rate that is not an id",
        doc(w, { lines: [{ description: "G", quantity: "1", rate: "1.00", taxRateId: "x" }] }),
        "kg_not_found",
      ],
      [
        "a bad HSN/SAC",
        doc(w, { lines: [{ description: "G", quantity: "1", rate: "1.00", hsnSac: "12" }] }),
        "kg_invalid_hsn",
      ],
      ["not even an object", "garbage" as unknown as Record<string, unknown>, "kg_invalid_argument"],
    ];
    for (const [name, raw, token] of cases) {
      const result = await saveDocumentDraft(owner, w.co, raw);
      expect(result, name).toMatchObject({ ok: false, token });
      if (!result.ok) expect(result.error, name).not.toMatch(/kg_|sql|violat|zod|expected/i);
    }
    expect((await listDocuments(owner, w.co, "quotation"))!.matchCount).toBe(0); // nothing was written
  });

  it("saves a draft and shows it back as a JSON-safe view with exact decimal strings, the total in words and the actions it offers", async () => {
    const id = unwrap(
      await saveDocumentDraft(
        owner,
        w.co,
        doc(w, {
          lines: [
            { description: "Widget", quantity: "2.5", rate: "10.00" },
            { description: "Service", quantity: "1", rate: "7.50" },
          ],
          validUntil: "2026-06-30",
          notes: "Delivery in two weeks",
        }),
      ),
    );
    const v = await view(id);
    expect(JSON.parse(JSON.stringify(v))).toEqual(v);
    expect(v.document).toMatchObject({
      id,
      kind: "quotation",
      status: "draft",
      number: null,
      date: "2026-06-15",
      validUntil: "2026-06-30",
      deliveryDate: null,
      notes: "Delivery in two weeks",
      subtotal: "32.50",
      taxTotal: "0.00",
      roundOff: "0.50",
      total: "33.00",
      totalInWords: "Rupees Thirty Three Only",
      gst: null,
      statusReason: null,
      issuedAt: null,
      revises: null,
      revisedBy: null,
      converted: null,
      party: { id: w.alpha, name: "Alpha Traders", kind: "customer", active: true },
    });
    expect(v.document.lines).toMatchObject([
      {
        lineNo: 1,
        description: "Widget",
        quantity: "2.500",
        rate: "10.00",
        amount: "25.00",
        itemId: null,
        taxRateId: null,
      },
      { lineNo: 2, description: "Service", quantity: "1.000", rate: "7.50", amount: "7.50" },
    ]);
    expect(v.companyName).toBe(`Docs Co ${tag}`);
    expect(v.actions).toEqual(["edit", "issue", "discard"]);
    for (const text of [v.document.subtotal, v.document.total, v.document.taxTotal, v.document.roundOff]) {
      expect(typeof text).toBe("string");
    }
    // editing the draft through the same call (the id stays)
    expect(
      unwrap(
        await saveDocumentDraft(
          owner,
          w.co,
          doc(w, { id, lines: [{ description: "Only", quantity: "3", rate: "5.00" }] }),
        ),
      ),
    ).toBe(id);
    expect((await view(id)).document).toMatchObject({
      subtotal: "15.00",
      total: "15.00",
      lines: [{ description: "Only" }],
    });
  });

  it("a company, user, role, status or number in the input is not a field: the draft belongs to the company in the address, to the signed-in user, and is a draft", async () => {
    const id = unwrap(
      await saveDocumentDraft(
        owner,
        w.co,
        doc(w, {
          companyId: other.co,
          company_id: other.co,
          createdBy: owner2.id,
          userId: owner2.id,
          roleId: uuid(),
          status: "issued",
          number: "QT-999",
          lines: [{ description: "Forged", quantity: "1", rate: "1.00", companyId: other.co, company_id: other.co }],
        }),
      ),
    );
    const row = await withClient(
      "admin",
      async (c) =>
        (
          await c.query(
            "SELECT company_id, created_by, status, number, (SELECT count(*)::int FROM app.business_document_lines l WHERE l.document_id = d.id AND l.company_id = d.company_id) AS lines FROM app.business_documents d WHERE id = $1",
            [id],
          )
        ).rows[0],
    );
    expect(row).toEqual({ company_id: w.co, created_by: owner.id, status: "draft", number: null, lines: 1 });
    expect(await getDocument(owner, other.co, id)).toBeNull(); // not a member of the other company: the same "not found"
  });

  it("a repeated submission with the same key returns the same draft (a double click is not two documents)", async () => {
    const before = (await listDocuments(owner, w.co, "purchase_order"))!.matchCount;
    const a = unwrap(await saveDocumentDraft(owner, w.co, purchaseOrder(w, { idempotencyKey: "form-0001-aaaa" })));
    const b = unwrap(await saveDocumentDraft(owner, w.co, purchaseOrder(w, { idempotencyKey: "form-0001-aaaa" })));
    expect(b).toBe(a);
    expect((await listDocuments(owner, w.co, "purchase_order"))!.matchCount).toBe(before + 1);
    expect(await saveDocumentDraft(owner, w.co, purchaseOrder(w, { idempotencyKey: "x" }))).toMatchObject({
      ok: false,
    });
  });

  it("the entry form's data: only the parties the kind may use, the ledgers for converting, the rates and the years; nothing for a viewer", async () => {
    unwrap(await setGstRegistration(owner, w.co, { type: "regular", gstin: "27AAAAA0000A1Z5", state: "27" }));
    unwrap(await createTaxRate(owner, w.co, { name: "GST 18", rate: "18" }));
    const quote = await getDocumentFormData(owner, w.co, "quotation");
    expect(quote).not.toBeNull();
    expect(quote!.kind).toBe("quotation");
    expect(quote!.parties.map((p) => p.name).sort()).toEqual(["Alpha Traders", "Beta Stores"]);
    expect(quote!.ledgers.map((l) => l.name)).toEqual(expect.arrayContaining(["Sales", "Purchases"]));
    expect(quote!.gst).toMatchObject({ enabled: true, companyState: "27" });
    expect(quote!.gst.rates.map((r) => r.ratePercent)).toContain("18.000");
    expect(quote!.years.length).toBe(1);
    expect(JSON.parse(JSON.stringify(quote))).toEqual(quote);
    const po = await getDocumentFormData(owner, w.co, "purchase_order");
    expect(po!.parties.map((p) => p.name)).toEqual(["Vendor Supplies"]);
    expect((await getDocumentFormData(dataEntry, w.co, "sales_order"))!.parties).toHaveLength(2);
    expect(await getDocumentFormData(viewer, w.co, "quotation")).toBeNull(); // vouchers.create needed
    expect(await getDocumentFormData(outsider, w.co, "quotation")).toBeNull();
    expect(await getDocumentFormData(owner, w.co, "invoice")).toBeNull();
    expect(await getDocumentFormData(owner, "not-a-company", "quotation")).toBeNull();
  });

  it("a taxed document is saved and shown with its GST block, with no GST ledgers chosen; converting it needs them and says so", async () => {
    const form = await getDocumentFormData(owner, w.co, "quotation");
    const rate = form!.gst.rates.find((r) => r.ratePercent === "18.000")!;
    const q = await issued(
      doc(w, {
        lines: [{ description: "Taxed goods", quantity: "1", rate: "100.00", taxRateId: rate.id, hsnSac: "1234" }],
      }),
    );
    const v = await view(q.id);
    expect(v.document).toMatchObject({ subtotal: "100.00", taxTotal: "18.00", total: "118.00", roundOff: "0.00" });
    expect(v.document.gst).toMatchObject({
      taxRounding: "invoice_total_only",
      place: "27",
      companyGstin: "27AAAAA0000A1Z5",
      companyState: "27",
      interstate: false,
      taxTotal: "18.00",
      rows: [{ ratePercent: "18.000", taxable: "100.00", cgst: "9.00", sgst: "9.00", igst: "0.00" }],
    });
    expect(v.document.lines[0]).toMatchObject({ taxRatePercent: "18.000", taxRateName: "GST 18", hsnSac: "1234" });
    expect(await convertDocument(owner, w.co, { id: q.id, ledgerId: w.sales })).toMatchObject({
      ok: false,
      token: "kg_gst_ledgers_required",
    });
    expect((await view(q.id)).document.status).toBe("issued"); // nothing changed
  });
});

describe("numbering and the lifecycle through the module", () => {
  it("saveAndIssue numbers the document; issuing again returns the same number; QT-, SO- and PO- count on their own", async () => {
    const world = await makeWorld("Numbers Co", owner);
    const a = await issued(doc(world), world);
    const b = await issued(doc(world), world);
    expect([a.number, b.number]).toEqual(["QT-1", "QT-2"]);
    expect(unwrap(await issueDocument(owner, world.co, { id: a.id }))).toBe("QT-1");
    expect((await issued(order(world), world)).number).toBe("SO-1");
    expect((await issued(purchaseOrder(world), world)).number).toBe("PO-1");
    const v = await view(b.id, owner, world);
    expect(v.document).toMatchObject({ status: "issued", number: "QT-2" });
    expect(v.document.issuedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(v.actions).toEqual(["accept", "reject", "convert", "revise"]);
  });

  it("saveAndIssue is atomic: when issuing is refused nothing is saved and no number is burned", async () => {
    const world = await makeWorld("Atomic Co", owner);
    const before = (await listDocuments(owner, world.co, "quotation"))!.matchCount;
    expect(await saveAndIssueDocument(owner, world.co, doc(world, { date: "2030-01-01" }))).toMatchObject({
      ok: false,
      token: "kg_no_financial_year",
    });
    expect((await listDocuments(owner, world.co, "quotation"))!.matchCount).toBe(before);
    expect((await issued(doc(world), world)).number).toBe("QT-1");
  });

  it("a quotation is accepted, rejected or expired; a reason is kept; the actions follow the state", async () => {
    const accepted = await issued(doc(w));
    unwrap(await setDocumentStatus(owner, w.co, { id: accepted.id, status: "accepted", reason: "Agreed by phone" }));
    const v = await view(accepted.id);
    expect(v.document).toMatchObject({ status: "accepted", statusReason: "Agreed by phone" });
    expect(v.document.statusChangedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(v.actions).toEqual(["convert", "revise"]);
    expect(await setDocumentStatus(owner, w.co, { id: accepted.id, status: "rejected" })).toMatchObject({
      ok: false,
      token: "kg_document_status",
    });

    const rejected = await issued(doc(w));
    unwrap(await setDocumentStatus(owner, w.co, { id: rejected.id, status: "rejected", reason: "Too expensive" }));
    expect((await view(rejected.id)).actions).toEqual(["revise"]);

    const lapsed = await issued(doc(w, { validUntil: "2026-06-20" })); // long past
    expect((await view(lapsed.id)).actions).toEqual(["accept", "reject", "expire", "convert", "revise"]);
    unwrap(await setDocumentStatus(owner, w.co, { id: lapsed.id, status: "expired" }));
    const open = await issued(doc(w, { validUntil: "2099-12-31" }));
    expect(await setDocumentStatus(owner, w.co, { id: open.id, status: "expired" })).toMatchObject({
      ok: false,
      token: "kg_document_not_expired",
    });
  });

  it("an order is confirmed or cancelled; cancelling needs a reason of 10 characters, checked before the round trip", async () => {
    const o = await issued(order(w, { deliveryDate: "2026-07-15" }));
    expect((await view(o.id)).document).toMatchObject({ deliveryDate: "2026-07-15", validUntil: null });
    expect((await view(o.id)).actions).toEqual(["confirm", "cancel", "revise"]);
    expect(await setDocumentStatus(owner, w.co, { id: o.id, status: "cancelled" })).toMatchObject({
      ok: false,
      token: "kg_document_reason_required",
    });
    expect(await setDocumentStatus(owner, w.co, { id: o.id, status: "cancelled", reason: "too short" })).toMatchObject({
      ok: false,
      token: "kg_document_reason_required",
    });
    expect(await setDocumentStatus(owner, w.co, { id: o.id, status: "accepted" })).toMatchObject({
      ok: false,
      token: "kg_document_status",
    });
    expect(await setDocumentStatus(owner, w.co, { id: o.id, status: "bogus" })).toMatchObject({ ok: false });
    unwrap(await setDocumentStatus(owner, w.co, { id: o.id, status: "confirmed" }));
    expect((await view(o.id)).actions).toEqual(["cancel", "convert", "revise"]);
    unwrap(
      await setDocumentStatus(owner, w.co, { id: o.id, status: "cancelled", reason: "Customer withdrew the order" }),
    );
    const v = await view(o.id);
    expect(v.document).toMatchObject({ status: "cancelled", statusReason: "Customer withdrew the order" });
    expect(v.actions).toEqual([]);
  });

  it("revising: a linked draft; the original is superseded when the revision is issued, and each shows the link to the other", async () => {
    const original = await issued(doc(w, { notes: "First terms" }));
    const revisionId = unwrap(await reviseDocument(owner, w.co, { id: original.id }));
    expect(await reviseDocument(owner, w.co, { id: original.id })).toMatchObject({
      ok: false,
      token: "kg_revision_exists",
    });
    let o = await view(original.id);
    expect(o.document.status).toBe("issued");
    expect(o.document.revisedBy).toEqual({ id: revisionId, number: null, status: "draft" });
    expect(o.actions).not.toContain("revise"); // a revision is already in progress
    const r = await view(revisionId);
    expect(r.document).toMatchObject({
      status: "draft",
      number: null,
      notes: "First terms",
      revises: { id: original.id, number: original.number, status: "issued" },
    });
    unwrap(
      await saveDocumentDraft(
        owner,
        w.co,
        doc(w, {
          id: revisionId,
          notes: "Second terms",
          lines: [{ description: "Goods", quantity: "3", rate: "100.00" }],
        }),
      ),
    );
    const number = unwrap(await issueDocument(owner, w.co, { id: revisionId }));
    expect(number).not.toBe(original.number);
    o = await view(original.id);
    expect(o.document).toMatchObject({
      status: "superseded",
      number: original.number,
      total: "200.00",
      notes: "First terms",
    }); // kept exactly
    expect(o.document.revisedBy).toMatchObject({ id: revisionId, number, status: "issued" });
    expect(o.actions).toEqual([]);
    expect((await view(revisionId)).document).toMatchObject({ status: "issued", total: "300.00" });
    expect(await reviseDocument(owner, w.co, { id: original.id })).toMatchObject({
      ok: false,
      token: "kg_document_status",
    });
  });

  it("discarding a draft keeps the row; discarding the revision leaves the original untouched and revisable; an issued document cannot be discarded", async () => {
    const original = await issued(doc(w));
    const revisionId = unwrap(await reviseDocument(owner, w.co, { id: original.id }));
    unwrap(await discardDocumentDraft(owner, w.co, { id: revisionId }));
    unwrap(await discardDocumentDraft(owner, w.co, { id: revisionId })); // twice is harmless
    expect((await view(revisionId)).document.status).toBe("discarded");
    expect((await view(original.id)).document).toMatchObject({ status: "issued", revisedBy: null });
    expect((await view(original.id)).actions).toContain("revise");
    expect(await discardDocumentDraft(owner, w.co, { id: original.id })).toMatchObject({
      ok: false,
      token: "kg_document_status",
    });
    expect(await saveDocumentDraft(owner, w.co, doc(w, { id: revisionId }))).toMatchObject({
      ok: false,
      token: "kg_document_immutable",
    });
    expect(await saveDocumentDraft(owner, w.co, doc(w, { id: original.id }))).toMatchObject({
      ok: false,
      token: "kg_document_immutable",
    });
  });
});

describe("converting to a draft invoice or bill, once", () => {
  it("a quotation becomes a draft sales invoice (not posted, no number); the document shows the link; converting again is refused until that draft is discarded", async () => {
    const q = await issued(
      doc(w, {
        notes: "Terms apply",
        lines: [
          { description: "Goods", quantity: "2", rate: "100.00" },
          { description: "More", quantity: "3", rate: "33.33" },
        ],
      }),
    );
    expect(await convertDocument(owner, w.co, { id: q.id })).toMatchObject({
      ok: false,
      token: "kg_document_ledger_required",
    }); // the ledger is needed
    expect(await convertDocument(owner, w.co, { id: q.id, ledgerId: "not-an-id" })).toMatchObject({
      ok: false,
      token: "kg_document_ledger_required",
    });
    const first = unwrap(
      await convertDocument(owner, w.co, { id: q.id, ledgerId: w.sales, idempotencyKey: "convert-key-0001" }),
    );
    expect(
      unwrap(await convertDocument(owner, w.co, { id: q.id, ledgerId: w.sales, idempotencyKey: "convert-key-0001" })),
    ).toBe(first);
    const invoice = (await getInvoice(owner, w.co, first))!.invoice;
    expect(invoice).toMatchObject({
      kind: "sales",
      status: "draft",
      number: null,
      notes: "Terms apply",
      total: "300.00",
      subtotal: "299.99",
      roundOff: "0.01",
      postedAt: null,
    });
    expect(invoice.party).toMatchObject({ id: w.alpha });
    expect(invoice.lines.map((l) => [l.description, l.quantity, l.rate, l.amount])).toEqual([
      ["Goods", "2.000", "100.00", "200.00"],
      ["More", "3.000", "33.33", "99.99"],
    ]);
    const v = await view(q.id);
    expect(v.document.status).toBe("converted");
    expect(v.document.converted).toEqual({ id: first, number: null, status: "draft", discarded: false });
    expect(v.actions).toEqual([]);
    expect(
      await convertDocument(owner, w.co, { id: q.id, ledgerId: w.sales, idempotencyKey: "convert-key-0002" }),
    ).toMatchObject({ ok: false, token: "kg_already_converted" });

    unwrap(await discardDraft(owner, w.co, { id: first }));
    const again = await view(q.id);
    expect(again.document.converted).toMatchObject({ id: first, status: "discarded", discarded: true });
    expect(again.actions).toEqual(["convert"]);
    const second = unwrap(
      await convertDocument(owner, w.co, { id: q.id, ledgerId: w.sales, idempotencyKey: "convert-key-0003" }),
    );
    expect(second).not.toBe(first);
    expect((await view(q.id)).document.converted).toMatchObject({ id: second, status: "draft", discarded: false });
  });

  it("a purchase order becomes a draft purchase bill to its supplier; a sales order converts only once confirmed", async () => {
    const po = await issued(
      purchaseOrder(w, { lines: [{ description: "Raw material", quantity: "10", rate: "12.50" }] }),
    );
    expect(await convertDocument(owner, w.co, { id: po.id, ledgerId: w.purchases })).toMatchObject({
      ok: false,
      token: "kg_document_status",
    }); // not confirmed
    unwrap(await setDocumentStatus(owner, w.co, { id: po.id, status: "confirmed" }));
    const bill = unwrap(await convertDocument(owner, w.co, { id: po.id, ledgerId: w.purchases }));
    expect((await getInvoice(owner, w.co, bill))!.invoice).toMatchObject({
      kind: "purchase",
      status: "draft",
      total: "125.00",
      party: { id: w.vendor },
    });

    const so = await issued(order(w));
    expect(await convertDocument(owner, w.co, { id: so.id, ledgerId: w.sales })).toMatchObject({
      ok: false,
      token: "kg_document_status",
    });
    unwrap(await setDocumentStatus(owner, w.co, { id: so.id, status: "confirmed" }));
    const invoice = unwrap(await convertDocument(owner, w.co, { id: so.id, ledgerId: w.sales }));
    expect((await getInvoice(owner, w.co, invoice))!.invoice).toMatchObject({ kind: "sales", status: "draft" });
    expect((await view(so.id)).document.status).toBe("converted");
  });

  it("an item line converts without any stock being reserved or checked", async () => {
    const world = await makeWorld("Stock Co", owner);
    const item = unwrap(
      await createItem(owner, world.co, {
        name: "Widget",
        code: "W-1",
        unit: "pcs",
        saleRate: "200.00",
        purchaseRate: "100.00",
      }),
    );
    const q = await issued(
      doc(world, { lines: [{ description: "Widget", quantity: "1000", rate: "200.00", itemId: item }] }),
      world,
    );
    const v = await view(q.id, owner, world);
    expect(v.document.lines[0]).toMatchObject({
      itemId: item,
      itemName: "Widget",
      itemUnit: "pcs",
      quantity: "1000.000",
    });
    // the invoice engine needs the stock ledgers for an item line; the document did not
    expect(await convertDocument(owner, world.co, { id: q.id, ledgerId: world.sales })).toMatchObject({
      ok: false,
      token: "kg_stock_ledgers_required",
    });
    expect((await view(q.id, owner, world)).document.status).toBe("issued");
    const summary = await getStockSummary(owner, world.co, "2027-03-31");
    expect(summary).not.toBeNull();
    expect(summary!.rows).toEqual([]); // no movement: a quotation for 1000 units reserved nothing
  });
});

describe("a document is not an accounting entry: books, trial balance and stock are unchanged by every step", () => {
  it("saving, issuing, accepting, revising, converting and cancelling leave the Trial Balance and the stock summary exactly as they were", async () => {
    const world = await makeWorld("Books Co", owner);
    unwrap(
      await saveAndPostInvoice(owner, world.co, {
        kind: "sales",
        partyId: world.alpha,
        date: "2026-06-15",
        lines: [{ description: "Real sale", quantity: "1", rate: "100.00", ledgerId: world.sales }],
      }),
    );
    const input = { asOn: "2027-03-31" };
    const tbBefore = await getTrialBalance(owner, world.co, input);
    const stockBefore = await getStockSummary(owner, world.co, "2027-03-31");
    expect(tbBefore).not.toBeNull();
    expect(JSON.stringify(tbBefore)).toContain("100.00"); // the real sale is in it

    const big = await issued(
      doc(world, { lines: [{ description: "Big quote", quantity: "1", rate: "999999.00" }] }),
      world,
    );
    unwrap(await setDocumentStatus(owner, world.co, { id: big.id, status: "accepted" }));
    const rev = unwrap(await reviseDocument(owner, world.co, { id: big.id }));
    unwrap(await issueDocument(owner, world.co, { id: rev }));
    const o = await issued(
      order(world, { lines: [{ description: "Big order", quantity: "1", rate: "500000.00" }] }),
      world,
    );
    unwrap(await setDocumentStatus(owner, world.co, { id: o.id, status: "confirmed" }));
    unwrap(await convertDocument(owner, world.co, { id: o.id, ledgerId: world.sales })); // a DRAFT invoice: not posted
    const o2 = await issued(order(world), world);
    unwrap(await setDocumentStatus(owner, world.co, { id: o2.id, status: "cancelled", reason: "Customer withdrew" }));
    const dropped = unwrap(await saveDocumentDraft(owner, world.co, purchaseOrder(world)));
    unwrap(await discardDocumentDraft(owner, world.co, { id: dropped }));

    expect(await getTrialBalance(owner, world.co, input)).toEqual(tbBefore);
    expect(await getStockSummary(owner, world.co, "2027-03-31")).toEqual(stockBefore);
    const posted = await withClient(
      "admin",
      async (c) =>
        (
          await c.query("SELECT count(*)::int AS n FROM app.vouchers WHERE company_id = $1 AND status = 'posted'", [
            world.co,
          ])
        ).rows[0].n,
    );
    expect(posted).toBe(1); // only the real sale
  });
});

describe("the list: filters, sorting and paging, all by bound parameters", () => {
  let list: World;
  const numbers = (v: Awaited<ReturnType<typeof listDocuments>>) => v!.documents.map((d) => d.number ?? "Draft");
  beforeAll(async () => {
    list = await makeWorld("List Co", owner);
    const quote = (partyId: string, date: string, rate: string) =>
      doc(list, { partyId, date, lines: [{ description: "Goods", quantity: "1", rate }] });
    await issued(quote(list.alpha, "2026-06-01", "100.00"), list); // QT-1
    await issued(quote(list.alpha, "2026-06-10", "250.00"), list); // QT-2
    await issued(quote(list.beta, "2026-07-01", "50.00"), list); // QT-3
    const rejected = await issued(quote(list.beta, "2026-08-15", "75.00"), list); // QT-4
    unwrap(await setDocumentStatus(owner, list.co, { id: rejected.id, status: "rejected", reason: "Too expensive" }));
    unwrap(await saveDocumentDraft(owner, list.co, quote(list.alpha, "2026-09-01", "10.00"))); // a draft
    // 13 sales orders for the paging test; one purchase order that must never show in either list
    for (let i = 1; i <= 13; i++)
      unwrap(await saveDocumentDraft(owner, list.co, order(list, { date: `2026-06-${String(i).padStart(2, "0")}` })));
    unwrap(await saveDocumentDraft(owner, list.co, purchaseOrder(list)));
  }, 120_000);

  it("shows one kind only, newest first, with the number, party and total as strings", async () => {
    const quotes = await listDocuments(owner, list.co, "quotation");
    expect(numbers(quotes)).toEqual(["Draft", "QT-4", "QT-3", "QT-2", "QT-1"]);
    expect(quotes).toMatchObject({ matchCount: 5, page: 1, pageCount: 1, limit: 50 });
    expect(quotes!.documents.every((d) => d.kind === "quotation")).toBe(true);
    expect(quotes!.documents[1]).toMatchObject({
      status: "rejected",
      partyName: "Beta Stores",
      total: "75.00",
      date: "2026-08-15",
      revisesNumber: null,
    });
    expect((await listDocuments(owner, list.co, "purchase_order"))!.matchCount).toBe(1);
    expect((await listDocuments(owner, list.co, "sales_order"))!.matchCount).toBe(13);
    expect(await listDocuments(owner, list.co, "invoice")).toBeNull();
    expect(JSON.parse(JSON.stringify(quotes))).toEqual(quotes);
  });

  it("filters by status, party, date range and text (number or party name, any case); a bad filter is ignored, never an error", async () => {
    expect(numbers(await listDocuments(owner, list.co, "quotation", { status: "rejected" }))).toEqual(["QT-4"]);
    expect(numbers(await listDocuments(owner, list.co, "quotation", { status: "draft" }))).toEqual(["Draft"]);
    expect(numbers(await listDocuments(owner, list.co, "quotation", { party: list.alpha }))).toEqual([
      "Draft",
      "QT-2",
      "QT-1",
    ]);
    expect(numbers(await listDocuments(owner, list.co, "quotation", { from: "2026-06-05", to: "2026-07-31" }))).toEqual(
      ["QT-3", "QT-2"],
    );
    expect(numbers(await listDocuments(owner, list.co, "quotation", { q: "beta" }))).toEqual(["QT-4", "QT-3"]);
    expect(numbers(await listDocuments(owner, list.co, "quotation", { q: "qt-2" }))).toEqual(["QT-2"]);
    expect(numbers(await listDocuments(owner, list.co, "quotation", { q: "QT" }))).toHaveLength(4);
    for (const bad of [
      { status: "bogus" },
      { party: "not-an-id" },
      { from: "yesterday" },
      { to: "2026-02-30" },
      { sort: "id; DROP TABLE app.vouchers" },
      { dir: "sideways" },
      { page: "abc" },
      { size: "9999" },
    ]) {
      const r = await listDocuments(owner, list.co, "quotation", bad);
      expect(r, JSON.stringify(bad)).not.toBeNull();
      expect(r!.matchCount, JSON.stringify(bad)).toBe(5);
    }
  });

  it("text search is literal: % and _ match nothing, and an injection attempt is only text", async () => {
    for (const q of ["%", "_", "!", "QT-%", "'; DROP TABLE app.business_documents; --", '" OR 1=1 --', "\\"]) {
      const r = await listDocuments(owner, list.co, "quotation", { q });
      expect(r, q).not.toBeNull();
      expect(r!.matchCount, q).toBe(0);
    }
    expect((await listDocuments(owner, list.co, "quotation"))!.matchCount).toBe(5); // the table is still there
  });

  it("sorts by date, number (numeric, drafts last) and total, either way", async () => {
    expect(numbers(await listDocuments(owner, list.co, "quotation", { sort: "date", dir: "asc" }))).toEqual([
      "QT-1",
      "QT-2",
      "QT-3",
      "QT-4",
      "Draft",
    ]);
    expect(numbers(await listDocuments(owner, list.co, "quotation", { sort: "number", dir: "asc" }))).toEqual([
      "QT-1",
      "QT-2",
      "QT-3",
      "QT-4",
      "Draft",
    ]);
    expect(numbers(await listDocuments(owner, list.co, "quotation", { sort: "number", dir: "desc" }))).toEqual([
      "QT-4",
      "QT-3",
      "QT-2",
      "QT-1",
      "Draft",
    ]);
    expect(numbers(await listDocuments(owner, list.co, "quotation", { sort: "total", dir: "asc" }))).toEqual([
      "Draft",
      "QT-3",
      "QT-4",
      "QT-1",
      "QT-2",
    ]);
    expect(numbers(await listDocuments(owner, list.co, "quotation", { sort: "total", dir: "desc" }))).toEqual([
      "QT-2",
      "QT-1",
      "QT-4",
      "QT-3",
      "Draft",
    ]);
  });

  it("pages: a page size of 10 splits 13 orders into 10 and 3; a page past the end shows the last page", async () => {
    const first = await listDocuments(owner, list.co, "sales_order", { size: 10 });
    expect(first).toMatchObject({ matchCount: 13, page: 1, pageCount: 2, limit: 10 });
    expect(first!.documents).toHaveLength(10);
    const second = await listDocuments(owner, list.co, "sales_order", { size: 10, page: 2 });
    expect(second).toMatchObject({ page: 2, pageCount: 2 });
    expect(second!.documents).toHaveLength(3);
    const stale = await listDocuments(owner, list.co, "sales_order", { size: 10, page: 99 });
    expect(stale).toMatchObject({ page: 2, pageCount: 2 });
    expect(new Set([...first!.documents, ...second!.documents].map((d) => d.id)).size).toBe(13); // no row twice, none missing
  });
});

describe("who may do what: vouchers.view reads, vouchers.create writes; another company is simply not found", () => {
  let draftId: string;
  let issuedId: string;
  beforeAll(async () => {
    draftId = unwrap(await saveDocumentDraft(owner, w.co, doc(w)));
    issuedId = (await issued(doc(w))).id;
  });

  it("a data-entry clerk can write; a viewer can read but every write is refused; an outsider sees nothing and writes nothing", async () => {
    expect(await saveDocumentDraft(dataEntry, w.co, doc(w))).toMatchObject({ ok: true });
    expect((await view(issuedId, dataEntry)).actions).toContain("accept");

    const v = await view(issuedId, viewer);
    expect(v.actions).toEqual([]); // nothing to offer without vouchers.create
    expect(v.permissions).toContain("vouchers.view");
    expect((await listDocuments(viewer, w.co, "quotation"))!.matchCount).toBeGreaterThan(0);
    for (const result of [
      await saveDocumentDraft(viewer, w.co, doc(w)),
      await saveAndIssueDocument(viewer, w.co, doc(w)),
      await issueDocument(viewer, w.co, { id: draftId }),
      await discardDocumentDraft(viewer, w.co, { id: draftId }),
      await setDocumentStatus(viewer, w.co, { id: issuedId, status: "accepted" }),
      await reviseDocument(viewer, w.co, { id: issuedId }),
      await convertDocument(viewer, w.co, { id: issuedId, ledgerId: w.sales }),
    ]) {
      expect(result).toMatchObject({ ok: false, token: "kg_forbidden" });
    }

    expect(await listDocuments(outsider, w.co, "quotation")).toBeNull();
    expect(await getDocument(outsider, w.co, issuedId)).toBeNull();
    for (const result of [
      await saveDocumentDraft(outsider, w.co, doc(w)),
      await issueDocument(outsider, w.co, { id: draftId }),
      await setDocumentStatus(outsider, w.co, { id: issuedId, status: "accepted" }),
      await convertDocument(outsider, w.co, { id: issuedId, ledgerId: w.sales }),
    ]) {
      expect(result).toMatchObject({ ok: false, token: "kg_not_found" });
    }
    expect((await view(draftId)).document.status).toBe("draft"); // none of it did anything
    expect((await view(issuedId)).document.status).toBe("issued");
  });

  it("a document of another company is invisible and untouchable, whatever company is named in the address", async () => {
    const foreign = unwrap(await saveDocumentDraft(owner2, other.co, doc(other)));
    const foreignIssued = (await issued(doc(other), other, owner2)).id;
    expect(await getDocument(owner, w.co, foreign)).toBeNull(); // right company, wrong document: the same "not found"
    expect(await getDocument(owner, other.co, foreign)).toBeNull(); // not a member of the other company
    expect(await getDocument(owner, "00000000-0000-4000-8000-000000000000", foreign)).toBeNull();
    expect(await getDocument(owner, w.co, "not-an-id")).toBeNull();
    for (const result of [
      await issueDocument(owner, w.co, { id: foreign }),
      await discardDocumentDraft(owner, w.co, { id: foreign }),
      await setDocumentStatus(owner, w.co, { id: foreignIssued, status: "rejected" }),
      await reviseDocument(owner, w.co, { id: foreignIssued }),
      await convertDocument(owner, w.co, { id: foreignIssued, ledgerId: w.sales }),
      await saveDocumentDraft(owner, w.co, doc(w, { id: foreign })),
      await saveDocumentDraft(owner, other.co, doc(other)), // not a member of the other company
    ]) {
      expect(result).toMatchObject({ ok: false, token: "kg_not_found" });
    }
    // a party or ledger of the other company cannot be used here
    expect(await saveDocumentDraft(owner, w.co, doc(w, { partyId: other.alpha }))).toMatchObject({
      ok: false,
      token: "kg_not_found",
    });
    const mine = await issued(doc(w));
    expect(await convertDocument(owner, w.co, { id: mine.id, ledgerId: other.sales })).toMatchObject({
      ok: false,
      token: "kg_not_found",
    });
    expect((await view(foreignIssued, owner2, other)).document.status).toBe("issued"); // the other company's data is as it was
    expect((await listDocuments(owner2, other.co, "quotation"))!.matchCount).toBe(2);
  });

  it("a party of the wrong kind is refused for each kind of document", async () => {
    expect(await saveDocumentDraft(owner, w.co, doc(w, { partyId: w.vendor }))).toMatchObject({
      ok: false,
      token: "kg_document_party_kind",
    });
    expect(await saveDocumentDraft(owner, w.co, order(w, { partyId: w.vendor }))).toMatchObject({
      ok: false,
      token: "kg_document_party_kind",
    });
    expect(await saveDocumentDraft(owner, w.co, purchaseOrder(w, { partyId: w.alpha }))).toMatchObject({
      ok: false,
      token: "kg_document_party_kind",
    });
  });
});

describe("concurrency: numbers are never duplicated and a document converts or is revised only once", () => {
  it("six documents issued at the same moment get six different numbers, one to six", async () => {
    const world = await makeWorld("Race Co", owner);
    const drafts = await Promise.all(
      Array.from({ length: 6 }, () => saveDocumentDraft(owner, world.co, doc(world)).then(unwrap)),
    );
    const results = await Promise.all(drafts.map((id) => issueDocument(owner, world.co, { id })));
    const numbers = results.map(unwrap).sort();
    expect(numbers).toEqual(["QT-1", "QT-2", "QT-3", "QT-4", "QT-5", "QT-6"]);
    const saved = await Promise.all(
      Array.from({ length: 4 }, () => saveAndIssueDocument(owner, world.co, order(world))),
    );
    expect(saved.map((r) => unwrap(r).number).sort()).toEqual(["SO-1", "SO-2", "SO-3", "SO-4"]);
  }, 60_000);

  it("two people converting the same document at the same moment: one invoice draft, one refusal", async () => {
    const q = await issued(doc(w));
    const results = await Promise.all([
      convertDocument(owner, w.co, { id: q.id, ledgerId: w.sales, idempotencyKey: "race-key-0001" }),
      convertDocument(owner, w.co, { id: q.id, ledgerId: w.sales, idempotencyKey: "race-key-0002" }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toMatchObject([{ token: "kg_already_converted" }]);
    const created = await withClient(
      "admin",
      async (c) =>
        (
          await c.query(
            "SELECT count(*)::int AS n FROM app.business_documents d JOIN app.vouchers v ON v.id = d.converted_voucher_id WHERE d.id = $1",
            [q.id],
          )
        ).rows[0].n,
    );
    expect(created).toBe(1);
  }, 60_000);

  it("two people revising the same document at the same moment: one revision, one refusal", async () => {
    const q = await issued(doc(w));
    const results = await Promise.all([
      reviseDocument(owner, w.co, { id: q.id }),
      reviseDocument(owner, w.co, { id: q.id }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toMatchObject([{ token: "kg_revision_exists" }]);
  }, 60_000);

  it("the same form submitted twice at the same moment makes one draft: both calls get the same document", async () => {
    const key = "double-click-0001";
    const [a, b] = await Promise.all([
      saveDocumentDraft(owner, w.co, doc(w, { idempotencyKey: key })),
      saveDocumentDraft(owner, w.co, doc(w, { idempotencyKey: key })),
    ]);
    // the loser of the unique-key race returns the winner's document instead of failing
    expect(unwrap(a)).toBe(unwrap(b));
    const made = await withClient(
      "admin",
      async (c) =>
        (
          await c.query(
            "SELECT count(*)::int AS n FROM app.business_documents WHERE company_id = $1 AND idempotency_key = $2",
            [w.co, key],
          )
        ).rows[0].n,
    );
    expect(made).toBe(1);
    // and the same key on another kind of document is refused, never silently returned
    expect(await saveDocumentDraft(owner, w.co, order(w, { idempotencyKey: key }))).toMatchObject({
      ok: false,
      token: "kg_conflict",
    });
  }, 60_000);
});

describe("the actions offered match what the database allows", () => {
  const states = [
    ["quotation", "issued"],
    ["quotation", "accepted"],
    ["quotation", "rejected"],
    ["sales_order", "issued"],
    ["sales_order", "confirmed"],
  ] as const;

  /** A fresh issued document of this kind, moved to this state. */
  async function inState(world: World, kind: (typeof states)[number][0], status: (typeof states)[number][1]) {
    const d = await issued(kind === "quotation" ? doc(world) : order(world), world);
    if (status !== "issued") unwrap(await setDocumentStatus(owner, world.co, { id: d.id, status }));
    return d.id;
  }

  it.each(states)(
    "%s %s: every action the screen offers is accepted by the database, and the list is what the model says",
    async (kind, status) => {
      const world = w;
      const offered = (await view(await inState(world, kind, status), owner, world)).actions;
      expect(offered).toEqual(availableActions({ kind, status, validUntil: null, today: "2026-12-09" }));
      expect(offered.length).toBeGreaterThan(0);
      for (const action of offered) {
        const id = await inState(world, kind, status); // each action is tried on its own fresh copy of the same state
        const result = await attempt(world, id, action);
        expect(result, `${kind} ${status} ${action}`).toBe(true);
      }
    },
    120_000,
  );

  async function attempt(world: World, id: string, action: DocumentAction): Promise<boolean> {
    switch (action) {
      case "accept":
        return (await setDocumentStatus(owner, world.co, { id, status: "accepted" })).ok;
      case "reject":
        return (await setDocumentStatus(owner, world.co, { id, status: "rejected" })).ok;
      case "confirm":
        return (await setDocumentStatus(owner, world.co, { id, status: "confirmed" })).ok;
      case "cancel":
        return (await setDocumentStatus(owner, world.co, { id, status: "cancelled", reason: "A sufficient reason" }))
          .ok;
      case "revise":
        return (await reviseDocument(owner, world.co, { id })).ok;
      case "convert":
        return (await convertDocument(owner, world.co, { id, ledgerId: world.sales })).ok;
      default:
        throw new Error(`${action} is not offered on an issued document`);
    }
  }
});
