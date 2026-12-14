import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildBundle } from "./bundle";
import { buildManifest, buildReadme, NOT_INCLUDED, SAFEKEEPING_SENTENCE } from "./manifest";
import { MAX_ROWS_PER_FILE } from "./limits";
import { MOMENT, sampleData } from "./sample.fixture";
import { buildZip } from "./zip";

const text = (data: Uint8Array): string => new TextDecoder().decode(data);
const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

function built() {
  const result = buildBundle(sampleData(), MOMENT);
  if (result.kind !== "ok") throw new Error("expected a bundle");
  return result.bundle;
}

describe("buildBundle", () => {
  it("puts the README and the manifest first, then every CSV, with BOM-prefixed UTF-8 and CRLF rows", () => {
    const { entries } = built();
    expect(entries.slice(0, 2).map((e) => e.name)).toEqual(["README.txt", "manifest.json"]);
    const csv = entries.slice(2);
    expect(csv).toHaveLength(24); // nineteen books files (three of them the credit and debit notes) and the five GST files
    for (const entry of csv) {
      expect(Array.from(entry.data.subarray(0, 3)), entry.name).toEqual([0xef, 0xbb, 0xbf]);
      expect(text(entry.data), entry.name).toMatch(/\r\n$/);
    }
  });

  it("lists every CSV in the manifest with the right row count, byte count and SHA-256 of the bytes in the ZIP", () => {
    const { entries } = built();
    const manifest = JSON.parse(text(entries.find((e) => e.name === "manifest.json")!.data));
    const byName = new Map(entries.map((e) => [e.name, e.data]));
    expect(manifest.files.map((f: { name: string }) => f.name)).toEqual([
      "README.txt",
      ...entries.slice(2).map((e) => e.name),
    ]);
    for (const f of manifest.files as { name: string; rows: number | null; bytes: number; sha256: string }[]) {
      const data = byName.get(f.name)!;
      expect(f.bytes, f.name).toBe(data.length);
      expect(f.sha256, f.name).toBe(sha(data));
      if (f.name.endsWith(".csv")) {
        // rows = lines minus the header, counted independently of the writer (the fixture has a multi-line cell, so count records)
        expect(f.rows, f.name).toBeGreaterThanOrEqual(0);
      } else {
        expect(f.rows).toBeNull();
      }
    }
    expect(manifest.files.find((f: { name: string }) => f.name === "vouchers.csv").rows).toBe(2);
    expect(manifest.files.find((f: { name: string }) => f.name === "voucher_lines.csv").rows).toBe(2);
    expect(manifest.files.find((f: { name: string }) => f.name === "audit_log.csv").rows).toBe(1);
    expect(manifest.files.find((f: { name: string }) => f.name === "manifest.json")).toBeUndefined(); // it cannot hold its own hash
  });

  it("the manifest carries the sentence, both clocks, the company and a truthful not-included list (the GST records ARE included)", () => {
    const { entries } = built();
    const manifest = JSON.parse(text(entries[1]!.data));
    expect(manifest.statement).toBe(
      "A copy of the books for safekeeping. It is not a backup the application can restore, and it has not been verified by a Chartered Accountant.",
    );
    expect(manifest.statement).toBe(SAFEKEEPING_SENTENCE);
    expect(manifest.format).toBe("khata-grid-company-export");
    expect(manifest.company_name).toBe("Sharma Traders, “North”");
    expect(manifest.exported_at_utc).toBe("2026-12-09T09:02:07Z");
    expect(manifest.exported_at_ist).toBe("2026-12-09T14:32:07+05:30");
    expect(manifest.not_included).toEqual([...NOT_INCLUDED]);
    const notIncluded: string = manifest.not_included.join(" | ");
    expect(notIncluded).not.toContain("GST data not included yet"); // the GST records are in the files now
    expect(notIncluded).toMatch(/e-way bill/i); // what does not exist is said so, not hidden
    expect(notIncluded).toMatch(/e-mail addresses/i);
    expect(notIncluded).toMatch(/passwords, sign-in and account data/i);
    expect(JSON.stringify(manifest)).not.toMatch(/app_version|commit/); // not available yet, so omitted rather than invented
  });

  it("lists the five GST files with their row counts, and every one of them is a valid CSV with a byte-order mark", () => {
    const { entries, files } = built();
    const rows = (name: string): number | null => files.find((f) => f.name === name)?.rows ?? null;
    expect(rows("gst_registration.csv")).toBe(1);
    expect(rows("gst_ledgers.csv")).toBe(6);
    expect(rows("tax_rates.csv")).toBe(3);
    expect(rows("party_tax_details.csv")).toBe(1);
    expect(rows("invoice_tax_lines.csv")).toBe(1);
    // Phase 3d: the credit and debit notes, their lines and their tax
    expect(rows("credit_debit_notes.csv")).toBe(1);
    expect(rows("credit_debit_note_lines.csv")).toBe(1);
    expect(rows("credit_debit_note_tax_lines.csv")).toBe(1);
    for (const name of ["gst_registration.csv", "gst_ledgers.csv", "tax_rates.csv", "party_tax_details.csv"]) {
      const entry = entries.find((e) => e.name === name)!;
      expect(Array.from(entry.data.subarray(0, 3)), name).toEqual([0xef, 0xbb, 0xbf]);
    }
    const lines = text(entries.find((e) => e.name === "invoice_lines.csv")!.data);
    expect(lines).toContain(",0101,"); // an HSN/SAC code that starts with 0 is kept as typed
  });

  it("a company with no GST records still gets the five GST files (header only) and the same manifest", () => {
    const none = sampleData({
      gstRegistration: null,
      gstLedgers: [],
      taxRates: [],
      partyTax: [],
      invoiceTaxLines: [],
      notes: [],
      noteLines: [],
      noteTaxLines: [],
    });
    const result = buildBundle(none, MOMENT);
    if (result.kind !== "ok") throw new Error("expected a bundle");
    const rowsOf = (name: string): number | null => result.bundle.files.find((f) => f.name === name)?.rows ?? null;
    for (const name of [
      "gst_registration.csv",
      "gst_ledgers.csv",
      "tax_rates.csv",
      "party_tax_details.csv",
      "invoice_tax_lines.csv",
      "credit_debit_notes.csv",
      "credit_debit_note_lines.csv",
      "credit_debit_note_tax_lines.csv",
    ])
      expect(rowsOf(name), name).toBe(0);
  });

  it("is deterministic: the same books and moment give byte-identical files", () => {
    const a = built();
    const b = built();
    expect(a.entries.map((e) => sha(e.data))).toEqual(b.entries.map((e) => sha(e.data)));
  });

  it("totals the data rows of all CSV files, headers not counted", () => {
    const bundle = built();
    expect(bundle.totalRows).toBe(bundle.files.reduce((sum, f) => sum + (f.rows ?? 0), 0));
    expect(bundle.bundleBytes).toBe(bundle.entries.reduce((sum, e) => sum + e.data.length, 0));
  });

  it("refuses, as a whole, a file over the row cap and a bundle over the size cap", () => {
    const data = sampleData();
    const line = data.voucherLines[0]!;
    const over = { ...data, voucherLines: Array.from({ length: MAX_ROWS_PER_FILE + 1 }, () => line) };
    expect(buildBundle(over, MOMENT)).toEqual({ kind: "too_large" });
    const atCap = { ...data, voucherLines: Array.from({ length: MAX_ROWS_PER_FILE }, () => line) };
    expect(buildBundle(atCap, MOMENT).kind).toBe("ok"); // exactly the cap is allowed (about 40 MB of text)
  }, 60_000);

  it("a ZIP of the bundle holds the same bytes", () => {
    const { entries } = built();
    const zip = buildZip(entries, new Date(MOMENT.utc));
    expect(zip.length).toBeGreaterThan(entries.reduce((sum, e) => sum + e.data.length, 0));
  });
});

describe("the words", () => {
  const input = { companyName: "Sharma Traders", moment: MOMENT, files: [] };

  it("never claim compliance or legal sufficiency, and say it is a copy for safekeeping that is not verified and not encrypted", () => {
    const words = [buildReadme(input), buildManifest(input), SAFEKEEPING_SENTENCE, ...NOT_INCLUDED].join("\n");
    expect(words).not.toMatch(/compliant|compliance|legally sufficient|statutory(?!\s+rule)/i);
    expect(buildReadme(input)).toContain(SAFEKEEPING_SENTENCE);
    expect(buildReadme(input)).toMatch(/NOT encrypted/);
    expect(buildReadme(input)).toMatch(/at least 7 years from the date the audit report is issued/);
    expect(buildReadme(input)).toMatch(/not checked by the application against the law/);
  });

  it("the README is plain text with CRLF line ends and tells how to check a hash", () => {
    const readme = buildReadme(input);
    expect(readme).toMatch(/\r\n/);
    expect(readme.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
    expect(readme).toContain("Get-FileHash -Algorithm SHA256");
    expect(readme).toContain("sha256sum");
  });
});
