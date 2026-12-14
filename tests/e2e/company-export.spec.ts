/**
 * The whole-company export (workstream G, D-061 and D-063), end to end: production build, real Auth, real PostgreSQL.
 * A copy of the books for safekeeping: a dated ZIP of CSV files. It is not a backup the application can restore, it has not
 * been verified by a Chartered Accountant and these tests make no statement of legal compliance.
 *   - an Owner finds "Export books" in the sidebar, reads what is and is not in the file, downloads the ZIP;
 *   - the file name, the ZIP itself (every entry's CRC-32, read here by a reader that is not the application's), the
 *     manifest (the exact sentence, company name, the GST files listed and "GST data not included yet" gone, row counts and
 *     SHA-256 values that match the files; a company that never recorded GST has the five GST files with only their header),
 *     the posted journal in the voucher lines and in the trial balance, no e-mail address anywhere;
 *   - the download is recorded as the application event `audit.exported` and nothing else (never the data), and the page then
 *     says when and by whom the last copy was taken;
 *   - a Viewer sees no link and gets the same 404 as a stranger, for the page and for the download; a cross-site request is
 *     refused with that 404 too; a phone does not scroll sideways.
 * Written for the lead's browser run (the lead runs the whole browser suite).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { crc32 } from "node:zlib";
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

const SENTENCE =
  "A copy of the books for safekeeping. It is not a backup the application can restore, and it has not been verified by a Chartered Accountant.";

/* ------------------------------------------------------------------------------------------------------------------ */
/* Set-up (the same few steps the audit-trail spec takes)                                                               */
/* ------------------------------------------------------------------------------------------------------------------ */

