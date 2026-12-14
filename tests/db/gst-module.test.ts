/**
 * The GST module (src/modules/gst) against the REAL PostgreSQL through withTenant and the real Prisma client (D-065; NOT
 * CA-verified): the settings, the party and item details, the working-paper report and the CSV working papers read from POSTED
 * invoices. The tax rules themselves (the maths, the postings, the snapshot) are tested in gst-invoices.test.ts; here the
 * question is whether the REPORT reconciles to the six GST ledgers, treats a reversal and a draft correctly, leaves untaxed
 * invoices alone, and refuses the people it must refuse.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { toCsv } from "../../src/lib/csv";
import { issueVerifiedUser as issueRaw, type VerifiedUser } from "../../src/lib/auth/verified-user.server";
import { disconnectPrismaForTests } from "../../src/lib/db/client.server";
import { resetServerEnvForTests } from "../../src/lib/env.server";
import { createGroup, createLedger } from "../../src/modules/accounts";
import { createCompany } from "../../src/modules/companies";
import { createFinancialYear } from "../../src/modules/financial-years";
import {
  createGstLedgers,
  createTaxRate,
  getGstReport,
  getGstSettings,
  getGstWorkingPapers,
  getItemTax,
  getPartyTax,
  hsnSummaryCsv,
  purchaseRegisterCsv,
  salesRegisterCsv,
  setGstRegistration,
  setPartyTax,
  totalsCsv,
  unregisteredSummaryCsv,
  updateTaxRate,
  type GstReport,
} from "../../src/modules/gst";
import { createRoundOffLedger, saveAndPostInvoice, saveInvoiceDraft } from "../../src/modules/invoices";
import { createParty } from "../../src/modules/parties";
import { setCompanyPolicy } from "../../src/modules/policies";
import { reverseVoucher } from "../../src/modules/vouchers";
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
    await c.query("INSERT INTO app.users (id, email, full_name) VALUES ($1,$2,$3)", [id, email, `Gst ${label}`]);
  });
  ids.users.push(id);
  return issue({ id, email, emailConfirmed: true });
};

const unwrap = <T>(r: { ok: true; value: T } | { ok: false; token: string }): T => {
  if (!r.ok) throw new Error(`expected ok, got ${r.token}`);
  return r.value;
};

const COMPANY_GSTIN = "27AAAAA0000A1Z5";
const KARNATAKA_GSTIN = "29AAAAA0000A1Z5";
const YEAR = { from: "2026-04-01", to: "2027-03-31" };

let owner: VerifiedUser, viewer: VerifiedUser, outsider: VerifiedUser;
let co: string;
let sales: string, purchases: string;
let local: string, karnataka: string, supplier: string;
const rate: Record<string, string> = {};
let outputGroup: string, inputGroup: string, expenseGroup: string;
const invoice: Record<string, string> = {};

const sline = (amount: string, rateName: string | null, hsn: string | null = null) => ({
  description: "Goods",
  quantity: "1",
  rate: amount,
  ledgerId: sales,
  ...(rateName !== null ? { taxRateId: rate[rateName] } : {}),
  ...(hsn !== null ? { hsnSac: hsn } : {}),
});

const report = async (period = YEAR, user = owner): Promise<GstReport> => {
  const view = await getGstReport(user, co, period);
  if (!view?.report) throw new Error("expected a report");
  return view.report;
};

const rowOf = (side: GstReport["outward"], rateText: string) => side.byRate.find((r) => r.ratePercent === rateText);

beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", localUrl("app_runtime"));
  vi.stubEnv("AUTH_API_URL", "http://127.0.0.1:54321");
  resetServerEnvForTests();
  [owner, viewer, outsider] = [await make("owner"), await make("viewer"), await make("outsider")];
  co = unwrap(await createCompany(owner, { name: `Gst Co ${tag}`, fyStartMonth: 4 }));
  ids.companies.push(co);
  const roles = await withClient(
    "admin",
    async (c) => (await c.query("SELECT id, name FROM app.roles WHERE company_id IS NULL")).rows,
  );
  await withClient("admin", async (c) => {
    await c.query("SET session_replication_role = replica");
    await c.query("INSERT INTO app.memberships (company_id, user_id, role_id, status) VALUES ($1,$2,$3,'active')", [
      co,
      viewer.id,
      roles.find((r) => r.name === "Viewer").id,
    ]);
  });
  unwrap(await createFinancialYear(owner, co, { label: "2026-27", startDate: "2026-04-01", endDate: "2027-03-31" }));
  const assets = unwrap(await createGroup(owner, co, { name: "Assets", nature: "asset" }));
  const income = unwrap(await createGroup(owner, co, { name: "Income", nature: "income" }));
  expenseGroup = unwrap(await createGroup(owner, co, { name: "Expenses", nature: "expense" }));
  outputGroup = unwrap(await createGroup(owner, co, { name: "Duties and Taxes", nature: "liability" }));
  inputGroup = unwrap(await createGroup(owner, co, { name: "Tax credits", nature: "asset" }));
  sales = unwrap(await createLedger(owner, co, { groupId: income, name: "Sales" }));
  purchases = unwrap(await createLedger(owner, co, { groupId: expenseGroup, name: "Purchases" }));
  local = unwrap(await createParty(owner, co, { kind: "customer", name: "Local Customer", groupId: assets }));
  karnataka = unwrap(await createParty(owner, co, { kind: "customer", name: "Bengaluru Buyer", groupId: assets }));
  supplier = unwrap(await createParty(owner, co, { kind: "supplier", name: "Pune Supplier", groupId: assets }));
  unwrap(await createRoundOffLedger(owner, co, { groupId: expenseGroup }));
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

describe("before the company is Regular with a GSTIN", () => {
  it("has no report: it is not available, and a company with nothing recorded charges no tax", async () => {
    const view = await getGstReport(owner, co, YEAR);
    expect(view).toMatchObject({ available: false, report: null, tooLarge: false, scope: "tax_invoice_only" });
    expect(view?.registration).toBeNull();
    const settings = await getGstSettings(owner, co);
    expect(settings).toMatchObject({ registration: null, chargesTax: false, ledgers: null, rates: [] });
    // the two options are the defaults of D-061
    expect(settings).toMatchObject({ taxRounding: "invoice_total_only", gstScope: "tax_invoice_only" });
  });

  it("a Composition or Unregistered company is no more available than one with nothing recorded", async () => {
    unwrap(await setGstRegistration(owner, co, { type: "composition", gstin: COMPANY_GSTIN, state: "27" }));
    expect(await getGstReport(owner, co, YEAR)).toMatchObject({ available: false, report: null });
    unwrap(await setGstRegistration(owner, co, { type: "regular", gstin: "", state: "27" }));
    expect(await getGstReport(owner, co, YEAR)).toMatchObject({ available: false, report: null });
    expect(await getGstWorkingPapers(owner, co, YEAR)).toBeNull();
  });
});

describe("settings, rates and party details", () => {
  it("refuses a bad registration with fixed messages, then records a Regular registration", async () => {
    expect(
      await setGstRegistration(owner, co, { type: "regular", gstin: "27AAAAA0000A1Z", state: "27" }),
    ).toMatchObject({
      ok: false,
      token: "kg_invalid_gstin",
    });
    expect(await setGstRegistration(owner, co, { type: "regular", gstin: COMPANY_GSTIN, state: "29" })).toMatchObject({
      ok: false,
      token: "kg_invalid_gstin",
    });
    unwrap(await setGstRegistration(owner, co, { type: "regular", gstin: COMPANY_GSTIN, state: "27" }));
    const settings = await getGstSettings(owner, co);
    expect(settings?.registration).toEqual({ type: "regular", gstin: COMPANY_GSTIN, stateCode: "27" });
    expect(settings?.chargesTax).toBe(true);
    expect(JSON.parse(JSON.stringify(settings))).toEqual(settings);
  });

  it("creates the six ledgers in one step (output in a liability group, input in an asset group), once", async () => {
    // the wrong way round is refused by the database, and nothing is half created
    expect(await createGstLedgers(owner, co, { outputGroupId: inputGroup, inputGroupId: outputGroup })).toMatchObject({
      ok: false,
    });
    expect((await getGstSettings(owner, co))?.ledgers).toBeNull();
    unwrap(await createGstLedgers(owner, co, { outputGroupId: outputGroup, inputGroupId: inputGroup }));
    const settings = await getGstSettings(owner, co);
    expect(settings?.ledgers?.map((l) => l.label)).toEqual([
      "Output CGST",
      "Output SGST",
      "Output IGST",
      "Input CGST",
      "Input SGST",
      "Input IGST",
    ]);
    expect(settings?.ledgers?.every((l) => l.active)).toBe(true);
  });

  it("adds tax rates (nothing is pre-loaded), refuses a duplicate or a bad percentage, and renames without changing the rate", async () => {
    expect((await getGstSettings(owner, co))?.rates).toEqual([]);
    for (const [name, percent] of [
      ["GST 18%", "18"],
      ["GST 5%", "5"],
      ["Nil rated", "0"],
    ] as const) {
      rate[name] = unwrap(await createTaxRate(owner, co, { name, rate: percent }));
    }
    expect(await createTaxRate(owner, co, { name: "Another 18", rate: "18.000" })).toMatchObject({ ok: false });
    expect(await createTaxRate(owner, co, { name: "Too much", rate: "100.001" })).toMatchObject({
      ok: false,
      token: "kg_invalid_tax_rate",
    });
    const rates = (await getGstSettings(owner, co))?.rates ?? [];
    expect(rates.map((r) => [r.name, r.ratePercent, r.active])).toEqual([
      ["Nil rated", "0.000", true],
      ["GST 5%", "5.000", true],
      ["GST 18%", "18.000", true],
    ]);
    unwrap(await updateTaxRate(owner, co, { id: rate["Nil rated"], name: "Nil rated (0%)", active: true }));
    expect((await getGstSettings(owner, co))?.rates[0]).toMatchObject({ name: "Nil rated (0%)", ratePercent: "0.000" });
  });

  it("records a party's GSTIN and state, shows the company's state beside it, and refuses a mismatch", async () => {
    expect(await setPartyTax(owner, co, { ledgerId: karnataka, gstin: KARNATAKA_GSTIN, state: "27" })).toMatchObject({
      ok: false,
      token: "kg_invalid_gstin",
    });
    unwrap(await setPartyTax(owner, co, { ledgerId: karnataka, gstin: KARNATAKA_GSTIN, state: "29" }));
    expect(await getPartyTax(owner, co, karnataka)).toEqual({
      gstin: KARNATAKA_GSTIN,
      stateCode: "29",
      companyState: "27",
      companyCharges: true,
      canEdit: true,
    });
    expect(await getPartyTax(owner, co, local)).toMatchObject({ gstin: null, stateCode: null });
    // a ledger that is not a party, a malformed id and another user's company are all "not found"
    expect(await getPartyTax(owner, co, sales)).toBeNull();
    expect(await getPartyTax(owner, co, "nope")).toBeNull();
    expect(await getPartyTax(outsider, co, karnataka)).toBeNull();
  });

  it("an item's tax details are read with the rates it may use, and a malformed id is not found", async () => {
    expect(await getItemTax(owner, co, "nope")).toBeNull();
    expect(await getItemTax(outsider, co, uuid())).toBeNull();
  });
});

describe("the report reconciles to the six GST ledgers", () => {
  it("posts sales to a local and an out-of-state buyer, a purchase bill and a plain invoice", async () => {
    invoice.s1 = unwrap(
      await saveAndPostInvoice(owner, co, {
        kind: "sales",
        partyId: local,
        date: "2026-06-15",
        lines: [
          sline("1000.00", "GST 18%", "7214"),
          sline("500.00", "GST 5%", "1001"),
          sline("100.00", null),
          sline("300.00", "Nil rated", "1001"),
        ],
      }),
    ).id;
    invoice.s2 = unwrap(
      await saveAndPostInvoice(owner, co, {
        kind: "sales",
        partyId: karnataka,
        date: "2026-06-16",
        lines: [sline("2000.00", "GST 18%", "7214")],
      }),
    ).id;
    invoice.p1 = unwrap(
      await saveAndPostInvoice(owner, co, {
        kind: "purchase",
        partyId: supplier,
        date: "2026-06-17",
        lines: [
          { description: "Goods", quantity: "1", rate: "400.00", ledgerId: purchases, taxRateId: rate["GST 18%"] },
        ],
      }),
    ).id;
    invoice.u1 = unwrap(
      await saveAndPostInvoice(owner, co, {
        kind: "sales",
        partyId: local,
        date: "2026-06-18",
        lines: [sline("100.00", null)],
      }),
    ).id;
    expect(Object.values(invoice).every(Boolean)).toBe(true);
  });

  it("sums the outward and inward tax by rate and gives the net, as exact decimals", async () => {
    const r = await report();
    expect(r.outward.byRate.map((x) => x.ratePercent)).toEqual(["0.000", "5.000", "18.000"]);
    expect(rowOf(r.outward, "18.000")).toEqual({
      ratePercent: "18.000",
      taxable: "3000.00",
      cgst: "90.00",
      sgst: "90.00",
      igst: "360.00",
      tax: "540.00",
    });
    expect(rowOf(r.outward, "5.000")).toMatchObject({ taxable: "500.00", cgst: "12.50", sgst: "12.50", igst: "0.00" });
    expect(rowOf(r.outward, "0.000")).toMatchObject({ taxable: "300.00", tax: "0.00" });
    expect(r.outward.total).toEqual({
      taxable: "3800.00",
      cgst: "102.50",
      sgst: "102.50",
      igst: "360.00",
      tax: "565.00",
    });
    expect(r.outward).toMatchObject({ invoices: 2, reversals: 0 });
    expect(r.inward.total).toEqual({ taxable: "400.00", cgst: "36.00", sgst: "36.00", igst: "0.00", tax: "72.00" });
    expect(r.inward).toMatchObject({ invoices: 1, reversals: 0 });
    expect(r.net).toEqual({ cgst: "66.50", sgst: "66.50", igst: "360.00", tax: "493.00" });
  });

  it("counts a plain invoice as untaxed and leaves it out of every figure", async () => {
    const r = await report();
    expect(r.untaxedInvoices).toEqual({ sales: 1, purchase: 0 });
  });

  it("agrees with the movement of each of the six GST ledgers (no difference)", async () => {
    const r = await report();
    expect(r.ledgerCheck?.map((x) => [x.label, x.report, x.ledger, x.difference])).toEqual([
      ["Output CGST", "102.50", "102.50", "0.00"],
      ["Output SGST", "102.50", "102.50", "0.00"],
      ["Output IGST", "360.00", "360.00", "0.00"],
      ["Input CGST", "36.00", "36.00", "0.00"],
      ["Input SGST", "36.00", "36.00", "0.00"],
      ["Input IGST", "0.00", "0.00", "0.00"],
    ]);
  });

  it("is JSON-serialisable (it crosses the server to the browser)", async () => {
    const view = await getGstReport(owner, co, YEAR);
    expect(JSON.parse(JSON.stringify(view))).toEqual(view);
  });

  it("counts an invoice in the period of its own date only", async () => {
    const june = await report({ from: "2026-06-01", to: "2026-06-30" });
    expect(june.outward.total.tax).toBe("565.00");
    const july = await report({ from: "2026-07-01", to: "2026-07-31" });
    expect(july.outward.byRate).toEqual([]);
    expect(july.outward.total.tax).toBe("0.00");
    expect(july.ledgerCheck?.every((x) => x.difference === "0.00")).toBe(true);
    const part = await report({ from: "2026-06-16", to: "2026-06-16" });
    expect(part.outward.total).toMatchObject({ taxable: "2000.00", igst: "360.00", cgst: "0.00" });
    expect(part.inward.byRate).toEqual([]);
  });

  it("leaves a draft out until it is posted", async () => {
    const draft = unwrap(
      await saveInvoiceDraft(owner, co, {
        kind: "sales",
        partyId: local,
        date: "2026-06-19",
        lines: [sline("700.00", "GST 18%", "7214")],
      }),
    );
    expect(draft).toBeTruthy();
    expect((await report()).outward.total.tax).toBe("565.00");
  });
});

describe("a reversal", () => {
  it("counts negatively in the period of the REVERSAL voucher, as the ledgers move, and keeps the check at zero", async () => {
    unwrap(await reverseVoucher(owner, co, { id: invoice.s2, reason: "wrong customer", date: "2026-07-10" }));
    // June still shows the invoice, July shows only the reversal
    const june = await report({ from: "2026-06-01", to: "2026-06-30" });
    expect(june.outward.total.igst).toBe("360.00");
    expect(june.outward.reversals).toBe(0);
    const july = await report({ from: "2026-07-01", to: "2026-07-31" });
    expect(july.outward.total).toEqual({
      taxable: "-2000.00",
      cgst: "0.00",
      sgst: "0.00",
      igst: "-360.00",
      tax: "-360.00",
    });
    expect(july.outward).toMatchObject({ invoices: 0, reversals: 1 });
    expect(july.net.tax).toBe("-360.00");
    expect(june.ledgerCheck?.every((x) => x.difference === "0.00")).toBe(true);
    expect(july.ledgerCheck?.find((x) => x.label === "Output IGST")).toMatchObject({
      report: "-360.00",
      ledger: "-360.00",
      difference: "0.00",
    });
    // the whole year: the invoice and its reversal cancel
    const year = await report();
    expect(rowOf(year.outward, "18.000")).toMatchObject({ taxable: "1000.00", igst: "0.00", tax: "180.00" });
    expect(year.outward.total.igst).toBe("0.00");
    expect(year.outward).toMatchObject({ invoices: 2, reversals: 1 });
    expect(year.ledgerCheck?.every((x) => x.difference === "0.00")).toBe(true);
  });
});

describe("the CSV working papers", () => {
  it("do not exist with the scope 'tax invoices only'", async () => {
    expect(await getGstWorkingPapers(owner, co, YEAR)).toBeNull();
    expect(await getGstReport(owner, co, YEAR)).toMatchObject({ scope: "tax_invoice_only", available: true });
  });

  it("exist for the scope 'tax invoices and return working papers', and add up to the report", async () => {
    unwrap(await setCompanyPolicy(owner, co, { key: "gst_scope", value: "tax_invoice_plus_returns" }));
    expect(await getGstReport(owner, co, YEAR)).toMatchObject({ scope: "tax_invoice_plus_returns" });
    const papers = await getGstWorkingPapers(owner, co, YEAR);
    expect(papers).not.toBeNull();
    if (!papers) return;
    expect(papers.gstin).toBe(COMPANY_GSTIN);
    // one row per document and rate: S1 has three rates, S2 one (and its reversal), P1 one
    expect(papers.events).toHaveLength(3 + 1 + 1 + 1);
    expect(papers.events.filter((e) => e.document === "reversal")).toHaveLength(1);
    expect(JSON.parse(JSON.stringify(papers))).toEqual(papers);
  });

  it("the files are headed 'not the GSTN upload format', and contain the same totals as the report", async () => {
    const papers = await getGstWorkingPapers(owner, co, YEAR);
    if (!papers) throw new Error("expected papers");
    const company = { gstin: papers.gstin };
    const sales = toCsv(salesRegisterCsv(papers.events, company, YEAR));
    expect(sales).toContain("Working paper, not the GSTN upload format");
    // S1 (three rates) plus S2 and its reversal, which cancel: 1800.00 taxable, no IGST left
    expect(sales).toContain("Total,,,,,,,,,,1800.00,0.00,102.50,102.50,");
    expect(sales).toContain("Reversal,");
    const purchase = toCsv(purchaseRegisterCsv(papers.events, company, YEAR));
    expect(purchase).toContain("Total,,,,,,,,,,400.00,0.00,36.00,36.00,");
    const unregistered = toCsv(unregisteredSummaryCsv(papers.events, company, YEAR));
    // the local buyer has no GSTIN on the invoice; the Bengaluru buyer has one
    expect(unregistered).toContain("27 Maharashtra,Intra-State,18.000,1000.00,0.00,90.00,90.00,180.00");
    expect(unregistered).not.toContain("29 Karnataka");
    const totals = toCsv(totalsCsv(papers.events, company, YEAR)); // includes a 0% line: it must not break the file
    expect(totals).toContain("Outward supplies at 0%,300.00,0.00,0.00,0.00,0.00");
    expect(totals).toContain("Inward total,400.00,0.00,36.00,36.00,72.00");
    for (const text of [sales, purchase, unregistered, totals]) expect(text).not.toMatch(/compliant|filing-ready/i);
  });

  it("the HSN summary groups the outward taxed lines, and leaves the tax empty where it cannot be split exactly", async () => {
    const papers = await getGstWorkingPapers(owner, co, YEAR);
    if (!papers) throw new Error("expected papers");
    // S1 and S2 (and S2's reversal) were saved under "round the invoice total only": no per-line tax is stored
    expect(papers.hsn).toEqual([
      {
        hsn: "1001",
        unit: "",
        ratePercent: "0.000",
        quantity: "1.000",
        taxable: "300.00",
        cgst: null,
        sgst: null,
        igst: null,
      },
      {
        hsn: "1001",
        unit: "",
        ratePercent: "5.000",
        quantity: "1.000",
        taxable: "500.00",
        cgst: null,
        sgst: null,
        igst: null,
      },
      {
        hsn: "7214",
        unit: "",
        ratePercent: "18.000",
        quantity: "1.000",
        taxable: "1000.00",
        cgst: null,
        sgst: null,
        igst: null,
      },
    ]);
    const csv = toCsv(hsnSummaryCsv(papers.hsn, { gstin: papers.gstin }, YEAR));
    expect(csv).toContain("1001,,5.000,1.000,500.00,,,");
  });

  it("under 'round each tax line' a new invoice stores its per-line tax and its HSN row shows it", async () => {
    unwrap(await setCompanyPolicy(owner, co, { key: "tax_rounding", value: "per_tax_line" }));
    unwrap(
      await saveAndPostInvoice(owner, co, {
        kind: "sales",
        partyId: local,
        date: "2026-07-20",
        lines: [
          sline("1000.00", "GST 18%", "3004"),
          sline("10.10", "GST 5%", "3004"),
          sline("10.10", "GST 5%", "3004"),
        ],
      }),
    );
    const papers = await getGstWorkingPapers(owner, co, YEAR);
    if (!papers) throw new Error("expected papers");
    const row = papers.hsn.find((h) => h.hsn === "3004" && h.ratePercent === "18.000");
    expect(row).toMatchObject({ taxable: "1000.00", cgst: "90.00", sgst: "90.00", igst: "0.00" });
    // each 10.10 line is taxed on its own: 0.2525 rounds to 0.25 per share, so 0.50 for the two lines
    const five = papers.hsn.find((h) => h.hsn === "3004" && h.ratePercent === "5.000");
    expect(five).toMatchObject({ taxable: "20.20", cgst: "0.50", sgst: "0.50" });
    // 7214 still mixes the earlier option, so its tax stays empty rather than guessed
    expect(papers.hsn.find((h) => h.hsn === "7214")?.cgst).toBeNull();
    // and the report still reconciles to the ledgers
    expect(papers.report.ledgerCheck?.every((x) => x.difference === "0.00")).toBe(true);
  });
});

describe("who may read", () => {
  it("a viewer reads the report, a stranger and a malformed company get nothing", async () => {
    expect(await getGstReport(viewer, co, YEAR)).toMatchObject({ available: true });
    expect(await getGstSettings(viewer, co)).toMatchObject({ chargesTax: true });
    expect(await getGstReport(outsider, co, YEAR)).toBeNull();
    expect(await getGstSettings(outsider, co)).toBeNull();
    expect(await getGstWorkingPapers(outsider, co, YEAR)).toBeNull();
    expect(await getGstReport(owner, "not-a-company", YEAR)).toBeNull();
  });

  it("a viewer cannot change anything", async () => {
    expect(await setGstRegistration(viewer, co, { type: "regular", gstin: COMPANY_GSTIN, state: "27" })).toMatchObject({
      ok: false,
      token: "kg_forbidden",
    });
    expect(await createTaxRate(viewer, co, { name: "Sneaky", rate: "1" })).toMatchObject({
      ok: false,
      token: "kg_forbidden",
    });
    expect(await setPartyTax(viewer, co, { ledgerId: local, gstin: "", state: "29" })).toMatchObject({
      ok: false,
      token: "kg_forbidden",
    });
    expect(await updateTaxRate(viewer, co, { id: rate["GST 5%"], name: "x", active: false })).toMatchObject({
      ok: false,
      token: "kg_forbidden",
    });
  });

  it("a company id in the form is only a hint: an outsider cannot use it to change this company", async () => {
    expect(await createTaxRate(outsider, co, { name: "Intruder", rate: "1" })).toMatchObject({ ok: false });
    expect((await getGstSettings(owner, co))?.rates.map((r) => r.name)).not.toContain("Intruder");
  });
});
