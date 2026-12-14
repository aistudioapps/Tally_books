/**
 * Quotations, sales orders and purchase orders end to end (Phase 3c), production build, real Auth, real PostgreSQL. WRITTEN BUT
 * NOT RUN by the workstream that wrote it: the lead runs the browser suite. No accounting or tax rule is exercised: these
 * documents never post, never change stock and never reach a report; the test checks the structural guarantees (the right
 * words on every screen, exact amounts shown, numbers given at issue, an issued document that cannot be edited, a revision that
 * supersedes, a cancellation that needs a reason, a conversion that only makes a DRAFT invoice or bill) and permissions.
 *
 * One new company: a financial year, the starter chart, a Sales and a Purchases ledger, a customer and a supplier. The sidebar
 * and the palette offer the three sections. A quotation: the frame sentence, no ledger on a line, live exact totals, an inline
 * refusal of a line that is not exact to the paisa, "Save and issue" (QT-1), the printable page, no edit control once issued,
 * a revision (QT-2) that supersedes QT-1, acceptance, conversion to a sales invoice DRAFT (once). A sales order is confirmed;
 * another is cancelled only with a reason. A purchase order becomes a purchase bill draft. A Viewer reads and changes nothing;
 * another company is a 404.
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

const FRAME = {
  quotation: "A quotation is not a tax invoice and does not change your books.",
  "sales-order": "A sales order is not a tax invoice and does not change your books.",
  "purchase-order": "A purchase order is not a tax invoice and does not change your books.",
} as const;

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

/** Fill line `n` of a document: description, quantity and rate (a document line has no ledger). */
async function fillLine(page: Page, n: number, description: string, quantity: string, rate: string): Promise<void> {
  await page.getByLabel(`Description for line ${n}`, { exact: true }).fill(description);
  await page.getByLabel(`Quantity for line ${n}`, { exact: true }).fill(quantity);
  await page.getByLabel(`Rate for line ${n}`, { exact: true }).fill(rate);
}

/** Open a "new" form of a section, with the hydration settled before anything is typed. */
async function openNew(page: Page, id: string, section: string, heading: string): Promise<void> {
  await page.goto(`/companies/${id}/${section}/new`);
  await expect(page.getByRole("heading", { name: heading, level: 1 })).toBeVisible();
  await page.waitForLoadState("networkidle");
}

/** Save and issue the open form; resolves on the new document's own page with the "Issued as ..." notice. */
async function saveAndIssue(page: Page, section: string, number: string): Promise<void> {
  await page.getByRole("button", { name: "Save and issue" }).click();
  await expect(page).toHaveURL(new RegExp(`/${section}/${UUID}\\?notice=issued`));
  await expect(page.getByRole("status").filter({ hasText: `Issued as ${number}.` })).toBeVisible();
}