async function createYear(page: Page, id: string, label: string, first: string, last: string): Promise<void> {
  await page.goto(`/companies/${id}/financial-years`);
  await page.getByLabel("Label").fill(label);
  await page.getByLabel("First day").fill(first);
  await page.getByLabel("Last day (inclusive)").fill(last);
  await page.getByRole("button", { name: "Create financial year" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Financial year created." })).toBeVisible();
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

async function postJournal(page: Page, id: string, date: string, amount: string): Promise<void> {
  await page.goto(`/companies/${id}/vouchers/new?type=journal`);
  await expect(page.getByRole("heading", { name: "New journal voucher", level: 1 })).toBeVisible();
  await page.waitForLoadState("networkidle");
  await page.getByLabel("Date", { exact: true }).fill(date);
  await fillLine(page, 1, "Shop Rent", "Debit", amount);
  await fillLine(page, 2, "Cash", "Credit", amount);
  await expect(page.getByText("Balanced", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Save and post" }).click();
  await expect(page.getByRole("status").filter({ hasText: /Posted as \d+/ })).toBeVisible();
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Independent readers (written from the formats, not from the application's writer)                                    */
/* ------------------------------------------------------------------------------------------------------------------ */

/** A stored ZIP: every entry's CRC-32 is checked against node's own implementation. */
function readZip(zip: Buffer): Map<string, Buffer> {
  expect(zip.readUInt32LE(zip.length - 22), "end-of-central-directory signature").toBe(0x06054b50);
  const total = zip.readUInt16LE(zip.length - 22 + 10);
  let at = zip.readUInt32LE(zip.length - 22 + 16);
  const out = new Map<string, Buffer>();
  for (let i = 0; i < total; i++) {
    expect(zip.readUInt32LE(at), "central directory signature").toBe(0x02014b50);
    expect(zip.readUInt16LE(at + 10), `${i}: stored, not compressed`).toBe(0);
    const crc = zip.readUInt32LE(at + 16);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const offset = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    at += 46 + nameLength;
    const start = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28);
    const data = zip.subarray(start, start + size);
    expect(crc32(data) >>> 0, `CRC-32 of ${name}`).toBe(crc);
    out.set(name, Buffer.from(data));
  }
  return out;
}

/** RFC 4180: quotes, doubled quotes, line breaks inside a quoted cell; the byte-order mark is dropped. */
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
  expect(field + row.join(""), "text after the last row end").toBe("");
  return rows;
}

const noSidewaysScroll = async (page: Page): Promise<void> => {
  const { sw, cw } = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
  }));
  expect(sw).toBeLessThanOrEqual(cw);
};

const logTable = (page: Page) => page.getByRole("table", { name: "Audit events, newest first" });

/* ------------------------------------------------------------------------------------------------------------------ */

test.describe("whole-company export (D-063)", () => {
  test("an Owner downloads a dated ZIP of the books: valid, listed in the manifest with matching SHA-256 values, and recorded as one event", async ({
    page,
  }) => {
    test.setTimeout(420_000);
    const problems = watchForProblems(page);
    const u = await newUser("companyexport");
    await signInWith(page, u.email, u.password);
    await expect(page).toHaveURL(/\/companies$/);
    const name = `Export Books Co ${Date.now()}`;
    const id = await createCompanyAs(page, name, u.email);

    // ---- set-up: a year, the starter chart, two ledgers, one posted journal of 1,234.50 ----------------------------------
    await createYear(page, id, "2025-26", "2025-04-01", "2026-03-31");
    await page.goto(`/companies/${id}/accounts`);
    await page.getByRole("button", { name: "Load the starter chart" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Starter chart loaded: 26 groups" })).toBeVisible();
    await addLedger(page, id, "Cash-in-hand", "Cash");
    await addLedger(page, id, "Indirect Expenses", "Shop Rent");
    await postJournal(page, id, "2025-06-15", "1234.50");

    // ---- the page: found in the sidebar, says what the file is and is not -------------------------------------------------
    await page.goto(`/companies/${id}`);
    const nav = page.getByRole("navigation", { name: "Company sections" });
    await nav.getByRole("link", { name: "Export books", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/companies/${id}/export$`));
    await expect(page.getByRole("heading", { name: "Export the books", level: 1 })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Export books", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(page.getByText(SENTENCE)).toBeVisible();
    await expect(page.getByText("The file is not encrypted", { exact: false })).toBeVisible();
    await expect(page.getByRole("heading", { name: "What is not in the file" })).toBeVisible();
    // the GST records are in the copy now: the old "not included yet" line is gone and what does not exist is named instead
    await expect(page.getByText("GST data not included yet", { exact: false })).toHaveCount(0);
    await expect(page.getByText("e-way bill", { exact: false }).first()).toBeVisible();
    await expect(page.getByText("The GST records the company has entered", { exact: false })).toBeVisible();
    await expect(page.getByText("No copy has been downloaded yet.")).toBeVisible();
    await expect(page.locator("main")).not.toContainText(/compliant|legally sufficient/i);

    // ---- the download over HTTP: headers, then the ZIP -------------------------------------------------------------------
    const href = await page.getByRole("link", { name: "Download the books (ZIP)" }).getAttribute("href");
    expect(href).toBe(`/companies/${id}/export/download`);
    const response = await page.request.get(href!);
    expect(response.status()).toBe(200);
    const headers = response.headers();
    expect(headers["content-type"]).toContain("application/zip");
    expect(headers["content-disposition"]).toMatch(
      /^attachment; filename="khata-grid-export-books-co-\d+-\d{4}-\d{2}-\d{2}\.zip"$/,
    );
    expect(headers["cache-control"]).toContain("no-store");
    expect(headers["x-content-type-options"]).toBe("nosniff");
    const zipBytes = Buffer.from(await response.body());
    // The route sets Content-Length, but the production server may re-frame the response (chunked or encoded); check it only
    // when it is present and the body was not re-encoded.
    if (headers["content-length"] !== undefined && headers["content-encoding"] === undefined) {
      expect(Number(headers["content-length"])).toBe(zipBytes.length);
    }
    expect(zipBytes.length).toBeGreaterThan(0);

    const files = readZip(zipBytes);
    const names = [...files.keys()];
    expect(names.slice(0, 2)).toEqual(["README.txt", "manifest.json"]);
    for (const expected of [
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
      "items.csv",
      "stock_movements.csv",
      "stock_adjustment_lines.csv",
      "gst_registration.csv",
      "gst_ledgers.csv",
      "tax_rates.csv",
      "party_tax_details.csv",
      "trial_balance_2025-26.csv",
      "audit_log.csv",
      "members.csv",
    ]) {
      expect(names, `${expected} is in the ZIP`).toContain(expected);
    }
    expect(new Set(names).size, "no two entries share a name").toBe(names.length);
    for (const n of names)
      expect(n, "a plain file name, no folder and no dots-and-slashes").toMatch(/^[A-Za-z0-9_.-]+$/);

    // ---- the manifest ------------------------------------------------------------------------------------------------------
    const manifest = JSON.parse(files.get("manifest.json")!.toString("utf8")) as {
      statement: string;
      company_name: string;
      exported_at_utc: string;
      exported_at_ist: string;
      files: { name: string; rows: number | null; bytes: number; sha256: string }[];
      not_included: string[];
    };
    expect(manifest.statement).toBe(SENTENCE);
    expect(manifest.company_name).toBe(name);
    expect(manifest.exported_at_utc).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(manifest.exported_at_ist).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+05:30$/);
    expect(manifest.not_included.join(" ")).not.toContain("GST data not included yet");
    expect(manifest.not_included.join(" ")).toMatch(/e-way bill/);
    expect(manifest.not_included.join(" ")).not.toMatch(/compliant|legally sufficient/i);
    const listed = manifest.files.map((f) => f.name);
    expect(listed).toEqual(names.filter((n) => n !== "manifest.json")); // the manifest cannot hold its own hash
    for (const f of manifest.files) {
      const data = files.get(f.name)!;
      expect(f.bytes, `${f.name}: size`).toBe(data.length);
      expect(f.sha256, `${f.name}: SHA-256`).toBe(createHash("sha256").update(data).digest("hex"));
      if (f.name.endsWith(".csv"))
        expect(f.rows, `${f.name}: rows in the manifest`).toBe(parseCsv(data.toString("utf8")).length - 1);
    }
    expect(files.get("README.txt")!.toString("utf8")).toContain(SENTENCE);

    // ---- what is in it -------------------------------------------------------------------------------------------------------
    const csv = (file: string) => parseCsv(files.get(file)!.toString("utf8"));
    const lines = csv("voucher_lines.csv");
    expect(
      lines.some((r) => r.includes("1234.50")),
      "the posted journal's amount, as exact text",
    ).toBe(true);
    expect(csv("vouchers.csv").length - 1).toBe(1); // the one journal
    // this company never recorded GST: the five GST files exist and hold only their column headings
    for (const gstFile of [
      "gst_registration.csv",
      "gst_ledgers.csv",
      "tax_rates.csv",
      "party_tax_details.csv",
      "invoice_tax_lines.csv",
    ]) {
      expect(csv(gstFile), gstFile).toHaveLength(1);
    }
    const tb = csv("trial_balance_2025-26.csv");
    expect(
      tb.flat().filter((c) => c === "1234.50").length,
      "debit and credit side of the trial balance",
    ).toBeGreaterThanOrEqual(2);
    expect(csv("company.csv").flat()).toContain(name);
    expect(csv("financial_years.csv").flat()).toContain("2025-26");
    expect(csv("audit_log.csv")[0]).toEqual([
      "When (IST)",
      "When (UTC)",
      "Who",
      "What",
      "Entity",
      "Amount",
      "Voucher number",
    ]);
    expect(csv("audit_log.csv").length).toBeGreaterThan(5);
    const everything = [...files.values()].map((b) => b.toString("utf8")).join("\n");
    expect(everything, "no e-mail address in the copy").not.toContain(u.email);
    expect(everything).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);

    // ---- the click in the browser: a real download with the same kind of file name -------------------------------------
    await page.goto(`/companies/${id}/export`);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("link", { name: "Download the books (ZIP)" }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^khata-grid-export-books-co-\d+-\d{4}-\d{2}-\d{2}\.zip$/);
    const saved = await download.path();
    expect(readZip(readFileSync(saved)).has("manifest.json")).toBe(true);

    // ---- each download is one event: counts only, never the data ---------------------------------------------------------
    await page.goto(`/companies/${id}/export`);
    await expect(page.getByText(/^Last downloaded .+\.$/)).toBeVisible();
    await page.goto(`/companies/${id}/audit?action=app`);
    const exported = logTable(page).getByRole("row").filter({ hasText: "audit_log audit.exported" });
    await expect(exported).toHaveCount(2); // the request and the click
    await expect(exported.first()).toContainText("Exported a copy of the company's books (ZIP of CSV files)");
    await exported
      .first()
      .getByText(/^Details:/)
      .click();
    await expect(exported.first()).toContainText("company data export");
    await expect(exported.first()).not.toContainText("1,234.50");
    await expect(exported.first()).not.toContainText("1234.50");

    // ---- refused: a request the browser marks as cross-site is the same 404 ----------------------------------------------
    // maxRetries: Playwright retries only a reset connection (ECONNRESET); a reused keep-alive socket that the server closed
    // after the long export request reset this refused GET once in a full gate run (2026-12-10). A refused GET is safe to repeat.
    const crossSite = await page.request.get(href!, { headers: { "Sec-Fetch-Site": "cross-site" }, maxRetries: 3 });
    expect(crossSite.status()).toBe(404);
    await page.goto(`/companies/${id}/audit?action=app`);
    await expect(logTable(page).getByRole("row").filter({ hasText: "audit_log audit.exported" })).toHaveCount(2); // no event for a refusal

    // ---- a phone does not scroll sideways ---------------------------------------------------------------------------------
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto(`/companies/${id}/export`);
    await expect(page.getByRole("heading", { name: "Export the books", level: 1 })).toBeVisible();
    await noSidewaysScroll(page);

    expect(problems.filter((p) => !/404|Failed to load resource/.test(p))).toEqual([]);
  });

  test("a Viewer sees no link and gets the same 404 as a stranger, for the page and for the download", async ({
    page,
  }) => {
    // Carol is a Viewer in Patel Hardware (no audit.view).
    await signInAndWait(page, "carol");
    const patel = company("patel").id;
    await page.goto(`/companies/${patel}`);
    const nav = page.getByRole("navigation", { name: "Company sections" });
    await expect(nav.getByRole("link", { name: "Dashboard", exact: true })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Export books", exact: true })).toHaveCount(0);
    const viewerPage = await page.goto(`/companies/${patel}/export`);
    expect(viewerPage?.status()).toBe(404);
    const viewerDownload = await page.request.get(`/companies/${patel}/export/download`);
    expect(viewerDownload.status()).toBe(404);
    expect(viewerDownload.headers()["content-type"] ?? "").not.toContain("application/zip");
  });

  test("a stranger to a company, a company that does not exist and a made-up id all get the same 404", async ({
    page,
  }) => {
    const u = await newUser("exportstranger");
    await signInWith(page, u.email, u.password);
    await expect(page).toHaveURL(/\/companies$/);
    const sharma = company("sharma").id;
    expect((await page.goto(`/companies/${sharma}/export`))?.status()).toBe(404);
    expect((await page.request.get(`/companies/${sharma}/export/download`)).status()).toBe(404);
    expect((await page.request.get(`/companies/${crypto.randomUUID()}/export/download`)).status()).toBe(404);
    expect((await page.request.get("/companies/not-a-company/export/download")).status()).toBe(404);
  });
});
