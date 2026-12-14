# Runbook — encrypted backup of the HOSTED database, taken on your own computer

> Status: **built and proved only against the LOCAL stack (2026-12-09).** The tooling has never been pointed at a hosted Supabase project, and nothing in it has been verified against one: see section 9, "What is NOT verified". Read this runbook once from top to bottom before the first run. It buys, enables and changes nothing on any hosted service (D-018). Written for the owner; commands are for **PowerShell on Windows**. Related: [backup-restore.md](backup-restore.md) (the local backup this one is modelled on), [retention-and-backup.md](retention-and-backup.md) (what is kept and for how long), [restore-drill-log.md](restore-drill-log.md) (results), feature spec [../features/6f-hosted-backup.md](../features/6f-hosted-backup.md).

## 1. Why this exists, in three sentences

Supabase Pro keeps **7 days** of daily backups and we have not bought point-in-time recovery (D-061). The Chartered Accountant's rule is that records **and backups** are kept **at least 7 years from the date the audit report is issued**, and may be stored in India (D-063). So the 7-year copy has to be **our own**: this tool takes an encrypted copy of the hosted database onto your computer, and a drill that proves the copy restores. (The other copy of the books, readable without our software, is the company export from the **Export books** page; it is not restorable. This one is.)

## 2. What it does, and what it does not

| It does | It does not |
|---|---|
| Connects **read-only** to the hosted database through the **session-mode pooler** string, only from your computer, only when you run it | Run on a schedule, run on a server, or upload anything anywhere (no cron, no cloud storage) |
| Dumps schemas **`app`** (all business data and the audit trail, the functions, triggers, row-level security, owners and privileges) and **`app_meta`** (the migration history) with `pg_dump`, in one consistent snapshot | Include the **`auth` schema**: people's e-mail addresses and **password hashes** are not in this backup (as in the local backup) |
| Encrypts the dump **while it is being written** (AES-256-GCM, key from your passphrase). **The plain dump never touches your disk** | Store or recover your passphrase. **If it is lost, the backups cannot be read. There is no recovery.** |
| Writes `backups/hosted/khata-grid-hosted-<date>.kgbak` and a `.manifest.json` (row counts, per-table digests, structure fingerprint, migration history, tool versions; **no secret and no row data**) | Delete old backups. **No purge tool exists and none is built.** |
| Reads the finished file back (decrypts it and compares) before keeping it | Restore into the hosted project (not built, not tested; section 8) |

**If you ever recover from a backup, the accounts are not in it, and getting them back is an OPEN problem.** Everyone's sign-in (e-mail address, password hash, two-step secret) lives in the `auth` schema, which this backup leaves out. The business data refers to people by the id of their sign-in account (`app.users.id` equals the Auth user id by convention, [backup-restore.md](backup-restore.md) §1), so an account created afresh by the platform administrator (the recovery step the owner described) gets a **new** id and, unless something maps the old id to the new one, would **not** carry the memberships of the old one (not tested). A recovery step that re-creates each account with its old id (the e-mail addresses and ids are in `app.users`) is **not designed, not written and not tested**; it is a Phase 6 item. Supabase's own daily backups (7 days) are the only copy of `auth` we know of, and whether they include it is **not verified**.

## 3. One-time preparation

### 3.1 What you need
- Docker Desktop running (the dump runs in a throw-away container: the **same pinned PostgreSQL 17 image as the local database**; the first run downloads it if `pnpm db:up` never did, about 1.5 GB, from Docker Hub; nothing of yours is sent).
- The local stack up, **only for the drill**: `pnpm db:up` (first time also `pnpm db:setup`).
- This repository on the computer, `pnpm install` done.
- A **password manager** entry for the backup passphrase (section 5).

### 3.2 Get the connection string (session pooler)
> **Written from memory of Supabase's documentation, not from your screen. Check every name below against what you see, and stop if it differs.**

