/**
 * The audit viewer's vocabulary (D-063): turns one `app.audit_log` row into what the Chartered Accountant described, in
 * words, namely WHO did it, WHAT was done (a plain sentence, plus the changed fields before and after) and WHEN (India
 * time), with the AMOUNT where the row carries one. Built to the CA's description (relayed by the owner on 2026-12-08);
 * it is not a compliance claim.
 *
 * Pure: no I/O, no framework, no database types, so it is unit-tested without a server. Everything it returns is plain
 * text that a page renders as text (React escapes it) and the CSV writer guards against spreadsheet formulas.
 *
 * Rules this file keeps:
 *  - Money stays a DECIMAL STRING end to end (the database hands amounts over as text); it is parsed and formatted only
 *    through the `Money` module, never through a JavaScript number.
 *  - An unknown action/entity pair never fails and never leaks: it gets a safe generic sentence.
 *  - E-mail addresses and secrets are never shown (D-038, D-063): hidden keys are not listed, and any value that looks
 *    like an e-mail address is replaced.
 */
import { formatInr, Money } from "@/lib/money";
import { PERMISSION_LABELS, isPermission } from "@/lib/permissions";

/** One audit row as the query layer hands it over. Every scalar in `before`/`after`/`details` is already text. */
export interface AuditRecord {
  id: string;
  /** UTC instant, `YYYY-MM-DDTHH:MM:SSZ`. */
  atUtc: string;
  source: "trigger" | "app";
  action: string;
  entityType: string;
  entityId: string | null;
  actorUserId: string | null;
  /** The actor's display name AT THE MOMENT of the event (a snapshot); `null` for the system, or for rows written before the snapshot existed. */
  actorName: string | null;
  /** The actor's name today, used only when `actorName` is `null`. */
  liveActorName: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  details: Record<string, unknown> | null;
  /** The number and type of the voucher the row belongs to (live), for lines, invoices and reversals. */
  voucherNumber: string | null;
  voucherType: string | null;
  /** The voucher's total (sum of its debit lines) as a decimal string, resolved for posted vouchers only. */
  voucherTotal: string | null;
}

export interface FieldChange {
  key: string;
  label: string;
  /** `null` = no value (an insert has no "before"; an empty value is shown as "(empty)" by the page). */
  before: string | null;
  after: string | null;
  /** A reference to another record (shown as "changed" without an internal id). */
  reference: boolean;
}

export interface DescribedEvent {
  sentence: string;
  /** The technical pair kept visible for support: `ledgers insert`, `invitations invitation.link_issued`. */
  code: string;
  /** Decimal string with two decimals, or `null`. */
  amount: string | null;
  voucherNumber: string | null;
  who: { name: string; note: string | null; system: boolean };
  changes: FieldChange[];
  /** One line for the collapsed details ("Changed: Company name, Last updated"). */
  summary: string;
}

/* ------------------------------------------------------------------------------------------------------------ */
/* Time: India Standard Time is UTC+5:30 all year (no daylight saving), so integer arithmetic is exact.            */
/* ------------------------------------------------------------------------------------------------------------ */

const IST_OFFSET_MS = 330 * 60_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const UTC_SHAPE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|\+00:00)$/;

