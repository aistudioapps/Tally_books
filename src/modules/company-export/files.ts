/**
 * The CSV files of the whole-company export (D-063), as rows (pure: `@/lib/csv` turns them into bytes). The same two rules
 * as every other export of the application:
 *  - an amount or a quantity is the system's decimal TEXT written as a number cell (`csvAmount`), exactly as stored (two
 *    decimals for money, three for quantities, never rounded and never a JavaScript number);
 *  - everything a person typed (names, narrations, notes, voucher numbers) is a TEXT cell, so a cell that starts with `=`,
 *    `+`, `-`, `@`, a tab or a carriage return gets a leading apostrophe when the file is written (spreadsheet formula
 *    guard). That apostrophe is the only change made to a typed value; the manifest says so.
 *
 * Every file starts with a header row. Posted, draft and discarded vouchers are all exported and marked by the Status
 * column; only the trial balance reads posted vouchers alone (and says so in its description).
 *
 * GST (workstream H): the five GST files and the GST columns of the invoice, invoice-line and item files hold the values the
 * company recorded and the invoice saved; nothing is worked out here. A GSTIN, a state code and an HSN/SAC code are TEXT cells
 * (a code that starts with 0 keeps it in the file); a tax rate percentage and every tax amount are decimal text written as a number cell.
 */
import { csvAmount, type CsvCell } from "@/lib/csv";
import { gstStateName } from "@/lib/gst/states";
import { CHOICE_KEYS, choiceDefinition, choiceValue, NOT_VERIFIED_NOTE, RETENTION_SENTENCE } from "@/modules/policies";
import { trialBalanceCsv } from "@/modules/reports";
import { trialBalanceFileName } from "./limits";
import type { ExportData } from "./types";

export interface ExportFile {
  readonly name: string;
  /** One plain sentence for the manifest and the README. */
  readonly description: string;
  /** Header row first. */
  readonly rows: CsvCell[][];
}

const EMAIL_LIKE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const yesNo = (value: boolean): string => (value ? "Yes" : "No");
/** A decimal text as a number cell, or an empty cell when the value is absent. */
const num = (text: string | null): CsvCell => (text === null ? "" : csvAmount(text));

/**
 * A person as a NAME: the name as recorded, with spaces tidied; `""` when no person is recorded (the system); a fixed
 * words when the person is known but has no usable name, and when the "name" is an e-mail address (an e-mail address is
 * never exported, even if someone typed one as their name).
 */
export function personName(raw: string | null): string {
  if (raw === null) return "";
  const name = raw
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (name === "") return "(no name recorded)";
  if (EMAIL_LIKE.test(name)) return "(name hidden: it looks like an e-mail address)";
  return Array.from(name).slice(0, 120).join("");
}

/* ------------------------------------------------------------------------------------------------------------ */
/* One builder per file                                                                                             */
/* ------------------------------------------------------------------------------------------------------------ */

export function companyRows(data: ExportData): CsvCell[][] {
  const { company, policies } = data;
  const rows: CsvCell[][] = [["Section", "Setting", "Value", "Note"]];
  rows.push(["Company", "Name", company.name, ""]);
  rows.push(["Company", "Legal name", company.legalName, ""]);
  rows.push(["Company", "Base currency", company.baseCurrency, ""]);
  rows.push(["Company", "Financial year starts in month", String(company.fyStartMonth), "1 = January, 4 = April"]);
  rows.push(["Company", "Books begin on", company.booksBeginDate, ""]);
  rows.push(["Company", "Active", yesNo(company.isActive), ""]);
  rows.push(["Company", "Created at (IST)", company.createdAtIst, ""]);
  for (const key of CHOICE_KEYS) {
    const definition = choiceDefinition(key);
    const value = choiceValue(policies, key);
    const option = definition.options.find((o) => o.value === value);
    const notes = [
      option ? option.label : "",
      option && !option.isDefault ? NOT_VERIFIED_NOTE : "",
      definition.active ? "" : (definition.inactiveNote ?? "Not active yet"),
    ].filter((note) => note !== "");
    rows.push(["Policy", definition.title, value, notes.join(". ")]);
  }
  rows.push(["Policy", "Retention period (years)", String(policies.retentionYears), RETENTION_SENTENCE]);
  return rows;
}

