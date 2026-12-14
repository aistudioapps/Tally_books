/**
 * Items and perpetual stock end to end (Phase 3b, D-064), production build, real Auth, real PostgreSQL: a new company gets a
 * financial year, the PROVISIONAL starter chart, a Sales ledger and two parties; it creates items, chooses its three stock
 * ledgers, enters opening stock by an adjustment, buys and sells an item on a bill and an invoice (the sale posts its cost
 * of goods sold in the SAME voucher, kept off the printed invoice), reads the item's stock ledger and the stock summary
 * (which agrees with the Inventory ledger to the paisa), is refused a sale above the stock on hand, and finds both stock
 * policies locked once stock exists. A Viewer reads and changes nothing; another company's stock is a 404.
 * The valuation rules are PROVISIONAL and not verified by a Chartered Accountant: these tests check the engine's guarantees
 * with the default method (weighted average): buy 10 at 100, buy 10 at 120, sell 15 costs 1,650.00.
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

async function addLedger(page: Page, id: string, group: string, name: string): Promise<void> {
  await page.goto(`/companies/${id}/accounts`);
  await page.getByRole("button", { name: `Add ledger to ${group}` }).click();
  const form = page.getByRole("group", { name: `Add a ledger to ${group}` });
  await form.getByLabel("Ledger name").fill(name);
  await form.getByRole("button", { name: "Create ledger" }).click();
  await expect(page.getByText(`Ledger added: ${name}.`)).toBeVisible();
}

/** Add one item on the Items page (the form opens under the "Add an item" button). */
async function addItem(
  page: Page,
  id: string,
  item: { name: string; code?: string; unit: string; saleRate?: string; purchaseRate?: string },
): Promise<void> {
  await page.goto(`/companies/${id}/items`);
  await page.waitForLoadState("networkidle");
  await page.getByRole("button", { name: "Add an item" }).click();
  const form = page.getByRole("group", { name: "Add an item" });
  await form.getByLabel("Name", { exact: true }).fill(item.name);
  await form.getByLabel("Code (optional)").fill(item.code ?? "");
  await form.getByLabel("Unit", { exact: true }).fill(item.unit);
  await form.getByLabel("Default sale rate (₹, optional)").fill(item.saleRate ?? "");
  await form.getByLabel("Default purchase rate (₹, optional)").fill(item.purchaseRate ?? "");
  await form.getByRole("button", { name: "Save item" }).click();
}

/** Pick a party in the header's party picker by typing and pressing Enter. */
async function pickParty(page: Page, label: "Customer" | "Supplier", search: string): Promise<void> {
  const picker = page.getByRole("combobox", { name: label });
  await picker.click();
  await picker.fill(search);
  await picker.press("Enter");
}

/** Choose an item on invoice line `n` by typing and pressing Enter (the description and the default rate fill in). */
async function pickItem(page: Page, n: number, search: string): Promise<void> {
  const picker = page.getByRole("combobox", { name: `Item for line ${n} (optional)` });
  await picker.click();
  await picker.fill(search);
  await picker.press("Enter");
}

async function pickLedger(page: Page, n: number, search: string): Promise<void> {
  const picker = page.getByRole("combobox", { name: `Ledger for line ${n}` });
  await picker.click();
  await picker.fill(search);
  await picker.press("Enter");
}

