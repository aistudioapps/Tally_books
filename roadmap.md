# Development Roadmap

> Status: **PROPOSED (revised in Phase 0B planning)**. Each phase is small, tested, documented and separately approved. Sizes are relative (S/M/L), not dates. Decisions/questions: [docs/decisions.md](docs/decisions.md). Detailed Phase 0B plan: [docs/phase-0b-plan.md](docs/phase-0b-plan.md).
> Governing standard: [docs/DEVELOPMENT_STANDARD.md](docs/DEVELOPMENT_STANDARD.md) — **mandatory for every phase and feature.**

## Phase numbering (changed from the first draft)
The owner's plan introduces *Phase 0B* (engineering foundation + walking skeleton) and a *Phase 1: Core Accounting*. The first draft's nine phases were renumbered accordingly:

| First draft | Now |
|---|---|
| P1 Foundation | **0B** Foundation + walking skeleton |
| P2 Identity/tenancy/audit; FY part of P3 | **1A** |
| P3 Chart of accounts | **1B** |
| P4 Vouchers & posting | **1C** |
| P5 Reports | **2** |
| P6 Inventory | **3** |
| P7 GST | **4** |
| P8 Year-end | **5** |
| P9 Admin/hardening/launch | **6** |

## Dependency graph
```
P0 Assessment ─► P0B Foundation + Walking skeleton
                    │
                    ▼  PHASE 1 — CORE ACCOUNTING
                 1A Identity completion, company setup, financial years, audit infra
                    ▼
                 1B Account groups, ledgers, opening balances
                    ▼
                 1C Vouchers & double-entry posting engine
                    ▼
                 P2 Core reports ──────────────┐
                    │                          ▼
                    └──► P3 Inventory ──► P4 GST ──► P5 Year-end ──► P6 Admin, hardening, launch
```
Notes: P4 GST sales/purchase vouchers also need P3 for stock lines (GST-only service invoices could be split earlier if Q-003 allows). P5 needs P2 + P3 (closing stock). Financial years are built in **1A** (before ledgers) because opening balances, vouchers and numbering all reference them.

## Status and delivery plan (2026-11-30)
Done: 0, 0B, 1A (built and tested locally). **1B and 1C built locally on 2026-11-30** (chart of accounts D-051; vouchers and the posting engine D-053), **Phase 2 started** (Parties D-054, Day Book, Ledger statement, Trial Balance, Go-To palette); evidence and gaps: [docs/phase-1b-1c-status.md](docs/phase-1b-1c-status.md). **Still ahead: finish Phase 2 (P&L and Balance Sheet need the CA, Q-006b is not needed there), then 3, 4, 5, 6.** The product direction was reframed on 2026-11-30 after researching Vyapar next to Tally (D-052, [docs/feature-set-tally-vyapar.md](docs/feature-set-tally-vyapar.md)): **one double-entry ledger core, two ways in** (simple mode for shop owners, accountant mode for the CA). Effects on the phases below: **Phase 2 is enlarged** (parties, receive/pay money, Go-To palette), **billing (Phase 3) comes before GST (Phase 4)**, and **Q-006b (rounding of computed amounts) becomes the critical open question**. Earlier estimates and the Tally reference: [docs/tally-feature-reference.md](docs/tally-feature-reference.md) §7; reframed table: feature-set document §4. The working UI built so far can be run locally with [docs/runbooks/see-the-app.md](docs/runbooks/see-the-app.md).

**Update 2026-12-01 (owner-confirmed CA register, D-058).** Built after the register was confirmed: the rounding rule CA-12 (only the final invoice total, to the whole rupee, exactly .50 up), dates bounded to 2000-2100, the 30-character re-open reason, numbers never reassigned (counter trigger), **Profit and Loss and Balance Sheet** as a management view ([docs/features/2b-profit-loss-balance-sheet.md](docs/features/2b-profit-loss-balance-sheet.md)), **sales invoices and purchase bills without GST, stock or discounts** with ageing and a printable invoice ([docs/features/3a-invoices.md](docs/features/3a-invoices.md)), and a local **backup and restore drill** ([docs/runbooks/backup-restore.md](docs/runbooks/backup-restore.md)). **Still blocked because the register does not specify them:** GST (Q-003, CA-08, CA-13), inventory valuation (Q-002), year-end closing (Q-005), the statutory report format, retention and DPDP (CA-01, CA-10). Production also waits for the owner items in [docs/mvp-release-readiness.md](docs/mvp-release-readiness.md).