1. Open the Supabase dashboard, choose the project, and press the **Connect** button at the top of the project page.
2. Choose the **connection string** / **ORMs / Direct** view and, in the list of connection methods, pick **Session pooler** (the one that uses a host like `aws-0-ap-south-1.pooler.supabase.com`, **port 5432**). **Not** "Direct connection" (it is IPv6 only unless a paid IPv4 add-on is bought, which we have not approved) and **not** "Transaction pooler" (port 6543: it cannot hold the snapshot `pg_dump` needs; the tool refuses that port).
3. The string looks like `postgresql://postgres.<project-ref>:[YOUR-PASSWORD]@<host>:5432/postgres`. Replace `[YOUR-PASSWORD]` with the database password. **If the password contains `@ / # ? : %` or a space, each such character must be percent-encoded** (`@` becomes `%40`, `/` becomes `%2F`, `#` becomes `%23`, `?` becomes `%3F`, `:` becomes `%3A`, `%` becomes `%25`, a space becomes `%20`).
4. Do not add anything after the database name (no `?pgbouncer=true`, no other options). Only `?sslmode=require` is allowed, and it is the default.
5. If you do not know the database password: **do not reset it casually**. Resetting it in Settings → Database changes a credential other things may use. Look in your password manager first; if it must be reset, that is a hosted change you decide on purpose.

### 3.3 Which database role (the trade-off)
| | The project's `postgres` role (what the string above uses) | A dedicated read-only backup role |
|---|---|---|
| Needs a hosted change | **No** | **Yes** (creating a role on the project: **your approval first**, D-018) |
| Can it write? | Technically yes. **The tool opens a read-only session and `pg_dump` runs a read-only transaction, so it does not write**, but a mistake elsewhere could. | **No**: it has no write privilege at all |
| If the string leaks | Anyone holding it can change or delete the data | Anyone holding it can only read |
| Can it read every table here? | **Not verified.** The tables belong to `app_owner` and row-level security is forced on all of them; reading them needs the role to bypass row-level security and have read access. `postgres` on Supabase usually does, but we have not seen it. | Designed to (below) |

**Recommendation: do the first run with the `postgres` role** (it needs no change on the project, and `--check` in section 6 tells you before anything is dumped whether the role can do the job), and **move to a read-only role before the backups become routine.** A sketch for that role, to be reviewed against Supabase's documentation on custom roles and run only with your approval (it has **not** been run anywhere and Supabase may refuse parts of it):
```sql
-- in the Supabase SQL editor, once, after you approve it
CREATE ROLE khata_backup LOGIN PASSWORD '<a long random password>' BYPASSRLS;
GRANT pg_read_all_data TO khata_backup;     -- read everything, write nothing
```
The pooler user name for that role is `khata_backup.<project-ref>`. Without `BYPASSRLS` the dump stops at the first table (row-level security is forced), which is the safe failure.

## 4. Keep the secrets out of files

The connection string and the passphrase are **never typed into a file, a script, a note or a command line** (a command line is visible to every program on the computer). The tool reads the connection string only from an **environment variable of the open window**, and offers a **hidden prompt** for the passphrase. When you close the window they are gone.

In a normal (not administrator) PowerShell window:
```powershell
cd "D:\SSD DATA\Projects\Khata_Grid"
$s = Read-Host "Paste the session pooler string" -AsSecureString
$env:KHATA_HOSTED_BACKUP_URL = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
```
(typing and pasting are hidden). Leave `KHATA_BACKUP_PASSPHRASE` **unset**: the tool then asks for the passphrase itself, hidden, **twice** when it creates a backup. To end the session's access early: `Remove-Item Env:KHATA_HOSTED_BACKUP_URL`.

**Do not** put either value in `.env`, `.env.local`, `.env.example`, a `.ps1` file, a chat message or an e-mail. The tool never reads an environment file, and its tests check that.

## 5. The passphrase

- At least **16 characters** (the tool refuses a shorter one). Four or five unrelated words are easy to type and hard to guess. Use ordinary keyboard characters (the hidden prompt of some terminals mangles other characters).
- Create it in your **password manager** before the first backup, name the entry with the date, and **copy it somewhere a second person or place can reach** (a sealed envelope in a safe, or the CA, as you decide). **If the passphrase is lost, every backup made with it is unreadable forever.** If you ever change it, note which backup files each passphrase opens.
- It is turned into the encryption key with scrypt (N = 131072, r = 8, p = 1, about 128 MiB of memory for a fraction of a second) and a random salt and nonce **per file**; the file is encrypted in 64 KiB blocks, each authenticated, with an authenticated end marker, so a file that is **cut short, altered, or from another backup is refused** (it can never be silently restored half-way).

## 6. The first run on your side (read-only, ends with the drill)

Each step can be stopped and repeated. Nothing before step 5 writes anything.

