/**
 * The audit trail as the Chartered Accountant described it (D-063), end to end: production build, real Auth, real
 * PostgreSQL. Built to that description; these tests make no statement of legal compliance.
 *   - post a voucher and read the log: WHO (the person's name), WHAT (a plain sentence), WHEN (India time with the zone),
 *     AMOUNT (Indian grouping) and the changed fields before and after;
 *   - filters (kind of record, action, person, date range) and the empty result;
 *   - the CSV export: header row, one data row, an `audit.exported` event afterwards, and no e-mail address anywhere;
 *   - the visible append-only and retention sentence (7 years unless the company's policy says more);
 *   - the retention date: recorded for a LOCKED year only, "Keep the records of this year until ...", changed with the
 *     earlier value kept in the log;
 *   - another company's log is the same 404 for the page and for the export.
 * Written for the lead's browser run (the lead runs the whole browser suite).
 */
import { expect, test, type Page } from "@playwright/test";
import pg from "pg";
import { company, createCompanyAs, initDemo, newUser, signInWith, watchForProblems } from "./support/helpers";

test.beforeAll(initDemo);

/**
 * FIXTURE: give the signed-in test user the display name the log should show. The application creates `app.users` on the
 * first sign-in with the e-mail only (`provisionUser`), so today a real user has NO name in `app.users` until something
 * sets it (see the report of workstream D); the log snapshots `app.users.full_name`. The local superuser is used here to
 * set it, the way the other specs use it to read.
 */
async function giveName(email: string, fullName: string): Promise<void> {
  const lib = await import("../../scripts/db/lib.mjs");
  const client = new pg.Client(lib.localConnection("supabase_admin"));
  await client.connect();
  try {
    for (let attempt = 0; attempt < 20; attempt++) {
      const done = await client.query("UPDATE app.users SET full_name = $2 WHERE email = $1", [email, fullName]);
      if (done.rowCount === 1) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`no app.users row for ${email}`);
  } finally {
    await client.end();
  }
}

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

/** The audit table, once the page has rendered. */
const logTable = (page: Page) => page.getByRole("table", { name: "Audit events, newest first" });