**Update 2026-12-08 (owner directions D-061, D-062, D-063).** Year-end balance forward is built (D-060). In progress under delegated execution: **(1) accounts and sign-in** - administrator-created accounts with a one-time temporary password and forced change, e-mail sign-up and password reset through any SMTP relay when the Auth server allows sign-up, administrator alerts on failures; **(2) company policies** - every open CA question gets both options behind a Settings choice, the year-end alternative (close profit to reserves) active now, tax rounding / stock valuation / negative stock / GST scope recorded until their modules exist, a minimum-7-year retention value; **(3) audit trail to the CA's description** - who (name), what (kind and amount), when, a readable viewer and CSV export, plus the "audit report issued on" date that yields the keep-until date. **Next after these:** Phase 3 stock (both valuation methods, negative-stock choice) and Phase 4 GST (both tax-rounding choices, scope choice) built behind the same settings, then Phase 6 hosted readiness with Vercel Pro and Supabase Pro already held; point-in-time backup is NOT approved and is the owner's very last decision (D-061); backups follow the 7-year rule and stay in India (D-063).

**Update 2026-12-09.** Phase 3b (items and perpetual stock, D-064) is built locally and passed the full local gate (`pnpm verify`, 63 browser tests); valuation rules are not CA-verified. Phase 4 (GST, D-065) is built locally and passed the gate too (not CA-verified; no tax rule is built in), and a whole-company data export (D-066) gives an Owner a dated ZIP copy of the books for the 7-year safekeeping. Also built locally since: quotations/sales orders/purchase orders (D-067, non-posting), a performance baseline with the first fixes (D-069: permissions evaluated once per statement; the whole-company export was too slow above about 50,000 lines: fixed by D-072 up to its cap of about 88,000 voucher lines, the cap itself is the owner's call), and credit/debit notes (D-068). Not built: delivery notes, godowns, notes that increase an amount. Next: Phase 6 hosted readiness when the owner sends the prompt (any Vercel or Supabase action needs the owner's explicit approval), the export snapshot and its limits, and the CA's verification of every rule. Quotations, orders, credit/debit notes and godowns from the original Phase 3 list are not built.

## Phase gating (build standard §1 and §7)
A phase starts only when (1) its feature spec ([docs/templates/feature-spec.md](docs/templates/feature-spec.md)) is approved by the owner, (2) every `Q-xxx` it *needs* is resolved or an explicitly approved assumption is logged, and (3) the previous phase's exit evidence is recorded. Each phase's "Exit" below is **evidence-based** (test output, CI run, drill record) — never an assertion.

---

## Phase 0 — Assessment & documentation · S — **done**, revised during 0B planning
Exit met: repository assessed, eight documents written, decisions logged.

## Phase 0B — Engineering foundation + walking skeleton · M/L — **COMPLETE 2026-11-27 (queue items Q0–Q7, delegated execution D-026; see the prompts.md log). Not yet run in real CI (no remote).** — *local tooling only; existing Supabase Pro and Vercel Free, no additional spending, no deployment (D-018)*
Steps A–F and the walking skeleton are specified in [docs/phase-0b-plan.md](docs/phase-0b-plan.md): source control · Next.js scaffold · PostgreSQL/Prisma foundation · Money module · security foundation · CI/quality checks · skeleton (real sign-in → my companies → select → membership verified server-side → read protected company record → cross-company access test).
Needs from owner: Q-015/Q-016 only when the GitHub remote is created (Step A prepares the plan; CI workflows are authored and locally validated first).
Exit: every acceptance criterion of the plan met with evidence; skeleton E2E and isolation tests pass against real Postgres + real Supabase Auth locally; INV-06 and INV-10 have named passing tests.
**Not in this phase:** any accounting module, staging/production deployment, paid services.

## Phase 1 — Core Accounting

### 1A — Identity completion, company setup, financial years, audit infrastructure · M — *needs: 0B, Q-007 (retention/audit-trail rules); FY states kept neutral to Q-005* — **IMPLEMENTED LOCALLY 2026-11-29, PARTIAL against the original scope** (MFA for Owner/Admin and Auth-account creation for invitees are NOT built; SD-02/SD-13 open; CI never run). Evidence and the full gap list: [docs/phase-1a-release-readiness.md](docs/phase-1a-release-readiness.md); spec: [docs/features/1a-identity-company-fy-audit.md](docs/features/1a-identity-company-fy-audit.md).
Invitations, role/permission catalogue and role management, MFA for Owner/Admin, company creation via `app.create_company()` (company + Owner membership + seeded roles/groups/voucher types in one transaction), company switcher polish, last-owner rule, audit log infrastructure (DB triggers + app events) and viewer stub, **financial years** (April–March default, overlap exclusion constraint, states `open`/`locked` only — the `closed` state and year-end are Phase 5, Q-005), security headers baseline.
Exit: auto-generated RLS isolation matrix over every tenant table; role/permission matrix tests; audit capture tests.

