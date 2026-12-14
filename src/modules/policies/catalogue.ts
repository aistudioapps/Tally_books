/**
 * The company policies (D-061): where a question to the Chartered Accountant is a choice between two workable answers,
 * the product holds BOTH and a company Owner or Admin picks one in Settings. This file is the single description of
 * the settings: their keys, the allowed values, the plain-English words shown next to each option and which ones are
 * active today. It is PURE (no server code), so the Settings screen and the tests read the same list the database
 * CHECK constraints (migration 20261202000000_company_policies) were written from.
 *
 * The year-end treatment, since Phase 3b (D-064) the stock valuation method and the negative-stock choice, and since Phase 4
 * (D-065) the tax rounding and the GST scope are ALL ACTIVE: the modules read them, both options of each are built and tested.
 * The two stock settings cannot be changed once a posted stock movement exists. The tax rounding is read each time an invoice
 * with GST is saved (and stored with that invoice, so a later change never alters a saved one); the GST scope decides whether
 * the CSV working papers of the GST report exist. The retention period is a recorded value (nothing is ever deleted
 * automatically). No accounting, tax or stock behaviour is implemented in this file.
 */

export const YEAR_END_TREATMENTS = ["balance_forward", "close_to_reserves"] as const;
export const TAX_ROUNDINGS = ["invoice_total_only", "per_tax_line"] as const;
export const STOCK_VALUATIONS = ["weighted_average", "fifo"] as const;
export const NEGATIVE_STOCKS = ["not_allowed", "allowed"] as const;
export const GST_SCOPES = ["tax_invoice_only", "tax_invoice_plus_returns"] as const;

export type YearEndTreatment = (typeof YEAR_END_TREATMENTS)[number];
export type TaxRounding = (typeof TAX_ROUNDINGS)[number];
export type StockValuation = (typeof STOCK_VALUATIONS)[number];
export type NegativeStock = (typeof NEGATIVE_STOCKS)[number];
export type GstScope = (typeof GST_SCOPES)[number];

/** The policies that are a choice between two options (the sixth, the retention period, is a number). */
export const CHOICE_KEYS = [
  "year_end_treatment",
  "tax_rounding",
  "stock_valuation",
  "negative_stock",
  "gst_scope",
] as const;
export type ChoiceKey = (typeof CHOICE_KEYS)[number];
export const RETENTION_KEY = "retention_years";
export const POLICY_KEYS = [...CHOICE_KEYS, RETENTION_KEY] as const;
export type PolicyKey = (typeof POLICY_KEYS)[number];

/** The CA's answer: at least 7 years from the date the audit report is issued; a company may choose more. */
export const MIN_RETENTION_YEARS = 7;
/** A typo guard, not a rule. */
export const MAX_RETENTION_YEARS = 100;

export interface CompanyPolicies {
  yearEndTreatment: YearEndTreatment;
  taxRounding: TaxRounding;
  stockValuation: StockValuation;
  negativeStock: NegativeStock;
  gstScope: GstScope;
  retentionYears: number;
}

/** What a company without a stored row has: the same values the database column defaults give. */
export const DEFAULT_POLICIES: CompanyPolicies = {
  yearEndTreatment: "balance_forward",
  taxRounding: "invoice_total_only",
  stockValuation: "weighted_average",
  negativeStock: "not_allowed",
  gstScope: "tax_invoice_only",
  retentionYears: MIN_RETENTION_YEARS,
};

export interface PolicyOption {
  value: string;
  /** A short name for the option. */
  label: string;
  /** One plain-English line saying what the option does. */
  summary: string;
  /** The default option: the answer the owner and the Chartered Accountant already gave, or the safer one. */
  isDefault: boolean;
}

export interface ChoicePolicyDefinition {
  key: ChoiceKey;
  title: string;
  /** The question the setting answers, in one line. */
  question: string;
  /** `true` only when something in the product reads this setting today (all five are, since Phase 4). */
  active: boolean;
  /** Shown as a badge when the setting is not active yet (says when it will take effect); `null` for an active one. */
  inactiveNote: string | null;
  options: readonly [PolicyOption, PolicyOption];
}

