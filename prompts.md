# Khata Grid — Claude Code Execution Prompts

**Purpose:** This file is the single execution queue for Claude Code. Read it before every task and execute only the next eligible item. The goal is a production-ready SaaS, not merely a compiling prototype.

**Project:** `d:\SSD DATA\Projects\Khata_Grid`

**Non-negotiable rule:** Work incrementally. Complete one named step, report the evidence, and STOP. Never start the next step automatically, even if the current step succeeds. Continue only after the user reviews the report and explicitly says `APPROVE NEXT STEP`.

---

## 1. How to use this file

At the start of every Claude Code session:

1. Read `CLAUDE.md`, `docs/DEVELOPMENT_STANDARD.md`, this file, `README.md`, `context.md`, `architecture.md`, `tech.md`, `db.md`, `roadmap.md`, `docs/decisions.md`, and the current phase plan.
2. Check `git status`, current branch, latest commits, and the execution status recorded in this file and `docs/phase-0b-plan.md`.
3. Identify the **first item whose status is READY**. Do not skip ahead.
4. Check that all prerequisites and required decisions are approved. If not, stop and ask only for the missing approval or clarification.
5. Execute only that item. Follow the mandatory development standard.
6. Run the checks required by that item. Do not claim a check passed unless it was actually run and its result is available.
7. Update this file and the relevant project documentation with the actual outcome. Do not rewrite historical records.
8. Provide the completion report format in Section 4 and STOP.

Do not treat approval of a plan as approval of every decision in it. Only decisions explicitly listed as approved in `docs/decisions.md` and confirmed by the user are approved.

### User commands

- `REVIEW` — explain the current state and the next proposed action; make no changes.
- `APPROVE NEXT STEP` — execute only the next READY item.
- `REVISE` — revise the proposed plan or decision; do not implement until approved.
- `STOP` — stop work immediately, preserve the current state, and report it.
- `STATUS` — report progress, pending decisions, risks, and the next eligible item.

Do not interpret silence, a successful test, or an earlier approval as permission to continue.

---

## 2. Product and engineering guardrails

### Product scope

Khata Grid is a modern, beginner-friendly, Tally-style accounting and inventory SaaS. It is a clean-room implementation: learn from common accounting workflows, but do not reverse-engineer or copy proprietary Tally formats, code, or TDL.

- Responsive web application first.
- India-first; INR default; GST-ready, but do not claim GST compliance without current-rule verification and qualified CA review.
- One company is one accounting tenant.
- A user may belong to multiple companies and switch between them.
- No CA-firm layer in MVP; keep the design extensible for a future firm-level layer.
- Full double-entry accounting.
- Perpetual inventory initially; valuation policy remains a separately gated decision.
- No paid upgrades, new spend, hosted production deployment, or external resource creation without explicit user approval.

### Approved decisions

These are the only decisions currently approved:

- **D-008:** Posted vouchers are not edited in place. Correct them with a reversal and a replacement linked to the original; preserve the original and audit history.
- **D-017:** One company per accounting tenant; users may belong to multiple companies and switch; no CA-firm layer in MVP.
- **D-018:** Existing Supabase Pro and Vercel Free are available; no additional spending or production deployment/upgrade without explicit approval.
- **D-019:** `docs/DEVELOPMENT_STANDARD.md` is mandatory.
- **D-021:** Private GitHub repository on the Free plan; use local verification/manual no-merge-on-red as the gate. Do not claim unavailable branch-protection enforcement.
- **D-025:** Mandatory stop after every implementation step.

### Decisions newly approved by the user for the next foundation work

- **D-001 — APPROVED:** Modular monolith, one application and one database. Keep clear module boundaries; do not introduce microservices without a separately approved need.
- **D-006 — APPROVED WITH AMENDMENT:** Identity and tenant authorization must be derived and verified server-side. A company identifier submitted by the browser may be used only as a *selection/request hint*, never as proof of access. For every tenant-scoped operation, the server must authenticate the user, verify current membership and required permission from trusted server-side data, and establish tenant context inside the transaction. Never trust a browser-supplied `user_id`, `company_id`, role, or permission as authorization. Do not add a blanket lint rule that prevents a legitimate company-selection input; instead prohibit tenant IDs in ordinary business mutation schemas unless the specific schema is explicitly reviewed and the server re-verifies membership.
- **D-007 — APPROVED PRINCIPLE ONLY:** Use exact decimal arithmetic for monetary values; never use JavaScript binary floating-point `number` for money calculations or persistence. PostgreSQL `NUMERIC` is the storage direction. Entry scales, computed precision, rounding modes, tax rounding and display rounding remain OPEN and must not be guessed or implemented until their respective decisions are approved.
- **D-013 — APPROVED:** Use Node.js 24 and pnpm with exact dependency version pins and a committed lockfile. Verify compatibility against the actual package versions and installed framework documentation; do not silently upgrade major versions.

Approval of these four decisions does **not** approve D-002 through D-005, D-009 through D-016, D-020, or D-022 through D-024 except where separately listed above. In particular, D-012 hosting remains deferred to Phase 6.

### Critical security model

The current proposed PostgreSQL RLS context uses transaction-local custom settings such as `app.user_id` and `app.company_id`. **These settings are not a defence against arbitrary SQL execution or a compromised application/database credential.** A database session using `app_runtime` may be able to set these values and impersonate another user or tenant.

Treat this RLS design as defence-in-depth against application mistakes and ordinary user access through correctly implemented application paths, not as an absolute boundary against SQL injection, compromised backend code, leaked database credentials, or privileged insiders.

Required controls:
- Parameterized queries; no unsafe/raw SQL except individually reviewed, narrowly scoped cases.
- Least-privilege database grants; runtime role must not administer roles, policies, schemas, or migrations.
- Runtime role must not directly write memberships or authorization roles.
- No service-role key in ordinary request handlers.
- No secrets in source control, logs, client bundles, or error messages.
- Security-definer functions require a dedicated no-login owner, fixed safe `search_path` (prefer an empty path with fully qualified object names), revoked PUBLIC execute, and narrowly granted execute rights.
- Test both expected RLS isolation and the custom-setting impersonation limitation. Document the threat model honestly.
- Keep Prisma migration metadata inaccessible to the app runtime and Supabase Data API.
- Forced RLS and migration-owner behavior must be tested before relying on it.
- Do not claim PostgreSQL RLS alone guarantees tenant isolation.

Do not make a security architecture decision silently. Record material changes and their rationale in `docs/decisions.md`.

### Accounting invariants

- Every posted voucher balances: total debits equal total credits.
- Draft vouchers do not affect posted reports.
- Posted vouchers are immutable; correct through reversal plus replacement.
- Use exact decimal arithmetic; no JavaScript float for money.
- Trial Balance, Profit & Loss, and Balance Sheet must reconcile from posted source entries.
- A payment is not automatically an expense; a receipt is not automatically income.
- Indian financial year is normally April–March, but year-end policy remains a decision.
- Opening balance treatment remains unresolved (Q-017). Do not implement an opening-balance model without approval.
- Inventory valuation and GST treatment remain unresolved until their decisions are approved.

### Stack direction (proposed; verify before implementation)

Next.js App Router, TypeScript, React, Tailwind, shadcn/ui, PostgreSQL on Supabase, Prisma, Supabase Auth, React Hook Form, Zod, decimal.js, Vitest, Playwright, GitHub and Vercel. Modular monolith.

Do not add Redis, Kafka, microservices, or other infrastructure without a demonstrated requirement and user approval. Supabase is intended for managed Postgres/Auth; the application data schema is `app`, with Prisma as the application database access/migration path. Verify all Prisma/Supabase version-specific behavior from current official documentation before implementing it.

---

## 3. Execution queue

Statuses: `DONE`, `READY`, `BLOCKED`, `PENDING APPROVAL`, `NOT STARTED`.

### Q0 — Step A closeout corrections

**Status: DONE (2026-11-26)** — closeout commit `75d97c3`; approvals reconciliation commit `d44b0dc`; baseline `0d5171f` intact; no remote, no push. Details: Section 6 and `docs/phase-0b-plan.md` (Q0 update).

The Step A work is reported complete:
- Branch `main`.
- Initial commit `0d5171f8304e206cec03906b2865c21e62c9136e`.
- 15 project files; clean working tree at the time of the report.
- No remote; no scaffold, dependencies, database, hosted Supabase/Vercel changes.
- Gitleaks 8.30.1 scanned the one-commit history and working tree with default rules and `--redact`; zero findings. Two fake secrets were detected in a throwaway repository as a control test.
- `.gitignore` was tested against sensitive and legitimate file patterns.
- The mistaken decision statuses were corrected in uncommitted files.

**Task:** Inspect the current repository and diff. Confirm the correction really changes only the intended decision statuses and related execution-plan/security-review/audit documentation. Confirm the approved list is exactly the one in this file. Confirm no unrelated or sensitive files are included. Run `git diff --check`, inspect the diff, and run a redacted Gitleaks scan on the working tree and history if available.

If the diff is safe and matches the user's approvals, create a separate descriptive commit for the Step A closeout corrections. Do not amend or rewrite the original Step A commit. Do not push to GitHub and do not create a remote.

**Acceptance:** The corrections are committed separately; commit hash and clean/dirty status are reported; original Step A commit remains intact; no remote/push occurred.

**STOP after Q0. Do not start Step B in the same run.**

### Q1 — Step B: Next.js scaffold and developer tooling

**Status: DONE (2026-11-26)** — scaffold commit `e14d538` (code/tooling/guardrails) plus a follow-up documentation commit; no push, no remote. Evidence in Section 6 and `docs/phase-0b-plan.md` (Q1 update). *Independent review 2026-11-27: delivered as described, but lint-guardrail coverage gaps were found — see the 2026-11-27 log entry; fixes are proposed separately and need approval.*

**Prerequisites:** Q0 completed and reviewed; D-001, D-006 (amended), D-007 (principle only), D-013 approved as recorded above.

**Before coding:**
1. Inspect the repository and existing package/tool versions.
2. Read the installed Next.js documentation under `node_modules/next/dist/docs/` if available. If it is not available because Next.js is not installed yet, install only the minimum exact-pinned framework package(s) needed to make the documentation available, then read the installed docs before writing application code. Report exactly which docs were read.
3. Verify compatibility of Node 24, pnpm, Next.js, React, TypeScript and chosen tooling. Pin exact versions; do not use floating `latest` versions.
4. Present any material version or architecture conflict before proceeding.

**Scope:** Scaffold only the application shell and developer tooling. No database, Prisma, Supabase Auth, hosted resources, accounting features, or production deployment.

Expected work, subject to verified compatibility:
- Next.js App Router and strict TypeScript.
- Tailwind and shadcn/ui foundation where appropriate.
- ESLint, Prettier and project scripts.
- Tests/tooling foundation.
- Module-boundary and server-only guardrails.
- Money-related lint guardrail: no JS floating-point money calculations.
- Tenant-input guardrail consistent with the D-006 amendment; do not create an overbroad rule that blocks a legitimate company selector.
- `.env.example` only; no real secrets.
- Update README and developer documentation with exact setup commands.