export interface IstTime {
  /** `08 Dec 2026, 14:32 IST` */
  display: string;
  /** `2026-12-08 14:32:07` (India time, for the CSV) */
  csvIst: string;
  /** `2026-12-08T09:02:07Z` */
  utc: string;
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** A UTC instant as India time; `null` when the text is not an instant. */
export function formatIst(atUtc: string): IstTime | null {
  const m = UTC_SHAPE.exec(atUtc);
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map((part) => Number.parseInt(part, 10)) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const instant = Date.UTC(year, month - 1, day, hour, minute, second);
  if (Number.isNaN(instant)) return null;
  const ist = new Date(instant + IST_OFFSET_MS);
  const date = `${pad(ist.getUTCDate())} ${MONTHS[ist.getUTCMonth()]} ${ist.getUTCFullYear()}`;
  const clock = `${pad(ist.getUTCHours())}:${pad(ist.getUTCMinutes())}`;
  return {
    display: `${date}, ${clock} IST`,
    csvIst: `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())} ${clock}:${pad(ist.getUTCSeconds())}`,
    utc: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`,
  };
}

/* ------------------------------------------------------------------------------------------------------------ */
/* Text helpers                                                                                                   */
/* ------------------------------------------------------------------------------------------------------------ */

/** Anything a person typed (a name, a label) is shown as one short plain line. */
export function cleanText(value: unknown, max = 100): string | null {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value !== "string") return null;
  const text = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text === "") return null;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const EMAIL_LIKE = /[^\s@]+@[^\s@]+\.[^\s@]+/;

/** Words for the stored voucher types (a stored word is never shown raw). */
const KIND_WORD: Readonly<Record<string, string>> = {
  payment: "payment voucher",
  receipt: "receipt voucher",
  contra: "contra voucher",
  journal: "journal voucher",
  sales: "sales invoice",
  purchase: "purchase bill",
  stock_adjustment: "stock adjustment",
  credit_note: "credit note",
  debit_note: "debit note",
};

const TYPE_WORD: Readonly<Record<string, string>> = {
  payment: "payment",
  receipt: "receipt",
  contra: "contra",
  journal: "journal",
  sales: "sales invoice",
  purchase: "purchase bill",
  stock_adjustment: "stock adjustment",
  credit_note: "credit note",
  debit_note: "debit note",
};

/**
 * `voucher` for the four voucher types, `sales invoice` / `purchase bill` for the invoice types, `stock adjustment` for that
 * type, `credit note` / `debit note` for the two note types.
 */
function titleKind(type: string | null): string {
  return type === "sales"
    ? "sales invoice"
    : type === "purchase"
      ? "purchase bill"
      : type === "stock_adjustment"
        ? "stock adjustment"
        : type === "credit_note"
          ? "credit note"
          : type === "debit_note"
            ? "debit note"
            : "voucher";
}

function has(map: Readonly<Record<string, string>>, key: string | null): key is string {
  return key !== null && Object.hasOwn(map, key);
}

/** `snake_case` -> `Snake case`. */
export function humanize(key: string): string {
  const words = key.replaceAll(/[._]+/g, " ").trim();
  return words === "" ? key : words.charAt(0).toUpperCase() + words.slice(1);
}

/* ------------------------------------------------------------------------------------------------------------ */
/* Entities                                                                                                       */
/* ------------------------------------------------------------------------------------------------------------ */

/** What the log calls each kind of record (singular, lower case). Also the filter list of the viewer. */
export const ENTITY_LABELS: Readonly<Record<string, string>> = {
  companies: "Company",
  memberships: "Members",
  roles: "Roles",
  invitations: "Invitations",
  financial_years: "Financial years",
  account_groups: "Account groups",
  ledgers: "Ledgers",
  vouchers: "Vouchers",
  voucher_lines: "Voucher lines",
  voucher_reversals: "Voucher reversals",
  voucher_number_formats: "Voucher numbering",
  invoices: "Invoices",
  invoice_lines: "Invoice lines",
  invoice_settings: "Invoice settings",
  items: "Items",
  stock_settings: "Stock settings",
  stock_movements: "Stock movements",
  stock_adjustment_lines: "Stock adjustment lines",
  company_policies: "Company policies",
  gst_registration: "GST registration",
  gst_settings: "GST ledgers",
  tax_rates: "Tax rates",
  party_tax_details: "Party GSTIN and state",
  invoice_tax_lines: "Invoice tax lines",
  credit_debit_notes: "Credit and debit notes",
  credit_debit_note_lines: "Credit and debit note lines",
  credit_debit_note_tax_lines: "Credit and debit note tax lines",
};

export function entityLabel(entityType: string): string {
  return Object.hasOwn(ENTITY_LABELS, entityType)
    ? (ENTITY_LABELS[entityType] ?? humanize(entityType))
    : humanize(entityType);
}

/** The filter choices on the page: the usual kinds of record, in a stable order. */
export const ENTITY_FILTERS: readonly string[] = Object.keys(ENTITY_LABELS);

export const ACTION_FILTERS: readonly { value: string; label: string }[] = [
  { value: "insert", label: "Created" },
  { value: "update", label: "Changed" },
  { value: "delete", label: "Deleted" },
  { value: "app", label: "Application events" },
];

/* ------------------------------------------------------------------------------------------------------------ */
/* Fields: friendly labels, hidden keys, value formatting                                                         */
/* ------------------------------------------------------------------------------------------------------------ */

/** Never listed: internal ids, system timestamps and actors (the event itself already says who and when), secrets and personal data. */
const HIDDEN_KEYS = new Set([
  "id",
  "company_id",
  "created_at",
  "updated_at",
  "created_by",
  "updated_by",
  "posted_at",
  "posted_by",
  "discarded_at",
  "discarded_by",
  "status_changed_at",
  "status_changed_by",
  "invited_by",
  "accepted_at",
  "accepted_by",
  "revoked_at",
  "revoked_by",
  "reversed_at",
  "reversed_by",
  "idempotency_key",
  "posting_seq",
  "token_hash",
  "jwt_ipad",
  "jwt_opad",
  "email",
  "full_name",
]);

const FIELD_LABELS: Readonly<Record<string, string>> = {
  name: "Name",
  legal_name: "Legal name",
  base_currency: "Currency",
  fy_start_month: "Financial year starts in month",
  books_begin_date: "Books begin on",
  is_active: "Active",
  is_system: "System item",
  label: "Label",
  start_date: "Start date",
  end_date: "End date",
  status: "Status",
  status_reason: "Reason",
  audit_report_issued_on: "Audit report issued on",
  fy_id: "Financial year",
  parent_id: "Parent group",
  original_id: "Original voucher",
  reversal_id: "Reversal voucher",
  is_year_end_closing: "Year-end closing journal",
  nature: "Class",
  code: "Code",
  description: "Description",
  party_kind: "Party type",
  voucher_type: "Voucher type",
  voucher_date: "Date",
  number: "Number",
  narration: "Narration",
  line_no: "Line",
  debit: "Debit",
  credit: "Credit",
  kind: "Kind",
  due_date: "Due date",
  party_reference: "Party reference",
  notes: "Notes",
  subtotal: "Subtotal",
  round_off: "Round off",
  total: "Total",
  quantity: "Quantity",
  rate: "Rate",
  amount: "Amount",
  unit: "Unit",
  sale_rate: "Sale rate",
  purchase_rate: "Purchase rate",
  direction: "Direction",
  value: "Value",
  movement_date: "Movement date",
  movement_type: "Movement type",
  qty_in: "Quantity in",
  qty_out: "Quantity out",
  value_in: "Value in",
  value_out: "Value out",
  registration_type: "GST registration type",
  gstin: "GSTIN",
  state_code: "State code",
  rate_percent: "Rate (%)",
  tax_rate_percent: "Tax rate (%)",
  taxable: "Taxable value",
  cgst: "CGST",
  sgst: "SGST",
  igst: "IGST",
  tax_total: "Tax",
  gst_taxed: "GST charged",
  place_of_supply: "Place of supply",
  hsn_sac: "HSN/SAC",
  company_gstin: "Company GSTIN",
  company_state: "Company state",
  party_gstin: "Party GSTIN",
  party_state: "Party state",
  output_cgst_ledger_id: "Output CGST ledger",
  output_sgst_ledger_id: "Output SGST ledger",
  output_igst_ledger_id: "Output IGST ledger",
  input_cgst_ledger_id: "Input CGST ledger",
  input_sgst_ledger_id: "Input SGST ledger",
  input_igst_ledger_id: "Input IGST ledger",
  prefix: "Prefix",
  min_digits: "Minimum digits",
  permissions: "Permissions",
  requires_mfa: "Needs two-step verification",
  expires_at: "Expires",
  reason: "Reason",
  year_end_treatment: "Year-end treatment",
  tax_rounding: "Tax rounding",
  stock_valuation: "Stock valuation",
  negative_stock: "Negative stock",
  gst_scope: "GST scope",
  retention_years: "Keep records for (years)",
  original_line_no: "Line of the original",
  mode: "Raised by",
};

/** A label that differs by record kind. */
const ENTITY_FIELD_LABELS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  companies: { name: "Company name", is_active: "Company active" },
  roles: { name: "Role name" },
  ledgers: { name: "Ledger name", is_active: "Ledger active" },
  account_groups: { name: "Group name", is_active: "Group active" },
  financial_years: { label: "Year label", status: "Year status" },
  vouchers: { status: "Voucher status", number: "Voucher number" },
  items: { name: "Item name", code: "Item code", is_active: "Item active" },
};

export function fieldLabel(entityType: string, key: string): string {
  const own = Object.hasOwn(ENTITY_FIELD_LABELS, entityType) ? ENTITY_FIELD_LABELS[entityType] : undefined;
  if (own && Object.hasOwn(own, key)) return own[key] ?? humanize(key);
  return Object.hasOwn(FIELD_LABELS, key) ? (FIELD_LABELS[key] ?? humanize(key)) : humanize(key.replace(/_id$/, ""));
}

const MONEY_KEYS = new Set([
  "debit",
  "credit",
  "subtotal",
  "round_off",
  "total",
  "rate",
  "amount",
  "sale_rate",
  "purchase_rate",
  "value",
  "value_in",
  "value_out",
  "taxable",
  "cgst",
  "sgst",
  "igst",
  "tax_total",
]);
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A value as a person reads it. `null` = nothing to show. */
export function formatValue(key: string, value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) {
    if (key === "permissions") {
      return value
        .map((p) => (typeof p === "string" && isPermission(p) ? PERMISSION_LABELS[p] : (cleanText(p, 60) ?? "")))
        .filter((p) => p !== "")
        .join("; ");
    }
    return value
      .map((p) => cleanText(p, 60) ?? "")
      .filter((p) => p !== "")
      .join(", ");
  }
  if (typeof value === "object") return null;
  const text = cleanText(value, 200);
  if (text === null) return null;
  if (EMAIL_LIKE.test(text)) return "(e-mail hidden)";
  if (MONEY_KEYS.has(key)) {
    const parsed = Money.tryParse(text);
    return parsed.ok ? formatInr(parsed.value) : text;
  }
  if (ISO_DATE.test(text)) return readableDay(text);
  if (TIMESTAMP.test(text)) {
    const normalised = text.replace(/\.\d+/, "").replace("+00:00", "Z").replace(" ", "T");
    const ist = formatIst(normalised.endsWith("Z") ? normalised : `${normalised}Z`);
    if (ist) return ist.display;
  }
  return text;
}

/** "2026-04-01" -> "1 Apr 2026". Pure string work; anything that is not a date is returned as it is. */
export function readableDay(iso: string): string {
  const m = ISO_DATE.exec(iso);
  const month = m ? MONTHS[Number.parseInt(m[2] ?? "0", 10) - 1] : undefined;
  return m && month ? `${Number.parseInt(m[3] ?? "0", 10)} ${month} ${m[1]}` : iso;
}

const isReferenceKey = (key: string): boolean => key.endsWith("_id");

/** The columns whose value changed between two images (names only; kept for callers that need just the keys). */
export function changedKeys(before: unknown, after: unknown): string[] {
  if (!before || !after || typeof before !== "object" || typeof after !== "object") return [];
  const b = before as Record<string, unknown>;
  const a = after as Record<string, unknown>;
  return Object.keys(a)
    .filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]))
    .sort();
}

/**
 * The fields of a row for the expanded details. An update lists only the fields that changed (before and after); an
 * insert lists the values it created (after only), a delete the values it removed (before only); an application event
 * lists its recorded details. Hidden keys are never listed.
 */
export function fieldChanges(
  rec: Pick<AuditRecord, "entityType" | "source" | "action" | "before" | "after" | "details">,
): FieldChange[] {
  const out: FieldChange[] = [];
  const entity = rec.entityType;
  const push = (key: string, before: unknown, after: unknown): void => {
    if (HIDDEN_KEYS.has(key)) return;
    if (isReferenceKey(key)) {
      if (rec.action === "update")
        out.push({ key, label: fieldLabel(entity, key), before: null, after: null, reference: true });
      return;
    }
    const b = formatValue(key, before);
    const a = formatValue(key, after);
    if (b === null && a === null) return;
    out.push({ key, label: fieldLabel(entity, key), before: b, after: a, reference: false });
  };

  if (rec.source === "app") {
    for (const [key, value] of Object.entries(rec.details ?? {}).sort(([x], [y]) => x.localeCompare(y))) {
      push(key, null, typeof value === "object" && !Array.isArray(value) ? null : value);
    }
    return out;
  }
  const before = rec.before ?? {};
  const after = rec.after ?? {};
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  for (const key of keys) {
    const b = before[key];
    const a = after[key];
    if (rec.action === "update") {
      if (JSON.stringify(b) === JSON.stringify(a)) continue;
      push(key, b, a);
    } else if (rec.action === "insert") {
      push(key, null, a);
    } else {
      push(key, b, null);
    }
  }
  return out;
}

function summaryOf(rec: Pick<AuditRecord, "source" | "action">, changes: readonly FieldChange[]): string {
  if (changes.length === 0) return "No further details";
  const labels = [...new Set(changes.map((c) => c.label))];
  const shown = labels.slice(0, 4).join(", ");
  const more = labels.length > 4 ? ` and ${labels.length - 4} more` : "";
  if (rec.source === "app") return `Details: ${shown}${more}`;
  if (rec.action === "update") return `Changed: ${shown}${more}`;
  return rec.action === "insert" ? `Values: ${shown}${more}` : `Removed values: ${shown}${more}`;
}

/* ------------------------------------------------------------------------------------------------------------ */
/* Who                                                                                                            */
/* ------------------------------------------------------------------------------------------------------------ */

export function whoOf(rec: Pick<AuditRecord, "actorUserId" | "actorName" | "liveActorName">): DescribedEvent["who"] {
  if (!rec.actorUserId) return { name: "System", note: null, system: true };
  const snapshot = cleanText(rec.actorName, 100);
  if (snapshot) return { name: snapshot, note: null, system: false };
  const live = cleanText(rec.liveActorName, 100);
  if (live) return { name: live, note: "(current name)", system: false };
  return { name: "Unnamed user", note: null, system: false };
}

/* ------------------------------------------------------------------------------------------------------------ */
/* Amount                                                                                                         */
/* ------------------------------------------------------------------------------------------------------------ */

function image(rec: Pick<AuditRecord, "before" | "after">): Record<string, unknown> {
  return rec.after ?? rec.before ?? {};
}

function decimalOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const parsed = Money.tryParse(value.trim());
  return parsed.ok ? parsed.value.toString() : null;
}

/**
 * The amount a row carries, as a decimal string with two decimals: a voucher line's debit or credit, an invoice's total,
 * an invoice line's amount, and, for a POSTED voucher (and a reversal), the voucher's total. `null` for everything else.
 * Zero is "no amount".
 */
export function extractAmount(
  rec: Pick<AuditRecord, "entityType" | "before" | "after" | "voucherTotal" | "source">,
): string | null {
  if (rec.source !== "trigger") return null;
  const img = image(rec);
  let found: string | null = null;
  switch (rec.entityType) {
    case "voucher_lines": {
      const debit = decimalOf(img.debit);
      const credit = decimalOf(img.credit);
      found = debit !== null && !Money.parse(debit).isZero() ? debit : credit;
      break;
    }
    case "invoices":
      found = decimalOf(img.total);
      break;
    case "invoice_lines":
      found = decimalOf(img.amount);
      break;
    case "credit_debit_notes":
      found = decimalOf(img.total);
      break;
    case "credit_debit_note_lines":
      found = decimalOf(img.amount);
      break;
    case "stock_adjustment_lines":
      found = decimalOf(img.value);
      break;
    case "stock_movements": {
      const valueIn = decimalOf(img.value_in);
      const valueOut = decimalOf(img.value_out);
      found = valueIn !== null && !Money.parse(valueIn).isZero() ? valueIn : valueOut;
      break;
    }
    case "vouchers":
      found = rec.after?.status === "posted" ? decimalOf(rec.voucherTotal) : null;
      break;
    case "voucher_reversals":
      found = decimalOf(rec.voucherTotal);
      break;
    default:
      found = null;
  }
  if (found === null) return null;
  return Money.parse(found).isZero() ? null : found;
}

/** `1,23,456.00` for a decimal string; anything that is not an amount is returned as `null`. */
export function formatAmountText(amount: string | null): string | null {
  if (amount === null) return null;
  const parsed = Money.tryParse(amount);
  return parsed.ok ? formatInr(parsed.value) : null;
}

/* ------------------------------------------------------------------------------------------------------------ */
/* The sentence                                                                                                   */
/* ------------------------------------------------------------------------------------------------------------ */

function field(rec: Pick<AuditRecord, "before" | "after">, key: string): string | null {
  return cleanText(rec.after?.[key] ?? rec.before?.[key]);
}

const named = (phrase: string, name: string | null): string => (name ? `${phrase} ${name}` : phrase);

function voucherNumberOf(rec: Pick<AuditRecord, "entityType" | "before" | "after" | "voucherNumber">): string | null {
  const own = rec.entityType === "vouchers" ? cleanText(rec.after?.number ?? rec.before?.number, 40) : null;
  return own ?? cleanText(rec.voucherNumber, 40);
}

function togglePhrase(before: unknown, after: unknown, noun: string, name: string | null): string | null {
  if (before === false && after === true) return named(`Re-activated ${noun}`, name);
  if (before === true && after === false) return named(`Deactivated ${noun}`, name);
  return null;
}

function triggerSentence(rec: AuditRecord): string {
  const { entityType: entity, action } = rec;
  const b = rec.before ?? {};
  const a = rec.after ?? {};
  const created = action === "insert";
  const removed = action === "delete";
  switch (entity) {
    case "companies": {
      const name = field(rec, "name");
      if (created) return named("Created company", name);
      if (removed) return named("Deleted company", name);
      return togglePhrase(b.is_active, a.is_active, "company", name) ?? "Changed the company profile";
    }
    case "memberships": {
      if (created) return "Added a member to the company";
      if (removed) return "Removed a member from the company";
      if (b.role_id !== a.role_id) return "Changed role of a member";
      if (b.status !== a.status) {
        if (a.status === "suspended") return "Suspended a member";
        if (a.status === "active") return b.status === "invited" ? "Activated a member" : "Re-activated a member";
      }
      return "Changed a member";
    }
    case "roles": {
      const name = field(rec, "name");
      return named(created ? "Created role" : removed ? "Deleted role" : "Changed role", name);
    }
    case "invitations": {
      if (created) return "Invited a new member";
      if (removed) return "Deleted an invitation";
      if (a.status === "accepted") return "An invitation was accepted";
      if (a.status === "revoked") return "Revoked an invitation";
      return "Changed an invitation";
    }
    case "financial_years": {
      const label = field(rec, "label");
      if (created) return named("Created financial year", label);
      if (removed) return named("Deleted financial year", label);
      if (b.status !== a.status) {
        if (a.status === "locked") return named("Locked financial year", label);
        if (a.status === "open") return named("Re-opened financial year", label);
      }
      if (b.audit_report_issued_on !== a.audit_report_issued_on) {
        return named(
          b.audit_report_issued_on
            ? "Changed the audit report date of financial year"
            : "Recorded the audit report date of financial year",
          label,
        );
      }
      return named("Changed financial year", label);
    }
    case "account_groups": {
      const name = field(rec, "name");
      if (created) return named("Created account group", name);
      if (removed) return named("Deleted account group", name);
      return togglePhrase(b.is_active, a.is_active, "account group", name) ?? named("Changed account group", name);
    }
    case "ledgers": {
      const name = field(rec, "name");
      if (created) return named("Created ledger", name);
      if (removed) return named("Deleted ledger", name);
      const toggled = togglePhrase(b.is_active, a.is_active, "ledger", name);
      if (toggled) return toggled;
      if (b.party_kind !== a.party_kind) return named("Changed the party type of ledger", name);
      return named("Changed ledger", name);
    }
    case "vouchers": {
      const type = field(rec, "voucher_type");
      const number = voucherNumberOf(rec);
      const kind = titleKind(type);
      const draftKind = has(KIND_WORD, type) ? (KIND_WORD[type] ?? "voucher") : "voucher";
      if (created)
        return rec.after?.replaces_voucher_id
          ? `Created a replacement draft ${draftKind}`
          : `Created draft ${draftKind}`;
      if (removed) return named(`Deleted ${kind}`, number);
      if (a.status === "posted" && b.status !== "posted") return named(`Posted ${kind}`, number);
      if (a.status === "discarded" && b.status !== "discarded") return `Discarded draft ${draftKind}`;
      return named(`Edited ${kind}`, number);
    }
    case "voucher_lines": {
      const where = targetOf(rec);
      const side = lineSide(image(rec));
      if (created) return `Added a ${side} line to ${where}`;
      if (removed) return `Removed a ${side} line from ${where}`;
      return `Changed a ${side} line of ${where}`;
    }
    case "voucher_reversals": {
      const number = voucherNumberOf(rec);
      return number ? `Reversed voucher ${number}` : "Reversed a voucher";
    }
    case "voucher_number_formats": {
      const type = field(rec, "voucher_type");
      const word = has(TYPE_WORD, type) ? (TYPE_WORD[type] ?? "voucher") : "voucher";
      return `${created ? "Set" : "Changed"} the numbering format of ${word} numbers`;
    }
    case "invoices": {
      const number = voucherNumberOf(rec);
      const kind = titleKind(field(rec, "kind"));
      if (created) return named(`Saved draft ${kind}`, number);
      if (removed) return named(`Deleted ${kind}`, number);
      return named(`Changed ${kind}`, number);
    }
    case "invoice_lines": {
      const where = targetOf(rec);
      return created
        ? `Added a line to ${where}`
        : removed
          ? `Removed a line from ${where}`
          : `Changed a line of ${where}`;
    }
    case "credit_debit_notes": {
      const number = voucherNumberOf(rec);
      const kind = titleKind(field(rec, "kind"));
      if (created) return named(`Saved draft ${kind}`, number);
      if (removed) return named(`Deleted ${kind}`, number);
      return named(`Changed ${kind}`, number);
    }
    case "credit_debit_note_lines": {
      const where = targetOf(rec);
      return created
        ? `Added a line to ${where}`
        : removed
          ? `Removed a line from ${where}`
          : `Changed a line of ${where}`;
    }
    case "credit_debit_note_tax_lines": {
      const where = targetOf(rec);
      return created
        ? `Added a tax line to ${where}`
        : removed
          ? `Removed a tax line from ${where}`
          : `Changed a tax line of ${where}`;
    }
    case "invoice_settings":
      return removed ? "Removed the Round Off ledger setting" : "Chose the Round Off ledger for invoices";
    case "items": {
      const name = field(rec, "name");
      if (created) return named("Created item", name);
      if (removed) return named("Deleted item", name);
      return togglePhrase(b.is_active, a.is_active, "item", name) ?? named("Changed item", name);
    }
    case "stock_settings":
      return created
        ? "Chose the Inventory, Cost of goods sold and Stock adjustment ledgers"
        : removed
          ? "Removed the stock ledger settings"
          : "Changed the stock ledger settings";
    case "stock_movements": {
      const where = targetOf(rec);
      if (a.movement_type === "reversal" || b.movement_type === "reversal") {
        return `Put stock back at its recorded cost for ${where}`;
      }
      const moved = hasQuantity(a.qty_in ?? b.qty_in) ? "in" : "out";
      return `Recorded stock moving ${moved} for ${where}`;
    }
    case "stock_adjustment_lines": {
      const where = targetOf(rec);
      return created
        ? `Added a line to ${where}`
        : removed
          ? `Removed a line from ${where}`
          : `Changed a line of ${where}`;
    }
    case "gst_registration":
      return created
        ? "Set the GST registration"
        : removed
          ? "Removed the GST registration"
          : "Changed the GST registration";
    case "gst_settings":
      return created
        ? "Chose the six GST ledgers"
        : removed
          ? "Removed the GST ledger settings"
          : "Changed the GST ledgers";
    case "tax_rates": {
      const name = field(rec, "name");
      if (created) return named("Created tax rate", name);
      if (removed) return named("Deleted tax rate", name);
      return togglePhrase(b.is_active, a.is_active, "tax rate", name) ?? named("Changed tax rate", name);
    }
    case "party_tax_details":
      return created
        ? "Set the GSTIN and state of a party"
        : removed
          ? "Removed the GSTIN and state of a party"
          : "Changed the GSTIN and state of a party";
    case "invoice_tax_lines": {
      const where = targetOf(rec);
      return created
        ? `Added a tax line to ${where}`
        : removed
          ? `Removed a tax line from ${where}`
          : `Changed a tax line of ${where}`;
    }
    case "company_policies": {
      if (created) return "Created the company policies";
      if (removed) return "Removed the company policies";
      const labels = fieldChanges(rec).map((c) => c.label);
      return labels.length > 0 ? `Changed company policy: ${labels.join(", ")}` : "Changed a company policy";
    }
    default:
      return `${created ? "Created" : removed ? "Deleted" : "Changed"} a record (${entityLabel(entity)})`;
  }
}

/** `voucher PAY-1`, `sales invoice INV-3`, or `a draft voucher` while the voucher has no number yet. */
function targetOf(rec: Pick<AuditRecord, "entityType" | "before" | "after" | "voucherNumber" | "voucherType">): string {
  const kind = titleKind(cleanText(rec.voucherType, 20));
  const number = voucherNumberOf(rec);
  return number ? `${kind} ${number}` : `a draft ${kind}`;
}

/** A decimal-string quantity that is not zero (`"10.000"` yes, `"0.000"` no); anything that is not text is "no quantity". */
function hasQuantity(value: unknown): boolean {
  return typeof value === "string" && !/^-?0*(\.0*)?$/.test(value.trim());
}

function lineSide(img: Record<string, unknown>): "debit" | "credit" {
  const debit = decimalOf(img.debit);
  return debit !== null && !Money.parse(debit).isZero() ? "debit" : "credit";
}

const APP_SENTENCES: Readonly<Record<string, string>> = {
  "auth.sign_in": "Signed in",
  "auth.sign_out": "Signed out",
  "accounts.starter_chart_applied": "Loaded the starter chart of accounts",
  "invitation.link_issued": "Issued an invitation link",
  "audit.exported": "Exported the audit log to CSV",
};

function appSentence(rec: AuditRecord): string {
  // The company data export (src/modules/company-export) records `audit.exported` too, with this scope in its details.
  if (rec.action === "audit.exported" && rec.details?.scope === "company data export") {
    return "Exported a copy of the company's books (ZIP of CSV files)";
  }
  if (Object.hasOwn(APP_SENTENCES, rec.action)) return APP_SENTENCES[rec.action] ?? humanize(rec.action);
  return `Recorded the event ${humanize(rec.action).toLowerCase()}`;
}

/** The sentence for a row. Never throws; an unknown pair gets a generic, safe sentence. */
export function sentenceOf(rec: AuditRecord): string {
  try {
    return rec.source === "app" ? appSentence(rec) : triggerSentence(rec);
  } catch {
    return `${humanize(rec.action)} (${entityLabel(rec.entityType)})`;
  }
}

/** What a CSV row shows of an event: the sentence, the amount, the voucher number and who did it. */
export type CsvFacts = Pick<DescribedEvent, "sentence" | "amount" | "voucherNumber" | "who">;

/**
 * The four facts the audit CSVs print (the audit page's file and the whole-company export). The same functions `describeEvent`
 * uses, without the field-by-field `changes` and `summary` that only the page's expanded details show: those cost about four
 * times as much as the four facts together (measured: 40 of 51 microseconds a row) and no CSV column carries them. The one
 * exception is a company-policy row, whose sentence is built from its changed fields and still is.
 */
export function describeForCsv(rec: AuditRecord): CsvFacts {
  return {
    sentence: sentenceOf(rec),
    amount: extractAmount(rec),
    voucherNumber: voucherNumberOf(rec),
    who: whoOf(rec),
  };
}

export function describeEvent(rec: AuditRecord): DescribedEvent {
  const changes = fieldChanges(rec);
  return {
    ...describeForCsv(rec),
    code: `${rec.entityType} ${rec.action}`,
    changes,
    summary: summaryOf(rec, changes),
  };
}
