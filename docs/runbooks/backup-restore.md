# Runbook — backup and restore drill (LOCAL database)

> Status: **built and run on the LOCAL database only (2026-12-01).** Nothing here touches a hosted Supabase project, and no paid service, plan or add-on is used or implied (D-018). **Hosted backups and point-in-time recovery are NOT set up, NOT approved and NOT tested**; section 7 is an outline for the owner, not a plan. Standard §6 requires a *tested restoration of the production backup* before release: the local drill is evidence that the data and structure restore, not that production is recoverable. Related: [retention-and-backup.md](retention-and-backup.md) (what is kept and for how long), [migrations.md](migrations.md), results in [restore-drill-log.md](restore-drill-log.md). **Update 2026-12-09:** an encrypted hosted variant (`pnpm db:backup:hosted`, `pnpm db:restore-drill:hosted`) now exists, proved ONLY against the local stack and never run against a hosted project: see [hosted-backup.md](hosted-backup.md) and section 8 below. Everything above this line still describes the local scripts, which are unchanged and still refuse anything but `127.0.0.1`.

## 1. What a backup is

`pnpm db:backup` writes a **logical backup** of the local database with `pg_dump` (custom format), run **inside the local database container** (`docker exec`), so no PostgreSQL client has to be installed on the host and nothing can reach a non-local database (the scripts only talk to `127.0.0.1` and refuse any other container).

| File (under `backups/`, git-ignored) | Content |
|---|---|
| `khata-grid-app-<UTC timestamp>.dump` | the archive (custom format, compressed) |
| `khata-grid-app-<UTC timestamp>.manifest.json` | timestamp, tool versions, file size and **sha256 of the dump**, **row count and content digest per table** (read at run time, so tables added by later migrations are included), sequence positions, the migration history, and a **catalog fingerprint** (tables, columns, constraints, indexes, triggers, policies, functions, owners, privileges). Counts and hashes only: **no row data, no connection string, no password** |

### What is in the dump, and why