**Acceptance:** App scaffold runs locally; lint, typecheck, formatting check, unit-test command and production build are run and results reported; exact versions pinned; lockfile committed; no database/Supabase/Vercel/GitHub remote resources created or changed; no secrets committed.

**STOP after Q1. Do not start Q2.**

### Q2 — Step D: Money module

**Status: DONE (2026-11-27)** — decisions recorded as D-027 (owner-approved M1–M13, M7 = BigInt; supersedes D-022; resolves Q-006a and Q-012). Implementation, tests and evidence: see the 2026-11-27 log entry and `docs/money.md`.

Do not invent monetary scale, rounding, precision, range, or display behavior. Before implementation, present a concise decision proposal covering:
- Accepted input precision and scale.
- Internal decimal representation and supported range.
- PostgreSQL `NUMERIC(p,s)` implications.
- Canonical serialization (including avoiding unintended exponent notation).
- Rejection behavior for excess decimal places.
- Explicit exclusions until Q-006b: rounding, multiplication, division, percentages, tax computations.

Only implement after the user approves the relevant decisions. Tests must cover parsing, addition, subtraction, negation, absolute value, comparisons, sums, zero/positive checks, invalid input and boundary values. Never accept a JS `number` as a money input.

**STOP after the decision proposal; after implementation, STOP again.**

### Q3 — Step E1: Environment validation and server-only foundations

**Status: DONE (2026-11-27)** — implemented under D-026; see the Q3 completion record in the execution log.

Implement server-side environment validation, safe `.env.example`, server-only boundaries, structured logging with redaction, and agreed security headers. Do not add real secrets or hosted resources. Define clear development/test behavior for missing variables. Test invalid and missing configuration. Do not log credentials, tokens, session cookies, personal financial data, or full sensitive payloads.

**STOP after Q3.**

### Q4 — Step C: Local database and migration foundation

**Status: DONE (2026-11-27)** — implemented under D-026; see the Q4 completion record in the execution log.

Before implementation:
- Re-verify exact Prisma version and migration/driver-adapter behavior against current official docs.
- Present database roles, schema, grants, extensions, RLS, migration ownership, and Supabase CLI local-stack design.
- Explain and test the custom PostgreSQL setting impersonation limitation described above.
- Define how migrations run under owner privileges while runtime is restricted.
- Ensure Prisma migration metadata is not exposed to runtime or Supabase Data API.
- Review all security-definer functions and grants before applying migrations.

Implementation must be reproducible from an empty local database. Include migration drift, grants/role, RLS, tenant isolation, numeric round-trip and migration-table access tests. Do not inspect or modify the user's hosted Supabase project unless separately authorized.

**STOP after Q4.**

### Q5 — Step E2: Authentication and tenant context

**Status: DONE (2026-11-27)** — implemented under D-026; see the Q5 completion record in the execution log.

Before implementation, settle the server-side Supabase session-verification strategy. Do not authorize with `getSession()` alone. Compare the relevant supported server-side verification options, including revocation behavior and request cost, using current official Supabase documentation.

Implement only the approved pattern:
- Authenticate the user on the server.
- Derive the user identity from the verified session, never from request payloads.
- Verify company membership and permission from trusted database records.
- Establish transaction-local context for the operation.
- Keep tenant context and database calls inside the approved server-only repository boundary.
- Prevent direct runtime writes to membership/authorization tables.
- Fail closed when authentication, membership, or tenant context is absent.

Test missing context, invalid membership, cross-tenant reads/writes, unauthorized role changes and the documented custom-setting threat limitation.

**STOP after Q5.**

### Q6 — Step F: CI and verification pipeline

**Status: DONE (2026-11-27)** — implemented under D-026; see the Q6 completion record in the execution log.

Implement GitHub Actions and local `pnpm verify` only after verifying actual GitHub Free capabilities. Do not claim branch protection, required checks, CodeQL or push protection are enforced if the plan does not provide them. Include frozen install, formatting, lint, typecheck, unit/integration tests, build, secret scanning and dependency audit as appropriate. Ensure Linux CI catches case-sensitive ignore/configuration mistakes (including `.ENV`). Document the manual no-merge-on-red process.

Do not create a GitHub remote, push code, or change repository settings unless separately authorized.

**STOP after Q6.**

### Q7 — Walking skeleton

**Status: DONE (2026-11-27)** — implemented under D-026; see the Q7 completion record in the execution log. **This ends the execution queue.**

Implement only the approved minimal end-to-end flow. Proposed scope for review:
- Local sign-in using the approved Supabase Auth setup.
- List companies for the authenticated user.
- Select a company and verify membership server-side.
- Read a minimal company profile and member list.
- Seed two demo companies and three demo users only in local development/test.
- Cross-tenant E2E tests proving a user cannot access a company they do not belong to.

Do not add public sign-up, invitations, MFA, billing, accounting vouchers, reports, inventory, GST, production deployment or hosted resources unless separately approved.

**STOP after Q7.**

---

## 4. Required completion report

After every task, report:

1. **Task and status:** exact queue ID; DONE / PARTIAL / BLOCKED.
2. **What changed:** files created/modified/deleted and why.
3. **Commands run:** exact commands, not paraphrases.
4. **Tests and evidence:** passed, failed, skipped, and not run; include relevant output.
5. **Security review:** secrets, auth, tenant isolation, permissions, input validation, logging and dependencies touched.
6. **Database impact:** migrations/schema/data changes, or explicitly “none”.
7. **Git state:** branch, commit hash, `git status`, remote/push state.
8. **Known gaps and risks:** do not hide unresolved issues.
9. **Documentation updated:** exact paths.
10. **Next eligible item:** name it, explain prerequisites, but do not start it.

End with: **“STOPPED. Waiting for the user's explicit `APPROVE NEXT STEP`.”**

---

## 5. General rules for all future phases

- Follow `docs/DEVELOPMENT_STANDARD.md` in full.
- Inspect before editing. Plan substantial changes before implementation.
- Ask before resolving a material ambiguity or making a consequential product/accounting/security decision.
- Work in small, reviewable increments; no giant unreviewed implementation.
- Do not overwrite or delete important work.
- Do not add dependencies without a reason; pin exact versions.
- Use database constraints and transactions for invariants where appropriate.
- Validate all untrusted input on the server. Client validation is for usability, not security.
- Enforce authentication, authorization and tenant isolation on every protected server operation.
- Keep secrets out of Git, browser bundles, logs and error responses.
- Use exact decimal arithmetic for money. Never use JS floating-point arithmetic for money.
- Posted accounting records must preserve audit history and follow the approved immutable-correction model.
- Do not claim tests, scans, deployments, backups or restores were performed unless they actually were.
- Do not deploy to production, upgrade paid plans, incur new costs, or create hosted resources without explicit approval.
- Document assumptions, decisions, risks and known gaps.
- A task is not production-ready merely because it compiles.

**The execution queue is deliberately gated. “Automatically” means Claude selects and performs the next approved item without the user having to restate the instructions; it does not mean Claude may bypass the mandatory review stop between steps.**

---

## 6. Execution log

Append-only record of actual outcomes. Do not rewrite earlier entries.

### 2026-11-26 — Q0 DONE
- Closeout corrections committed separately as `75d97c335f92a27817522b5f3758b8a7a787b7c1` (10 documentation files); baseline `0d5171f8304e206cec03906b2865c21e62c9136e` not amended.
- Approved-decision list reconciled with Section 2 and recorded as `d44b0dc6ebbaea4bc8398e36739061d029ac5dc3` (D-001, D-006 with amendment, D-007 principle only, D-013 added to the log; a conflicting "never add company_id to input schemas" rule removed from CLAUDE.md, architecture.md and the Phase 0B plan).
- Verification: diff inspected; `git diff --cached --check` clean (both commits); Gitleaks 8.30.1 (binary hash unchanged) — staged, history, working tree: 0 findings, `--redact`.
- No remote, no push, no dependencies, no database, no Supabase/Vercel/GitHub changes.
- This file is saved as `prompts (2).md`, is **untracked**, and was not committed. Rename/track decision is the owner's.
- Next eligible item: Q1 (Step B) — PENDING APPROVAL (needs `APPROVE NEXT STEP`).

### 2026-11-26 — file renamed and committed
- User reviewed Q0 and accepted both commits (`75d97c3`, `d44b0dc`); instructed: rename `prompts (2).md` to `prompts.md` and commit it; do **not** push to GitHub yet; approve Q1 (Step B) after the filename is corrected; Q1 builds only the Next.js foundation and developer tooling — no database or Supabase work.
- `prompts (2).md` renamed to `prompts.md` (content unchanged except the Q1 status line above and this log entry); added in the commit that introduces this file. Earlier log text that says "saved as `prompts (2).md`, untracked" is historical and superseded by this entry.
- Current-state references in `CLAUDE.md`, `README.md` and `docs/decisions.md` updated to `prompts.md`.
- No push, no remote, no dependencies, no database, no Supabase/Vercel/GitHub changes.
- Q1 is READY but **not started**.

