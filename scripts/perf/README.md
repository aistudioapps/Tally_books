# Local performance baseline

A repeatable way to measure how the application's own read queries behave on books of realistic size. It is a
**measurement tool, not a test**: it is not part of `pnpm test`, `pnpm verify` or CI, it is not in `package.json`, and it adds
no dependency. Results and their interpretation: [../../docs/performance-baseline.md](../../docs/performance-baseline.md).

```
node scripts/perf/run.mjs                 # the full baseline (hours; see "How long")
node scripts/perf/run.mjs --smoke         # tiny sizes, 3 runs: checks the machinery in a few minutes
node scripts/perf/run.mjs --drop          # only drop the scratch database (after a crash)
node scripts/perf/summarise.mjs [dir]     # turn the JSON results into Markdown tables
node scripts/perf/validate-fixes.mjs      # own scratch database: measures the expected effect of the report's recommendations
node scripts/perf/check-policy-migration.mjs  # own scratch database: runs the DO block of recommendation 1 and checks it (about 1 minute)
node scripts/perf/export-bench.mjs        # the whole-company export only (workstream M): --seed, --measure head|tree, --report, --compare, --drop; no argument prints its usage
```

## What it does

1. **Freezes the code under test.** `git archive` of `HEAD` (`src`, `prisma`, `prisma.config.ts`, `tests/support`) is unpacked
   to the OS temporary folder (`khata-perf-snapshot`, outside the repository so nobody else's lint or typecheck sees it), so edits other people make to the working tree while it runs are not measured. It changes
   no git state. Only the generated Prisma client (`src/generated`, never committed) is copied from the working tree. Use
   `--no-snapshot` to measure the working tree instead.
2. **Creates a scratch database** `khata_perf` on the local Docker PostgreSQL (as the local superuser, on the maintenance
   database `postgres`), bootstraps it with the repository's own `scripts/db/bootstrap.mjs`, applies the committed migrations
   with Prisma Migrate as `app_owner`, and switches the identity mode like `pnpm db:setup` does. It **never connects to the
   shared development database** (`khata`): every connection asserts `current_database()` and the name must match
   `khata_perf` or `khata_perf_<suffix>` (`PERF_DB_NAME`).
3. **Seeds deterministic books** through the database's own functions, as `app_runtime` with minted tokens (the same path the
   application uses, so triggers, numbering, stock valuation and the audit trail all run): one company at 10,000, one at
   50,000 and one at 200,000 voucher lines (200 ledgers, 2,000 parties, 500 items with stock movements, three financial years,
   invoices with and without GST, receipts, payments, journals, contra), plus 20 small companies of 5,000 lines (half FIFO, half
   weighted average). A fixed seed per company makes the data reproducible; money is integer paise, never floating point.
4. **VACUUM (ANALYZE)**, then measures each operation: wall clock of the real module function (the same code a page
   calls, including the permission check, the membership check and the 20 second transaction), p50 / p95 over the requested
   number of runs, the SQL statements it issued, and for any statement over 300 ms `EXPLAIN (ANALYZE, BUFFERS)` run on a second
   connection with the same context (rows visited, sequential vs index scans, buffers, spills, JIT).
5. **What-if.** Applies the proposed policy rewrite (evaluate the permission check once per statement instead of once per
   row) **in the scratch database only** and measures again, so the report can state the expected effect of the fix as a
   measured number. It also times the row-level-security cost in isolation (policies bypassed vs `app_runtime`).
6. **Drops the scratch database** at the end, also after a failure or Ctrl-C (`--keep` keeps it).

## Safety rules (hard limits of this tool)

- Only ever writes to its own scratch database and to `scripts/perf/out/` (git-ignored by the repository's `out/` rule).
- Never reads or prints `.env*` contents; the local superuser password and the JWT secret are read by the repository's own
  `scripts/db/env.mjs` helpers and used only for the local connection.
- No network access beyond the local Docker containers. Requires `pnpm db:up` (PostgreSQL and Auth running) and a generated
  Prisma client (`pnpm db:generate`, run by `pnpm typecheck`).
- The two other builders' work on the same machine is not affected, but their load shows up in the timings (see the limits
  section of the report). Do not run it while a heavy job such as `pnpm verify` is running if you want clean numbers.

## Options

