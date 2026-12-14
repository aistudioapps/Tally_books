# Restore drill log (LOCAL database)

Append one entry per drill: date, the backup file name (no secrets, no paths), each check's result, duration, anything unexpected. How to run and read the drill: [backup-restore.md](backup-restore.md). **Every entry below is a drill against the local Docker database. No hosted backup or point-in-time recovery has been restored or tested** (D-018; [backup-restore.md](backup-restore.md) §7). The 2026-12-09 entry exercises the tooling for the hosted backup ([hosted-backup.md](hosted-backup.md)), with the local Docker database standing in for the hosted one; it is still not a hosted backup.

## 2026-12-01 — first drills of `pnpm db:backup` / `pnpm db:restore-drill` (PostgreSQL 17.12, local container)

### Development findings (the earlier runs of the same day)
The drill was built and run several times against the live local database before the recorded run below. What those runs found and what was done about it:

1. **Two bugs in the drill's own checks** (the audit UPDATE probe used an identity column that PostgreSQL refuses to update before the trigger can fire; a catalog fingerprint compared an ACL stored as `NULL` with the identical explicit default). Fixed in the drill; no change to the database.
2. **A real restore gap: database-wide default privileges are not in a two-schema dump.** After restore, `ALTER DEFAULT PRIVILEGES FOR ROLE app_owner REVOKE EXECUTE ON FUNCTIONS / USAGE ON TYPES FROM PUBLIC` (baseline migration) was missing, so a function created later by `app_owner` on the restored database would have been callable by PUBLIC. The existing objects were unaffected (their privileges are restored). Now part of the documented database-level prerequisites the drill creates before restoring; the structure check fails if another database-wide default is ever added without being added to the drill.
3. **PostgreSQL re-groups CHECK expressions on restore** (`a OR (b AND c AND d)` instead of `a OR ((b AND c) AND d)`): same expression, different parentheses. Reported as a WARN naming each item, never silently ignored.
4. **Negative tests** (each on a tampered copy of a real backup, run through the real drill): an extra audit row, a changed per-table digest, a changed migration checksum, a changed function, a flipped byte in the dump, `FORCE ROW LEVEL SECURITY` removed from a table plus the audit TRUNCATE trigger dropped, and one posted voucher line made unbalanced (`UPDATE … SET debit = debit + 1`). Every one made the drill exit 1 with the matching check(s) FAIL (and the scratch database dropped each time); refusal guards also exercised (`KHATA_DB_NAME=restore_drill`, a `--backup` path outside `backups/`, a missing backup, a missing container).

### Recorded run
- **Backup file:** `khata-grid-app-20261201T165024Z.dump` (442,937 bytes, 484 archive entries; taken by `pnpm db:backup` in 10.2 s, immediately before the drill)
- **Contents recorded in the manifest:** schemas `app` and `app_meta`, 19 tables, 3,837 rows, 14 migrations
- **Command:** `pnpm db:restore-drill` (newest backup) — exit code 0
- **Duration:** 10.3 s in total (`pg_restore` 4.6 s)
- **Scratch database:** `restore_drill`, created and dropped by the drill (UTF8, `en_US.UTF-8`, same as the live database)

| # | Check | Result | Detail |
|---|---|---|---|
| 1 | backup file integrity | PASS | sha256 and size equal the manifest |
| 2 | scratch database created | PASS | `restore_drill`, UTF8, `en_US.UTF-8` |
| 3 | pg_restore into the scratch database | PASS | single transaction, owners and privileges kept, 4.6 s |
| 4 | row counts equal the manifest | PASS | 19 tables, 3,837 rows |
| 5 | row contents equal the manifest | PASS | per-table sha256 digest of every row matches |
| 6 | posted vouchers balance (sum of debits = sum of credits) | PASS | 101 posted vouchers, 220 lines, total debit 1392220.50 = total credit 1392220.50 |
| 7 | every posted voucher has a number and an existing financial year | PASS | 101 posted vouchers |
| 8 | audit log intact and append-only triggers present | PASS | 2,224 rows; UPDATE rejected, DELETE rejected, TRUNCATE rejected; rows unchanged |
| 9 | row-level security enabled and forced on every table that has it in the live database | PASS | 18 tables |
| 10 | migration history matches | PASS | 14 migrations, all finished, checksums equal the manifest and the live database |
| 11 | structure restored identically | PASS | 512 catalog items: 20 relations, 57 functions, 46 triggers, 69 policies, 108 constraints, 54 indexes, owners and grants |
| — | expressions re-grouped by PostgreSQL on restore | WARN | 7 CHECK constraints differ only in redundant parentheses (see finding 3): `invoice_lines_description_valid`, `invoices_notes_valid`, `invoices_reference_valid`, `voucher_lines_narration_valid`, `voucher_reversals_reason_valid`, `vouchers_narration_valid`, +1 more |
| 12 | SECURITY DEFINER functions keep owner `app_definer` and an empty `search_path` | PASS | 37 functions |
| 13 | sequences restored at or beyond the backed-up positions | PASS | audit id sequence 13909 >= highest audit id 13909 |
| 14 | scratch database dropped | PASS | `restore_drill` no longer exists |

**Result: 14 PASS, 1 WARN, 0 FAIL — RESTORE DRILL PASSED.**

### What this run does not show
The restore went into a scratch database and was discarded; nothing was restored in place and no page of the application was run against the restored copy. The `auth` schema is not part of the backup (sign-in data is not covered). The data volume is small (a few thousand rows): restore time and memory at production size are unknown. Hosted backups and point-in-time recovery were not touched and are not tested. The WARN above is the only expression-level difference; the data, counts and every other catalog item are identical.

