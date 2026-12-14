/**
 * The rows of the whole-company export as the database read hands them over (company export, D-063). Plain data, no
 * behaviour. EVERY amount and quantity is the DECIMAL TEXT PostgreSQL produced (`numeric::text`), never a JavaScript number;
 * dates are `YYYY-MM-DD`; instants are India time with the offset (`2026-12-09T14:32:07+05:30`). A person is only ever a
 * NAME (or `null` when no person is recorded): no user id and no e-mail address is read at all.
 */
import type { CsvCell } from "@/lib/csv";
import type { CompanyPolicies } from "@/modules/policies";
import type { TrialBalance } from "@/modules/reports";

export interface CompanyProfileRow {
  name: string;
  legalName: string | null;
  baseCurrency: string;
  fyStartMonth: number;
  booksBeginDate: string | null;
  isActive: boolean;
  createdAtIst: string;
}

export interface YearRow {
  id: string;
  label: string;
  startDate: string;
  endDate: string;
  status: string;
  statusReason: string | null;
  statusChangedAtIst: string | null;
  statusChangedBy: string | null;
  auditReportIssuedOn: string | null;
  keepUntil: string | null;
}

export interface GroupRow {
  id: string;
  parentId: string | null;
  name: string;
  path: string | null;
  nature: string;
  isSystem: boolean;
  isActive: boolean;
  createdAtIst: string;
  createdBy: string | null;
}

export interface LedgerRow {
  id: string;
  groupId: string;
  groupPath: string | null;
  name: string;
  code: string | null;
  description: string | null;
  partyKind: string | null;
  isActive: boolean;
  createdAtIst: string;
  createdBy: string | null;
}

export interface OpeningRow {
  yearLabel: string;
  voucherId: string;
  voucherNumber: string | null;
  voucherStatus: string;
  voucherDate: string;
  reversed: boolean;
  ledgerId: string;
  ledgerName: string;
  debit: string;
  credit: string;
}

export interface VoucherRow {
  id: string;
  type: string;
  number: string | null;
  date: string;
  yearLabel: string | null;
  status: string;
  narration: string | null;
  replacesId: string | null;
  reversesId: string | null;
  reversedById: string | null;
  reversalReason: string | null;
  reversedAtIst: string | null;
  reversedBy: string | null;
  isYearEndClosing: boolean;
  createdAtIst: string;
  createdBy: string | null;
  postedAtIst: string | null;
  postedBy: string | null;
  discardedAtIst: string | null;
  discardedBy: string | null;
}

export interface VoucherLineRow {
  voucherId: string;
  voucherNumber: string | null;
  voucherType: string;
  voucherDate: string;
  voucherStatus: string;
  lineNo: number;
  ledgerId: string;
  ledgerName: string;
  debit: string;
  credit: string;
  lineKind: string;
  narration: string | null;
}

export interface InvoiceRow {
  voucherId: string;
  kind: string;
  number: string | null;
  date: string;
  status: string;
  partyId: string;
  partyName: string;
  dueDate: string | null;
  partyReference: string | null;
  notes: string | null;
  subtotal: string;
  roundOff: string;
  total: string;
  /** The GST snapshot saved with the invoice (workstream H). All of it is empty/false/"0.00" on an invoice without tax. */
  taxTotal: string;
  gstTaxed: boolean;
  taxRounding: string | null;
  placeOfSupply: string | null;
  companyGstin: string | null;
  companyState: string | null;
  partyGstin: string | null;
  partyState: string | null;
}

export interface InvoiceLineRow {
  voucherId: string;
  invoiceNumber: string | null;
  kind: string;
  lineNo: number;
  description: string;
  itemId: string | null;
  itemName: string | null;
  quantity: string;
  rate: string;
  amount: string;
  ledgerId: string;
  ledgerName: string;
  /** GST on the line (workstream H): copied onto the line when the invoice was saved; `null` on a line without a tax rate. */
  hsnSac: string | null;
  taxRateId: string | null;
  taxRateName: string | null;
  /** The percentage copied onto the line, as decimal text with three decimals ("18.000"). */
  taxRatePercent: string | null;
  /** The line's own `amount`, for a line that carries a tax rate (the taxable value of the line); `null` otherwise. */
  taxableValue: string | null;
  /** The tax of the line itself: stored only for invoices saved under "round each tax line", `null` otherwise. */
  cgst: string | null;
  sgst: string | null;
  igst: string | null;
}

export interface ItemRow {
  id: string;
  name: string;
  code: string | null;
  unit: string;
  isActive: boolean;
  saleRate: string | null;
  purchaseRate: string | null;
  onHand: string;
  stockValue: string;
  createdAtIst: string;
  createdBy: string | null;
  hsnSac: string | null;
  defaultTaxRateId: string | null;
  defaultTaxRateName: string | null;
}

export interface MovementRow {
  postingSeq: string;
  id: string;
  date: string;
  itemId: string;
  itemName: string;
  voucherId: string;
  voucherNumber: string | null;
  voucherType: string;
  lineNo: number;
  type: string;
  qtyIn: string;
  qtyOut: string;
  valueIn: string;
  valueOut: string;
  reversesId: string | null;
  recordedAtIst: string;
}

export interface AdjustmentLineRow {
  voucherId: string;
  voucherNumber: string | null;
  voucherStatus: string;
  voucherDate: string;
  lineNo: number;
  itemId: string;
  itemName: string;
  direction: string;
  quantity: string;
  value: string | null;
  reason: string | null;
}

