/**
 * Credit notes and debit notes end to end (Phase 3d, D-068), production build, real Auth, real PostgreSQL. WRITTEN BUT NOT RUN by
 * the workstream that wrote it: the lead runs the browser suite. STRUCTURE ONLY: the tax, round-off and stock-value rules of a
 * note are working rules that a Chartered Accountant has not verified, so this test checks the structural guarantees, not that a
 * figure is "right in law": a note exists only against a posted invoice or bill (raised from its page), takes the rest of its
 * line from the original, shows exact amounts, cannot use more than the original has left, posts under its own number, cannot
 * be edited once posted, blocks the reversal of an invoice that has a live note, and is corrected by a reversal. The company has
 * no GST (the GST arithmetic is covered by the database tests); a Viewer reads and changes nothing; another company is a 404.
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

async function pickParty(page: Page, label: "Customer" | "Supplier", search: string): Promise<void> {
  const picker = page.getByRole("combobox", { name: label });
  await picker.click();
  await picker.fill(search);
  await picker.press("Enter");
}

async function fillLine(
  page: Page,
  n: number,
  description: string,
  quantity: string,
  rate: string,
  ledger: string,
): Promise<void> {
  await page.getByLabel(`Description for line ${n}`, { exact: true }).fill(description);
  await page.getByLabel(`Quantity for line ${n}`, { exact: true }).fill(quantity);
  await page.getByLabel(`Rate for line ${n}`, { exact: true }).fill(rate);
  const picker = page.getByRole("combobox", { name: `Ledger for line ${n}` });
  await picker.click();
  await picker.fill(ledger);
  await picker.press("Enter");
}

/** A posted invoice or bill of one line; returns its page address (without the notice). */
async function postDocument(
  page: Page,
  id: string,
  kind: "sales" | "purchase",
  party: string,
  search: string,
  ledger: string,
  amount: string,
): Promise<string> {
  await page.goto(`/companies/${id}/invoices/new?kind=${kind}`);
  await expect(
    page.getByRole("heading", { name: kind === "sales" ? "New sales invoice" : "New purchase bill", level: 1 }),
  ).toBeVisible();
  await page.waitForLoadState("networkidle");
  await pickParty(page, party as "Customer" | "Supplier", search);
  await fillLine(page, 1, "Consulting", "1", amount, ledger);
  await page.getByRole("button", { name: "Save and post" }).click();
  await expect(page).toHaveURL(new RegExp(`/invoices/${UUID}\\?notice=posted`));
  return page.url().split("?")[0]!;
}

