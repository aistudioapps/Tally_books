# Runbook — put the database on the HOSTED Supabase project (roles, schemas, migrations), and check it

> Status: **built and proved only against the LOCAL stack (2026-12-09).** The tool has never been pointed at a hosted Supabase project, and nothing in it has been verified against one: see section 11, "What is NOT verified". **The first real run may stop at a limit of the Supabase platform; that is why `--check` exists and why you run it first.** Written for the owner; commands are for **PowerShell on Windows**. Related: [launch-and-rollback.md](launch-and-rollback.md) (the order of a launch), [hosted-readonly-inspection.md](hosted-readonly-inspection.md) (the read-only inspection), [hosted-backup.md](hosted-backup.md) (take a backup first), [migrations.md](migrations.md), feature spec [../features/6g-hosted-provision.md](../features/6g-hosted-provision.md).

## 1. What it does, in three sentences

`pnpm db:provision:hosted` has three modes. **`--check`** only looks and reports what exists on the project. **`--apply`** creates the three database roles and the two schemas (the same statements as the local `pnpm db:setup`), applies every migration of this repository, and sets the identity mode. **`--verify`** only looks again and proves the project matches this repository. Every run asks you to type the host name, so a wrong project cannot be changed by accident.

| It does | It does not |
|---|---|
| Create the roles `app_owner`, `app_runtime`, `app_definer`, the schemas `app` and `app_meta` and the extension `btree_gist` | Delete, truncate or edit any data. **Nothing here deletes anything.** `--apply` only creates and migrates |
| Run `prisma migrate deploy` as `app_owner` | Run on a schedule, run on a server, or send anything anywhere |
| Refuse when something unexpected exists (a role with other attributes, a schema owned by someone else, a half-applied migration, a changed migration) | "Fix" an unexpected role, rotate a password, or run `prisma migrate resolve` for you |
| Set the identity mode (section 6) | Create sign-in accounts, change the Auth settings, create the Vercel project, or touch the Supabase API settings |

## 2. Before you start (read, do not skip)

