/**
 * The manifest and the README of the whole-company export (D-063). Pure text builders. Both say plainly what the bundle is
 * and is not: a COPY OF THE BOOKS FOR SAFEKEEPING, not a backup the application can restore, not verified by a Chartered
 * Accountant, not encrypted. Neither makes any statement of legal compliance.
 */
import type { ExportMoment } from "./types";

/** The sentence the owner asked for, word for word. It appears on the export page, in the manifest and in the README. */
export const SAFEKEEPING_SENTENCE =
  "A copy of the books for safekeeping. It is not a backup the application can restore, and it has not been verified by a Chartered Accountant.";

export const MANIFEST_FORMAT = "khata-grid-company-export";
export const MANIFEST_FORMAT_VERSION = 1;

/** What the bundle does not hold. Shown in the manifest, the README and on the export page. */
export const NOT_INCLUDED: readonly string[] = [
  "E-invoice (IRN, QR code) and e-way bill data, GST returns and anything filed on the GST portal: the application creates none of these, so there is nothing to copy. The GST records the application does hold are in the files.",
  "Attachments and documents (the application holds none).",
  "Passwords, sign-in and account data, e-mail addresses and user ids.",
  "The before and after values of each audited change (audit_log.csv has the layout of the audit page: when, who, what, amount).",
  "The permissions held by each role (see the Roles page of the application).",
  "Settings that only shape future entries: voucher number prefixes and counters, the Round Off ledger and the stock ledger choices (their effects are in the vouchers).",
  "Internal working tables of stock (the FIFO layers and counters): the stock movements are the record.",
  "Invitations, sessions and every other company's data.",
  "Reports other than the trial balance (profit and loss, balance sheet, ledger statements and the GST working paper can be produced again from the vouchers and the GST records).",
];

/** How to read the files, in the manifest and the README. */
export const READING_NOTES: readonly string[] = [
  "Every file is UTF-8 with a byte-order mark; rows end with a carriage return and a line feed. Open them in a spreadsheet or any text editor.",
  "Amounts are decimal text exactly as stored (rupees and paise, never rounded); quantities have three decimals; dates are YYYY-MM-DD; times are India time with the +05:30 offset unless a column says UTC.",
  "A cell that began with =, +, -, @, a tab or a carriage return has one apostrophe added in front so a spreadsheet cannot run it as a formula. Remove that apostrophe to see the original text.",
  "Draft and discarded vouchers are included and marked by the Status column. The trial balance files count posted vouchers only.",
  "A posted voucher is never edited: a correction is a reversal voucher and a replacement voucher, both listed (see the reversal and replacement columns of vouchers.csv).",
  "Id columns are internal references that join the files (for example the Voucher id of voucher_lines.csv is the Id of vouchers.csv). They are not account or user ids.",
  "GST: a tax rate is a percentage with three decimals (18.000). The tax of each invoice is in invoice_tax_lines.csv, one row per invoice and rate with CGST, SGST and IGST in columns; the tax of a single line is in invoice_lines.csv only for invoices saved under the 'Round each tax line' option. GSTINs, state codes and HSN/SAC codes are text: a spreadsheet may drop a leading zero when it opens the file, the file itself keeps it. The GST working rules in the application have not been verified by a Chartered Accountant.",
  "Credit notes and debit notes: credit_debit_notes.csv lists them (the invoice or bill each is against, the reason, the amounts), credit_debit_note_lines.csv their lines and credit_debit_note_tax_lines.csv their tax by rate. A note is also an ordinary voucher, listed in vouchers.csv and voucher_lines.csv, and its goods movements are in stock_movements.csv. A note reduces the invoice or bill it is against; the invoice or bill itself is never changed. The note rules have not been verified by a Chartered Accountant.",
];

export interface ManifestFile {
  readonly name: string;
  readonly description: string;
  /** Data rows (header not counted); `null` for a text file that has no rows. */
  readonly rows: number | null;
  readonly bytes: number;
  /** Lower-case hexadecimal SHA-256 of the file's bytes. */
  readonly sha256: string;
}

export interface ManifestInput {
  readonly companyName: string;
  readonly moment: ExportMoment;
  readonly files: readonly ManifestFile[];
}

/** `manifest.json`: stable key order, two-space indent, a final newline. A file cannot hold its own hash, so it is not listed. */
export function buildManifest(input: ManifestInput): string {
  const manifest = {
    format: MANIFEST_FORMAT,
    format_version: MANIFEST_FORMAT_VERSION,
    generator: "Khata Grid",
    statement: SAFEKEEPING_SENTENCE,
    company_name: input.companyName,
    exported_at_utc: input.moment.utc,
    exported_at_ist: input.moment.ist,
    files: input.files.map((f) => ({
      name: f.name,
      description: f.description,
      rows: f.rows,
      bytes: f.bytes,
      sha256: f.sha256,
    })),
    not_included: [...NOT_INCLUDED],
    notes: [
      ...READING_NOTES,
      "manifest.json itself is not listed in files (a file cannot hold its own hash). Compute a file's SHA-256 and compare it with the value above to check that it was not changed.",
    ],
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** `README.txt`: the same facts in words for the person who opens the ZIP without any software of ours. */
export function buildReadme(input: ManifestInput): string {
  const lines: string[] = [
    "KHATA GRID - A COPY OF THE BOOKS FOR SAFEKEEPING",
    "",
    `Company: ${input.companyName}`,
    `Copied on: ${input.moment.ist} (India time), ${input.moment.utc} (UTC)`,
    "",
    SAFEKEEPING_SENTENCE,
    "",
    "WHAT IS IN THIS FILE",
    ...input.files.map((f) => `- ${f.name}${f.rows === null ? "" : ` (${f.rows} rows)`}: ${f.description}`),
    "- manifest.json: the list of files with their row counts, sizes and SHA-256 values.",
    "",
    "WHAT IS NOT IN THIS FILE",
    ...NOT_INCLUDED.map((n) => `- ${n}`),
    "",
    "HOW TO READ THE FILES",
    ...READING_NOTES.map((n) => `- ${n}`),
    "",
    "HOW TO CHECK THE FILES",
    "- Unzip the file, then compute the SHA-256 of each file and compare it with the value in manifest.json.",
    "- Windows PowerShell: Get-FileHash -Algorithm SHA256 .\\vouchers.csv",
    "- Linux or macOS: sha256sum vouchers.csv",
    "",
    "KEEPING THIS COPY",
    "- The Chartered Accountant's answer, as relayed to the owner of the application and not checked by the application against the law: books, vouchers, invoices, the audit trail and GST records are kept for at least 7 years from the date the audit report is issued, longer if the company's own policy says so. The date recorded for each year is in financial_years.csv.",
    "- The copy may be kept on a server in India, for example at the office of the company's Chartered Accountant.",
    "- This file is NOT encrypted: anyone who holds it can read the books. Keep it on an encrypted disk.",
    "- Keep copies in more than one place, and take a new copy after each audit report is issued and at least once a year.",
    "",
  ];
  return lines.join("\r\n");
}