## 2026-12-09 — first run of the HOSTED-backup tooling (`pnpm db:backup:hosted` → `pnpm db:restore-drill:hosted`), local stack standing in for the hosted database

**This is not a drill of a hosted backup.** The tooling was pointed at a **throw-away database on the local Docker server** (`khata_hosted_e2e_*`, created from the real migrations and seeded through the real database functions: a company, a financial year, the starter chart, ledgers, two posted vouchers, drafts; dropped afterwards). The hosted Supabase project was never contacted. What this proves is that the tooling works end to end; what it does not prove is in [hosted-backup.md](hosted-backup.md) §9 and feature 6f §14.

### Why not the shared development database
Run against the shared development database, both the existing local drill (`pnpm db:restore-drill`) and this one stop at `pg_restore` on a foreign-key violation: that database holds 21 orphan `company_policies` rows (rows whose company no longer exists), left behind by test clean-ups that run with `session_replication_role = replica`. The existing local backup and drill fail the same way on it (checked first, so the fault is not in the new tooling). The orphan rows were **not** cleaned up (they are other work's data). Consequence: **today `pnpm db:restore-drill` fails on the development database until those rows are removed**; the drill is doing its job, because a backup holding rows that violate a constraint cannot be restored. Recorded as a finding in [backup-restore.md](backup-restore.md) §8.

### Recorded run (from `tests/db/hosted-backup.test.ts`, first test, run 2026-12-09 15:23 local time)
- **Backup file:** `khata-grid-hosted-20261209T095335Z.kgbak` (634,372 bytes encrypted; the plain dump it holds is 634,078 bytes and was never written to disk), PostgreSQL 17.12 `pg_dump` from the pinned image, schemas `app` and `app_meta`
- **Contents recorded in the manifest:** 39 tables, 127 rows, 21 migrations
- **Commands:** `runHostedBackup` (the code behind `pnpm db:backup:hosted`, with the test-only options that point the dump container at the local server) then `runHostedDrill` (the code behind `pnpm db:restore-drill:hosted`)
- **Duration:** backup 6.3 s, drill 4.4 s (`pg_restore` 1.8 s)
- **Scratch database:** `restore_drill` in the local container, created and dropped by the drill

| # | Check | Result | Detail |
|---|---|---|---|
| 1 | backup file integrity | PASS | sha256 and size of the encrypted file equal the manifest |
| 2 | backup decrypts and the dump equals the manifest | PASS | AES-256-GCM verified to the end marker, 634,078 bytes, sha256 equals the manifest, 0.5 s |
| 3 | scratch database created | PASS | `restore_drill`, UTF8, `en_US.UTF-8` |
| 4 | pg_restore into the scratch database | PASS | single transaction, owners and privileges kept, 1.8 s |
| 5 | row counts equal the manifest | PASS | 39 tables, 127 rows |
| 6 | row contents equal the manifest | PASS | per-table sha256 digest of every row matches |
| 7 | posted vouchers balance | PASS | 2 posted vouchers, 4 lines, total debit 1900.50 = total credit 1900.50 |
| 8 | every posted voucher has a number and an existing financial year | PASS | 2 posted vouchers |
| 9 | audit log intact and append-only triggers present | PASS | 57 rows; UPDATE rejected, DELETE rejected, TRUNCATE rejected; rows unchanged |
| 10 | row-level security enabled and forced on every table that had it in the source | PASS | 38 tables |
| 11 | migration history matches the manifest | PASS | 21 migrations, all finished, names and checksums equal the manifest |
| 12 | structure restored identically | PASS | 1,134 catalog items: 40 relations, 101 functions, 110 triggers, 145 policies, 255 constraints, 104 indexes, owners and grants |
| — | expressions re-grouped by PostgreSQL on restore | WARN | 12 CHECK constraints differ only in redundant parentheses (same finding as 2026-12-01) |
| 13 | SECURITY DEFINER functions keep owner `app_definer` and an empty `search_path` | PASS | 65 functions |
| 14 | sequences restored at or beyond the backed-up positions | PASS | audit id sequence 57 >= highest audit id 57 |
| 15 | scratch database dropped | PASS | `restore_drill` no longer exists |

**Result: 15 PASS, 1 WARN, 0 FAIL — HOSTED RESTORE DRILL PASSED.** Afterwards: no scratch database, no plain file, no leftover container.

### Failure paths exercised in the same suite (each on a real backup file, through the real drill or backup code)
A wrong passphrase (fixed one-line message, no output file, no scratch database); one flipped bit (the file no longer matches its manifest, nothing decrypted or restored); a flipped bit **and** the manifest's hash doctored to match (the authenticated encryption still refuses it); a truncated file with its manifest adjusted to match (refused as incomplete); a manifest that disagrees with the data, one row more and one digest changed (the count and content checks FAIL); a missing manifest, and the local backup's manifest (refused). For the backup: a wrong or missing `--confirm-host` (refused before any connection, docker call or file), a short passphrase, a wrong password (the message carries neither the password nor the user name), a role to which row-level security applies (stops before dumping), and a failing `pg_dump` (no partial file, no container left).

### What this run does not show
The hosted project, the Supabase session pooler, the real `postgres` role's privileges, TLS server identity, a large database, and the interactive hidden passphrase prompt (see [hosted-backup.md](hosted-backup.md) §9). The restore went into a scratch database and was discarded. The `auth` schema is not in the backup, so the accounts are not recoverable from it (an open problem, [hosted-backup.md](hosted-backup.md) §2).