export function yearRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [
    [
      "Id",
      "Label",
      "Start date",
      "End date",
      "State",
      "State reason",
      "State changed at (IST)",
      "State changed by",
      "Audit report issued on",
      "Keep records until",
    ],
  ];
  for (const y of data.years) {
    rows.push([
      y.id,
      y.label,
      y.startDate,
      y.endDate,
      y.status,
      y.statusReason,
      y.statusChangedAtIst,
      personName(y.statusChangedBy),
      y.auditReportIssuedOn,
      y.keepUntil,
    ]);
  }
  return rows;
}

export function groupRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [
    ["Id", "Parent group id", "Group", "Path", "Nature", "System group", "Active", "Created at (IST)", "Created by"],
  ];
  for (const g of data.groups) {
    rows.push([
      g.id,
      g.parentId,
      g.name,
      g.path,
      g.nature,
      yesNo(g.isSystem),
      yesNo(g.isActive),
      g.createdAtIst,
      personName(g.createdBy),
    ]);
  }
  return rows;
}

export function ledgerRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [
    [
      "Id",
      "Group id",
      "Group path",
      "Name",
      "Code",
      "Description",
      "Party kind",
      "Active",
      "Created at (IST)",
      "Created by",
    ],
  ];
  for (const l of data.ledgers) {
    rows.push([
      l.id,
      l.groupId,
      l.groupPath,
      l.name,
      l.code,
      l.description,
      l.partyKind,
      yesNo(l.isActive),
      l.createdAtIst,
      personName(l.createdBy),
    ]);
  }
  return rows;
}

/** The parties are the ledgers marked as a customer or a supplier (a view over the ledgers, not a separate list). */
export function partyRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [["Ledger id", "Name", "Kind", "Code", "Group path", "Active"]];
  for (const l of data.ledgers) {
    if (l.partyKind === null) continue;
    rows.push([l.id, l.name, l.partyKind, l.code, l.groupPath, yesNo(l.isActive)]);
  }
  return rows;
}

export function openingBalanceRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [
    [
      "Financial year",
      "Voucher id",
      "Voucher number",
      "Voucher status",
      "Voucher date",
      "Reversed",
      "Ledger id",
      "Ledger",
      "Debit",
      "Credit",
    ],
  ];
  for (const o of data.openingBalances) {
    rows.push([
      o.yearLabel,
      o.voucherId,
      o.voucherNumber,
      o.voucherStatus,
      o.voucherDate,
      yesNo(o.reversed),
      o.ledgerId,
      o.ledgerName,
      csvAmount(o.debit),
      csvAmount(o.credit),
    ]);
  }
  return rows;
}

export function voucherRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [
    [
      "Id",
      "Type",
      "Number",
      "Date",
      "Financial year",
      "Status",
      "Narration",
      "Replaces voucher id",
      "Reverses voucher id",
      "Reversed by voucher id",
      "Reversal reason",
      "Reversed at (IST)",
      "Reversed by",
      "Year-end closing journal",
      "Created at (IST)",
      "Created by",
      "Posted at (IST)",
      "Posted by",
      "Discarded at (IST)",
      "Discarded by",
    ],
  ];
  for (const v of data.vouchers) {
    rows.push([
      v.id,
      v.type,
      v.number,
      v.date,
      v.yearLabel,
      v.status,
      v.narration,
      v.replacesId,
      v.reversesId,
      v.reversedById,
      v.reversalReason,
      v.reversedAtIst,
      personName(v.reversedBy),
      yesNo(v.isYearEndClosing),
      v.createdAtIst,
      personName(v.createdBy),
      v.postedAtIst,
      personName(v.postedBy),
      v.discardedAtIst,
      personName(v.discardedBy),
    ]);
  }
  return rows;
}

export function voucherLineRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [
    [
      "Voucher id",
      "Voucher number",
      "Voucher type",
      "Voucher date",
      "Voucher status",
      "Line",
      "Ledger id",
      "Ledger",
      "Debit",
      "Credit",
      "Line kind",
      "Line narration",
    ],
  ];
  for (const l of data.voucherLines) {
    rows.push([
      l.voucherId,
      l.voucherNumber,
      l.voucherType,
      l.voucherDate,
      l.voucherStatus,
      String(l.lineNo),
      l.ledgerId,
      l.ledgerName,
      csvAmount(l.debit),
      csvAmount(l.credit),
      l.lineKind,
      l.narration,
    ]);
  }
  return rows;
}

