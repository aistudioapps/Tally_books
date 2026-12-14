/**
 * Profit and Loss and Balance Sheet end to end (D-058: management views by account-group class, not a statutory
 * format), in the PRODUCTION build with real Auth and real PostgreSQL. A new company gets a financial year and the
 * PROVISIONAL starter chart; capital, income and an expense are posted as journals through the entry grid; both
 * reports then show exactly those figures, the Balance Sheet agrees (Assets = Liabilities and capital with the
 * explicit profit and loss line), the CSV files carry the same numbers and the drill-down opens the Ledger statement.
 */
import { expect, test, type Page } from "@playwright/test";
import { createCompanyAs, initDemo, newUser, signInWith, watchForProblems } from "./support/helpers";

test.beforeAll(initDemo);

async function addLedger(page: Page, id: string, group: string, name: string): Promise<void> {
  await page.goto(`/companies/${id}/accounts`);
  await page.getByRole("button", { name: `Add ledger to ${group}` }).click();
  const form = page.getByRole("group", { name: `Add a ledger to ${group}` });
  await form.getByLabel("Ledger name").fill(name);
  await form.getByRole("button", { name: "Create ledger" }).click();
  await expect(page.getByText(`Ledger added: ${name}.`)).toBeVisible();
}

/** Fill line `n` of the entry grid: pick the ledger by typing and pressing Enter, then the amount on one side. */
async function fillLine(
  page: Page,
  n: number,
  ledger: string,
  side: "Debit" | "Credit",
  amount: string,
): Promise<void> {
  const picker = page.getByRole("combobox", { name: `Ledger for line ${n}` });
  await picker.click();
  await picker.fill(ledger);
  await picker.press("Enter");
  await page.getByLabel(`${side} for line ${n}`, { exact: true }).fill(amount);
}

/** A balanced journal dated today (the form's default): debit one ledger, credit another. */
async function postJournal(
  page: Page,
  id: string,
  debit: string,
  credit: string,
  amount: string,
  expectedNumber: number,
): Promise<void> {
  await page.goto(`/companies/${id}/vouchers/new?type=journal`);
  await expect(page.getByRole("heading", { name: "New journal voucher", level: 1 })).toBeVisible();
  await page.waitForLoadState("networkidle");
  await fillLine(page, 1, debit, "Debit", amount);
  await fillLine(page, 2, credit, "Credit", amount);
  await expect(page.getByText("Balanced", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Save and post" }).click();
  await expect(page.getByRole("status").filter({ hasText: `Posted as ${expectedNumber}` })).toBeVisible();
}

async function noSidewaysScroll(page: Page): Promise<void> {
  const { sw, cw } = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
  }));
  expect(sw).toBeLessThanOrEqual(cw);
}