1. **Local stack up:** `pnpm db:up` (leave it running).
2. **Set the connection string** as in section 4.
3. **Read the target.** Run `pnpm db:backup:hosted --check`. It prints `Target: <host>:5432/postgres` (no user, no password) and stops, asking for `--confirm-host`. **Look at the host: is it the project you mean?** Then run:
   ```powershell
   pnpm db:backup:hosted --confirm-host <the host exactly as printed> --check
   ```
   The `--check` run connects, reads **catalog facts only** (no table, no row), writes no file and starts no container, and says `CHECK PASSED`, or lists the problems (schema missing, objects the role cannot read, row-level security the role does not bypass, a server newer than the pinned `pg_dump`). **Do not go on until it passes.** If it fails, copy the `PROBLEM:` lines to whoever helps you: they contain no secret.
4. **Take the backup:**
   ```powershell
   pnpm db:backup:hosted --confirm-host <the host exactly as printed>
   ```
   It asks for the passphrase twice (hidden). It prints the steps, then the file names, size and the **SHA-256 of the encrypted file**. Without `--confirm-host` it refuses before connecting, and so does a host that does not match: this is the safety latch against dumping the wrong project.
   - If it stops with a message about an **unsupported startup parameter / options**, the pooler is refusing the read-only setting. Do not guess: `pg_dump` still runs in its own read-only transaction, so the safe fallback is `pnpm db:backup:hosted --confirm-host <host> --no-startup-options`, which then rests on `pg_dump`'s read-only transaction and the role's own rights. Tell whoever maintains this tool; this is on the "not verified" list.
5. **Run the drill** (restores the backup into a scratch database in the **local** container, checks it against the manifest, and deletes the scratch database and the temporary plain file):
   ```powershell
   pnpm db:restore-drill:hosted backups\hosted\khata-grid-hosted-<date>.kgbak
   ```
   It asks for the passphrase once (hidden). **Every line must say PASS** (a WARN is information; section 7). The last line is `HOSTED RESTORE DRILL PASSED`, or `HOSTED RESTORE DRILL FAILED: <reason>` and exit code 1. **A backup that has not passed the drill is not a backup you may rely on.** Add a line for it to [restore-drill-log.md](restore-drill-log.md).
6. **Copy the two files** (`.kgbak` and `.manifest.json`) to a **second place in India** (section 7) and compare: `Get-FileHash -Algorithm SHA256 <file>` must equal the `sha256` the backup printed (and `encryptedSha256` in the manifest).
7. **Close the session:** `Remove-Item Env:KHATA_HOSTED_BACKUP_URL` (or close the window).

If anything in 2 to 5 behaves differently from this text, **stop and report it with the exact message**: the hosted behaviour has never been seen (section 9).

## 7. How often, where to keep them, how long

| | |
|---|---|
| **When** | **After each month close**, **at financial-year end** (after the year is locked and its audit-report date recorded), and **before every migration or any Vercel or Supabase change** (a change that goes wrong is recovered from the copy taken just before it). |
| **Drill** | Run the drill **on every backup you keep** (it takes under a minute here), and at least once a year on the **oldest** copy to prove the old file and the passphrase still work. The CA is to confirm the interval. |
| **Where** | **Two places, both in India**: your computer (`backups/hosted/`, which Git ignores) and an **external drive** kept somewhere else. **No cloud storage** unless you decide it (and if you do, it must be in India and the file is already encrypted). Keep the `.kgbak` and its `.manifest.json` together. |
| **How long** | **At least 7 years from the date the audit report is issued** (D-063), for the newest financial year the backup contains; longer if the company chooses. **Never delete a backup earlier. No tool deletes anything: there is no purge.** The CA is to confirm whether this form of copy, and keeping it on your own computer, is acceptable (CA-01, CA-10 and Q-007 stay open). |
| **Sensitive** | The file holds the whole business database, but only in encrypted form. The manifest is plain and holds counts and digests, no secret and no row data. Keep the passphrase **apart from** the files. |

**WARN lines in the drill** are information: *expressions re-grouped by PostgreSQL on restore* (the same CHECK condition re-printed with different brackets; the drill reports each one), *database collation differs from the source* (the digests do not depend on it), *migration folders not in this backup* (the application has moved on since the backup, so you have older data than your checkout), *no posted vouchers / empty audit log* (a check was trivially true).

## 8. If you must decrypt by hand, or recover

