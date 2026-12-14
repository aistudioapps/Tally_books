# E-mail, sign-up, password reset and administrator alerts (D-062)

> Status: **built and tested locally against a real SMTP server (the local mail sink) and a real sign-up-enabled Auth server; NOT yet run against any real provider or the hosted Supabase project.** Nothing here buys, enables or changes anything hosted (D-018). Every hosted step in section 5 is the owner's.

## 1. What is built
| Piece | Where | Behaviour |
|-------|-------|-----------|
| SMTP sender | `src/lib/mail/` | Provider-neutral (nodemailer 10.6.2, exact pin). Plain text only, one connection per message, no attachments, no file or URL access from message content. Recipient and subject with a control character, a recipient that is not ONE plain address, an empty or oversized body are refused before anything is sent. Timeouts: connect 10 s, greeting 10 s, socket 15 s, overall cap 30 s. The From display name is fixed ("Khata Grid"). Never throws: it returns `{ ok, reason, mailId }`. The log carries an event name, a random message id and a failure class only, never an address, a body, a credential or the server's reply. |
| Production TLS | `src/lib/mail/transport.ts`, `src/lib/env/mail-env.ts` | In production the connection is implicit TLS (`SMTP_SECURE=true`) or STARTTLS is **required** (never plaintext), the certificate is verified, TLS 1.2 or newer. A developer-machine relay (localhost, the mail sink, private addresses) is **refused at boot in production**. |
| Administrator alerts | `src/lib/alerts/`, `src/instrumentation.ts` (`onRequestError`), `src/app/api/health/route.ts` | Kinds: `server_error`, `invitation_delivery_failed`, `admin_account_created`, `admin_password_reset`, `admin_sign_in`, `health_check_failed`, `mail_test`. Always a structured log line; an e-mail to `ADMIN_ALERT_EMAIL` when mail is configured. Subject `[Khata Grid] <kind>`; body: kind, time (UTC), environment, safe facts (route pattern without query string, route type, error CLASS, Next.js digest, an invitation id), and where to look. **No personal or financial data, no error text, no stack, no query string, no user e-mail addresses** (a key deny-list and an address filter drop them). Repeats of the same kind on the same route are throttled to one per 10 minutes per process; `admin_*` and `mail_test` are never throttled. Best effort: it runs after the response (`after()`), is bounded to a few seconds, and never throws into a request. Redirects, `notFound()`, `unauthorized()`, `forbidden()` and our own access refusals are not failures and send nothing. |
| Invitation e-mail | `src/modules/invitations/delivery.ts` | `INVITATION_DELIVERY=smtp`. See `invitation-email.md`. |
| E-mail sign-up | `/signup`, `/signup/check-email`, `/auth/confirm` | Exists only when the **Auth server** allows it (section 2). A confirmation e-mail carries a token-hash link; the server verifies it; **nobody is signed in by it**. |
| Password reset | `/forgot-password`, `/auth/confirm`, `/reset-password` | The same neutral answer whatever the address. The recovery link signs the person in for ONE purpose: choosing a new password. |
| Local services | `infra/local/compose.yaml`, profile `mail` | `mailsink` (SMTP :1025, HTTP :8025) and `auth-signup` (second Auth server, :54323, sign-up on, confirmation required). `pnpm db:up` starts them and waits for them. The default `db` and `auth` are unchanged (invitation-only). |