test.describe("Credit notes and debit notes", () => {
  test("a credit note is raised from a posted invoice, posts under its own number, is capped, blocks the invoice's reversal and is corrected by a reversal; a debit note follows for a bill", async ({
    page,
  }) => {
    test.setTimeout(600_000);
    const problems = watchForProblems(page);
    const u = await newUser("notes");
    await signInWith(page, u.email, u.password);
    await expect(page).toHaveURL(/\/companies$/);
    const id = await createCompanyAs(page, `Notes Co ${Date.now()}`, u.email);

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

    // ---- the sidebar offers both lists; each starts empty and says how a note is raised --------------------------------------
    await page.goto(`/companies/${id}`);
    const sections = page.getByRole("navigation", { name: "Company sections" });
    for (const name of ["Credit notes", "Debit notes"]) {
      await expect(sections.getByRole("link", { name, exact: true })).toBeVisible();
    }
    await sections.getByRole("link", { name: "Credit notes", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/companies/${id}/credit-notes$`));
    await expect(page.getByRole("heading", { name: "Credit notes", level: 1 })).toBeVisible();
    await expect(page.getByText("No credit notes yet.")).toBeVisible();
    // without an invoice there is nothing to raise a note against, and the page says so
    await page.goto(`/companies/${id}/credit-notes/new`);
    await expect(page.getByText("No sales invoice was chosen")).toBeVisible();

    // ---- a posted sales invoice of 1000.00; its page offers "Create credit note" and an empty notes card ------------------
    const invoiceUrl = await postDocument(page, id, "sales", "Customer", "Mehta", "Sales", "1000");
    await expect(page.getByTestId("invoice-notes-card")).toContainText(
      "No credit note has been raised against this invoice",
    );
    await page.getByTestId("create-note-link").click();
    await expect(page).toHaveURL(new RegExp(`/credit-notes/new\\?original=${UUID}$`));
    await expect(page.getByRole("heading", { name: "New credit note", level: 1 })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await expect(page.getByTestId("note-original")).toContainText("Sales invoice 1");
    await expect(page.getByTestId("note-left-1")).toContainText("1,000.00");

    // ---- nothing typed is refused; a reason is required; the cap is shown inline -----------------------------------------
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "This credit note cannot be saved yet" })).toBeVisible();
    await page.getByLabel("Allowance amount for line 1", { exact: true }).fill("1000.01");
    await expect(page.getByText(/That is more than is left on the original/).first()).toBeVisible();
    await page.getByLabel("Allowance amount for line 1", { exact: true }).fill("250.001");
    await expect(
      page
        .getByRole("alert")
        .or(page.getByText(/valid amount/i))
        .first(),
    ).toBeVisible();
    await page.getByLabel("Allowance amount for line 1", { exact: true }).fill("250");
    await expect(page.getByTestId("note-line-amount-1")).toHaveText("250.00");
    await expect(page.getByTestId("invoice-total")).toHaveText("₹250.00");
    await expect(page.getByTestId("note-untaxed")).toContainText("has no GST");
    await page.getByRole("button", { name: "Save and post" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Give a reason of 5 to 200 characters" })).toBeVisible();

    // ---- save and post: its own number, exact amounts, the postings, no edit control -------------------------------------
    await page.getByLabel("Reason", { exact: true }).fill("Price allowance agreed");
    await page.getByRole("button", { name: "Save and post" }).click();
    await expect(page).toHaveURL(new RegExp(`/credit-notes/${UUID}\\?notice=posted`));
    await expect(page.getByRole("status").filter({ hasText: "Posted as 1" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Credit note 1", level: 1 })).toBeVisible();
    await expect(page.getByTestId("doc-subtotal")).toContainText("250.00");
    await expect(page.getByTestId("doc-total")).toContainText("250.00");
    await expect(page.getByTestId("doc-words")).toHaveText("Rupees Two Hundred Fifty Only");
    await expect(page.getByTestId("note-reason")).toHaveText("Price allowance agreed");
    await expect(page.getByTestId("note-structure-note")).toContainText("not verified");
    const postings = page.getByRole("region", { name: "Generated postings" });
    await expect(postings.getByRole("row").filter({ hasText: "Sales" })).toContainText("250.00");
    await expect(postings.getByRole("row").filter({ hasText: "Mehta & Sons" })).toContainText("250.00");
    await expect(page.getByRole("button", { name: /Save draft|Discard draft|Save and post/ })).toHaveCount(0);
    const noteUrl = page.url().split("?")[0]!;
    await expect(page.locator("main")).not.toContainText(/compliant/i);

    // ---- the print page --------------------------------------------------------------------------------------------------
    await page.getByRole("link", { name: "Print", exact: true }).first().click();
    await expect(page).toHaveURL(/\/print$/);
    await expect(page.getByRole("heading", { name: "Credit note", level: 1, exact: true })).toBeVisible();
    await expect(page.getByTestId("print-company")).toContainText("Notes Co");
    await expect(page.getByTestId("print-number")).toHaveText("1");
    await expect(page.getByTestId("print-original")).toContainText("Sales invoice 1");
    await expect(page.getByTestId("print-reason")).toHaveText("Price allowance agreed");
    await expect(page.getByTestId("print-total")).toHaveText("₹250.00");
    await expect(page.getByTestId("print-words")).toHaveText("Rupees Two Hundred Fifty Only");
    await page.emulateMedia({ media: "print" });
    await expect(page.locator("aside")).toBeHidden();
    await expect(page.getByRole("button", { name: "Print" })).toBeHidden();
    await page.emulateMedia({ media: "screen" });

    // ---- the invoice page lists the note, says the invoice cannot be reversed while it is live, and refuses to reverse ----------
    await page.goto(invoiceUrl);
    const card = page.getByTestId("invoice-notes-card");
    await expect(card.getByRole("link", { name: "1", exact: true })).toBeVisible();
    await expect(card).toContainText("₹250.00 so far");
    await expect(page.getByTestId("notes-reverse-note")).toContainText("cannot be reversed while a credit note");
    await page.getByLabel("Reason for reversal").fill("Entered in error");
    await page.getByRole("button", { name: "Reverse this invoice" }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: "has credit or debit notes that are not reversed" }),
    ).toBeVisible();

    // ---- a second note cannot use more than what is left (750.00): the database repeats the check ---------------------------
    await page.goto(
      `${invoiceUrl.replace(/\/invoices\/.*/, "")}/credit-notes/new?original=${invoiceUrl.split("/").pop()}`,
    );
    await page.waitForLoadState("networkidle");
    await expect(page.getByTestId("note-left-1")).toContainText("750.00");
    await page.getByLabel("Allowance amount for line 1", { exact: true }).fill("750");
    await page.getByLabel("Reason", { exact: true }).fill("The rest of the allowance");
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page).toHaveURL(new RegExp(`/credit-notes/${UUID}\\?notice=saved`));
    await expect(page.getByRole("heading", { name: "Credit note draft", level: 1 })).toBeVisible();
    // a draft opens in the form; discard it with confirmation
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: "Discard draft" }).click();
    await page.getByRole("button", { name: "Confirm discard" }).click();
    await expect(page).toHaveURL(new RegExp(`/credit-notes\\?notice=discarded`));
    await expect(page.getByRole("status").filter({ hasText: "Draft discarded" })).toBeVisible();

    // ---- the list: the posted note is there with its number, the invoice it is against and its total; filters work -------------
    await expect(page.getByRole("table").getByText("Price allowance agreed")).toBeVisible();
    await page.getByLabel("Search credit notes").fill("allowance");
    await page.getByRole("button", { name: "Apply" }).click();
    await expect(page.getByTestId("notes-matched-total")).toContainText("₹250.00");

    // ---- reverse the note (a reason is required); the invoice can then be reversed, and the note is kept ---------------------
    await page.goto(noteUrl);
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: "Reverse this credit note" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Enter a reason of at least 5 characters" })).toBeVisible();
    await page.getByLabel("Reason for reversal").fill("Allowance withdrawn");
    await page.getByRole("button", { name: "Reverse this credit note" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Credit note reversed." })).toBeVisible();
    await expect(page.getByText("Reversed", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("link", { name: /Reversed by voucher/ }).first()).toBeVisible();
    await page.goto(invoiceUrl);
    await expect(page.getByTestId("notes-reverse-note")).toHaveCount(0); // no live note any more
    await expect(page.getByTestId("invoice-notes-card")).toContainText("₹0.00 so far");

    // ---- a debit note against a purchase bill; the supplier price reduction on stocked goods is said to be unsupported --------
    const billUrl = await postDocument(page, id, "purchase", "Supplier", "Rathi", "Purchases", "400");
    await page.getByTestId("create-note-link").click();
    await expect(page).toHaveURL(new RegExp(`/debit-notes/new\\?original=${UUID}$`));
    await expect(page.getByRole("heading", { name: "New debit note", level: 1 })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await page.getByLabel("Allowance amount for line 1", { exact: true }).fill("100");
    await page.getByLabel("Reason", { exact: true }).fill("Supplier credit for a damaged lot");
    await page.getByRole("button", { name: "Save and post" }).click();
    await expect(page).toHaveURL(new RegExp(`/debit-notes/${UUID}\\?notice=posted`));
    await expect(page.getByRole("heading", { name: "Debit note 1", level: 1 })).toBeVisible();
    await expect(page.getByTestId("doc-total")).toContainText("100.00");
    const debitPostings = page.getByRole("region", { name: "Generated postings" });
    await expect(debitPostings.getByRole("row").filter({ hasText: "Rathi Wholesale" })).toContainText("100.00");
    await expect(debitPostings.getByRole("row").filter({ hasText: "Purchases" })).toContainText("100.00");
    // a credit-notes route never shows a debit note: the same generic 404
    const debitId = page.url().split("?")[0]!.split("/").pop()!;
    const missing = await page.goto(`/companies/${id}/credit-notes/${debitId}`);
    expect(missing?.status()).toBe(404);
    await page.goto(billUrl);
    await expect(page.getByTestId("invoice-notes-card")).toContainText("Notes against this bill");

    // The 404 console line comes from the deliberate request of a missing page above (asserted as a 404); anything else is a defect.
    expect(
      problems.filter((p) => !/404|Failed to load resource/.test(p)),
      "no console errors, failed requests or page errors",
    ).toEqual([]);
  });

  test("a Viewer reads the lists without any way to raise a note, and another company's notes are not found", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const problems = watchForProblems(page);
    await signInAndWait(page, "carol"); // a Viewer of the seeded Patel company, not a member of Sharma
    const patel = company("patel").id;
    const sharma = company("sharma").id;
    const nowhere = "00000000-0000-4000-8000-000000000001";

    for (const [slug, title] of [
      ["credit-notes", "Credit notes"],
      ["debit-notes", "Debit notes"],
    ] as const) {
      await page.goto(`/companies/${patel}/${slug}`);
      await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
      await expect(page.getByRole("link", { name: /^(New|Create) (credit|debit) note$/ })).toHaveCount(0);
      // a note is raised only from an original the person may use it on: a Viewer is refused, and so is a made-up id
      const refused = await page.goto(`/companies/${patel}/${slug}/new?original=${nowhere}`);
      expect(refused?.status()).toBe(404);
      const missing = await page.goto(`/companies/${patel}/${slug}/${nowhere}`);
      expect(missing?.status()).toBe(404);
      const printMissing = await page.goto(`/companies/${patel}/${slug}/${nowhere}/print`);
      expect(printMissing?.status()).toBe(404);
      // another company: the same generic 404 for the list, the new page and a note
      const other = await page.goto(`/companies/${sharma}/${slug}`);
      expect(other?.status()).toBe(404);
      const otherNew = await page.goto(`/companies/${sharma}/${slug}/new?original=${nowhere}`);
      expect(otherNew?.status()).toBe(404);
      const otherNote = await page.goto(`/companies/${sharma}/${slug}/${nowhere}`);
      expect(otherNote?.status()).toBe(404);
    }
    expect(problems.filter((p) => !/404|Failed to load resource/.test(p))).toEqual([]);
  });
});
