/**
 * The whole-company export (src/modules/company-export, workstream G, D-063) against the REAL PostgreSQL through
 * withTenant and the real Prisma client: who may take the copy, that every file holds exactly the company's rows (counts
 * equal the database), that drafts are marked, that the trial balance in the file is the report's, that the download is
 * recorded as the application event `audit.exported` (counts only, no data), that no e-mail address or user id is in the
 * bundle, and that another company's data never appears. The copy is for safekeeping: these tests make no statement of
 * legal compliance and do not test a restore (the application cannot restore from it).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { issueVerifiedUser as issueRaw, type VerifiedUser } from "../../src/lib/auth/verified-user.server";
import { toCsv } from "../../src/lib/csv";
import { disconnectPrismaForTests } from "../../src/lib/db/client.server";
import { resetServerEnvForTests } from "../../src/lib/env.server";
import { Money } from "../../src/lib/money";
import { createGroup, createLedger } from "../../src/modules/accounts";
import {
  auditCsvRows,
  exportAuditLog,
  loadYearRetentions,
  parseAuditFilters,
  setAuditReportDate,
} from "../../src/modules/audit";
import {
  exportCompany,
  getExportPage,
  NOT_INCLUDED,
  SAFEKEEPING_SENTENCE,
  type ExportOutcome,
} from "../../src/modules/company-export";
import { exceedsRowCap, type Fingerprint } from "../../src/modules/company-export/read";
import { crc32 } from "../../src/modules/company-export/zip";
import { createCompany } from "../../src/modules/companies";
import { createFinancialYear, setFinancialYearStatus } from "../../src/modules/financial-years";
import {
  createGstLedgers,
  createTaxRate,
  getGstReport,
  setGstRegistration,
  setItemTax,
  setPartyTax,
  updateTaxRate,
} from "../../src/modules/gst";
import { createRoundOffLedger, saveAndPostInvoice, saveInvoiceDraft } from "../../src/modules/invoices";
import { createCustomRole } from "../../src/modules/members";
import { saveOpeningBalances } from "../../src/modules/opening-balances";
import { createParty } from "../../src/modules/parties";
import { setCompanyPolicy } from "../../src/modules/policies";
import { getTrialBalance, trialBalanceCsv } from "../../src/modules/reports";
import { createItem, createStockLedgers, saveAndPostAdjustment } from "../../src/modules/stock";
import { reverseVoucher, saveAndPost, saveDraft } from "../../src/modules/vouchers";
import { localUrl } from "../../scripts/db/lib.mjs";
import { mintToken, uuid, withClient } from "./support/db";

const issue = (f: { id: string; email: string | null; emailConfirmed: boolean }) =>
  issueRaw({ ...f, accessToken: mintToken({ sub: f.id }) });

const tag = uuid().slice(0, 8);
const ids = { users: [] as string[], companies: [] as string[] };
const people = new Map<string, { id: string; email: string; name: string }>();
const make = async (label: string, fullName: string): Promise<VerifiedUser> => {
  const id = uuid();
  const email = `${label}-${tag}@example.test`;
  await withClient("admin", async (c) => {
    await c.query("SET session_replication_role = replica");
    await c.query("INSERT INTO app.users (id, email, full_name) VALUES ($1,$2,$3)", [id, email, fullName]);
  });
  ids.users.push(id);
  people.set(label, { id, email, name: fullName });
  return issue({ id, email, emailConfirmed: true });
};

const unwrap = <T>(r: { ok: true; value: T } | { ok: false; token: string }): T => {
  if (!r.ok) throw new Error(`expected ok, got ${r.token}`);
  return r.value;
};

/* ---------------------------------------------------------------------------------------------------------- */
/* Tiny independent readers for the bundle (written from the formats, not from the writer)                      */
/* ---------------------------------------------------------------------------------------------------------- */

