/**
 * Stable `kg_*` tokens raised by the database functions (migrations 20261129*) and their user-facing messages.
 * The database never shows its own error text to users: the application maps a token to one of these constants
 * (build standard §3). A token that is not in this table, or a failure without a token, is NOT mapped: it is an
 * unexpected error and propagates to the error boundary (generic message + digest, never the text).
 */
export const KG_MESSAGES = {
  kg_not_authenticated: "Please sign in again.",
  kg_forbidden: "You do not have permission to do that.",
  kg_not_found: "That item could not be found.",
  kg_conflict: "That conflicts with something that already exists.",
  kg_limit_reached: "A limit has been reached. Contact support if you need it raised.",
  kg_last_owner: "A company must keep at least one active Owner.",
  kg_self_change: "You cannot change your own membership.",
  kg_invalid_name:
    "Enter a name of 1 to 200 characters (roles: up to 60; groups, ledgers and items: up to 100) without control characters.",
  kg_invalid_legal_name: "The legal name must be at most 200 characters without control characters.",
  kg_invalid_fy_start_month: "Choose a month from January to December.",
  kg_invalid_books_begin_date: "Enter a valid date between 2000 and 2100.",
  kg_invalid_status: "That status is not allowed here.",
  kg_invalid_permissions: "Choose permissions from the list, without duplicates.",
  kg_invalid_label: "Enter a label of 1 to 30 characters.",
  kg_invalid_dates: "Enter a start date before the end date, no more than 732 days apart, between 2000 and 2100.",
  kg_invalid_reason: "The reason must be at most 500 characters.",
  kg_reason_required: "Re-opening a locked financial year needs a written reason of at least 30 characters.",
  kg_invalid_email: "Enter a valid e-mail address.",
  kg_invalid_argument: "That request is not valid.",
  kg_fy_overlap: "That financial year overlaps an existing one of this company.",
  kg_invalid_nature: "Choose a class: asset, liability, income or expense.",
  kg_invalid_code: "A code is 1 to 20 letters, digits, dots, dashes or slashes and starts with a letter or digit.",
  kg_invalid_description: "The description must be at most 200 characters without control characters.",
  kg_nature_mismatch:
    "A group and everything under it must be of the same class (asset, liability, income or expense).",
  kg_parent_inactive: "The parent group is inactive. Re-activate it first.",
  kg_group_cycle: "A group cannot be moved under itself or under one of its own sub-groups.",
  kg_group_too_deep: "Groups can be nested at most 10 levels deep.",
  kg_group_not_empty: "Deactivate or move the sub-groups and ledgers inside this group first.",
  kg_group_inactive: "That group is inactive. Choose an active group or re-activate it first.",
  kg_system_protected: "That group is protected and cannot be renamed, moved or deactivated.",
  kg_chart_not_empty: "The starter chart can only be loaded into a company that has no groups or ledgers yet.",
  kg_no_delete: "Accounts are never deleted. Deactivate them instead.",
  kg_number_never_reused: "A voucher number is never reassigned or reused.",
  kg_immutable: "That field cannot be changed.",
  kg_invalid_party_kind: "Choose customer, supplier or neither.",
  kg_voucher_immutable: "A posted voucher cannot be changed. Reverse it instead; the original is kept.",
  kg_voucher_unbalanced:
    "The voucher does not balance: total debits must equal total credits, with at least two lines.",
  kg_no_financial_year: "No financial year covers that date. Create one first.",
  kg_fy_locked: "That financial year is locked. Re-open it or choose a date in an open year.",
  kg_invalid_voucher_type: "Choose a voucher type: payment, receipt, contra or journal.",
  kg_invalid_date: "Enter a valid date between 2000 and 2100.",
  kg_invalid_narration: "A narration is at most 500 characters (200 per line) without control characters.",
  kg_invalid_lines: "Each line needs a ledger. A voucher can have at most 200 lines.",
  kg_invalid_amount:
    "Enter each amount with at most two decimals, greater than zero, on either the debit or the credit side.",
  kg_ledger_inactive: "A ledger in this voucher is inactive. Choose an active ledger.",
  kg_not_reversible: "Only a posted voucher that is not itself a reversal can be reversed.",
  kg_already_reversed: "That voucher has already been reversed.",
  kg_original_not_reversed: "The original voucher must be reversed before its replacement can be posted.",
  kg_replacement_exists: "That voucher already has a replacement.",
  kg_invalid_number_format: "A prefix is up to 10 letters, digits, slashes, dashes or underscores; digits is 1 to 10.",
  kg_line_amount_inexact:
    "A line amount (quantity x rate) must be exact to the paisa and is never rounded. Change the quantity or the rate so the product has at most two decimals.",
  kg_line_amount_zero: "Each line amount (quantity x rate) must be greater than zero.",
  kg_invoice_total_zero: "The invoice total is zero after rounding to the whole rupee. Add or increase a line.",
  kg_round_off_ledger_required:
    "This invoice needs a rounding adjustment. Choose the Round Off ledger first, then save again.",
  kg_invalid_invoice_kind: "Choose a sales invoice or a purchase bill.",
  kg_invalid_party: "Choose an active customer or supplier from your parties.",
  kg_invalid_due_date: "Enter a valid due date between 2000 and 2100, not before the invoice date.",
  kg_invalid_reference: "A party reference is at most 60 characters without control characters.",
  kg_invalid_notes: "Notes are at most 500 characters without control characters.",
  kg_invalid_invoice_lines:
    "An invoice needs 1 to 100 lines, each with a description, a quantity, a rate and a ledger.",
  kg_invalid_line_description: "Each line needs a description of 1 to 200 characters without control characters.",
  kg_invalid_quantity: "A quantity must be greater than zero, with at most three decimals.",
  kg_invalid_rate: "A rate must be zero or more, with at most two decimals.",
  kg_mfa_required:
    "Two-step verification is required for your role. Open Account > Two-step verification, then try again.",
  kg_invitation_invalid: "This invitation is not valid for this account, has expired, or has already been used.",
  kg_fy_not_locked: "The audit report date can be recorded only for a locked financial year. Lock the year first.",
  kg_invalid_policy: "That is not an allowed choice for this setting.",
  kg_invalid_retention: "Keep records for a whole number of years, at least 7 and at most 100.",
  kg_policy_locked:
    "The year-end treatment cannot be changed once a financial year has been locked or a closing journal exists. The stock valuation method, the negative-stock choice and the Inventory ledger cannot be changed once any stock has been posted.",
  kg_closing_required:
    "This company closes its years with a closing journal. Use the Year-end page to close and lock this year.",
  kg_closing_not_enabled:
    "This company's year-end treatment is balance forward, so no closing journal is posted. Change the treatment in Settings first.",
  kg_closing_voucher_protected:
    "A year-end closing journal cannot be reversed or replaced on its own. Re-open the financial year instead.",
  kg_invalid_reserves_ledger:
    "Choose an active ledger of a liability or capital group to receive the profit or loss of the year.",
  kg_nothing_to_close: "No income or expense ledger has a balance in this year, so there is nothing to close.",
  kg_drafts_in_year: "Post or discard every draft voucher dated in this year before closing it.",
  kg_next_year_missing: "Create the next financial year first: it must start the day after this one ends.",
  kg_too_many_closing_lines:
    "More than 199 income and expense ledgers have a balance in this year, which is more than one closing journal can hold. Contact support.",
  // Items and perpetual stock (Phase 3b, D-064).
  kg_negative_stock:
    "There is not enough stock for that: it would take an item below zero. Receive the stock first, or allow negative stock in Settings.",
  kg_stock_ledgers_required:
    "Choose this company's Inventory, Cost of goods sold and Stock adjustment ledgers first (Settings, Stock ledgers), then try again.",
  kg_stock_ledger_reserved:
    "The Inventory ledger carries stock postings only. Use an item line for stock, or choose another ledger.",
  kg_invalid_stock_ledger:
    "Inventory must be an active asset ledger and Cost of goods sold an active expense ledger. The Inventory ledger cannot also be used as one of the other two.",
  kg_invalid_stock_lines:
    "A stock adjustment needs 1 to 100 lines, each with an item, In or Out, a quantity, and (for stock coming in) a total value.",
  kg_stock_value_zero:
    "This adjustment has nothing to post. Stock coming in needs a value, and stock going out needs a known cost.",
  kg_item_inactive: "An item in this document is inactive. Choose an active item or re-activate it first.",
  kg_item_in_use: "That item already has stock history, so its unit cannot be changed.",
  kg_invalid_unit: "A unit is 1 to 10 characters without control characters (for example pcs, kg or box).",
  // GST on invoices and bills (Phase 4). Working rules, not CA-verified.
  kg_invalid_registration: "Choose Regular, Composition or Unregistered as the GST registration type.",
  kg_invalid_state: "Choose a state or union territory from the list (a two-digit GST state code).",
  kg_invalid_gstin:
    "A GSTIN is 15 characters in the GSTIN pattern, and its first two digits must be the state code you chose. The check digit is not verified here.",
  kg_invalid_tax_rate:
    "A tax rate needs a name of 1 to 40 characters and a percentage from 0 to 100 (up to 3 decimals).",
  kg_tax_rate_inactive: "A tax rate in this document is inactive. Choose an active rate or re-activate it first.",
  kg_invalid_hsn: "An HSN or SAC code is 4, 6 or 8 digits.",
  kg_gst_not_registered:
    "This company is not set up to charge GST. Set the registration to Regular with a GSTIN (Settings, GST), or remove the tax rates from the lines.",
  kg_gst_ledgers_required:
    "Choose this company's GST ledgers first (Settings, GST: output CGST, SGST and IGST, and input CGST, SGST and IGST), then try again.",
  kg_invalid_gst_ledger:
    "Output GST ledgers must be active liability ledgers and input GST ledgers active asset ledgers, all six different from each other.",
  // Quotations, sales orders and purchase orders (Phase 3c): business documents that never post.
  kg_invalid_document_kind: "Choose a quotation, a sales order or a purchase order.",
  kg_invalid_document_lines: "A document needs 1 to 100 lines, each with a description, a quantity and a rate.",
  kg_invalid_valid_until:
    "Enter a valid-until date between 2000 and 2100, not before the quotation date. Only a quotation has one.",
  kg_invalid_delivery_date:
    "Enter a delivery date between 2000 and 2100, not before the order date. Only an order has one.",
  kg_document_party_kind: "A quotation or a sales order is for a customer, and a purchase order is for a supplier.",
  kg_document_status: "That is not possible for this document in its current state.",
  kg_document_immutable: "An issued document cannot be changed. Revise it instead: the original is kept.",
  kg_document_reason_required: "Cancelling needs a written reason of at least 10 characters.",
  kg_document_not_expired: "A quotation can be marked expired only after its valid-until date has passed.",
  kg_revision_exists: "This document already has a revision in progress. Open it, or discard it, first.",
  kg_already_converted:
    "An invoice or bill draft was already created from this document. Discard that draft first to create another.",
  kg_document_ledger_required: "Choose the ledger that the lines of the new invoice or bill are posted to.",
  kg_document_total_zero: "The total is zero after rounding to the whole rupee. Add or increase a line.",
  // Credit notes and debit notes (Phase 3d, D-068): structure only, not CA-verified.
  kg_note_original_unavailable:
    "The invoice or bill this note answers must be posted and not reversed. A draft, a discarded or a reversed one cannot have a note.",
  kg_note_date_before_original: "A credit or debit note cannot be dated before the invoice or bill it answers.",
  kg_note_lines_invalid:
    "A credit or debit note needs 1 to 100 lines, each answering a line of the original: goods by quantity, or an allowance by amount.",
  kg_note_exceeds_original:
    "That is more than is left on the original. The notes together cannot exceed the quantity or the amount of an invoice or bill line.",
  kg_note_amount_on_stock_line:
    "A supplier price reduction on stocked goods is not supported yet. Send the goods back by quantity instead.",
  kg_note_reason_required: "Give a reason of 5 to 200 characters, without control characters.",
  kg_original_has_notes:
    "This invoice or bill has credit or debit notes that are not reversed. Reverse the notes first, then reverse the invoice or bill.",
} as const;