test.describe("items and stock", () => {
  test("items, the stock ledgers, opening stock, a purchase and a sale, the item's stock ledger, a stock summary that agrees with the books, and a refused sale", async ({
    page,
  }) => {
    test.setTimeout(480_000);
    const problems = watchForProblems(page);
    const u = await newUser("stock");
    await signInWith(page, u.email, u.password);
    await expect(page).toHaveURL(/\/companies$/);
    const id = await createCompanyAs(page, `Stock Co ${Date.now()}`, u.email);

    // set-up: a financial year around today, the provisional chart, a Sales ledger, a customer and a supplier
    await page.goto(`/companies/${id}/financial-years`);
    await page.getByRole("button", { name: "Create financial year" }).click();
    await expect(page.getByRole("list", { name: "Financial years" }).getByText("open", { exact: true })).toBeVisible();
    await page.goto(`/companies/${id}/accounts`);
    await page.getByRole("button", { name: "Load the starter chart" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Starter chart loaded: 26 groups" })).toBeVisible();
    await addLedger(page, id, "Sales Accounts", "Sales");
    await page.goto(`/companies/${id}/parties`);
    await page.getByRole("button", { name: "Add party", exact: true }).click();
    const addParty = page.getByRole("group", { name: "Add a party" });
    await addParty.getByLabel("Name").fill("Mehta & Sons");
    await addParty.getByRole("button", { name: "Save party" }).click();
    const parties = page.getByRole("table", { name: "Parties" });
    await expect(parties.getByText("Mehta & Sons")).toBeVisible();
    await addParty.getByRole("radio", { name: "Supplier" }).check();
    await addParty.getByLabel("Name").fill("Rathi Wholesale");
    await addParty.getByRole("button", { name: "Save party" }).click();
    await expect(parties.getByText("Rathi Wholesale")).toBeVisible();

    // the sidebar offers Items and Stock; the Items page starts empty with a next step
    await page.goto(`/companies/${id}/items`);
    await expect(page.getByRole("heading", { name: "Items", level: 1 })).toBeVisible();
    const sections = page.getByRole("navigation", { name: "Company sections" });
    await expect(sections.getByRole("link", { name: "Items", exact: true })).toBeVisible();
    await expect(sections.getByRole("link", { name: "Stock", exact: true })).toBeVisible();
    await expect(page.getByText("No items yet")).toBeVisible();

    // items: a name is unique ignoring capitals (a fixed message with a hint), a rate has at most two decimals
    await addItem(page, id, { name: "Steel rod", code: "SR-10", unit: "kg", saleRate: "130", purchaseRate: "100" });
    await expect(page.getByRole("status").filter({ hasText: "Item added: Steel rod." })).toBeVisible();
    await addItem(page, id, { name: "steel ROD", unit: "kg" });
    await expect(page.getByRole("alert").filter({ hasText: "Use a name or code that is not taken yet" })).toBeVisible();
    await addItem(page, id, { name: "Washer", unit: "pcs", saleRate: "1.234" });
    await expect(page.getByRole("alert").filter({ hasText: /rate/i })).toBeVisible();
    await addItem(page, id, { name: "Bolt", unit: "pcs" });
    await expect(page.getByRole("status").filter({ hasText: "Item added: Bolt." })).toBeVisible();
    await page.goto(`/companies/${id}/items`);
    await expect(page.getByRole("link", { name: "Steel rod" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Bolt" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Washer" })).toHaveCount(0);
    await page.getByRole("searchbox", { name: /search/i }).fill("steel");
    await page.getByRole("searchbox", { name: /search/i }).press("Enter");
    await expect(page.getByRole("link", { name: "Bolt" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Steel rod" })).toBeVisible();

    // nothing can be bought or sold, or adjusted, before the three stock ledgers are chosen
    await page.goto(`/companies/${id}/stock/settings`);
    await expect(page.getByRole("heading", { name: "Stock settings", level: 1 })).toBeVisible();
    await expect(page.getByTestId("stock-ledgers-current")).toContainText("Not chosen");
    const create = page.getByRole("form", { name: "Create the stock ledgers" });
    const groupValue = async (label: string, name: RegExp): Promise<string> =>
      (await create.getByLabel(label).locator("option").filter({ hasText: name }).first().getAttribute("value"))!;
    await create
      .getByLabel('Group for "Inventory"')
      .selectOption(await groupValue('Group for "Inventory"', /^Current Assets \/ Stock-in-hand$/));
    await create
      .getByLabel('Group for "Cost of Goods Sold"')
      .selectOption(await groupValue('Group for "Cost of Goods Sold"', /^Direct Expenses$/));
    await create
      .getByLabel('Group for "Stock Adjustments"')
      .selectOption(await groupValue('Group for "Stock Adjustments"', /^Indirect Expenses$/));
    await create.getByRole("button", { name: "Create the three ledgers" }).click();
    await expect(
      page.getByRole("status").filter({ hasText: "The three stock ledgers were created and chosen" }),
    ).toBeVisible();
    await page.goto(`/companies/${id}/stock/settings`);
    await expect(page.getByTestId("stock-ledgers-current")).toContainText("Inventory");
    await expect(page.getByTestId("stock-ledgers-current")).toContainText("Cost of Goods Sold");

    // opening stock: stock brought IN carries its TOTAL value; the adjustment gets a number and posts to Inventory
    await page.goto(`/companies/${id}/stock`);
    await expect(page.getByRole("heading", { name: "Stock", level: 1 })).toBeVisible();
    await expect(page.getByText("No stock yet")).toBeVisible();
    await page.goto(`/companies/${id}/stock/adjustments/new`);
    await expect(page.getByRole("heading", { name: "New stock adjustment", level: 1 })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await page.getByLabel("Item for line 1", { exact: true }).selectOption({ label: "Steel rod (SR-10)" });
    await expect(page.getByTestId("adjustment-on-hand-1")).toContainText("On hand now: 0 kg");
    await page.getByLabel(/^Quantity.* for line 1$/).fill("10");
    await page.getByLabel("Total value (₹) for line 1").fill("1000");
    await page.getByLabel("Reason for line 1 (optional)").fill("Opening stock");
    await page.getByLabel("Item for line 2", { exact: true }).selectOption({ label: "Bolt" });
    await page.getByLabel(/^Quantity.* for line 2$/).fill("100");
    await page.getByLabel("Total value (₹) for line 2").fill("250");
    // a line that is not exact is refused INLINE before anything is sent
    await page.getByLabel(/^Quantity.* for line 2$/).fill("1.2345");
    await page.getByRole("button", { name: "Save and post" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "at most three decimals" })).toBeVisible();
    await page.getByLabel(/^Quantity.* for line 2$/).fill("100");
    await page.getByRole("button", { name: "Save and post" }).click();
    await expect(page).toHaveURL(new RegExp(`/stock/adjustments/${UUID}\\?notice=posted`));
    await expect(page.getByRole("status").filter({ hasText: "Posted as 1" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Stock adjustment 1", level: 1 })).toBeVisible();
    const adjustmentPostings = page.getByRole("region", { name: "Postings in your books" });
    await expect(adjustmentPostings.getByRole("row").filter({ hasText: "Inventory" })).toContainText("1,250.00");
    await expect(adjustmentPostings.getByRole("row").filter({ hasText: "Stock Adjustments" })).toContainText(
      "1,250.00",
    );
    // a posted adjustment has no edit controls: the way to correct it is to reverse it
    await expect(page.getByRole("button", { name: /Save draft|Discard draft|Save and post/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Reverse/ }).first()).toBeVisible();

    // a purchase bill of an item: no ledger to choose (it posts to Inventory); 10 more at 120.00 = 1,200.00
    await page.goto(`/companies/${id}/invoices/new?kind=purchase`);
    await expect(page.getByRole("heading", { name: "New purchase bill", level: 1 })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await pickParty(page, "Supplier", "Rathi");
    await pickItem(page, 1, "Steel");
    await expect(page.getByLabel("Description for line 1", { exact: true })).toHaveValue("Steel rod");
    await expect(page.getByLabel("Rate for line 1", { exact: true })).toHaveValue("100.00"); // the item's default purchase rate
    await expect(page.getByTestId("line-inventory-1")).toContainText("Inventory (set automatically)");
    await page.getByLabel("Quantity for line 1", { exact: true }).fill("10");
    await page.getByLabel("Rate for line 1", { exact: true }).fill("120");
    await expect(page.getByTestId("invoice-total")).toHaveText("₹1,200.00");
    await page.getByRole("button", { name: "Save and post" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Posted as 1" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Bill 1", level: 1 })).toBeVisible();
    await expect(
      page.getByRole("region", { name: "Generated postings" }).getByRole("row").filter({ hasText: "Inventory" }),
    ).toContainText("1,200.00");

    // a sales invoice of the item: 15 of the 20 on hand; weighted average = (1,000 + 1,200) / 20 = 110.00 a kg, so the cost is 1,650.00
    await page.goto(`/companies/${id}/invoices/new?kind=sales`);
    await expect(page.getByRole("heading", { name: "New sales invoice", level: 1 })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await pickParty(page, "Customer", "Mehta");
    await pickItem(page, 1, "Steel");
    await expect(page.getByTestId("line-on-hand-1")).toContainText("On hand: 20 kg");
    await expect(page.getByLabel("Rate for line 1", { exact: true })).toHaveValue("130.00"); // the item's default sale rate
    await page.getByLabel("Quantity for line 1", { exact: true }).fill("15");
    await pickLedger(page, 1, "Sales");
    await expect(page.getByTestId("invoice-total")).toHaveText("₹1,950.00");
    await page.getByRole("button", { name: "Save and post" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Posted as 1" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Invoice 1", level: 1 })).toBeVisible();
    await expect(page.getByTestId("doc-total")).toHaveText("₹1,950.00");
    const salePostings = page.getByRole("region", { name: "Generated postings" });
    await expect(salePostings.getByRole("row").filter({ hasText: "Cost of Goods Sold" })).toContainText("1,650.00");
    await expect(salePostings.getByRole("row").filter({ hasText: "Cost of Goods Sold" })).toContainText(
      "System: stock cost",
    );
    await expect(salePostings.getByRole("row").filter({ hasText: "Inventory" })).toContainText("1,650.00");
    await expect(page.getByTestId("stock-cost-note")).toBeVisible();
    const saleUrl = page.url().split("?")[0]!;

    // the printed invoice is the customer's document: the cost lines are not on it
    await page.getByRole("link", { name: "Print", exact: true }).first().click();
    await expect(page).toHaveURL(/\/print$/);
    await expect(page.getByTestId("print-total")).toHaveText("₹1,950.00");
    await expect(page.locator("main")).not.toContainText("Cost of Goods Sold");
    await expect(page.locator("main")).not.toContainText("System: stock cost");

    // the item: 5 kg left, worth 550.00 (110.00 a kg); its stock ledger lists every movement in posting order
    await page.goto(`/companies/${id}/items`);
    await page.getByRole("link", { name: "Steel rod" }).click();
    await expect(page.getByTestId("item-on-hand")).toHaveText("5 kg");
    await expect(page.getByTestId("item-average-cost")).toHaveText("₹110.00");
    await expect(page.getByTestId("item-stock-value")).toHaveText("₹550.00");
    const ledger = page.getByLabel("Stock ledger", { exact: true });
    await expect(ledger.getByRole("row").filter({ hasText: "Adjustment" })).toContainText("1,000.00");
    await expect(ledger.getByRole("row").filter({ hasText: "Purchase" })).toContainText("1,200.00");
    await expect(ledger.getByRole("row").filter({ hasText: "Sale" })).toContainText("1,650.00");
    await expect(ledger.getByRole("row").filter({ hasText: "Sale" })).toContainText("550.00"); // value on hand after the sale
    await expect(ledger.getByRole("row")).toHaveCount(5); // header + opening + three movements
    const itemCsv = await page.request.get(page.url().split("?")[0]! + "/export");
    expect(itemCsv.status()).toBe(200);
    expect(itemCsv.headers()["content-type"]).toContain("text/csv");
    const itemCsvText = await itemCsv.text();
    expect(itemCsvText.charCodeAt(0)).toBe(0xfeff);
    expect(itemCsvText).toContain("Sale");
    expect(itemCsvText).toContain("1650.00");

    // the stock summary: 5 kg of rods worth 550.00 and 100 bolts worth 250.00; the total equals the Inventory ledger
    await page.goto(`/companies/${id}/stock`);
    await expect(page.getByTestId("stock-total-value")).toHaveText("₹800.00");
    await expect(page.getByTestId("stock-ledger-balance")).toHaveText("₹800.00");
    await expect(page.getByTestId("stock-reconciliation")).toContainText("Yes");
    await expect(page.getByTestId("stock-difference")).toContainText("₹0.00");
    const summary = page.getByLabel("Stock summary", { exact: true });
    await expect(summary.getByRole("row").filter({ hasText: "Steel rod" })).toContainText("550.00");
    await expect(summary.getByRole("row").filter({ hasText: "Bolt" })).toContainText("250.00");
    const stockCsv = await page.request.get(`/companies/${id}/stock/export`);
    expect(stockCsv.status()).toBe(200);
    expect(await stockCsv.text()).toContain("Total stock value");
    expect((await page.request.get(`/companies/${id}/stock/export?asOn=nonsense`)).status()).toBe(404); // not a real date: the same 404

    // the Trial Balance balances with the stock postings in it
    await page.goto(`/companies/${id}/reports/trial-balance`);
    await expect(page.getByText("Totals agree")).toBeVisible();
    const tb = page.getByRole("table", { name: /Trial Balance from/ });
    await expect(
      tb.getByRole("row").filter({ hasText: "Inventory" }).filter({ hasText: "800.00 Dr" }).first(),
    ).toBeVisible();
    await expect(
      tb.getByRole("row").filter({ hasText: "Cost of Goods Sold" }).filter({ hasText: "1,650.00 Dr" }).first(),
    ).toBeVisible();

    // negative stock is NOT allowed (the default): a sale of 6 kg with 5 on hand is refused, and the form keeps what was typed
    await page.goto(`/companies/${id}/invoices/new?kind=sales`);
    await page.waitForLoadState("networkidle");
    await pickParty(page, "Customer", "Mehta");
    await pickItem(page, 1, "Steel");
    await page.getByLabel("Quantity for line 1", { exact: true }).fill("6");
    await pickLedger(page, 1, "Sales");
    await expect(page.getByTestId("line-on-hand-1")).toContainText("The quantity is more than what is on hand");
    await page.getByRole("button", { name: "Save and post" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "There is not enough stock" })).toBeVisible();
    await expect(page.getByLabel("Quantity for line 1", { exact: true })).toHaveValue("6");
    await page.goto(`/companies/${id}/items`);
    await page.getByRole("link", { name: "Steel rod" }).click();
    await expect(page.getByTestId("item-on-hand")).toHaveText("5 kg"); // nothing changed

    // reverse the sale: the stock returns at the ORIGINAL cost (550.00 again becomes 2,200.00 for 20 kg), never re-valued
    await page.goto(saleUrl);
    await page.getByLabel("Reason for reversal").fill("Quantity was keyed wrongly");
    await page.getByRole("button", { name: "Reverse this invoice" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Invoice reversed" })).toBeVisible();
    await page.goto(`/companies/${id}/stock`);
    await expect(page.getByTestId("stock-total-value")).toHaveText("₹2,450.00"); // 2,200.00 of rods + 250.00 of bolts
    await expect(page.getByTestId("stock-ledger-balance")).toHaveText("₹2,450.00");
    await expect(page.getByTestId("stock-reconciliation")).toContainText("Yes");

    // both stock policies are now locked (posted stock exists), and the page says why
    await page.goto(`/companies/${id}/settings`);
    const panel = page.getByRole("region", { name: "Accounting policies" });
    await expect(panel.getByText(/because stock has been posted/)).toHaveCount(2); // one under each stock setting
    for (const group of ["Stock valuation", "Negative stock"]) {
      await expect(panel.getByRole("group", { name: group }).getByRole("radio").first()).toBeDisabled();
    }
    await expect(panel.getByRole("button", { name: /Save stock valuation|Save negative stock/ })).toHaveCount(0);

    // the Go To palette finds the stock pages
    await page.goto(`/companies/${id}`);
    await page.keyboard.press("Control+K");
    const palette = page.getByRole("dialog", { name: "Go to" });
    await expect(palette).toBeVisible();
    await palette.getByRole("combobox", { name: "Search destinations" }).fill("stock adj");
    await expect(palette.getByRole("option", { name: /New stock adjustment/ })).toBeVisible();
    await expect(palette.getByRole("option", { name: /Stock adjustments/ }).first()).toBeVisible();
    await page.keyboard.press("Escape");

    expect(problems.filter((p) => !/404|400|Failed to load resource/.test(p))).toEqual([]);
  });

  test("a Viewer reads items and stock without any action, and another company's items and stock are not found", async ({
    page,
  }) => {
    await signInAndWait(page, "carol");
    const patel = company("patel").id;
    await page.goto(`/companies/${patel}/items`);
    await expect(page.getByRole("heading", { name: "Items", level: 1 })).toBeVisible();
    await expect(page.getByRole("button", { name: "Add an item" })).toHaveCount(0);
    await page.goto(`/companies/${patel}/stock`);
    await expect(page.getByRole("heading", { name: "Stock", level: 1 })).toBeVisible();
    await expect(page.getByRole("link", { name: /Enter your opening stock/ })).toHaveCount(0);
    await page.goto(`/companies/${patel}/stock/adjustments`);
    await expect(page.getByRole("heading", { name: "Stock adjustments", level: 1 })).toBeVisible();
    await expect(page.getByRole("link", { name: /New (stock )?adjustment/ })).toHaveCount(0);
    const refusedForm = await page.goto(`/companies/${patel}/stock/adjustments/new`);
    expect(refusedForm?.status()).toBe(404);
    await page.goto(`/companies/${patel}/stock/settings`);
    await expect(page.getByRole("heading", { name: "Stock settings", level: 1 })).toBeVisible();
    await expect(page.getByRole("button", { name: /Use these ledgers|Create the three ledgers/ })).toHaveCount(0);
    await expect(
      page.getByText("Only a member who may edit the company can choose or create the stock ledgers."),
    ).toBeVisible();
    const sharma = company("sharma").id;
    for (const path of ["items", "stock", "stock/adjustments", "stock/settings", "stock/adjustments/new"]) {
      const other = await page.goto(`/companies/${sharma}/${path}`);
      expect(other?.status(), path).toBe(404);
    }
    for (const path of ["items/export", "stock/export"]) {
      expect((await page.request.get(`/companies/${sharma}/${path}`)).status(), path).toBe(404);
    }
    // an id that is not a real item or adjustment is the same 404
    const fake = await page.goto(`/companies/${patel}/items/00000000-0000-4000-8000-000000000000`);
    expect(fake?.status()).toBe(404);
    const fakeAdjustment = await page.goto(
      `/companies/${patel}/stock/adjustments/00000000-0000-4000-8000-000000000000`,
    );
    expect(fakeAdjustment?.status()).toBe(404);
  });
});
