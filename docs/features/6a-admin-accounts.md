# Feature Spec - Administrator-created accounts, temporary passwords, forced password change (Phase 6A)

**Status:** Built 2026-12-08 under delegated execution (D-026), workstream A. Design source: the lead's brief for D-062 (the decision-log entry is written by the lead, not here). **Not** a Chartered Accountant matter: no accounting rule is involved.
**Related:** invariants INV-06 (tenancy; this area has no tenant, see section 9) and INV-10 (no privileged credential in the browser) · decisions D-011 (amended by D-062: the Auth admin key may be held, server-only, by one module), D-024 (`withUser` / `withTenant`), D-034 (identity = the Auth server's answer), D-046 (invite-only registration), D-048 (two-step verification), D-062 · tenant-input review TIR-062 · runbook [admin-accounts.md](../runbooks/admin-accounts.md) · [registration-policy.md](../runbooks/registration-policy.md)

## 1. Objective, users, problem
Public sign-up is off (D-046), so every account has had to be created by hand in the Auth dashboard, with a password chosen by the administrator and no way for the person to replace it. Objective: a **platform administrator** creates accounts inside the application, each with a one-time temporary password, and the person is **forced to choose their own password** before they can use anything. Users: platform administrators (the owner and any people they list); people who receive an account. Problem solved: no more administrator-chosen long-lived passwords, and no trip to the hosted dashboard for each new person.

## 2. Scope / out of scope
**In:** (1) server variables `PLATFORM_ADMIN_EMAILS` and `AUTH_ADMIN_KEY`; (2) one module, `src/lib/auth/admin-api.server.ts`, that is the only reader of the key and performs four operations (create a user, set a temporary password, list users, clear the flag); (3) a random temporary-password generator; (4) the "must change password" flag in Auth `app_metadata`, carried on the verified user, and a fail-closed guard in `withUser` / `withTenant` with redirects for the pages; (5) `/account/password` (change your own password; the forced variant); (6) the platform-administrator decision (`src/lib/platform-admin.server.ts`); (7) `/admin` (Overview) and `/admin/users` (create, list, issue a new temporary password) and a test e-mail button that reuses the mail module; (8) tests, runbook, this spec.
**Out (not built):** deleting or disabling accounts; changing an e-mail address; managing two-step factors; company roles or creating companies from `/admin`; e-mailing the temporary password (it is shown once and handed over privately); password reset by e-mail (needs a mail provider, D-018); any new dependency; any migration; a database-level check of the flag (section 14).

## 3. Acceptance criteria
- **AC-1 (who is an administrator)** A verified user, with a confirmed e-mail, whose lower-cased e-mail is in `PLATFORM_ADMIN_EMAILS` and whose session is two-step verified (aal2) and who is not flagged. Unset or empty variable = nobody. Every other case (signed out, unlisted, unconfirmed, no e-mail) is the same generic 404 on every `/admin` page and in every Server Action; a listed administrator on aal1 is redirected to `/account/mfa?next=...`; a listed administrator who is flagged is redirected to `/account/password`.
- **AC-2 (create)** Input `email` (trimmed, lower-cased, a valid address, 3 to 254 characters) and `fullName` (trimmed, 1 to 120 characters, no control characters); a malformed value is refused with a generic message that echoes nothing. The account is created confirmed, with a random temporary password and `app_metadata.must_change_password = true`; if the Auth server does not report the flag as set, the operation fails (never a flag-free temporary password). The password appears once, in the Server Action response (`Cache-Control: no-store`), in an announced panel with the hand-over instructions; it is not stored, logged, e-mailed or put in a URL. An existing e-mail is refused with its own message.
- **AC-3 (issue a new temporary password)** Per row, with an explicit confirm step. The target is a UUID that must be found in the Auth server's own list before the key is used (TIR-062); the new password replaces the old one, the flag is set, and the response carries it once. Re-checks `isAdmin` inside the module.
- **AC-4 (forced change)** A flagged user cannot reach the application: `withUser` and `withTenant` throw `PasswordChangeRequiredError` **before** any database call; `readInCompany` / `writeInCompany` turn that into a redirect to `/account/password`; the entry pages (`/`, `/companies`, `/companies/new`, `/account/mfa`, `/invitations/accept`) redirect explicitly; the login action sends a flagged user straight to `/account/password` (keeping a safe `next`) and does not provision them yet.
- **AC-5 (change password)** `/account/password` for every signed-in user. Input: current password (the temporary one when forced), new password 12 to 256 characters, confirmation equal to it, new different from current. The current password is verified by a real sign-in against Auth (so a stolen session alone cannot change it); the password is updated with the user's own token; for a forced change the flag is then cleared with the administrator key; other sessions are signed out. Order on a forced change: validate, check that the key is configured (else stop, with the page explaining it, so there is no lock-out loop), verify current, update the password, clear the flag. A failure after the update but before the flag clears leaves the flag set (never a flag-free temporary password) and the message says to sign in again with the NEW password.
- **AC-6 (the key)** `AUTH_ADMIN_KEY` is read in exactly one module; no `NEXT_PUBLIC_` variable carries it; it is at least 20 characters; it is never in a log line, an error message, a test snapshot or a committed file; it goes out only to the configured Auth base URL, with an 8-second limit, no redirects, no cache and no retries. Unset = the feature is OFF and the Accounts page says so.
- **AC-7 (visible but not trusted)** The top bar shows "Change password" to every signed-in user and "Administration" only to listed administrators; hiding is convenience only, the server decides on every request.
- **AC-8 (record)** Create and issue-new each write one server log line and one administrator alert (`admin_account_created`, `admin_password_reset`) carrying the **target id only**; a failing log or alert never hides the result from the administrator.
- **AC-9 (UI)** 44 px touch targets (36 px on larger screens), labelled controls, `role="alert"` for errors and `role="status"` for the one-time panel and the success message, no sideways scroll at 360 px, badges carry text ("Must change password", "E-mail confirmed" / "E-mail not confirmed").

## 4. User journeys
**Primary.** Administrator signs in (password, then two-step), opens Administration, Accounts, fills e-mail and name, *Create account*, copies the temporary password and gives it to the person privately. The person signs in, lands on *Choose your own password*, enters the temporary and a new password twice, sees the confirmation, *Continue*, and is in the application.
**Alternate.** Forgotten password: the administrator opens the row, *Issue new temporary password*, *Confirm*; the same hand-over. An ordinary user changes their own password from the top bar.
**Error and recovery.** Wrong temporary password: a clear error, nothing changes. Key not configured: the Accounts page and the password page say so and offer the alternative (the Auth dashboard / contact the administrator). Auth unreachable: "nothing was changed; try again". Key refused: the message names the key setting. Lost temporary password: issue a new one.

## 5. UI states
Loading: buttons show "Creating...", "Issuing...", "Changing...", and disable. Empty: "No accounts on this page". Success: the status panel. Validation error: an alert under the form. Permission denied: the generic 404 (not a custom message). Failure: an alert with the messages in the runbook. Responsive: the forms stack at phone width, the table scrolls inside its own wrapper, controls are 44 px tall on touch. Accessibility: every input has a label, errors and success are announced, the confirm step is a named form, focus order follows the page. **Not yet checked in a real browser** (section 11).

## 6. Data model
**No migration, no table, no column, no function, no policy, no grant.** The flag lives in Auth `app_metadata.must_change_password` (a strict boolean `true`); the Auth service allows writing `app_metadata` only with the service key, and the integration test confirms that a user's own `PUT /user` with `app_metadata` is refused (403 `not_admin`). The `VerifiedUser` gains `mustChangePassword: boolean`. The `app.users` row of a person is created by `provisionUser` after the flag clears (the login action does not provision a flagged user). Audit: the person's `auth.sign_in` application event is recorded after a forced change (best effort); platform-level admin actions have no company and are in the server log and the alert only.

## 7. API / actions contract
Server Actions (all begin with `requirePlatformAdmin()`; module functions re-check `isAdmin`): `createAccountAction`, `issueTemporaryPasswordAction`, `sendTestEmailAction` (`/admin`); `changePasswordAction` (`/account/password`, any signed-in user; it never trusts a user id from the form: identity is the verified session). Inputs are Zod schemas (`createAccountSchema`, `targetSchema`, the password input rules); outputs are `{error, created|issued}` / `{error, message, continueTo}`; there is no idempotency (a second create of the same e-mail is "already exists"); no rate limit of our own beyond the Auth service's (not verified on hosted). The one module exposes `createAuthUser`, `setTemporaryPassword`, `listAuthUsers`, `clearMustChangePassword`; errors are the kinds `unavailable | refused | conflict | not_found | failed | bad_response`.

## 8. Business rules & calculations
None (no accounting or money). Password policy: 12 to 256 characters, new differs from current, confirmation matches. Temporary password: 16 characters from a look-alike-free alphabet (no 0 O 1 l I), at least one upper, lower, digit and symbol, `node:crypto` `randomInt`, unbiased shuffle, about 98 bits.

## 9. Security & privacy review (author's review; no independent review yet)
- **Tenant isolation:** the platform Admin area has no company context and no company id is accepted. The only browser-supplied identifier is the target Auth user id of "issue new temporary password" (TIR-062): validated as a UUID and found in Auth's own list; the actor is always the verified session.
- **Privilege:** the highest-value secret introduced is the admin key. Held server-only by one module, the structural tests in `tests/structure/admin-key.test.ts` keep it so (no other reader; not in client files, `NEXT_PUBLIC_`, committed files or the bundle; no logging of it). D-011's existing structural test still passes unchanged because the module has no literal service-role or secret-key strings in code.
- **Fail closed:** every refusal to be an administrator is a 404; the flag is read from a fresh Auth answer (`getUser`, not stale token claims); an absent flag in the answer for a create or reset is a failure, a still-set flag after a clear is a failure.
- **Abuse:** a person cannot clear their own flag (Auth refuses `app_metadata` writes from the user); a stolen session cannot change the password without the current one; issuing a new temporary password also locks the old sessions out at our boundary.
- **Logging and redaction:** passwords, keys, e-mail addresses and names never appear in a log line, alert or error; the target id is the only identifier recorded.
- **Caching:** Server Action responses are `Cache-Control: no-store` (framework source `action-handler.js`; asserted in the E2E spec, not yet observed live).
- **Retention:** nothing new is stored by the application.

## 10. Performance & scalability
Expected volume: tens of accounts (Q-011 remains the place for real figures). The list is one Auth call per page (50 per page); finding a target scans at most 25 pages of 200 (5,000 accounts); every Auth call has an 8-second limit. No hot query; no database load added except `provisionUser` once per new person.

## 11. Test plan (mapped to ACs)
| Level | Where | Covers |
|---|---|---|
| Unit | `src/lib/env/schema.test.ts` (93), `src/lib/auth/temp-password.test.ts` (8), `admin-api.test.ts` (38), `password.test.ts` (22), `src/lib/platform-admin.test.ts` (18), `src/modules/platform-admin/accounts.test.ts` (50), `src/lib/auth/session.test.ts` and `verified-user.test.ts` (flag), `src/lib/safe-next.test.ts` | AC-1, 2, 3, 5, 6, 8 |
| Guard | `src/lib/db/flagged-user.test.ts` (5) | AC-4 (no database call is made for a flagged user) |
| Structural | `tests/structure/admin-key.test.ts` (13) | AC-6 |
| Integration (real Postgres and real Auth) | `tests/db/admin-accounts.test.ts` (17) | AC-2, 3, 4, 5 against GoTrue v2.198.0 |
| E2E (Playwright, production build) | `tests/e2e/admin-accounts.spec.ts` (3 tests) | AC-1, 2, 3, 4, 5, 7, 9; written, **not run by the author** (the lead runs it) |
| Manual QA | not done | 360 px layout and keyboard order by eye |

## 12. Observability
Server log events `admin.account_created`, `admin.password_reset`, `auth.password.changed`; administrator alerts `admin_account_created` and `admin_password_reset`. Both are redacted (target id only). Without the mail relay the alerts are log-only and `/admin` says so.

## 13. Rollout & rollback
Set the two variables in Vercel (runbook), redeploy; no migration to order. Rollback: remove `PLATFORM_ADMIN_EMAILS` (everyone gets 404 on `/admin`) and/or `AUTH_ADMIN_KEY` (in-app creation off; a flagged person could not be released, so release or reset them in the Auth dashboard first). Docs updated: runbook, `.env.example`, `docs/tenant-input-reviews.md` (TIR-062). **For the lead to write:** the D-062 entry in `docs/decisions.md`, the roadmap and `docs/runbooks/registration-policy.md` (B's file: mention that accounts may now be created by a platform administrator inside the app, that public sign-up stays off, and that the first administrator still comes from the dashboard).

## 14. Known gaps & limitations
- The database does not read the flag; the guard is in the application (`withUser` / `withTenant`). A database check would need a migration reading a token claim that goes stale when the flag clears. A compromised application is outside what this guards (the same stance as row-level security, `docs/security-design-review.md` section 2).
- A listed administrator who is flagged is treated as not an administrator (stricter than the minimum).
- The target lookup is bounded at 5,000 accounts.
- Account deletion, disabling, e-mail change and two-factor removal are not in the application (Auth dashboard).
- Hosted behaviour is **unverified**: the `sb_secret_` header handling, session revocation on an admin password set (local GoTrue revokes; the boundary does not depend on it), admin-endpoint rate limits.
- Top-bar links "Change password" and "Administration" are icon links with tooltips below the large breakpoint.
- Open questions for the owner (to be recorded as Q-numbers by the lead): (1) should a flagged listed administrator keep administrator rights? (2) is a 5,000-account lookup bound acceptable, or should a direct lookup by id be used? (3) should platform-level admin actions get their own audit table (needs a migration)?

## 15. Definition of Done - verbatim from docs/DEVELOPMENT_STANDARD.md section 5
A feature is not complete merely because it works on the developer's machine. Every feature must satisfy all applicable checks. **Tick a box only with evidence** (command output, CI link, test name, file/line) written next to it; an `N/A` needs a one-line reason.

- [x] Business requirements and acceptance criteria are documented. - sections 1 to 3 of this file.
- [ ] Architecture and data model are approved. - no data model change (section 6); the D-062 decision entry is the lead's and is **not yet written**; owner approval pending.
- [x] Server-side validation and business rules are implemented. - `createAccountSchema`, `targetSchema`, `validatePasswordInput` (`accounts.test.ts` 50, `password.test.ts` 22, passing).
- [x] Authentication, authorization and tenant isolation are enforced. - `requirePlatformAdmin` (`platform-admin.test.ts` 18), the fail-closed guard (`flagged-user.test.ts` 5), real-Auth tests (`tests/db/admin-accounts.test.ts` 17); tenant isolation: N/A for the platform area, the one browser-supplied target is TIR-062.
- [x] Database constraints and migrations are in place. - N/A: no migration or schema change (section 6); the gap that the database does not read the flag is recorded in section 14.
- [ ] Loading, empty, success and error states are handled. - implemented in code (section 5); not yet seen in a browser.
- [x] Unit and integration tests are written and executed. - `pnpm exec vitest run src/lib src/modules/platform-admin tests/structure`: 38 files, 1067 tests passed (2026-12-08); `vitest run --config vitest.db.config.ts tests/db/admin-accounts.test.ts tests/db/auth.test.ts`: 30 passed; `context`, `verified-identity`, `mfa` DB tests: 90 passed.
- [ ] Critical end-to-end journeys are tested. - `tests/e2e/admin-accounts.spec.ts` written and linted; **not executed** (the author may not run E2E).
- [x] Security and privacy implications are reviewed. - section 9 (author's review only; an independent review is recommended before release).
- [ ] Responsive behaviour and accessibility are checked. - classes and roles follow the design system; **not checked in a browser**; the spec asserts no sideways scroll at 360 px when run.
- [x] Logging and monitoring are appropriate. - section 12; redaction asserted in `accounts.test.ts` and `admin-key.test.ts`.
- [x] Documentation is updated. - `docs/runbooks/admin-accounts.md`, this file, `.env.example`, `docs/tenant-input-reviews.md`; the decision log, roadmap and registration-policy changes are the lead's (section 13).
- [x] Linting, type checking and relevant test suites pass. - `eslint --max-warnings 0` clean on all files of this workstream; `tsc --noEmit` clean for them (the remaining errors at the time of the last run were another workstream's `policies-panel.tsx`); `pnpm verify` **not run** by the author.
- [x] Known gaps and limitations are recorded. - section 14.

## 16. Evidence (filled at completion)
Commands and results are in section 15. Not yet done: `pnpm e2e` for the new spec, a hosted dry run (needs the owner), a manual 360 px and keyboard pass, the decision-log entry, and owner approval of this spec.