test.describe("audit trail (D-063)", () => {
  test("a posted voucher is readable in the log (who, what, when, amount), can be filtered and exported, and the retention date is recorded for a locked year", async ({
    page,
  }) => {
    test.setTimeout(420_000);
    const problems = watchForProblems(page);
    const u = await newUser("audittrail"); // full name "E2E audittrail"
    await signInWith(page, u.email, u.password);
    await expect(page).toHaveURL(/\/companies$/);
    await giveName(u.email, "E2E audittrail"); // before the first change, so every row of this company carries the name
    const id = await createCompanyAs(page, `Audit Trail Co ${Date.now()}`, u.email);

    // ---- set-up: two years, the starter chart, two ledgers, one posted journal of 1,234.50 -------------------------------
    await createYear(page, id, "2025-26", "2025-04-01", "2026-03-31");
    await createYear(page, id, "2026-27", "2026-04-01", "2027-03-31");
    await page.goto(`/companies/${id}/accounts`);
    await page.getByRole("button", { name: "Load the starter chart" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Starter chart loaded: 26 groups" })).toBeVisible();
    await addLedger(page, id, "Cash-in-hand", "Cash");
    await addLedger(page, id, "Indirect Expenses", "Shop Rent");
    await postJournal(page, id, "2025-06-15", "Shop Rent", "Cash", "1234.50");

    // ---- the log: who, what, when, amount; the sentence about append-only and retention -----------------------------
    await page.goto(`/companies/${id}/audit`);
    await expect(page.getByRole("heading", { name: "Audit log", level: 1 })).toBeVisible();
    await expect(
      page.getByText("This log is append-only and cannot be changed or switched off from the application."),
    ).toBeVisible();
    await expect(
      page.getByText(/Records are kept at least 7 years from the date the audit report is issued\./),
    ).toBeVisible();
    const table = logTable(page);
    for (const header of ["When", "Who", "What", "Amount (₹)", "Details"]) {
      await expect(table.getByRole("columnheader", { name: header })).toBeVisible();
    }
    const posted = table
      .getByRole("row")
      .filter({ hasText: "vouchers update" })
      .filter({ hasText: /Posted voucher \S+/ });
    await expect(posted).toHaveCount(1);
    await expect(posted).toContainText("E2E audittrail"); // who: the person's name at the time
    await expect(posted).toContainText("1,234.50"); // amount, Indian grouping
    await expect(posted).toContainText(/\d{2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2} IST/); // when, India time with the zone
    await expect(table).not.toContainText("(current name)"); // every row of this company carries the name taken at the time
    await expect(table.getByRole("cell", { name: "System", exact: true })).toHaveCount(0); // everything here was done by a person
    expect(await table.innerText()).not.toContain(u.email); // personal data is never shown

    // the details: only the fields that changed, with friendly labels, before and after
    await posted.getByText(/^Changed:/).click();
    await expect(posted.getByText("Voucher status", { exact: true })).toBeVisible();
    await expect(posted).toContainText("draft");
    await expect(posted).toContainText("posted");
    // the line rows carry the amount too
    await expect(
      table.getByRole("row").filter({ hasText: "voucher_lines insert" }).filter({ hasText: "1,234.50" }),
    ).toHaveCount(2);

    // ---- filters ----------------------------------------------------------------------------------------------------------
    await page.getByLabel("Kind of record").selectOption({ label: "Vouchers" });
    await page.getByLabel("Action", { exact: true }).selectOption({ label: "Changed" });
    await page.getByRole("button", { name: "Apply filters" }).click();
    await expect(page).toHaveURL(/entity=vouchers/);
    await expect(page).toHaveURL(/action=update/);
    await expect(logTable(page).getByRole("row").filter({ hasText: "vouchers update" })).toHaveCount(1);
    await expect(logTable(page).getByRole("row").filter({ hasText: "ledgers insert" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Clear filters" })).toBeVisible();

    await page.getByRole("link", { name: "Clear filters" }).click();
    await expect(page).not.toHaveURL(/entity=/);
    // the fields are rebuilt: they must not keep showing the cleared choice
    await expect(page.getByLabel("Kind of record")).toHaveValue("");
    await expect(page.getByLabel("Action", { exact: true })).toHaveValue("");
    await page.getByLabel("Kind of record").selectOption({ label: "Ledgers" });
    await page.getByRole("button", { name: "Apply filters" }).click();
    await expect(page).toHaveURL(/entity=ledgers/);
    await expect(
      logTable(page)
        .getByRole("row")
        .filter({ hasText: /Created ledger Cash/ }),
    ).toHaveCount(1);
    await expect(
      logTable(page)
        .getByRole("row")
        .filter({ hasText: /Created ledger Shop Rent/ }),
    ).toHaveCount(1);

    // a person: everything here was done by the one signed-in person; another name matches nothing
    await page.getByLabel("Kind of record").selectOption({ label: "Everything" });
    await page.getByLabel("Who", { exact: true }).selectOption({ label: "E2E audittrail" });
    await page.getByRole("button", { name: "Apply filters" }).click();
    await expect(page).toHaveURL(/actor=/);
    await expect(logTable(page).getByRole("row").filter({ hasText: "Posted voucher" })).toHaveCount(1);

    // a date range with nothing in it
    await page.goto(`/companies/${id}/audit`);
    await page.getByLabel("From date").fill("2099-01-01");
    await page.getByRole("button", { name: "Apply filters" }).click();
    await expect(page.getByText("No events match these filters.")).toBeVisible();
    // the range that holds today's events (India time) shows them
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    await page.goto(`/companies/${id}/audit?from=${today}&to=${today}`);
    await expect(logTable(page).getByRole("row").filter({ hasText: "Posted voucher" })).toHaveCount(1);

    // ---- the CSV export: header, one data row, and the export is itself an event ----------------------------------------
    await page.goto(`/companies/${id}/audit?entity=vouchers&action=update`);
    const href = await page.getByRole("link", { name: "Export CSV" }).getAttribute("href");
    expect(href).toContain("/audit/export");
    expect(href).toContain("entity=vouchers");
    const csvResponse = await page.request.get(href!);
    expect(csvResponse.status()).toBe(200);
    expect(csvResponse.headers()["content-type"]).toContain("text/csv");
    expect(csvResponse.headers()["content-disposition"]).toMatch(/audit-log_\d{4}-\d{2}-\d{2}\.csv/);
    const csv = (await csvResponse.text()).replace(/^\uFEFF/, "");
    const lines = csv.trim().split("\r\n");
    expect(lines[0]).toBe("When (IST),When (UTC),Who,What,Entity,Amount,Voucher number");
    const dataRows = lines.slice(1).filter((l) => l.includes(",vouchers,"));
    expect(dataRows).toHaveLength(1); // one posting, filtered to vouchers that changed
    const cells = dataRows[0]!.split(",");
    expect(cells[0]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/); // India time
    expect(cells[1]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/); // UTC instant
    expect(cells[2]).toBe("E2E audittrail");
    expect(cells[3]).toMatch(/^Posted voucher \S+$/);
    expect(cells[4]).toBe("vouchers");
    expect(cells[5]).toBe("1234.50"); // exact decimal, no grouping, no float
    expect(cells[6]).toBe(cells[3]!.replace("Posted voucher ", ""));
    expect(csv).not.toContain(u.email);
    // the export wrote its own event (the filters, never the data)
    await page.goto(`/companies/${id}/audit?action=app`);
    const exported = logTable(page).getByRole("row").filter({ hasText: "audit_log audit.exported" });
    await expect(exported).toHaveCount(1);
    await expect(exported).toContainText("Exported the audit log to CSV");
    await exported.getByText(/^Details:/).click();
    await expect(exported).toContainText("vouchers"); // the filter summary
    await expect(exported).not.toContainText("1,234.50"); // never the data

    // ---- the retention date: a locked year only ---------------------------------------------------------------------------
    await page.goto(`/companies/${id}/financial-years`);
    await page.getByRole("link", { name: "Year-end for 2025-26" }).click();
    await expect(page.getByRole("heading", { name: "Year-end for 2025-26", level: 1 })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Keeping the records" })).toBeVisible();
    await expect(page.getByText("The date can be recorded once this year is locked.")).toBeVisible();
    await expect(page.getByLabel("Audit report issued on")).toHaveCount(0);
    await page.getByRole("button", { name: "Lock this year" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Financial year locked." })).toBeVisible();
    await expect(page.getByText("No audit report date has been recorded for this year yet.")).toBeVisible();

    await page.getByLabel("Audit report issued on").fill("2026-05-20");
    await page.getByRole("button", { name: "Save the date" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Audit report date saved." })).toBeVisible();
    await expect(page.getByText(/Keep the records of this year\s+until\s+20 May 2033/)).toBeVisible(); // 20 May 2026 + 7 years

    // the Financial years list says the same, in one line
    await page.goto(`/companies/${id}/financial-years`);
    await expect(
      page.getByText("Audit report issued on 20 May 2026. Keep the records until 20 May 2033."),
    ).toBeVisible();

    // a correction is allowed; the log keeps the earlier date
    await page.getByRole("link", { name: "Year-end for 2025-26" }).click();
    await page.getByLabel("Audit report issued on").fill("2026-06-02");
    await page.getByRole("button", { name: "Change the date" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Audit report date saved." })).toBeVisible();
    await expect(page.getByText(/until\s+2 Jun 2033/)).toBeVisible();
    await page.goto(`/companies/${id}/audit?entity=financial_years`);
    const recorded = logTable(page)
      .getByRole("row")
      .filter({ hasText: "Recorded the audit report date of financial year 2025-26" });
    const changed = logTable(page)
      .getByRole("row")
      .filter({ hasText: "Changed the audit report date of financial year 2025-26" });
    await expect(recorded).toHaveCount(1);
    await expect(changed).toHaveCount(1);
    await changed.getByText(/^Changed:/).click();
    await expect(changed).toContainText("20 May 2026"); // the earlier date is still there
    await expect(changed).toContainText("2 Jun 2026");
    await expect(logTable(page).getByRole("row").filter({ hasText: "Locked financial year 2025-26" })).toHaveCount(1);

    // a phone does not scroll sideways
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto(`/companies/${id}/audit`);
    await expect(page.getByRole("heading", { name: "Audit log", level: 1 })).toBeVisible();
    await noSidewaysScroll(page);

    expect(problems.filter((p) => !/404|Failed to load resource/.test(p))).toEqual([]);
  });

  test("someone outside the company gets the same 404 for the log and for its export", async ({ page }) => {
    const u = await newUser("audit404");
    await signInWith(page, u.email, u.password);
    await expect(page).toHaveURL(/\/companies$/);
    const sharma = company("sharma").id;
    const page404 = await page.goto(`/companies/${sharma}/audit`);
    expect(page404?.status()).toBe(404);
    const exported = await page.request.get(`/companies/${sharma}/audit/export`);
    expect(exported.status()).toBe(404);
    const missing = await page.request.get(`/companies/${crypto.randomUUID()}/audit/export`);
    expect(missing.status()).toBe(404);
    expect(await exported.text()).toBe(await missing.text()); // exactly what a company that does not exist gives
  });
});