export function invoiceRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [
    [
      "Voucher id",
      "Kind",
      "Number",
      "Date",
      "Status",
      "Party ledger id",
      "Party",
      "Due date",
      "Party reference",
      "Notes",
      "Subtotal",
      "Round off",
      "Total",
      "Tax total",
      "GST taxed",
      "Tax rounding option",
      "Place of supply (state code)",
      "Place of supply (state)",
      "Company GSTIN",
      "Company state code",
      "Party GSTIN",
      "Party state code",
    ],
  ];
  for (const i of data.invoices) {
    rows.push([
      i.voucherId,
      i.kind,
      i.number,
      i.date,
      i.status,
      i.partyId,
      i.partyName,
      i.dueDate,
      i.partyReference,
      i.notes,
      csvAmount(i.subtotal),
      csvAmount(i.roundOff),
      csvAmount(i.total),
      csvAmount(i.taxTotal),
      yesNo(i.gstTaxed),
      i.taxRounding,
      i.placeOfSupply,
      gstStateName(i.placeOfSupply),
      i.companyGstin,
      i.companyState,
      i.partyGstin,
      i.partyState,
    ]);
  }
  return rows;
}

export function invoiceLineRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [
    [
      "Voucher id",
      "Invoice number",
      "Kind",
      "Line",
      "Description",
      "Item id",
      "Item",
      "Quantity",
      "Rate",
      "Amount",
      "Ledger id",
      "Ledger",
      "HSN/SAC",
      "Tax rate id",
      "Tax rate",
      "Tax rate (%)",
      "Taxable value",
      "CGST",
      "SGST",
      "IGST",
    ],
  ];
  for (const l of data.invoiceLines) {
    rows.push([
      l.voucherId,
      l.invoiceNumber,
      l.kind,
      String(l.lineNo),
      l.description,
      l.itemId,
      l.itemName,
      csvAmount(l.quantity),
      csvAmount(l.rate),
      csvAmount(l.amount),
      l.ledgerId,
      l.ledgerName,
      l.hsnSac,
      l.taxRateId,
      l.taxRateName,
      num(l.taxRatePercent),
      num(l.taxableValue),
      num(l.cgst),
      num(l.sgst),
      num(l.igst),
    ]);
  }
  return rows;
}

/** The tax of each invoice per rate, as saved with the invoice: one row per invoice and rate, CGST, SGST and IGST in columns. */
export function invoiceTaxLineRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [
    ["Voucher id", "Invoice number", "Kind", "Status", "Date", "Tax rate (%)", "Taxable value", "CGST", "SGST", "IGST"],
  ];
  for (const t of data.invoiceTaxLines) {
    rows.push([
      t.voucherId,
      t.invoiceNumber,
      t.kind,
      t.status,
      t.date,
      csvAmount(t.ratePercent),
      csvAmount(t.taxable),
      csvAmount(t.cgst),
      csvAmount(t.sgst),
      csvAmount(t.igst),
    ]);
  }
  return rows;
}

/** Credit and debit notes (Phase 3d): one row each, drafts included, with the invoice or bill it is against, the reason and the GST snapshot. */
export function noteRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [
    [
      "Voucher id",
      "Kind",
      "Number",
      "Date",
      "Status",
      "Against voucher id",
      "Against number",
      "Party ledger id",
      "Party",
      "Reason",
      "Subtotal",
      "Round off",
      "Total",
      "Tax total",
      "GST taxed",
      "Tax rounding option",
      "Place of supply (state code)",
      "Place of supply (state)",
      "Company GSTIN",
      "Company state code",
      "Party GSTIN",
      "Party state code",
    ],
  ];
  for (const n of data.notes) {
    rows.push([
      n.voucherId,
      n.kind,
      n.number,
      n.date,
      n.status,
      n.originalVoucherId,
      n.originalNumber,
      n.partyId,
      n.partyName,
      n.reason,
      csvAmount(n.subtotal),
      csvAmount(n.roundOff),
      csvAmount(n.total),
      csvAmount(n.taxTotal),
      yesNo(n.gstTaxed),
      n.taxRounding,
      n.placeOfSupply,
      gstStateName(n.placeOfSupply),
      n.companyGstin,
      n.companyState,
      n.partyGstin,
      n.partyState,
    ]);
  }
  return rows;
}