export const CHOICE_POLICIES: readonly ChoicePolicyDefinition[] = [
  {
    key: "year_end_treatment",
    title: "Year-end treatment",
    question: "What happens to the profit or loss when a financial year is closed?",
    active: true,
    inactiveNote: null,
    options: [
      {
        value: "balance_forward",
        label: "Balance forward",
        summary:
          "Balances of assets, liabilities and capital carry into the next year; income and expenses start at zero and the profit is carried as one visible line. No closing entry is posted.",
        isDefault: true,
      },
      {
        value: "close_to_reserves",
        label: "Close to reserves",
        summary:
          "A closing journal moves the year's profit or loss into a reserves ledger you choose and locks the year. Re-opening the year reverses that journal.",
        isDefault: false,
      },
    ],
  },
  {
    key: "tax_rounding",
    title: "Tax rounding",
    question: "How are tax amounts rounded on an invoice?",
    active: true,
    inactiveNote: null,
    options: [
      {
        value: "invoice_total_only",
        label: "Invoice total only",
        summary:
          "Tax is worked out once for each rate on the invoice and rounded half-up to the paisa; only the final invoice total is rounded to the whole rupee (the rule already used for invoices).",
        isDefault: true,
      },
      {
        value: "per_tax_line",
        label: "Each tax line",
        summary:
          "The tax of each invoice line is rounded half-up to the paisa and the lines are added; then the invoice total is rounded to the whole rupee.",
        isDefault: false,
      },
    ],
  },
  {
    key: "stock_valuation",
    title: "Stock valuation",
    question: "How is the cost of stock that is sold or issued worked out?",
    active: true,
    inactiveNote: null,
    options: [
      {
        value: "weighted_average",
        label: "Weighted average",
        summary: "Each issue is valued at the running average cost of the stock held.",
        isDefault: true,
      },
      {
        value: "fifo",
        label: "First in, first out (FIFO)",
        summary: "Stock issued is valued at the cost of the oldest purchases first.",
        isDefault: false,
      },
    ],
  },
  {
    key: "negative_stock",
    title: "Negative stock",
    question: "May a sale or issue take a stock quantity below zero?",
    active: true,
    inactiveNote: null,
    options: [
      {
        value: "not_allowed",
        label: "Not allowed",
        summary: "A movement that would make a quantity negative is refused.",
        isDefault: true,
      },
      {
        value: "allowed",
        label: "Allowed",
        summary:
          "Stock can go below zero, for example when a bill is entered before the purchase. The quantity that is short is costed at the last known unit cost (nothing if the item never had one).",
        isDefault: false,
      },
    ],
  },
  {
    key: "gst_scope",
    title: "GST scope",
    question: "How much of GST does this company use?",
    active: true,
    inactiveNote: null,
    options: [
      {
        value: "tax_invoice_only",
        label: "Tax invoices only",
        summary:
          "Tax invoices are issued and the GST report is read on screen. No spreadsheet working papers are offered.",
        isDefault: true,
      },
      {
        value: "tax_invoice_plus_returns",
        label: "Tax invoices plus returns",
        summary:
          "Tax invoices plus CSV working papers for your Chartered Accountant (sales and purchase register, rate and state summary, HSN summary, 3B-style totals). They are not the GSTN upload format. E-invoicing, e-way bills and reverse charge are not built.",
        isDefault: false,
      },
    ],
  },
];

/** The sentence shown with every option that is not the default (and was not confirmed by the Chartered Accountant). */
export const NOT_VERIFIED_NOTE = "Not verified by a Chartered Accountant";

/** The Chartered Accountant's answer, in the words shown next to the retention number. */
export const RETENTION_SENTENCE =
  "Records, invoices, the audit trail and backups are kept for at least 7 years from the date the audit report is issued. You may choose a longer period. Nothing is deleted automatically: this number records your policy and is shown on the Year-end and Audit screens.";

export function choiceDefinition(key: ChoiceKey): ChoicePolicyDefinition {
  const found = CHOICE_POLICIES.find((p) => p.key === key);
  if (!found) throw new Error(`unknown policy ${key}`);
  return found;
}

/** The label of an option value, or the value itself for one that is unknown. */
export function optionLabel(key: ChoiceKey, value: string): string {
  return choiceDefinition(key).options.find((o) => o.value === value)?.label ?? value;
}

/** The current value of a choice policy. */
export function choiceValue(policies: CompanyPolicies, key: ChoiceKey): string {
  switch (key) {
    case "year_end_treatment":
      return policies.yearEndTreatment;
    case "tax_rounding":
      return policies.taxRounding;
    case "stock_valuation":
      return policies.stockValuation;
    case "negative_stock":
      return policies.negativeStock;
    case "gst_scope":
      return policies.gstScope;
  }
}

export function isPolicyKey(value: unknown): value is PolicyKey {
  return typeof value === "string" && (POLICY_KEYS as readonly string[]).includes(value);
}
