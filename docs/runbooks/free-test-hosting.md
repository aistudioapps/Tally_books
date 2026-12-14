# Runbook — a FREE hosted copy for the owner's own manual testing (Vercel Hobby + Supabase Free + GitHub)

> Status: **written 2026-12-10, never run.** Every dashboard name below is from memory of the vendors' documentation: **check each against your screen and stop if it differs.** This is for **testing with made-up data by the owner only**. Vercel Hobby is non-commercial (vendor terms), the Supabase free project pauses after a week of low activity and holds 500 MB, and nothing here is production (D-070, D-018). **No paid item is used.** Real client books go to the Pro project and the Pro team later, after the CA's sign-off ([launch-and-rollback.md](launch-and-rollback.md)).

## 1. GitHub (free, private repository)

1. `git push origin main` from the repository folder (the pre-push hook runs the full gate first: about 30 minutes; do not run other builds meanwhile).
2. Open the repository on GitHub, **Actions** tab, wait for the run on the latest commit to turn **green**. The Vercel steps below do not need it, but do not trust a red one.

## 2. Supabase (a separate FREE project, never your paid one)

1. In the Supabase dashboard create a **new organization** on the **Free** plan (name it `khata-test`).
2. In it create a **new project**: name `khata-grid-test`, region **South Asia (Mumbai)**, a strong database password (save it in your password manager).
3. Wait until the project is ready. Open **Project Settings, API** and note: the **Project URL** (`https://<project-ref>.supabase.co`) and the **publishable (anon) key**. Do not copy any `service_role` / secret key anywhere yet.
4. **Authentication** settings (names may differ): sign-ups **off**; confirm e-mail **on**; secure e-mail change **on**; multi-factor **TOTP on**; minimum password length **12**; token expiry at most **3600** seconds. No SMTP: accounts are created by you in the dashboard.
5. In **SQL Editor** paste the contents of `scripts/hosted/readonly-inspection.sql` and run it (it only reads). Keep the output.

## 3. Put the schema on the test project

Follow [hosted-provision.md](hosted-provision.md) sections 3 to 5 exactly (two role passwords in your password manager; the administrator string from **Connect**, **Session pooler**, port **5432**; then `--check`, `--apply`, `--verify`, each with `--confirm-host <host>`). A free project may refuse a step the paid one allows or the reverse: copy the message (it contains no secret) and tell me.

## 4. Your sign-in account

1. Dashboard, **Authentication, Users, Add user**: your e-mail and a temporary password, **auto-confirm** on.
2. You will be forced to change the password at first sign-in only for accounts the app creates; this one you set yourself (use 12 or more characters).

## 5. Vercel Hobby (free)

1. Use a **personal (Hobby) account scope**, not your Pro team. If your only scope is the Pro team, make a second free Vercel account.
2. Install nothing: in PowerShell in the repository folder use a pinned CLI (release older than 7 days): `pnpm dlx vercel@68.5.0 login` then `pnpm dlx vercel@68.5.0 link` (create a new project named `khata-grid-test`; framework Next.js). `vercel.json` already sets the Mumbai region and turns Git auto-deploys **off**, so deployments are made by the CLI.
3. In the Vercel dashboard, project **Settings, General**: Node.js **24.x**.
4. Environment variables (project **Settings, Environment Variables**; for **Preview**; mark the password one **Sensitive**):

   | Name | Value |
   |---|---|
   | `DATABASE_URL` | `postgresql://app_runtime.<project-ref>:<runtime password>@<pooler host>:6543/postgres?pgbouncer=true` (the **transaction pooler** string with the user `app_runtime.<project-ref>`; the shape is from memory: take host and port from **Connect** and check that the app accepts it, section 6) |
   | `AUTH_API_URL` | `https://<project-ref>.supabase.co/auth/v1` |
   | `SUPABASE_PUBLISHABLE_KEY` | the publishable key from step 2.3 |
   | `APP_ORIGIN` | the `https://….vercel.app` address of the deployment (set after the first deploy, then redeploy) |
   | `INVITATION_DELIVERY` | `disabled` |
   | `PLATFORM_ADMIN_EMAILS` | your e-mail |

   Never set `AUTH_ADMIN_KEY`, a `service_role` key or the JWT secret for this test.
5. Deploy: `pnpm dlx vercel@68.5.0 deploy` (a **preview** deployment; it builds on Vercel's servers). Open the printed address.

## 6. Check it (about 15 minutes)

1. Open `<address>/api/health`: it must answer `ok`.
2. Sign in with your account, enrol the two-step code, create a company, a customer, an item, post one invoice, reverse it, open Reports and the Audit log, download the export.
3. Try a second browser profile with another address: it must not see your company.
4. If sign-in works but pages fail with a database error, the `DATABASE_URL` shape is the first thing to check (user suffix, port 6543, `pgbouncer=true`); send me the **message** with the password removed.

## 7. What this does not prove

Production readiness (SD-13, SD-02 and the CA's verification stay open), behaviour with real traffic, the Pro project, backups on the hosted project ([hosted-backup.md](hosted-backup.md) is the way; run it once on this test project to learn the steps), e-mail delivery, and anything about Vercel's or Supabase's real screens beyond what you see.