### 1B — Chart of accounts · M — *needs: 1A; **opening balances wait for Q-017**; default tree provisional until CA-05* — **BUILT LOCALLY 2026-11-30 (D-051)**
Account groups (tree, per company, class never mixed), ledgers, a **provisional** starter chart (Tally-style structure, not CA-reviewed), protections (nothing is deleted, only deactivated; no cycles; a group is deactivated only when empty). **Opening balances are not built** (Q-017, CA-06).
Exit: gate tests for the new tables (RLS catalogue, isolation matrix, permission matrix, definer allowlist), the chart-of-accounts DB tests and the browser journey pass; CA review of the default groups recorded (CA-05) before it stops being provisional.

### 1C — Vouchers & double-entry posting engine · L — *needs: 1B, Q-006a (entry scale rule), Q-008 (numbering); correction model settled by D-008* — **BUILT LOCALLY 2026-11-30 (D-053; numbering and role defaults provisional)**
Voucher types Payment, Receipt, Contra, Journal (manual amounts only — **no computed/rounded amounts**); draft CRUD (drafts editable); guided + keyboard entry; `post_voucher()`, numbering, idempotency; **reversal + replacement voucher** (original preserved, linked); FY-lock enforcement; immutability and deferred balance triggers; audit.
Exit: INV-01…INV-05 and INV-08 have named DB-level tests incl. concurrent posting; property tests on balance; E2E draft → post → reverse → replace.

## Phase 2 — Core books, parties and money in/out · M/L — *needs: 1C* (enlarged 2026-11-30, D-052)
Daybook, ledger statement, Trial Balance, P&L and Balance Sheet **without stock** (clearly labelled), drill-down from any figure to its voucher, exports (PDF/CSV with formula-injection guard). **Added:** Parties (a friendly view over ledgers under debtors/creditors), **Receive money / Pay money** screens posting Receipt and Payment vouchers (manual amounts only, so not blocked by Q-006b), party statement and balances, Go-To command palette.
Exit: reconciliation tests (TB Dr = Cr, A = L + E incl. profit, statements tie to TB, drafts excluded); CA-verified golden dataset; performance baseline on seeded volume (Q-011).

## Phase 3 — Items, stock and billing · L — *needs: 1C, Q-002 (valuation; owner leans moving weighted average — not approved), **Q-006b (rounding; critical)***
**Billing before GST (D-052):** sales/purchase invoices, quotations, orders, credit/debit notes, due dates and ageing, a permission to hide cost and profit from staff. Units, stock groups/items, godowns; stock movements atomic with posted vouchers (INV-11); valuation per Q-002; purchase/sales vouchers with stock lines; stock reports; closing stock into P&L/BS.
Exit: stock value reconciles to ledger postings; negative-stock policy tested.

## Phase 4 — GST · L — *needs: Phase 3 (stock lines), Q-003, Q-006b (rounding policy + test cases), CA-supplied rules*
GST masters (effective-dated rates, HSN/SAC), party GSTIN/state, place of supply, CGST/SGST/IGST/cess in a domain module, GST on sales/purchase/notes, summaries/exports per approved scope.
Exit: CA-signed-off test cases; no rule implemented without a written specification.

## Phase 5 — Year-end closing & carry-forward · M — *needs: Phase 2, Phase 3, Q-005 (design first, approve treatment, then build)*
Closing checks, treatment per decision, FY close (adds `closed` state), re-open policy with audit, next-year initialisation.
Exit: closed-year reports re-derivable; opening of year N+1 = closing of year N (test).

## Phase 6 — Administration, hardening, launch readiness · M/L — *needs: Phases 1–5, owner approval of any paid hosting/backup plan (D-018)*
User-management polish, audit log viewer/export, per-company export, scheduled encrypted backups + restore drill runbooks, rate limits, CSP/headers hardening, penetration-test/threat-model review, load/performance tests, accessibility pass, monitoring/alerts, staging and production environments, launch checklist and rollback plan, billing if approved (Q-010).
Exit: every item of the **production release checklist (standard §6)** verified with evidence, including a tested backup *restoration*; outstanding risks recorded as accepted by the owner (decisions.md Part D).

## Cross-cutting definition of done
The Definition of Done in [docs/DEVELOPMENT_STANDARD.md §5](docs/DEVELOPMENT_STANDARD.md) applies in full to every feature of every phase (it is embedded in each feature spec). Project additions: each `INV-xx` touched has a named DB-level test · tenant-isolation and permission tests · migrations apply from scratch · no floats, no client-trusted company, no secrets · docs and decision log updated · no open `TODO`s touching money.