/** The lines of every note: the line of the original it is raised against, goods (quantity and rate) or an allowance (amount only). */
export function noteLineRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [
    [
      "Voucher id",
      "Note number",
      "Kind",
      "Line",
      "Against line",
      "Mode",
      "Description",
      "Item id",
      "Item",
      "Quantity",
      "Rate",
      "Amount",
      "Ledger id",
      "Ledger",
      "HSN/SAC",
      "Tax rate id",
      "Tax rate",
      "Tax rate (%)",
      "Taxable value",
      "CGST",
      "SGST",
      "IGST",
    ],
  ];
  for (const l of data.noteLines) {
    rows.push([
      l.voucherId,
      l.noteNumber,
      l.kind,
      String(l.lineNo),
      String(l.originalLineNo),
      l.mode,
      l.description,
      l.itemId,
      l.itemName,
      num(l.quantity),
      num(l.rate),
      csvAmount(l.amount),
      l.ledgerId,
      l.ledgerName,
      l.hsnSac,
      l.taxRateId,
      l.taxRateName,
      num(l.taxRatePercent),
      l.taxRateId === null ? "" : csvAmount(l.amount),
      num(l.cgst),
      num(l.sgst),
      num(l.igst),
    ]);
  }
  return rows;
}

/** The tax of each note per rate, as saved with the note: one row per note and rate, CGST, SGST and IGST in columns. */
export function noteTaxLineRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [
    ["Voucher id", "Note number", "Kind", "Status", "Date", "Tax rate (%)", "Taxable value", "CGST", "SGST", "IGST"],
  ];
  for (const t of data.noteTaxLines) {
    rows.push([
      t.voucherId,
      t.noteNumber,
      t.kind,
      t.status,
      t.date,
      csvAmount(t.ratePercent),
      csvAmount(t.taxable),
      csvAmount(t.cgst),
      csvAmount(t.sgst),
      csvAmount(t.igst),
    ]);
  }
  return rows;
}

/** The registration as recorded: one row, or only the header for a company that recorded none. */
export function gstRegistrationRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [
    ["Registration type", "GSTIN", "State code", "State", "Last changed at (IST)", "Last changed by"],
  ];
  const r = data.gstRegistration;
  if (r) rows.push([r.type, r.gstin, r.stateCode, gstStateName(r.stateCode), r.updatedAtIst, personName(r.updatedBy)]);
  return rows;
}

/** The six ledgers chosen for GST, by their fixed heads; only the header until the company chose them. */
export function gstLedgerRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [["GST head", "Ledger id", "Ledger", "Active"]];
  for (const l of data.gstLedgers) rows.push([l.head, l.ledgerId, l.ledgerName, yesNo(l.isActive)]);
  return rows;
}

export function taxRateRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [
    ["Id", "Name", "Rate (%)", "Active", "Created at (IST)", "Created by", "Last changed at (IST)"],
  ];
  for (const t of data.taxRates) {
    rows.push([
      t.id,
      t.name,
      csvAmount(t.ratePercent),
      yesNo(t.isActive),
      t.createdAtIst,
      personName(t.createdBy),
      t.updatedAtIst,
    ]);
  }
  return rows;
}

/** Only the parties that have a GSTIN or a state recorded (the others are in parties.csv). */
export function partyTaxRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [
    ["Ledger id", "Party", "Kind", "GSTIN", "State code", "State", "Last changed at (IST)", "Last changed by"],
  ];
  for (const p of data.partyTax) {
    rows.push([
      p.ledgerId,
      p.partyName,
      p.partyKind,
      p.gstin,
      p.stateCode,
      gstStateName(p.stateCode),
      p.updatedAtIst,
      personName(p.updatedBy),
    ]);
  }
  return rows;
}