test.describe("Quotations and orders", () => {
  test("a quotation is issued, printed, revised, accepted and converted to a draft invoice; an order is confirmed or cancelled with a reason; a purchase order becomes a bill draft; nothing is posted", async ({
    page,
  }) => {
    test.setTimeout(600_000);
    const problems = watchForProblems(page);
    const u = await newUser("docs");
    await signInWith(page, u.email, u.password);
    await expect(page).toHaveURL(/\/companies$/);
    const id = await createCompanyAs(page, `Docs Co ${Date.now()}`, u.email);

    // ---- set-up: a financial year around today, the starter chart, Sales and Purchases ledgers, a customer and a supplier ----
    await page.goto(`/companies/${id}/financial-years`);
    await page.getByRole("button", { name: "Create financial year" }).click();
    await expect(page.getByRole("list", { name: "Financial years" }).getByText("open", { exact: true })).toBeVisible();
    await page.goto(`/companies/${id}/accounts`);
    await page.getByRole("button", { name: "Load the starter chart" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Starter chart loaded: 26 groups" })).toBeVisible();
    await addLedger(page, id, "Sales Accounts", "Sales");
    await addLedger(page, id, "Purchase Accounts", "Purchases");
    await page.goto(`/companies/${id}/parties`);
    await page.getByRole("button", { name: "Add party", exact: true }).click();
    const addParty = page.getByRole("group", { name: "Add a party" });
    const parties = page.getByRole("table", { name: "Parties" });
    await addParty.getByLabel("Name").fill("Mehta & Sons");
    await addParty.getByRole("button", { name: "Save party" }).click();
    await expect(parties.getByText("Mehta & Sons")).toBeVisible();
    await addParty.getByRole("radio", { name: "Supplier" }).check();
    await addParty.getByLabel("Name").fill("Rathi Wholesale");
    await addParty.getByRole("button", { name: "Save party" }).click();
    await expect(parties.getByText("Rathi Wholesale")).toBeVisible();

    // ---- the sidebar offers the three sections; each list starts empty and says what it is ----------------------------------
    await page.goto(`/companies/${id}`);
    const sections = page.getByRole("navigation", { name: "Company sections" });
    for (const name of ["Quotations", "Sales orders", "Purchase orders"]) {
      await expect(sections.getByRole("link", { name, exact: true })).toBeVisible();
    }
    await sections.getByRole("link", { name: "Quotations", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/companies/${id}/quotations$`));
    await expect(page.getByRole("heading", { name: "Quotations", level: 1 })).toBeVisible();
    await expect(page.getByText("No quotations yet.")).toBeVisible();
    await expect(page.getByText(FRAME.quotation).first()).toBeVisible();

    // ---- a quotation: no ledger on a line, exact live totals, a line that is not exact to the paisa is refused inline --------
    await page.getByRole("link", { name: "New quotation" }).first().click();
    await expect(page.getByRole("heading", { name: "New quotation", level: 1 })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await expect(page.getByTestId("document-frame-note")).toHaveText(FRAME.quotation);
    await expect(page.getByRole("combobox", { name: "Ledger for line 1" })).toHaveCount(0); // a document has no ledger
    await pickParty(page, "Customer", "Mehta");
    await fillLine(page, 1, "Bolts", "3", "33.33");
    // 3 x 33.33 = 99.99; the whole-rupee total is the only rounding: 100.00 with a round off of +0.01
    await expect(page.getByTestId("invoice-subtotal")).toHaveText("₹99.99");
    await expect(page.getByTestId("invoice-round-off")).toHaveText("+0.01");
    await expect(page.getByTestId("invoice-total")).toHaveText("₹100.00");
    await fillLine(page, 2, "Odd lot", "1.5", "0.33"); // 0.495: not exact to the paisa
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Fix these before saving" })).toBeVisible();
    await fillLine(page, 2, "", "", "");
    await expect(page.getByTestId("invoice-total")).toHaveText("₹100.00");

    // Save draft: it has no number yet, and can be edited
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page).toHaveURL(new RegExp(`/quotations/${UUID}\\?notice=saved`));
    await expect(page.getByRole("status").filter({ hasText: "Draft saved." })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Quotation (draft)", level: 1 })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("button", { name: "Save and issue" })).toBeVisible();
    await saveAndIssue(page, "quotations", "QT-1");
    await expect(page.getByRole("status").filter({ hasText: "Nothing was posted" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Quotation QT-1", level: 1 })).toBeVisible();
    await expect(page.getByTestId("doc-subtotal")).toHaveText("99.99");
    await expect(page.getByTestId("doc-round-off")).toHaveText("+0.01");
    await expect(page.getByTestId("doc-total")).toHaveText("₹100.00");
    await expect(page.getByTestId("doc-words")).toHaveText("Rupees One Hundred Only");
    // an issued document has no edit control at all
    await expect(page.getByRole("button", { name: /Save draft|Save and issue|Discard draft/ })).toHaveCount(0);
    await expect(page.getByLabel("Description for line 1", { exact: true })).toHaveCount(0);
    const firstUrl = page.url().split("?")[0]!;

    // ---- the printable page: its own title, never "Invoice", and the sentence that it is not a tax invoice -------------------
    await page.getByRole("link", { name: "Print", exact: true }).first().click();
    await expect(page).toHaveURL(/\/print$/);
    await expect(page.getByTestId("print-title")).toHaveText("Quotation");
    await expect(page.getByTestId("print-number")).toHaveText("QT-1");
    await expect(page.getByTestId("print-company")).toContainText("Docs Co");
    await expect(page.getByTestId("print-total")).toHaveText("₹100.00");
    await expect(page.getByTestId("print-frame-note")).toHaveText(FRAME.quotation);
    await expect(page.getByTestId("print-gst-note")).toHaveCount(0); // no GST registration: no tax is shown
    await expect(page.locator("main")).not.toContainText("Tax Invoice");

    // ---- revise: a new draft linked to QT-1; issuing it gives QT-2 and supersedes QT-1 (which is kept as it was) -------------
    await page.goto(firstUrl);
    await page.getByRole("button", { name: "Create a revision of this quotation" }).click();
    await expect(page).toHaveURL(new RegExp(`/quotations/${UUID}\\?notice=revised`));
    await expect(
      page.getByRole("status").filter({ hasText: "A new draft was created from the earlier quotation" }),
    ).toBeVisible();
    await expect(page.getByText("This draft revises")).toBeVisible();
    await page.waitForLoadState("networkidle");
    await page.getByLabel("Rate for line 1", { exact: true }).fill("40.00");
    await saveAndIssue(page, "quotations", "QT-2");
    await expect(page.getByTestId("doc-total")).toHaveText("₹120.00");
    await page.goto(firstUrl);
    await expect(page.getByText("This quotation was superseded by")).toBeVisible();
    await expect(page.getByTestId("doc-total")).toHaveText("₹100.00"); // as it was issued
    await expect(page.getByRole("button", { name: /Create a revision|Mark as accepted/ })).toHaveCount(0);

    // ---- accept QT-2, then create a sales invoice DRAFT from it (once) ----------------------------------------------------
    await page.goto(`/companies/${id}/quotations`);
    const list = page.getByRole("table", { name: /^Quotations/ });
    await expect(list.getByRole("row", { name: /^QT-1 \(/ })).toContainText("Superseded");
    await list.getByRole("link", { name: /^QT-2/ }).click();
    await expect(page.getByRole("heading", { name: "Quotation QT-2", level: 1 })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: "Mark as accepted" }).click();
    await expect(
      page.getByRole("status").filter({ hasText: "Marked as accepted. Nothing in your books changed." }),
    ).toBeVisible();
    const convert = page.locator("form").filter({ hasText: "Create a sales invoice draft" });
    await convert.getByRole("button", { name: "Create sales invoice draft" }).click();
    await expect(
      page.getByText("Choose the ledger that the lines of the new sales invoice are posted to."),
    ).toBeVisible();
    await convert
      .getByLabel("Ledger for the lines of the sales invoice")
      .selectOption({ label: "Sales (Sales Accounts)" });
    await convert.getByRole("button", { name: "Create sales invoice draft" }).click();
    await expect(page).toHaveURL(new RegExp(`/quotations/${UUID}\\?notice=converted`));
    await expect(
      page.getByRole("status").filter({
        hasText:
          "A sales invoice draft was created from this quotation. Nothing is posted until you review and post it.",
      }),
    ).toBeVisible();
    await page.getByRole("link", { name: "Open the draft" }).click();
    await expect(page).toHaveURL(new RegExp(`/invoices/${UUID}$`));
    await expect(page.getByRole("heading", { name: "Invoice (draft)", level: 1 })).toBeVisible(); // only a draft: nothing posted
    await page.goBack();
    await expect(page.getByRole("heading", { name: "Quotation QT-2", level: 1 })).toBeVisible();
    await expect(page.getByText("Converted", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: /Create sales invoice draft|Mark as/ })).toHaveCount(0); // converted once

    // ---- a sales order: issued as SO-1 and confirmed; SO-2 is cancelled only with a reason of at least ten characters --------
    await openNew(page, id, "sales-orders", "New sales order");
    await expect(page.getByTestId("document-frame-note")).toHaveText(FRAME["sales-order"]);
    await pickParty(page, "Customer", "Mehta");
    await fillLine(page, 1, "Cable", "10", "25.00");
    await expect(page.getByTestId("invoice-total")).toHaveText("₹250.00");
    await saveAndIssue(page, "sales-orders", "SO-1");
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: "Confirm this sales order" }).click();
    await expect(
      page.getByRole("status").filter({ hasText: "Marked as confirmed. Nothing in your books changed." }),
    ).toBeVisible();

    await openNew(page, id, "sales-orders", "New sales order");
    await pickParty(page, "Customer", "Mehta");
    await fillLine(page, 1, "Wire", "2", "10.00");
    await saveAndIssue(page, "sales-orders", "SO-2");
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: "Cancel this sales order" }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: "Enter a reason of at least 10 characters." }),
    ).toBeVisible();
    await page.getByLabel("Reason", { exact: true }).fill("Too short");
    await page.getByRole("button", { name: "Cancel this sales order" }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: "Enter a reason of at least 10 characters." }),
    ).toBeVisible();
    await page.getByLabel("Reason", { exact: true }).fill("The customer changed their plans");
    await page.getByRole("button", { name: "Cancel this sales order" }).click();
    await expect(
      page.getByRole("status").filter({ hasText: "Marked as cancelled. Nothing in your books changed." }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: /Confirm this|Cancel this|Create a revision/ })).toHaveCount(0);
    await page.goto(`/companies/${id}/sales-orders`);
    const orders = page.getByRole("table", { name: /^Sales orders/ });
    await expect(orders.getByRole("row").filter({ hasText: "SO-1" })).toContainText("Confirmed");
    await expect(orders.getByRole("row").filter({ hasText: "SO-2" })).toContainText("Cancelled");

    // ---- a purchase order: a supplier, its own numbering (PO-1), and a purchase BILL draft -----------------------------------
    await openNew(page, id, "purchase-orders", "New purchase order");
    await expect(page.getByTestId("document-frame-note")).toHaveText(FRAME["purchase-order"]);
    await pickParty(page, "Supplier", "Rathi");
    await fillLine(page, 1, "Steel", "4", "75.50");
    await expect(page.getByTestId("invoice-total")).toHaveText("₹302.00");
    await saveAndIssue(page, "purchase-orders", "PO-1");
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: "Confirm this purchase order" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Marked as confirmed." })).toBeVisible();
    const convertBill = page.locator("form").filter({ hasText: "Create a purchase bill draft" });
    await convertBill
      .getByLabel("Ledger for the lines of the purchase bill")
      .selectOption({ label: "Purchases (Purchase Accounts)" });
    await convertBill.getByRole("button", { name: "Create purchase bill draft" }).click();
    await expect(page).toHaveURL(new RegExp(`/purchase-orders/${UUID}\\?notice=converted`));
    await page.getByRole("link", { name: "Open the draft" }).click();
    await expect(page.getByRole("heading", { name: "Bill (draft)", level: 1 })).toBeVisible();

    // ---- the Go To palette finds all of it ------------------------------------------------------------------------------------
    await page.goto(`/companies/${id}`);
    await page.keyboard.press("Control+K");
    const palette = page.getByRole("dialog", { name: "Go to" });
    await expect(palette).toBeVisible();
    await palette.getByRole("combobox", { name: "Search destinations" }).fill("quot");
    await expect(palette.getByRole("option", { name: /New quotation/ })).toBeVisible();
    await expect(palette.getByRole("option", { name: /Quotations/ }).first()).toBeVisible();
    await palette.getByRole("combobox", { name: "Search destinations" }).fill("purchase order");
    await expect(palette.getByRole("option", { name: /New purchase order/ })).toBeVisible();
    await page.keyboard.press("Escape");

    expect(problems.filter((p) => !/404|400|Failed to load resource/.test(p))).toEqual([]);
  });

  test("a Viewer reads the three lists and changes nothing; another company's documents are not found", async ({
    page,
  }) => {
    await signInAndWait(page, "carol"); // a Viewer at Patel Hardware
    const patel = company("patel").id;
    for (const [section, heading] of [
      ["quotations", "Quotations"],
      ["sales-orders", "Sales orders"],
      ["purchase-orders", "Purchase orders"],
    ] as const) {
      await page.goto(`/companies/${patel}/${section}`);
      await expect(page.getByRole("heading", { name: heading, level: 1 })).toBeVisible();
      await expect(page.getByRole("link", { name: /^New (quotation|sales order|purchase order)$/ })).toHaveCount(0);
      await expect(
        page.getByText("Someone with permission to create vouchers needs to enter the first one."),
      ).toBeVisible();
      expect((await page.goto(`/companies/${patel}/${section}/new`))?.status()).toBe(404);
    }
    await page.goto(`/companies/${patel}`);
    await expect(
      page.getByRole("navigation", { name: "Company sections" }).getByRole("link", { name: "Quotations", exact: true }),
    ).toBeVisible();
    const sharma = company("sharma").id;
    for (const section of ["quotations", "sales-orders", "purchase-orders"]) {
      expect((await page.goto(`/companies/${sharma}/${section}`))?.status()).toBe(404);
      expect((await page.goto(`/companies/${sharma}/${section}/new`))?.status()).toBe(404);
    }
    // a document id that does not exist (or belongs to nobody visible) is the same generic 404, never a hint
    expect((await page.goto(`/companies/${patel}/quotations/00000000-0000-4000-8000-000000000000`))?.status()).toBe(
      404,
    );
    expect((await page.goto(`/companies/${patel}/quotations/not-an-id/print`))?.status()).toBe(404);
  });
});