### 2026-11-26 — Q1 DONE (Step B: Next.js scaffold and developer tooling)
- Scope kept: application shell and developer tooling only. No database, Prisma, Supabase, authentication, hosted resources, accounting or deployment.
- Commit `e14d538` (29 files): Next.js 16.4.6 + React 19.3.1 + TypeScript 5.9.3 (strict), Tailwind 4.3.5, shadcn/ui (Button), ESLint 10.15.0, Prettier 3.10.1, Vitest 5.1.1; all direct dependencies exact-pinned; `pnpm-lock.yaml` committed; pnpm 7-day release-age policy; no dependency install scripts. A follow-up docs commit records README setup commands, `tech.md` §8 pinned versions, D-013 verification results, and the plan update.
- Verification actually run: `pnpm verify` (format:check, lint --max-warnings 0, typecheck, 58 tests, build) green in the working tree **and** in a fresh clone after `pnpm install --frozen-lockfile`; `pnpm audit` and `--prod` clean; production server and `next dev` smoke-tested over HTTP; real screenshots at 360/768/1280 px; four deliberately bad files made `pnpm lint` fail (exit 1, 8 errors) and then pass after removal; Gitleaks 8.30.1 staged scan 0 findings.
- Next.js docs read from the installed copy (list in the plan's Q1 update). `AGENTS.md` generated by `next dev`, committed, imported from `CLAUDE.md`.
- Defect found and fixed: one test run failed with a 30 s timeout of the first guardrail test (ESLint cold start on a slow filesystem). Fixed by warming ESLint up in `beforeAll` (separate commit); then 5 normal and 2 CPU-saturated runs all passed 58/58. Not proven impossible to recur.
- Known limits: the money lint rule is a naming heuristic (Money module in Q2 is the real guard); no CI yet (Q6); screen-reader/cross-browser testing not done.
- Next eligible item: Q2 (Step D Money module) — first action is a decision proposal only (D-022, Q-006a). Q3's prerequisite (Q1) is now met, but the queue order puts Q2 first. Q2 is **not started**; nothing continues without `APPROVE NEXT STEP`.

### 2026-11-27 — Independent Q1 review, 6b3ff92 investigation, Q2 proposal prepared (NO implementation)
- Commit `6b3ff92` is **not** in Khata Grid: it belongs to a different project (`Tender_Setu_Revamp`, TenderMatch: Express backend + Vite frontend). Nothing was imported, merged, cherry-picked or pushed.
- Independent Q1 review re-checked the evidence: fresh-clone `pnpm install --frozen-lockfile` + `pnpm verify` green (58/58); `pnpm audit` and Gitleaks clean; all lagging ESLint plugins demonstrably execute under ESLint 10. **Finding:** 31 realistic probes of the lint guardrails — only 11 caught. Gaps classified 4 critical / 10 moderate / 6 minor (root `app/` and `.js` files bypass every guardrail; tenant-id rule only applies to files named `schema.ts`). Five gaps verified fixable with config-only changes in a scratch overlay. A small corrective task is **recommended and needs owner approval**; nothing in the repository was changed.
- Q2 Money module: a decision proposal was prepared and presented in the report. **Nothing is approved.** Q2 stays BLOCKED until the owner approves the decisions it lists. No Money code, dependencies, commits or database changes were made; experiments ran in a scratch folder outside the repository.

### 2026-11-27 — Task Q1-FIX DONE (corrective lint guardrails, decision D-028) — under delegated authority D-026
- **Authority:** the owner delegated ownership of the build (D-026): continue task by task without per-task approval; stop only for essential business/accounting decisions, permission for external/irreversible actions, or a production-ready milestone. Recorded in `docs/decisions.md` (D-026 amends D-025; D-027 records the owner-approved Money decisions M1-M13 with M7 = BigInt; D-028 and D-029 are delegated decisions).
- **Problem (from the independent review):** 31 realistic probes of the Q1 guardrails: only 11 caught. Classified 4 critical / 10 moderate / 6 minor.
- **Fixed:** guardrails now apply to all source languages and to a stray root `app/`/`pages/` (plus `tests/structure/layout.test.ts` forbids those folders and the deprecated `middleware` file); the tenant-id rule is repo-wide, catches computed keys, `.get("companyId")` and `await req.json()` destructuring, and requires a `tenant-input-reviewed: TIR-nnn <reason>` tag whose id exists in the new registry `docs/tenant-input-reviews.md`; the money rule follows string-literal getters and the name a computation is assigned/returned to (`gross`/`net` added); server-only is also content-based (process.env, pg, @prisma/*, @supabase/*, node:fs) and filename patterns were extended; a new rule `khata/no-relative-boundary-escape` closes relative-path boundary escapes; dynamic deep imports and string-keyed `$queryRawUnsafe` access are caught.
- **Result:** the same 31 probes: **27 caught** (24 by the expected rule id plus 3 caught by a different rule id), 4 left as documented known gaps (neutral-name `parseFloat` — inherent to a name heuristic; TypeScript-only input types; a bare `company` key; `Prisma.raw`, whose policy SD-07 is still open). The probes are now a permanent regression suite (`tests/lint/guardrails.test.ts`): the 4 known gaps are `it.fails` tests that will flag when they start being caught.
- **Evidence:** `pnpm verify` green — format, `lint --max-warnings 0`, typecheck, **127 tests passed + 4 expected-fail**, production build.
- **Still true:** the guardrails are guardrails, not proofs. The `Money` type (next task) is the real protection for money; server-side verification and RLS (later tasks) protect tenancy.
- **Open (owner):** what "reviewed" means for the tenant-input registry (who signs off) — D-028 keeps this open; the registry is the mechanism.
- **Next:** Q2 Money module (D-027).

### 2026-11-27 — Task Q2 DONE (Money module, decision D-027) — under delegated authority D-026
- **Decisions:** the owner approved M1–M13 with M7 = BigInt minor units; recorded as D-027 (supersedes D-022; Q-006a resolved: 2 decimal places, reject never round; Q-012 resolved: INR only). Q-006b (rounding, multiplication, division, percentages, allocation, tax) stays OPEN and nothing for it exists in the module.
- **Implemented** (`src/lib/money/`): `Money` (BigInt minor units in a true private field; creation only via strict `parse`/`tryParse`/`ZERO`/arithmetic; runtime-enforced construction token; frozen), `MoneyError` (constant messages, never echo input), `formatInr` (en-IN grouping from the canonical string, display only). Operations: add, sub, neg, abs, cmp/eq/lt/lte/gt/gte, sign, isZero/isPositive/isNegative, sum (empty = 0.00; final total range-checked), compare. Coercion (`valueOf`, `+m`, `m + 1`, `m < n`, `Number(m)`) throws. Range ±9,999,999,999,999,999.99.
- **Dependencies added (dev-only, exact pins, 7-day rule respected):** fast-check 4.10.3, big.js 7.0.1 (test oracle), @types/big.js 7.0.0. No runtime dependency.
- **Tests:** 157 unit/boundary tests; 22 property tests at 1,000 runs each with a seed logged and an independent big.js oracle; 13 format tests; type-level `@ts-expect-error` checks; an M11 test that fails if multiplication/division/rounding/etc. is ever added. Total suite now **320 passed + 4 expected-fail**.
- **Test-strength check:** manual mutation testing (11 deliberate breakages of `money.ts`): 10 killed; the survivor is an equivalent mutant (BigInt has no negative zero). Original restored byte-for-byte (hash verified).
- **Defects found while building:** (1) a TypeScript `private` constructor is erased at runtime, so plain JS could forge an out-of-range Money — fixed with a module-private creation token checked at runtime and a test that proves forging fails; (2) my own oracle misused numbers in big.js strict mode (strict mode correctly refused) — test bug, fixed; (3) one wrong expected string in a format test — test bug, fixed.
- **Evidence:** `pnpm verify` green (format, lint --max-warnings 0, typecheck, 320 tests + 4 expected-fail, production build).
- **Recorded for the database task:** PostgreSQL silently rounds excess decimals on insert into `NUMERIC(18,2)` and accepts `NaN`; defence in depth (domain/CHECK) to be designed and tested there. A Prisma adapter and Zod `moneySchema` come with those dependencies (M13).
- **Next:** Q3 (environment validation, server-only foundations, redacting logger, security headers).

### 2026-11-27 — Task Q3 DONE (environment validation, server-only foundations, redacting logger, security headers) — under delegated authority D-026
- **Environment** (`src/lib/env/schema.ts`, `env.server.ts`, `env.client.ts`, `src/instrumentation.ts`): one Zod schema (NODE_ENV required; LOG_LEVEL optional with per-environment default); empty/whitespace = unset; errors name the variable and problem only and **never echo a value** (sentinel test); any `NEXT_PUBLIC_*` variable is rejected until declared, and secret-looking public names are always rejected (INV-10). `register()` validates at server start so a bad configuration stops the server before it serves a request.
- **Logger** (`src/lib/logging/*`, `logger.server.ts`): JSON lines, injected sink/clock, levels, child loggers. Redaction by key name (passwords, tokens, cookies, keys, PAN/Aadhaar, e-mail/phone, amounts/balances), by type (`Money`, `bigint`) and by value shape (JWT, Bearer, credentialed URLs, secret query parameters, PAN/Aadhaar-shaped); cycles/depth/size bounded; input never mutated; reserved keys cannot be spoofed.
- **Security headers** (`src/lib/security-headers.ts`, `src/proxy.ts`, `next.config.ts`): per-request nonce CSP (no `unsafe-inline`; `unsafe-eval` only in development; `frame-ancestors 'none'`; no third-party origins), plus nosniff, X-Frame-Options DENY, Referrer-Policy, Permissions-Policy, COOP/CORP, and HSTS in production only (2 years, no `preload`). The root layout calls `connection()` so pages render per request (required for the nonce, and no static caching of future tenant data).
- **Error boundaries** (`src/app/error.tsx`, `global-error.tsx`, `src/components/error-view.tsx`): fixed message plus the opaque Next.js `digest` only; never `error.message`/stack.
- **Bundle secret scanner** (`scripts/scan-bundle-secrets.mjs`, `pnpm scan:bundle`, now the last step of `pnpm verify`): scans `.next/static` and pre-rendered HTML/RSC for JWTs, PEM keys, credentialed URLs, known key prefixes and server-only variable names; prints file/rule/line, never the match.
- **Tests added:** 139 new, in 8 files (env schema, env.server, logging/redaction, security headers, error UI, error boundaries, bundle scanner); suite now **459 passed + 4 expected-fail**.
- **Evidence actually run:** `pnpm verify` green (format, lint --max-warnings 0, typecheck, 459 tests + 4 expected-fail, production build, bundle scan OK). Real boot: `LOG_LEVEL=SENTINEL-bad next start` fails at startup with `LOG_LEVEL (invalid)` and does not print the value; a normal production start returns 200 with all headers above on `/` and `/api/health` (CSP only on documents, by design); the HTML had 13 nonce-stamped scripts, 0 scripts/styles without a nonce, 0 inline `style=` attributes.
- **Not verified:** no real-browser CSP-violation check of the production page (nonce stamping verified from the HTML only); `next dev` under the CSP not re-screenshotted; HSTS/`upgrade-insecure-requests` only meaningful over HTTPS (none locally); redaction is name/pattern-based, so a secret under an innocent key in free text matching no pattern would not be caught (policy: do not log secrets); the bundle scanner recognises secret shapes and names, not arbitrary opaque values.
- **Security observations:** the proxy sets headers only and makes no authorisation decision; CSP `style-src` forbids inline styles, so a future component needing them needs a reviewed exception; Supabase Auth origin must be added to `connect-src` by exact origin in Q5.
- **Next:** Q4 (local database and migrations). First action: record its delegated decisions (D-002, D-003, D-004, D-005, D-014, D-015, D-020, D-024 and relevant SD items) in `docs/decisions.md` as `Accepted (delegated)`. The hosted Supabase project is not touched.

### 2026-11-27 — Task Q4 DONE (local database and migration foundation) — under delegated authority D-026
- **Decisions recorded first (as `Accepted (delegated)`):** D-002, D-003, D-004, D-005, D-014, D-015, D-020, D-024 (security-review amendments adopted) and new D-030 (stack mechanism), D-031 (database design), D-032 (money domain), D-033 (dependency/platform findings, SD-13). SD-04/05/06/09 decided and test-enforced. **Not touched: the owner's hosted Supabase project** (scripts only ever connect to `127.0.0.1`).
- **Local stack** (`infra/local/compose.yaml`, `scripts/db/*`, `pnpm db:*`): official Supabase images run by Docker Compose, pinned by digest and older than 7 days (`supabase/postgres:17.12.0.000`, `supabase/gotrue:v2.198.0`), ports on `127.0.0.1` only, random local-only secrets in the git-ignored `infra/local/.env`, GoTrue hardened (sign-up off, anonymous off, 12-char passwords, rate limits). The Supabase CLI was not used (its npm package needs an install script, which this repo disables) — D-030.
- **Database** (`prisma/schema.prisma`, `prisma.config.ts`, migration `20261127000000_baseline_app_schema`): roles `app_owner` (migrations only) and `app_runtime` (application; not owner, not BYPASSRLS, timeouts set); schemas `app` and `app_meta` (Prisma's `_prisma_migrations` is owner-only there); tables `users`, `companies`, `roles`, `memberships`; ENABLE + FORCE RLS with the D-024 policies; context functions; membership role-scope trigger; **read-only** privileges for `app_runtime` on companies/memberships/roles; `app.money_amount` domain. Prisma 7.10.1 pinned (`prisma` CLI is a devDependency); Money<->`Prisma.Decimal` adapter `src/lib/db/money-adapter.ts`.
- **Tests added:** 113 database tests in 5 files against the REAL local PostgreSQL (`pnpm test:db`; now part of `pnpm verify`) — roles/grants/escalation attempts (50), RLS catalog (6), tenant policies incl. concurrency and the GUC-impersonation limitation (25), numeric round-trip through the real Prisma client (24), migrations: from-empty rebuild in a throwaway database with a catalog IDENTICAL to the live one, drift detection with a self-test (8); plus 13 unit tests for the money adapter. Unit suite now **472 passed + 4 expected-fail**.
- **Real bugs found by the tests and fixed:** (1) bootstrap `GRANT USAGE`/`REVOKE` ran as a non-owner and silently did nothing (`app_runtime` could not see schema `app`); the bootstrap now performs them as `app_owner`; (2) the money domain `VALUE = round(VALUE, 2)` would store `1.500` with 3 decimals, which `Money.parse` rejects; now `scale(VALUE) <= 2`; (3) PUBLIC would have received USAGE on new types; default privileges now revoke it; (4) the GoTrue role had no password until a small `roles.sql` was mounted (compose originally missed it).
- **Security findings:** **SD-13 (new, open):** the Supabase image's `supautils` lets *any* login role create "privileged" extensions (`dblink`, `http`, `pg_net`, `pg_cron`, ...) without `CREATE` on the database; not closable in SQL (event triggers do not fire for it; the allow-list is platform config). `dblink` over the trusted loopback is refused for non-superusers (no direct escalation found). Needs the owner's acceptance and a check of the hosted project (SD-08) — tests pin the current behaviour. `pnpm audit` found `effect@3.20.0` (via `@prisma/config`, ReDoS GHSA-7589-6fvf-x4pw); overridden to 3.22.1 (July release), audit now clean in both modes. Documented limitation demonstrated by test: anything able to run SQL as `app_runtime` can set another user's context (SD-02), and a session-level `set_config` leaks across transactions — Q5's `withUser`/`withTenant` must use transaction-local settings only.
- **Evidence actually run:** `pnpm verify` green (format, lint --max-warnings 0, typecheck, 472 unit tests + 4 expected-fail, 113 DB tests, production build, bundle scan); AC-C7 executed end to end at the end of the task: `pnpm db:reset` -> `db:up` (both healthy) -> `db:setup` (migration applied from empty) -> `db:drift` (no difference) -> `test:db` 113/113. Gitleaks on the staged changes: no leaks. A real Docker engine and the real Auth service were used throughout (Docker Desktop had to be started first).
- **Not verified:** Linux/CI behaviour (Prisma schema-engine without install scripts, Compose in GitHub Actions) — Q6; Auth sign-in flows are not exercised yet (Q5/Q7); behaviour on the hosted Supabase project (its `postgres` role, `supautils` settings, pooler) is **unverified by design**; `FORCE`d RLS vs data migrations (SD-03) not exercised because Step C has no data migrations; no performance or load testing; e-mail auto-confirm is local only.
- **Next:** Q5 (authentication and tenant context). First action: record D-011 and SD-01 (server-side session verification: `getUser()` vs `getClaims()`, from the installed `@supabase/ssr` docs) as `Accepted (delegated)`.

### 2026-11-27 — Task Q5 DONE (authentication and tenant context) — under delegated authority D-026
- **Decisions recorded first (`Accepted (delegated)`):** D-011 (with the security-review amendment; mechanism amended), **SD-01 decided in D-034**, D-035. SD-01 was settled from the installed `@supabase/auth-js` 2.119.2 documentation: `getSession()` reads an untrusted cookie; `getUser()` always asks the Auth server (revocation is seen at once); `getClaims()` skips the round trip only for asymmetric keys and cannot see revocation. **Chosen: `getUser()` for every authenticated operation.** Also: `@supabase/auth-js` is used directly (not supabase-js/ssr — they would drag in the Data API clients D-004 forbids and the local GoTrue has no `/auth/v1` gateway path); the browser never talks to Supabase (Server Actions), so no `NEXT_PUBLIC_*` value and the CSP stays `connect-src 'self'`.
- **Implemented** (`src/lib/auth`, `src/lib/db`, `src/proxy.ts`): framework-free session core (`verifyAccessToken`, `resolveVerifiedUser`, `signInWithPassword`, `signOut`, `refreshTokens`) with a Next wrapper; runtime-branded `VerifiedUser` (only the session core can issue one — structural test); httpOnly `SameSite=Lax` cookies (`__Host-` + `Secure` in production); `proxy.ts` refreshes an expired session before render and clears dead cookies; **`withUser(user, fn)` / `withTenant(user, companyIdHint, fn)`** — one transaction, transaction-local `set_config`, membership verified in the database before the company context is set, one generic `TenantAccessError` for every refusal (SD-12); `provisionUser` (keyed by the Auth id, only for a confirmed e-mail; an e-mail already owned by another id is NOT linked); the Prisma client is private to `src/lib/db` (lint + structural test). Env schema now requires `DATABASE_URL` (user must be `app_runtime` — an owner/admin role stops the boot) and `AUTH_API_URL`; optional `SUPABASE_PUBLISHABLE_KEY`; `pnpm db:dev-env` writes the git-ignored `.env.local`.
- **Tests added:** 112 unit/structural/lint tests (cookies, VerifiedUser brand, session core with fakes, proxy, env, structural boundary, Prisma lint boundary) and **53 integration tests against the REAL Postgres and the REAL Auth service** (`tests/db/context.test.ts` 40, `tests/db/auth.test.ts` 13). Suites now: **584 unit + 4 expected-fail, 166 database/auth tests**. Real-Auth coverage: sign-in sets httpOnly cookies and the token verifies to the same user id; wrong password and unknown account are indistinguishable; tampered/forged/garbage tokens are rejected by the Auth server; **after sign-out the old, still-unexpired access token is rejected** and deleting an account invalidates its tokens at once; refresh rotation; public sign-up and anonymous sign-in are refused; the app's client holds no service-role key; fail-closed with the Auth server down; and the full chain Auth -> `VerifiedUser` -> `provisionUser` -> `withUser` -> own row only. Database-layer coverage: missing/forged identity, non-member/invited/suspended/unknown/malformed company ids all refuse identically before the callback runs, 200 interleaved calls on a small pool never cross contexts, errors roll back, no context leaks to the next transaction, and an active member cannot change memberships/roles/companies/e-mail (each attempt asserted in its own transaction).
- **Real defects found and fixed while testing:** an unreachable Auth server made auth-js *return* (not throw) a retryable-fetch error, so verification correctly failed closed but was not logged — now logs `auth.verify.unavailable` (unit-tested); my own "authorisation tables are immutable" test could have passed vacuously (a failed statement aborts the transaction, so later assertions never ran) — rewritten with one transaction per attempt; two test-file type errors broke the build gate and were fixed.
- **Real-HTTP evidence** (production server `next start` + real GoTrue): anonymous and fresh-token requests set no cookies; an EXPIRED access cookie with a real refresh token returns `Set-Cookie` for new `__Host-` cookies (`Secure; HttpOnly; SameSite=lax; Path=/`) and the new access token verifies at the Auth server (HTTP 200); an expired access token with a garbage refresh token clears both cookies and the page body leaks no token or error text; booting with an owner-role `DATABASE_URL` fails with `DATABASE_URL (invalid)` and the password does not appear in the output.
- **Evidence:** `pnpm verify` green (format, lint --max-warnings 0, typecheck, 584 unit tests, 166 DB/Auth tests, production build, bundle scan); `pnpm audit` and `--prod` clean.
- **Not verified:** no browser run (no login page exists yet — UI and the E2E sign-in flow are Q7); hosted Supabase behaviour (asymmetric signing keys, `getClaims` path, `/auth/v1` URL form, pooler user names) is **unverified by design**; TOTP MFA for Owner/Admin is **not implemented** (Phase 1A); app-level rate limiting beyond GoTrue's is not implemented (SD-11 open); refresh-token reuse races across tabs rely on GoTrue's 10 s reuse interval and were not stress-tested; `Secure`/`__Host-` cookies are not accepted on plain `http` by Safari (production is HTTPS only).
- **Security observations:** `proxy.ts` makes no authorisation decision; a proxy bypass costs a missed refresh or CSP, not data. GUC context remains a guardrail (SD-02) — the runtime role's read-only grants on authorisation tables are what limit a compromised app. SD-13 (extension creation) remains open.
- **Next:** Q6 (CI and verification pipeline). First action: verify the actual GitHub Free capabilities from vendor docs; do **not** create a remote, push or change repository settings.

### 2026-11-27 — Task Q6 DONE (CI and verification pipeline) — under delegated authority D-026
- **GitHub Free capabilities verified first** (vendor documentation, 2026-11-27): a private repository on the Free plan gets Actions (from an included monthly allowance) and Dependabot, but **no enforced branch protection / rulesets, no required status checks, no CodeQL and no secret-scanning push protection** (those need a paid plan). So CI **reports, it does not block**; the workflow, the runbook and the PR template all say so, and no document claims enforcement. Decision D-036.
- **Implemented:** `.github/workflows/ci.yml` (one job on `ubuntu-24.04`: frozen install, hygiene, gitleaks over full history with a pinned version and SHA-256, dependency audit, format, lint, typecheck, unit/structural tests, local Postgres + Auth stack, database/Auth tests, migration-drift check, build, bundle scan; read-only token, no secrets, only `actions/checkout` and `actions/setup-node` pinned to full commit SHAs resolved and checked against the action definitions on 2026-11-27); `.github/dependabot.yml` (npm + github-actions, 7-day cooldown); `.github/pull_request_template.md`; `scripts/ci/hygiene.mjs` (`pnpm hygiene`, now the first step of `pnpm verify`); `.githooks/pre-commit` (hygiene + gitleaks on staged changes; warns loudly if gitleaks is missing) and `.githooks/pre-push` (`pnpm verify`), enabled with `pnpm hooks:install` (done locally); `pnpm audit:deps`; runbook `docs/runbooks/ci.md` (capabilities table, what the pipeline runs, the **manual "no merge on red" process**, what was and was not run, post-repository checklist).
- **Linux case-sensitivity (`.ENV`) — real findings, fixed:** on a case-sensitive checkout `.ENV`, `.Env.local`, `KEY.PEM`, `Credentials.JSON`, `*.XLSX` were **not** ignored although they are on Windows. `.gitignore` now has 51 generated case-variants of its sensitive patterns, with the `.env.example` / fixture re-allow rules placed AFTER them (my first version put them before, which would have re-ignored a new `.env.example` — found by the Linux run, and by making the test use `git check-ignore --no-index`). `tests/structure/ignore-case.test.ts` proves it with `core.ignorecase=false`; `hygiene` rejects tracked secret-shaped files case-insensitively, case-colliding paths, and CRLF in migrations/hooks/workflows (two files my own scripts had written with CRLF were found and fixed; Prisma checksums migrations byte for byte).
- **Real defects found by running things:** (1) `ci.yml` was **invalid YAML** (an unquoted step name containing `: `), which GitHub would have rejected outright — caught by `prettier --check` in a Linux container; now quoted, with a test that parses every YAML file and checks the quoting rule (the test was shown to fail on the broken version); (2) the `.gitignore` ordering bug above; (3) CRLF in `.prettierignore` and the migration.
- **Tests added:** 104 unit/structural tests (`ci.test.ts`, `hygiene.test.ts`, `ignore-case.test.ts`, extended structure suite). Suites now **688 unit + 4 expected-fail, 166 database/auth tests**.
- **Evidence actually run:** local `pnpm verify` green (hygiene, format, lint --max-warnings 0, typecheck, 688 unit tests, 166 DB/Auth tests, build, bundle scan) after a full `db:reset` -> `db:up` -> `db:setup` -> `db:drift` rebuild; `pnpm audit:deps` clean. **Linux container** (`node:24-bookworm`, fresh copy of the working tree, no Windows files, no `.env.local`): frozen install, hygiene, format:check, lint, typecheck, **688 unit tests**, Prisma's schema engine with install scripts disabled, dependency audit, production build, bundle scan — all PASS (first attempt failed twice, on the YAML and `.gitignore` defects above; fixed and re-run).
- **Not verified:** **the workflow has never run on GitHub** (no remote exists; nothing was pushed) — treat the first real run as the test; the database/Auth tests on Linux (they need Docker, which the GitHub runner provides but my container does not); Docker Hub pull limits on shared runner IPs; the Actions-minutes cost of one run (estimated 10–15, unmeasured); Dependabot; gitleaks on Linux (the pinned checksum was read from the vendor's release page; the same version was used locally on Windows).
- **Not done, on purpose:** no remote created, nothing pushed, no repository settings, no paid feature; **no CODEOWNERS file** (the owner's GitHub handle is unknown, Q-015 — in the post-repository checklist).
- **Next:** Q7 (walking skeleton): sign-in, list the user's companies, select a company with server-side membership verification, read a minimal company profile and member list, a dev/test-only seed of two demo companies and three demo users, and cross-tenant E2E tests. First action: record D-023 as `Accepted (delegated)`; the seed runs only against the local stack; browser E2E tooling (Playwright) needs a browser download, which will be checked against the 7-day and supply-chain rules first.

### 2026-11-27 — Task Q7 DONE (walking skeleton) — under delegated authority D-026
- **Decisions recorded first (`Accepted (delegated)`):** D-023 (walking-skeleton scope) and new D-037. Scope exactly as the queue item: real sign-in, list the user's companies, select a company with **server-side membership verification**, read a minimal company profile and member list, a dev/test-only seed of two companies and three users, cross-tenant E2E tests. Not added: public sign-up, invitations, MFA, billing, vouchers, reports, inventory, GST, production deployment, hosted resources.
- **Implemented:** `/login` (Server Action, one generic failure message), `/companies`, `/companies/[companyId]`, sign-out Server Action, a generic `not-found` page (same page for a missing, a forbidden and a malformed company), layout with signed-in user and Sign out, favicon; the `companies` module (`repo`/`service`/`index`) on `withUser`/`withTenant`; `src/lib/db/index.ts` public surface (no raw client); migration `20261127100000_member_list_and_definer_is_member` — **`app.is_member()` is now the one reviewed `SECURITY DEFINER` function** (owner `app_definer`: NOLOGIN, no password, not BYPASSRLS, created by the bootstrap; `search_path` empty; EXECUTE only for `app_runtime`; read-only; boolean; no identity parameter; the role holds only `SELECT` on `memberships` through its own policy) plus the company-scoped read policies `memberships_select_company` and `users_select_company_members` (needed for the member list; a naive version recurses); `pnpm db:seed` (alice Owner of Sharma Traders; bob Owner of Patel Hardware + Accountant at Sharma; carol Viewer at Patel + only INVITED at Sharma; six system role templates; users created via the real Auth admin API; random local-only demo password in the git-ignored `infra/local/.env`; can only reach 127.0.0.1); Playwright 1.65.1, `pnpm e2e` / `e2e:full`, now part of `pnpm verify` and the CI workflow (bundled Chromium via `playwright install --with-deps chromium`).
- **Tests:** unit suite **697 + 4 expected-fail**; database/auth suite **194** (new: 14 companies-module tests, definer-function review checklist and allowlist, hostile-`search_path` resistance, member-list policy matrix for active/invited/suspended/non-member/no-user, plus the pins updated for the new reviewed state); **20 browser E2E tests** against the production build with real Auth and real PostgreSQL in real Edge: redirects, security headers and per-request nonce, generic sign-in failure, httpOnly/Secure/SameSite=Lax cookies with no token in the DOM, storage or HTML, company list and detail with member list, **cross-tenant** (another company's URL, a made-up id, a malformed id, injection/traversal ids all give an identical 404 that leaks nothing), invitation grants nothing, sign-out and **replay of the copied cookies is rejected**, silent refresh from the refresh token, forged and dead tokens, two simultaneous users, a 360 px viewport, and **no CSP violation or page error** during the flows (closes the Q3 "not verified" item about CSP in a real browser).
- **Real defects found by running the E2E suite and fixed:** (1) **sign-out and failed-refresh did not clear the `__Host-` cookies in the browser**: such a cookie is only accepted with `Secure; Path=/`, so a bare delete was ignored (the server-side revocation still held, but the cookies lingered); cookies are now expired by re-setting them with the full attribute set; (2) when the proxy cleared cookies and the page then redirected, Next.js re-serialised the proxy's `Set-Cookie` and dropped the falsy `Max-Age=0`, leaving an empty session cookie; an epoch `Expires` is now set as well (`expiredCookieOptions`, unit-tested); (3) a missing favicon produced a 404 console error (added `icon.svg`); (4) three of my own test expectations were wrong (a strict-mode locator clash with Next's route announcer, case of "Active", a leak regex that matched the user's own echoed URL). (5) **a build needed runtime secrets**: the Linux container build (no `.env.local`) failed because `logger.server.ts` validated the environment at import time and the layout now imports it via the sign-out action; my Windows `.env.local` had hidden it. The logger is now lazy (validates on first use; boot validation stays in `instrumentation.ts`), has its own tests, and CI now builds **before** the database stack exists, with a structural test pinning that order; (6) one E2E assertion was flaky (a refreshed access token can be byte-identical to the first when both are issued in the same second); it now asserts the rotated refresh token instead (3 consecutive clean runs). Also: the first policy attempt failed in the migration run because `ALTER FUNCTION ... OWNER` removes the right to `REVOKE`/`GRANT`/`COMMENT` afterwards (order fixed); four DB tests assumed the fixture's role was the only system role and broke once the seed added six (now scoped to the fixture's ids).
- **Evidence actually run:** `pnpm verify` green end to end (hygiene, format, lint --max-warnings 0, typecheck, 697 unit tests, 194 DB/Auth tests, production build, bundle scan, 20 E2E tests; E2E re-run 3 times with no failure); the migrations test rebuilds an empty database with both migrations and compares the whole catalog with the live one; `pnpm audit` and `--prod` clean. **Linux container** (`node:24-bookworm`, fresh copy of the working tree, no `.env.local`): frozen install, hygiene, format:check, lint, typecheck, **697 unit tests**, Prisma's schema engine, dependency audit, production build (the first attempt FAILED, see (5)), bundle scan — all PASS after the fix.
- **Not verified:** the E2E suite only ran in **Edge on Windows** (CI uses bundled Chromium on Linux — first real CI run is its test); no screen-reader or cross-browser testing; no load test; the Auth service's e-mail auto-confirm is local only; MFA and an app-level login rate limiter are not implemented (SD-11, D-011); the seed's superuser path is a local-only convenience (SD-03 stays open for real data migrations); company-specific role names are invisible in the user-scoped company list by design (only system roles show there).
- **Security observations:** the URL company id is a hint only (TIR-001, pending the owner's sign-off per D-028); the member list exposes name and e-mail of co-members to ACTIVE members only; the definer function reveals one boolean; SD-13 (extension creation) is still open; the policies still rely on a forgeable GUC context (SD-02) — what limits a compromised app is that `app_runtime` cannot write any authorisation table.
- **Next:** the production-ready milestone check. Q0–Q7 (the Phase 0B foundation) are complete; the roadmap's next phase (1A) starts with accounting domain decisions that are the owner's/CA's to make (Q-002, Q-003, Q-005, Q-006b, Q-008, Q-017 stay open), so execution stops here for a report rather than inventing rules.

### 2026-11-29 — Phase 1A (identity completion, company setup, financial years, audit infrastructure, invitations) — owner instruction of 2026-11-29 under D-026
- **Owner decisions recorded first:** D-038 (interim retention and audit policy, Q-007 interim), invitations with a provider abstraction and delivery disabled (D-039; no paid service, D-018), configurable accounting infrastructure rule (D-042: nothing provisional presented as CA-approved), SD-02 and SD-13 neither accepted nor declared resolved (D-044, D-045), review of all delegated decisions (D-043 / Part F: none reopened, two amended, three need the owner).
- **Implemented (details and evidence in `docs/phase-1a-release-readiness.md`; spec `docs/features/1a-identity-company-fy-audit.md`):** four forward-only migrations (`20261129000000_audit_and_permissions`, `…010000_company_and_membership_functions`, `…020000_financial_years`, `…030000_invitations`): append-only `audit_log` + capture triggers + `record_audit_event`, `roles.permissions` + 6 system roles (SD-03 resolved by an in-migration NO FORCE/FORCE bracket), `has_permission`, 15 reviewed SECURITY DEFINER functions (create company/profile, change role, suspend/reactivate, custom roles, financial years, invitations), last-owner trigger under an advisory lock, no-escalation and no-self-change rules, financial years with a GiST overlap constraint (`btree_gist` created by the bootstrap), invitations with SHA-256 tokens (hash not readable by the app role). Application: modules (companies, members, financial-years, audit, invitations), `src/lib/{permissions,kg-errors,tenant.server,safe-next}.ts`, Server Actions and pages (new company, overview/profile, members + invitations, roles, financial years, audit viewer, invitation accept with the token in the URL fragment), sign-in/out audit events, env settings `INVITATION_DELIVERY`/`APP_ORIGIN`/`LOG_RETENTION_DAYS`, log redaction of invitation links.
- **Defects found by running things, and fixed:** (1) a SECURITY DEFINER trigger function handed to `app_definer` could no longer be attached by later migrations (`permission denied for function` — the owner's implicit rights move with the function; fixed with a grant made by the new owner via `SET ROLE`); (2) `TG_ARGV` is NULL, not empty, for a trigger without arguments (`FOREACH` failed); (3) the throwaway-database rebuild test needed schema `extensions` created by the bootstrap; (4) `app_runtime` could read `invitations.token_hash` (the redemption credential) → column-level grants; (5) **void-returning database functions called through Prisma `$queryRaw` failed** ("Failed to deserialize column of type 'void'"): found by the browser tests, the module-level tests now pin it; (6) `sr-only` labels inside a table scroller caused page-level horizontal overflow at 360 px; (7) my scenario helper silently switched role when resolving a role id (so some early tests ran as the superuser) — fixed and re-run; (8) `app_runtime` could create **54 of 72** extensions including `http`/`pg_net` (outbound network from the DB host, verified) → local/CI hardening (SD-13); (9) from the independent security review: invitation e-mail binding relied on a one-time snapshot (now also requires the freshly verified Auth e-mail) and revoke/re-invite skipped the no-escalation check (fixed, tested); a decision text was wrong (corrected).
- **Tests actually run:** see the evidence block in `docs/phase-1a-release-readiness.md` §3 (final `pnpm verify` and Linux container results).
- **Not verified:** hosted Supabase behaviour (SD-13 extension list, Auth "confirm e-mail", signing keys); CI on GitHub (never run); Linux run of the database/E2E tests; screen readers and other browsers; backups; load.
- **Security observations:** SD-02 and SD-13 remain OPEN (SD-13 blocks production); local Auth auto-confirm makes the invitation e-mail binding weak locally; MFA not built; gitleaks is not installed locally so the pre-commit secret scan did not run (scan before the first push).
- **Phase 1A is partially complete** (MFA and invitee account creation not built; accounting set-up deferred to 1B/1C by design). **Next:** owner actions listed in the release-readiness review §8; then Phase 1B once CA input exists.

### 2026-11-30 — Second Phase 1A instruction (owner, 2026-11-30): repository, Vercel, SD-02, SD-13 plan, invite-only, MFA, review document
- **Done:** (1) repository: remote `origin` configured (`mcciaexplore-netizen/Tally_grid`, found PUBLIC, the owner made it private), full-history secret scan with the pinned gitleaks (one reviewed false positive allow-listed by fingerprint; scan clean), CODEOWNERS active for the owner-supplied handle; **the push itself was blocked by the permission check and is still pending the owner** (history preserved, nothing forced). (2) Vercel: `vercel.json` (deployment disabled), `.vercelignore`, runbook, structural test (D-049). (3) SD-02: design/cost document and a **database-side token verification implemented and enabled locally** (D-047), 38 identity tests, the whole database suite now runs in the strong mode. (4) SD-13 hosted inspection: read-only SQL pack + plan with exact checks and permissions, **not run**. (5) Invite-only registration (D-046, runbook, `db:create-user`). (6) MFA for Owner/Admin (D-048): real-Auth tests, database enforcement, browser tests. (7) Owner review document `docs/owner-review.md` (role matrix, constants, TIR-001..004 in plain language, ranked decisions).
- **Defects found by running things:** the TOTP replay window is accepted by the Auth service (documented, pinned by a test); my E2E helper raced a redirect chain (fixed with a stability poll); a catalog test regex misread `IS DISTINCT FROM` as a table reference; two `any` types broke the zero-warning lint gate.
- **Tests actually run (final `pnpm verify`, exit 0):** 815 unit (+4 expected-fail), 498 database/Auth, production build, bundle scan, 26 browser E2E.
- **Not verified:** hosted anything; CI on GitHub; the strong identity mode against asymmetric hosted keys (not applicable); Linux run of the new tests (not repeated after these changes).

### 2026-11-30 - Interface fix instruction (owner): unusable sign-in and "scrap" UI (D-050)
- **Done:** (1) the unstyled grey box in the page corner was the Next.js dev overlay blocked by our own CSP: in **development only** `style-src` now allows inline styles, production and test builds keep the nonce-only policy (unit-tested); (2) sign-in made understandable: login page explains the two-step code and invitation-only access, **one-click demo sign-in buttons that exist only under `next dev`** (server action refuses outside development, password read server-side, no secret in the page, production HTML asserted clean by the E2E suite), `pnpm db:demo-login` prints e-mails, password and current codes; (3) a design system (tokens in `globals.css`, `src/components/ui/{card,badge,alert,input,field,table,page-header,empty-state}.tsx`, button sizes) and every screen restyled (login, shell, companies, new company, overview, members, roles matrix, financial years, audit log, two-step page, invitation page, error and 404) by two parallel agents on strictly separate files plus the lead; behaviour, ids, labels and accessible names unchanged.
- **Tests actually run (final `pnpm verify`, exit 0):** 816 unit (+4 expected-fail), 499 database/Auth, production build, bundle scan, 26 browser E2E. Screenshot tours at 1280 and 360 px for every page: no horizontal overflow, no console errors (agents' tours plus the lead's). Earlier gate failures this round: Prettier (7 files) and one unused lint-suppression comment, both fixed.
- **Not verified:** screen readers and other browsers; real `global-error.tsx` boundary (rendered to HTML only); pending-invitation rows and custom-role edit section visually (code review only); the Linux container run; CI on GitHub.
- **Side effects on local demo data:** Sharma Traders has two financial years (2025-26 locked, 2026-27 open) created while checking screens; carol has one unverified authenticator factor. `pnpm db:reset` and the setup commands rebuild clean data.
- **Security observations:** the dev-only `style-src 'unsafe-inline'` and the dev-only demo sign-in are guarded by `NODE_ENV === "development"`; neither exists in a production build. SD-02 / SD-13 unchanged (open). Push still pending with the owner.

### 2026-11-30 / 12-01 - Approved Tally + Vyapar feature set: Phase 1B, 1C and the start of Phase 2 (owner: "begin ... cook something crazy")
- **Done:** research on Vyapar and the combined feature set (D-052, `docs/feature-set-tally-vyapar.md` + PDF); **Phase 1B** chart of accounts (D-051); **Phase 1C** vouchers and the posting engine (D-053: drafts, gapless numbering, balance, open-year rule, immutability, reversal and replacement, deferred balance backstop); **Phase 2 start**: Parties and Receive/Pay money (D-054), Day Book, Ledger statement, Trial Balance with CSV export, Go-To palette; demo books (`pnpm db:seed-books`); a Turbopack dev-cache crash fixed (cache disabled for development). Seven parallel agents worked on strictly separate files; the lead owned every migration.
- **Tests actually run (final `pnpm verify`, exit 0):** 1136 unit (+4 expected-fail), 689 database/Auth, production build, bundle scan, 33 browser E2E. Evidence, DoD and gaps: `docs/phase-1b-1c-status.md`.
- **Defects found by running things, fixed:** number 10 became "1" (lpad truncation); CRLF in migration files; stale two-step seed after a database reset; deadlock instead of overlap message on concurrent financial-year creation; Turbopack cache corruption; three ambiguous test locators.
- **Not verified:** screen readers and browsers other than Edge; hosted anything; CI on GitHub; Linux run; volume behaviour. **Not built (needs the CA):** opening balances (Q-017), rounding of computed amounts (Q-006b, blocks invoices and tax), P&L and Balance Sheet presentation, GST, stock. All provisional defaults are in `docs/ca-review-items.md` (CA-05, CA-07, CA-09, CA-12 to CA-14).
- **Security observations:** SD-02 and SD-13 unchanged (open); push still pending with the owner.

### 2026-12-01 - Owner instruction: GitHub verification, complete UI/UX upgrade, continue the roadmap ("consider the CA approved ... I want to see final results")
- **Done:** (1) GitHub/CI inspection (read-only): remote `main` is `a747328`, local is 2 commits ahead, CI results not readable from here (gh not authenticated), dependency-audit critical advisory found and documented (`docs/github-ci-status.md`); (2) UI audit with 60 before and 60 after screenshots, design system, application shell, dashboard, data-table kit, redesigned voucher entry, tables, reports, accounts, parties and public pages by seven parallel agents on separate files (`docs/ui-ux-audit.md`, `docs/design-system.md`, D-056); (3) roadmap: the owner's statement is recorded as an owner-accepted INTERIM policy (D-055), NOT a CA ruling; opening balances built as a balanced journal through the existing engine; CA-08, CA-12 (rounding), P&L/Balance Sheet classification, GST and year-end remain open because the statement names no rule.
- **Tests actually run (final `pnpm verify`, exit 0):** 1280 unit (+4 expected-fail), 689 database/Auth, production build, bundle scan, 37 browser E2E.
- **Not verified:** CI on GitHub; screen readers and browsers other than Edge; hosted anything; large volumes; the Linux run.
- **Security observations:** one critical dev-time advisory (pending override, supply-chain rule not weakened); SD-02 and SD-13 unchanged (open); push pending with the owner.

### 2026-12-01 - Owner instruction: post-push verification and MVP release readiness
- **Done:** (1) GitHub verified by command, not assumed: remote `main` = `a283dbd`, the three commits are in its history, 0 unpushed; (2) GitHub Actions could NOT be read (private repository, `gh` not logged in): no check is reported as passed on GitHub, exact steps are in `docs/github-ci-status.md`; (3) `cross-spawn` advisory analysed under the owner's Option A: it is also in the PRODUCTION graph via Prisma, no executable application path found, pin `7.1.2` (not 7.1.0) on or after 2026-12-06 03:57 UTC (D-057, comment in `pnpm-workspace.yaml`); (4) first full-history secret scan with a real gitleaks 8.30.1 (CI's pinned, checksum-verified binary, Linux container): 3 findings, all unit-test fixtures, allowlisted by exact fingerprints, re-scan clean; (5) CI split into three independent jobs (a failing scan or audit no longer skips the rest), structure test added and mutation-checked, workflow linted with actionlint; (6) new end-to-end test `tests/e2e/mvp-journeys.spec.ts` walking the MVP journeys with SQL, screen and CSV reconciliation; read-only live check of the running dev server as Alice and Carol (30/30); (7) readiness report `docs/mvp-release-readiness.md`.
- **Tests actually run:** Linux container (fresh clone of `a283dbd`): frozen install, hygiene, format, lint, typecheck, 1280 unit (+4 expected-fail), production build, bundle scan passed; audit failed (1 critical). Windows `pnpm verify` after the changes, exit 0: 1281 unit (+4 expected-fail), 689 database/Auth, build, bundle scan, 38 browser E2E; `db:drift` no difference; MVP journey test passed; live check 30/30.
- **Not verified:** the GitHub run; database tests, drift and E2E on Linux/Chromium; any hosted anything (SD-13, SD-02, Auth settings, backups); screen readers, Firefox/Safari; large volumes; forged browser requests against a posted voucher (the database refusal is tested).
- **Security observations:** `cross-spawn` critical advisory open until the override; a second weakness (GHSA-w3gc-668g-rf8f) not yet in the public database; the earlier note calling it development-only was wrong; no genuine secret found in history; SD-02 and SD-13 unchanged (open, not accepted).
- **Release decision:** MVP functional yes; MVP verified not yet (CI unobserved, advisory open); production ready no. Commits are local; the owner pushes.

### 2026-12-02 - Owner instruction: CA register confirmed; build the remainder (D-058, D-059)
- **Done:** (1) the register's five edits implemented and tested: CA-12 rounding (`Money.roundedToWholeRupee`, `roundInvoiceTotal`; exactly .50 rounds up, the owner's answer), numbers never reassigned (migration `20261201010000`), dates 2000-2100 and the 30-character FY re-open reason (migration `20261201000000`), `LOG_RETENTION_DAYS` 800; (2) Profit and Loss and Balance Sheet (management view); (3) sales invoices and purchase bills without GST, stock or discounts, with ageing, print and the Round Off ledger (migration `20261201020000`, module `src/modules/invoices`); (4) local backup and restore drill; (5) the full browser run exposed that route-level `loading.tsx` skeletons turned cross-tenant 404s into 200s and duplicated streamed content: removed, forbidden by a structure test (D-059).
- **Tests actually run (final `pnpm verify`, exit 0):** 1467 unit (+4 expected-fail, 73 files), 832 database/Auth (24 files), build and bundle scan, 41 browser E2E (6.4 min). Independent runs: `pnpm db:backup` + `pnpm db:restore-drill` 14 PASS, 1 WARN, 0 FAIL. Earlier in the same session a full run had 12 browser failures (the skeleton regression) and one database test timeout caused by the laptop sleeping during the run (re-run alone: passes in 9 s).
- **Not verified:** CI on GitHub; hosted anything (backups, SD-13, SD-02, Auth settings); real paper printing; screen readers; load tests; Linux/Chromium database and browser tests.
- **Not built (the register does not specify it):** GST, stock and valuation, year-end closing, statutory report format, discounts, credit and debit notes. The register header still says no CA has reviewed it: owner to update it and give the CA's reference.
- **Security observations:** `cross-spawn` advisory unchanged (override due on or after 2026-12-06 03:57 UTC); D-059 is a security-contract catch (indistinguishable 404s); SD-02 and SD-13 unchanged (open).

### 2026-12-08 - Owner answers: year-end is balance forward (D-060)
- **Done:** year-end balance-forward built without a migration (reports split earlier-year profit into one brought-forward line, nominal ledgers open at zero, year-end checklist and lock page); the other answers recorded as scope only (no GST rate/HSN/place-of-supply rule, no stock valuation method, tax-line rounding still open).
- **Tests actually run (final `pnpm verify`, exit 0):** 1506 unit (+4 expected-fail), 853 database/Auth (incl. 21 year-end tests against real PostgreSQL), build, bundle scan, 43 browser E2E.
- **Not verified:** CI on GitHub (still not pushed by the assistant; the owner committed one E2E fix `aef96d2`); the year-end page at 360 px by eye; hosted anything.
- **Still blocked on the owner/CA:** GST rules, stock valuation, tax-line rounding, statutory report format.

### 2026-12-08 - Owner directions: both options behind Settings, accounts and e-mail, CA answers (D-061, D-062, D-063)
- **Done (local commit `1ab1e7b`, not pushed):** (1) **administrator-created accounts** with a one-time temporary password and a forced change at first sign-in, platform-administrator area, the Auth service key server-only in one module (risk R-1 accepted by the owner in chat); (2) **mail and alerts**: SMTP through any relay (nodemailer, exact pin), administrator e-mail on failures, e-mail sign-up and password reset only when the Auth server allows sign-up, invitation e-mail; (3) **company policies** in Settings with both options for each open CA question (year-end close-to-reserves ACTIVE with a closing journal that is reversed on re-open; tax rounding, stock valuation, negative stock, GST scope recorded; `retention_years` minimum 7); (4) **audit trail to the CA's description**: actor-name snapshot, viewer with who, what, amount and when (IST), filters, audited CSV export, "audit report issued on" date and keep-until line; (5) the lead added the missing link found by the audit builder: the Auth display name now reaches `app.users.full_name` (members list and audit log show names). Decisions D-061 to D-065 recorded, CA answers appended to the register, retention runbook updated (7 years for records and backups, India).
- **Tests actually run (`pnpm verify`):** 2116 unit (+4 expected-fail, 94 files), 1006 database/Auth (32 files), production build, bundle scan; browser 58 passed and 3 failed, all three being wrong spec expectations (top bar shows the e-mail, members list now labels by name, re-open form disappears with the lock), fixed and rerun alone: 12 of 12 passed. `format:check`, `lint`, `typecheck`, `hygiene` clean after the fixes. The full gate was NOT rerun as one run after the fixes. Secret scan in a Linux container (gitleaks 8.30.1, 43 commits): first run found 4 secret-shaped test strings, rebuilt at run time, the unpushed commit amended, second run "no leaks found".
- **Not verified:** CI on GitHub for this commit; hosted anything (Supabase key header format, custom SMTP, templates, redirect allow-list); a real SMTP relay or TLS; the browser behaviour at 360 px and by keyboard for the new pages; two-step reset for an account that has it; large audit logs (export caps at 50,000 rows).
- **Open owner/CA items:** the privileged key stays a stated risk (SD-02 open); whether Mumbai region is enough or the backup copy must sit on the CA firm's server; the CA's written confirmation of the audit-trail rule text and date (CA-13); DPDP (CA-10); the owner choosing an SMTP provider; the quota question before e-mail sign-up is ever switched on (any verified stranger can create a company); point-in-time backup stays not approved (R-2).
- **Security observations:** a flagged administrator is treated as not an administrator until they change the temporary password; the database itself does not read the must-change flag (the guard is in the application boundary: gap noted); display names come from user-writable metadata and are labels, never identities.

### 2026-12-09 - Phase 3b items and perpetual stock (D-064)
- **Done (local, not pushed):** items (name, code, unit, default rates), stock ledgers chosen or created in Settings (Inventory, Cost of Goods Sold, Stock Adjustments), a stock adjustment voucher for opening stock and corrections, item lines on invoices and bills, purchases debit Inventory, sales post Dr Cost of Goods Sold / Cr Inventory inside the same voucher (kept off the printed invoice), weighted-average and FIFO valuation, the negative-stock choice, the item stock ledger and stock summary (which reconciles to the Inventory ledger), CSV exports, reversal at the original cost, both stock policies locked once stock is posted. Migration `20261203000000_items_and_stock` (applied; `pnpm db:drift`: no difference). Spec: `docs/features/3b-items-and-stock.md`; `db.md` section 8; TIR-066.
- **Tests actually run (`pnpm verify`, exit 0):** hygiene, format, lint, typecheck, 2202 unit (+4 expected-fail, 98 files), 1167 database/Auth on real PostgreSQL (34 files, 6 skipped), production build, bundle scan, 63 browser E2E (9.6 min; the 2 new stock tests passed).
- **Not verified:** CI on GitHub; hosted anything; the stock pages at 360 px and by keyboard or screen reader; large item or movement volumes; the Linux run.
- **Open (CA, not decided by the assistant):** every valuation rule is an assumption and not Chartered-Accountant-verified (weighted average and FIFO to the paisa with half-up rounding, short quantity at last known cost, no method change once stock exists, no separate closing-stock figure). Listed in `docs/ca-second-options.md` and the spec section 14.
- **Security observations:** new tables are tenant-scoped, forced row-level security, no direct DML for `app_runtime`; SD-02 and SD-13 unchanged (open).

### 2026-12-09 - Phase 4 GST (D-065) and the whole-company export (D-066)
- **Done (local, not pushed):** (1) **GST on invoices and bills**: company registration (type, optional GSTIN, state), party GSTIN and state, a tax-rate master the company fills in (none built in), HSN/SAC on items and copied onto lines, place of supply, CGST + SGST (each half) inside the company's state and IGST outside, six GST ledgers chosen by the company, tax lines inside the invoice voucher, a printed Tax Invoice with tax summary by rate, both tax-rounding options (`invoice_total_only`, `per_tax_line`) and the scope choice, a GST working-paper report and CSV working papers; migration `20261204000000_gst`; spec `docs/features/4-gst.md`, `db.md` section 9, TIR-072 to TIR-075. (2) **Company data export**: a dated ZIP of CSV files and a manifest with SHA-256 values; spec `docs/features/6e-company-export.md`; TIR-070; D-066.
- **Tests actually run (`pnpm verify`):** hygiene, format (20 files with CRLF line endings were rewritten by Prettier), lint (one `khata/no-float-money` error on a column-count variable name, renamed), typecheck, 2455 unit (+4 expected-fail, 107 files), 1335 database/Auth on real PostgreSQL (38 files, 6 skipped), production build, bundle scan; browser 66 passed and 2 failed, both wrong spec expectations (a table label `Lines of this tax invoice`, a `Content-Length` header the production server does not forward), fixed in the specs only and the two specs re-run green (5 tests). Secret scan of the full history: see the commit entry.
- **Not verified:** one all-green browser run of the final tree (the 66 + 5 split above); CI on GitHub; hosted anything; GST pages and the export page at 360 px by eye and with a screen reader; real paper print; large volumes; opening the ZIP on macOS or in a spreadsheet.
- **Open (CA, not decided by the assistant):** every GST rule is built from the structure as understood by the builder and is NOT CA-verified (state-code list 01-27, 29-38, 97, 99; GSTIN shape without checksum; intra-state test; the two rounding options and CGST/SGST equality (a one-paisa difference is tested and stated); whole-rupee round off on a tax invoice; ledger classes; HSN summary blank per-HSN tax under `invoice_total_only`; reporting period of reversals). Lists: `docs/features/4-gst.md` section 14 and `docs/ca-second-options.md`. Export: the CA's view of the form, the keeping place, encryption, how often.
- **Security observations:** new tables are tenant-scoped with forced row-level security and no direct DML for `app_runtime`; the export route refuses cross-site requests, is `no-store`, and records an audit event without data; the export omits e-mail addresses and auth ids; SD-02 and SD-13 unchanged (open).

### 2026-12-09 - Quotations and orders (D-067), GST records in the export, performance baseline and security self-review
- **Done (local, not pushed):** (1) quotations, sales orders and purchase orders as non-posting documents with their own numbers, a draft -> issued lifecycle, revise, convert to an invoice or bill draft, print pages; migration `20261205000000_quotes_and_orders`; spec `docs/features/3c-quotations-and-orders.md`; D-067. (2) the GST records (registration, ledgers, rates, party details, per-invoice tax lines, HSN/SAC) added to the whole-company export. (3) a **performance baseline** on a scratch database (`docs/performance-baseline.md`, `scripts/perf/`) and a **security self-review** (`docs/security-self-review-2026-12.md`), by the builder, not an independent test.
- **Headline finding (performance):** every row-level-security SELECT policy evaluates `app.has_permission()` once per row; a 5,000-line company already takes 4.5 s for the Dashboard, 50,000 lines break several pages, 200,000 lines time out 9 of 17 operations. The measured fix (evaluate once per statement) is 14-150x faster with the same meaning. **Not fixed yet in code**; scheduled as the next step (migration `20261206000000_performance_policies_and_indexes`). Also found: the Dashboard "recent activity" sorts ids as text (wrong rows shown as newest), an audit "Who" list that reads the whole log, a ledger-statement planner cliff.
- **Tests actually run (`pnpm verify`):** hygiene, format, lint, typecheck, 2540 unit (+4 expected-fail, 109 files), 1526 database/Auth on real PostgreSQL (40 files, 9 skipped), production build, bundle scan; browser 69 passed and 1 failed (the quotations spec: a row selector matched two rows), fixed in the spec only and re-run green (2 tests). Secret scan of the full history: see the commit entry.
- **Not verified:** one all-green browser run of the final tree; CI on GitHub; hosted anything; the new pages at 360 px by eye and with a screen reader; the migration chain rebuilt from an empty database (`db:drift` replays it in a shadow database and found no difference); the export at 50,000+ lines (the baseline says it times out at that size as shipped).
- **Known gaps:** the quotations builder edited its own migration after applying it locally (the local `_prisma_migrations` checksum is stale; a rebuild applies the final file); `save_invoice_draft` has the same duplicate-submit race that was fixed in the new draft function; the audit viewer shows a generic line for the new entities; line and tax-line audit rows have NULL `entity_id`.
- **Security observations:** new tables are tenant-scoped with forced row-level security and no direct DML for `app_runtime`; the self-review lists residual risks and a 25-item probe checklist; SD-02 and SD-13 unchanged (open).

### 2026-12-09 - Performance fixes from the baseline (D-069) and the credit/debit-note design (D-068)
- **Done (local, not pushed):** migration `20261206000000_performance_policies_and_indexes`: the 28 company-scoped SELECT policies now evaluate the permission once per statement instead of once per row (same meaning; the migration refuses to run unless the set is exactly the 28 reviewed), an audit index for the "Who" list, extended statistics for the ledger statement; code: the Dashboard "recent activity" no longer sorts ids as text, the audit "Who" list is a loose index scan, the ledger statement is materialised, ageing and payment status group by party once. A regression guard test fails if a future policy calls the permission unwrapped. Measured on scratch databases: at 50,077 lines the Dashboard, Balance Sheet and Audit page went from failing at the 15 s limit to 45-384 ms; 54 slow cases 4.5-320x faster (median 15.3). Credit and debit notes were designed (read-only) and recorded as D-068; the build follows.
- **Fixed on the way:** `tests/db/business-documents.test.ts` counted documents across all companies as the table owner, so it failed on any database that a browser run had touched; now scoped to the test's company.
- **Tests actually run (`pnpm verify`, exit 0):** hygiene, format, lint, typecheck, 2540 unit (+4 expected-fail, 109 files), 1543 database/Auth (42 files, 9 skipped), production build, bundle scan, 70 browser tests in one run (10.8 min).
- **Not verified:** CI on GitHub; hosted Supabase (the pooler, network and cold cache are not in the numbers); concurrency; the 200,000-line company after the fix; the whole-company export is NOT fixed at 50,000 lines (14.6 s, 0.4 s under the 15 s limit; above that it is refused by its own row cap): it needs a snapshot and a time budget and decisions on the row cap and the audit volume (the audit trail is 74% of the database); the migration's header comment says "about 77 bytes" per audit-index row, the measured figure is about 141 (db.md has the right one; the applied migration file was not edited).
- **Security observations:** the policy rewrite is covered by the isolation, adversarial, permission and catalogue suites, unchanged and passing; a token that expires during one long statement is now judged once at its start (stated in D-069); SD-02 and SD-13 unchanged (open).

### 2026-12-09 - Credit notes and debit notes (D-068)
- **Done (local, not pushed):** two new voucher types raised against one POSTED original of the same party: a **credit note** (sales return or allowance: reduces sales, the receivable and, when the original was taxed, output tax) and a **debit note** (purchase return or allowance: reduces purchases or inventory, the payable and input tax). The database copies party, ledgers, tax rate, HSN/SAC and place of supply from the original; the browser sends only the original's line number and a quantity or amount; the cumulative quantity or amount against an original line can never exceed it (enforced under a lock on the original); a posted note is never edited (reversal + replacement); reversing an original that has live notes is refused. Stock: returned goods re-enter at the ORIGINAL cost of the linked sale line (a new layer under FIFO); goods sent back leave at the original purchase price. Ageing: a live note comes off its own invoice (option B). GST working paper: notes as labelled rows in the existing registers. The whole-company export gains three note files (24 files in all). Migration `20261207000000_credit_debit_notes`; spec `docs/features/3d-credit-and-debit-notes.md` (section 17 lists what is unfinished); `db.md` 9c; TIR-078, TIR-079.
- **Tests actually run (`pnpm verify`):** hygiene, format, lint, typecheck, 2589 unit (+4 expected-fail, 111 files), 1675 database/Auth on real PostgreSQL (45 files, 9 skipped; 79 + 21 + 2 note tests and a seeded property test), production build, bundle scan; browser 71 passed and 1 failed (the notes spec's final console check counted its own deliberate request of a missing page), fixed in the spec only and the spec's 2 tests re-run green. Secret scan of the full history: see the commit message.
- **Not verified:** the browser spec for the notes was written against the real UI strings and run only in the gate; no check at 360 px or with a screen reader; the migration chain rebuilt from an empty database (`db:drift` replays it in a shadow database and found no difference); volume; every tax, rounding, cost and stock rule is NOT CA-verified (questions C1 to C13 in the spec).
- **Not built:** notes that increase an amount, standalone notes, refunds of cash, e-invoice, reason codes, supplier price reductions on stocked goods (refused with a message).
- **Security observations:** new tables are tenant-scoped with forced row-level security (policies in the once-per-statement form required by D-069), no direct DML for `app_runtime`; SD-02 and SD-13 unchanged (open).

### 2026-12-09 - Final gate on the complete local tree (HEAD `cadd309`)
- **Tests actually run (`pnpm verify`, exit 0, one single run on the committed tree):** hygiene, format, lint, typecheck, 2589 unit (+4 expected-fail, 111 files), 1675 database/Auth on real PostgreSQL (45 files, 9 skipped), production build, bundle scan, **72 browser tests passed, 0 failed (13.7 min)**. Secret scan of the full history (48 commits, gitleaks 8.30.1 in an ubuntu container): no leaks.
- **State:** stock (D-064), GST (D-065), whole-company export (D-066), quotations and orders (D-067), credit and debit notes (D-068) and the performance fixes (D-069) are built and committed locally; nothing is pushed.
- **Not verified:** CI on GitHub for these commits; the Linux/Chromium database and browser run; hosted anything; screen readers, Firefox/Safari and phones for the new pages; volumes beyond the scratch-database baseline; the migration chain rebuilt from an empty database; every GST, stock, rounding and credit-note rule is NOT CA-verified.
- **Open for the owner:** push when ready; the Phase 6 prompt (any Vercel or Supabase action needs explicit approval); the whole-company export is too slow above about 50,000 lines (14.6 s against a 15 s limit) and needs decisions on its row cap and the audit volume; the CA's verification of the rule lists; SMTP provider; point-in-time backup stays the last decision.

### 2026-12-09 - Hosting and database provider decision (D-070); documentation only
- **What changed:** `docs/decisions.md` gains D-070 on the owner's budget statement (Vercel Pro credit almost used, Supabase Pro about $25, open to Neon or another provider if free or already paid): stay on Supabase Pro (Mumbai) for database and sign-in, Vercel Pro (`bom1`) for the app, no provider switch, no new paid item, no second paid project for staging, backups without the paid add-on. No code, migration or test changed.
- **Why not Neon:** the sign-in layer is built on a Supabase-compatible Auth server (15 files), Neon has no such server, its region list read today has no Mumbai, and its free plan stops compute at the monthly hours.
- **Tests actually run:** none (documentation only). **Not verified:** no hosted account or resource was inspected or changed; every price and the Neon region list come from vendor web pages read on 2026-12-09, not from the owner's dashboards; the Vercel cost estimate is arithmetic, not a measurement.
- **Open for the owner:** the region and other users of the existing Supabase project (a new dedicated project would be a new paid item); a Spend Management budget in the Vercel dashboard before the first deployment; whether any overage is acceptable; explicit approval for the first hosted step (the read-only inspection of SD-13/SD-08). Point-in-time backup stays the last decision.

### 2026-12-09 - Phase 6 build: export hardening (D-072), hosted backup tool (D-071), hosted provisioning tool (D-073), launch checklist
- **Built (local only, nothing hosted contacted):** whole-company export reads one `REPEATABLE READ, READ ONLY` snapshot through a new opt-in boundary option and a lean audit read (50,093 voucher lines 13.6 s to 5.8 s; 85,076 lines failed at 20.5 s before, now 11.2 s; 200,001 refused in 0.25 s); `pnpm db:backup:hosted`, `db:backup:decrypt`, `db:restore-drill:hosted` (encrypted `.kgbak`, node:crypto only); `pnpm db:provision:hosted` with `--check`, `--apply`, `--verify`; `docs/runbooks/launch-and-rollback.md`, `hosted-backup.md`, `hosted-provision.md`; D-070 (hosting and provider decision).
- **Also fixed:** `tests/db/phase1a-modules.test.ts` left one orphan `company_policies` row per run (21 in the development database, which made `pnpm db:restore-drill` fail); the cleanup now deletes it and the 21 orphans were removed (all foreign keys scanned: no other orphans).
- **Tests actually run:** `pnpm verify` exit 0 on the tree with the export and backup work: 2686 unit (+4 expected-fail), 1709 database (9 skipped), production build, bundle scan, 72 of 72 browser tests (14.0 min). Then Q's own run: hosted-provision 13 passed (68 s), with hosted-backup and migrations 26 passed (83 s), tests/scripts and tests/structure 307 passed. Secret scan of 50 commits (HEAD 143bce3): no leaks.
- **Not verified:** everything on the real Supabase and Vercel platforms (pooler, the `postgres` role's rights, TLS certificate, role creation end to end); concurrent exports; the cryptographic format has no independent review; accounts are not in the backup.
- **Open for the owner:** hosted inspection output (SD-13, SD-02), Supabase project region, approval before the first hosted run of the provisioning tool, the export cap (Q-011), the CA's sign-off.