function readZip(zip: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  expect(view.getUint32(zip.length - 22, true)).toBe(0x06054b50);
  const total = view.getUint16(zip.length - 22 + 10, true);
  let at = view.getUint32(zip.length - 22 + 16, true);
  const out = new Map<string, Uint8Array>();
  for (let i = 0; i < total; i++) {
    expect(view.getUint32(at, true)).toBe(0x02014b50);
    const crc = view.getUint32(at + 16, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const offset = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength;
    const start = offset + 30 + view.getUint16(offset + 26, true) + view.getUint16(offset + 28, true);
    const data = zip.subarray(start, start + size);
    expect(crc32(data), name).toBe(crc);
    out.set(name, data);
  }
  return out;
}

/** RFC 4180 reader: quotes, doubled quotes, line breaks inside a quoted cell; CRLF row ends; the byte-order mark is dropped. */
function parseCsv(csv: string): string[][] {
  const s = csv.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\r") continue;
    else if (c === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  expect(quoted, "an unterminated quote").toBe(false);
  expect(field + row.join(""), "text after the last row end").toBe("");
  return rows;
}

// ignoreBOM: keep the byte-order mark in the text, so a file can be compared character for character
const text = (data: Uint8Array): string => new TextDecoder("utf-8", { ignoreBOM: true }).decode(data);
const sha = async (data: Uint8Array): Promise<string> =>
  Buffer.from(await crypto.subtle.digest("SHA-256", data as BufferSource)).toString("hex");

interface Bundle {
  outcome: Extract<ExportOutcome, { kind: "ready" }>;
  files: Map<string, Uint8Array>;
  csv: (name: string) => string[][];
  everything: string;
}

function toBundle(outcome: ExportOutcome | null): Bundle {
  if (outcome?.kind !== "ready") throw new Error(`expected a ready export, got ${outcome?.kind ?? "null"}`);
  const zip = new Uint8Array(outcome.size);
  let at = 0;
  for (const part of outcome.parts) {
    zip.set(part, at);
    at += part.length;
  }
  expect(at).toBe(outcome.size);
  const files = readZip(zip);
  return {
    outcome,
    files,
    csv: (name) => {
      const data = files.get(name);
      if (!data) throw new Error(`no ${name} in the bundle`);
      return parseCsv(text(data));
    },
    everything: [...files.values()].map(text).join("\n"),
  };
}

const count = async (table: string, company: string): Promise<number> =>
  withClient("admin", async (c) =>
    Number((await c.query(`SELECT count(*) FROM app.${table} WHERE company_id = $1`, [company])).rows[0].count),
  );

/* ---------------------------------------------------------------------------------------------------------- */
/* Fixture                                                                                                      */
/* ---------------------------------------------------------------------------------------------------------- */

let owner: VerifiedUser,
  admin: VerifiedUser,
  auditor: VerifiedUser,
  viewer: VerifiedUser,
  dataEntry: VerifiedUser,
  auditOnly: VerifiedUser,
  outsider: VerifiedUser,
  otherOwner: VerifiedUser;
let co: string, otherCo: string;
let fyOld: string, fyNew: string;
let draftJournalId: string, draftInvoiceId: string, paymentId: string, reversalId: string, saleId: string;
const gstInvoice: Record<"intra" | "inter" | "purchase" | "draft" | "perLine", string> = {
  intra: "",
  inter: "",
  purchase: "",
  draft: "",
  perLine: "",
};
let bareCo: string;
const FORMULA = '=HYPERLINK("http://evil.example","click")';
const OTHER_SECRET = `OTHER-SECRET-${tag}`;
// GST records of the company and of the OTHER company (whose recognisable values must never appear in the first company's copy)
const COMPANY_GSTIN = "27AAAAA0000A1Z5";
const ALPHA_GSTIN = "29AAAAA0000A1Z5";
const VENDOR_GSTIN = "27CCCCC2222C1Z4";
const OTHER_GSTIN = "29BBBBB1111B1Z6";
const OTHER_RATE = `OtherRate-${tag}`;
const OTHER_BUYER = `OtherBuyer-${tag}`;

beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", localUrl("app_runtime"));
  vi.stubEnv("AUTH_API_URL", "http://127.0.0.1:54321");
  resetServerEnvForTests();
  [owner, admin, auditor, viewer, dataEntry, auditOnly, outsider, otherOwner] = [
    await make("owner", "Vera Owner"),
    await make("admin", "Arun Admin"),
    await make("auditor", "Asha Auditor"),
    await make("viewer", "Vik Viewer"),
    await make("clerk", "Dev Clerk"),
    await make("auditonly", "Ola Auditonly"),
    await make("outsider", "Olive Outsider"),
    await make("other", "Otto Other"),
  ];
  co = unwrap(await createCompany(owner, { name: `Export Co ${tag}`, fyStartMonth: 4 }));
  otherCo = unwrap(await createCompany(otherOwner, { name: `Other Co ${tag}`, fyStartMonth: 4 }));
  ids.companies.push(co, otherCo);

  const roles = await withClient(
    "admin",
    async (c) => (await c.query("SELECT id, name FROM app.roles WHERE company_id IS NULL")).rows,
  );
  const roleId = (name: string): string => roles.find((r) => r.name === name).id;
  const auditOnlyRole = unwrap(await createCustomRole(owner, co, { name: "Audit only", permissions: ["audit.view"] }));
  for (const [u, role] of [
    [admin, roleId("Admin")],
    [auditor, roleId("Auditor")],
    [viewer, roleId("Viewer")],
    [dataEntry, roleId("Data Entry")],
    [auditOnly, auditOnlyRole],
  ] as const) {
    await withClient("admin", async (c) => {
      await c.query("SET session_replication_role = replica");
      await c.query("INSERT INTO app.memberships (company_id, user_id, role_id, status) VALUES ($1,$2,$3,'active')", [
        co,
        u.id,
        role,
      ]);
    });
  }

  // two years: the older one is locked and has its audit report date recorded
  fyOld = unwrap(
    await createFinancialYear(owner, co, { label: "2025-26", startDate: "2025-04-01", endDate: "2026-03-31" }),
  );
  fyNew = unwrap(
    await createFinancialYear(owner, co, { label: "2026-27", startDate: "2026-04-01", endDate: "2027-03-31" }),
  );
  unwrap(await setFinancialYearStatus(owner, co, fyOld, "locked", "Closed for the test"));
  unwrap(await setAuditReportDate(owner, co, fyOld, "2026-06-30"));

  // the chart, a customer and a supplier, the stock ledgers and two items
  const assets = unwrap(await createGroup(owner, co, { name: "Assets", nature: "asset" }));
  const liabilities = unwrap(await createGroup(owner, co, { name: "Capital", nature: "liability" }));
  const income = unwrap(await createGroup(owner, co, { name: "Income", nature: "income" }));
  const expenses = unwrap(await createGroup(owner, co, { name: "Expenses", nature: "expense" }));
  const cash = unwrap(await createLedger(owner, co, { groupId: assets, name: "Cash" }));
  const capital = unwrap(await createLedger(owner, co, { groupId: liabilities, name: "Owner capital" }));
  const rent = unwrap(await createLedger(owner, co, { groupId: expenses, name: "Rent" }));
  const sales = unwrap(await createLedger(owner, co, { groupId: income, name: "Sales" }));
  const customer = unwrap(await createParty(owner, co, { kind: "customer", name: "Alpha Traders", groupId: assets }));
  const supplier = unwrap(await createParty(owner, co, { kind: "supplier", name: "Vendor Supplies", groupId: assets }));
  unwrap(
    await createStockLedgers(owner, co, {
      inventoryGroupId: assets,
      cogsGroupId: expenses,
      adjustmentGroupId: expenses,
    }),
  );
  const rod = unwrap(await createItem(owner, co, { name: "Steel rod", code: "SR-10", unit: "kg", saleRate: "130" }));
  unwrap(await createItem(owner, co, { name: "Bolt", unit: "pcs" }));

  // opening balances (an ordinary posted journal), stock in, a purchase bill, a sale, a payment and its reversal
  unwrap(
    await saveOpeningBalances(owner, co, {
      intent: "post",
      yearId: fyNew,
      lines: [
        { ledgerId: cash, side: "debit", amount: "50000.00" },
        { ledgerId: capital, side: "credit", amount: "50000.00" },
      ],
      idempotencyKey: `open-${tag}-0001`,
    }),
  );
  unwrap(
    await saveAndPostAdjustment(owner, co, {
      date: "2026-04-10",
      narration: "",
      lines: [{ itemId: rod, direction: "in", quantity: "10", value: "1000.00", reason: "Opening stock" }],
    }),
  );
  unwrap(
    await saveAndPostInvoice(owner, co, {
      kind: "purchase",
      partyId: supplier,
      date: "2026-04-15",
      lines: [{ description: "Steel rod", quantity: "10", rate: "120", ledgerId: "", itemId: rod }],
    }),
  );
  saleId = unwrap(
    await saveAndPostInvoice(owner, co, {
      kind: "sales",
      partyId: customer,
      date: "2026-04-20",
      lines: [{ description: "Steel rod", quantity: "15", rate: "130", ledgerId: sales, itemId: rod }],
    }),
  ).id;
  draftInvoiceId = unwrap(
    await saveInvoiceDraft(owner, co, {
      kind: "sales",
      partyId: customer,
      date: "2026-05-02",
      lines: [{ description: "Draft widget", quantity: "2", rate: "50", ledgerId: sales }],
    }),
  );
  paymentId = unwrap(
    await saveAndPost(owner, co, {
      id: null,
      type: "payment",
      date: "2026-06-15",
      narration: "June rent, Shop 3",
      lines: [
        { ledgerId: rent, side: "debit", amount: "12345.50", narration: null },
        { ledgerId: cash, side: "credit", amount: "12345.50", narration: null },
      ],
      idempotencyKey: `export-${tag}-0001`,
    }),
  ).id;
  reversalId = unwrap(await reverseVoucher(owner, co, { id: paymentId, reason: "entered twice", date: "2026-06-16" }));
  draftJournalId = unwrap(
    await saveDraft(dataEntry, co, {
      id: null,
      type: "journal",
      date: "2026-07-01",
      narration: FORMULA,
      lines: [
        { ledgerId: rent, side: "debit", amount: "10.00", narration: "-5 float" },
        { ledgerId: cash, side: "credit", amount: "10.00", narration: null },
      ],
      idempotencyKey: `export-${tag}-0002`,
    }),
  );

  // GST (workstream H): a Regular registration, the six ledgers, three rates (one switched off), party details, an item's
  // HSN/SAC and rate, then taxed documents in both ways (CGST + SGST inside the state, IGST outside), a bill with input tax,
  // a taxed draft, and one saved under "round each tax line" (the only option that stores the tax of each line).
  // The invoices above were saved before any registration existed: they stay untaxed.
  unwrap(await setGstRegistration(owner, co, { type: "regular", gstin: COMPANY_GSTIN, state: "27" }));
  unwrap(await createGstLedgers(owner, co, { outputGroupId: liabilities, inputGroupId: assets }));
  unwrap(await createRoundOffLedger(owner, co, { groupId: expenses }));
  const rate18 = unwrap(await createTaxRate(owner, co, { name: "GST 18%", rate: "18" }));
  const rate5 = unwrap(await createTaxRate(owner, co, { name: "GST 5%", rate: "5" }));
  const rateOld = unwrap(await createTaxRate(owner, co, { name: "=Old 12%", rate: "12" }));
  unwrap(await updateTaxRate(owner, co, { id: rateOld, name: "=Old 12%", active: false }));
  const localBuyer = unwrap(await createParty(owner, co, { kind: "customer", name: "Local Buyer", groupId: assets }));
  unwrap(await setPartyTax(owner, co, { ledgerId: customer, gstin: ALPHA_GSTIN, state: "29" }));
  unwrap(await setPartyTax(owner, co, { ledgerId: supplier, gstin: VENDOR_GSTIN, state: "27" }));
  unwrap(await setItemTax(owner, co, { itemId: rod, hsn: "7214", rateId: rate5 }));
  const gline = (amount: string, rateId: string | null, hsn: string | null = null) => ({
    description: "Goods",
    quantity: "1",
    rate: amount,
    ledgerId: sales,
    ...(rateId !== null ? { taxRateId: rateId } : {}),
    ...(hsn !== null ? { hsnSac: hsn } : {}),
  });
  gstInvoice.intra = unwrap(
    await saveAndPostInvoice(owner, co, {
      kind: "sales",
      partyId: localBuyer,
      date: "2026-08-01",
      lines: [gline("1000.00", rate18, "7214"), gline("500.00", rate5, "1001"), gline("100.00", null)],
    }),
  ).id;
  gstInvoice.inter = unwrap(
    await saveAndPostInvoice(owner, co, {
      kind: "sales",
      partyId: customer, // Alpha Traders is recorded in state 29: IGST
      date: "2026-08-02",
      lines: [gline("2000.00", rate18, "7214")],
    }),
  ).id;
  gstInvoice.purchase = unwrap(
    await saveAndPostInvoice(owner, co, {
      kind: "purchase",
      partyId: supplier,
      date: "2026-08-03",
      lines: [{ description: "Goods", quantity: "1", rate: "400.00", ledgerId: rent, taxRateId: rate18 }],
    }),
  ).id;
  gstInvoice.draft = unwrap(
    await saveInvoiceDraft(owner, co, {
      kind: "sales",
      partyId: localBuyer,
      date: "2026-08-04",
      lines: [gline("200.00", rate5, "1001")],
    }),
  );
  unwrap(await setCompanyPolicy(owner, co, { key: "tax_rounding", value: "per_tax_line" }));
  gstInvoice.perLine = unwrap(
    await saveAndPostInvoice(owner, co, {
      kind: "sales",
      partyId: localBuyer,
      date: "2026-08-05",
      lines: [gline("10.10", rate5, "1001"), gline("10.10", rate5, "1001")],
    }),
  ).id;
  unwrap(await setCompanyPolicy(owner, co, { key: "tax_rounding", value: "invoice_total_only" }));

  // a company that never recorded GST (and has no financial year, no ledger, nothing)
  bareCo = unwrap(await createCompany(owner, { name: `Bare Co ${tag}`, fyStartMonth: 4 }));
  ids.companies.push(bareCo);

  // another company with its own recognisable data: it must never appear in the first company's copy
  unwrap(
    await createFinancialYear(otherOwner, otherCo, {
      label: "2026-27",
      startDate: "2026-04-01",
      endDate: "2027-03-31",
    }),
  );
  const otherAssets = unwrap(await createGroup(otherOwner, otherCo, { name: "Assets", nature: "asset" }));
  const otherExpenses = unwrap(await createGroup(otherOwner, otherCo, { name: "Expenses", nature: "expense" }));
  const otherCash = unwrap(
    await createLedger(otherOwner, otherCo, { groupId: otherAssets, name: `OtherLedger-${tag}` }),
  );
  const otherCost = unwrap(await createLedger(otherOwner, otherCo, { groupId: otherExpenses, name: "Other costs" }));
  unwrap(await createItem(otherOwner, otherCo, { name: `OtherItem-${tag}`, unit: "pcs" }));
  unwrap(
    await saveAndPost(otherOwner, otherCo, {
      id: null,
      type: "payment",
      date: "2026-06-15",
      narration: OTHER_SECRET,
      lines: [
        { ledgerId: otherCost, side: "debit", amount: "999.00", narration: null },
        { ledgerId: otherCash, side: "credit", amount: "999.00", narration: null },
      ],
      idempotencyKey: `export-${tag}-0003`,
    }),
  );
  // the other company's GST records: a registration, six ledgers, a rate, a party with a GSTIN and one taxed sale
  const otherDuties = unwrap(await createGroup(otherOwner, otherCo, { name: "Duties", nature: "liability" }));
  const otherIncome = unwrap(await createGroup(otherOwner, otherCo, { name: "Income", nature: "income" }));
  const otherSales = unwrap(await createLedger(otherOwner, otherCo, { groupId: otherIncome, name: "Other sales" }));
  unwrap(await setGstRegistration(otherOwner, otherCo, { type: "regular", gstin: OTHER_GSTIN, state: "29" }));
  unwrap(await createGstLedgers(otherOwner, otherCo, { outputGroupId: otherDuties, inputGroupId: otherAssets }));
  const otherRate = unwrap(await createTaxRate(otherOwner, otherCo, { name: OTHER_RATE, rate: "7.5" }));
  const otherBuyer = unwrap(
    await createParty(otherOwner, otherCo, { kind: "customer", name: OTHER_BUYER, groupId: otherAssets }),
  );
  unwrap(await setPartyTax(otherOwner, otherCo, { ledgerId: otherBuyer, gstin: OTHER_GSTIN, state: "29" }));
  unwrap(
    await saveAndPostInvoice(otherOwner, otherCo, {
      kind: "sales",
      partyId: otherBuyer,
      date: "2026-06-20",
      lines: [
        { description: "Other goods", quantity: "1", rate: "5000.00", ledgerId: otherSales, taxRateId: otherRate },
      ],
    }),
  );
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
      "stock_layers",
      "stock_movements",
      "stock_positions",
      "stock_sequences",
      "stock_adjustment_lines",
      "stock_settings",
      "credit_debit_note_tax_lines",
      "credit_debit_note_lines",
      "credit_debit_notes",
      "invoice_tax_lines",
      "invoice_lines",
      "invoices",
      "invoice_settings",
      "items",
      "tax_rates",
      "gst_settings",
      "party_tax_details",
      "gst_registration",
      "company_policies",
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

/* ---------------------------------------------------------------------------------------------------------- */

describe("who may take the copy", () => {
  it("an Owner, an Admin and an Auditor can; everyone else gets the same nothing", async () => {
    for (const person of [owner, admin, auditor]) {
      const outcome = await exportCompany(person, co);
      expect(outcome?.kind).toBe("ready");
      expect(await getExportPage(person, co)).not.toBeNull();
    }
    // a member without audit.view (Viewer, Data Entry), a member with audit.view but without the read permissions that
    // unlock every table (a copy with empty files would be misleading), a non-member, another company's id, a made-up id
    // and a malformed id: all the same `null` (the route turns it into the same 404)
    for (const [who, company] of [
      [viewer, co],
      [dataEntry, co],
      [auditOnly, co],
      [outsider, co],
      [otherOwner, co],
      [owner, otherCo],
      [owner, uuid()],
      [owner, "not-a-uuid"],
    ] as const) {
      expect(await exportCompany(who, company)).toBeNull();
      expect(await getExportPage(who, company)).toBeNull();
    }
  });

  it("a refused person leaves no event behind (nothing is recorded for a refusal)", async () => {
    const before = await count("audit_log", co);
    expect(await exportCompany(viewer, co)).toBeNull();
    expect(await exportCompany(outsider, co)).toBeNull();
    expect(await count("audit_log", co)).toBe(before);
  });
});

describe("the bundle", () => {
  let bundle: Bundle;
  let before: Record<string, number>;
  let auditBefore: number;

  it("is a valid ZIP with the README, the manifest and every CSV, named as the brief says", async () => {
    before = {
      vouchers: await count("vouchers", co),
      voucher_lines: await count("voucher_lines", co),
      invoices: await count("invoices", co),
      invoice_lines: await count("invoice_lines", co),
      items: await count("items", co),
      stock_movements: await count("stock_movements", co),
      stock_adjustment_lines: await count("stock_adjustment_lines", co),
      account_groups: await count("account_groups", co),
      ledgers: await count("ledgers", co),
      financial_years: await count("financial_years", co),
      memberships: await count("memberships", co),
      tax_rates: await count("tax_rates", co),
      party_tax_details: await count("party_tax_details", co),
      invoice_tax_lines: await count("invoice_tax_lines", co),
      credit_debit_notes: await count("credit_debit_notes", co),
      credit_debit_note_lines: await count("credit_debit_note_lines", co),
      credit_debit_note_tax_lines: await count("credit_debit_note_tax_lines", co),
    };
    auditBefore = await count("audit_log", co);
    bundle = toBundle(await exportCompany(owner, co));
    expect([...bundle.files.keys()]).toEqual([
      "README.txt",
      "manifest.json",
      "company.csv",
      "financial_years.csv",
      "ledger_groups.csv",
      "ledgers.csv",
      "parties.csv",
      "opening_balances.csv",
      "vouchers.csv",
      "voucher_lines.csv",
      "invoices.csv",
      "invoice_lines.csv",
      "invoice_tax_lines.csv",
      "credit_debit_notes.csv",
      "credit_debit_note_lines.csv",
      "credit_debit_note_tax_lines.csv",
      "items.csv",
      "stock_movements.csv",
      "stock_adjustment_lines.csv",
      "gst_registration.csv",
      "gst_ledgers.csv",
      "tax_rates.csv",
      "party_tax_details.csv",
      "trial_balance_2025-26.csv",
      "trial_balance_2026-27.csv",
      "audit_log.csv",
      "members.csv",
    ]);
    expect(bundle.outcome.fileName).toMatch(/^khata-grid-export-co-[0-9a-f]{8}-\d{4}-\d{2}-\d{2}\.zip$/);
    const manifestDay = JSON.parse(text(bundle.files.get("manifest.json")!)).exported_at_ist.slice(0, 10);
    expect(bundle.outcome.fileName).toBe(`khata-grid-export-co-${tag}-${manifestDay}.zip`); // the India-time date of the export
    expect(bundle.outcome.files).toBe(bundle.files.size);
  });

  it("every file holds exactly the company's rows: the counts equal the database", () => {
    const rows = (name: string): number => bundle.csv(name).length - 1;
    expect(rows("vouchers.csv")).toBe(before.vouchers);
    expect(rows("voucher_lines.csv")).toBe(before.voucher_lines);
    expect(rows("invoices.csv")).toBe(before.invoices);
    expect(rows("invoice_lines.csv")).toBe(before.invoice_lines);
    expect(rows("items.csv")).toBe(before.items);
    expect(rows("stock_movements.csv")).toBe(before.stock_movements);
    expect(rows("stock_adjustment_lines.csv")).toBe(before.stock_adjustment_lines);
    expect(rows("ledger_groups.csv")).toBe(before.account_groups);
    expect(rows("ledgers.csv")).toBe(before.ledgers);
    expect(rows("financial_years.csv")).toBe(before.financial_years);
    expect(rows("members.csv")).toBe(before.memberships);
    expect(rows("parties.csv")).toBe(3); // two customers and the supplier
    // the GST records: the tables' rows, one for one (a registration and six ledgers are single records)
    expect(rows("tax_rates.csv")).toBe(before.tax_rates);
    expect(rows("party_tax_details.csv")).toBe(before.party_tax_details);
    expect(rows("invoice_tax_lines.csv")).toBe(before.invoice_tax_lines);
    // credit and debit notes (Phase 3d): the tables' rows, one for one (this company raised none; the module test exports a taxed note)
    expect(rows("credit_debit_notes.csv")).toBe(before.credit_debit_notes);
    expect(rows("credit_debit_note_lines.csv")).toBe(before.credit_debit_note_lines);
    expect(rows("credit_debit_note_tax_lines.csv")).toBe(before.credit_debit_note_tax_lines);
    expect(rows("gst_registration.csv")).toBe(1);
    expect(rows("gst_ledgers.csv")).toBe(6);
    expect([before.tax_rates, before.party_tax_details, before.invoice_tax_lines]).toEqual([3, 2, 6]);
    // the audit trail: the whole history as it was BEFORE this export (the file does not contain its own event)
    expect(rows("audit_log.csv")).toBe(auditBefore);
    // sanity: the books are not empty, so the equalities above mean something
    expect(before.vouchers).toBeGreaterThanOrEqual(8);
    expect(before.stock_movements).toBeGreaterThanOrEqual(3);
    expect(auditBefore).toBeGreaterThan(30);
  });

  it("the manifest lists every file with the true row count, size and SHA-256, and says what the copy is and is not", async () => {
    const manifest = JSON.parse(text(bundle.files.get("manifest.json")!));
    expect(manifest.statement).toBe(SAFEKEEPING_SENTENCE);
    expect(manifest.company_name).toBe(`Export Co ${tag}`);
    expect(manifest.exported_at_ist).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+05:30$/);
    expect(manifest.exported_at_utc).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(manifest.not_included).toEqual([...NOT_INCLUDED]);
    expect(manifest.not_included.join(" ")).not.toContain("GST data not included yet"); // the GST records are in the files
    expect(manifest.not_included.join(" ")).toMatch(/e-way bill/);
    expect(manifest.files.map((f: { name: string }) => f.name)).toEqual(
      [...bundle.files.keys()].filter((n) => n !== "manifest.json"),
    );
    for (const f of manifest.files as { name: string; rows: number | null; bytes: number; sha256: string }[]) {
      const data = bundle.files.get(f.name)!;
      expect(f.bytes, f.name).toBe(data.length);
      expect(f.sha256, f.name).toBe(await sha(data));
      if (f.name.endsWith(".csv")) expect(f.rows, f.name).toBe(parseCsv(text(data)).length - 1);
      else expect(f.rows).toBeNull();
    }
    expect(text(bundle.files.get("README.txt")!)).toContain(SAFEKEEPING_SENTENCE);
  });

  it("amounts and quantities are the stored decimal text, never rounded or reformatted", () => {
    const lines = bundle.csv("voucher_lines.csv");
    const head = lines[0]!;
    const debit = head.indexOf("Debit");
    const credit = head.indexOf("Credit");
    expect(lines.slice(1).some((r) => r[debit] === "12345.50" || r[credit] === "12345.50")).toBe(true);
    for (const r of lines.slice(1)) {
      expect(r[debit]).toMatch(/^\d+\.\d{2}$/);
      expect(r[credit]).toMatch(/^\d+\.\d{2}$/);
    }
    const moves = bundle.csv("stock_movements.csv");
    const qtyIn = moves[0]!.indexOf("Quantity in");
    for (const r of moves.slice(1)) expect(r[qtyIn]).toMatch(/^\d+\.\d{3}$/);
    const invoiceLines = bundle.csv("invoice_lines.csv");
    expect(invoiceLines[0]).toEqual(expect.arrayContaining(["Quantity", "Rate", "Amount"]));
    expect(invoiceLines.some((r) => r.includes("15.000") && r.includes("1950.00"))).toBe(true);
  });

  it("drafts are exported and marked as drafts; a typed formula is guarded; reversals and replacements are linked", () => {
    const vouchers = bundle.csv("vouchers.csv");
    const head = vouchers[0]!;
    const col = (name: string) => head.indexOf(name);
    const byId = new Map(vouchers.slice(1).map((r) => [r[col("Id")]!, r]));
    const draftJournal = byId.get(draftJournalId)!;
    expect(draftJournal[col("Status")]).toBe("draft");
    expect(draftJournal[col("Number")]).toBe(""); // a draft has no number yet
    expect(draftJournal[col("Narration")]).toBe(`'${FORMULA}`); // apostrophe-guarded, nothing else changed
    expect(draftJournal[col("Created by")]).toBe("Dev Clerk"); // a NAME, not an id or an e-mail address
    expect(byId.get(draftInvoiceId)![col("Status")]).toBe("draft");
    // the draft's lines are exported too, marked by the voucher status
    const lines = bundle.csv("voucher_lines.csv");
    const lh = lines[0]!;
    expect(lines.slice(1).filter((r) => r[lh.indexOf("Voucher id")] === draftJournalId)).toHaveLength(2);
    expect(
      lines.slice(1).find((r) => r[lh.indexOf("Voucher id")] === draftJournalId && r[lh.indexOf("Line")] === "1")![
        lh.indexOf("Line narration")
      ],
    ).toBe("'-5 float");
    // the invoice of the draft is in invoices.csv with its status
    const invoices = bundle.csv("invoices.csv");
    const ih = invoices[0]!;
    const draftInvoice = invoices.slice(1).find((r) => r[ih.indexOf("Voucher id")] === draftInvoiceId)!;
    expect(draftInvoice[ih.indexOf("Status")]).toBe("draft");
    // a reversal: the original says by which voucher it was reversed, the reversal says which one it reverses
    expect(byId.get(paymentId)![col("Reversed by voucher id")]).toBe(reversalId);
    expect(byId.get(paymentId)![col("Reversal reason")]).toBe("entered twice");
    expect(byId.get(paymentId)![col("Reversed by")]).toBe("Vera Owner");
    expect(byId.get(reversalId)![col("Reverses voucher id")]).toBe(paymentId);
    expect(byId.get(saleId)![col("Status")]).toBe("posted");
    expect(byId.get(saleId)![col("Posted by")]).toBe("Vera Owner");
  });

  it("includes the opening balances, the stock ledger and the company policies", () => {
    const opening = bundle.csv("opening_balances.csv");
    expect(opening.length - 1).toBe(2);
    expect(
      opening
        .slice(1)
        .map((r) => [
          r[opening[0]!.indexOf("Ledger")],
          r[opening[0]!.indexOf("Debit")],
          r[opening[0]!.indexOf("Credit")],
        ]),
    ).toEqual(
      expect.arrayContaining([
        ["Cash", "50000.00", "0.00"],
        ["Owner capital", "0.00", "50000.00"],
      ]),
    );
    const moves = bundle.csv("stock_movements.csv");
    expect(moves.slice(1).map((r) => r[moves[0]!.indexOf("Type")])).toEqual(
      expect.arrayContaining(["adjustment", "purchase", "sale"]),
    );
    const company = bundle.csv("company.csv").map((r) => r.slice(0, 3).join("|"));
    expect(company).toEqual(
      expect.arrayContaining([
        `Company|Name|Export Co ${tag}`,
        "Policy|Year-end treatment|balance_forward",
        "Policy|Stock valuation|weighted_average",
        "Policy|Retention period (years)|7",
      ]),
    );
  });

  it("gives each year its audit report date and keep-until date as the audit module shows them", async () => {
    const years = bundle.csv("financial_years.csv");
    const h = years[0]!;
    const shown = (await loadYearRetentions(owner, co))!;
    expect(shown.years.find((y) => y.label === "2025-26")).toMatchObject({
      auditReportIssuedOn: "2026-06-30",
      keepUntil: "2033-06-30",
    });
    for (const y of shown.years) {
      const row = years.slice(1).find((r) => r[h.indexOf("Label")] === y.label)!;
      expect(row[h.indexOf("Audit report issued on")], y.label).toBe(y.auditReportIssuedOn ?? "");
      expect(row[h.indexOf("Keep records until")], y.label).toBe(y.keepUntil ?? "");
    }
    const locked = years.slice(1).find((r) => r[h.indexOf("Label")] === "2025-26")!;
    expect(locked[h.indexOf("State")]).toBe("locked");
    expect(locked[h.indexOf("State changed by")]).toBe("Vera Owner");
  });

  it("the trial balance of each year in the file is exactly the report module's, and posted vouchers only", async () => {
    for (const [label, from, to] of [
      ["2025-26", "2025-04-01", "2026-03-31"],
      ["2026-27", "2026-04-01", "2027-03-31"],
    ] as const) {
      const report = (await getTrialBalance(owner, co, { from, to }))!;
      expect(text(bundle.files.get(`trial_balance_${label}.csv`)!)).toBe(toCsv(trialBalanceCsv(report)));
    }
    // independent check with exact arithmetic: the debit total of the 2026-27 trial balance equals the sum of the debit
    // side of every POSTED voucher dated in that year, taken from voucher_lines.csv and vouchers.csv (drafts excluded)
    const vouchers = bundle.csv("vouchers.csv");
    const status = new Map(vouchers.slice(1).map((r) => [r[0]!, r[vouchers[0]!.indexOf("Status")]!]));
    const lines = bundle.csv("voucher_lines.csv");
    const lh = lines[0]!;
    let debits = Money.parse("0.00");
    for (const r of lines.slice(1)) {
      const date = r[lh.indexOf("Voucher date")]!;
      if (status.get(r[lh.indexOf("Voucher id")]!) !== "posted" || date < "2026-04-01" || date > "2027-03-31") continue;
      debits = debits.add(Money.parse(r[lh.indexOf("Debit")]!));
    }
    const tb = bundle.csv("trial_balance_2026-27.csv");
    const totalRow = tb.find((r) => r[0] === "Total")!;
    expect(totalRow[4]).toBe(debits.toString());
    expect(totalRow[5]).toBe(debits.toString()); // debit total = credit total
  });

  it("the audit trail in the file is the audit page's layout, and has the names of the people", () => {
    const audit = bundle.csv("audit_log.csv");
    expect(audit[0]).toEqual(["When (IST)", "When (UTC)", "Who", "What", "Entity", "Amount", "Voucher number"]);
    const who = new Set(audit.slice(1).map((r) => r[2]));
    expect([...who]).toEqual(expect.arrayContaining(["Vera Owner", "Dev Clerk"]));
  });

  it("members.csv has names, roles and states only: no e-mail address and no user id anywhere in the bundle", () => {
    const members = bundle.csv("members.csv");
    expect(members[0]).toEqual(["Name", "Role", "Status", "Added on (IST)"]);
    expect(
      members
        .slice(1)
        .map((r) => [r[0], r[1]])
        .sort(),
    ).toEqual(
      [
        ["Arun Admin", "Admin"],
        ["Asha Auditor", "Auditor"],
        ["Dev Clerk", "Data Entry"],
        ["Ola Auditonly", "Audit only"],
        ["Vera Owner", "Owner"],
        ["Vik Viewer", "Viewer"],
      ].sort(),
    );
    expect(bundle.csv("members.csv").flat().join(" ")).not.toContain("@");
    expect(bundle.everything).not.toMatch(/@example\.test/);
    for (const person of people.values()) {
      expect(bundle.everything, person.name).not.toContain(person.id);
      expect(bundle.everything, person.name).not.toContain(person.email);
    }
  });

  it("another company's data never appears, by name, by narration or by id", () => {
    expect(bundle.everything).not.toContain(OTHER_SECRET);
    expect(bundle.everything).not.toContain(`OtherLedger-${tag}`);
    expect(bundle.everything).not.toContain(`OtherItem-${tag}`);
    expect(bundle.everything).not.toContain(`Other Co ${tag}`);
    expect(bundle.everything).not.toContain(otherCo);
    expect(bundle.everything).not.toContain("Otto Other");
    expect(bundle.everything).not.toContain("999.00");
  });

  it("another company's GST records never appear either: its GSTIN, its rate, its party", () => {
    for (const secret of [OTHER_GSTIN, OTHER_RATE, OTHER_BUYER, "7.500"]) {
      expect(bundle.everything, secret).not.toContain(secret);
    }
    // and the first company's own are all there
    for (const own of [COMPANY_GSTIN, ALPHA_GSTIN, VENDOR_GSTIN, "GST 18%", "GST 5%"]) {
      expect(bundle.everything, own).toContain(own);
    }
  });

  it("gst_registration.csv, gst_ledgers.csv, tax_rates.csv and party_tax_details.csv hold what the company recorded", () => {
    const registration = bundle.csv("gst_registration.csv");
    expect(registration[0]).toEqual([
      "Registration type",
      "GSTIN",
      "State code",
      "State",
      "Last changed at (IST)",
      "Last changed by",
    ]);
    expect(registration).toHaveLength(2);
    expect(registration[1]!.slice(0, 4)).toEqual(["regular", COMPANY_GSTIN, "27", "Maharashtra"]);
    expect(registration[1]![5]).toBe("Vera Owner"); // a name, never an id or an e-mail address

    const ledgers = bundle.csv("gst_ledgers.csv");
    expect(ledgers[0]).toEqual(["GST head", "Ledger id", "Ledger", "Active"]);
    expect(ledgers.slice(1).map((r) => [r[0], r[2], r[3]])).toEqual([
      ["Output CGST", "Output CGST", "Yes"],
      ["Output SGST", "Output SGST", "Yes"],
      ["Output IGST", "Output IGST", "Yes"],
      ["Input CGST", "Input CGST", "Yes"],
      ["Input SGST", "Input SGST", "Yes"],
      ["Input IGST", "Input IGST", "Yes"],
    ]);
    // the ledger ids join to ledgers.csv
    const ledgerIds = new Set(bundle.csv("ledgers.csv").map((r) => r[0]));
    for (const r of ledgers.slice(1)) expect(ledgerIds.has(r[1]!), r[2]).toBe(true);

    const rates = bundle.csv("tax_rates.csv");
    expect(rates[0]).toEqual([
      "Id",
      "Name",
      "Rate (%)",
      "Active",
      "Created at (IST)",
      "Created by",
      "Last changed at (IST)",
    ]);
    expect(rates.slice(1).map((r) => [r[1], r[2], r[3]])).toEqual([
      ["GST 5%", "5.000", "Yes"],
      ["'=Old 12%", "12.000", "No"], // a typed name that starts with = is guarded; the percentage is a plain number
      ["GST 18%", "18.000", "Yes"],
    ]);

    const parties = bundle.csv("party_tax_details.csv");
    expect(parties[0]).toEqual([
      "Ledger id",
      "Party",
      "Kind",
      "GSTIN",
      "State code",
      "State",
      "Last changed at (IST)",
      "Last changed by",
    ]);
    expect(parties.slice(1).map((r) => [r[1], r[2], r[3], r[4], r[5], r[7]])).toEqual([
      ["Alpha Traders", "customer", ALPHA_GSTIN, "29", "Karnataka", "Vera Owner"],
      ["Vendor Supplies", "supplier", VENDOR_GSTIN, "27", "Maharashtra", "Vera Owner"],
    ]);
  });

  it("invoices.csv carries the GST snapshot of each invoice and leaves an untaxed one blank", () => {
    const invoices = bundle.csv("invoices.csv");
    const h = invoices[0]!;
    const byId = new Map(invoices.slice(1).map((r) => [r[h.indexOf("Voucher id")]!, r]));
    const col = (id: string, name: string): string => byId.get(id)![h.indexOf(name)]!;

    // saved before the registration existed: untaxed, nothing in the GST columns
    for (const name of [
      "Tax rounding option",
      "Place of supply (state code)",
      "Place of supply (state)",
      "Company GSTIN",
      "Company state code",
      "Party GSTIN",
      "Party state code",
    ]) {
      expect(col(saleId, name), name).toBe("");
    }
    expect(col(saleId, "GST taxed")).toBe("No");
    expect(col(saleId, "Tax total")).toBe("0.00");

    // inside the state: place of supply is the company's state, tax 90.00 + 90.00 + 12.50 + 12.50 = 205.00
    expect(col(gstInvoice.intra, "GST taxed")).toBe("Yes");
    expect(col(gstInvoice.intra, "Tax total")).toBe("205.00");
    expect(col(gstInvoice.intra, "Total")).toBe("1805.00");
    expect(col(gstInvoice.intra, "Place of supply (state code)")).toBe("27");
    expect(col(gstInvoice.intra, "Place of supply (state)")).toBe("Maharashtra");
    expect(col(gstInvoice.intra, "Company GSTIN")).toBe(COMPANY_GSTIN);
    expect(col(gstInvoice.intra, "Company state code")).toBe("27");
    expect(col(gstInvoice.intra, "Party GSTIN")).toBe(""); // Local Buyer has none recorded
    expect(col(gstInvoice.intra, "Tax rounding option")).toBe("invoice_total_only");

    // outside the state: IGST 360.00, the party's GSTIN and state saved with the invoice
    expect(col(gstInvoice.inter, "Tax total")).toBe("360.00");
    expect(col(gstInvoice.inter, "Place of supply (state)")).toBe("Karnataka");
    expect(col(gstInvoice.inter, "Party GSTIN")).toBe(ALPHA_GSTIN);
    expect(col(gstInvoice.inter, "Party state code")).toBe("29");

    // a bill: the supplier's snapshot; a taxed draft says draft; the per-line option is recorded on its invoice
    expect(col(gstInvoice.purchase, "Kind")).toBe("purchase");
    expect(col(gstInvoice.purchase, "Party GSTIN")).toBe(VENDOR_GSTIN);
    expect(col(gstInvoice.purchase, "Tax total")).toBe("72.00");
    expect(col(gstInvoice.draft, "Status")).toBe("draft");
    expect(col(gstInvoice.draft, "GST taxed")).toBe("Yes");
    expect(col(gstInvoice.draft, "Tax total")).toBe("10.00");
    expect(col(gstInvoice.perLine, "Tax rounding option")).toBe("per_tax_line");
    expect(col(gstInvoice.perLine, "Tax total")).toBe("1.00");
  });

  it("invoice_lines.csv carries HSN/SAC, the tax rate and the taxable value; a line's own tax only under 'round each tax line'", () => {
    const lines = bundle.csv("invoice_lines.csv");
    const h = lines[0]!;
    const of = (voucherId: string) => lines.slice(1).filter((r) => r[h.indexOf("Voucher id")] === voucherId);
    const cells = (r: string[], names: string[]) => names.map((n) => r[h.indexOf(n)]);
    const names = ["HSN/SAC", "Tax rate", "Tax rate (%)", "Taxable value", "CGST", "SGST", "IGST"];

    const intra = of(gstInvoice.intra);
    expect(intra).toHaveLength(3);
    expect(cells(intra[0]!, names)).toEqual(["7214", "GST 18%", "18.000", "1000.00", "", "", ""]);
    expect(cells(intra[1]!, names)).toEqual(["1001", "GST 5%", "5.000", "500.00", "", "", ""]);
    expect(cells(intra[2]!, names)).toEqual(["", "", "", "", "", "", ""]); // a line without a rate is untaxed
    // under "round each tax line" the tax of each line is stored: 10.10 x 2.5% = 0.2525, half up 0.25, on each of the two lines
    const perLine = of(gstInvoice.perLine);
    expect(perLine).toHaveLength(2);
    for (const r of perLine)
      expect(cells(r, names)).toEqual(["1001", "GST 5%", "5.000", "10.10", "0.25", "0.25", "0.00"]);
    // the tax rate id joins to tax_rates.csv
    const rateIds = new Set(bundle.csv("tax_rates.csv").map((r) => r[0]));
    for (const r of [...intra, ...perLine].filter((r) => r[h.indexOf("Tax rate id")] !== "")) {
      expect(rateIds.has(r[h.indexOf("Tax rate id")]!)).toBe(true);
    }
    // an untaxed line of an older invoice is blank in all eight GST cells
    const older = lines
      .slice(1)
      .find((r) => r[h.indexOf("Quantity")] === "15.000" && r[h.indexOf("Amount")] === "1950.00")!;
    expect(cells(older, [...names, "Tax rate id"])).toEqual(["", "", "", "", "", "", "", ""]);
  });

  it("items.csv carries the HSN/SAC code and the default tax rate of an item", () => {
    const items = bundle.csv("items.csv");
    const h = items[0]!;
    const rod = items.slice(1).find((r) => r[h.indexOf("Name")] === "Steel rod")!;
    expect(rod[h.indexOf("HSN/SAC")]).toBe("7214");
    expect(rod[h.indexOf("Default tax rate")]).toBe("GST 5%");
    const bolt = items.slice(1).find((r) => r[h.indexOf("Name")] === "Bolt")!;
    expect([bolt[h.indexOf("HSN/SAC")], bolt[h.indexOf("Default tax rate")]]).toEqual(["", ""]);
  });

  it("the tax in invoice_tax_lines.csv equals the movement of the six GST ledgers made by those same invoices, and the GST module's report", async () => {
    const taxLines = bundle.csv("invoice_tax_lines.csv");
    const th = taxLines[0]!;
    expect(th).toEqual([
      "Voucher id",
      "Invoice number",
      "Kind",
      "Status",
      "Date",
      "Tax rate (%)",
      "Taxable value",
      "CGST",
      "SGST",
      "IGST",
    ]);
    const tcol = (r: string[], name: string): string => r[th.indexOf(name)]!;
    const taxRows = taxLines.slice(1);
    expect(taxRows.map((r) => tcol(r, "Voucher id")).sort()).toEqual(
      [
        gstInvoice.intra,
        gstInvoice.intra, // two rates
        gstInvoice.inter,
        gstInvoice.purchase,
        gstInvoice.draft,
        gstInvoice.perLine,
      ].sort(),
    );
    expect(taxRows.find((r) => tcol(r, "Voucher id") === gstInvoice.draft)![th.indexOf("Status")]).toBe("draft");

    // the six ledgers by head, from gst_ledgers.csv
    const heads = new Map(
      bundle
        .csv("gst_ledgers.csv")
        .slice(1)
        .map((r) => [r[0]!, r[2]!]),
    );
    const lineRows = bundle.csv("voucher_lines.csv");
    const lh = lineRows[0]!;
    const taxPostings = lineRows.slice(1).filter((r) => r[lh.indexOf("Line kind")] === "tax");
    // no tax posting exists for a voucher that has no tax line, and none is missing
    expect(new Set(taxPostings.map((r) => r[lh.indexOf("Voucher id")]))).toEqual(
      new Set(taxRows.map((r) => tcol(r, "Voucher id"))),
    );
    const posted = (voucherId: string, ledgerName: string, side: "Debit" | "Credit"): Money =>
      Money.sum(
        taxPostings
          .filter((r) => r[lh.indexOf("Voucher id")] === voucherId && r[lh.indexOf("Ledger")] === ledgerName)
          .map((r) => Money.parse(r[lh.indexOf(side)]!)),
      );
    const taxOf = (voucherId: string, column: "CGST" | "SGST" | "IGST"): Money =>
      Money.sum(taxRows.filter((r) => tcol(r, "Voucher id") === voucherId).map((r) => Money.parse(tcol(r, column))));

    const invoiceKind = new Map(taxRows.map((r) => [tcol(r, "Voucher id"), tcol(r, "Kind")]));
    for (const [voucherId, kind] of invoiceKind) {
      // sales credit the OUTPUT ledgers, a purchase bill debits the INPUT ledgers
      const [prefix, side] = kind === "sales" ? (["Output", "Credit"] as const) : (["Input", "Debit"] as const);
      for (const tax of ["CGST", "SGST", "IGST"] as const) {
        const ledgerName = heads.get(`${prefix} ${tax}`)!;
        expect(posted(voucherId, ledgerName, side).toString(), `${kind} ${voucherId} ${tax}`).toBe(
          taxOf(voucherId, tax).toString(),
        );
      }
    }

    // the totals of the whole file per head equal the total posted to that ledger by tax postings, drafts included
    for (const [head, ledgerName] of heads) {
      const [prefix, tax] = head.split(" ") as ["Output" | "Input", "CGST" | "SGST" | "IGST"];
      const fromFile = Money.sum(
        taxRows
          .filter((r) => tcol(r, "Kind") === (prefix === "Output" ? "sales" : "purchase"))
          .map((r) => Money.parse(tcol(r, tax))),
      );
      const side = prefix === "Output" ? "Credit" : "Debit";
      const fromPostings = Money.sum(
        taxPostings.filter((r) => r[lh.indexOf("Ledger")] === ledgerName).map((r) => Money.parse(r[lh.indexOf(side)]!)),
      );
      expect(fromFile.toString(), head).toBe(fromPostings.toString());
    }

    // known amounts: output CGST = 90.00 + 12.50 + 5.00 (draft) + 0.50; IGST = 360.00; input CGST = input SGST = 36.00
    const total = (kind: string, tax: "CGST" | "SGST" | "IGST"): string =>
      Money.sum(taxRows.filter((r) => tcol(r, "Kind") === kind).map((r) => Money.parse(tcol(r, tax)))).toString();
    expect(total("sales", "CGST")).toBe("108.00");
    expect(total("sales", "SGST")).toBe("108.00");
    expect(total("sales", "IGST")).toBe("360.00");
    expect(total("purchase", "CGST")).toBe("36.00");
    expect(total("purchase", "IGST")).toBe("0.00");

    // and the GST module's own working paper, which reads POSTED invoices only (the draft's 10.00 is not in it)
    const view = await getGstReport(owner, co, { from: "2026-04-01", to: "2027-03-31" });
    const report = view?.report;
    expect(report).toBeTruthy();
    const postedTotal = (kind: string, tax: "CGST" | "SGST" | "IGST"): string =>
      Money.sum(
        taxRows
          .filter((r) => tcol(r, "Kind") === kind && tcol(r, "Status") === "posted")
          .map((r) => Money.parse(tcol(r, tax))),
      ).toString();
    expect(report!.outward.total.cgst).toBe(postedTotal("sales", "CGST"));
    expect(report!.outward.total.sgst).toBe(postedTotal("sales", "SGST"));
    expect(report!.outward.total.igst).toBe(postedTotal("sales", "IGST"));
    expect(report!.inward.total.cgst).toBe(postedTotal("purchase", "CGST"));
    expect(report!.inward.total.igst).toBe(postedTotal("purchase", "IGST"));
  });

  it("a company that never recorded GST exports the five GST files with only their header, and nothing fails", async () => {
    const empty = toBundle(await exportCompany(owner, bareCo));
    for (const name of [
      "gst_registration.csv",
      "gst_ledgers.csv",
      "tax_rates.csv",
      "party_tax_details.csv",
      "invoice_tax_lines.csv",
      "credit_debit_notes.csv",
      "credit_debit_note_lines.csv",
      "credit_debit_note_tax_lines.csv",
    ]) {
      expect(empty.files.has(name), name).toBe(true);
      expect(empty.csv(name), name).toHaveLength(1); // the header only
    }
    const manifest = JSON.parse(text(empty.files.get("manifest.json")!));
    for (const f of manifest.files as { name: string; rows: number | null }[]) {
      if (f.name === "gst_registration.csv" || f.name === "tax_rates.csv") expect(f.rows, f.name).toBe(0);
    }
    expect(empty.everything).not.toContain(COMPANY_GSTIN); // nothing of the first company
  });

  it("recorded the download as the application event audit.exported: the scope and counts only, never any data", async () => {
    const events = await withClient(
      "admin",
      async (c) =>
        (
          await c.query(
            `SELECT source, action, entity_type, entity_id, details, actor_user_id::text AS actor, actor_name
             FROM app.audit_log
            WHERE company_id = $1 AND action = 'audit.exported' AND details ->> 'scope' = 'company data export'
            ORDER BY id`,
            [co],
          )
        ).rows,
    );
    const mine = events.filter((e) => e.actor === people.get("owner")!.id);
    expect(mine.length).toBeGreaterThanOrEqual(1);
    const event = mine[mine.length - 1];
    expect(event).toMatchObject({
      source: "app",
      action: "audit.exported",
      entity_type: "audit_log",
      actor_name: "Vera Owner",
    });
    expect(Object.keys(event.details).sort()).toEqual(["files", "rows", "scope"]);
    expect(event.details.scope).toBe("company data export");
    // the numbers are the counts of THIS kind of export: files in the ZIP and data rows in the CSV files
    expect(event.details.files).toBe(bundle.files.size);
    const manifest = JSON.parse(text(bundle.files.get("manifest.json")!));
    expect(event.details.rows).toBe(
      manifest.files.reduce((sum: number, f: { rows: number | null }) => sum + (f.rows ?? 0), 0),
    );
    expect(JSON.stringify(event.details)).not.toMatch(/Cash|Rent|Alpha|Steel|12345/);
    // and it is one event per download
    expect(await count("audit_log", co)).toBeGreaterThan(auditBefore);
  });
});

describe("the audit file is the audit page's rows (workstream M, D-072)", () => {
  // The export reads the trail by a statement of its own (one text value per chunk, only the keys a CSV row is made of, the
  // voucher, total and name lookups read once). The audit page's statement (full images, three joins a row) is the reference.
  it("every row of audit_log.csv equals the row the page's statement makes, over everything the fixture recorded", async () => {
    const page = await exportAuditLog(owner, co, parseAuditFilters({}));
    expect(page?.kind).toBe("rows");
    const rows = page?.kind === "rows" ? page.rows : [];
    const kinds = new Set(rows.map((r) => r.entityType));
    // the fixture touches vouchers and lines, invoices and their tax lines, stock, GST, policies, members, years, ledgers ...
    for (const kind of [
      "vouchers",
      "voucher_lines",
      "voucher_reversals",
      "invoices",
      "invoice_lines",
      "invoice_tax_lines",
      "stock_movements",
      "stock_adjustment_lines",
      "tax_rates",
      "gst_registration",
      "company_policies",
      "memberships",
      "financial_years",
      "ledgers",
    ])
      expect(kinds.has(kind), kind).toBe(true);
    expect(rows.length).toBeGreaterThan(100);

    const reference = toCsv(auditCsvRows(rows));
    const referenceBody = reference.slice(reference.indexOf("\r\n") + 2);
    const file = text(toBundle(await exportCompany(owner, co)).files.get("audit_log.csv")!);
    // the export's file also holds the events recorded after the page's rows were read (its own first row is the page's event):
    // everything older is the page's rows, byte for byte
    expect(file.endsWith(referenceBody)).toBe(true);
    const newer = file.slice(file.indexOf("\r\n") + 2, file.length - referenceBody.length);
    expect(newer.split("\r\n").filter(Boolean).length).toBeGreaterThanOrEqual(1);
    expect(newer).toContain("Exported");
  });
});

describe("the page and the one-at-a-time guard", () => {
  it("shows the company, the retention period and the last download (a name, India time)", async () => {
    const page = (await getExportPage(owner, co))!;
    expect(page.companyName).toBe(`Export Co ${tag}`);
    expect(page.retentionYears).toBe(7);
    expect(page.last).not.toBeNull();
    expect(page.last!.display).toMatch(/^\d{2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2} IST$/);
    expect(page.last!.by).toBe("Vera Owner");
  });

  it("a person who starts a second export while the first runs is told it is busy; the first still completes", async () => {
    const [first, second] = await Promise.all([exportCompany(owner, co), exportCompany(owner, co)]);
    expect(first?.kind).toBe("ready");
    expect(second).toEqual({ kind: "busy" });
    // and it is released afterwards
    expect((await exportCompany(owner, co))?.kind).toBe("ready");
    // somebody else is not blocked by it
    const [a, b] = await Promise.all([exportCompany(owner, co), exportCompany(admin, co)]);
    expect(a?.kind).toBe("ready");
    expect(b?.kind).toBe("ready");
  });
});

describe("the row cap", () => {
  const ok: Fingerprint = {
    groups: 1,
    ledgers: 1,
    years: 1,
    vouchers: 200_000,
    voucherLines: 200_000,
    invoices: 1,
    invoiceLines: 1,
    items: 1,
    movements: 1,
    adjustmentLines: 1,
    rateRows: 1,
    partyDetailRows: 1,
    taxLineRows: 1,
    notes: 1,
    noteLines: 1,
    noteTaxRows: 1,
    members: 1,
    audit: 200_000,
    auditNewest: "1",
  };
  it("is checked from the counts before anything heavy is read: exactly the cap passes, one more is refused", () => {
    expect(exceedsRowCap(ok)).toBe(false);
    for (const key of [
      "vouchers",
      "voucherLines",
      "audit",
      "items",
      "movements",
      "members",
      "rateRows",
      "partyDetailRows",
      "taxLineRows",
      "notes",
      "noteLines",
      "noteTaxRows",
    ] as const) {
      expect(exceedsRowCap({ ...ok, [key]: 200_001 }), key).toBe(true);
    }
  });
});