test.describe("management reports by account-group class", () => {
  test("Profit and Loss and Balance Sheet show the posted capital, income and expense, agree, export and drill down", async ({
    page,
  }) => {
    test.setTimeout(300_000);
    const problems = watchForProblems(page);
    const u = await newUser("plbs");
    await signInWith(page, u.email, u.password);
    await expect(page).toHaveURL(/\/companies$/);
    const companyName = `PL BS Co ${Date.now()}`;
    const id = await createCompanyAs(page, companyName, u.email);

    // set-up: a financial year around today, the provisional chart and four ledgers (one per class)
    await page.goto(`/companies/${id}/financial-years`);
    await page.getByRole("button", { name: "Create financial year" }).click();
    await expect(page.getByRole("list", { name: "Financial years" }).getByText("open", { exact: true })).toBeVisible();
    await page.goto(`/companies/${id}/accounts`);
    await page.getByRole("button", { name: "Load the starter chart" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Starter chart loaded: 26 groups" })).toBeVisible();
    await addLedger(page, id, "Cash-in-hand", "Cash");
    await addLedger(page, id, "Capital Account", "Owner Capital");
    await addLedger(page, id, "Sales Accounts", "Sales");
    await addLedger(page, id, "Indirect Expenses", "Shop Rent");

    // capital (asset + liability), income and an expense, all dated today
    await postJournal(page, id, "Cash", "Owner Capital", "50000", 1);
    await postJournal(page, id, "Cash", "Sales", "12000", 2);
    await postJournal(page, id, "Shop Rent", "Cash", "4500.50", 3);
    // a DRAFT must not reach either report
    await page.goto(`/companies/${id}/vouchers/new?type=journal`);
    await page.waitForLoadState("networkidle");
    await fillLine(page, 1, "Shop Rent", "Debit", "999999");
    await fillLine(page, 2, "Cash", "Credit", "999999");
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByText("Draft saved. Keep editing it, or post it when it is ready.")).toBeVisible();

    // the reports index offers both new reports and the ageing report (built separately)
    await page.goto(`/companies/${id}/reports`);
    await expect(page.getByRole("link", { name: "Profit and Loss" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Balance Sheet" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Receivables and payables ageing" })).toHaveAttribute(
      "href",
      `/companies/${id}/reports/ageing`,
    );

    // ---- Profit and Loss ----------------------------------------------------------------------------------
    await page.getByRole("link", { name: "Profit and Loss" }).click();
    await expect(page.getByRole("heading", { name: "Profit and Loss", level: 1 })).toBeVisible();
    await expect(page.getByText(/not a statutory Profit and Loss format/).first()).toBeVisible();
    await expect(page.getByText(/Stock appears only through the Inventory/).first()).toBeVisible();
    const summary = page.getByLabel("Profit and Loss summary");
    await expect(summary).toContainText("Total income");
    await expect(summary).toContainText("12,000.00");
    await expect(summary).toContainText("Total expenses");
    await expect(summary).toContainText("4,500.50");
    await expect(summary).toContainText("Net profit");
    await expect(summary).toContainText("7,499.50");

    const pl = page.getByRole("table", { name: /Profit and Loss from/ });
    await expect(pl.getByRole("row", { name: /Ledger: Sales/ })).toContainText("12,000.00");
    await expect(pl.getByRole("row", { name: /Ledger: Shop Rent/ })).toContainText("4,500.50");
    await expect(pl.getByRole("row", { name: /^Total income/ })).toContainText("12,000.00");
    await expect(pl.getByRole("row", { name: /^Total expenses/ })).toContainText("4,500.50");
    await expect(pl.getByRole("row", { name: /^Net profit/ })).toContainText("7,499.50");
    // assets, capital and the draft's 999,999.00 are not part of a Profit and Loss
    await expect(pl.getByText("Cash", { exact: true })).toHaveCount(0);
    await expect(pl.getByText("Owner Capital")).toHaveCount(0);
    await expect(page.getByText("9,99,999.00")).toHaveCount(0);

    // CSV of the same report
    const plHref = await page.getByRole("link", { name: "Export CSV" }).getAttribute("href");
    expect(plHref).toContain("/reports/profit-loss/export?from=");
    const plCsv = await page.request.get(plHref!);
    expect(plCsv.status()).toBe(200);
    expect(plCsv.headers()["content-type"]).toContain("text/csv");
    expect(plCsv.headers()["content-disposition"]).toContain("attachment");
    const plText = await plCsv.text();
    expect(plText.charCodeAt(0)).toBe(0xfeff);
    expect(plText).toContain("Section,Group,Ledger,Amount,Dr/Cr");
    expect(plText).toContain("Income,Sales Accounts,Sales,12000.00,Cr");
    expect(plText).toContain("Expenses,Indirect Expenses,Shop Rent,4500.50,Dr");
    expect(plText).toContain("Total income,,,12000.00,Cr");
    expect(plText).toContain("Total expenses,,,4500.50,Dr");
    expect(plText).toContain("Net profit,,,7499.50,Cr");
    expect(plText).not.toContain("999999");

    // a malformed or reversed period is refused, on screen and in the export
    await page.goto(`/companies/${id}/reports/profit-loss?from=2030-05-01&to=2030-04-01`);
    await expect(page.getByRole("alert").filter({ hasText: /first date not after the last/i })).toBeVisible();
    const badExport = await page.request.get(
      `/companies/${id}/reports/profit-loss/export?from=2030-05-01&to=2030-04-01`,
    );
    expect(badExport.status()).toBe(400);
    // a period without postings is an empty state, not an error
    await page.goto(`/companies/${id}/reports/profit-loss?from=2000-01-01&to=2000-01-31`);
    await expect(page.getByText("No posted income or expense in this period.")).toBeVisible();

    // ---- Balance Sheet ------------------------------------------------------------------------------------
    await page.goto(`/companies/${id}/reports`);
    await page.getByRole("link", { name: "Balance Sheet" }).click();
    await expect(page.getByRole("heading", { name: "Balance Sheet", level: 1 })).toBeVisible();
    await expect(page.getByText(/not a statutory Balance Sheet format/).first()).toBeVisible();
    await expect(page.getByText(/Stock appears only through the Inventory/).first()).toBeVisible();
    await expect(page.getByText("Totals agree")).toBeVisible();
    const bsSummary = page.getByLabel("Balance Sheet summary");
    await expect(bsSummary).toContainText("Total assets");
    await expect(bsSummary).toContainText("57,499.50"); // 50,000 + 12,000 - 4,500.50
    await expect(bsSummary).toContainText("Profit to date");
    await expect(bsSummary).toContainText("7,499.50");

    const bs = page.getByRole("table", { name: /Balance Sheet as at/ });
    await expect(bs.getByRole("row", { name: /Ledger: Cash/ })).toContainText("57,499.50");
    await expect(bs.getByRole("row", { name: /Ledger: Owner Capital/ })).toContainText("50,000.00");
    // year-end is balance forward (owner rule, Q-005): two profit and loss lines; one financial year, so nothing is
    // brought forward and the whole result is the current year's
    await expect(
      bs.getByRole("row", { name: /Profit and loss account brought forward \(previous years\)/ }),
    ).toContainText("0.00");
    await expect(bs.getByRole("row", { name: /Profit and loss account \(current year\)/ })).toContainText("7,499.50");
    await expect(bs.getByRole("row", { name: /^Total assets/ })).toContainText("57,499.50");
    await expect(bs.getByRole("row", { name: /^Total liabilities and capital/ })).toContainText("57,499.50");
    // income and expense ledgers are not on the Balance Sheet
    await expect(bs.getByText("Sales", { exact: true })).toHaveCount(0);
    await expect(bs.getByText("Shop Rent")).toHaveCount(0);

    // CSV of the same report
    const bsHref = await page.getByRole("link", { name: "Export CSV" }).getAttribute("href");
    expect(bsHref).toContain("/reports/balance-sheet/export?asOn=");
    const bsCsv = await page.request.get(bsHref!);
    expect(bsCsv.status()).toBe(200);
    expect(bsCsv.headers()["content-type"]).toContain("text/csv");
    const bsText = await bsCsv.text();
    expect(bsText.charCodeAt(0)).toBe(0xfeff);
    expect(bsText).toContain("Assets,Current Assets / Cash-in-hand,Cash,57499.50,Dr");
    expect(bsText).toContain("Liabilities and capital,Capital Account,Owner Capital,50000.00,Cr");
    expect(bsText).toContain("Liabilities and capital,,Profit and loss account brought forward (previous years),0.00,");
    expect(bsText).toContain("Liabilities and capital,,Profit and loss account (current year),7499.50,Cr");
    expect(bsText).toContain("Total assets,,,57499.50,Dr");
    expect(bsText).toContain("Total liabilities and capital,,,57499.50,Cr");
    expect(bsText).toContain("must be 0.00),,,0.00,");

    // before any posting: nothing, and no complaint; a bad date is refused
    await page.goto(`/companies/${id}/reports/balance-sheet?asOn=2000-01-01`);
    await expect(page.getByText("No posted vouchers up to this date.")).toBeVisible();
    await page.goto(`/companies/${id}/reports/balance-sheet?asOn=2026-02-30`);
    await expect(page.getByRole("alert").filter({ hasText: "Enter a real date between 2000 and 2100." })).toBeVisible();
    const badBs = await page.request.get(`/companies/${id}/reports/balance-sheet/export?asOn=2026-02-30`);
    expect(badBs.status()).toBe(400);

    // drill-down: a ledger on the Balance Sheet opens its statement with the same closing balance
    await page.goto(`/companies/${id}/reports/balance-sheet`);
    await page
      .getByRole("table", { name: /Balance Sheet as at/ })
      .getByRole("link", { name: "Cash" })
      .click();
    await expect(page.getByText(/Closing balance/).first()).toBeVisible();
    await expect(page.getByText("57,499.50 Dr").first()).toBeVisible();

    // the profit and loss line leads to the Profit and Loss over the whole life of the books: the same 7,499.50
    await page.goto(`/companies/${id}/reports/balance-sheet`);
    await page.getByRole("link", { name: "See profit and loss" }).click();
    await expect(page.getByRole("heading", { name: "Profit and Loss", level: 1 })).toBeVisible();
    await expect(page.getByLabel("Profit and Loss summary")).toContainText("7,499.50");

    // print layout and a phone: no sideways scrolling of the page, the print header names the company and the date
    await page.goto(`/companies/${id}/reports/balance-sheet`);
    await page.setViewportSize({ width: 360, height: 800 });
    await noSidewaysScroll(page);
    await page.goto(`/companies/${id}/reports/profit-loss`);
    await noSidewaysScroll(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ media: "print" });
    // in print the sidebar name is hidden; the print-only header carries the company name
    await expect(page.getByText(companyName).filter({ visible: true }).first()).toBeVisible();
    await page.emulateMedia({ media: "screen" });

    // another company is simply not found
    for (const path of ["profit-loss", "balance-sheet", "profit-loss/export?from=2026-04-01&to=2027-03-31"]) {
      const other = await page.goto(`/companies/00000000-0000-4000-8000-00000000a001/reports/${path}`);
      expect(other?.status()).toBe(404);
    }
    expect(problems.filter((p) => !/404|400|Failed to load resource/.test(p))).toEqual([]);
  });
});
