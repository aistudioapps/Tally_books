# Feature Spec - Items and perpetual stock (Phase 3b)

> Written to the template `docs/templates/feature-spec.md`.

**Status:** Built 2026-12-08 under delegated execution (D-026) from decision D-064 and the brief of workstream E. **Not owner-approved as a spec and NOT verified by a Chartered Accountant.** Every valuation, costing and posting rule below is a **stated assumption, flagged "not CA-verified"**; the screens say so ("Provisional"). The database and unit tests were run; the browser tests are written and **not run** by this workstream (the lead runs the gate).
**Related:** invariants INV-01 (every posted voucher balances), INV-02 and INV-09 (reports read posted vouchers only), INV-03 and INV-04 (posted vouchers are never edited; corrections are linked reversals), INV-06 (tenant from the verified session), INV-07 (no floating point on money or quantity), INV-08 (a posted date lies in an open financial year), INV-11 (stock moves in the same transaction as the voucher) | decisions D-008, D-024, D-026, D-028, D-058, D-061, D-064 | questions Q-002 (inventory valuation: answered only provisionally by D-061/D-064), Q-006b (rounding of computed values: the half-up rounding of a cost is a stated assumption).

## 1. Objective, users, problem
Businesses that buy and sell goods need to know what stock they hold and what it cost, **inside** their books, not in a side spreadsheet. This feature adds an **item master** and **perpetual stock**: buying an item raises stock and debits the Inventory ledger; selling an item posts its cost of goods sold in the same voucher; stock counts and opening stock are entered with a **stock adjustment**; the stock report and an item's stock ledger are read from the same postings, so **the stock value equals the Inventory ledger to the paisa**. Users: an Owner/Admin/Accountant maintains items and chooses the stock ledgers; Data Entry prepares drafts; a Viewer/Auditor reads. The two company policies of D-061 (`stock_valuation`, `negative_stock`) become active.

## 2. Scope / out of scope
**In:** items (create, edit, deactivate, search, CSV); the company's three stock ledgers (choose, or create in one step); stock adjustments (draft, post, reverse, replace); item lines on purchase bills and sales invoices; the system cost of goods sold lines; the stock summary "as on" a date with its reconciliation to the Inventory ledger; an item's stock ledger with running quantity and value; CSV exports; Items and Stock in the sidebar and the Go To palette; audit labels; both valuation methods and both negative-stock choices; the lock of the two settings and of the Inventory ledger once stock exists.
**Out (not built, and the screens do not pretend otherwise):** GST or any tax on an item; batches, serial numbers, expiry; several godowns; unit conversion; stock transfers; manufacturing or bills of material; price lists; discounts; a separate closing-stock figure on the Profit and Loss and the Balance Sheet (stock appears there only through the Inventory and Cost of Goods Sold ledgers); changing the valuation method after stock exists; the dashboard (untouched).

