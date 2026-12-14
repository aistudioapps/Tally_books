# Runbook - administrator-created accounts and temporary passwords (D-062)

> Status: built and tested against the LOCAL stack (local Postgres plus the local Auth service, GoTrue v2.198.0). **Nothing here has been run against a hosted Supabase project**; the hosted steps are written from the vendor's documentation and are marked where they are unverified. Feature spec: [docs/features/6a-admin-accounts.md](../features/6a-admin-accounts.md). Public sign-up stays OFF ([registration-policy.md](registration-policy.md)); this is the in-app way to create the accounts that policy requires.

## What it does, in one paragraph
A **platform administrator** opens **Administration** (`/admin`), creates a sign-in account for a person (e-mail and full name) and receives a **one-time temporary password**. The administrator gives it to the person privately. When the person signs in with it, the application holds them on **Choose your own password** and lets them reach nothing else until they have picked a password only they know. The administrator can also issue a **new** temporary password for an existing account (a forgotten password, a lost device). Joining a company is still by invitation inside that company; this feature creates the *account*, not the company role.

## Who is a platform administrator
Someone for whom **all** of these hold, checked on the server for every page and every action:
- their e-mail address is in the server variable `PLATFORM_ADMIN_EMAILS` (comma-separated, 1 to 10 addresses, not case-sensitive);
- the Auth service says the e-mail is confirmed;
- the session is **two-step verified** (aal2) - a listed person on a password-only session is sent to `/account/mfa` first;
- the account is not itself waiting for a password change.

There is **no database role, no client flag and no company permission** behind it: the variable is the whole list. Everyone else - signed out, not listed, an unconfirmed e-mail, a company Owner who is not listed - gets the **same 404** as a page that does not exist, and the **Administration** link is not drawn for them.

## One-time setup

### Local development
1. `pnpm db:up && pnpm db:setup` (once), then **`pnpm db:dev-env`**. It appends `PLATFORM_ADMIN_EMAILS` (the demo Alice) and `AUTH_ADMIN_KEY` (a service-role key minted from the local-only Auth secret) to `.env.local`. It adds only what is missing and never overwrites or prints a value.
2. **Restart `pnpm dev`** (environment is read at start). Sign in as the demo Alice (password from `pnpm db:seed`, two-step verification as usual), open the **Administration** link in the top bar.
3. The browser test is `tests/e2e/admin-accounts.spec.ts` (`pnpm e2e`); it needs step 1 done.

### Hosted (Vercel + hosted Supabase) - an owner step, never the assistant's
1. **The first account comes from the Supabase dashboard**, not the app: Authentication, Users, *Add user*, with the e-mail confirmed. That is the only way to get the very first platform administrator, because the app cannot create an account for itself.
2. **Enrol two-step verification** for that account before relying on it: sign in, the application sends a listed administrator to `/account/mfa`; scan the code with an authenticator app and confirm. Keep the device safe: Auth has no backup codes, so a lost device means removing the factor in the Auth dashboard (see below).
3. In **Vercel, Project Settings, Environment Variables**, for the **Production** environment only:
   - `PLATFORM_ADMIN_EMAILS` = the administrators' e-mail addresses (a normal variable);
   - `AUTH_ADMIN_KEY` = the project's Auth **secret key** (a `sb_secret_...` key) or the legacy service-role key, marked **Sensitive**. At least 20 characters; the application refuses to start with a shorter value and never echoes it. Prefer a `sb_secret_...` key: it can be rotated on its own, without touching the other keys (vendor documentation; **not verified** against this project).
   - Never prefix either name with `NEXT_PUBLIC_`; never put the key in a committed file, a ticket, a chat or a screenshot.
4. **Redeploy** (variables are read at start). Sign in as the administrator, complete two-step verification, open `/admin`. The Overview shows whether account creation is **on**, whether Auth sign-up is **closed**, and the e-mail state.
5. Check on the Overview that **Sign-up by e-mail** says closed. If it says open, the owner closes it in the Auth dashboard (Authentication, Sign In / Providers; see item 3 of [hosted-readonly-inspection.md](hosted-readonly-inspection.md)): public sign-up must stay off ([registration-policy.md](registration-policy.md)). Administrator-created accounts do **not** need it open.

Without `AUTH_ADMIN_KEY` nothing is broken: the Accounts page says in-app creation is off, and accounts are created in the Auth dashboard as before. Without `PLATFORM_ADMIN_EMAILS` nobody is an administrator and `/admin` is a 404 for everyone.

## Day-to-day
**Create an account** - Administration, Accounts, *Create an account*: e-mail address and full name, *Create account*. A green panel shows the temporary password **once**. It is not stored, not e-mailed, not in a URL and not in the server log; reloading the page loses it. Copy it and give it to the person **privately** (in person, by phone). If it is lost before use, issue a new one.

**What the person sees** - They sign in as usual with the e-mail and the temporary password and land on **Choose your own password**. They enter the temporary password again, then a new password of **12 to 256 characters** twice. A new password equal to the temporary one is refused. On success they see a confirmation and **Continue**, which opens the application. Their other signed-in devices, if any, are signed out. Until then every company page, the company list and company creation send them back to this page; `/admin` is a 404 for them (they are not administrators).