| Included | Why it is needed |
|---|---|
| Schema `app`: every application table (companies, memberships, roles, chart of accounts, vouchers and lines, parties' ledgers, invoices, the **append-only audit log** …), the `money_amount` domain, the sequences | the business data and the audit trail |
| Schema `app`: all functions (the SECURITY DEFINER write path owned by `app_definer`), triggers, constraints, indexes, row-level-security policies, **owners and privileges** | the invariants live in the database (CLAUDE.md rule 6); a restore without them would be rows with no protection |
| Schema `app_meta`: Prisma's `_prisma_migrations` | the migration history, so `prisma migrate deploy` knows what is applied |

| NOT included | Consequence |
|---|---|
| Schema `auth` (GoTrue: users, **password hashes, MFA secrets**) | The `app` schema is self-contained (no foreign key or function points into `auth`), but `app.users.id` equals the GoTrue user id by convention. After losing a database, people cannot sign in until the same users exist in Auth. This is far more sensitive data, owned by the identity service; whether and how it is backed up is a separate decision (hosted: the platform's own backups, section 7) |
| Roles and their passwords | Cluster-level objects. `pg_dump` never dumps them. The restore needs `app_owner`, `app_runtime`, `app_definer` to exist (created by `pnpm db:setup`'s bootstrap), which is also why **no password can end up in a backup** |
| Extensions, database-wide default privileges | Not carried by a two-schema dump. The drill (and any manual restore) creates them first: schema `extensions` + `btree_gist` (financial-year overlap constraint) and the baseline migration's `ALTER DEFAULT PRIVILEGES … REVOKE … FROM PUBLIC`. The drill's first run found that these default privileges were missing after a restore; the structure check fails if another database-wide default is ever added without being added to the drill |

### Consistency
Counts, digests and the catalog fingerprint are read inside **one exported snapshot that `pg_dump` imports** (`--snapshot`), so the manifest describes exactly the data in the dump even while the application keeps writing. Sequence positions are the one exception (sequences are not transactional): they are recorded for information and checked as "at or beyond".

### Backups are sensitive
**The dump contains business data**: companies, ledgers and amounts, vouchers, member and invitation records, user e-mail addresses and names (`app.users`), and the complete audit log, including rows a user may believe are deleted. Treat a backup like the database itself: keep `backups/` out of Git (it is ignored, `*.dump` too, and the hygiene gate checks tracked file names), do not e-mail, chat-paste or cloud-sync it, do not copy it to a shared or unencrypted device, and delete copies you no longer need. The files are written read-only; on Windows remove one with `rm -f` (Git Bash) or `attrib -r` then `del`. There is **no automatic deletion** of local backups and no encryption of the file (the disk is the control; use full-disk encryption). A backup is **never overwritten**: the name carries a UTC timestamp and the script refuses to replace an existing file.

## 2. Taking a backup

```
pnpm db:up            # if the stack is not running (first time: pnpm db:setup too)
pnpm db:backup
```
Takes seconds at today's size. Output: file names, size, sha256, number of tables/rows/migrations recorded. Exit code 1 and a one-line reason when it cannot (Docker not running, container missing, `pg_dump` error). Nothing is kept from a failed run.

## 3. Running the restore drill

```
pnpm db:restore-drill                       # newest backup in backups/
pnpm db:restore-drill --backup <file.dump>  # a specific one (a name inside backups/, nothing else)
```
Run it right after a backup. It:
1. checks the dump's **sha256 and size against the manifest** (a damaged or replaced file stops here);
2. creates the **scratch database `restore_drill`** in the same container (it refuses to run unless the target is exactly that name; the live database is only *read*, in a read-only transaction; the maintenance connection is to `template1`);
3. creates the database-level prerequisites (section 1) and runs **`pg_restore --single-transaction --exit-on-error`** with owners and privileges kept (the application roles are cluster objects and already exist, so no `--no-owner`; that is what lets the drill prove the security posture came back);
4. runs the checks below and prints **PASS / WARN / FAIL** for each;
5. **drops `restore_drill`**, also when something failed, and confirms it is gone.

Exit code **0** = no FAIL, **1** = at least one FAIL (or the drill could not run).

| Check | PASS means | A FAIL means |
|---|---|---|
| backup file integrity | sha256 and size equal the manifest | the file is corrupt or not the one that was backed up; do not trust it |
| scratch database created | `restore_drill` exists with the same encoding and collation as the live database | collation differs: index order and digests would not be comparable |
| pg_restore into the scratch database | the whole archive restored in one transaction | the archive is unreadable or incompatible (message shown, trimmed) |
| row counts equal the manifest | every table exists and has the backed-up number of rows | rows or tables missing or extra |
| row contents equal the manifest | a per-table sha256 over every row matches | same count, different data |
| posted vouchers balance | over posted vouchers, **sum of debits = sum of credits**, every posted voucher balances and has lines | the books on the copy do not balance (compared in SQL on `numeric`, never as floats) |
| every posted voucher has a number and an existing financial year | no posted voucher lacks either | posting invariant broken |
| audit log intact and append-only triggers present | row count/digest match; the UPDATE/DELETE and TRUNCATE triggers exist and are enabled; **an UPDATE, a DELETE and a TRUNCATE are actually attempted on the copy and rejected** (`kg_audit_append_only`), then rolled back | the audit trail is incomplete or a change would be accepted |
| row-level security enabled and forced on every table that has it in the live database | each such table has `ENABLE` and `FORCE` on the copy | a table lost its RLS flags |
| migration history matches | the restored `_prisma_migrations` equals the manifest (names, checksums, finished, none rolled back) and agrees with the live database | the history differs or is empty |
| structure restored identically | the catalog fingerprint (relations, columns, constraints, indexes, triggers, policies, functions, types, owners, privileges, default privileges) equals the manifest | something is missing or changed; the line names the category and items |
| SECURITY DEFINER functions keep owner `app_definer` and an empty `search_path` | all of them | the write path's safety convention broke |
| sequences restored at or beyond the backed-up positions | none moved backwards, and the audit id sequence is past the highest audit id | the next insert would collide |
| scratch database dropped | `restore_drill` no longer exists | drop it by hand: `docker exec khata-grid-local-db-1 psql -U supabase_admin -d template1 -c "DROP DATABASE IF EXISTS restore_drill WITH (FORCE)"` |

**WARN is information, not a failure:**
- *backup is older than the live schema*: tables or migrations were added after the backup (take a new backup);
- *expressions re-grouped by PostgreSQL on restore*: a CHECK constraint written as `a AND (b AND c)` is re-parsed from the dump as `a AND b AND c`. Same expression, different parentheses; the drill compares exact text first and reports every item that only matched ignoring parentheses and whitespace;
- *pg_restore printed messages*, *no posted vouchers / empty audit log (so a check was trivially true)*, *migration folders not in this backup*.

The drill was also tested the other way: tampered copies of a backup (an extra audit row, a changed content digest, a changed migration checksum, a changed function, a flipped byte in the dump, `FORCE ROW LEVEL SECURITY` removed from a table, the audit TRUNCATE trigger dropped, one posted voucher line made unbalanced) each made it exit 1 with the matching check failing (2026-12-01; see the log).

## 4. What the drill proves, and what it does not

**Proves:** the archive is readable; the data and structure of `app` and `app_meta` restore completely and identically (counts, per-row content, catalog, owners and privileges) onto a database in the same cluster; the accounting and audit invariants (balanced posted vouchers, numbered posted vouchers, append-only audit log, forced RLS, definer convention) hold on the restored copy.

**Does NOT prove:**
- **hosted backups or point-in-time recovery** (nothing hosted is touched, D-018);
- that the **`auth` schema** can be restored (it is not in the backup);
- that the roles can be re-created on a **different cluster** (they come from `pnpm db:setup`);
- **restoring in place** (replacing the live database and pointing the application at the restored copy) is **not drilled**; the drill restores into a scratch database and discards it;
- recovery time or memory on production-sized data (the content digests are computed in the database in one pass per table; fine here, to be revisited at scale);
- that the application runs against the restored copy (no sign-in, no pages are exercised);
- that a backup from an **older application version** restores into a newer schema (the drill restores the dump as is; applying later migrations to a restored copy is not drilled).

## 5. If a drill fails
1. Read the failing line: it names the category/items or the table. 2. Re-run `pnpm db:backup` then `pnpm db:restore-drill`; a failure that appears only for one backup points at that file (keep it for diagnosis, do not delete the evidence). 3. A failure on every backup is a defect in the schema, the backup or the drill: do **not** weaken a check to turn it green (CLAUDE.md rule 6); raise it, fix forward, record it in the log. 4. If the scratch database is left behind, drop it with the command in the table above.

## 6. Local housekeeping
`backups/` grows without limit; there is no automatic purge (retention of the *local* copies is the developer's call, see section 1 "sensitive"). The drill uses the newest file by timestamp, so older ones are only needed for history. Never edit a manifest or a dump.

## 7. OUTLINE: hosted backups (NEEDS THE OWNER'S APPROVAL; nothing below is bought, enabled, configured or tested)

> **Marked clearly: this is a list of what has to be decided and verified, not a procedure.** No price is stated here because none has been vendor-verified for this document; the owner must have each price confirmed from the vendor's current pricing page, and approve it explicitly, **before anything is bought or enabled** (D-018). The hosted Supabase project is untouched.

1. **Platform daily backups.** The owner states a Supabase Pro subscription exists (not verified by us). The vendor documentation retrieved on 2026-11-26 says Pro keeps daily backups for 7 days ([retention-and-backup.md](retention-and-backup.md) §3). To verify before relying on it: current retention, whether the `auth` schema is included, how a restore is performed (into the same project or a new one), the downtime it causes, and who may trigger it.
2. **Point-in-time recovery (PITR).** A **paid add-on, not approved**. If the owner wants it: the vendor-verified price, the recovery window, the recovery granularity, and what the project must be on (plan/compute) to enable it. This is the only mechanism that narrows the data-loss window to minutes; without it the window is up to a day.
3. **Retention aligned with the audit-retention decisions.** Backup retention is independent of application retention and must be decided with it: **CA-01** (statutory retention periods by record type) and **CA-10** (DPDP Act erasure duties vs accounting retention) are **open** (Q-007; interim policy D-038: nothing is deleted automatically). Shorter backup retention does not shorten the legal retention of the books; longer retention keeps data past any erasure. No retention period may be presented as statutory until the CA/legal answers exist.
4. **An independent logical copy.** Platform backups live with the same vendor. A `pg_dump` of schemas `app` and `app_meta` from the hosted database to storage the owner controls (encrypted, access-restricted) protects against account loss and operator error. **Built 2026-12-09 (D-070 decision 5), local proof only:** the reviewed hosted variant is `pnpm db:backup:hosted` (run by the owner on their own computer, encrypted as it is written, read-only session, session-mode pooler string from an environment variable, no schedule, no upload; see [hosted-backup.md](hosted-backup.md)). Still open: the owner's decision on a dedicated read-only role (a hosted change), whether paid storage is wanted at all (none is assumed: two copies in India on the owner's own disks), and every item in the "NOT verified" table of that runbook. The local scripts still deliberately refuse anything but `127.0.0.1`.
5. **Drills before production (Standard §6).** Restore a hosted backup into a *separate scratch project* (check first whether a second project is a paid item) and run the same checks, then record the result in [restore-drill-log.md](restore-drill-log.md). Define and record the **recovery point objective and recovery time objective** (undefined today; an owner decision). Schedule a recurring drill.
6. **Access control and evidence.** Who can download or restore a backup; two-step verification on the platform account; a record of backup access; a documented incident procedure (who decides, who restores, who tells the customers).

## 8. The hosted variant: what is shared with the local scripts and what is not (2026-12-09; local proof only)

The owner's runbook is [hosted-backup.md](hosted-backup.md). Here only the relationship to the local scripts above.

| | Local (`pnpm db:backup`, `pnpm db:restore-drill`) | Hosted (`pnpm db:backup:hosted`, `pnpm db:backup:decrypt`, `pnpm db:restore-drill:hosted`) |
|---|---|---|
| Source | the local container, superuser over its unix socket | any PostgreSQL named by the environment variable `KHATA_HOSTED_BACKUP_URL` (the session-mode pooler string), from the owner's computer; the **only** script that may connect to a non-local database, and only after `--confirm-host` |
| `pg_dump` | inside the local database container | in a throw-away container of the **same pinned image** (a test keeps the digest equal to `infra/local/compose.yaml`); the connection values are environment variables of the container, never arguments |
| Output | `backups/*.dump` (plain) + manifest | `backups/hosted/*.kgbak` (**encrypted while written; the plain dump never touches the disk**) + manifest |
| Contents | schemas `app` and `app_meta`, owners and privileges kept, one exported snapshot shared by `pg_dump` and the manifest | **the same** (shared code: the inventory, content digests and catalog fingerprint are `collectInventory` in `scripts/db/backup-lib.mjs`) |
| Not included | `auth`, roles, extensions | **the same**; the hosted manifest says so |
| Restore drill | into scratch database `restore_drill`, compared with the manifest **and** the live database | into the **same** scratch database in the **local** container, the same prerequisites and one-transaction restore, compared with the **manifest only** (there is no live database to compare with); the invariant checks are adapted copies in `scripts/hosted/drill-checks.mjs`, because the local drill is deliberately unchanged |
| Guard | `scripts/db/lib.mjs` refuses anything but `127.0.0.1` (**unchanged**) | the hosted DUMP scripts (`backup-hosted`, `hosted-backup`, `hosted-lib`, `kgbak`, `decrypt`) never read an environment file or `infra/local` (a test checks the source); only the DRILL touches the local stack's own password, as the local drill does |
| Encryption | none (the disk is the control) | AES-256-GCM in 64 KiB authenticated blocks, scrypt key from a passphrase of at least 16 characters, authenticated end marker; `scripts/hosted/kgbak.mjs` |

**A finding of the first runs (2026-12-09).** Both drills, local and hosted, **fail on the shared development database as it stands today** because it holds 21 `company_policies` rows whose company no longer exists (a foreign key that PostgreSQL validated when the rows were created is violated by the data, so `pg_restore` cannot re-create the constraint). The cause is test debris: several database tests clean up with `session_replication_role = replica` (which switches foreign keys off) and delete companies without deleting their `company_policies` row. This is not a defect of either backup script (the two plain dumps of that database, one from each script, are the same size: 1,932,867 bytes). The hosted end-to-end proof therefore uses a **throwaway database** created and migrated by the test, not the shared one. Cleaning the debris out of the shared development database is not done here (it is other work's data).