| Option                            | Default                | Meaning                                                                              |
| --------------------------------- | ---------------------- | ------------------------------------------------------------------------------------ |
| `--smoke`                         | off                    | sizes 1,500 / 3,000 / 6,000 lines, 3 tenants of 600 lines, 3 runs                    |
| `--sizes a,b,c`                   | `10000,50000,200000`   | lines of the three single companies                                                  |
| `--tenants n`, `--tenant-lines n` | `20`, `5000`           | the small companies                                                                  |
| `--concurrency n`                 | `4`                    | parallel seeding workers for the small companies                                     |
| `--runs n`                        | `20`                   | timed runs per operation (a slow operation is repeated fewer times: `--budget-ms`)   |
| `--budget-ms n`                   | `12000`                | time budget of the repeats of one slow operation (the first call is always recorded) |
| `--explain-timeout-ms n`          | `60000`                | cap of the EXPLAIN ANALYZE of a statement that hit the 15 s statement timeout        |
| `--ops a,b`                       | all of the stage's set | measure only these operations (names as in `tests/perf/baseline.perf.ts`)            |
| `--no-whatif`                     | off                    | skip the policy rewrite and the second measurement                                   |
| `--whatif-only`                   | off                    | seed everything in one step, skip the as-shipped measurements (their files are kept) |
| `--no-snapshot`                   | off                    | measure the working tree instead of the committed code                               |
| `--replace`                       | off                    | drop and recreate a leftover scratch database                                        |
| `--keep`                          | off                    | do not drop the scratch database at the end                                          |
| `--out dir`                       | `scripts/perf/out`     | where the JSON result files go                                                       |

## Files

| File                                | Role                                                                       |
| ----------------------------------- | -------------------------------------------------------------------------- |
| `run.mjs`                           | the one command: snapshot, provision, seed, VACUUM, measure, what-if, drop |
| `lib.mjs` (`lib.d.mts`)             | scratch-database name guard, connections, create / drop, token minting     |
| `provision.mjs`                     | create + bootstrap + migrate + identity mode of the scratch database       |
| `snapshot.mjs`                      | the frozen copy of the committed code                                      |
| `seed.mjs`                          | the deterministic seed generator (one company per call)                    |
| `summarise.mjs`                     | Markdown tables from the JSON results                                      |
| `whatif.mjs`                        | the policy rewrite applied to the scratch database for the what-if         |
| `validate-fixes.mjs`                | before / after of the report's proposed statements and indexes, own scratch database `khata_perf_fix` |
| `check-policy-migration.mjs`        | runs the policy-migration DO block printed in the report in its own scratch database `khata_perf_pol` and checks the result |
| `vitest.perf.config.ts`             | Vitest configuration for the harness (aliases `@` to the snapshot)         |
| `export-bench.mjs`                  | the export benchmark: its own scratch database (`khata_perf_x` by default), a frozen HEAD for "before", the working tree for "after", per-statement timings and a SHA-256 comparison of every CSV file |
| `../../tests/perf/baseline.perf.ts` | the harness: the list of operations and the timing loop                    |
| `../../tests/perf/export.perf.ts`   | the export harness (statement timing by wrapping the transaction, hashes of the files) |
| `../../tests/perf/plan.ts`          | EXPLAIN (JSON) analysis and percentile helpers                             |

The harness file is named `*.perf.ts`, not `*.test.ts`, so `pnpm test` does not pick it up.

## Output (`scripts/perf/out/`)

`environment.json` (machine, versions, commit, timings of each step), `seed-*.json` (row counts and seeding time),
`targets-*.json` (the busiest ledger, party and item used by the "busiest" operations), `dbstats-*.json` (table and index
sizes, PostgreSQL settings), `results-*.json` (one entry per operation: first call, p50, p95, statements, and the plan of every
statement over 300 ms), `rls-microbench-*.json` and `whatif-policies.json`.

## How long

Seeding goes through the real database functions in batches of 25 vouchers per transaction: roughly 250 to 300 voucher
lines per second per worker on the reference machine, so the 200,000-line company alone takes about 13 minutes. Measuring
the largest company as shipped is slow too: every operation that hits the 15 second statement timeout costs about a minute
with its EXPLAIN. The full run takes about two and a half hours (seeding about 20 minutes, the as-shipped measurements about
50 minutes, the what-if about the same); `--smoke` takes a few minutes; `--whatif-only` skips the as-shipped
measurements; `validate-fixes.mjs` took 15.6 minutes (seeding one 50,000-line company and six small ones 4 minutes, two phases); `check-policy-migration.mjs` about a minute.

## Limits (also stated in the report)

Local Docker on one laptop, one user at a time (no concurrency test), warm caches (a true cold start would need a restart of
the shared PostgreSQL container, which this tool must not do), other agents' load on the same machine, the generated Prisma
client comes from the working tree, and hosted Supabase (network, pooler, instance size) is **not** measured.
