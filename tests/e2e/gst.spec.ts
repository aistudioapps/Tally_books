/**
 * GST on invoices and bills end to end (Phase 4, D-065), production build, real Auth, real PostgreSQL. WRITTEN BUT NOT RUN by the
 * workstream that wrote it: the lead runs the browser suite. EVERY rule exercised here is a working rule, NOT verified by a
 * Chartered Accountant; the test checks the engine's guarantees (exact decimals, the right postings, the right words), not
 * that the rules are legally right.
 *
 * One new company: a financial year, the provisional starter chart and ledgers; before any GST setting every document is a
 * plain invoice and the GST report says it is not available; the registration (Regular with a GSTIN), the tax rates and the
 * six GST ledgers are set; a taxed sales invoice shows its tax live, is refused until the ledgers exist, posts, prints as a
 * "Tax Invoice"; a customer in another state gets IGST; a purchase bill records input tax; the working paper reconciles
 * to the ledgers; the CSV working papers exist only with the scope "tax invoices plus returns". A Viewer reads and changes
 * nothing; another company is a 404.
 */
import { expect, test, type Page } from "@playwright/test";
import {
  company,
  createCompanyAs,
  initDemo,
  newUser,
  signInAndWait,
  signInWith,
  watchForProblems,
} from "./support/helpers";

test.beforeAll(initDemo);

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const GSTIN = "27AAAAA0000A1Z5";
const KARNATAKA_GSTIN = "29AAAAA0000A1Z5";
// a period far wider than any financial year: the export route only checks that the dates are real
const WIDE = "from=2020-01-01&to=2099-12-31";

async function addLedger(page: Page, id: string, group: string, name: string): Promise<void> {
  await page.goto(`/companies/${id}/accounts`);
  await page.getByRole("button", { name: `Add ledger to ${group}` }).click();
  const form = page.getByRole("group", { name: `Add a ledger to ${group}` });
  await form.getByLabel("Ledger name").fill(name);
  await form.getByRole("button", { name: "Create ledger" }).click();
  await expect(page.getByText(`Ledger added: ${name}.`)).toBeVisible();
}

async function pickParty(page: Page, label: "Customer" | "Supplier", search: string): Promise<void> {
  const picker = page.getByRole("combobox", { name: label });
  await picker.click();
  await picker.fill(search);
  await picker.press("Enter");
}

/** Fill line `n`: description, quantity, rate, the ledger (when given), the tax rate (when given) and the HSN/SAC (when given). */
async function fillLine(
  page: Page,
  n: number,
  description: string,
  quantity: string,
  rate: string,
  options: { ledger?: string; tax?: string; hsn?: string } = {},
): Promise<void> {
  await page.getByLabel(`Description for line ${n}`, { exact: true }).fill(description);
  await page.getByLabel(`Quantity for line ${n}`, { exact: true }).fill(quantity);
  await page.getByLabel(`Rate for line ${n}`, { exact: true }).fill(rate);
  if (options.ledger) {
    const picker = page.getByRole("combobox", { name: `Ledger for line ${n}` });
    await picker.click();
    await picker.fill(options.ledger);
    await picker.press("Enter");
  }
  if (options.tax)
    await page.getByLabel(`Tax rate for line ${n}`, { exact: true }).selectOption({ label: options.tax });
  if (options.hsn) await page.getByLabel(`HSN/SAC for line ${n}`, { exact: true }).fill(options.hsn);
}