```powershell
pnpm db:backup:decrypt backups\hosted\khata-grid-hosted-<date>.kgbak D:\temp\plain.dump
```
It asks for the passphrase, refuses to overwrite an existing file, checks the encrypted file and the decrypted dump against the manifest next to it, and leaves **no output file** on a wrong passphrase, a damaged file or a truncated file (each gives its own fixed message). **The output is a plain copy of the whole database: delete it when done.**

**Restoring into the hosted project is not built and not tested.** What a recovery would need (not a procedure): a project with the roles and schemas set up as `pnpm db:setup` does, the dump restored with `pg_restore --single-transaction`, the sign-in accounts brought back some way (the `auth` schema is not in the backup; section 2), the application pointed at the restored project, and the drill's checks run on it. That is a Phase 6 item with its own rehearsal.

## 9. What is NOT verified (read this before relying on the tool)

Everything in this tooling was proved against the local Docker database standing in for the hosted one (feature spec 6f). Against the hosted project, **nothing** has been run.

| Not verified | Why it matters | How you find out |
|---|---|---|
| **`pg_dump` through the Supabase session pooler** (long-lived connection, imported snapshot, a read-only startup option) | If the pooler refuses any of it, the backup stops with a message; it cannot produce a wrong backup, but it may not run | step 3 and 4 above; `--no-startup-options` is the documented fallback for the startup option only |
| **The privileges of the dumping role on the hosted project** (can `postgres`, or a new role, read every table of `app` with row-level security forced?) | The dump needs read access to every object and the right to bypass row-level security | `--check` lists exactly which objects it cannot read; the dump stops loudly rather than skipping data |
| **Supabase's restrictions on the role** (supautils) | The platform restricts what even the `postgres` role may do | the first `--check` |
| **Size and time on the hosted project** | The manifest reads every row once (per-table digests) inside one long snapshot, then the dump reads them again. At a few thousand rows that is seconds; at millions of rows it is not measured | the first run's printed times |
| **A restore of the `auth` schema, or any way to bring the accounts back** | The accounts are not in this backup, and re-creating them with their old ids is not designed (section 2) | not applicable until Phase 6 designs it |
| **TLS server identity** | The connection is encrypted (`sslmode=require`), but the server's certificate is **not verified**, so an active attacker on your network path could impersonate the server. Verifying it needs the vendor's certificate authority file, which the tool does not support yet | known limit; use a trusted network |
| **Windows PowerShell's hidden passphrase prompt** | The prompt logic is unit-tested; the prompt itself needs a real terminal and was not exercised in an interactive terminal | first run: if typing shows on screen, stop |
| **A server newer than PostgreSQL 17** | The pinned `pg_dump` is 17; it cannot dump a newer server | `--check` says so; the image is then bumped in a reviewed change |
| **A very large database** | Memory is bounded (the dump streams in 64 KiB blocks) but time and disk are not measured | the first runs |
| **Restoring into the hosted project, point-in-time recovery, scheduling, upload to a cloud, deleting old backups** | Not built (D-061, D-070); no extra infrastructure | (out of scope) |

## 10. When something goes wrong

| What you see | What it means | What to do |
|---|---|---|
| `KHATA_HOSTED_BACKUP_URL is not set` | you are in a new window | section 4 |
| `could not be read as a connection string` | a special character in the password is not percent-encoded, or something was added after the database name | section 3.2 |
| `Add --confirm-host` / `does not match the target host` | the latch | read the printed target; type its host exactly |
| `Port 6543 is the transaction-mode pooler` | wrong connection method | pick **Session pooler** |
| `password authentication failed` | wrong database password (the message never shows it) | check the password manager |
| `the role cannot read … / row-level security … does not bypass it` | the role is not suitable | section 3.3 |
| `pg_dump failed (exit …)` | the message is `pg_dump`'s own with any secret removed; a hint line is added for the common causes | report the message |
| `Wrong passphrase, or the start of the file was altered.` | exactly that | try the passphrase again; a file that never opens is a lost backup |
| `… damaged or has been altered` / `… incomplete (it ends early)` | the file changed after it was written, or a copy was cut short | do not use it; use the other copy; **never delete the evidence** |
| `restore_drill` left behind after a crash | the scratch database | the next drill drops it; or `docker exec khata-grid-local-db-1 psql -U supabase_admin -d template1 -c "DROP DATABASE IF EXISTS restore_drill WITH (FORCE)"` |
| a `.partial` file in `backups/hosted/` | a run was interrupted | it is encrypted and incomplete: delete it |

Do not run the hosted drill and `pnpm db:restore-drill` at the same time (both use the scratch database `restore_drill`).