## 2. Sign-up and reset: how the pieces decide
- **One switch for sign-up.** The application reads the Auth server's public `GET {AUTH_API_URL}/settings` (cached 60 seconds, 10 after a failure, 3 second timeout) and keeps no flag of its own. "Create an account" and `/signup` exist only when `external.email` is on, `disable_signup` is off **and e-mail confirmation is required** (`mailer_autoconfirm` off). With auto-confirmation on, anyone could register somebody else's address as a "confirmed" account and then accept an invitation sent to it (invitations trust the confirmed address, SD-10), so that combination counts as **closed**. Any failure to read the settings is **closed**. When closed, `/signup` is the same plain 404 as any unknown page.
- **No account enumeration.** Sign-up and "forgot password" answer the same whether or not the address has an account (the Auth server sends nothing for an existing confirmed address; the page says "if the address can be registered / if an account exists, an e-mail is on its way"). The only outcomes that differ say something about the PASSWORD (refused as too weak) or the SERVER (sign-up switched off), never about the address. Every failed e-mail link is one outcome: `/login?link=invalid`.
- **Links.** The templates (`docs/runbooks/auth-email-templates/confirmation.html`, `recovery.html`) point to `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=signup|recovery`. The server calls the Auth server's verify with the hash; no token travels in a URL fragment, a log line or a response body. The route answers `303` with a fixed relative target (no open redirect, no `next`), `Cache-Control: no-store`.
- **A recovery session is for one thing.** `/reset-password` accepts only a session whose access token shows an `otp` authentication method stamped in the last 15 minutes (`src/app/auth/recovery.ts`), after the Auth server has said who owns the token. A stolen ordinary session cannot change the password. After the change every other session of the person is revoked, and so is the recovery session; the person signs in with the new password.
- **Passwords.** At least 12 and at most 256 characters (the Auth server also enforces 12 locally; set the same minimum in the hosted project). Never trimmed, never logged, never in an e-mail.
- **Accounts with two-step verification.** The Auth server may refuse a password change for a session at the first assurance level when the account has an authenticator enrolled. The app treats that refusal as the same generic failure. **Not verified** in this build (section 7).

## 3. Configuration (all server-only; the environment schema checks them at boot and names only the variable)
| Variable | Meaning |
|----------|---------|
| `SMTP_HOST` | The relay. Unset: nothing is sent, alerts are log-only, the Admin page says so. |
| `SMTP_PORT` | Default 587. |
| `SMTP_SECURE` | `true` = implicit TLS (usually port 465); `false` = STARTTLS (required in production). |
| `SMTP_USER`, `SMTP_PASSWORD` | Both or neither. The password is a secret: a sensitive variable in the hosting provider, never `NEXT_PUBLIC_`, never committed, never printed. |
| `MAIL_FROM` | Required with `SMTP_HOST`. A plain address on a domain you verified (SPF, DKIM). |
| `ADMIN_ALERT_EMAIL` | Where alerts go. Default: the first entry of `PLATFORM_ADMIN_EMAILS`. |
| `INVITATION_DELIVERY` | `smtp` sends invitation e-mails through this relay (needs `SMTP_HOST`; in production an https `APP_ORIGIN`). |
| `APP_ORIGIN` | Used to build links. Never taken from request headers. |

The relay the **application** uses (these variables) and the relay the **Auth server** uses (Supabase dashboard, section 5) are two settings. Use the same provider account for both so there is one sender domain to verify.

## 4. Free SMTP facts (copied from D-062; vendor pages and search on 2026-12-08; verify again before relying on any limit)
- Brevo free plan: 300 e-mails per day (its help centre). A monthly cap and a Brevo footer on free sends are reported by third parties, **unverified**.
- Resend free plan: 100 per day and 3,000 per month (its docs). SMTP access was **not confirmed** by my search.
- Supabase's built-in Auth mail: 2 e-mails per hour and "not for production". Custom SMTP defaults to 30 per hour (adjustable).
- The code is provider-neutral. **Choosing and signing up with a provider is the owner's step.** Nothing in this repository signs up for, pays for or configures a provider.