export function itemRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [
    [
      "Id",
      "Name",
      "Code",
      "Unit",
      "Active",
      "Default sale rate",
      "Default purchase rate",
      "Quantity on hand",
      "Stock value",
      "Created at (IST)",
      "Created by",
      "HSN/SAC",
      "Default tax rate id",
      "Default tax rate",
    ],
  ];
  for (const i of data.items) {
    rows.push([
      i.id,
      i.name,
      i.code,
      i.unit,
      yesNo(i.isActive),
      num(i.saleRate),
      num(i.purchaseRate),
      csvAmount(i.onHand),
      csvAmount(i.stockValue),
      i.createdAtIst,
      personName(i.createdBy),
      i.hsnSac,
      i.defaultTaxRateId,
      i.defaultTaxRateName,
    ]);
  }
  return rows;
}

export function movementRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [
    [
      "Posting order",
      "Id",
      "Date",
      "Item id",
      "Item",
      "Voucher id",
      "Voucher number",
      "Voucher type",
      "Line",
      "Type",
      "Quantity in",
      "Quantity out",
      "Value in",
      "Value out",
      "Reverses movement id",
      "Recorded at (IST)",
    ],
  ];
  for (const m of data.movements) {
    rows.push([
      m.postingSeq,
      m.id,
      m.date,
      m.itemId,
      m.itemName,
      m.voucherId,
      m.voucherNumber,
      m.voucherType,
      String(m.lineNo),
      m.type,
      csvAmount(m.qtyIn),
      csvAmount(m.qtyOut),
      csvAmount(m.valueIn),
      csvAmount(m.valueOut),
      m.reversesId,
      m.recordedAtIst,
    ]);
  }
  return rows;
}

export function adjustmentLineRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [
    [
      "Voucher id",
      "Voucher number",
      "Voucher status",
      "Voucher date",
      "Line",
      "Item id",
      "Item",
      "Direction",
      "Quantity",
      "Value",
      "Reason",
    ],
  ];
  for (const a of data.adjustmentLines) {
    rows.push([
      a.voucherId,
      a.voucherNumber,
      a.voucherStatus,
      a.voucherDate,
      String(a.lineNo),
      a.itemId,
      a.itemName,
      a.direction,
      csvAmount(a.quantity),
      num(a.value),
      a.reason,
    ]);
  }
  return rows;
}

/** Names, roles and state only: no e-mail address and no user id (they are not needed to read the books). */
export function memberRows(data: ExportData): CsvCell[][] {
  const rows: CsvCell[][] = [["Name", "Role", "Status", "Added on (IST)"]];
  for (const m of data.members) rows.push([personName(m.name ?? ""), m.role, m.status, m.addedAtIst]);
  return rows;
}

/* ------------------------------------------------------------------------------------------------------------ */
/* All files, in the order they are listed                                                                           */
/* ------------------------------------------------------------------------------------------------------------ */

