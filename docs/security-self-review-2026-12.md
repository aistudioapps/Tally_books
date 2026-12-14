# Security self-review, December 2026 (builder self-review)

> **What this is.** A STRIDE-style review of the security-relevant features built on 2026-12-08 and 2026-12-09, written by the build team (the assistant that wrote the code, working as workstream J, which did not write most of these features). **It is a builder self-review, not an independent penetration test and not a security audit by a third party.** The people who built a system are the least likely to see its blind spots; treat this document as a map for the real test, not as a substitute for it.
> **What this is not.** It is **not a statement that Khata Grid is secure**, and it makes **no compliance claim** of any kind (no DPDP, no ISO, no SOC, no statutory claim). Nothing here is Chartered-Accountant-verified. SD-02 and SD-13 stay OPEN and are not accepted or closed by this document.
> **How it was done.** Source files, migrations, tests and documents were read (labels below). **No test was executed for this review**, no hosted Supabase or Vercel resource was touched, no external network was used, and the shared development database was not used (the performance workstream used its own scratch database). Statements about what a test "covers" mean that the test file exists and its name or body, as read, asserts the behaviour; they do not mean it was re-run today.
> Evidence labels: **[read]** = verified by reading the code or migration named ; **[test]** = a named test asserts it (read, not re-run) ; **[doc]** = stated in a project document, not independently verified ; **[unverified]** = not checked, usually because it is hosted ; **[inference]** = my reasoning from the above.
> Reviewed state: local commit `52441dd` plus the other builders' uncommitted work was **not** reviewed (the export change of workstream H and the quotations and orders migration `20261205000000_quotes_and_orders` of workstream I). Date of review: 2026-12-09.

## 1. Scope and method

Twelve areas, as requested: (A) accounts and platform-administrator accounts, (B) e-mail sign-up and password reset, (C) SMTP and administrator alerts, (D) company policies, (E) the audit trail, (F) stock, (G) GST, (H) the whole-company export, (I) invitations, (J) the proxy and the Content-Security-Policy, (K) tenant isolation and row-level security, (L) the privileged Auth key (risk R-1).

For each: the assets, the entry points, the controls that exist (with the file that implements them), the residual risks and gaps, and what to do about them. Cross-cutting findings are in section 5 (gap register G-01 to G-14), recommendations in section 6, the 25 "what a penetration tester would try first" probes in section 7, missing tests in section 8, and what was not verified in section 9.

Sources read: `CLAUDE.md`, `docs/DEVELOPMENT_STANDARD.md` section 7, `docs/security-design-review.md`, `docs/tenant-input-reviews.md`, `docs/decisions.md` (D-044 to D-048, D-061 to D-066, Part D and Part E), `prompts.md` (the 2026-12-01 to 2026-12-09 entries and their "not verified" lists), `docs/mvp-release-readiness.md`, `docs/runbooks/invitation-email.md`, `SECURITY.md`, the migrations `20261129000000` to `20261204000000`, and the code named in each table.

## 2. Assets and trust boundaries

| Asset | Where it lives | Who may touch it | Boundary that protects it |
|---|---|---|---|
| Books of account (vouchers, lines, invoices, stock, GST records) | PostgreSQL schema `app`, forced row-level security | members with the right permission of that company | `app_runtime` has SELECT only on tenant tables; all writes go through reviewed SECURITY DEFINER functions; policies filter on the verified company and permission [read: migrations] |
| The audit trail | `app.audit_log` | read: `audit.view`; write: definer functions only | append-only triggers for every role, TRUNCATE included [read: `20261129000000` lines 146 to 149] |
| Auth accounts (password hashes, TOTP secrets) | Auth service (GoTrue), schema `auth` | the Auth service; `app_runtime` cannot read `auth` [test: `roles-and-grants`, `adversarial`] | network and key separation |
| Session tokens | two httpOnly cookies, `__Host-` prefix in production, SameSite=Lax [read: `src/lib/auth/cookies.ts`] | the server only | cookie attributes, `getUser()` verification on every request [read: `src/lib/auth/session.server.ts`] |
| The Auth admin key `AUTH_ADMIN_KEY` | server environment variable | one module, `src/lib/auth/admin-api.server.ts` [read; test: `tests/structure/admin-key.test.ts`] | structural test, environment schema, off when unset |
| The strong-identity HMAC secret | inside the database (local and CI only) | not readable by `app_runtime` [doc: D-047] | privilege matrix |
| Invitation tokens | shown once to the inviter; stored only as SHA-256 | the invitee | 256-bit token, hash only, `token_hash` unreadable by `app_runtime` [read: `20261129030000`; test: `invitations.test.ts`] |
| SMTP credentials, alert recipient | server environment | the mail module | environment schema, production TLS rules [read: `src/lib/mail/transport.ts` lines 87 to 91] |
| The company export ZIP | built in memory per request, streamed to the browser; afterwards in the person's hands | `audit.view` plus four read permissions | route guard, `no-store`, audited event [read: `src/app/companies/[companyId]/export/download/route.ts`] |

Trust boundaries: browser to Next.js server (cookies, Server Actions, route handlers); Next.js server to Auth service (HTTP, admin key); Next.js server to PostgreSQL as `app_runtime`; Next.js server to an SMTP relay; operator workstation to the database as `app_owner` (migrations, CI only). **The browser is untrusted, and so, for the purposes of the SD-02 position, is the application itself once it is compromised** (the session-variable context is a guardrail, not a boundary; D-044).

## 3. Entry points reviewed

Pages and Server Actions under `src/app/**` (login, logout, signup, forgot-password, reset-password, account/password, account/mfa, invitations/accept, admin, admin/users, and every `companies/[companyId]/**` page and `actions.ts`); route handlers: `src/app/auth/confirm/route.ts`, `src/app/api/health/route.ts`, the CSV export routes under `reports/**`, `audit/export`, `items/export`, `stock/export`, and `export/download`; `src/proxy.ts`; the database functions callable by `app_runtime`; the Auth service endpoints the application calls; the mail transport.