export interface MemberRow {
  name: string | null;
  role: string | null;
  status: string;
  addedAtIst: string;
}

/** The company's GST registration as recorded (`gst_registration`, at most one row). `type` is the stored word. */
export interface GstRegistrationRow {
  type: string;
  gstin: string | null;
  stateCode: string | null;
  updatedAtIst: string;
  updatedBy: string | null;
}

/** One of the six ledgers the company chose for GST postings (`gst_settings`), by its fixed label ("Output CGST" ...). */
export interface GstLedgerRow {
  head: string;
  ledgerId: string;
  ledgerName: string;
  isActive: boolean;
}

/** A tax rate the company entered (`tax_rates`). The percentage is decimal text with three decimals ("18.000"). */
export interface TaxRateRow {
  id: string;
  name: string;
  ratePercent: string;
  isActive: boolean;
  createdAtIst: string;
  createdBy: string | null;
  updatedAtIst: string;
}

/** The GSTIN and state recorded for a party (`party_tax_details`). */
export interface PartyTaxRow {
  ledgerId: string;
  partyName: string;
  partyKind: string | null;
  gstin: string | null;
  stateCode: string | null;
  updatedAtIst: string;
  updatedBy: string | null;
}

/** The tax of one invoice at one rate (`invoice_tax_lines`): the taxable value and the CGST, SGST and IGST saved with the invoice. */
export interface InvoiceTaxLineRow {
  voucherId: string;
  invoiceNumber: string | null;
  kind: string;
  status: string;
  date: string;
  ratePercent: string;
  taxable: string;
  cgst: string;
  sgst: string;
  igst: string;
}

/**
 * A credit or debit note (`credit_debit_notes`, Phase 3d): the header with the invoice or bill it is against, the reason and the GST
 * snapshot taken over from that original. The note's voucher, postings and stock movements are in the voucher files already.
 */
export interface NoteRow {
  voucherId: string;
  kind: string;
  number: string | null;
  date: string;
  status: string;
  originalVoucherId: string;
  originalNumber: string | null;
  partyId: string;
  partyName: string;
  reason: string;
  subtotal: string;
  taxTotal: string;
  roundOff: string;
  total: string;
  gstTaxed: boolean;
  taxRounding: string | null;
  placeOfSupply: string | null;
  companyGstin: string | null;
  companyState: string | null;
  partyGstin: string | null;
  partyState: string | null;
}

/** One line of a note against one line of its original: `mode` is `quantity` (goods) or `amount` (an allowance, no quantity or rate). */
export interface NoteLineRow {
  voucherId: string;
  noteNumber: string | null;
  kind: string;
  lineNo: number;
  originalLineNo: number;
  mode: string;
  description: string;
  itemId: string | null;
  itemName: string | null;
  quantity: string | null;
  rate: string | null;
  amount: string;
  ledgerId: string;
  ledgerName: string;
  hsnSac: string | null;
  taxRateId: string | null;
  taxRateName: string | null;
  taxRatePercent: string | null;
  cgst: string | null;
  sgst: string | null;
  igst: string | null;
}

/** The tax of one note at one rate (`credit_debit_note_tax_lines`), the same shape as the tax of an invoice. */
export interface NoteTaxLineRow {
  voucherId: string;
  noteNumber: string | null;
  kind: string;
  status: string;
  date: string;
  ratePercent: string;
  taxable: string;
  cgst: string;
  sgst: string;
  igst: string;
}

/** One trial balance: a financial year and its report (posted vouchers only). */
export interface YearTrialBalance {
  yearLabel: string;
  startDate: string;
  endDate: string;
  report: TrialBalance;
}

/** What one read of the company gave. Row counts of the tables are checked against the database before and after. */
export interface ExportData {
  company: CompanyProfileRow;
  policies: CompanyPolicies;
  years: YearRow[];
  groups: GroupRow[];
  ledgers: LedgerRow[];
  openingBalances: OpeningRow[];
  vouchers: VoucherRow[];
  voucherLines: VoucherLineRow[];
  invoices: InvoiceRow[];
  invoiceLines: InvoiceLineRow[];
  items: ItemRow[];
  movements: MovementRow[];
  adjustmentLines: AdjustmentLineRow[];
  /** GST records (workstream H). Empty / `null` for a company that never recorded GST: the files then hold only their header. */
  gstRegistration: GstRegistrationRow | null;
  gstLedgers: GstLedgerRow[];
  taxRates: TaxRateRow[];
  partyTax: PartyTaxRow[];
  invoiceTaxLines: InvoiceTaxLineRow[];
  /** Credit and debit notes (Phase 3d, D-068): header, lines and tax lines. Empty for a company that raised none (header-only files). */
  notes: NoteRow[];
  noteLines: NoteLineRow[];
  noteTaxLines: NoteTaxLineRow[];
  members: MemberRow[];
  trialBalances: YearTrialBalance[];
  /** The audit trail in the existing audit CSV layout, header row first. Built chunk by chunk while reading. */
  auditCsv: CsvCell[][];
}

/** The moment of the export, in both clocks. */
export interface ExportMoment {
  /** `2026-12-09T09:02:07Z` */
  utc: string;
  /** `2026-12-09T14:32:07+05:30` */
  ist: string;
}