1. **Which project?** D-070: the existing Supabase project is used only if it is in **Mumbai (`ap-south-1`)** and holds **no other application**. If it holds another application's data, **stop**: do not run `--apply` at all before reading the `--check` output with whoever helps you (the tool creates schemas of its own and does not touch others, but you must see what is there first). A new dedicated project is a new paid item that only you approve (D-018).
2. **Is a backup needed?** For an empty project: no. For a project that already holds data: take one first ([hosted-backup.md](hosted-backup.md)).
3. **Docker Desktop** is needed only by `--verify` (it builds the comparison copy of this repository's schema on the **local** stack: `pnpm db:up && pnpm db:setup` first). Without the local stack `--verify` still runs and says the reference was not available.
4. **Passwords.** You make two new passwords (section 3). **Store them in your password manager before the first `--apply`**: the tool cannot show them again and cannot reset them. If they are lost the application cannot connect and a new password needs a hosted change you decide on.

## 3. Make the two role passwords (one PowerShell window, nothing written to a file)

Each must be at least 24 characters, no spaces, different from each other and from the database's own (`postgres`) password. This makes a 43-character one without special characters:

```powershell
cd "D:\SSD DATA\Projects\Khata_Grid"
function New-KhataPassword { $b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); ([Convert]::ToBase64String($b) -replace '[+/=]', 'x') }
$env:KHATA_HOSTED_OWNER_PASSWORD   = New-KhataPassword
$env:KHATA_HOSTED_RUNTIME_PASSWORD = New-KhataPassword
```

Now copy each into the password manager as two entries (`Khata app_owner`, `Khata app_runtime`) without showing it on screen:

```powershell
$env:KHATA_HOSTED_OWNER_PASSWORD | Set-Clipboard      # paste into the manager entry "Khata app_owner", then:
$env:KHATA_HOSTED_RUNTIME_PASSWORD | Set-Clipboard    # paste into the entry "Khata app_runtime", then:
Set-Clipboard -Value " "                               # clear the clipboard
```

They exist only in this window; closing it forgets them. **Do not put them in `.env`, `.env.local`, a `.ps1` file, a chat or an e-mail.** The tool never reads an environment file (its tests check that).

## 4. The administrator connection string

> **Written from memory of Supabase's documentation, not from your screen. Check every name against what you see, and stop if it differs.**

1. In the Supabase dashboard open the project and press **Connect** at the top.
2. Choose the **Session pooler** string (host like `aws-0-ap-south-1.pooler.supabase.com`, **port 5432**, user `postgres.<project-ref>`), **or** the **Direct connection** (host `db.<project-ref>.supabase.co`, port 5432, user `postgres`; it needs IPv6 unless a paid add-on is bought, which is not approved). **Not** the transaction pooler (port **6543**): Prisma's migration step needs a long-lived session, and the tool refuses that port.
3. It looks like `postgresql://postgres.<project-ref>:[YOUR-PASSWORD]@<host>:5432/postgres`. Replace `[YOUR-PASSWORD]` with the project's database password. Each of `@ / # ? : %` or a space in it must be percent-encoded (`@` is `%40`, `/` is `%2F`, `#` is `%23`, `?` is `%3F`, `:` is `%3A`, `%` is `%25`, space is `%20`).
4. Add nothing after the database name. Only `?sslmode=require` is accepted (and is the default).
5. Do not reset the database password casually: it changes a credential other things may use. Look in your password manager first.

Enter it hidden, as in the backup runbook:

```powershell
$s = Read-Host "Paste the administrator string" -AsSecureString
$env:KHATA_HOSTED_ADMIN_URL = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
```

**Connection and certificate.** The connection is encrypted (`sslmode=require`) but the server's certificate is **not verified**: an attacker who controls your network path could impersonate the server. If you want it verified, download the project's CA certificate from the dashboard (Settings, Database, SSL; check the screen) and add `--ca-file <path-to-the-file>` to every command. That option is built but **was not tested against a real Supabase certificate** (section 11).

## 5. The order: check, apply, verify

Each command prints `Target: <host>:5432/postgres` (no user, no password) and stops until you add `--confirm-host <that host, exactly>`. **Look at the host: is it the project you mean?**

1. **See what is there** (read-only; ends with ROLLBACK):

   ```powershell
   pnpm db:provision:hosted --check --confirm-host <host>
   ```

   On a new project the answer is `NOT PROVISIONED` with WARN lines for everything that does not exist yet. That is normal. **Do not go on if any line says FAIL** (section 7), and if a WARN says the platform lists `http`, `pg_net`, `dblink`, `postgres_fdw` or `pg_cron` as creatable by a normal role, tell whoever helps you: that is the open SD-13 finding (production stays blocked on it; this tool does not change it).

2. **Change the project** (the only mode that does):

   ```powershell
   pnpm db:provision:hosted --apply --confirm-host <host>
   ```

   It prints the planned steps (TO DO / done), how many migrations will be applied, and the identity mode, then asks you to **type the host name again**. A run without a terminal needs `--yes-i-confirm <host>` instead. The roles, extension, settings and schemas are created in **one transaction** (all or nothing). Then the migrations run (about 10 to 30 seconds on the local stand-in), then the identity mode. At the end it prints a "what is next" block with placeholders.

3. **Prove it** (read-only):

   ```powershell
   pnpm db:provision:hosted --verify --confirm-host <host>
   ```

   `VERIFY PASSED` means: every role and schema is as designed; every table has row-level security enabled **and** forced; the migration names and checksums equal this repository's; the **catalog fingerprint** of the project (every table, column, constraint, policy, function, privilege) equals the fingerprint of a copy of this repository's schema built on your local stack; a login as `app_runtime` can `SELECT 1` but cannot create a table, cannot `SET ROLE app_owner`, sees no business row without a tenant context, and carries the three timeouts; `anon`, `authenticated` and `service_role` hold no privilege on `app` or `app_meta`.

4. **Close the session:** close the window, or `Remove-Item Env:KHATA_HOSTED_ADMIN_URL, Env:KHATA_HOSTED_OWNER_PASSWORD, Env:KHATA_HOSTED_RUNTIME_PASSWORD`.

## 6. The identity mode (`--identity`)

The database can check the user's own sign-in token itself (D-047, SD-02). That only works while the project signs tokens with the **legacy shared JWT secret**. In the dashboard open the JWT keys page (check the screen) and look: if it says the legacy secret is used, `--identity verified_hs256` is possible; if the project uses the newer asymmetric signing keys, it is **not applicable** and SD-02 stays at its guardrail ([../sd-02-database-side-verification.md](../sd-02-database-side-verification.md) section 7).

- **Default (`trusted_context`)**: nothing to do; it is the state a new database starts in. A run **without** `--identity` never switches a database back from the stronger mode.
- **`--identity verified_hs256`**: set the secret for this window only, never typed into a file: `$env:KHATA_HOSTED_JWT_SECRET = "<the legacy JWT secret from the dashboard>"` (it is never printed, never logged, and reaches the database only as a bound parameter, as `pnpm db:identity` does locally). After rotating the JWT secret at Supabase, run `--apply --identity verified_hs256` again with the new one.
- **`--identity trusted_context`** (explicit) switches back.

## 7. What a FAIL or a refusal means

| You see | It means | What to do |
|---|---|---|
| `KHATA_HOSTED_ADMIN_URL is not set` / `could not be read` | a new window, or a special character is not percent-encoded | section 4 |
| `Port 6543 is the transaction-mode pooler` | wrong connection method | choose Session pooler or Direct |
| `must use the project's postgres role` | the string is for another role | use the `postgres` string |
| `Add --confirm-host` / `does not match the target host` | the latch | read the printed target; type its host exactly |
| `password authentication failed` (one line, no password shown) | wrong database password | your password manager |
| `Role app_owner … exists with unexpected attributes` | the role exists on this project but is not the role we designed (superuser, bypassrls, can create roles or databases, can replicate, inherits, wrong login). **The tool never fixes a role.** | stop; this is a finding. Another application may own that name. Ask for a review |
| `Role … exists but the password … does not open it` | the role exists with another password | use the password it was created with; the tool does not rotate passwords |
| `Schema app exists but is owned by another role` | something else created `app` | stop; ask for a review |
| `The migration … FAILED earlier` / `rolled back` | Prisma recorded a failed or hand-resolved migration | section 8 |
| `The database has the migration …, which this checkout does not have` | your checkout is older than the database, or this is the wrong project | update the repository (`git pull`), or check the host |
| `… checksum changed` | an applied migration was edited | never edit an applied migration; fix forward with a new one; ask for a review |
| `FAIL anon on app …` / `Data API exposed schemas … app` | a critical finding (D-004): the public API could reach the tables | stop; fix in the dashboard's API settings; do not go live |
| `FAIL catalog fingerprint …` | the project differs from the repository in the items listed | stop; copy the line (no secret in it); ask for a review |
| `the reference was not available` (WARN) | the local stack was not running, so only the facts were checked | `pnpm db:up && pnpm db:setup`, run `--verify` again |
| `permission denied …` / `must be … to …` while applying | **a limit of the Supabase platform on the `postgres` role** (section 11) | copy the message; nothing is half-done in the bootstrap (it is one transaction); report it |

## 8. If a migration fails (the only manual step)

The tool stops, prints Prisma's own message (with secrets removed), says what exists, and prints the exact commands below for the failed migration. **It never runs them.**

1. Read the error. Do not run anything yet.
2. Take a backup ([hosted-backup.md](hosted-backup.md)). Each migration runs in one transaction, so what the failed one changed was rolled back; Prisma nevertheless records it as failed and refuses to continue.
3. The failure is fixed in the repository as a normal change (a migration that was never applied anywhere may be corrected; [migrations.md](migrations.md) section 3.6).
4. In a PowerShell window, set the **owner** connection (the pooler user is `app_owner.<project-ref>`; on a direct connection it is `app_owner`) and `?schema=app_meta` at the end, then:

   ```powershell
   $s = Read-Host "Paste the OWNER string" -AsSecureString
   $env:MIGRATION_DATABASE_URL = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
   pnpm exec prisma migrate resolve --rolled-back <the migration name printed>
   pnpm exec prisma migrate deploy
   Remove-Item Env:MIGRATION_DATABASE_URL
   ```

5. Run `--check` and `--verify` again. (After step 4's `resolve`, this tool refuses a migration marked rolled back until it was applied again; that is why step 4 includes `deploy`.)

## 9. What is irreversible and what is not

- **Not irreversible, nothing lost:** `--check` and `--verify` change nothing. A refused `--apply` changed nothing.
- **Created by `--apply`:** three roles (cluster-level), two schemas, one extension, the tables and functions of the migrations, three role settings. Removing them is a manual `DROP` that this tool does not offer and you should not need; a migration is **never** edited or rolled back, it is fixed forward (D-015).
- **A role's password** cannot be recovered from the project; keep it in the password manager.

## 10. Re-running safely

Every step first looks at what exists and does only what is missing. A second `--apply` on a provisioned project prints `Nothing to change` and touches nothing (tested: the migration history, the audit log and the identity mode are identical before and after). If a run was interrupted, run `--check`, then `--apply` again. **Never run `--apply` against a project that holds another application's data without reading the `--check` output first.**

## 11. What is NOT verified (read this before the first real run)

Everything here was proved on the local Docker database standing in for the hosted one. **Nothing has been run against a hosted project.**

| Not verified | Why it matters | How you find out |
|---|---|---|
| The real `postgres` role's rights for `CREATE ROLE … LOGIN`, `GRANT … TO postgres`, `SET ROLE` to a role it created, and `ALTER ROLE … SET` on Supabase | Supabase restricts what even `postgres` may do (it is not a superuser). The local image is the closest stand-in, not the same | `--check` (it reads what `postgres` is allowed), then the first `--apply`: the bootstrap is one transaction, so a refusal leaves nothing half-made |
| Creating the extension `btree_gist` as `postgres` in schema `extensions` | the platform may require a dashboard step | the first `--apply` (the message) |
| Prisma's migrate through the session pooler or direct connection (advisory locks, long transactions) | a pooler setting could break it | the first `--apply`; use the direct connection if the pooler refuses |
| Prisma's own handling of `sslmode=require` against Supabase's certificate | the tool sets `sslmode=require` and (with `--ca-file`) `sslcert`; whether Prisma accepts the platform's certificate chain was not tested | a certificate error in the migrate step |
| The pooler user names `app_owner.<project-ref>` and `app_runtime.<project-ref>` (tested only as text) | the pooler must accept custom roles | `--verify` (it connects as `app_runtime` through the same host) |
| `--ca-file` against a real Supabase CA | built, not exercised | the first run with the option |
| The Data API exposed-schemas setting | the tool reads it only if it is visible in the database (`authenticator`'s settings) and otherwise says "not readable here, check the dashboard" | look at the dashboard (Settings, API) |
| That `anon`, `authenticated` and `service_role` hold no privilege on `app` on the real platform | checked through the catalog; the platform may add default privileges | `--check` / `--verify` |
| The extension rights of a normal role (SD-13) | only the platform's list is read; whether a login role can really create `http` and the others is the optional Tier 2 probe of [hosted-readonly-inspection.md](hosted-readonly-inspection.md) | that runbook |
| Role creation as such (the `CREATE ROLE` and password statements) | the local cluster already had the three roles, so the test could not create them afresh; the statements are proved **identical** to the local bootstrap's by a unit test | the first `--apply` |
| Time and size on the hosted project | | the first runs |