export type KgToken = keyof typeof KG_MESSAGES;
const TOKENS = Object.keys(KG_MESSAGES) as KgToken[];

/** Finds a known `kg_*` token anywhere in an error (Prisma wraps the database message several levels deep). */
export function kgTokenOf(error: unknown): KgToken | null {
  const seen = new Set<unknown>();
  const text: string[] = [];
  const walk = (value: unknown, depth: number): void => {
    if (value == null || depth > 4 || seen.has(value)) return;
    if (typeof value === "string") {
      text.push(value);
      return;
    }
    if (typeof value !== "object") return;
    seen.add(value);
    const e = value as { message?: unknown; meta?: unknown; cause?: unknown };
    walk(e.message, depth + 1);
    walk(e.meta, depth + 1);
    walk(e.cause, depth + 1);
    if (e.meta && typeof e.meta === "object") for (const v of Object.values(e.meta)) walk(v, depth + 1);
  };
  walk(error, 0);
  const haystack = text.join("\n");
  // longest first, so kg_invalid_name cannot be shadowed by a shorter prefix
  return [...TOKENS].sort((a, b) => b.length - a.length).find((t) => haystack.includes(t)) ?? null;
}

export type ActionResult<T = undefined> = { ok: true; value: T } | { ok: false; token: KgToken; error: string };

export function refused(token: KgToken): { ok: false; token: KgToken; error: string } {
  return { ok: false, token, error: KG_MESSAGES[token] };
}