## 3. Acceptance criteria
- **AC-1 (items)** An item has a name (1-100 characters, unique ignoring capitals), an optional code (letters, digits and `. _ / -`, up to 20, unique ignoring capitals), a unit (1-10 characters) and optional default sale and purchase rates (zero or more, at most two decimals). It is created and edited with `accounts.manage`, never deleted, only deactivated; an inactive item cannot be used on a new document but keeps its history. The unit cannot change once the item has stock history.
- **AC-2 (the stock ledgers)** A company chooses an Inventory ledger (an active asset ledger), a Cost of Goods Sold ledger (an active expense ledger) and a Stock Adjustments ledger (any active ledger) **together**, or creates the three in chosen groups in one step (`company.update`). Until chosen, no item can be bought, sold or adjusted. The Inventory ledger is never also one of the other two, and carries **stock postings only**: a plain invoice line or a voucher that names it is refused (`kg_stock_ledger_reserved`).
- **AC-3 (posting is perpetual)** A purchase bill line with an item debits Inventory at the line amount and needs no ledger. A sales invoice line with an item posts, **inside the same voucher**, one system pair Dr Cost of Goods Sold / Cr Inventory at the cost the company's method gives; the pair is flagged `stock_cost`, is shown to the person as "System: stock cost", and is **never** on the printed invoice, in its lines or in its total. A stock adjustment posts Dr Inventory / Cr Stock Adjustments for stock brought in and Dr Stock Adjustments / Cr Inventory for stock taken out.
- **AC-4 (cost, posting order)** The cost of an issue is fixed **when the voucher is posted, in posting order**, by the company's method (section 8). A document dated earlier but posted later never re-values an issue already posted. Costs are exact `numeric`, never a float, rounded half up to the paisa **only** for the cost lines.
- **AC-5 (both methods)** Weighted average and FIFO are both built and tested; the worked example (buy 10 at 100, buy 10 at 120, sell 15) costs the sale at 1,650.00 and 1,600.00 respectively.
- **AC-6 (negative stock)** `not_allowed` (default): an issue above the quantity on hand is refused with a clear message, nothing is saved, and two sessions cannot both take the last unit. `allowed`: the sale goes through, the short quantity is costed at the last known unit cost (nothing when none), the quantity and value on hand may be negative; costs are never negative.
- **AC-7 (corrections)** A posted purchase, sale or adjustment is never edited. A reversal posts the mirror movements at the **original recorded cost** (never re-valued) in the same transaction; reversing a receipt that would leave a negative quantity is refused under `not_allowed`. A replacement draft copies the item lines (or adjustment lines) of the reversed document.
- **AC-8 (the books agree)** For every date, the stock value of all items (the sum of their movements) equals the balance of the Inventory ledger (posted lines). The stock summary shows both and the difference ("Agrees: Yes" with a difference of 0.00). The Trial Balance still balances.
- **AC-9 (immutability and lock)** Stock movements cannot be edited or deleted by anyone; an item with movements cannot change unit; once a stock movement is posted, the valuation method, the negative-stock choice and the Inventory ledger cannot change (`kg_policy_locked`; the Settings panel says why).
- **AC-10 (the item's stock ledger)** An item shows every movement in posting order with quantity and value in and out and the running quantity and value after it, computed exactly; the earliest rows of a very long ledger are summarised by an opening line.
- **AC-11 (access)** Items are read with `accounts.view`; quantities, values, the stock summary and ledgers with `vouchers.view` (and `accounts.view`). Another company's item, a malformed id and a missing id are the same 404 on a page and in an export.
- **AC-12 (quantities)** A quantity has at most **three** decimals and more are refused, never rounded; a value has at most two. Both are decimal strings on the wire.
- **AC-13 (CSV)** The items register, the stock summary and an item's stock ledger export as CSV: system-made quantities and values are numbers; names, codes, units and voucher numbers are text with the spreadsheet formula-injection guard; the file name is a fixed word and a checked date.
- **AC-14 (audit and navigation)** Items, the stock settings, movements and adjustment lines are in the audit log with plain sentences; Items and Stock are in the sidebar and the Go To palette (with the permission each needs).

## 4. User journeys
**Primary.** Open Items, add "Steel rod", unit kg, rates 130 / 100. Open Stock settings and create the three ledgers in the Stock-in-hand, Direct Expenses and Indirect Expenses groups. Enter opening stock with a stock adjustment (10 kg for a total of 1,000.00) and post it. Write a purchase bill with the item (10 kg at 120.00), then a sales invoice (15 kg at 130.00): the invoice total is 1,950.00 and the books also hold the cost 1,650.00. Open the Stock summary: 5 kg worth 550.00, equal to the Inventory ledger.
**Alternate.** A sale above the stock on hand with negative stock allowed (the short quantity is costed at the last unit cost). Reversing a sale: the stock returns at its original cost. A count difference taken out with an adjustment-out (valued by the method).
**Error and recovery.** A sale above the stock on hand while not allowed: "There is not enough stock for that", the form keeps what was typed. A rate with three decimals or a quantity with four: refused inline with the exact reason. A name already used: refused with a hint. Posting before the stock ledgers are chosen: refused with the next step. Everything is one transaction: a refused post saves nothing.

## 5. UI states
**Loading** (server-rendered pages; no spinner needed, forms show "Saving...", "Posting..."); **empty** ("No items yet", "No stock yet", "No stock adjustments yet", each with its next step); **success** (fixed notices: saved, posted, reversed, replacement, item added); **validation** (inline per line with the line number, role `alert`); **permission denied** (the same generic 404 as for a missing record; no edit control is rendered for a member who cannot use it, and the database re-checks every write); **failure** (a fixed message per token, never the database text); **responsive** (list pages scroll horizontally on a phone, forms stack to one column, controls are 44px high on touch widths); **accessibility** (every control has a label, tables have captions or names, errors are announced, the combobox pickers are keyboard operable, focus is returned after an action, no colour alone carries meaning).

## 6. Data model
See `db.md` section 8. New tables `items`, `stock_settings`, `stock_sequences`, `stock_positions`, `stock_movements`, `stock_layers`, `stock_adjustment_lines`; new columns `voucher_lines.line_kind` and `invoice_lines.item_id`; the voucher type `stock_adjustment`. Constraints, triggers and row-level security are in the database first (the application role can only read); `stock_movements` is write-only-by-posting and immutable. Audit: `items`, `stock_settings`, `stock_movements`, `stock_adjustment_lines`.

## 7. API / actions contract
Module `src/modules/stock` (zod, then the definer functions): `createItem`, `updateItem`, `setItemActive` (`accounts.manage`); `setStockLedgers`, `createStockLedgers` (`company.update`); `saveAdjustmentDraft` (`vouchers.create`), `saveAndPostAdjustment` (`vouchers.post`); reads `listItems`, `getItem`, `getItemLedger`, `getStockSummary`, `getStockSettings`, `getAdjustmentFormData`, `getAdjustmentLines`. Reversal, posting, discarding and replacement of an adjustment use the voucher module (`vouchers.reverse`, `vouchers.post`, `vouchers.create`). The invoice module accepts an optional `itemId` per line. Errors are fixed tokens (`kg_negative_stock`, `kg_stock_ledgers_required`, `kg_stock_ledger_reserved`, `kg_invalid_stock_ledger`, `kg_invalid_stock_lines`, `kg_item_inactive`, `kg_item_in_use`, `kg_invalid_unit`, `kg_invalid_quantity`, `kg_policy_locked`, ...). A save of a draft takes an optional idempotency key. The company and the actor are never in a schema: TIR-066.

## 8. Business rules & calculations
All rules are **PROVISIONAL and not CA-verified**. Quantities are in thousandths, values in paise, in exact integers/`numeric`.

**8.1 The perpetual rule.** Stock is part of the books. Each stock movement is written **by the posting engine, in the same transaction as the voucher it belongs to** (INV-11): purchase of an item, sale of an item, adjustment, or the mirror movement of a reversal. The value of an item is the exact sum of its movement values, so the stock value of all items always equals the Inventory ledger of the posted stock vouchers; the engine refuses to post if the two would differ.

**8.2 The posting-order rule.** Cost is computed **when a voucher is posted**, in the order vouchers are posted (`posting_seq`, a per-company counter whose row lock serialises all stock postings of the company), not in the order of their dates. A back-dated purchase posted after a sale does not change that sale's cost. (Assumption: this is the standard perpetual rule; **not CA-verified**.)

**8.3 Weighted average (default).** An issue costs `value on hand x quantity issued / quantity on hand`, rounded half up to the paisa. **FIFO:** an issue consumes the oldest purchase layers first, each partly used layer at its own cost (half up), a fully used layer at its whole remaining value. Issuing the **whole** quantity on hand takes the **whole** value on hand under both methods (so no paisa is left behind). The cost of a sale is rounded only for the system cost lines; it is not the invoice-total rounding of CA-12.

**8.4 Negative stock.** `not_allowed` (default): an issue above the quantity on hand is refused (`kg_negative_stock`) under a row lock on the item's position. `allowed`: the quantity on hand is costed by the method, and the short part at the **last known unit cost** (the most recent purchase or opening-stock line that had a value; zero if none). The difference between that and the real cost of the later purchase is **not** adjusted: it stays on the item's value until the item is next issued out completely. (Assumption; **not CA-verified**.)

**8.5 Reversal.** The mirror movements are posted newest first at the **original recorded value**; a reversed sale returns to FIFO stock as a new layer at that value; reversing a purchase that would leave a negative quantity is refused under `not_allowed`.

**8.6 Worked examples** (the same numbers are asserted in `tests/support/stock-model.test.ts`, `tests/db/stock.test.ts`, `tests/db/stock-module.test.ts` and `tests/e2e/stock.spec.ts`).

*Example A: buy 10 at 100, buy 10 at 120, sell 15 (the sale price is 130.00 a unit, 1,950.00).*

| # | Event | Qty in | Qty out | Value in | Value out | Qty on hand | Value on hand |
|---|---|---:|---:|---:|---:|---:|---:|
| 1 | Buy 10 at 100.00 | 10 | | 1,000.00 | | 10 | 1,000.00 |
| 2 | Buy 10 at 120.00 | 10 | | 1,200.00 | | 20 | 2,200.00 |
| 3a | Sell 15, **weighted average** (2,200.00 / 20 = 110.00 a unit) | | 15 | | **1,650.00** | 5 | 550.00 |
| 3b | Sell 15, **FIFO** (10 x 100.00 + 5 x 120.00) | | 15 | | **1,600.00** | 5 | 600.00 |

Books for the sale under weighted average: Dr Customer 1,950.00 / Cr Sales 1,950.00 (the invoice); Dr Cost of Goods Sold 1,650.00 / Cr Inventory 1,650.00 (system, same voucher). Inventory ledger after all three steps: 1,000.00 + 1,200.00 - 1,650.00 = 550.00 = the value on hand. Gross margin shown by the books: 1,950.00 - 1,650.00 = 300.00 (FIFO: 350.00).

*Example B: rounding.* Buy 3 for 100.00; sell 1, 1 and 1: costs 33.33, 33.34 (66.67 / 2 = 33.335 rounds half up) and 33.33; the total is exactly 100.00 and nothing is left.

*Example C: negative stock allowed.* 20 on hand worth 2,200.00, last purchase 10 at 120.00. Sell 25: 2,200.00 for the 20 plus 5 x 120.00 = 600.00 for the 5 short = **2,800.00**; the item shows -5 worth -600.00. With `not_allowed` the sale is refused.

*Example D: posting order.* Buy 10 for 1,000.00 (posted), sell 5 (cost 500.00), then post a purchase of 10 for 1,200.00 dated BEFORE that sale: the sale keeps its cost 500.00; the next sale of 5 costs (500.00 + 1,200.00) x 5 / 15 = 566.67.

*Example E: reversal.* The sale of Example A (weighted average) is reversed after a further purchase of 10 for 2,000.00: the 15 units return at **1,650.00**, not at the new average; stock is 30 worth 4,200.00 under both methods.

**8.7 Locks.** Once a posted stock movement exists the valuation method, the negative-stock choice and the Inventory ledger cannot change. The unit of an item with movements cannot change.

## 9. Security & privacy review
**Tenant isolation:** every operation authenticates the user, re-verifies membership and permission in the database and resolves every id inside the verified company (TIR-066); row-level security is a guardrail, not a boundary. **Injection:** parameterised queries only; item text and ledger names are text in CSV with the formula guard; fixed messages, never database text; no inline style or script. **Authorization:** the application role has SELECT only on every stock table; all writes go through definer functions with `assert_actor`; movements are immutable and written only by the posting engine. **Data classification:** item names, quantities and values are business data (audited in full); no personal data is added. **Logging:** nothing is logged beyond what the audit trail records. **Caching:** pages are per-user server-rendered; CSV responses are `no-store`.

## 10. Performance & scalability
Posting takes one row lock per company (the posting-order counter) and one per item position, so concurrent stock postings of one company take turns (correct, and fine at the expected volumes; Q-011 open). Hot queries use `(company_id, item_id, posting_seq)` and `(company_id, movement_date)` indexes. The item list is capped at 10,000 rows and the pickers at 1,000 active items; an item's ledger shows the newest 500 movements (20,000 in a CSV) with an exact opening line.

## 11. Test plan (mapped to ACs and INVs)
- **Unit:** `src/lib/money/quantity.test.ts` (exact grammar, no rounding, range, no number coercion, big.js oracle), `tests/support/stock-model.test.ts` (Examples A-E), `src/modules/stock/stock.test.ts` (schemas, tokens, filters, running figures, CSV), `src/app/companies/[companyId]/stock/adjustments/adjustment-model.test.ts`, the item-line additions to `invoices/invoice-model.test.ts`, audit sentences in `src/modules/audit/describe.test.ts`, navigation in `nav-config.test.ts`, `company-destinations.test.ts`, `company-breadcrumbs.test.ts`, the policies catalogue and the vouchers model.
- **Database (real PostgreSQL):** `tests/db/stock.test.ts` (rules, both methods, negative stock, reversals, posting order, immutability, locks, concurrency, property test against the independent BigInt model), `tests/db/stock-module.test.ts` (the module and the invoice item lines through the real client), and the gate tests extended for the new tables (privileges, row-level security, isolation and permission matrices, audit, adversarial).
- **E2E (written, not run by this workstream):** `tests/e2e/stock.spec.ts` (journey and Viewer/other-company), `company-policies.spec.ts` (the badge is gone for the two stock settings), `reports-pl-bs.spec.ts` (the report note wording).
- **Manual QA:** not done.

## 12. Observability
No new logging. The audit trail records items, settings, movements and adjustment lines; a stock posting that fails returns a fixed message.

## 13. Rollout & rollback
Migration `20261203000000_items_and_stock` (forward-only; applied locally with `pnpm db:migrate`; the lead restarts the dev server). Rollback policy is forward-fix (no down-migration on data that may include posted records). Docs updated: `db.md` section 8, `docs/ca-second-options.md` rows 3 and 4, `docs/tenant-input-reviews.md` TIR-066, this spec.

## 14. Known gaps & limitations
Every rule in section 8 is an **assumption that a Chartered Accountant must verify** (see `docs/ca-second-options.md` rows 3 and 4): perpetual weighted average recomputed at each issue, FIFO layers, half-up rounding of a cost to the paisa, "issue everything takes everything", the short quantity at the last known unit cost with no later correction, reversal at the original cost, no change of method once stock exists, and the absence of a separate closing-stock figure on the reports. Not built: see section 2. A stock posting serialises all stock postings of a company. The Profit and Loss and Balance Sheet notes were reworded because stock now reaches them through the Inventory and Cost of Goods Sold ledgers. The report of a company whose Inventory and COGS ledgers sit in classes the CA classifies differently needs the CA's view. Browser tests and a manual responsive/accessibility pass are not done.

## 15. Definition of Done - verbatim from docs/DEVELOPMENT_STANDARD.md section 5
A feature is not complete merely because it works on the developer's machine. Every feature must satisfy all applicable checks. **Tick a box only with evidence** (command output, CI link, test name, file/line) written next to it; an `N/A` needs a one-line reason.

- [x] Business requirements and acceptance criteria are documented. (sections 1-3; decision D-064)
- [ ] Architecture and data model are approved. (documented in `db.md` section 8; **not approved by the owner or a CA**)
- [x] Server-side validation and business rules are implemented. (zod in `src/modules/stock/schemas.ts` and the definer functions in the migration; `tests/db/stock.test.ts`)
- [x] Authentication, authorization and tenant isolation are enforced. (TIR-066; permission, isolation and privilege matrices in `tests/db`)
- [x] Database constraints and migrations are in place. (`prisma/migrations/20261203000000_items_and_stock`; `pnpm db:drift`)
- [x] Loading, empty, success and error states are handled. (section 5; pages in `src/app/companies/[companyId]/{items,stock}`)
- [x] Unit and integration tests are written and executed. (section 11; results in section 16)
- [x] Critical end-to-end journeys are tested. (`tests/e2e/stock.spec.ts`, 2 tests, passed in the lead's `pnpm verify` of 2026-12-09: 63 browser tests passed, exit 0)
- [x] Security and privacy implications are reviewed. (section 9; TIR-066)
- [ ] Responsive behaviour and accessibility are checked. (built to section 5; **no manual or browser check yet**)
- [x] Logging and monitoring are appropriate. (section 12)
- [x] Documentation is updated. (section 13)
- [x] Linting, type checking and relevant test suites pass. (`pnpm verify` exit 0 on 2026-12-09: hygiene, format, lint, typecheck, 2202 unit (+4 expected-fail), 1167 database/Auth (6 skipped), production build, bundle scan, 63 browser E2E)
- [x] Known gaps and limitations are recorded. (section 14; `docs/ca-second-options.md`)

## 16. Evidence (filled at completion)
Filled by the final report of workstream E: see the commands and counts below. **Not run:** `pnpm verify`, `pnpm build`, `pnpm e2e`, a manual responsive/accessibility pass.
- Unit suite (`pnpm exec vitest run`): 98 files, 2,202 passed and 4 expected-fail (those four are the existing lint-guardrail expectations).
- Database suite (`pnpm exec vitest run --config vitest.db.config.ts`, real PostgreSQL): 34 files, 1,167 passed, 6 skipped, 0 failed. `tests/db/stock.test.ts` has 56 tests and `tests/db/stock-module.test.ts` 21. The first full run had one failure, `tests/db/invoices-module.test.ts` (the invoice read model now returns `itemId`/`itemName`/`itemUnit`, null for a line without an item); the test was updated and the suite re-run green after formatting.
- `pnpm exec tsc --noEmit`: clean. `pnpm exec eslint --max-warnings 0` on every file this feature created or changed: clean. `pnpm exec prettier --check` on the same files: clean.
- `pnpm db:drift`: "No difference detected" (the migration and `prisma/schema.prisma` agree).
