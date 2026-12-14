/**
 * Company policies and the year-end alternative (D-061), end to end, production build, real Auth, real PostgreSQL.
 *   1. Settings > "Accounting policies": one radio group per two-option setting, each option with a plain explanation, a
 *      "Default" badge on the default, "Not verified by a Chartered Accountant" on every other option, no "Not active yet"
 *      badge on any setting (the two GST settings became active in Phase 4, D-065), the retention input with the CA's sentence; a Save per setting with a status
 *      or an alert; a person without `company.update` sees the choices read-only.
 *   2. The year-end treatment "Close to reserves": the plain lock is gone, the year-end page shows the closing journal
 *      preview and a reserves ledger picker, ONE button posts the journal and locks the year, the journal is flagged
 *      "Year-end closing" everywhere and cannot be reversed on its own, the Profit and Loss shows the same profit, the
 *      Balance Sheet carries the profit in the reserves ledger, re-opening reverses the journal, and the treatment is
 *      then locked in Settings.
 * The default treatment (balance forward) is covered by year-end.spec.ts, which is untouched.
 * Written for the lead's browser run; hand-worked figures are in the comments.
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

async function addLedger(page: Page, id: string, group: string, name: string): Promise<void> {
  await page.goto(`/companies/${id}/accounts`);
  await page.getByRole("button", { name: `Add ledger to ${group}` }).click();
  const form = page.getByRole("group", { name: `Add a ledger to ${group}` });
  await form.getByLabel("Ledger name").fill(name);
  await form.getByRole("button", { name: "Create ledger" }).click();
  await expect(page.getByText(`Ledger added: ${name}.`)).toBeVisible();
}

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

async function postJournal(
  page: Page,
  id: string,
  date: string,
  debit: string,
  credit: string,
  amount: string,
): Promise<void> {
  await page.goto(`/companies/${id}/vouchers/new?type=journal`);
  await expect(page.getByRole("heading", { name: "New journal voucher", level: 1 })).toBeVisible();
  await page.waitForLoadState("networkidle");
  await page.getByLabel("Date", { exact: true }).fill(date);
  await fillLine(page, 1, debit, "Debit", amount);
  await fillLine(page, 2, credit, "Credit", amount);
  await expect(page.getByText("Balanced", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Save and post" }).click();
  await expect(page.getByRole("status").filter({ hasText: /Posted as \d+/ })).toBeVisible();
}

async function createYear(page: Page, id: string, label: string, first: string, last: string): Promise<void> {
  await page.goto(`/companies/${id}/financial-years`);
  await page.getByLabel("Label").fill(label);
  await page.getByLabel("First day").fill(first);
  await page.getByLabel("Last day (inclusive)").fill(last);
  await page.getByRole("button", { name: "Create financial year" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Financial year created." })).toBeVisible();
}

async function noSidewaysScroll(page: Page): Promise<void> {
  const { sw, cw } = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
  }));
  expect(sw).toBeLessThanOrEqual(cw);
}

const SETTINGS_PANEL = (page: Page) => page.getByRole("region", { name: "Accounting policies" });

test.describe("company policies: the Settings panel", () => {
  test("an Owner sees every option explained, saves each setting on its own, and the values stick", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const problems = watchForProblems(page);
    const u = await newUser("policies");
    await signInWith(page, u.email, u.password);
    await expect(page).toHaveURL(/\/companies$/);
    const id = await createCompanyAs(page, `Policies Co ${Date.now()}`, u.email);

    await page.goto(`/companies/${id}/settings`);
    await expect(page.getByRole("heading", { name: "Accounting policies", level: 2 })).toBeVisible();
    const panel = SETTINGS_PANEL(page);

    // ---- every setting, both options, with their words ---------------------------------------------------------------
    for (const [group, first, second] of [
      ["Year-end treatment", "Balance forward", "Close to reserves"],
      ["Tax rounding", "Invoice total only", "Each tax line"],
      ["Stock valuation", "Weighted average", "First in, first out (FIFO)"],
      ["Negative stock", "Not allowed", "Allowed"],
      ["GST scope", "Tax invoices only", "Tax invoices plus returns"],
    ] as const) {
      const g = panel.getByRole("group", { name: group });
      await expect(g.getByRole("radio", { name: first, exact: true })).toBeChecked(); // the defaults
      await expect(g.getByRole("radio", { name: second, exact: true })).not.toBeChecked();
      await expect(g.getByText("Default", { exact: true })).toHaveCount(1);
      await expect(g.getByText("Not verified by a Chartered Accountant")).toHaveCount(1);
    }
    await expect(panel.getByText("Default", { exact: true })).toHaveCount(5);
    await expect(panel.getByText("Not verified by a Chartered Accountant")).toHaveCount(5);
    // all five settings are active: the year-end treatment, (since the stock phase, D-064) the two stock settings and
    // (since the GST phase, D-065) the tax rounding and the GST scope, so none says "Not active yet"
    await expect(panel.getByText("Not active yet: takes effect when stock is built")).toHaveCount(0);
    await expect(panel.getByText("Not active yet: takes effect when GST is built")).toHaveCount(0);
    for (const active of ["Year-end treatment", "Tax rounding", "Stock valuation", "Negative stock", "GST scope"]) {
      await expect(panel.getByRole("group", { name: active }).getByText(/Not active yet/)).toHaveCount(0);
    }
    // the retention period and the CA's sentence
    await expect(panel.getByText(/kept for at least 7 years from the date the audit report is issued/)).toBeVisible();
    await expect(panel.getByLabel("Keep records for (years, 7 or more)")).toHaveValue("7");

    // ---- Save is only available once the choice differs from the stored one ----------------------------------------------
    const saveTax = panel.getByRole("button", { name: "Save tax rounding" });
    await expect(saveTax).toBeDisabled();
    await panel.getByRole("radio", { name: "Each tax line", exact: true }).check();
    await expect(saveTax).toBeEnabled();
    await saveTax.click();
    await expect(panel.getByRole("status").filter({ hasText: "Tax rounding saved." })).toBeVisible();
    // the other settings were not touched, and the value survives a reload
    await page.reload();
    const again = SETTINGS_PANEL(page);
    await expect(again.getByRole("radio", { name: "Each tax line", exact: true })).toBeChecked();
    await expect(again.getByRole("radio", { name: "Balance forward", exact: true })).toBeChecked();
    await expect(again.getByRole("radio", { name: "Weighted average", exact: true })).toBeChecked();
    await expect(again.getByRole("button", { name: "Save tax rounding" })).toBeDisabled();
    // and back
    await again.getByRole("radio", { name: "Invoice total only", exact: true }).check();
    await again.getByRole("button", { name: "Save tax rounding" }).click();
    await expect(again.getByRole("status").filter({ hasText: "Tax rounding saved." })).toBeVisible();

    // ---- the retention period: a whole number of years, at least 7 --------------------------------------------------
    const years = again.getByLabel("Keep records for (years, 7 or more)");
    const saveRetention = again.getByRole("button", { name: "Save retention period" });
    await years.fill("3");
    await saveRetention.click();
    await expect(
      again
        .getByRole("alert")
        .filter({ hasText: "Keep records for a whole number of years, at least 7 and at most 100." }),
    ).toBeVisible();
    await years.fill("10");
    await saveRetention.click();
    await expect(again.getByRole("status").filter({ hasText: "Retention period saved." })).toBeVisible();
    await page.reload();
    await expect(SETTINGS_PANEL(page).getByLabel("Keep records for (years, 7 or more)")).toHaveValue("10");

    // a phone does not scroll sideways
    await page.setViewportSize({ width: 360, height: 800 });
    await expect(page.getByRole("heading", { name: "Accounting policies", level: 2 })).toBeVisible();
    await noSidewaysScroll(page);
    expect(problems.filter((p) => !/404|400|Failed to load resource/.test(p))).toEqual([]);
  });

  test("a member without company.update sees the choices read-only, with nothing to press", async ({ page }) => {
    await signInAndWait(page, "carol"); // a Viewer at Patel Hardware
    await page.goto(`/companies/${company("patel").id}/settings`);
    await expect(page.getByRole("heading", { name: "Accounting policies", level: 2 })).toBeVisible();
    const panel = SETTINGS_PANEL(page);
    await expect(panel.getByRole("radio")).toHaveCount(0);
    await expect(panel.getByRole("button")).toHaveCount(0);
    await expect(panel.getByText("Current choice")).toHaveCount(6); // five settings and the retention period
    await expect(panel.getByText("Balance forward").first()).toBeVisible();
    await expect(panel.getByText(/shown read-only/)).toBeVisible();
  });
});

test.describe("year-end: close to reserves", () => {
  test("the closing journal is posted with the lock, flagged and protected; reports reconcile; re-opening reverses it", async ({
    page,
  }) => {
    test.setTimeout(480_000);
    const problems = watchForProblems(page);
    const u = await newUser("closereserves");
    await signInWith(page, u.email, u.password);
    await expect(page).toHaveURL(/\/companies$/);
    const id = await createCompanyAs(page, `Close Reserves Co ${Date.now()}`, u.email);

    // ---- choose the treatment, then set up two years, the provisional chart and four ledgers ----------------------------
    await page.goto(`/companies/${id}/settings`);
    const panel = SETTINGS_PANEL(page);
    await panel.getByRole("radio", { name: "Close to reserves", exact: true }).check();
    await panel.getByRole("button", { name: "Save year-end treatment" }).click();
    await expect(panel.getByRole("status").filter({ hasText: "Year-end treatment saved." })).toBeVisible();

    await createYear(page, id, "2026-27", "2026-04-01", "2027-03-31");
    await createYear(page, id, "2027-28", "2027-04-01", "2028-03-31");
    await page.goto(`/companies/${id}/accounts`);
    await page.getByRole("button", { name: "Load the starter chart" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Starter chart loaded: 26 groups" })).toBeVisible();
    await addLedger(page, id, "Cash-in-hand", "Cash");
    await addLedger(page, id, "Capital Account", "Owner Capital");
    await addLedger(page, id, "Capital Account", "General Reserves");
    await addLedger(page, id, "Sales Accounts", "Sales");
    await addLedger(page, id, "Indirect Expenses", "Shop Rent");
    // capital 50,000, sales 12,000, rent 4,500.50 -> cash 57,499.50 Dr, profit 7,499.50
    await postJournal(page, id, "2026-04-01", "Cash", "Owner Capital", "50000");
    await postJournal(page, id, "2026-06-10", "Cash", "Sales", "12000");
    await postJournal(page, id, "2026-07-05", "Shop Rent", "Cash", "4500.50");

    // ---- the Financial years page: no plain lock any more -------------------------------------------------------------
    await page.goto(`/companies/${id}/financial-years`);
    await expect(page.getByText(/closes each year to reserves/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Lock 2026-27" })).toHaveCount(0);
    await page.getByRole("link", { name: "Year-end for 2026-27" }).click();

    // ---- the year-end page: checklist, closing journal preview, picker, the one button ---------------------------------
    await expect(page.getByRole("heading", { name: "Year-end for 2026-27", level: 1 })).toBeVisible();
    await expect(page.getByText("This company closes each year to reserves.")).toBeVisible();
    await expect(page.getByText("Balances carry forward automatically; no closing entry is posted.")).toHaveCount(0);
    await expect(page.getByText("Needs attention")).toHaveCount(0);
    const preview = page.getByRole("table", { name: "Closing journal preview for 2026-27" });
    // each income and expense ledger's net and the line that brings it to zero
    const salesRow = preview.getByRole("row").filter({ hasText: "Sales" });
    await expect(salesRow).toContainText("12,000.00 Cr");
    await expect(salesRow).toContainText("12,000.00");
    const rentRow = preview.getByRole("row").filter({ hasText: "Shop Rent" });
    await expect(rentRow).toContainText("4,500.50 Dr");
    // and the profit goes to the reserves ledger as a credit: 12,000 - 4,500.50 = 7,499.50
    const reservesRow = preview
      .getByRole("row")
      .filter({ hasText: "Reserves ledger (chosen below): profit of the year" });
    await expect(reservesRow).toContainText("7,499.50");

    const picker = page.getByRole("combobox", { name: "Reserves ledger" });
    const close = page.getByRole("button", { name: "Post closing journal and lock this year" });
    // the default is the ledger named like "Reserves"; with none chosen the button is off
    await expect(picker.locator("option:checked")).toContainText("General Reserves");
    await expect(close).toBeEnabled();
    await picker.selectOption("");
    await expect(close).toBeDisabled();
    const options = await picker.locator("option").allTextContents();
    const reserves = options.find((o) => o.startsWith("General Reserves"))!;
    expect(options.some((o) => o.startsWith("Cash"))).toBe(false); // an asset ledger is never offered
    expect(options.some((o) => o.startsWith("Sales"))).toBe(false);
    await picker.selectOption({ label: reserves });
    await expect(close).toBeEnabled();
    await close.click();
    await expect(
      page.getByRole("status").filter({ hasText: "Closing journal posted and financial year locked." }),
    ).toBeVisible();
    await expect(page.getByText(/This year is locked/)).toBeVisible();
    await expect(close).toHaveCount(0);

    // ---- the journal: dated the last day, flagged, no reverse or replace of its own --------------------------------------
    await page.goto(`/companies/${id}/financial-years`);
    await page.getByRole("link", { name: "Year-end for 2026-27" }).click();
    await page.getByRole("link", { name: /^Closing journal/ }).click();
    await expect(page.getByText("Year-end closing", { exact: true }).first()).toBeVisible();
    await expect(page.getByText(/31 Mar 2027|2027-03-31/).first()).toBeVisible();
    await expect(page.getByText(/This is a year-end closing journal/)).toBeVisible();
    await expect(page.getByRole("link", { name: "Reverse" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Reverse this voucher|Create replacement/ })).toHaveCount(0);

    // ---- reports (R1 to R6) -----------------------------------------------------------------------------------------------
    // R5: the Day Book shows the closing voucher with its badge
    await page.goto(`/companies/${id}/reports/day-book?from=2026-04-01&to=2027-03-31`);
    await expect(page.getByText("Year-end closing", { exact: true })).toHaveCount(1);
    // R1: the Profit and Loss of the year shows the same profit (the closing lines are not counted)
    await page.goto(`/companies/${id}/reports/profit-loss?from=2026-04-01&to=2027-03-31`);
    const pl = page.getByRole("table", { name: /Profit and Loss from/ });
    await expect(pl.getByRole("row", { name: /^Net profit/ })).toContainText("7,499.50");
    await expect(pl.getByRole("row", { name: /^Total income/ })).toContainText("12,000.00");
    await expect(pl.getByRole("row", { name: /^Total expenses/ })).toContainText("4,500.50");
    // R2: the Balance Sheet balances; the profit is in the reserves ledger, not counted a second time
    await page.goto(`/companies/${id}/reports/balance-sheet?asOn=2027-03-31`);
    await expect(page.getByText("Totals agree")).toBeVisible();
    const bs = page.getByRole("table", { name: /Balance Sheet as at/ });
    await expect(bs.getByRole("row", { name: /Ledger: General Reserves/ })).toContainText("7,499.50");
    await expect(bs.getByRole("row", { name: /Profit and loss account \(current year\)/ })).toContainText("0.00");
    await expect(bs.getByRole("row", { name: /^Total assets/ })).toContainText("57,499.50");
    await expect(bs.getByRole("row", { name: /^Total liabilities and capital/ })).toContainText("57,499.50");
    // R3, R4, R6: next year's Trial Balance agrees, opens the reserves ledger with the profit and brings nothing forward
    await page.goto(`/companies/${id}/reports/trial-balance?from=2027-04-01&to=2028-03-31`);
    await expect(page.getByText("Totals agree")).toBeVisible();
    const tb = page.getByRole("table", { name: /Trial Balance from/ });
    await expect(tb.getByRole("row").filter({ hasText: "Ledger: General Reserves" })).toContainText("7,499.50 Cr");
    await expect(tb.getByRole("row").filter({ hasText: "Ledger: Cash" })).toContainText("57,499.50 Dr");
    await expect(tb.getByText("Profit and loss account brought forward (previous years)")).toHaveCount(0);
    await expect(tb.getByRole("row").filter({ hasText: "Ledger: Sales" })).toHaveCount(0); // opens at zero, no activity

    // ---- the treatment can no longer be changed: it is explained, not just disabled -------------------------------------
    await page.goto(`/companies/${id}/settings`);
    const locked = SETTINGS_PANEL(page).getByRole("group", { name: "Year-end treatment" });
    await expect(locked.getByRole("radio", { name: "Balance forward", exact: true })).toBeDisabled();
    await expect(locked.getByRole("radio", { name: "Close to reserves", exact: true })).toBeDisabled();
    await expect(page.getByText(/cannot be changed (any more )?because/).first()).toBeVisible();
    await expect(SETTINGS_PANEL(page).getByRole("button", { name: "Save year-end treatment" })).toHaveCount(0);
    // the other settings are still changeable
    await expect(
      SETTINGS_PANEL(page).getByRole("radio", { name: "First in, first out (FIFO)", exact: true }),
    ).toBeEnabled();
    await expect(SETTINGS_PANEL(page).getByRole("radio", { name: "Allowed", exact: true })).toBeEnabled();

    // ---- re-open: a written reason, and the closing journal is reversed in the same step ---------------------------------
    await page.goto(`/companies/${id}/financial-years`);
    await expect(page.getByText(/Re-opening also reverses this year's closing journal/)).toBeVisible();
    await page
      .getByLabel("Reason for re-opening 2026-27 (required)")
      .fill("Re-opened to correct a posting before closing again");
    await page.getByRole("button", { name: "Re-open 2026-27" }).click();
    // the form disappears with the lock, so the outcome is read from the page, not from the form's own message
    await expect(page.getByRole("button", { name: "Re-open 2026-27" })).toHaveCount(0);
    // the year is open again: the profit is a profit line once more, the reserves ledger is back to zero
    await page.goto(`/companies/${id}/reports/balance-sheet?asOn=2027-03-31`);
    await expect(page.getByText("Totals agree")).toBeVisible();
    const bsAfter = page.getByRole("table", { name: /Balance Sheet as at/ });
    await expect(bsAfter.getByRole("row", { name: /Profit and loss account \(current year\)/ })).toContainText(
      "7,499.50",
    );
    await expect(bsAfter.getByRole("row", { name: /^Total assets/ })).toContainText("57,499.50");
    // the original and its reversal are both kept and both flagged
    await page.goto(`/companies/${id}/reports/day-book?from=2026-04-01&to=2027-03-31`);
    await expect(page.getByText("Year-end closing", { exact: true })).toHaveCount(2);
    // the year-end page offers the closing journal again
    await page.goto(`/companies/${id}/financial-years`);
    await page.getByRole("link", { name: "Year-end for 2026-27" }).click();
    await expect(page.getByRole("button", { name: "Post closing journal and lock this year" })).toBeEnabled();
    expect(problems.filter((p) => !/404|400|Failed to load resource/.test(p))).toEqual([]);
  });
});
