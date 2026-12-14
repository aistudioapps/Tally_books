# Vercel — prepared configuration; NOTHING IS DEPLOYED

> Status: **configuration prepared 2026-11-29; no Vercel project exists, nothing was deployed, no secret exists in any file, no spend** (D-018). Deploying — even a preview — needs the owner's explicit approval. Production needs the whole production checklist (docs/phase-1a-release-readiness.md §5), which is **not met**.

## 1. What is in the repository
- `vercel.json`: framework `nextjs`, `pnpm install --frozen-lockfile`, `pnpm run build`, function region `bom1` (Mumbai, D-012; Vercel defaults to `iad1`), and **`git.deploymentEnabled: false`** — even if the repository is later connected to Vercel, **no push triggers a deployment** (documented behaviour of the setting; the older `github.enabled` is deprecated). Turning deployments on is a deliberate edit of this file.
- `.vercelignore`: keeps `.env*`, `infra/`, tests, docs and logs out of any CLI upload.
- A structural test (`tests/structure/vercel.test.ts`) fails if `vercel.json` ever gains an `env` block, a secret-looking value, cron jobs, redirects/rewrites to other hosts, or loses `deploymentEnabled: false` or the region.
- The security headers and per-request CSP nonce are set by `src/proxy.ts` and `next.config.ts` (not by Vercel configuration), so they travel with the build. HSTS is emitted in production only.

## 2. Plan facts to respect (spend rule D-018)
- Vercel **Hobby is non-commercial**; Pro is required for commercial use (vendor terms verified 2026-11-26). **Update 2026-12-08/09 (D-061, D-070): the owner holds Vercel Pro (about $20 a month with a $20 usage credit shared by every project of the team; the credit is almost used by other projects, so this application's usage beyond it is billed on demand).** Before the first deployment the owner sets a Spend Management budget in the dashboard (the pause option stops every project of the team). No add-on or usage-billed feature may be enabled without approval: no Vercel Postgres, KV or Blob, no analytics or speed insights, no cron, no image optimisation.
- The Node.js version must be 24.x (`engines` in `package.json`): set it in the project settings when a project is created (verify the setting exists for your account — not verified).

## 3. Environment variables a project would need (all **server-only**; set in Vercel > Settings > Environment Variables, never in a file)
| Variable | Value | Notes |
|---|---|---|
| `DATABASE_URL` | pooled connection string of the **`app_runtime`** role (pooler user `app_runtime.<project-ref>`) | marked *Sensitive*; the app refuses to boot with any other role. The role must first be created on the hosted project (hosted change: needs approval) |
| `AUTH_API_URL` | `https://<project-ref>.supabase.co/auth/v1` | not secret |
| `SUPABASE_PUBLISHABLE_KEY` | the project's publishable key | not secret, but keep server-side |
| `APP_ORIGIN` | `https://<your-domain>` | https only; used to build invitation links |
| `INVITATION_DELIVERY` | `disabled` | the only value allowed until a provider is approved |
| `LOG_LEVEL`, `LOG_RETENTION_DAYS` | `info`, `30` | the retention is a note for the log platform |
| `IDENTITY_*` | see D-047 (database-side identity verification) | the JWT secret goes into the DATABASE, not into Vercel |

**Never** set a service-role / secret key, the JWT secret, `POSTGRES_PASSWORD` or any `NEXT_PUBLIC_*` variable (the environment schema rejects secret-looking public names; the build's bundle scanner would fail on leaked secrets).

## 4. Steps once the owner approves a first (preview) deployment
1. Owner creates the Vercel project from the private GitHub repository (Pro team, D-070) and confirms **Git deployments stay off** (`vercel.json`).
2. Owner adds the variables above (Sensitive where offered).
3. Prerequisites on the **hosted Supabase project** — each is a *hosted change that needs approval*: roles `app_owner`/`app_runtime`/`app_definer`, the migrations, `btree_gist` and the identity mode through `pnpm db:provision:hosted` ([hosted-provision.md](hosted-provision.md): `--check`, `--apply`, `--verify`), Auth settings (public sign-up **off**, confirm e-mail **on**, secure e-mail change **on**, MFA TOTP **on**), the SD-13 read-only check (docs/runbooks/sd-13-extension-posture.md and hosted-readonly-inspection.md). The database-side identity configuration (D-047) is part of that tool (`--identity`).
4. Deploy a **preview** only; run the smoke checks (sign-in, MFA, company list, 404 for a foreign company, headers) and record the evidence. Production deployment is a separate approval.

## 5. Rollback and recovery
See [launch-and-rollback.md](launch-and-rollback.md) (launch order, rollback table). For a preview: delete the deployment; there is no data in Vercel. Database rollback is forward-fix ([migrations.md](migrations.md)).