## 5. The owner's steps, in order (all hosted changes are the owner's; nothing is automated)
1. **Choose a provider** (section 4) and sign up.
2. **Verify a sender domain** and publish its SPF and DKIM records (and a DMARC record: start with `p=none`, move to `quarantine` or `reject` once clean). Use a monitored reply or abuse address.
3. **Create SMTP credentials** (an API key or SMTP user). Keep them in a password manager.
4. **Set the Vercel variables** (Project settings, Environment variables, Production; mark `SMTP_PASSWORD` sensitive): `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `MAIL_FROM`, `ADMIN_ALERT_EMAIL`, and, when you want invitation e-mails, `INVITATION_DELIVERY=smtp`. Redeploy.
5. **Set the SAME relay in Supabase** (dashboard: Authentication, then the e-mail section, SMTP settings; names change, look for "custom SMTP"). Enter host, port, user, password, sender address and name. Without this the Auth server uses its built-in sender (2 per hour, not for production), and sign-up and reset e-mails will mostly fail.
6. **Paste the two templates** (Authentication, e-mail templates): `docs/runbooks/auth-email-templates/confirmation.html` into "Confirm sign up" and `recovery.html` into "Reset password". They use `{{ .SiteURL }}` and `{{ .TokenHash }}`; keep the `/auth/confirm?token_hash=...&type=...` shape exactly. Set the subjects ("Confirm your Khata Grid account", "Reset your Khata Grid password") if you want them.
7. **Set the Site URL and the redirect allow-list** (Authentication, URL configuration): the Site URL is the production origin (https, the same as `APP_ORIGIN`); the allow-list contains that origin only.
8. **Raise the Auth e-mail rate limit if needed** (Authentication, rate limits). The default for custom SMTP is low; keep it as low as your real traffic allows.
9. **Switch sign-up on only if you want it, and only after reading `registration-policy.md`: any verified user can create a company of their own and there is no per-user quota, no CAPTCHA and no application-side throttle.** Authentication, sign-in providers: "Allow new users to sign up" ON and "Confirm email" ON for the Email provider. The application then shows "Create an account" within a minute (cache) and nothing else changes. Leave it OFF to stay invitation-only (D-046); password reset by e-mail works either way for people who already have an account.
10. Run the go-live list below, and record the evidence.

## 6. Go-live test list (send to a mailbox you control)
- [ ] A test message sent to your mailbox through the relay (the Admin area's mail test, `sendTestEmail`, where that page offers it) arrives, not in spam; SPF, DKIM and DMARC show **pass** in the message headers.
- [ ] An invitation sent with `INVITATION_DELIVERY=smtp` arrives; the link works once; after a deliberate wrong `SMTP_PASSWORD` the invitation still exists, the inviter still sees the link, and an alert e-mail names only the invitation id.
- [ ] A forced server error (for example a request to a route that throws in a staging copy) produces ONE alert e-mail with the route pattern and error class and nothing else; ten more within ten minutes produce none.
- [ ] Forgot password with a real account: the e-mail arrives from your domain; the link opens `/reset-password`; a new password is accepted; the old one is refused; a second sign-in session opened before the reset is signed out; the same link a second time says "not valid any more".
- [ ] Forgot password with an address that has no account: the same on-screen answer, and no e-mail.
- [ ] (Only if sign-up is switched on) Sign-up with a new address: the confirmation e-mail arrives; the link says "confirmed"; **no one is signed in by it**; signing in works; signing up again with the same address shows the same page and sends nothing.
- [ ] With sign-up switched OFF again, `/signup` is a plain 404 within a minute.
- [ ] No password, link token or address appears in the application's logs (search the host log for a test address and a token fragment).

## 7. What was NOT verified, and limits
- No real provider, no TLS handshake against a real relay, no SPF/DKIM/DMARC check, no hosted Supabase project, no bounce or complaint handling (the app does not process bounces). The tests use a real SMTP server (the local mail sink and an in-process receiver), so the SMTP conversation and the e-mail content are real, but the production TLS policy is covered by unit tests of the options, not by a handshake with a relay.
- A password reset for an account **with two-step verification** (authenticator enrolled): whether the Auth server accepts the change from a recovery session at the first assurance level is **not tested**. The app reports its refusal as the generic failure; the person then asks the platform administrator (Admin area: new temporary password).
- A link opened by an e-mail scanner (some mail systems fetch every link) uses the one-time token before the person does; the person then sees "not valid any more" and requests a new one. The links are GET requests by design of the token-hash pattern; a confirmation or reset page that asks for a click first would avoid this and is not built.
- The neutral answer of "forgot password" hides the address from the screen, but response timing is not equalised between a known and an unknown address.
- Alert throttling is per process: on a platform with several instances each sends its own first alert.
- The browser suite (`tests/e2e/email-signup.spec.ts`) covers the default invitation-only stack only; the sign-up round trip with real e-mail is `tests/db/email-signup.test.ts`.

## 8. Local use
- `pnpm db:up` starts the database, both Auth servers and the mail sink, and waits for them. `pnpm test:db` includes `tests/db/email-signup.test.ts` and `tests/db/mail-smtp.test.ts` (they FAIL, not skip, when the mail services are down).
- See what was "sent": `http://127.0.0.1:8025/messages` (JSON; `DELETE` empties it). Nothing leaves the machine.
- Try e-mail sign-up in the browser: stop `pnpm dev`, set `AUTH_API_URL=http://127.0.0.1:54323` for it (the same publishable-key setting works), start it again, open `/signup`, read the link from the sink, open it. Try application mail (invitations, alerts) by setting `SMTP_HOST=127.0.0.1`, `SMTP_PORT=1025`, `SMTP_SECURE=false`, `MAIL_FROM=no-reply@khata.test` (refused in production by design).