/** Every CSV file of the export, in a fixed order, with its description. The row count of a file is `rows.length - 1`. */
export function buildExportFiles(data: ExportData): ExportFile[] {
  const files: ExportFile[] = [
    {
      name: "company.csv",
      description: "The company profile and its policies (settings and the retention period).",
      rows: companyRows(data),
    },
    {
      name: "financial_years.csv",
      description:
        "Every financial year with its state, the date the audit report was issued and the date until which the records are to be kept, as recorded.",
      rows: yearRows(data),
    },
    {
      name: "ledger_groups.csv",
      description: "The account groups (the chart of accounts, groups).",
      rows: groupRows(data),
    },
    {
      name: "ledgers.csv",
      description: "The ledgers (the chart of accounts, accounts). Amounts are in the vouchers.",
      rows: ledgerRows(data),
    },
    {
      name: "parties.csv",
      description: "The customers and suppliers: ledgers marked as a party.",
      rows: partyRows(data),
    },
    {
      name: "opening_balances.csv",
      description:
        "The lines of the opening-balances journals (a journal dated on the first day of a financial year, narrated 'Opening balances'). They are ordinary vouchers and are also in vouchers.csv and voucher_lines.csv.",
      rows: openingBalanceRows(data),
    },
    {
      name: "vouchers.csv",
      description:
        "Every voucher of every type with its number, date, status (draft, posted or discarded), narration, reversal and replacement links, and who created and posted it and when.",
      rows: voucherRows(data),
    },
    {
      name: "voucher_lines.csv",
      description:
        "Every posting line of every voucher (debit and credit per ledger). Lines of draft and discarded vouchers are included and marked by the voucher status.",
      rows: voucherLineRows(data),
    },
    {
      name: "invoices.csv",
      description:
        "Sales invoices and purchase bills (one row each), including drafts, with the GST details saved on each: the tax total, the place of supply, the GSTINs and states, and the tax-rounding option in force when it was saved. Blank on an invoice without tax.",
      rows: invoiceRows(data),
    },
    {
      name: "invoice_lines.csv",
      description:
        "The lines of every invoice and bill, with the HSN/SAC code and the tax rate copied onto each line when it was saved. The tax of a single line (CGST, SGST, IGST) is filled only for invoices saved under the 'Round each tax line' option; the tax of every invoice is in invoice_tax_lines.csv.",
      rows: invoiceLineRows(data),
    },
    {
      name: "invoice_tax_lines.csv",
      description:
        "The tax of each invoice and bill, one row per invoice and tax rate: the taxable value and the CGST, SGST and IGST saved with the invoice. Drafts are included (see Status).",
      rows: invoiceTaxLineRows(data),
    },
    {
      name: "credit_debit_notes.csv",
      description:
        "Credit notes (against a sales invoice) and debit notes (against a purchase bill), one row each, including drafts (see Status): the invoice or bill each is against, the reason, the amounts and the GST details taken over from that invoice or bill. The note's own voucher and postings are also in vouchers.csv and voucher_lines.csv.",
      rows: noteRows(data),
    },
    {
      name: "credit_debit_note_lines.csv",
      description:
        "The lines of every credit and debit note: the line of the invoice or bill it is raised against, goods (quantity at the original rate) or an allowance (an amount only, no quantity or rate), with the tax rate and HSN/SAC copied from the original line.",
      rows: noteLineRows(data),
    },
    {
      name: "credit_debit_note_tax_lines.csv",
      description:
        "The tax of each credit and debit note, one row per note and tax rate: the taxable value and the CGST, SGST and IGST saved with the note. Drafts are included (see Status).",
      rows: noteTaxLineRows(data),
    },
    {
      name: "items.csv",
      description:
        "The items, with the quantity on hand and stock value as the application holds them, and each item's HSN/SAC code and default tax rate.",
      rows: itemRows(data),
    },
    {
      name: "stock_movements.csv",
      description:
        "The stock ledger: every stock movement in posting order (posted vouchers only; drafts move no stock).",
      rows: movementRows(data),
    },
    {
      name: "stock_adjustment_lines.csv",
      description: "The lines of stock adjustment vouchers (opening stock, count differences), including drafts.",
      rows: adjustmentLineRows(data),
    },
    {
      name: "gst_registration.csv",
      description:
        "The company's GST registration as recorded: type (regular, composition or unregistered), GSTIN and state. Only the header when none was recorded.",
      rows: gstRegistrationRows(data),
    },
    {
      name: "gst_ledgers.csv",
      description:
        "The six ledgers the company chose for GST postings (output and input CGST, SGST and IGST). Only the header until they were chosen.",
      rows: gstLedgerRows(data),
    },
    {
      name: "tax_rates.csv",
      description: "The tax rates the company entered (name, percentage, active). None is built into the application.",
      rows: taxRateRows(data),
    },
    {
      name: "party_tax_details.csv",
      description:
        "The GSTIN and state recorded for customers and suppliers. A party with none recorded is not listed.",
      rows: partyTaxRows(data),
    },
  ];
  const taken = new Set(files.map((f) => f.name));
  for (const tb of data.trialBalances) {
    const name = trialBalanceFileName(tb.yearLabel, taken);
    taken.add(name);
    files.push({
      name,
      description: `Trial balance of financial year ${tb.yearLabel} (${tb.startDate} to ${tb.endDate}). Posted vouchers only: drafts and discarded vouchers are not counted.`,
      rows: trialBalanceCsv(tb.report),
    });
  }
  files.push(
    {
      name: "audit_log.csv",
      description:
        "The audit trail, whole history, newest first: when (India time and UTC), who, what, the record kind, the amount and the voucher number. Before and after values of each change are not in this layout.",
      rows: data.auditCsv,
    },
    {
      name: "members.csv",
      description: "The people with access to the company: name, role and state. No e-mail addresses.",
      rows: memberRows(data),
    },
  );
  return files;
}