**Issue a new temporary password** - Accounts list, the row, *Issue new temporary password*, then *Confirm: issue new password* (it replaces the password at once, so it is never a single click). The panel shows the new password once. The old password stops working, the account is flagged again, and any session the person already had is refused by the application's boundary the next time it is used (the local Auth service also revokes the sessions; that part is **not** relied on). The Accounts list shows the **Must change password** badge until the person has chosen their own.

**Change your own password at any time** - the **Change password** link in the top bar (`/account/password`): current password, new password twice.

**What the administrator can NOT do here** (by design, not built): read anyone's password, set a password of their choosing, delete or disable an account, change an e-mail address, remove a two-step factor, create a company or give a company role. Do those in the Auth dashboard or inside the company.

## Messages the administrator may see
| Message | Meaning and action |
|---|---|
| "Account creation in the app is off: the administrator key is not configured on the server." | `AUTH_ADMIN_KEY` is not set on this deployment. Set it (above) and redeploy, or create the account in the Auth dashboard. |
| "The Auth server refused the administrator key. Check the key in the server settings." | The key is wrong, rotated or not a service/secret key. Fix `AUTH_ADMIN_KEY`, redeploy. |
| "An account with that e-mail address already exists." | Use *Issue new temporary password* on the existing account instead. |
| "That account was not found." | The account is not in the Auth list (or the list is beyond the 5,000-account search limit, below). |
| "The Auth server could not be reached. Nothing was changed; try again in a moment." | A network or Auth outage (8-second limit, no automatic retry). Check before retrying that the account was not created: look at the list. |
| "The request failed. Nothing was changed; try again." | The Auth server answered something unexpected. Nothing was changed. If it repeats, see the server log (event names below). |

## Who is told, and where it is recorded
Every create and every new temporary password writes one server log line (`admin.account_created`, `admin.password_reset`) and one administrator alert of kind `admin_account_created` or `admin_password_reset`. Both carry the **target account id only** - never the e-mail address, the name or the password. The alert goes out as e-mail only when the e-mail relay is configured ([e-mail and alerts](email-and-alerts.md)); otherwise it is log-only and the Overview says so. These platform-level actions have **no company**, so they are not in any company's audit trail.

## If the administrator key leaks, or is suspected to have
The key can create accounts and set any password, so treat a suspected leak as urgent.
1. **Rotate the key in the Supabase dashboard** (Project Settings, API Keys): create a new secret key and revoke the old one. If only a legacy service-role key exists, follow the vendor's current guidance for rotating it - that can affect other keys; read it first (**not verified here**).
2. Put the new value in the Vercel variable `AUTH_ADMIN_KEY` and **redeploy**. Until then the in-app administrator functions fail with "refused the administrator key" and nothing else is affected.
3. Review the Accounts list for accounts you did not create and for recent **Last sign-in** you cannot explain; issue new temporary passwords for any account you doubt; check the server log for `admin.account_created` / `admin.password_reset` events you did not expect.
4. Find how it leaked (a log, a ticket, a screenshot, a `NEXT_PUBLIC_` mistake) and fix that. The repository's bundle scan (`pnpm scan:bundle`) and structural tests guard against the key reaching the browser or a committed file; they cannot guard against a human pasting it.

## Removing an administrator, or recovering a lost authenticator
- **Remove an administrator**: delete the e-mail from `PLATFORM_ADMIN_EMAILS` in Vercel and redeploy. From that deploy on they get the generic 404; their company access is unaffected.
- **An administrator lost their authenticator**: another administrator cannot help (the app does not manage two-step factors). In the Auth dashboard remove that user's factor, then they enrol a new one at `/account/mfa`. Keep two administrators so one device is never the single point of failure.

## Limits and known gaps
- The account list shows **50 per page**; finding the account for a new temporary password searches the Auth list up to **5,000 accounts** (25 pages of 200). Beyond that the answer is "not found"; the owner would need a different lookup first.
- The temporary password is a random 16-character string from an alphabet without look-alike characters, generated with the platform's cryptographic random source on the server.
- A flagged account is refused by the **application** boundary (`withUser` / `withTenant` throw, pages redirect). The database itself does not read the flag; a database-level check would need a migration reading a token claim that goes stale after the flag is cleared, so it was not added. The flag is written only with the administrator key (a person cannot set or clear it on their own account; the Auth service answers 403 `not_admin`), which the integration tests confirm against the real local Auth service.
- A listed administrator who is waiting for a password change is treated as **not an administrator** until they change it (stricter than the minimum; recorded as an open question).
- If the key is set and the Auth server is down while a person is changing their temporary password, the change fails with "could not be changed" and the temporary password still works - they can retry.

## What has NOT been verified
- Anything against a hosted Supabase project: the exact request headers a `sb_secret_...` key needs (the code sends a legacy JWT as both `Authorization: Bearer` and `apikey`, and a `sb_secret_` key as `apikey` only, per the vendor documentation), whether hosted revokes a user's sessions when the admin sets a password, and the hosted rate limits for the admin endpoints.
- A real browser walk-through (the Playwright spec is written; the lead runs it), the 360 px layout by eye, and the `Cache-Control: no-store` header on the live action response (it is asserted in the E2E spec and asserted in the framework source, not yet observed on a running server by this author).
- The `/account/mfa` enrolment flow for a flagged-then-released administrator (each part is tested; the sequence end to end is not).