## 4. Review by area

### A. Accounts and platform-administrator accounts (D-062)

**Assets:** Auth accounts and passwords; the temporary password (visible once); the administrator list `PLATFORM_ADMIN_EMAILS`. **Entry points:** `/admin`, `/admin/users` (Server Actions `createAccountAction`, `issueTemporaryPasswordAction`), `/account/password`.

**Controls [read]:**
- `requirePlatformAdmin()` in `src/lib/platform-admin.server.ts`: verified identity from the Auth server, confirmed e-mail, e-mail on the server-side list, not flagged, two-step verified (`aal2`); every refusal is the same `notFound()`. Called in the page, again in each Server Action (`src/app/admin/users/actions.ts`) and a third time inside the module (`src/modules/platform-admin/accounts.ts`). [test: `src/lib/platform-admin.test.ts`, `tests/e2e/admin-accounts.spec.ts`]
- Temporary passwords: `node:crypto.randomInt`, 16 characters, about 98 bits, shuffled (`src/lib/auth/temp-password.ts`). [test: `temp-password.test.ts`]
- A flagged account (`app_metadata.must_change_password`, which a user cannot edit; the Auth server answers 403 to a self-update) cannot reach tenant data: `withUser`, `withTenant` and `provisionUser` throw `PasswordChangeRequiredError`. [test: `tests/db/admin-accounts.test.ts`]
- Password change ends the other sessions and requires the current password. [test: `admin-accounts.test.ts`]
- Target ids must be UUIDs found in a bounded scan (25 pages) of the Auth server's own list before the key is used (TIR-062).

| STRIDE | Scenario | Control | Residual |
|---|---|---|---|
| S | Someone pretends to be the platform administrator | list + confirmed e-mail + `aal2`, server-side only | Correctness depends on the Auth server only confirming an address its owner controls; hosted Auth settings (confirmation required, secure e-mail change) are **[unverified]** |
| T | The administrator resets another person's password | by design: any account in the Auth list, including another platform administrator or a company Owner | **G-02:** no restriction, no notification to the affected person; if the target has no TOTP factor the administrator can sign in as them |
| R | "I never did that" | administrator actions are logged and e-mailed to the alert address [doc: D-062] | **G-02:** no durable, append-only platform-level audit record (the audit log is per company); the e-mail is best effort |
| I | The temporary password leaks | shown once in the Server Action response (`no-store` per the code comment); never stored, logged or put in a URL [read: comments; test: `src/modules/platform-admin/accounts.test.ts` "logs and alerts with the TARGET ID ONLY: no e-mail, no name, no password"] | the administrator copies it by hand; there is no out-of-band delivery |
| D | Account creation flood | administrator-only, `aal2` | none material |
| E | An ordinary user reaches `/admin` | same 404 as a missing page | the two "friendly" redirects (to two-step verification, to the password page) are shown only to a listed administrator [read] |

### B. E-mail sign-up and password reset (D-062)

**Assets:** accounts, recovery sessions. **Entry points:** `/signup`, `/forgot-password`, `/auth/confirm` (GET), `/reset-password`.