test.describe("GST", () => {
  test("registration, rates and ledgers; a taxed invoice live, posted and printed; IGST for another state; input tax on a bill; the working paper and its CSV scope", async ({
    page,
    context,
  }) => {
    test.setTimeout(600_000);
    const problems = watchForProblems(page);
    const u = await newUser("gst");
    await signInWith(page, u.email, u.password);
    await expect(page).toHaveURL(/\/companies$/);
    const id = await createCompanyAs(page, `Gst Co ${Date.now()}`, u.email);

    // ---- set-up: a financial year around today, the provisional chart, ledgers, parties, the Round Off ledger ----------
    await page.goto(`/companies/${id}/financial-years`);
    await page.getByRole("button", { name: "Create financial year" }).click();
    await expect(page.getByRole("list", { name: "Financial years" }).getByText("open", { exact: true })).toBeVisible();
    await page.goto(`/companies/${id}/accounts`);
    await page.getByRole("button", { name: "Load the starter chart" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Starter chart loaded: 26 groups" })).toBeVisible();
    await addLedger(page, id, "Sales Accounts", "Sales");
    await addLedger(page, id, "Purchase Accounts", "Purchases");
    await addLedger(page, id, "Indirect Expenses", "Round Off");
    await page.goto(`/companies/${id}/parties`);
    await page.getByRole("button", { name: "Add party", exact: true }).click();
    const addParty = page.getByRole("group", { name: "Add a party" });
    const parties = page.getByRole("table", { name: "Parties" });
    for (const name of ["Mehta & Sons", "Bengaluru Buyer"]) {
      await addParty.getByLabel("Name").fill(name);
      await addParty.getByRole("button", { name: "Save party" }).click();
      await expect(parties.getByText(name)).toBeVisible();
    }
    await addParty.getByRole("radio", { name: "Supplier" }).check();
    await addParty.getByLabel("Name").fill("Rathi Wholesale");
    await addParty.getByRole("button", { name: "Save party" }).click();
    await expect(parties.getByText("Rathi Wholesale")).toBeVisible();
    await page.goto(`/companies/${id}/invoices/settings`);
    const choose = page.getByRole("form", { name: "Choose the Round Off ledger" });
    await choose.getByLabel("Round Off ledger").selectOption({ label: "Round Off (Indirect Expenses)" });
    await choose.getByRole("button", { name: "Use this ledger" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Round Off ledger chosen" })).toBeVisible();

    // ---- before any GST setting: a plain invoice, and a report that says it is not available -------------------------
    await page.goto(`/companies/${id}/invoices/new?kind=sales`);
    await expect(page.getByRole("heading", { name: "New sales invoice", level: 1 })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await expect(page.getByLabel("Tax rate for line 1", { exact: true })).toHaveCount(0);
    await expect(page.getByLabel("Place of supply (GST)")).toHaveCount(0);
    await page.goto(`/companies/${id}/reports/gst`);
    await expect(page.getByRole("heading", { name: "GST working paper", level: 1 })).toBeVisible();
    await expect(page.getByText("available once the company is a Regular taxpayer with a GSTIN")).toBeVisible();
    expect((await page.request.get(`/companies/${id}/reports/gst/export?file=totals&${WIDE}`)).status()).toBe(404);
    expect((await page.request.get(`/companies/${id}/reports/gst/export?file=nope&${WIDE}`)).status()).toBe(400);

    // ---- GST settings: the registration (the shape and the state digits are checked, not the check digit) --------------
    await page.goto(`/companies/${id}/settings/gst`);
    await expect(page.getByRole("heading", { name: "GST", level: 1, exact: true })).toBeVisible();
    await expect(page.getByTestId("gst-not-verified")).toContainText("has not verified");
    await expect(page.getByTestId("gst-registration-current")).toContainText("Not recorded");
    const registration = page.getByRole("form", { name: "GST registration" });
    await registration.getByRole("radio", { name: /^Regular/ }).check();
    await registration.getByLabel("GSTIN", { exact: true }).fill(KARNATAKA_GSTIN);
    await registration.getByLabel("State", { exact: true }).selectOption({ label: "27 Maharashtra" });
    await registration.getByRole("button", { name: "Save registration" }).click();
    await expect(
      registration
        .getByRole("alert")
        .filter({ hasText: "first two digits of the GSTIN must be the code of the chosen state" }),
    ).toBeVisible();
    await registration.getByLabel("GSTIN", { exact: true }).fill(GSTIN);
    await registration.getByRole("button", { name: "Save registration" }).click();
    await expect(registration.getByRole("status").filter({ hasText: "GST registration saved." })).toBeVisible();
    await expect(page.getByTestId("gst-registration-current")).toContainText("Charges tax");
    await expect(page.getByTestId("gst-registration-current")).toContainText(GSTIN);

    // ---- tax rates: none is pre-loaded; a percentage is exact, 0 to 100 with at most three decimals ---------------------
    await expect(page.getByTestId("gst-rates-empty")).toBeVisible();
    const addRate = page.getByRole("form", { name: "Add a tax rate" });
    for (const [name, rate] of [
      ["GST 18%", "18"],
      ["GST 5%", "5"],
    ] as const) {
      await addRate.getByLabel("Name", { exact: true }).fill(name);
      await addRate.getByLabel("Rate (%)").fill(rate);
      await addRate.getByRole("button", { name: "Add tax rate" }).click();
      await expect(addRate.getByRole("status").filter({ hasText: "Tax rate added." })).toBeVisible();
    }
    await addRate.getByLabel("Name", { exact: true }).fill("Too much");
    await addRate.getByLabel("Rate (%)").fill("101");
    await addRate.getByRole("button", { name: "Add tax rate" }).click();
    await expect(addRate.getByRole("alert").filter({ hasText: "percentage from 0 to 100" })).toBeVisible();
    await addRate.getByLabel("Name", { exact: true }).fill("Another eighteen");
    await addRate.getByLabel("Rate (%)").fill("18.000");
    await addRate.getByRole("button", { name: "Add tax rate" }).click();
    await expect(addRate.getByRole("alert")).toBeVisible(); // the same percentage twice is refused
    await expect(page.getByTestId("gst-rate-18")).toContainText("GST 18%");
    await expect(page.getByTestId("gst-rate-5")).toContainText("GST 5%");
    await expect(page.getByTestId("gst-ledgers-current")).toContainText("Not chosen");

    // ---- a taxed invoice: the tax is live under the lines, exact to the paisa ------------------------------------------
    await page.goto(`/companies/${id}/invoices/new?kind=sales`);
    await expect(page.getByRole("heading", { name: "New sales invoice", level: 1 })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await pickParty(page, "Customer", "Mehta");
    await fillLine(page, 1, "Bolts", "3", "33.33", { ledger: "Sales", tax: "GST 18% (18%)", hsn: "7318" });
    await fillLine(page, 2, "Cable", "1", "500", { tax: "GST 5% (5%)", hsn: "8544" });
    await expect(page.getByTestId("place-of-supply-note")).toContainText("is your company's state");
    await expect(page.getByTestId("place-of-supply-note")).toContainText("CGST and SGST");
    // 3 x 33.33 = 99.99 at 18%: 9.00 each of CGST and SGST (8.9991 rounds half up); 500.00 at 5%: 12.50 each
    await expect(page.getByTestId("tax-row-18")).toContainText("99.99");
    await expect(page.getByTestId("tax-row-18")).toContainText("9.00");
    await expect(page.getByTestId("tax-row-5")).toContainText("500.00");
    await expect(page.getByTestId("tax-row-5")).toContainText("12.50");
    await expect(page.getByTestId("tax-cgst")).toHaveText("21.50");
    await expect(page.getByTestId("tax-sgst")).toHaveText("21.50");
    await expect(page.getByTestId("tax-igst")).toHaveText("0.00");
    await expect(page.getByTestId("invoice-subtotal")).toHaveText("₹599.99");
    await expect(page.getByTestId("invoice-tax")).toHaveText("₹43.00");
    await expect(page.getByTestId("invoice-round-off")).toHaveText("+0.01"); // 642.99 rounds half up to 643.00
    await expect(page.getByTestId("invoice-total")).toHaveText("₹643.00");
    await expect(page.getByTestId("invoice-total-words")).toContainText("Rupees Six Hundred Forty Three Only");
    // an HSN/SAC of the wrong shape is refused inline
    await page.getByLabel("HSN/SAC for line 2", { exact: true }).fill("85");
    await page.getByRole("button", { name: "Save and post" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Fix these before saving" })).toBeVisible();
    await page.getByLabel("HSN/SAC for line 2", { exact: true }).fill("8544");

    // the six GST ledgers are not chosen yet: the database refuses, in a fixed message, and the form keeps what was typed
    await page.getByRole("button", { name: "Save and post" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Choose this company's GST ledgers first" })).toBeVisible();
    await expect(page.getByLabel("Description for line 1", { exact: true })).toHaveValue("Bolts");

    // create and choose the six ledgers on the settings page (another tab: the unsaved invoice stays as typed)
    const settings = await context.newPage();
    await settings.goto(`/companies/${id}/settings/gst`);
    const create = settings.getByRole("form", { name: "Create the GST ledgers" });
    await create
      .getByLabel("Group for Output CGST, SGST and IGST")
      .selectOption({ label: "Current Liabilities / Duties & Taxes" });
    await create.getByLabel("Group for Input CGST, SGST and IGST").selectOption({ label: "Current Assets" });
    await create.getByRole("button", { name: "Create the six ledgers" }).click();
    await expect(
      settings.getByRole("status").filter({ hasText: "The six GST ledgers were created and chosen." }),
    ).toBeVisible();
    await expect(settings.getByTestId("gst-ledgers-current")).toContainText("Output CGST");
    await settings.close();

    await page.getByRole("button", { name: "Save and post" }).click();
    await expect(page).toHaveURL(new RegExp(`/invoices/${UUID}\\?notice=posted`));
    await expect(page.getByRole("status").filter({ hasText: "Posted as 1" })).toBeVisible();
    await expect(page.getByTestId("doc-subtotal")).toHaveText("599.99");
    await expect(page.getByTestId("doc-tax")).toHaveText("43.00");
    await expect(page.getByTestId("doc-round-off")).toHaveText("+0.01");
    await expect(page.getByTestId("doc-total")).toHaveText("₹643.00");
    await expect(page.getByTestId("doc-tax-row-18")).toContainText("99.99");
    await expect(page.getByTestId("tax-posting-note")).toBeVisible();
    // the books hold exactly the generated postings: party, sales, the two output taxes and the round off
    const postings = page.getByRole("region", { name: "Generated postings" });
    await expect(postings.getByRole("row").filter({ hasText: "Mehta & Sons" })).toContainText("643.00");
    await expect(postings.getByRole("row").filter({ hasText: "Sales" })).toContainText("599.99");
    await expect(postings.getByRole("row").filter({ hasText: "Output CGST" })).toContainText("21.50");
    await expect(postings.getByRole("row").filter({ hasText: "Output SGST" })).toContainText("21.50");
    await expect(postings.getByRole("row").filter({ hasText: "Round Off" })).toContainText("0.01");
    // a posted invoice has no edit controls, and a tax line is not a place to type
    await expect(page.getByRole("button", { name: /Save draft|Discard draft|Save and post/ })).toHaveCount(0);

    // ---- the printed Tax Invoice ----------------------------------------------------------------------------------------
    await page.getByRole("link", { name: "Print", exact: true }).first().click();
    await expect(page).toHaveURL(/\/print$/);
    await expect(page.getByRole("heading", { name: "Tax Invoice", level: 1 })).toBeVisible();
    await expect(page.getByTestId("print-company-gstin")).toHaveText(GSTIN);
    await expect(page.getByTestId("print-supplier")).toContainText("Maharashtra");
    await expect(page.getByTestId("print-party-gstin")).toContainText("none recorded");
    await expect(page.getByTestId("print-place")).toContainText("Maharashtra");
    await expect(page.getByTestId("print-subtotal")).toHaveText("599.99");
    await expect(page.getByTestId("print-tax-total")).toHaveText("43.00");
    await expect(page.getByTestId("print-total")).toHaveText("₹643.00");
    await expect(page.getByTestId("print-tax-row-18")).toContainText("99.99");
    await expect(page.getByTestId("print-tax-row-5")).toContainText("500.00");
    await expect(page.getByTestId("print-words")).toHaveText("Rupees Six Hundred Forty Three Only");
    await expect(page.getByTestId("print-gst-note-taxed")).toContainText("CGST and SGST");
    await expect(page.getByTestId("print-gst-note")).toHaveCount(0); // "GST is not applied" belongs to untaxed documents
    await expect(page.getByRole("table", { name: /Lines of this (tax )?invoice/ }).getByText("7318")).toBeVisible();
    await expect(page.locator("main")).not.toContainText(/compliant|GST-ready|filing-ready/i);

    // ---- a customer in another state: IGST at the full rate ------------------------------------------------------------
    await page.goto(`/companies/${id}/parties`);
    await parties.getByRole("link", { name: "Bengaluru Buyer" }).first().click();
    const partyGst = page.getByRole("form", { name: "GST details of this party" });
    await partyGst.getByLabel("GSTIN (optional)").fill(KARNATAKA_GSTIN);
    await partyGst.getByLabel("State", { exact: true }).selectOption({ label: "29 Karnataka" });
    await partyGst.getByRole("button", { name: "Save GST details" }).click();
    await expect(partyGst.getByRole("status").filter({ hasText: "GST details saved." })).toBeVisible();
    await page.goto(`/companies/${id}/invoices/new?kind=sales`);
    await page.waitForLoadState("networkidle");
    await pickParty(page, "Customer", "Bengaluru");
    await fillLine(page, 1, "Bolts", "10", "100", { ledger: "Sales", tax: "GST 18% (18%)" });
    await expect(page.getByTestId("place-of-supply-note")).toContainText("is not your company's state");
    await expect(page.getByTestId("place-of-supply-note")).toContainText("IGST at the full rate");
    await expect(page.getByTestId("tax-igst")).toHaveText("180.00");
    await expect(page.getByTestId("tax-cgst")).toHaveText("0.00");
    await expect(page.getByTestId("invoice-total")).toHaveText("₹1,180.00");
    await page.getByRole("button", { name: "Save and post" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Posted as 2" })).toBeVisible();
    await expect(postings.getByRole("row").filter({ hasText: "Output IGST" })).toContainText("180.00");
    await page.getByRole("link", { name: "Print", exact: true }).first().click();
    await expect(page.getByRole("heading", { name: "Tax Invoice", level: 1 })).toBeVisible();
    await expect(page.getByTestId("print-party-gstin")).toContainText(KARNATAKA_GSTIN);
    await expect(page.getByTestId("print-place")).toContainText("Karnataka");
    await expect(page.getByTestId("print-tax-total")).toHaveText("180.00");
    await expect(page.getByTestId("print-gst-note-taxed")).toContainText("IGST at the full rate");

    // ---- a purchase bill: input tax, CGST and SGST at half the rate each ----------------------------------------------
    await page.goto(`/companies/${id}/invoices/new?kind=purchase`);
    await page.waitForLoadState("networkidle");
    await pickParty(page, "Supplier", "Rathi");
    await fillLine(page, 1, "Steel rods", "1", "400", { ledger: "Purchases", tax: "GST 18% (18%)" });
    await expect(page.getByTestId("tax-cgst")).toHaveText("36.00");
    await expect(page.getByTestId("tax-sgst")).toHaveText("36.00");
    await expect(page.getByTestId("invoice-total")).toHaveText("₹472.00");
    await page.getByRole("button", { name: "Save and post" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Posted as 1" })).toBeVisible();
    await expect(page.getByTestId("doc-tax")).toHaveText("72.00");
    await expect(postings.getByRole("row").filter({ hasText: "Input CGST" })).toContainText("36.00");
    await expect(postings.getByRole("row").filter({ hasText: "Rathi Wholesale" })).toContainText("472.00");

    // ---- the GST working paper: from posted invoices only, reconciled to the six ledgers -------------------------------
    await page.goto(`/companies/${id}/reports/gst`);
    await expect(page.getByRole("heading", { name: "GST working paper", level: 1 })).toBeVisible();
    await expect(page.getByTestId("gst-working-paper-label")).toHaveText("Working paper, not a return");
    await expect(page.getByTestId("gst-outward-18")).toContainText("1,099.99");
    await expect(page.getByTestId("gst-outward-18")).toContainText("198.00");
    await expect(page.getByTestId("gst-outward-5")).toContainText("25.00");
    await expect(page.getByTestId("gst-outward-taxable")).toHaveText("1,599.99");
    await expect(page.getByTestId("gst-outward-cgst")).toHaveText("21.50");
    await expect(page.getByTestId("gst-outward-igst")).toHaveText("180.00");
    await expect(page.getByTestId("gst-outward-tax")).toHaveText("223.00");
    await expect(page.getByTestId("gst-inward-tax")).toHaveText("72.00");
    await expect(page.getByTestId("gst-output-tax")).toHaveText("223.00");
    await expect(page.getByTestId("gst-input-tax")).toHaveText("72.00");
    await expect(page.getByTestId("gst-net-tax")).toHaveText("151.00"); // output less input, no input-credit rule applied
    await expect(page.getByTestId("gst-net-cgst")).toHaveText("-14.50");
    const check = page.getByRole("table", { name: "GST ledger check" });
    await expect(check.getByRole("row").filter({ hasText: "Output IGST" })).toContainText("180.00");
    await expect(check.getByRole("row").filter({ hasText: "Input CGST" })).toContainText("36.00");
    await expect(page.getByTestId("gst-untaxed")).toHaveCount(0);

    // ---- the CSV working papers do not exist with the scope "tax invoices only" -----------------------------------------
    await expect(page.getByTestId("gst-csv-hidden")).toBeVisible();
    await expect(page.getByTestId("gst-papers")).toHaveCount(0);
    expect((await page.request.get(`/companies/${id}/reports/gst/export?file=totals&${WIDE}`)).status()).toBe(404);

    // ---- change the scope; the five working papers appear, each headed "not the GSTN upload format" ---------------------
    await page.goto(`/companies/${id}/settings`);
    const scope = page.getByRole("region", { name: "Accounting policies" }).getByRole("group", { name: "GST scope" });
    await scope.getByRole("radio", { name: "Tax invoices plus returns", exact: true }).check();
    await page
      .getByRole("region", { name: "Accounting policies" })
      .getByRole("button", { name: "Save GST scope" })
      .click();
    await expect(
      page.getByRole("region", { name: "Accounting policies" }).getByRole("status").filter({ hasText: /saved/i }),
    ).toBeVisible();
    await page.goto(`/companies/${id}/reports/gst`);
    await expect(page.getByTestId("gst-papers")).toBeVisible();
    await expect(page.getByTestId("gst-csv-hidden")).toHaveCount(0);
    const fetchCsv = async (file: string): Promise<string> => {
      const href = await page.getByTestId(`gst-csv-${file}`).getAttribute("href");
      expect(href).toContain(`file=${file}`);
      const response = await page.request.get(href!);
      expect(response.status()).toBe(200);
      expect(response.headers()["content-type"]).toContain("text/csv");
      expect(response.headers()["content-disposition"]).toMatch(
        /filename="gst-[a-z-]+_\d{4}-\d{2}-\d{2}_to_\d{4}-\d{2}-\d{2}\.csv"/,
      );
      const body = await response.text();
      expect(body).toContain("Working paper, not the GSTN upload format");
      expect(body).not.toMatch(/compliant|filing-ready/i);
      return body;
    };
    const sales = await fetchCsv("sales-register");
    expect(sales).toContain("1599.99,180.00,21.50,21.50"); // taxable, IGST, CGST, SGST of the two sales invoices
    expect(sales).toContain("Mehta & Sons");
    const purchase = await fetchCsv("purchase-register");
    expect(purchase).toContain("400.00,0.00,36.00,36.00");
    const unregistered = await fetchCsv("unregistered-summary");
    expect(unregistered).toContain("27 Maharashtra,Intra-State,18.000,99.99,0.00,9.00,9.00,18.00"); // Mehta has no GSTIN on the invoice
    expect(unregistered).not.toContain("29 Karnataka"); // the Bengaluru buyer has one
    const hsn = await fetchCsv("hsn-summary");
    expect(hsn).toContain("7318,,18.000,3.000,99.99,,,"); // the tax is not split by HSN under "round the invoice total only"
    expect(hsn).toContain("(none),,18.000,10.000,1000.00,,,");
    const totals = await fetchCsv("totals");
    expect(totals).toContain("Output tax less input tax (no input-credit rule applied)");
    // a period must be given and the file must be one of the five
    expect((await page.request.get(`/companies/${id}/reports/gst/export?file=sales-register`)).status()).toBe(400);
    expect((await page.request.get(`/companies/${id}/reports/gst/export?file=%2e%2e&${WIDE}`)).status()).toBe(400);

    expect(problems.filter((p) => !/404|400|Failed to load resource/.test(p))).toEqual([]);
  });

  test("a Viewer reads the GST settings and the report and changes nothing; another company's GST pages are not found", async ({
    page,
  }) => {
    await signInAndWait(page, "carol"); // a Viewer at Patel Hardware
    const patel = company("patel").id;
    await page.goto(`/companies/${patel}/settings/gst`);
    await expect(page.getByRole("heading", { name: "GST", level: 1, exact: true })).toBeVisible();
    await expect(page.getByRole("form", { name: "GST registration" })).toHaveCount(0);
    await expect(page.getByRole("form", { name: "Add a tax rate" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Save registration|Add tax rate|Use these ledgers/ })).toHaveCount(0);
    await expect(page.getByText("Only a member who may edit the company can change this.")).toBeVisible();
    await page.goto(`/companies/${patel}/reports/gst`);
    await expect(page.getByRole("heading", { name: "GST working paper", level: 1 })).toBeVisible();
    const sharma = company("sharma").id;
    expect((await page.goto(`/companies/${sharma}/settings/gst`))?.status()).toBe(404);
    expect((await page.goto(`/companies/${sharma}/reports/gst`))?.status()).toBe(404);
    expect((await page.request.get(`/companies/${sharma}/reports/gst/export?file=totals&${WIDE}`)).status()).toBe(404);
  });
});