**Controls [read]:**
- Sign-up is offered only when the Auth server's own `/settings` says it is open and is re-checked inside the action (`src/app/signup/actions.ts`); the default stack is invitation-only. [test: `tests/db/email-signup.test.ts`]
- No enumeration: sign-up and "forgot password" answer identically for a new and an existing address. [test: `email-signup.test.ts` "NO ENUMERATION" cases]
- `/auth/confirm`: `token_hash` shape-checked, `type` allow-listed, every failure is the same `/login?link=invalid`, fixed relative redirect targets (no `next`, no host from headers), `Cache-Control: no-store`, `Referrer-Policy: no-referrer` (`src/app/auth/confirm/route.ts`).
- `/reset-password` accepts only a session that came from an e-mailed link in the last 15 minutes (`otp` entry in the token's `amr`, `src/app/auth/recovery.ts`); an ordinary session is refused. [test: `email-signup.test.ts`]
- After a reset the other sessions and the link session are revoked; the link works once. [test: same]
- Link URLs are built from `APP_ORIGIN`, never from request headers (`src/app/auth/next-flows.server.ts`).

| STRIDE | Scenario | Control | Residual |
|---|---|---|---|
| S | Take over an account through its mailbox | e-mailed one-time links | anyone with the mailbox has the account; no second factor on recovery for accounts without TOTP |
| T | Reuse or replay a link | single use [test] | e-mail "safe link" scanners that open links can consume a one-time link (usability, not exposure) **[inference]** |
| I | Learn which addresses have accounts | identical responses [test] | response timing is not tested; **hosted** Auth behaviour is **[unverified]** |
| D | Mail bombing a victim, exhausting the SMTP quota, brute-forcing sign-in | the Auth server's own limits (local compose: `GOTRUE_RATE_LIMIT_EMAIL_SENT` 10 and `GOTRUE_RATE_LIMIT_VERIFY` 30 in the default profile, 200 and 100 in the second [read: `infra/local/compose.yaml`]) | **G-01:** the application has no rate limit, lockout or CAPTCHA of its own (SD-11 open); the hosted limits are **[unverified]**; an exhausted free SMTP quota also silences invitation and alert e-mails |
| E | Sign-up opened by the owner lets any verified stranger create companies | per-user cap of 10 owned companies [read: `20261129010000`] | **G-09:** unlimited strangers, unlimited rows per company; storage and cost abuse; owner noted the open quota question [doc: prompts 2026-12-08] |

### C. SMTP and administrator alerts (D-062)

**Assets:** the SMTP credentials, the alert channel, e-mail content. **Entry points:** invitation delivery, `notifyAdmin`, `/admin` "send test e-mail".

**Controls [read]:** header injection refused rather than cleaned (`src/lib/mail/validate.ts`: plain ASCII addresses, no control characters, bounded subject and body); names flattened with `singleLine`; production requires implicit TLS or STARTTLS with certificate verification and TLS 1.2 or later (`transport.ts` lines 89 to 91); a developer relay is refused in production (`src/lib/env/mail-env.ts`); timeouts on every step; alerts carry no personal or financial data and no error text, only the kind, route without query, error class and time (`src/lib/alerts/alerts.ts`); the link host comes from `APP_ORIGIN`. [test: `transport.test.ts`, `src/modules/invitations/smtp-delivery.test.ts` with a real in-process SMTP receiver, `src/lib/alerts/alerts.test.ts`, `tests/db/mail-smtp.test.ts`]

| STRIDE | Scenario | Control | Residual |
|---|---|---|---|
| T | CRLF or a second recipient injected through a name or address | refused or flattened [test] | `validate.ts` has no test file of its own; it is covered through the transport and delivery tests |
| I | Personal data in alerts or logs | alerts carry no data; redaction in the logger (`src/lib/logging/redact.ts`) | the invitation e-mail necessarily carries company name, role, inviter name and the link to a third-party relay (processing terms are an owner and legal item) |
| D | Alert flood to the owner's mailbox | throttle of one e-mail per kind and route per 10 minutes | **G-12:** the throttle is in the memory of one process (several serverless instances each send), and `admin_*` kinds are never throttled [read] |
| R | An alert is the only trace of a failure | structured log line always written | the log platform and its retention do not exist yet **[doc: readiness table "no monitoring"]** |
| E | SMTP password theft | environment variable, never `NEXT_PUBLIC_*` (schema rejects secret-looking public names) | **[unverified]** with a real relay; SPF, DKIM and DMARC are provider-side items not done |

### D. Company policies (D-061)

**Assets:** six settings that change accounting output or records handling (`year_end_treatment`, `tax_rounding`, `stock_valuation`, `negative_stock`, `gst_scope`, `retention_years`). **Entry points:** Settings page and `src/app/companies/[companyId]/settings/actions.ts` (TIR-065).

**Controls [read/test]:** `app.set_company_policy` (current version in `20261203000000` lines 1323 to 1420) requires membership and `company.update`, allow-lists the key and each value (`kg_invalid_policy`), accepts a retention only as 7 to 100 whole years, locks `year_end_treatment` once a financial year is locked or a closing voucher exists, and locks `stock_valuation` and `negative_stock` once any stock movement exists (`kg_policy_locked`); every change is captured by the audit trigger. [test: `tests/db/company-policies.test.ts`, `tests/db/stock.test.ts`]

| STRIDE | Scenario | Control | Residual |
|---|---|---|---|
| T | An Admin flips a policy to change reported numbers | permission `company.update`, audited with before and after images; three of the six settings lock [read] | `tax_rounding` and `gst_scope` are never locked: a change alters only documents created afterwards, and nothing records on a document which setting produced it except the audit history **[inference]**; `retention_years` can be lowered back to 7 at any time (it deletes nothing, D-038) |
| R | Who changed it | audit trigger plus actor-name snapshot | name is user-writable metadata (G-07) |
| E | A custom role with `company.update` | permissions are explicit; no-escalation rule [test: `adversarial.test.ts`] | the sensitive-permission set for two-step verification is provisional [doc: D-048] |

### E. The audit trail (D-041, D-063)

**Assets:** `app.audit_log`. **Entry points:** triggers on every tenant table, `app.record_audit_event`, the viewer (`/companies/[id]/audit`) and its CSV export.

**Controls [read]:** append-only for every role by triggers on UPDATE, DELETE and TRUNCATE (`20261129000000` lines 146 to 149); `db_role` records the LOGIN role (`session_user`), which the session context cannot forge; rows are inserted only by `app_definer`'s functions; CHECK constraints on shape, entity type, id length and `details` size; secret columns excluded from images (e-mail, full name, `token_hash`); SELECT policy: current company and `audit.view`; the export is itself audited and refuses `sec-fetch-site: cross-site`. [test: `tests/db/audit.test.ts` (append-only for every role; "KNOWN LIMIT: a superuser can disable the trigger"), `audit-trail.test.ts` (coverage of every table, exclusions), `audit-viewer.test.ts`]

| STRIDE | Scenario | Control | Residual |
|---|---|---|---|
| T | Rewrite history | triggers [test] | **G-06:** a database superuser or the owner of the triggers can disable them (D-038, tested as a known limit); there is no hash chain and no copy outside the database |
| T | Forge an application event | `app.record_audit_event` checks only that the caller is a verified member of the current company and that the text has the right shape [read: `20261202100000` lines 119 to 139] | **G-06:** any active member, whatever the role, can write an `app` event with any action name (up to a 4 KB `details`); only a compromised application can reach it today, but the allow-list a CA-facing trail would want does not exist |
| R | "The name in the trail is not who did it" | actor id kept next to the name snapshot | **G-07:** the name comes from user-writable Auth metadata, so two people can carry the same name; the CA's description asks for the person's name |
| I | Read the trail | `audit.view` | the log holds before and after images of business data, so `audit.view` is as sensitive as `vouchers.view` |
| D | Log growth | none; no partition or archive | measured in the performance baseline (`docs/performance-baseline.md`, F-7): about 2.2 audit rows per voucher line, about 2 KB per line with indexes, 74 % of a 949 MB test database; the Audit page and the export are the slowest operations as shipped [measured] |
| (gap) | A complete 7-year copy | export caps | **G-10:** the audit export stops at 50,000 rows and the company export at 200,000 rows per file [doc: prompts 2026-12-08; read: `src/modules/company-export/limits.ts`], which a busy company passes; neither can then produce the complete trail the CA's retention answer asks for |

### F. Stock (D-064)

**Assets:** items, stock movements, positions, layers, the three stock ledgers. **Entry points:** items and stock Server Actions, invoice item lines, CSV exports (TIR-066).

**Controls [read]:** tenant tables with forced row-level security and no direct DML; `items_guard`, `stock_movements_guard`, `stock_movements_immutable` (BEFORE UPDATE OR DELETE), `no_delete` and `no_truncate` triggers on stock tables; every table has `audit_capture` (`20261203000000` lines 253 to 352); a per-company counter row serialises all stock postings and `not_allowed` negative stock is refused under that lock; valuation is computed in the database; a reversal puts stock back at the original cost. [test: `tests/db/stock.test.ts` (including "concurrency (real committed transactions)"), `stock-module.test.ts`]

| STRIDE | Scenario | Control | Residual |
|---|---|---|---|
| T | Change a past movement or its cost | immutable triggers; reversal at original cost [test] | valuation rules are builder assumptions, not CA-verified [doc: D-064] (an accounting, not a security, risk) |
| E | Post stock without permission | `vouchers.create/post/reverse`, `accounts.manage`, `company.update` re-checked in each function [doc: TIR-066] | none found |
| D | One company's long transaction blocks its own stock postings | lock timeout 5 s on `app_runtime` [read: `scripts/db/bootstrap.mjs` line 88; test: `roles-and-grants`] | by design a company's stock postings are serial; **not load-tested** (see the performance baseline) |
| I | Cost and margin data | readable with `vouchers.view` and `accounts.view` | permission design, not a defect |

### G. GST (D-065)

**Assets:** registration, GSTIN of the company and of parties, tax-rate master, tax lines inside invoices, working papers. **Entry points:** `settings/gst`, party and item tax details, invoice save, the GST report and CSV working papers (TIR-072 to TIR-075).

**Controls [read/test]:** the browser can propose `placeOfSupply`, `taxRateId`, `hsnSac`; the database works the tax out itself and snapshots GSTIN and state (`app.save_invoice_draft`); `tax_rates_guard`, `invoice_tax_lines_guard`, `no_delete`, `no_truncate` and `audit_capture` triggers (`20261204000000` lines 259 to 316); another company's rate or ledger is `kg_not_found`; the GSTIN shape and state-prefix rule is a CHECK constraint; the working-paper CSVs use the guarded CSV writer. [test: `tests/db/gst.test.ts`, `gst-invoices.test.ts`, `gst-module.test.ts`]

| STRIDE | Scenario | Control | Residual |
|---|---|---|---|
| T | A browser-supplied tax amount | none accepted: schemas carry no amount [read: TIR-073] | none found |
| T | A mistyped GSTIN is stored | shape and state-prefix check only (no check digit) [doc: D-065] | integrity risk the CA should decide on; not a security hole |
| I | Party GSTINs and names in the CSV working papers | `vouchers.view` plus `accounts.view` | any member with those two read permissions can download the register; there is no separate "export" permission **[inference]** |
| E | Change registration or tax ledgers | `company.update` (and `accounts.manage` to create ledgers), audited | none found |

### H. The whole-company export (D-066, workstream H; **the committed version `52441dd` only**)

**Assets:** a copy of everything a company holds, as CSV. **Entry points:** `/companies/[id]/export` and `/export/download` (TIR-070).

**Controls [read/test]:** `readInCompany(user, hint, "audit.view")` then `accounts.view`, `vouchers.view`, `fy.view` and `members.view` (a partial role gets the same 404, not a partial copy); every query filters on the verified company; members are exported without e-mail or Auth ids; cross-site requests refused (`sec-fetch-site`); `no-store`, `nosniff`, a file name rebuilt from a slug and checked against `SAFE_ZIP_NAME`; the event `audit.exported` is written with counts only; the CSV writer prefixes `'` to text cells that start with `=`, `+`, `-`, `@`, tab or CR (`src/lib/csv.ts`; the export test asserts `'=HYPERLINK(...)`); caps of 200,000 rows per file and 100 MB; one export per user per process (`guard.ts`); consistency by comparing row counts and the newest audit row before and after (up to three attempts). [test: `tests/db/company-export.test.ts`, `src/modules/company-export/*.test.ts`, `tests/e2e/company-export.spec.ts` (written, **not yet run** per TIR-070)]

| STRIDE | Scenario | Control | Residual |
|---|---|---|---|
| S/E | Download another company's data | 404 for non-member, wrong permission or malformed id [test] | none found |
| T | The ZIP is altered after download | SHA-256 per file in `manifest.json` | **G-11:** the manifest travels inside the same ZIP, so it detects accidental damage, not tampering; no signature, no encryption |
| I | The file leaves the access-control boundary | audited download | the copy of the books is unencrypted on the person's disk; the CA's keeping place and encryption are open [doc: D-066] |
| D | Memory and time | caps, 20 s transaction | **G-10:** the whole bundle is held in memory (process memory grew by 34 MB, 208 MB and 290 MB for exports of 10,015, 50,077 and 5,013 voucher lines in the baseline, after the policy rewrite of its recommendation 1: noisy, not measured for the largest case); the guard works inside one process only, so several instances or several users can run exports together; as shipped the export failed by timeout at every measured size from 5,013 lines (its 16-count fingerprint ran 36 s at 50,077 lines), and even with the rewrite it takes 15.7 s at 50,077 lines against the 20 s limit (performance baseline F-8) |
| R | CSRF on a GET that writes an audit event | `sec-fetch-site: cross-site` refused; cookie is SameSite=Lax (a top-level cross-site GET still sends it) | a browser that omits `Sec-Fetch-Site` is not covered **[inference]**; the attacker cannot read the response, so the harm is a forced heavy export and an audit row |

### I. Invitations (D-039)

**Assets:** the invitation token and the membership it grants. **Entry points:** `members` Server Actions, `/invitations/accept` (the token is in the URL fragment, never sent to a server).

**Controls [read/test]:** 256-bit token, SHA-256 only stored, `token_hash` unreadable by `app_runtime`; single use with a row lock (two simultaneous acceptances: exactly one wins); expiry (default 7, cap 30 days); revocable; acceptance needs a signed-in user whose verified e-mail and stored e-mail both equal the invited address, and an inviter who is still an active member with `members.invite`; every failure is the same `kg_invitation_invalid` and a wrong account does not consume the token; a role above the inviter's is refused; 100 pending invitations per company (`20261129030000` lines 163 to 221; `tests/db/invitations.test.ts`).

| STRIDE | Scenario | Control | Residual |
|---|---|---|---|
| S | Accept someone else's invitation | e-mail equality on both sides [test] | `app.accept_invitation(p_token_hash, p_auth_email)` takes the verified e-mail as a parameter from the application; in the strong identity mode the database could read it from the verified token instead **[inference, minor]** |
| T | Guess the token | 256 random bits, hash stored | none |
| I | Link in transit | fragment, one-time display, never logged [test] | the e-mailed copy lives in the invitee's mailbox for the expiry period |
| E | Grant a higher role | no-escalation rule [test: `invitations.test.ts`, `adversarial.test.ts`] | none found |
| D | Invitation spam to strangers | cap of 100 pending per company | **G-01:** no per-recipient or per-day limit; a real relay would carry the abuse |

### J. The proxy and the Content-Security-Policy (D-034, D-050)

**Controls [read/test]:** `src/proxy.ts` refreshes sessions and sets a per-request nonce CSP; it makes no authorisation decision, so bypassing it weakens the CSP at worst (the data layer verifies every request). CSP: `script-src 'self' 'nonce-...' 'strict-dynamic'` (no `unsafe-inline`; `unsafe-eval` and inline styles in development only), `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `upgrade-insecure-requests` in production. Static headers from `next.config.ts`: `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, COOP and CORP `same-origin`, HSTS (production, no `preload`). Cookies are httpOnly, `__Host-` in production, SameSite=Lax. No `dangerouslySetInnerHTML` and no `$queryRawUnsafe` or `$executeRawUnsafe` in application code [read: grep over `src`, excluding the generated client]. [test: `src/lib/security-headers.test.ts`, `src/proxy.test.ts`, `tests/e2e/skeleton.spec.ts`, `tests/lint/guardrails.test.ts`, `scripts/scan-bundle-secrets.mjs` in `pnpm verify`]

| STRIDE | Scenario | Control | Residual |
|---|---|---|---|
| T | Stored script in a ledger, party or company name | React escaping, CSP nonce | **no dedicated test** renders hostile names in a browser (G-13) |
| I | Cross-origin reads | CORP and COOP `same-origin`, CSP `connect-src 'self'` | none found |
| E | A dev-only helper in the production bundle | `src/app/login/dev-sign-in.ts` is a Server Action that refuses unless `NODE_ENV === "development"` (line 62) | **G-14:** it is present in the production source as a callable action guarded only by that runtime check, and no test calls it in a production build |
| D | Static assets and `/api/*` | the proxy matcher excludes `api`, `_next/static`, images | API responses get the static headers but not the nonce CSP; `/api/health` returns a fixed body [read] |
| (limit) | HSTS and `upgrade-insecure-requests` | production only | not observable on a deployed environment **[unverified]** |

### K. Tenant isolation and row-level security (D-005, D-024, D-044, D-047)

**Controls [read/test]:** every tenant table has ENABLE plus FORCE row-level security and at least one policy (`tests/db/rls-catalog.test.ts`, which fails for a new unreviewed table and pins the exact policy set); the isolation matrix is generated from the catalog (every tenant table; no direct write of any kind even for an Owner; D-044 recorded 27 tests when it was written, the count grows with the tables); `app_runtime` is a non-owner, non-BYPASSRLS login with statement, lock and idle-in-transaction timeouts of 15 s, 5 s and 30 s [read: `scripts/db/bootstrap.mjs` lines 87 to 89]; definer functions have an empty `search_path`, owner `app_definer`, EXECUTE only for reviewed roles; the permission matrix covers every system role against every write function (`tests/db/permission-matrix.test.ts`; D-044 recorded 94 tests); the adversarial set demonstrates what a compromised application can and cannot do (`tests/db/adversarial.test.ts`; 12 tests in D-044); in the strong identity mode the database verifies the user's own HS256 token and ignores `app.user_id` (`tests/db/verified-identity.test.ts`; 38 tests in D-047); a role that needs two-step verification has no permission at `aal1` in that mode (D-048).

| STRIDE | Scenario | Control | Residual |
|---|---|---|---|
| S | Forge a user id | strong mode: signed token verified by the database [test] | **G-03:** the strong mode is HS256 and enabled on the local and CI stack only; if the hosted project signs with asymmetric keys the mechanism is not applicable and the context is a guardrail (SD-02 OPEN) |
| E | A compromised application | cannot exceed the claimed user's permissions, cannot write authorisation or audit tables, cannot read `auth` or hashes [test: `adversarial.test.ts`] | it can act as any user whose live token it holds, and in trusted-context mode as any user at all; "a guardrail, not a boundary" (D-044) |
| D | An ordinary role changes its own session defaults | documented DoS lever (`ALTER ROLE ... SET statement_timeout = 0`) [test: `adversarial.test.ts`] | needs a compromised app |
| D | Policy cost | policies call `app.has_permission()` per row | **measured in the performance baseline:** 176 to 180 microseconds per row (278 in a first, loaded run), which turns books of about 50,000 voucher lines into timeouts for the honest user (a self-inflicted availability risk) |
| I | Existence leaks through errors | composite keys, per-company uniques, one generic 404 [test: e2e 404 identity checks, `adversarial.test.ts`] | response timing not tested |
| (gap) | New tables | catalog tests force review | the quotations and orders tables (workstream I) were not reviewed here |

### L. The privileged Auth key (R-1, D-062 amending D-011)

**Asset:** the key that can create accounts and set passwords. **Controls [read/test]:** one module, four operations, 8 s timeout, no redirect, no retry, key in a closure, responses reduced to seven fields (`src/lib/auth/admin-api.server.ts`); a structural test fails if the key is read anywhere else or imported by browser code (`tests/structure/admin-key.test.ts`); the feature is off when the variable is unset; every use is logged and e-mailed; the owner accepted the risk in writing (Part D, R-1).

| STRIDE | Scenario | Control | Residual |
|---|---|---|---|
| E | A compromised application, or a leaked environment, holds the key | the four operations only; no delete, no factor changes, no session minting | **G-05:** with the key an attacker can set a new password for any account; for an Owner or Admin who has a TOTP factor the attacker still needs the code, but **only in the strong identity mode does the database itself refuse an `aal1` session** for those roles; in trusted-context mode (hosted, today) that refusal is the application's alone. A non-MFA role (for example an Accountant or Viewer) is fully taken over |
| R | Use of the key not traceable | logs and e-mail | G-02 (no durable record) |
| (unverified) | Header format for the hosted key | documented in the module header | **[unverified]** against a hosted project (none was touched) |

## 5. Gap register (cross-cutting residual risks)

| Id | Gap | Severity (my judgement) | Source |
|---|---|---|---|
| G-01 | No application-level rate limit, lockout or CAPTCHA on sign-in, sign-up, forgot-password, invitation creation or export; only the Auth server's limits, whose hosted values are unverified (SD-11 open) | High before any public exposure | [read] `src/app/login/actions.ts` (no limiter), `docs/runbooks/invitation-email.md` item 7 |
| G-02 | Platform-admin actions (create account, issue temporary password) leave only a log line and a best-effort e-mail to the administrator; no durable record; the affected person is not told; any account may be targeted | High | [read] `src/modules/platform-admin/accounts.ts`, `src/lib/alerts` |
| G-03 | SD-02: the context is a guardrail; the strong mode is local/CI HS256 only; not verified or enabled hosted | High, **blocks production** (owner decision) | D-044, D-047 |
| G-04 | SD-13: hosted extension posture never inspected (`http`, `pg_net` give the database host an outbound path) | High, **blocks production** (owner decision) | D-045, `docs/runbooks/sd-13-extension-posture.md` |
| G-05 | R-1 key: account takeover for non-MFA roles after a compromise; hosted aal enforcement is application-only | Medium to High (accepted by the owner as R-1; SD-02 not closed) | D-062, Part D |
| G-06 | Audit integrity limits: superuser can disable triggers; no hash chain or off-site copy; `record_audit_event` has no action allow-list and needs no permission | Medium | [read] migrations `20261129000000`, `20261202100000`; D-038 |
| G-07 | The audit actor name is a snapshot of user-writable metadata | Low to Medium | prompts 2026-12-08 observation |
| G-08 | Backup: R-2 (no point-in-time recovery) not accepted by the owner; no scheduler for the 7-year encrypted copy; hosted restore untested | High for data-loss risk | D-061, D-063, readiness table |
| G-09 | No quotas on rows per company; sign-up (if opened) lets strangers create companies (cap 10 each) | Medium | [read] migrations; prompts 2026-12-08 |
| G-10 | Export and audit completeness and cost: 50,000-row audit export cap, 200,000-row cap per file, whole bundle in memory, per-process guard; the audit log grows about 2.2 rows per voucher line (about 2 KB per line with indexes) | Medium (availability and the 7-year-copy purpose) | [read] `limits.ts`, `guard.ts`; performance baseline |
| G-11 | The export manifest is not tamper evident and the ZIP is unencrypted | Low to Medium (owner decision on encryption) | D-066 |
| G-12 | In-memory guards and throttles (export guard, alert throttle) do not coordinate several serverless instances | Low to Medium on a hosted deployment | [read] `guard.ts`, `alerts.ts` |
| G-13 | No browser test of stored-XSS payloads in names; no production-build header test | Medium (test gap) | search of `tests/e2e` |
| G-14 | The dev-only demo sign-in Server Action is shipped in the production source behind a runtime check only | Low to Medium | [read] `src/app/login/dev-sign-in.ts` line 62 |

## 6. Prioritised recommendations

**P1, before any real user data or hosted exposure**
1. **Close the two blockers the owner already owns:** run the read-only hosted inspection for SD-13 (`docs/runbooks/hosted-readonly-inspection.md`, `scripts/hosted/readonly-inspection.sql`) with the owner's approval, and either record the owner's written SD-02 acceptance with a review date or verify DB-side token verification on the hosted project (G-03, G-04).
2. **Add rate limiting that works across instances** (G-01): a small table of attempts keyed by a hash of the e-mail address and the network address, checked inside a definer function, for sign-in, sign-up, forgot-password, invitation creation and export; plus whatever edge limits the hosting plan offers (vendor facts to be checked by the owner). Test with a real burst against the local stack.
3. **Make platform-admin actions durable and visible** (G-02): an append-only platform audit table written by a definer function (actor, target id, action, time; no password); e-mail the affected person when a temporary password is issued; refuse resetting another platform administrator unless a second administrator confirms; add the same checks to the e2e spec.
4. **Backups** (G-08): the owner decides R-2 explicitly; schedule the encrypted export to the India location the CA names and run one restore drill on the hosted project before go-live.
5. **Hosted Auth checklist** (all **[unverified]** today): confirm e-mail required, secure e-mail change, anonymous sign-ins off, minimum password length 12, session limits, custom SMTP and rate limits, signing-key type (decides the SD-02 mechanism).

**P2, before wider use**
6. **Audit hardening** (G-06, G-07): an allow-list of application event names inside `app.record_audit_event` (a lookup table checked by the function; fail closed), keep the actor id as the identity and show it beside the name in the viewer and the export, and evaluate a periodic hash-chain row or a nightly copy of the log outside the database.
7. **Export** (G-10, G-11): decide whether the audit trail should be exportable in full (paged or streamed ZIP, or a per-year export) and add a database-backed guard instead of the in-process one; offer an optional passphrase-encrypted ZIP; make the download a POST (Server Action) so it never depends on `Sec-Fetch-Site`.
8. **Fix the performance cause before it becomes an outage** (see `docs/performance-baseline.md`, recommendation 1): large books currently end in statement timeouts, which a legitimate user experiences as the product breaking and an attacker can use to hold database time.
9. **Tests to add** (section 8): stored-XSS browser test, production-build header test, forged Server Action POST, audit allow-list, rate-limit tests, export concurrency.
10. **Remove or compile out the demo sign-in action from production builds** (G-14), for example behind a dynamic import that a production build tree-shakes, plus a structure test that greps the production output for its action id.

**P3, continuous**
11. Replace in-memory throttles (G-12) with the same database-backed mechanism as item 2; add quotas per company (G-09) before opening sign-up; keep `pnpm audit:deps`, the secret scan and the bundle scan in the gate; publish a private reporting channel in `SECURITY.md` (still "to be defined"); DPDP notices and processing terms for the relay and the hosting vendors go to the owner and a lawyer (CA-10).

## 7. What a penetration tester would try first: 25 probes

"Covered by" names a test that asserts the expected result (read, not re-run). "No test" means none was found.

| # | Probe | Expected result | Covered by |
|---|---|---|---|
| 1 | As a member of company A open `/companies/<company B id>/vouchers` and `/reports/trial-balance` | the same generic 404 as for a random UUID, byte-identical | `tests/e2e/phase1a.spec.ts`, `skeleton.spec.ts`, `tests/db/auth.test.ts`, `tests/db/isolation-matrix.test.ts` |
| 2 | Call a Server Action with another company's id (bound `companyId`, or a forged id in the request) | generic refusal, no data, no write | `tests/db/context.test.ts` (`withTenant`), `companies-module.test.ts`. **No browser-level test of a hand-crafted action POST** |
| 3 | In SQL (injection assumed) `set_config('app.user_id', <victim>)` and `app.company_id` | strong mode ignores `app.user_id`; a forged company id gives zero rows without a real membership | `tests/db/verified-identity.test.ts`, `adversarial.test.ts` (the latter documents the trusted-context limit) |
| 4 | Replay an expired, tampered, other-secret, anonymous or wrong-audience JWT as `app.jwt` | no identity, every policy denies | `tests/db/verified-identity.test.ts` |
| 5 | A Viewer sends a write action (post voucher, create ledger, change a setting) | permission refusal | `tests/db/permission-matrix.test.ts`, e2e `phase1*.spec.ts` |
| 6 | An Owner with a password-only session (`aal1`) tries members, roles or unlock actions | the database denies in strong mode; the app redirects to two-step verification | `tests/db/mfa.test.ts`, `verified-identity.test.ts`. **Hosted trusted-context mode: not testable by design** |
| 7 | An Admin invites or promotes themselves above their own rank, or builds a custom role with more permissions than they hold | refused (no escalation) | `tests/db/adversarial.test.ts`, `invitations.test.ts`, `permission-matrix.test.ts` |
| 8 | Replay, expire, revoke or race an invitation token; accept with a different signed-in account | one generic refusal; a wrong account does not spend the token; exactly one of two simultaneous accepts wins | `tests/db/invitations.test.ts` |
| 9 | As `app_runtime` INSERT, UPDATE, DELETE or TRUNCATE `vouchers`, `memberships`, `audit_log` | denied for every table | `isolation-matrix.test.ts`, `roles-and-grants.test.ts`, `adversarial.test.ts`, `audit.test.ts` |
| 10 | Edit a posted voucher in place through a crafted request | refused; only reversal plus replacement | `tests/db/vouchers.test.ts` at database level. **The 2026-12-01 readiness note lists browser-level forged requests as not verified** |
| 11 | UPDATE, DELETE or TRUNCATE the audit log as app role, owner and definer; as superuser disable the trigger | rejected (`kg_audit_append_only`); the superuser bypass is a documented known limit | `tests/db/audit.test.ts` |
| 12 | Call `app.record_audit_event('voucher.posted', ...)` with an invented action as a low-privilege member (through a compromised app) | **today accepted** (G-06) | `audit.test.ts` covers membership and shape, **not an allow-list: no test of this gap** |
| 13 | Open `/admin` and `/admin/users` anonymously, as an ordinary user, as a listed administrator at `aal1`, as a flagged administrator; call the actions directly | 404, or the two designed redirects; actions refuse | `src/lib/platform-admin.test.ts`, `tests/e2e/admin-accounts.spec.ts`, `tests/structure/admin-key.test.ts` |
| 14 | Look for the Auth admin key in the client bundle, responses, error pages and logs | absent | `tests/structure/admin-key.test.ts`, `tests/scripts/scan-bundle-secrets.test.ts`, `pnpm scan:bundle`, `tests/db/admin-accounts.test.ts` |
| 15 | As an administrator issue a temporary password for another administrator or an Owner; check who is told and what is recorded | allowed by design; the target is not told; no durable record (G-02) | account flow in `tests/db/admin-accounts.test.ts`, `e2e/admin-accounts.spec.ts`. **No test of notification or durable audit (not built)** |
| 16 | Sign up and request a reset for an existing and a new address; compare bodies and timing | identical answers | `tests/db/email-signup.test.ts` (answers). **Timing: no test** |
| 17 | Use `/reset-password` with an ordinary session, reuse a link, use it after the password changed, use an unconfirmed address | refused | `tests/db/email-signup.test.ts` |
| 18 | Many sign-in attempts against one account; many "forgot password" requests for one victim | depends on the Auth server's limits; the app adds none (G-01) | **No test** |
| 19 | Put an absolute URL or `//host` in `next` on login, MFA and password pages; tamper with `/auth/confirm` parameters | only known in-app paths; fixed redirect targets | `src/lib/safe-next.test.ts`, `email-signup.test.ts` |
| 20 | CRLF, a second recipient or HTML in an invitee name, company name or e-mail used in the invitation or alert mail | refused or flattened to one line | `src/lib/mail/transport.test.ts`, `src/modules/invitations/smtp-delivery.test.ts`, `src/lib/alerts/alerts.test.ts`, `src/lib/env.server.test.ts` |
| 21 | Put `=HYPERLINK(...)`, `+cmd`, `@SUM` in a narration, party or company name and open every CSV and the export ZIP in a spreadsheet | text cells are quote-prefixed | `src/lib/csv.test.ts`, `src/modules/company-export/files.test.ts` |
| 22 | Export: another company's id; a Viewer; a cross-site GET; two exports at once; an oversized company; a request without `Sec-Fetch-Site` | 404, 404, 404, "already running", fixed "too large" message; the last is not covered | `tests/db/company-export.test.ts`, `limits.test.ts`, `tests/e2e/company-export.spec.ts` (not yet run). **No test across instances or without the header** |
| 23 | Store `<script>`, `<img onerror=...>` and SVG in ledger, party, item, company and member names and narrations; view every page, print view and CSV | rendered as text; CSP blocks inline script | **No dedicated test** (React escaping; no `dangerouslySetInnerHTML`; `src/lib/security-headers.test.ts` for the CSP builder) |
| 24 | On a production build: frame the app, read the headers on pages and API routes, look for the dev demo sign-in action | `frame-ancestors 'none'`, nonce CSP, HSTS; the demo action refuses | `src/lib/security-headers.test.ts`, `src/proxy.test.ts`, `tests/e2e/skeleton.spec.ts` (dev server). **No production-build header test, no test of the demo action (G-14)** |
| 25 | As `app_runtime`: `CREATE EXTENSION http`, `pg_net`, `dblink`; `ALTER ROLE ... SET statement_timeout = 0`; read `auth.users`; call internal helpers | refused locally; the role-setting lever works and is documented; **hosted: unknown** | `tests/db/extensions-sd13.test.ts`, `roles-and-grants.test.ts`, `adversarial.test.ts`. **Hosted: not inspected (G-04)** |

## 8. Missing tests (to add; none was written in this review)

1. A browser-level forged Server Action POST with another company's id, a posted voucher's id and a Viewer's session (probes 2, 10).
2. A stored-XSS test: hostile text in every name field and narration across pages, print views and CSV (probe 23).
3. A production-build test (`next build` plus `next start`): CSP nonce differs per request, no `unsafe-inline`, HSTS, `X-Frame-Options`, no dev-only action reachable (probe 24, G-14).
4. Rate-limit tests once the limiter exists (probe 18); a timing-distribution check for sign-in and sign-up (probe 16).
5. An allow-list test for `app.record_audit_event` once it exists (probe 12); a test that a platform-admin action leaves a durable record and notifies the target (probe 15).
6. Export: two exports by the same user against two processes; a request without `Sec-Fetch-Site`; a company above the caps (probe 22).
7. The isolation and permission matrices extended to the quotations and orders tables when workstream I commits them.
8. A hosted-environment version of probes 6 and 25 (needs the owner's approval, D-018).
9. A test that a user whose display name equals another member's name cannot be mistaken for them in the viewer and the export (G-07).
10. Alert flooding: many failing requests produce a bounded number of e-mails across instances (G-12).

## 9. What was not verified

- **Nothing was run.** No unit, database, end-to-end or lint command was executed for this review; test statements are from reading.
- **Everything hosted:** Supabase Auth settings, signing-key type, rate limits, extension list, backups, network restrictions; Vercel configuration; HSTS and the production CSP on a real deployment.
- A real SMTP relay, TLS to it, SPF, DKIM and DMARC.
- The uncommitted work of workstreams H and I (the export change and the quotations and orders migration).
- Timing side channels, denial of service under concurrent load, browser and device coverage, screen readers.
- The dependency tree beyond what `pnpm audit` and the CI jobs already report; third-party GitHub Actions pinning was not reviewed.
- Anything that needs the owner's or the CA's decision: SD-02, SD-13 (owner), R-2, the CA's written confirmation of the audit-trail rule and retention (CA-01, CA-13), DPDP (CA-10).

*End of the builder self-review. It does not replace an independent penetration test, which should be commissioned before any production launch.*

## Update 2026-12-09 (after D-072 and D-071)

- **G-10 (export completeness and cost):** reduced, not closed. The whole-company export now reads one `REPEATABLE READ, READ ONLY` snapshot, no longer fails from about 50,000 voucher lines (13.6 s to 5.8 s at 50,093 lines; 85,076 lines complete in 11.2 s; 200,001 refused early), and its audit file is read through a lean statement proven equal to the audit page's rows (D-072). Still open: the cap of about 88,000 voucher lines (Q-011), the whole bundle in memory (about 720 MB of process growth at 85,000 lines in a fresh process), the per-process guard, background or scheduled exports.
- **New code reviewed by the lead:** the `{ snapshot: true }` option on the database boundary (`src/lib/db/context.server.ts`): it only adds `REPEATABLE READ, READ ONLY`; verification, tenant context, guarded entry points and limits are unchanged, so it can only make a transaction more restrictive. The hosted backup tool (D-071, `scripts/hosted/`): the connection string is read only from `KHATA_HOSTED_BACKUP_URL`, is not passed as a command-line argument, is scrubbed from error text, and a `--confirm-host` latch must match; the server certificate is NOT verified (`sslmode=require`) and the `.kgbak` format has had no independent cryptographic review.
