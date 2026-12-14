# Performance baseline, December 2026 (workstream J)

> **What this is.** A repeatable, local measurement of how the application's own read queries behave on books of realistic size, with the plans, the causes and numbered recommendations. Measured on 2026-12-08 and 2026-12-09 against the **committed code at `52441dd`**, on a developer laptop, in a **scratch database** that the tool creates and drops (the shared development database was never opened).
> **What this is not.** It is not a load test (one user, no concurrency), not a measurement of hosted Supabase or Vercel, and not a statement that the system is ready for any scale. The recommendations are **proposals**: nothing in `src` or `prisma` was changed, nothing was committed. Every absolute figure is +/- 40 % (the machine was shared, see section 13); the ratios and orders of magnitude are the findings.
> Evidence: tables below are generated from `scripts/perf/out/*.json` by `node scripts/perf/summarise.mjs`; plans are `EXPLAIN (ANALYZE, BUFFERS)` as `app_runtime` with the application's transaction context. Commands to reproduce: section 2.
> **Status, 2026-12-09 (workstream L): recommendations 1 to 4 and the grouping part of 7 are implemented** (migration `20261206000000_performance_policies_and_indexes`, three statements, tests); sections 1 to 13 below are the baseline as it was found and are not rewritten. What was measured after the fixes, what was skipped and why, and what is left for the lead are in **section 14**.

## 1. Summary

**Headline.** As shipped, one user on this laptop, the application is slow for a small company and fails by timeout from about 50,000 posted voucher lines. **One cause explains almost all of it**: every SELECT policy calls `app.has_permission(...)` once per row it reads, and each call costs about 176 to 180 microseconds (it verifies the user's token in SQL). Evaluating it once per statement instead (25 `ALTER POLICY` in a new migration, same meaning) makes the operations that took 1 s or more 14 to 150 times faster in the scratch database (median 29 times over 46 measured cases; the cases that timed out as shipped have no ratio) and the isolated read 350 times faster. Nothing in the code was changed; this is a measurement and a proposal.

p50 of the whole module call, **as shipped -> with the proposed policy rewrite** (committed code `52441dd`; `timeout` = failed with the 15 s statement or 20 s transaction limit):

| Company (posted lines) | Dashboard | Trial Balance | Voucher list, first page | Audit page | Whole-company export |
|---|---|---|---|---|---|
| T01, 5,013 (1,352 vouchers) | 4542 ms -> 96 ms | 1216 ms -> 62 ms | 656 ms -> 38 ms | 2490 ms -> 61 ms | **timeout** -> 1583 ms |
| S10k, 10,015 | 10.7 s -> 140 ms | 3484 ms -> 138 ms | 2927 ms -> 35 ms | 7620 ms -> 98 ms | **timeout** -> 3567 ms |
| S50k, 50,077 | **timeout** -> 348 ms | 11.5 s -> 274 ms | 5518 ms -> 53 ms | **timeout** -> 661 ms | **timeout** -> 15.7 s |
| S200k, 200,070 | **timeout** -> 1790 ms | **timeout** -> 659 ms | 19.3 s -> 135 ms | **timeout** -> 1502 ms | **timeout** -> 128 ms (refused by the row cap) |

- **Time limits are reached early.** Of the 17 core operations at 200,070 lines, 9 fail as shipped (Dashboard, Trial Balance, P&L, Balance Sheet, ledger statement, parties list, GST report, Audit page, export) and 4 more take 10 to 19 s. Extrapolated from the 10,000 and 50,000-line medians, **Trial Balance crosses the 15 s statement limit at about 67,000 lines (about 18,000 vouchers)** and the Dashboard the 20 s transaction limit at about 30,000. The whole-company export already fails with 5,000 lines.
- **After the rewrite** every page answers in under 2 s at 200,070 lines, under 700 ms at 50,077 and under 300 ms at 10,015 (floor: 25 to 37 ms per request); what remains slow is the Dashboard (1.8 s), the Audit page (1.5 s: its "Who" list reads the whole audit table), the exports and the year-end view.
- **Not explained by the policy cost, found on the way** (details in section 9): (a) the Dashboard's "recent activity" `ORDER BY id` resolves to the text alias, so it sorts as text, scans the whole audit log and shows the wrong "newest" rows (a correctness defect, one-line fix); (b) a plan cliff: the ledger statement of a 5,013-line company next to larger companies took 40 s (as shipped) and still 1.3 s after the rewrite, because the planner estimates 4 rows for 528 and re-runs the opening-balance aggregate 164 times; (c) the audit trail writes 2.2 rows per voucher line and is 74 % of the database (701 of 949 MB with its indexes; about 2 KB per voucher line); (d) the whole-company export needs 32 `count(*)` sub-selects (one ran 36 s at 50,077 lines), takes 15.7 s at 50,077 lines even after the rewrite, and is refused by its own 200,000-row cap above that.
- **Good news**: no missing index explains any slow plan (every large-table access is an index or bitmap scan); posting does not slow down as the company grows (68 to 79 vouchers per second for one writer at 10,015, 50,077 and 200,070 lines); no N+1 pattern (largest identical-statement repeat in any page: 2).
- **Top recommendations** (section 11): 1. the policy migration (measured above; its SQL was run once in a scratch database and gives the same policy text as the what-if); 2. the one-line Dashboard order fix; 3. an index and a loose-index scan for the audit "Who" list; 4. `AS MATERIALIZED` on the ledger statement's opening CTE, plus multi-column statistics; 5. the export in one `REPEATABLE READ` snapshot with its own time budget, and decisions on the export cap and the audit volume; 6 to 9 (voucher list ranking, ageing map, one pass for the Dashboard, covering indexes) measured as small once 1 is in. **Do not raise the 15 s and 20 s limits to make pages pass.**
- **Decisions needed from the lead or owner**: ship recommendation 1 (it changes security-relevant policy text: it needs the policy review and the full `pnpm test:db` run, which I did not do); the export's cap and background-job design; whether child rows keep one audit row each (retention is seven years, D-063).
- **Not verified**: hosted Supabase (CPU, pooler, network, plan limits), concurrency (many users, the per-company stock lock), the web layer, the effect of the rewrite on the isolation, adversarial and role tests, real-world data shapes, memory of the export beyond a 50,000-line company, and anything about the other builders' uncommitted changes. Section 13 lists the limits.

## 2. How to reproduce

```
pnpm db:up                                  # PostgreSQL + Auth in Docker (already running for everyone else)
node scripts/perf/run.mjs                   # the full baseline: about 2.5 hours on the machine below
node scripts/perf/run.mjs --smoke           # tiny sizes, 3 runs: checks the machinery in a few minutes
node scripts/perf/summarise.mjs             # Markdown tables from scripts/perf/out/*.json
node scripts/perf/validate-fixes.mjs        # own scratch database: measures the effect of recommendations 2 to 4, 6 and 9
node scripts/perf/check-policy-migration.mjs   # own scratch database: runs the DO block of recommendation 1 and checks it (about 1 minute)
node scripts/perf/run.mjs --drop            # only drop the scratch database (after a crash)
```

Nothing is added to `package.json`, no dependency was added, and `pnpm test` / `pnpm verify` do not run any of it (the harness file is `tests/perf/baseline.perf.ts`, not `*.test.ts`). The tool, its safety rules and its options are described in `scripts/perf/README.md`.

## 3. Environment and what was run

| Item | Value |
|---|---|
| Started | 2026-12-08T23:05:21.373Z |
| Machine | AMD Ryzen 5 3550H with Radeon Vega Mobile Gfx, 8 logical CPUs, 21.9 GB RAM, Windows_NT 10.0.26300 x64 |
| Node | v24.12.0 |
| Code under test | commit 52441dd018001b87363ddfc45e4f0895976188c6, 27 working-tree files differ (not measured) |
| Database | PostgreSQL 17.12, 18 migrations, 31 tables |
| Total time | 33.1 min |
| Seeding time | m3 13.7 min |
| Measuring time | m4a 13.7 min, m4b 1.5 min |
| Failed measurements | none |

Timeline of the runs (the first run's own `environment.json` was not written because it stopped early, see section 4; its figures are from its log): first run, as shipped: seeding 10,015 lines 1.0 min, measuring all 40 operations 18.7 min; seeding 50,077 lines 3.3 min, measuring 17 core operations 8.9 min; seeding 200,070 lines plus 20 small companies 13.2 min, measuring the 17 core operations on the large company 15.9 min and on one small company 5.0 min (an operation that hits the 15 s statement timeout costs about a minute with its `EXPLAIN`). Second run, what-if: seeding all companies in one step 13.7 min, microbenchmark, then all operations on the three large companies 13.7 min and the core operations on one small company 1.5 min; 33.1 min in all. `validate-fixes`: 15.6 min in all: seeding the 50,085-line company 3.2 min, the six small companies 1.0 min, the eight cases with the policies as shipped 10.9 min (each as-shipped statement runs 12 to 35 s and is repeated 3 times), and the same eight cases after the rewrite 16 s.

## 4. Method

**Code under test.** The committed code of `HEAD` (`52441dd`), unpacked by `git archive` into the operating-system temporary folder, so that other builders' uncommitted edits (the export change, the quotations and orders migration) are not measured and no git state is touched. The generated Prisma client (`src/generated`, never committed) comes from the working tree.

**Database.** A scratch database `khata_perf` on the same local PostgreSQL container as the development stack, created and dropped by the tool (the development database `khata` is never opened; every connection asserts `current_database()`). It is built the way the real one is: the repository's `scripts/db/bootstrap.mjs`, `prisma migrate deploy` of the committed migrations as `app_owner`, and `scripts/db/configure-identity.mjs`, so the **strong identity mode is on**: the database verifies the user's HS256 token itself on every permission check (see finding F-1). Forced row-level security, `app_runtime` (statement timeout 15 s, lock timeout 5 s) and the application's 20 second Prisma transaction are all in force.

**Data.** Seeded through the database's own functions as `app_runtime` with minted tokens (the application's path, so triggers, numbering, stock valuation and the audit trail run exactly as in production code): one company each at about 10,000, 50,000 and 200,000 posted voucher lines (200 ledgers, 2,000 parties, 500 items with stock movements, three financial years; sales and purchase invoices with GST, receipts, payments, journals and contra entries, with a skewed choice of ledgers and parties so that some are much busier than others), plus 20 companies of about 5,000 lines (half FIFO, half weighted average). A fixed seed per company makes the data reproducible; money is integer paise. The companies share one database (as in the real multi-tenant layout): in the **as-shipped run** the 10,015-line company was measured alone, the 50,077-line one next to it, and the 200,070-line one and the 20 small companies after all of them were seeded (the database grew from 46 MB to 176 MB to 949 MB); in the **what-if run** every company was seeded first and measured afterwards, so every what-if figure has the full 948 MB database around it. The data of each company is the same in both runs (fixed seeds). `VACUUM (ANALYZE)` runs after each seeding step.

**Two runs, because the first one stopped early.** The first full run measured everything as shipped and then failed in its own side-measurement (the policy-cost microbenchmark on the 200,000-line company hit `app_runtime`'s 15 s statement timeout, which is itself the finding of F-1), so its what-if part never ran. The as-shipped results were kept; a second run (`--whatif-only`) re-seeded the same data, repeated the microbenchmark with the cap lifted, applied the policy rewrite and measured all operations on all four companies. The tool was changed in between only to lift that cap and to continue after a failed side-measurement.

**Measurement.** For each operation the **real module function** is called (the function a page calls, including the membership and permission checks and the 20 second transaction), so the numbers are what a user's request costs in the database and in the application's own code, without the web layer (no Next.js rendering, no network, no browser). Statement text and count are captured from Prisma's query events. The first call is always recorded (warm operating-system cache, partly cold PostgreSQL buffers); then up to 20 timed runs (a slow operation is repeated fewer times: first call over 3 s gives `max(3, floor(12 s / first call))` runs; a call that fails is not repeated). Reported: first call, p50, p95, min, max. For every statement over 300 ms, `EXPLAIN (ANALYZE, BUFFERS)` runs on a second connection as `app_runtime` with the same transaction context, and the plan is reduced to rows visited, sequential versus index scans, buffers hit and read, sort spills, JIT and parallel workers. A statement stopped by the 15 s timeout is explained with a 60 s cap, so its plan is still known. Seeding, the large-company measurements and the what-if are separate steps of one command, so the scratch database is dropped at the end even after a failure.

**What-if.** The proposed policy rewrite (recommendation 1) is applied in the scratch database only (`ALTER POLICY`, 25 policies), and the same operations are measured again. It is a measurement of an idea, not a change: nothing in `src` or `prisma` was edited.

**Reading the tables.** `timeout` means the first call failed with PostgreSQL's 15 s statement timeout (`57014`) or the application's 20 s transaction timeout (the page would have shown its error state); no p50 exists for it, so the table shows the time to failure. A p50 above 15 s is possible only when each statement is below 15 s but the sum is not.

## 5. Seeded volume

| Company | Voucher lines | Posted vouchers | Audit rows | Busiest ledger (lines) | Busiest party (lines) | Busiest item (movements) | Valuation |
|---|---|---|---|---|---|---|---|
| S10k | 10,015 | 2,685 | 28,339 | 1,065 | 35 | 90 | weighted_average |
| S50k | 50,077 | 13,360 | 113,556 | 5,313 | 272 | 321 | weighted_average |
| S200k | 200,070 | 53,310 | 433,809 | 21,179 | 928 | 1,430 | weighted_average |
| T01 | 5,013 | 1,352 | 11,912 | 528 | 54 | 71 | weighted_average |

The seeded data also holds more small companies of about 5,000 lines each (20 in the full baseline); only T01 (5,013 lines) is measured, the others have the same shape.

### Largest tables at the end of seeding

| Table | Rows (estimate) | Table size | Index size |
|---|---|---|---|
| audit_log | 816,576 | 523.3 MB | 178.4 MB |
| voucher_lines | 361,124 | 43.5 MB | 64.0 MB |
| vouchers | 96,520 | 17.0 MB | 37.4 MB |
| stock_movements | 45,901 | 6.8 MB | 14.6 MB |
| invoice_lines | 77,208 | 11.0 MB | 5.3 MB |
| invoices | 38,620 | 6.6 MB | 7.7 MB |
| invoice_tax_lines | 57,157 | 5.1 MB | 2.8 MB |
| ledgers | 14,977 | 2.3 MB | 4.6 MB |
| items | 3,500 | 0.8 MB | 0.9 MB |
| stock_layers | 3,650 | 0.5 MB | 0.8 MB |

Whole scratch database: 948.2 MB. Settings: effective_cache_size=163848kB, fsync=on, jit=on, max_connections=100, max_parallel_workers_per_gather=2, random_page_cost=4, shared_buffers=163848kB, synchronous_commit=on, work_mem=4096kB.

Storage per voucher line: about 2.7 KB for the whole database (949 MB for 361,000 lines of 23 companies; the audit log alone is 2 KB of that, see F-7).

## 6. Results as shipped (committed code, policies as they are)

Operations: the 17 "core" operations (Dashboard, Trial Balance, P&L, Balance Sheet, Day Book, ledger and party statements, parties list, receivables ageing, voucher list first page and filtered, invoice list, stock summary, item stock ledger, GST report, Audit page, whole-company export) on every company; the other 23 on the 10,015-line company only (and in the what-if table on all). Names are the functions' purposes; their exact calls are in `tests/perf/baseline.perf.ts`. `S10k`, `S50k`, `S200k` = the companies of 10,015, 50,077 and 200,070 posted lines; `T01` = one of the 20 small companies (5,013 lines, 1,352 vouchers, 80 ledgers, 300 parties).

Each cell is p50 / p95 of the whole module call (a timeout or error is shown in bold); `-` = not measured.

| Operation | S10k | S50k | S200k | T01 |
|---|---|---|---|---|
| dashboard | 10.7 s / 11.1 s | **timeout** (27.3 s) | **timeout** (26.1 s) | 4542 ms / 4782 ms |
| report_form_data | 589 ms / 836 ms | - | - | - |
| trial_balance_year | 3484 ms / 3956 ms | 11.5 s / 11.8 s | **timeout** (15.0 s) | 1216 ms / 1277 ms |
| trial_balance_as_on | 3190 ms / 3538 ms | - | - | - |
| profit_loss_year | 1219 ms / 1558 ms | 4951 ms / 5158 ms | **timeout** (15.0 s) | 501 ms / 556 ms |
| balance_sheet_as_on | 3971 ms / 4036 ms | **timeout** (16.2 s) | **timeout** (15.1 s) | 1307 ms / 1406 ms |
| year_end_view | 4179 ms / 4221 ms | - | - | - |
| day_book_month | 296 ms / 385 ms | 951 ms / 1219 ms | 3049 ms / 3102 ms | 133 ms / 155 ms |
| day_book_year_page | 2455 ms / 2774 ms | - | - | - |
| day_book_year_export | 2376 ms / 3384 ms | - | - | - |
| ledger_statement_busiest_year | 1056 ms / 1350 ms | 4218 ms / 4248 ms | **timeout** (24.7 s) | **timeout** (15.4 s) |
| ledger_statement_busiest_export | 899 ms / 1173 ms | - | - | - |
| party_statement_busiest_year | 183 ms / 260 ms | 256 ms / 434 ms | 775 ms / 890 ms | 304 ms / 477 ms |
| party_view_busiest | 509 ms / 769 ms | - | - | - |
| parties_list_with_balances | 4334 ms / 4347 ms | 4507 ms / 4564 ms | **timeout** (15.7 s) | 600 ms / 806 ms |
| ageing_receivables | 1872 ms / 2213 ms | 3765 ms / 4737 ms | 14.3 s / 14.5 s | 417 ms / 654 ms |
| ageing_payables | 1271 ms / 1563 ms | - | - | - |
| voucher_list_first | 2927 ms / 3664 ms | 5518 ms / 5569 ms | 19.3 s / 19.3 s | 656 ms / 743 ms |
| voucher_list_deep | 6022 ms / 7657 ms | - | - | - |
| voucher_list_filtered | 892 ms / 2312 ms | 644 ms / 724 ms | 1178 ms / 1377 ms | 146 ms / 229 ms |
| voucher_list_search_text | 7434 ms / 8028 ms | - | - | - |
| voucher_list_sort_amount | 4800 ms / 5337 ms | - | - | - |
| voucher_form_data | 582 ms / 836 ms | - | - | - |
| voucher_detail | 29.4 ms / 68.2 ms | - | - | - |
| invoice_list_first | 1568 ms / 1649 ms | 5588 ms / 5631 ms | 17.9 s / 18.4 s | 1062 ms / 1154 ms |
| invoice_list_filtered_party | 98.5 ms / 156 ms | - | - | - |
| invoice_list_deep | 1550 ms / 1851 ms | - | - | - |
| invoice_detail | 63.2 ms / 136 ms | - | - | - |
| invoice_form_data_sales | 1372 ms / 2059 ms | - | - | - |
| items_list | 242 ms / 381 ms | - | - | - |
| stock_summary | 1177 ms / 1435 ms | 2869 ms / 3263 ms | 10.5 s / 10.7 s | 391 ms / 482 ms |
| item_ledger_busiest | 83.7 ms / 179 ms | 151 ms / 189 ms | 561 ms / 669 ms | 67.7 ms / 98.6 ms |
| item_ledger_busiest_export | 72.0 ms / 121 ms | - | - | - |
| gst_report_year | 1527 ms / 1933 ms | 5354 ms / 5426 ms | **timeout** (21.8 s) | 666 ms / 813 ms |
| gst_report_quarter | 1177 ms / 1307 ms | - | - | - |
| gst_working_papers_year | 1977 ms / 2208 ms | - | - | - |
| audit_page_first | 7620 ms / 7746 ms | **timeout** (17.6 s) | **timeout** (24.9 s) | 2490 ms / 2603 ms |
| audit_page_deep | 7716 ms / 7982 ms | - | - | - |
| audit_page_filtered | 8717 ms / 8917 ms | - | - | - |
| audit_export_all | **timeout** (11.6 s) | - | - | - |
| company_export_zip | **timeout** (20.2 s) | **timeout** (15.6 s) | **timeout** (15.0 s) | **timeout** (24.2 s) |

**Per-operation detail** (statements, repeats, database time, memory) for the two larger companies, as shipped. `Runs` 0 means the first call failed; `SQL statements` is the number of statements one call sends; `Longest repeated statement` is the largest number of times the same statement text ran in one call (an N+1 indicator); `DB time` is the sum of the statement times Prisma reported; `RSS delta` is the growth of the process memory (noisy).

### Detail, S50k as shipped

| Operation | First call | p50 | p95 | min | max | Runs | SQL statements | Longest repeated statement | DB time | RSS delta |
|---|---|---|---|---|---|---|---|---|---|---|
| dashboard | 27.3 s | - | - | - | - | 0 | 13 | 1x | 34.6 s | 2.1 MB |
| trial_balance_year | 12.5 s | 11.5 s | 11.8 s | 11.3 s | 11.8 s | 3 | 8 | 1x | 12.3 s | 13.3 MB |
| profit_loss_year | 5220 ms | 4951 ms | 5158 ms | 4845 ms | 5158 ms | 3 | 8 | 1x | 5204 ms | 0.8 MB |
| balance_sheet_as_on | 16.2 s | - | - | - | - | 0 | 8 | 1x | 22.8 ms | 0 MB |
| day_book_month | 1154 ms | 951 ms | 1219 ms | 910 ms | 1243 ms | 20 | 8 | 1x | 1137 ms | 20.1 MB |
| ledger_statement_busiest_year | 4555 ms | 4218 ms | 4248 ms | 4189 ms | 4248 ms | 3 | 9 | 1x | 4538 ms | 2.8 MB |
| party_statement_busiest_year | 406 ms | 256 ms | 434 ms | 247 ms | 486 ms | 20 | 9 | 1x | 399 ms | 9.1 MB |
| parties_list_with_balances | 5218 ms | 4507 ms | 4564 ms | 4502 ms | 4564 ms | 3 | 9 | 1x | 5198 ms | 2.4 MB |
| ageing_receivables | 4111 ms | 3765 ms | 4737 ms | 3712 ms | 4737 ms | 3 | 9 | 1x | 3989 ms | 0.3 MB |
| voucher_list_first | 5909 ms | 5518 ms | 5569 ms | 5290 ms | 5569 ms | 3 | 9 | 1x | 5897 ms | 0.1 MB |
| voucher_list_filtered | 805 ms | 644 ms | 724 ms | 603 ms | 817 ms | 20 | 9 | 1x | 799 ms | 0.6 MB |
| invoice_list_first | 5881 ms | 5588 ms | 5631 ms | 5525 ms | 5631 ms | 3 | 12 | 2x | 5864 ms | 8.9 MB |
| stock_summary | 3351 ms | 2869 ms | 3263 ms | 2740 ms | 3263 ms | 3 | 10 | 1x | 3337 ms | 0.1 MB |
| item_ledger_busiest | 252 ms | 151 ms | 189 ms | 139 ms | 304 ms | 20 | 8 | 1x | 243 ms | 8.4 MB |
| gst_report_year | 5879 ms | 5354 ms | 5426 ms | 5261 ms | 5426 ms | 3 | 12 | 1x | 5821 ms | 26.9 MB |
| audit_page_first | 17.6 s | - | - | - | - | 0 | 8 | 1x | 2897 ms | 0 MB |
| company_export_zip | 15.6 s | - | - | - | - | 0 | 7 | 1x | 11.3 ms | 0 MB |

### Detail, S200k as shipped

| Operation | First call | p50 | p95 | min | max | Runs | SQL statements | Longest repeated statement | DB time | RSS delta |
|---|---|---|---|---|---|---|---|---|---|---|
| dashboard | 26.1 s | - | - | - | - | 0 | 12 | 1x | 17.1 s | 0.9 MB |
| trial_balance_year | 15.0 s | - | - | - | - | 0 | 8 | 1x | 68.8 ms | 0.6 MB |
| profit_loss_year | 15.0 s | - | - | - | - | 0 | 8 | 1x | 44.9 ms | 0.2 MB |
| balance_sheet_as_on | 15.1 s | - | - | - | - | 0 | 8 | 1x | 26.6 ms | 0.3 MB |
| day_book_month | 3638 ms | 3049 ms | 3102 ms | 3039 ms | 3102 ms | 3 | 8 | 1x | 3585 ms | 20.8 MB |
| ledger_statement_busiest_year | 24.7 s | - | - | - | - | 0 | 9 | 1x | 29.3 s | 0.8 MB |
| party_statement_busiest_year | 996 ms | 775 ms | 890 ms | 752 ms | 1061 ms | 20 | 9 | 1x | 988 ms | 6.4 MB |
| parties_list_with_balances | 15.7 s | - | - | - | - | 0 | 9 | 1x | 620 ms | 0 MB |
| ageing_receivables | 14.4 s | 14.3 s | 14.5 s | 13.6 s | 14.5 s | 3 | 9 | 1x | 14.0 s | 41.2 MB |
| voucher_list_first | 19.6 s | 19.3 s | 19.3 s | 19.2 s | 19.3 s | 3 | 9 | 1x | 19.6 s | 0 MB |
| voucher_list_filtered | 1626 ms | 1178 ms | 1377 ms | 1102 ms | 1387 ms | 20 | 9 | 1x | 1594 ms | 2.2 MB |
| invoice_list_first | 18.5 s | 17.9 s | 18.4 s | 17.8 s | 18.4 s | 3 | 12 | 2x | 18.5 s | 4.1 MB |
| stock_summary | 11.3 s | 10.5 s | 10.7 s | 10.5 s | 10.7 s | 3 | 10 | 1x | 11.3 s | 0.1 MB |
| item_ledger_busiest | 731 ms | 561 ms | 669 ms | 529 ms | 894 ms | 20 | 8 | 1x | 723 ms | 8.2 MB |
| gst_report_year | 21.8 s | - | - | - | - | 0 | 11 | 1x | 23.4 s | 29.5 MB |
| audit_page_first | 24.9 s | - | - | - | - | 0 | 8 | 1x | 14.7 s | 0.3 MB |
| company_export_zip | 15.0 s | - | - | - | - | 0 | 7 | 1x | 24.4 ms | 0 MB |

## 7. Plans of the slow statements (as shipped)

For every statement over 300 ms at 50,077 lines, the plan reduced to rows visited, sequential versus index scans, buffers, spills and JIT. **Reading guide:** every one of these plans is dominated by the same thing: an index or bitmap scan that returns N rows and a function call per row (F-1); the join to `vouchers` by primary key (`loops` = number of lines) doubles it. There is no plan with a missing index that explains a multi-second time. A statement that hit the 15 s timeout is explained with a 60 s cap ("stopped by the timeout").

### trial_balance_year: 12.3 s (EXPLAIN ANALYZE execution 10.5 s, planning 3.4 ms)

```sql
SELECT lg.id::text AS "ledgerId", lg.name, lg.code, lg.group_id::text AS "groupId", lg.is_active AS "isActive", coalesce(sum(CASE WHEN v.voucher_date < $1::date
```

Rows visited 61,348; sequential scans financial_years (6); buffers hit 422,953 read 0; JIT 0.0 ms; spills none; workers 0.

- Index Scan voucher_lines using voucher_lines_company_ledger_idx: visited 50,577 (2,199 loops)
- Index Only Scan vouchers using vouchers_company_status_date_idx: visited 8,566
- Bitmap Heap Scan ledgers: visited 2,199
- Seq Scan financial_years: visited 6

### profit_loss_year: 5189 ms (EXPLAIN ANALYZE execution 4732 ms, planning 1.1 ms)

```sql
SELECT lg.id::text AS "ledgerId", lg.name, lg.code, lg.group_id::text AS "groupId", lg.is_active AS "isActive", coalesce(sum(l.debit::numeric), 0)::numeric(18,2
```

Rows visited 38,161; sequential scans none; buffers hit 228,923 read 0; JIT 0.0 ms; spills none; workers 0.

- Index Scan vouchers using vouchers_pkey: visited 19,018 (19,018 loops)
- Index Scan voucher_lines using voucher_lines_company_ledger_idx: visited 18,960 (158 loops)
- Bitmap Heap Scan ledgers: visited 156 (6 loops)
- Index Scan account_groups using account_groups_company_id_id_key: visited 27

### balance_sheet_as_on: stopped by the timeout (EXPLAIN ANALYZE execution 19.1 s, planning 1.2 ms)

```sql
SELECT lg.id::text AS "ledgerId", lg.name, lg.code, lg.group_id::text AS "groupId", lg.is_active AS "isActive", coalesce(sum(l.debit::numeric), 0)::numeric(18,2
```

Rows visited 102,859; sequential scans financial_years (6); buffers hit 821,480 read 0; JIT 0.0 ms; spills Sort: external merge 4184 kB; workers 0.

- Index Scan voucher_lines using voucher_lines_company_ledger_idx: visited 50,577 (2,199 loops)
- Index Scan vouchers using vouchers_pkey: visited 50,077 (50,077 loops)
- Bitmap Heap Scan ledgers: visited 2,199
- Seq Scan financial_years: visited 6

### day_book_month: 635 ms (EXPLAIN ANALYZE execution 544 ms, planning 0.7 ms)

```sql
WITH picked AS ( SELECT v.id, v.voucher_date, v.voucher_type, v.number, v.narration, v.is_year_end_closing FROM app.vouchers v WHERE v.company_id = app.current_
```

Rows visited 3,196; sequential scans none; buffers hit 24,410 read 0; JIT 0.0 ms; spills none; workers 0.

- Index Scan voucher_lines using voucher_lines_voucher_line_key: visited 1,452 (363 loops)
- Index Scan ledgers using ledgers_pkey: visited 1,381 (1,381 loops)
- Bitmap Heap Scan vouchers: visited 363

### day_book_month: 489 ms (EXPLAIN ANALYZE execution 317 ms, planning 0.5 ms)

```sql
SELECT count(DISTINCT v.id)::int AS "voucherCount", coalesce(sum(l.debit::numeric), 0)::numeric(18,2)::text AS debit, coalesce(sum(l.credit::numeric), 0)::numer
```

Rows visited 1,815; sequential scans none; buffers hit 11,956 read 0; JIT 0.0 ms; spills none; workers 0.

- Index Scan voucher_lines using voucher_lines_voucher_line_key: visited 1,452 (363 loops)
- Index Only Scan vouchers using vouchers_company_status_date_idx: visited 363

### ledger_statement_busiest_year: 2506 ms (EXPLAIN ANALYZE execution 2212 ms, planning 1.1 ms)

```sql
WITH yr AS ( SELECT max(fy.start_date) AS fy_start FROM app.financial_years fy WHERE fy.company_id = app.current_company_id() AND fy.start_date <= $1::date ), o
```

Rows visited 13,885; sequential scans financial_years (6); buffers hit 84,424 read 0; JIT 0.0 ms; spills none; workers 0.

- Bitmap Heap Scan voucher_lines: visited 5,313
- Index Only Scan vouchers using vouchers_company_status_date_idx: visited 4,288
- Bitmap Heap Scan vouchers: visited 4,278
- Seq Scan financial_years: visited 6
- Index Scan voucher_lines using voucher_lines_company_ledger_idx: visited 0

### ledger_statement_busiest_year: 2012 ms (EXPLAIN ANALYZE execution 1609 ms, planning 0.7 ms)

```sql
WITH yr AS ( SELECT max(fy.start_date) AS fy_start FROM app.financial_years fy WHERE fy.company_id = app.current_company_id() AND fy.start_date <= $1::date ) SE
```

Rows visited 10,632; sequential scans financial_years (6); buffers hit 69,218 read 0; JIT 0.0 ms; spills none; workers 0.

- Bitmap Heap Scan voucher_lines: visited 5,313
- Index Scan vouchers using vouchers_pkey: visited 5,313 (5,313 loops)
- Seq Scan financial_years: visited 6

### parties_list_with_balances: 4530 ms (EXPLAIN ANALYZE execution 3808 ms, planning 0.9 ms)

```sql
SELECT t.ledger_id::text AS ledger_id, abs(t.net)::numeric(18,2)::text AS amount, sign(t.net)::int AS sign FROM (SELECT vl.ledger_id, sum(vl.debit) - sum(vl.cre
```

Rows visited 21,935; sequential scans none; buffers hit 177,065 read 0; JIT 0.0 ms; spills none; workers 0.

- Index Scan voucher_lines using voucher_lines_company_ledger_idx: visited 10,000 (2,000 loops)
- Index Scan vouchers using vouchers_pkey: visited 9,935 (9,935 loops)
- Bitmap Heap Scan ledgers: visited 2,000

### parties_list_with_balances: 650 ms (EXPLAIN ANALYZE execution 401 ms, planning 0.3 ms)

```sql
SELECT id::text AS id, group_id::text AS group_id, name, code, is_active, party_kind FROM app.ledgers WHERE company_id = app.current_company_id() ORDER BY lower
```

Rows visited 2,199; sequential scans none; buffers hit 13,300 read 0; JIT 0.0 ms; spills none; workers 0.

- Bitmap Heap Scan ledgers: visited 2,199

### ageing_receivables: 2189 ms (EXPLAIN ANALYZE execution 2046 ms, planning 3.7 ms)

```sql
SELECT vl.ledger_id::text AS ledger_id, (sum(vl.debit) - sum(vl.credit))::numeric(18,2)::text AS net FROM app.voucher_lines vl JOIN app.vouchers v ON v.company_
```

Rows visited 11,856; sequential scans none; buffers hit 90,087 read 0; JIT 0.0 ms; spills none; workers 0.

- Bitmap Heap Scan voucher_lines: visited 5,928
- Index Scan vouchers using vouchers_pkey: visited 5,928 (5,928 loops)

### ageing_receivables: 1526 ms (EXPLAIN ANALYZE execution 1284 ms, planning 2.6 ms)

```sql
SELECT i.party_ledger_id::text AS party_id, v.id::text AS id, v.number, v.voucher_date::text AS date, i.due_date::text AS due_date, i.total::numeric(18,2)::text
```

Rows visited 5,920; sequential scans voucher_reversals (0); buffers hit 44,564 read 0; JIT 0.0 ms; spills none; workers 0.

- Bitmap Heap Scan invoices: visited 2,960
- Index Scan vouchers using vouchers_pkey: visited 2,960 (2,960 loops)
- Seq Scan voucher_reversals: visited 0
- Index Scan vouchers using vouchers_pkey: visited 0

### voucher_list_first: 2963 ms (EXPLAIN ANALYZE execution 2238 ms, planning 0.2 ms)

```sql
SELECT count(*)::int AS n FROM app.vouchers v WHERE v.company_id = app.current_company_id() AND ($1::text IS NULL OR v.status = $2::text) AND ($3::text IS NULL 
```

Rows visited 13,360; sequential scans none; buffers hit 80,184 read 0; JIT 0.0 ms; spills none; workers 0.

- Index Only Scan vouchers using vouchers_company_fy_type_idx: visited 13,360

### voucher_list_first: 2446 ms (EXPLAIN ANALYZE execution 2271 ms, planning 2.2 ms)

```sql
WITH picked AS ( SELECT v.id, v.voucher_type, v.status, v.number, v.voucher_date, v.created_at, v.narration, v.replaces_voucher_id, v.is_year_end_closing, coale
```

Rows visited 13,663; sequential scans voucher_reversals (0); buffers hit 83,000 read 0; JIT 0.0 ms; spills none; workers 0.

- Bitmap Heap Scan vouchers: visited 13,360
- Bitmap Heap Scan voucher_lines: visited 303 (101 loops)
- Seq Scan voucher_reversals: visited 0
- Index Scan vouchers using vouchers_pkey: visited 0
- Seq Scan voucher_reversals: visited 0
- Index Scan vouchers using vouchers_pkey: visited 0

### voucher_list_first: 475 ms (EXPLAIN ANALYZE execution 351 ms, planning 0.2 ms)

```sql
SELECT count(*)::int AS n FROM app.ledgers WHERE company_id = app.current_company_id() AND is_active
```

Rows visited 2,199; sequential scans none; buffers hit 13,300 read 0; JIT 0.0 ms; spills none; workers 0.

- Bitmap Heap Scan ledgers: visited 2,199

### voucher_list_filtered: 415 ms (EXPLAIN ANALYZE execution 365 ms, planning 0.2 ms)

```sql
SELECT count(*)::int AS n FROM app.ledgers WHERE company_id = app.current_company_id() AND is_active
```

Rows visited 2,199; sequential scans none; buffers hit 13,300 read 0; JIT 0.0 ms; spills none; workers 0.

- Bitmap Heap Scan ledgers: visited 2,199

### invoice_list_first: 2984 ms (EXPLAIN ANALYZE execution 2795 ms, planning 1.7 ms)

```sql
WITH picked AS ( SELECT v.id, i.kind, v.status, v.number, v.voucher_date, v.created_at, i.due_date, i.party_ledger_id, p.name AS party_name, i.party_reference, 
```

Rows visited 16,035; sequential scans voucher_reversals (0); buffers hit 128,438 read 0; JIT 0.0 ms; spills none; workers 0.

- Bitmap Heap Scan invoices: visited 5,345
- Index Scan vouchers using vouchers_pkey: visited 5,345 (5,345 loops)
- Index Scan ledgers using ledgers_pkey: visited 5,345 (5,345 loops)
- Seq Scan voucher_reversals: visited 0
- Index Scan vouchers using vouchers_pkey: visited 0
- Index Scan vouchers using vouchers_pkey: visited 0

### invoice_list_first: 2385 ms (EXPLAIN ANALYZE execution 1812 ms, planning 0.4 ms)

```sql
SELECT count(*)::int AS n, coalesce(sum(i.total) FILTER (WHERE v.status <> 'discarded'), 0)::numeric(18,2)::text AS matched FROM app.invoices i JOIN app.voucher
```

Rows visited 10,690; sequential scans none; buffers hit 80,327 read 0; JIT 0.0 ms; spills none; workers 0.

- Bitmap Heap Scan invoices: visited 5,345
- Index Scan vouchers using vouchers_pkey: visited 5,345 (5,345 loops)

### stock_summary: 1674 ms (EXPLAIN ANALYZE execution 1376 ms, planning 0.7 ms)

```sql
SELECT (coalesce(sum(vl.debit), 0) - coalesce(sum(vl.credit), 0))::numeric(18,2)::text AS balance FROM app.voucher_lines vl JOIN app.vouchers v ON v.company_id 
```

Rows visited 7,996; sequential scans none; buffers hit 60,800 read 0; JIT 0.0 ms; spills none; workers 0.

- Bitmap Heap Scan voucher_lines: visited 3,998
- Index Scan vouchers using vouchers_pkey: visited 3,998 (3,998 loops)

### stock_summary: 1638 ms (EXPLAIN ANALYZE execution 1230 ms, planning 0.8 ms)

```sql
SELECT i.id::text AS id, i.name, i.code, i.unit, i.is_active, sum(m.qty_in - m.qty_out)::numeric(18,3)::text AS qty, sum(m.value_in - m.value_out)::numeric(18,2
```

Rows visited 7,000; sequential scans none; buffers hit 47,667 read 0; JIT 0.0 ms; spills none; workers 0.

- Index Scan stock_movements using stock_movements_item_idx: visited 6,500 (500 loops)
- Bitmap Heap Scan items: visited 500

### gst_report_year: 3222 ms (EXPLAIN ANALYZE execution 2798 ms, planning 1.5 ms)

```sql
WITH inv AS ( SELECT v.id, v.number, v.voucher_date, i.kind, i.party_ledger_id, i.party_gstin, i.party_state, i.place_of_supply, i.company_state, i.total FROM a
```

Rows visited 16,165; sequential scans voucher_reversals (0); buffers hit 118,308 read 0; JIT 0.0 ms; spills none; workers 0.

- Bitmap Heap Scan invoices: visited 5,345
- Index Scan vouchers using vouchers_pkey: visited 5,023 (5,023 loops)
- Index Scan invoice_tax_lines using invoice_tax_lines_pkey: visited 3,272 (1,636 loops)
- Index Scan ledgers using ledgers_pkey: visited 2,525 (2,525 loops)
- Seq Scan voucher_reversals: visited 0
- Index Scan vouchers using vouchers_pkey: visited 0

### gst_report_year: 2497 ms (EXPLAIN ANALYZE execution 2310 ms, planning 0.4 ms)

```sql
SELECT vl.ledger_id::text AS ledger_id, sum(vl.debit)::numeric(18,2)::text AS debit, sum(vl.credit)::numeric(18,2)::text AS credit FROM app.voucher_lines vl JOI
```

Rows visited 13,114; sequential scans none; buffers hit 79,641 read 0; JIT 0.0 ms; spills none; workers 0.

- Bitmap Heap Scan voucher_lines: visited 8,836
- Index Only Scan vouchers using vouchers_company_status_date_idx: visited 4,278

### audit_page_first: stopped by the timeout (EXPLAIN ANALYZE execution 20.5 s, planning 2.0 ms)

```sql
SELECT a.actor_user_id::text AS id, (array_agg(a.actor_name ORDER BY a.id DESC) FILTER (WHERE a.actor_name IS NOT NULL))[1] AS snapshot, max(u.full_name) AS liv
```

Rows visited 113,560; sequential scans users (2), memberships (2); buffers hit 688,307 read 3,487; JIT 0.0 ms; spills Sort: external merge 7344 kB; workers 0.

- Bitmap Heap Scan audit_log: visited 113,556
- Seq Scan users: visited 2
- Seq Scan memberships: visited 2

### company_export_zip: stopped by the timeout (EXPLAIN ANALYZE execution 36.0 s, planning 2.0 ms)

```sql
SELECT (SELECT count(*) FROM app.account_groups WHERE company_id = app.current_company_id())::int AS groups, (SELECT count(*) FROM app.ledgers WHERE company_id 
```

Rows visited 202,562; sequential scans financial_years (6), memberships (2); buffers hit 1,217,038 read 18; JIT 0.0 ms; spills none; workers 0.

- Index Only Scan audit_log using audit_log_company_id_id_idx: visited 113,556
- Index Only Scan voucher_lines using voucher_lines_company_ledger_idx: visited 50,077
- Index Only Scan vouchers using vouchers_company_fy_type_idx: visited 13,360
- Index Only Scan invoice_lines using invoice_lines_company_ledger_idx: visited 10,661
- Index Only Scan stock_movements using stock_movements_date_idx: visited 6,328
- Index Only Scan invoices using invoices_company_party_idx: visited 5,345

### The largest company (200,070 lines) and the small-company cliff

**S200k (200,070 lines), statements over 10 s, as shipped** (each was stopped by the 15 s limit or ran longer than 10 s; `EXPLAIN` was run with a 60 s cap):

### dashboard: stopped by the timeout (EXPLAIN ANALYZE execution 49.6 s, planning 4.0 ms)

```sql
WITH RECURSIVE g AS ( SELECT id FROM app.account_groups WHERE company_id = app.current_company_id() AND lower(btrim(name)) IN ('cash-in-hand', 'bank accounts') 
```

Rows visited 266,612; sequential scans none; buffers hit 1,737,918 read 976; JIT 0.0 ms; spills none; workers 0.

- Index Scan voucher_lines using voucher_lines_voucher_line_key: visited 213,240 (53,310 loops)
- Bitmap Heap Scan vouchers: visited 53,310
- Bitmap Heap Scan account_groups: visited 27
- Bitmap Heap Scan account_groups: visited 27
- Bitmap Heap Scan ledgers: visited 8 (2 loops)

### trial_balance_year: stopped by the timeout (EXPLAIN ANALYZE execution 43.8 s, planning 3.7 ms)

```sql
SELECT lg.id::text AS "ledgerId", lg.name, lg.code, lg.group_id::text AS "groupId", lg.is_active AS "isActive", coalesce(sum(CASE WHEN v.voucher_date < $1::date
```

Rows visited 236,541; sequential scans none; buffers hit 1,627,463 read 531; JIT 0.0 ms; spills Sort: external merge 10792 kB; workers 0.

- Index Scan voucher_lines using voucher_lines_company_ledger_idx: visited 200,109 (2,199 loops)
- Index Only Scan vouchers using vouchers_company_status_date_idx: visited 34,230
- Bitmap Heap Scan ledgers: visited 2,199
- Index Scan financial_years using financial_years_no_overlap: visited 3

### profit_loss_year: stopped by the timeout (EXPLAIN ANALYZE execution 21.6 s, planning 1.3 ms)

```sql
SELECT lg.id::text AS "ledgerId", lg.name, lg.code, lg.group_id::text AS "groupId", lg.is_active AS "isActive", coalesce(sum(l.debit::numeric), 0)::numeric(18,2
```

Rows visited 151,608; sequential scans none; buffers hit 980,053 read 0; JIT 0.0 ms; spills none; workers 0.

- Index Scan vouchers using vouchers_pkey: visited 75,743 (75,743 loops)
- Index Scan voucher_lines using voucher_lines_company_ledger_idx: visited 75,682 (158 loops)
- Bitmap Heap Scan ledgers: visited 156 (6 loops)
- Bitmap Heap Scan account_groups: visited 27

### balance_sheet_as_on: stopped by the timeout (EXPLAIN ANALYZE execution 48.3 s, planning 1.2 ms)

```sql
SELECT lg.id::text AS "ledgerId", lg.name, lg.code, lg.group_id::text AS "groupId", lg.is_active AS "isActive", coalesce(sum(l.debit::numeric), 0)::numeric(18,2
```

Rows visited 255,621; sequential scans none; buffers hit 1,744,026 read 0; JIT 0.0 ms; spills none; workers 0.

- Index Scan voucher_lines using voucher_lines_company_ledger_idx: visited 200,109 (2,199 loops)
- Bitmap Heap Scan vouchers: visited 53,310
- Bitmap Heap Scan ledgers: visited 2,199
- Index Scan financial_years using financial_years_no_overlap: visited 3

### parties_list_with_balances: stopped by the timeout (EXPLAIN ANALYZE execution 15.5 s, planning 0.7 ms)

```sql
SELECT t.ledger_id::text AS ledger_id, abs(t.net)::numeric(18,2)::text AS amount, sign(t.net)::int AS sign FROM (SELECT vl.ledger_id, sum(vl.debit) - sum(vl.cre
```

Rows visited 81,443; sequential scans none; buffers hit 688,720 read 0; JIT 0.0 ms; spills none; workers 0.

- Index Scan voucher_lines using voucher_lines_company_ledger_idx: visited 40,000 (2,000 loops)
- Index Scan vouchers using vouchers_pkey: visited 39,443 (39,443 loops)
- Bitmap Heap Scan ledgers: visited 2,000

**T01 (5,013 lines, next to the larger companies), statements over 5 s, as shipped** (the small-company cliff of F-3):

### ledger_statement_busiest_year: stopped by the timeout (EXPLAIN ANALYZE execution 33.7 s, planning 1.4 ms)

```sql
WITH yr AS ( SELECT max(fy.start_date) AS fy_start FROM app.financial_years fy WHERE fy.company_id = app.current_company_id() AND fy.start_date <= $1::date ), o
```

Rows visited 254,928; sequential scans none; buffers hit 1,497,914 read 0; JIT 0.0 ms; spills none; workers 0.

- Index Scan voucher_lines using voucher_lines_company_ledger_idx: visited 86,592 (164 loops)
- Index Scan vouchers using vouchers_pkey: visited 86,592 (86,592 loops)
- Index Scan financial_years using financial_years_no_overlap: visited 80,688 (26,896 loops)
- Index Scan voucher_lines using voucher_lines_company_ledger_idx: visited 528
- Index Scan vouchers using vouchers_pkey: visited 528 (528 loops)

## 8. Why: the cost of row-level security in isolation

`SELECT count(*), sum(debit) FROM app.voucher_lines WHERE company_id = $1`, median of 5: as the local superuser (policies bypassed) against `app_runtime` with the application's context.

| Company | Rows | Policies bypassed | app_runtime as shipped | Per row | app_runtime after the rewrite | Per row |
|---|---|---|---|---|---|---|
| S10k | 10,015 | 11.9 ms | 1775 ms | 176 us | 7.4 ms | 0.15 us |
| S50k | 50,077 | 33.7 ms | 8978 ms | 179 us | 21.6 ms | -0.34 us |
| S200k | 200,070 | 39.6 ms | 35.6 s | 178 us | 101 ms | 0.28 us |

After the rewrite the per-row figure is the difference to a bypassed run measured in the same step, divided by the rows: it is a few tenths of a microsecond at most, which is within the noise of the measurement (a negative value is noise).

The what-if rewrote 25 SELECT policies: audit_log.audit_log_select_company, memberships.memberships_select_company, users.users_select_company_members, financial_years.financial_years_select_company, invitations.invitations_select_company, account_groups.account_groups_select_company, ledgers.ledgers_select_company, vouchers.vouchers_select_company, voucher_lines.voucher_lines_select_company, voucher_reversals.voucher_reversals_select_company, voucher_sequences.voucher_sequences_select_company, voucher_number_formats.voucher_number_formats_select_company, invoices.invoices_select_company, invoice_lines.invoice_lines_select_company, invoice_settings.invoice_settings_select_company, items.items_select_company, stock_settings.stock_settings_select_company, stock_positions.stock_positions_select_company, stock_movements.stock_movements_select_company, stock_adjustment_lines.stock_adjustment_lines_select_company, gst_registration.gst_registration_select_company, gst_settings.gst_settings_select_company, tax_rates.tax_rates_select_company, party_tax_details.party_tax_details_select_company, invoice_tax_lines.invoice_tax_lines_select_company.

## 9. Findings

Numbers are from the tables above (committed code, this machine). "RLS cost" means the cost of the row-level-security policies of `app_runtime`; "lines" means posted voucher lines.

**F-1. One function call per row dominates almost everything (cause of most slow plans).** Every SELECT policy of `app_runtime` on the business tables has the form `company_id = app.current_company_id() AND app.has_permission('vouchers.view')`. PostgreSQL evaluates the second term **once per row it reads**, because the function is `SECURITY DEFINER` (it is never inlined) and nothing tells the planner the answer is constant inside a statement. Each call runs the database-side HS256 token verification (`app.current_user_id()` calls `app.verified_claims()`: base64 decoding, `jsonb` parsing, two SHA-256 rounds, claims checks) and then a `memberships` and `roles` lookup. Measured in isolation (`SELECT count(*), sum(debit) FROM app.voucher_lines WHERE company_id = $1`, median of 5): 10,015 rows 11.9 ms as the superuser (policies bypassed) against **1,775 ms** as `app_runtime` (176 microseconds per row); 50,077 rows 34 ms against 8,978 ms (179 microseconds); 200,070 rows 40 ms against **35,560 ms** (178 microseconds). After the policy rewrite of recommendation 1 (scratch database): 7 ms, 22 ms and 101 ms, a factor of 240 to 415 (0.15 and 0.28 microseconds per row at 10,015 and 200,070 lines; at 50,077 lines the difference to a bypassed run is below the noise). In the plans this shows as `Filter: app.has_permission('audit.view'::text)` on the scan node and about six buffer hits per row (28,339 audit rows: 172,392 buffers, 6.4 s). A query that reads N rows through a join of `voucher_lines` and `vouchers` pays the call about 2N times; the same query as the superuser (policies bypassed) takes tens of milliseconds. **This is a property of the policy text, not of the data volume**: it is why a 5,000-line company is already slow (T01: Dashboard 4.5 s, Trial Balance 1.2 s, Balance Sheet 1.3 s) and why 11,912 audit rows are enough to make the Audit page take 2.5 s.

**F-2. Statement and transaction time limits are reached long before 200,000 lines.** As shipped, on this machine: with 5,000 lines the whole-company export already fails with the 20 s transaction timeout (24.2 s to failure); at 10,015 lines the Dashboard takes 10.7 s (p50) and the audit-log CSV export fails at 11.6 s; at 50,077 lines the Dashboard (27.3 s), the Balance Sheet (16.2 s), the Audit page (17.6 s) and the export fail; at 200,070 lines Trial Balance, Profit and Loss, Balance Sheet, parties list, GST report, the Audit page, the ledger statement of the busiest ledger and the export all fail. Extrapolating linearly from the 10,000 and 50,000-line medians (0.2 ms per line plus 1.5 s), the **Trial Balance crosses the 15 s statement timeout at about 67,000 lines (about 18,000 vouchers)**; the Dashboard (10.7 s at 10,015 lines, 27.3 s at 50,077) crosses the 20 s transaction timeout at about 30,000 lines (about 8,000 vouchers). The two limits are `app_runtime`'s `statement_timeout = 15 s` (`scripts/db/bootstrap.mjs`) and the Prisma interactive-transaction `timeout: 20_000` (`src/lib/db/context.server.ts`); a page that issues several statements is cut by the second even when no single statement reaches the first (the Dashboard's 13 statements at 50,077 lines add up to 34.6 s of database time).

**F-3. A plan "cliff" for small companies in a shared table.** The ledger statement of the busiest ledger of a 5,000-line company took **more than 15 s** (stopped by the 15 s statement timeout; 33.7 s under `EXPLAIN`) while the same statement for a 10,015-line company alone took 1.1 s. `EXPLAIN` shows why (T01, 528 lines on the ledger): the planner estimates the `voucher_lines` scan at **2 rows** (the real count is 528) because it multiplies independent selectivities of `company_id` and `ledger_id` over a table that holds 360,000 lines of 23 companies and the function filter lowers it further; with that estimate it inlines the `opening` CTE as the inner side of a nested loop and **re-runs the whole opening-balance aggregate 164 times** (each 243 ms, 1,491,130 buffer hits). A busy ledger ("Round Off", cash, a main customer) in a small company, next to larger companies, is exactly the shape of real multi-tenant data, and the plan changes with the other tenants' statistics, so this is a latent production risk that no single-company benchmark shows. See recommendation 4.

**F-4. The Dashboard repeats the same full scans and has an ordering defect.** 12 to 17 statements per view; two of them each read every posted voucher line of the company (cash and bank balances, 3.0 s; party balances, 3.1 s at 10,015 lines) and a third counts rows of five tables for the set-up checklist (1.8 s). The "recent activity" statement ends with `ORDER BY id DESC` where `id` is also the **output alias `id::text`**: PostgreSQL resolves a bare name in `ORDER BY` to the output column first, so it sorts **as text** (the audit ids are `bigint`). Consequences: (1) it cannot use the `(company_id, id DESC)` index and sorts every audit row of the company (28,354 rows in 3.7 s at 10,015 lines; 17.6 s at 50,077); (2) the rows it returns are the text-largest ids, not the newest ones, as soon as ids have different lengths (validated in section 12). This is a correctness defect as well as a performance one; the module's own comment ("newest first") shows the intent.

**F-5. The voucher list does O(all vouchers) work per page.** `getVoucherList` first runs a `count(*)` over all matching vouchers and then ranks **every** voucher of the company with a correlated `sum(debit)` sub-select per voucher (`picked` CTE, `row_number() OVER (...)`) before it cuts out 25 rows. A deep page costs as much as the first or more (10,015 lines: first page 2.9 s, last page 6.0 s; 200,070 lines: first page 19.3 s, 0.7 s from the 20 s transaction limit). Sorting by amount or searching narration text (`ILIKE '%rent%'`, no trigram index) also touch every voucher (4.8 s and 7.4 s at 10,015 lines).

**F-6. Ageing and the invoice list load every invoice of the kind.** `loadOpenInvoices` returns every posted, not-reversed invoice of the kind up to the date (paid or not; the "open" part is decided afterwards in JavaScript by the oldest-first allocation), and `getAgeing` then runs `open.filter((o) => o.party_id === ledger.id)` once per party: O(parties x invoices) (up to 2,000 parties x 11,759 sales invoices at 200,070 lines, plus the allocation per party). At 200,070 lines ageing took 14.3 s of which 14.0 s was database time, so today the JavaScript part (about 0.3 s) is hidden behind F-1; it will be the main cost once F-1 is fixed. The invoice list issues `loadNetBalances` and `loadOpenInvoices` twice per page view (the only statements repeated, 2x; no N+1 pattern was found anywhere else: the largest count of one identical statement in any operation is 2).

**F-7. The audit trail is the largest table and a full scan sits in the viewer.** The audit trigger writes **one audit row per inserted or updated row of every business table**, so a voucher line costs about **2.2 audit rows** (433,809 audit rows for 200,070 lines; 113,556 for 50,077; 28,339 for 10,015). For the 5,013-line company T01: `voucher_lines` insert 5,013, `vouchers` insert and update 2,704, `invoice_lines` 1,060, `invoice_tax_lines` 774, `stock_movements` 649, `invoices` 530, `ledgers` 719, the rest 463 (11,912 in all). `audit_log` is **701 MB of the 949 MB** database (523 MB of table and 178 MB of indexes: 74 %; 0.86 KB per audit row, about 1.9 KB per voucher line). The Audit page's "Who" filter (`loadActors`, `GROUP BY actor_user_id` over **all** the company's audit rows, `LIMIT 200` applied after the aggregation) reads the whole company log on every page view: 7.7 s at 10,015 lines, 20.5 s at 50,077 lines (plan: 113,556 rows, sort spilling to disk, 688,307 buffers).

**F-8. As shipped, the whole-company export fails at every measured size, for two reasons.** (1) `fingerprint()` issues 16 `count(*)` sub-selects over the company's tables, **twice** per export attempt (before and after the read, to detect a concurrent change; up to 3 attempts). At 50,077 lines that one statement ran for 36.0 s (202,562 index-only rows visited with a policy call per row); at 5,013 lines the whole export hit the 20 s transaction limit. (2) Even if it were fast, the caps in `src/modules/company-export/limits.ts` (`MAX_ROWS_PER_FILE = 200_000`, `MAX_BUNDLE_BYTES = 100 MiB`) refuse a company of 200,070 lines (`voucher_lines.csv`) and its 433,809 audit rows as `too_large`, by design. The whole bundle is built in memory in one request. As shipped no export completed, so no memory figure exists for it; after the policy rewrite (section 10) the process grew by 34 MB at 10,015 lines, 208 MB at 50,077 and 290 MB at 5,013 (RSS, noisy: it depends on when the garbage collector ran), so **the export's memory use is only roughly known and not measured for the largest case**.

**F-9. Positive findings.** (a) **No sequential scan over 5,000 rows** appears in any plan over 300 ms except `audit_log` at 10,015 lines (F-4, F-7); at larger sizes the planner uses an index or bitmap scan, which still reads every audit row of the company. Every `voucher_lines`, `vouchers`, `invoices` and `stock_movements` access in the plans uses an index; there is no obviously missing index for the reads that were measured, with two candidates in recommendations 3 (audit) and 6 (voucher list). (b) **Reads that touch few rows stay usable at 200,000 lines**: the busiest party's statement (775 ms at 200,070 lines), the busiest item's stock ledger (561 ms), the voucher list with a filter (1.2 s); one voucher (29 ms) and one invoice (63 ms) were measured at 10,015 lines (and at the larger sizes in the what-if tables). (c) **Posting throughput does not degrade with company size**: one writer posted 68 vouchers per second at 10,015 lines, 79 at 50,077 and 75 at 200,070 (the last while four other seeders ran), 255 to 298 lines per second; the per-company stock sequence lock (`stock_movements_seq_key`) serialises stock postings of one company, which was **not** load-tested (no concurrent writers in this baseline). (d) The tests the project already has for the database behave: nothing here weakens a policy or a trigger. (e) **Process memory** per request was small as shipped: RSS growth under 45 MB for every operation that finished, apart from the audit-log CSV export, which grew the process by 106 MB at 10,015 lines before it failed (after the rewrite: 180 MB for 28,339 rows built in memory).

**F-10. Measurement is itself affected by the load of the other builders.** The three agents work on the same machine; the per-row policy cost of the identical statement on the same data measured 278 microseconds in the first run and 176 microseconds in the second (190 and 179 on the 50,077-line company). Treat every absolute number as +/- 40 %; the ratios and the orders of magnitude are the finding.

**F-11. The checklist the brief asked for.**
- **Missing indexes:** none explains a slow plan. Two candidates were measured: `vouchers (company_id, voucher_date DESC, created_at DESC, id DESC)` for the list order (recommendation 6) and `audit_log (company_id, actor_user_id, id DESC)` for the actor list (recommendation 3); covering indexes for the balance aggregates help by about 2x after the policy rewrite and are not needed yet (recommendation 9). The planner mis-estimate of F-3 is a statistics problem, not a missing index.
- **Unbounded reads (cost grows with the company, no page or cap):** the three statements of the Dashboard that read every line or every audit row (F-4); the voucher list's `count(*)` and totals (F-5); ageing's load of every invoice of the kind and the parties list with balances (all 2,000 parties in one page; F-6); the audit "Who" list (F-7); Trial Balance, Profit and Loss, Balance Sheet and the year-end view, which aggregate every line of the company by design (an O(lines) read until a maintained balance exists, recommendation 9). **Bounded in the code, and good:** the Day Book (1,000 vouchers per page, 50,000 for the export), ledger statements (2,000 lines per page, 100,000 for the export), the audit page (cursor), the audit CSV (50,000 rows, then "too many"), the company export (200,000 rows per file, 100 MiB).
- **N+1:** none. The largest number of identical statements in any operation is 2 (the invoice list, F-6); the export's 23 statements at 50,077 lines are its chunked audit reads (paging, not N+1).
- **The 20 s transaction against 200,000 lines:** as shipped 13 of the 17 core operations fail or take over 10 s at 200,070 lines (F-2). After recommendation 1 the slowest page is the Dashboard at 1.8 s and the slowest interactive read 1.5 s (Audit page); a linear extrapolation puts the Dashboard at the 20 s limit near 2 million lines, so the limit is no longer the constraint for pages. The export is: 15.7 s at 50,077 lines (recommendation 5).

## 10. With the proposed policy rewrite (what-if, scratch database only)

The same operations after recommendation 1 was applied to the scratch database (25 `ALTER POLICY`; nothing else changed: same data, same indexes, same code).

Only operations measured in both steps. `timeout` = the first call failed (15 s statement or 20 s transaction limit).

| Operation | S10k | S50k | S200k | T01 |
|---|---|---|---|---|
| dashboard | 10.7 s -> 140 ms | **timeout** -> 348 ms | **timeout** -> 1790 ms | 4542 ms -> 95.9 ms |
| report_form_data | 589 ms -> 50.2 ms | - | - | - |
| trial_balance_year | 3484 ms -> 138 ms | 11.5 s -> 274 ms | **timeout** -> 659 ms | 1216 ms -> 62.4 ms |
| trial_balance_as_on | 3190 ms -> 164 ms | - | - | - |
| profit_loss_year | 1219 ms -> 56.8 ms | 4951 ms -> 124 ms | **timeout** -> 385 ms | 501 ms -> 46.9 ms |
| balance_sheet_as_on | 3971 ms -> 178 ms | **timeout** -> 314 ms | **timeout** -> 728 ms | 1307 ms -> 86.7 ms |
| year_end_view | 4179 ms -> 291 ms | - | - | - |
| day_book_month | 296 ms -> 33.5 ms | 951 ms -> 52.9 ms | 3049 ms -> 105 ms | 133 ms -> 37.1 ms |
| day_book_year_page | 2455 ms -> 89.0 ms | - | - | - |
| day_book_year_export | 2376 ms -> 84.2 ms | - | - | - |
| ledger_statement_busiest_year | 1056 ms -> 47.3 ms | 4218 ms -> 86.3 ms | **timeout** -> 141 ms | **timeout** -> 1292 ms |
| ledger_statement_busiest_export | 899 ms -> 51.3 ms | - | - | - |
| party_statement_busiest_year | 183 ms -> 38.2 ms | 256 ms -> 145 ms | 775 ms -> 54.2 ms | 304 ms -> 37.1 ms |
| party_view_busiest | 509 ms -> 49.8 ms | - | - | - |
| parties_list_with_balances | 4334 ms -> 59.3 ms | 4507 ms -> 98.5 ms | **timeout** -> 371 ms | 600 ms -> 38.0 ms |
| ageing_receivables | 1872 ms -> 85.7 ms | 3765 ms -> 174 ms | 14.3 s -> 548 ms | 417 ms -> 47.9 ms |
| ageing_payables | 1271 ms -> 66.1 ms | - | - | - |
| voucher_list_first | 2927 ms -> 35.1 ms | 5518 ms -> 53.1 ms | 19.3 s -> 135 ms | 656 ms -> 38.3 ms |
| voucher_list_deep | 6022 ms -> 57.6 ms | - | - | - |
| voucher_list_filtered | 892 ms -> 33.8 ms | 644 ms -> 32.8 ms | 1178 ms -> 41.4 ms | 146 ms -> 32.5 ms |
| voucher_list_search_text | 7434 ms -> 50.3 ms | - | - | - |
| voucher_list_sort_amount | 4800 ms -> 58.0 ms | - | - | - |
| voucher_form_data | 582 ms -> 38.0 ms | - | - | - |
| voucher_detail | 29.4 ms -> 27.0 ms | - | - | - |
| invoice_list_first | 1568 ms -> 57.7 ms | 5588 ms -> 99.3 ms | 17.9 s -> 264 ms | 1062 ms -> 60.1 ms |
| invoice_list_filtered_party | 98.5 ms -> 51.8 ms | - | - | - |
| invoice_list_deep | 1550 ms -> 53.4 ms | - | - | - |
| invoice_detail | 63.2 ms -> 45.9 ms | - | - | - |
| invoice_form_data_sales | 1372 ms -> 76.6 ms | - | - | - |
| items_list | 242 ms -> 32.3 ms | - | - | - |
| stock_summary | 1177 ms -> 44.1 ms | 2869 ms -> 56.0 ms | 10.5 s -> 131 ms | 391 ms -> 38.7 ms |
| item_ledger_busiest | 83.7 ms -> 28.2 ms | 151 ms -> 32.7 ms | 561 ms -> 41.3 ms | 67.7 ms -> 27.1 ms |
| item_ledger_busiest_export | 72.0 ms -> 28.2 ms | - | - | - |
| gst_report_year | 1527 ms -> 63.2 ms | 5354 ms -> 175 ms | **timeout** -> 501 ms | 666 ms -> 65.4 ms |
| gst_report_quarter | 1177 ms -> 57.1 ms | - | - | - |
| gst_working_papers_year | 1977 ms -> 75.0 ms | - | - | - |
| audit_page_first | 7620 ms -> 97.5 ms | **timeout** -> 661 ms | **timeout** -> 1502 ms | 2490 ms -> 61.4 ms |
| audit_page_deep | 7716 ms -> 99.4 ms | - | - | - |
| audit_page_filtered | 8717 ms -> 101 ms | - | - | - |
| audit_export_all | **timeout** -> 1929 ms | - | - | - |
| company_export_zip | **timeout** -> 3567 ms | **timeout** -> 15.7 s | **timeout** -> 128 ms | **timeout** -> 1583 ms |

Each cell is p50 / p95 of the whole module call (a timeout or error is shown in bold); `-` = not measured.

| Operation | S10k | S50k | S200k | T01 |
|---|---|---|---|---|
| dashboard | 140 ms / 153 ms | 348 ms / 432 ms | 1790 ms / 1849 ms | 95.9 ms / 100 ms |
| report_form_data | 50.2 ms / 79.2 ms | 37.7 ms / 57.9 ms | 36.6 ms / 52.3 ms | - |
| trial_balance_year | 138 ms / 177 ms | 274 ms / 436 ms | 659 ms / 721 ms | 62.4 ms / 92.7 ms |
| trial_balance_as_on | 164 ms / 331 ms | 299 ms / 398 ms | 724 ms / 890 ms | - |
| profit_loss_year | 56.8 ms / 74.7 ms | 124 ms / 254 ms | 385 ms / 430 ms | 46.9 ms / 95.9 ms |
| balance_sheet_as_on | 178 ms / 312 ms | 314 ms / 350 ms | 728 ms / 806 ms | 86.7 ms / 109 ms |
| year_end_view | 291 ms / 370 ms | 638 ms / 726 ms | 1051 ms / 1132 ms | - |
| day_book_month | 33.5 ms / 51.3 ms | 52.9 ms / 95.4 ms | 105 ms / 163 ms | 37.1 ms / 51.4 ms |
| day_book_year_page | 89.0 ms / 116 ms | 125 ms / 152 ms | 638 ms / 725 ms | - |
| day_book_year_export | 84.2 ms / 95.4 ms | 294 ms / 348 ms | 1446 ms / 1533 ms | - |
| ledger_statement_busiest_year | 47.3 ms / 60.4 ms | 86.3 ms / 128 ms | 141 ms / 225 ms | 1292 ms / 1395 ms |
| ledger_statement_busiest_export | 51.3 ms / 61.1 ms | 119 ms / 134 ms | 363 ms / 412 ms | - |
| party_statement_busiest_year | 38.2 ms / 89.5 ms | 145 ms / 305 ms | 54.2 ms / 92.3 ms | 37.1 ms / 51.3 ms |
| party_view_busiest | 49.8 ms / 67.1 ms | 52.4 ms / 85.0 ms | 63.9 ms / 79.4 ms | - |
| parties_list_with_balances | 59.3 ms / 84.6 ms | 98.5 ms / 141 ms | 371 ms / 474 ms | 38.0 ms / 50.1 ms |
| ageing_receivables | 85.7 ms / 124 ms | 174 ms / 219 ms | 548 ms / 675 ms | 47.9 ms / 64.7 ms |
| ageing_payables | 66.1 ms / 84.3 ms | 147 ms / 223 ms | 413 ms / 522 ms | - |
| voucher_list_first | 35.1 ms / 48.3 ms | 53.1 ms / 64.8 ms | 135 ms / 219 ms | 38.3 ms / 78.0 ms |
| voucher_list_deep | 57.6 ms / 68.1 ms | 169 ms / 208 ms | 593 ms / 654 ms | - |
| voucher_list_filtered | 33.8 ms / 77.8 ms | 32.8 ms / 58.9 ms | 41.4 ms / 61.9 ms | 32.5 ms / 56.4 ms |
| voucher_list_search_text | 50.3 ms / 70.0 ms | 78.4 ms / 91.2 ms | 220 ms / 282 ms | - |
| voucher_list_sort_amount | 58.0 ms / 74.3 ms | 160 ms / 240 ms | 562 ms / 657 ms | - |
| voucher_form_data | 38.0 ms / 48.8 ms | 39.7 ms / 61.2 ms | 36.9 ms / 53.8 ms | - |
| voucher_detail | 27.0 ms / 53.2 ms | 26.6 ms / 40.8 ms | 25.5 ms / 48.4 ms | - |
| invoice_list_first | 57.7 ms / 69.0 ms | 99.3 ms / 146 ms | 264 ms / 363 ms | 60.1 ms / 76.7 ms |
| invoice_list_filtered_party | 51.8 ms / 116 ms | 42.6 ms / 52.4 ms | 57.5 ms / 85.4 ms | - |
| invoice_list_deep | 53.4 ms / 63.0 ms | 94.3 ms / 120 ms | 254 ms / 291 ms | - |
| invoice_detail | 45.9 ms / 62.9 ms | 48.6 ms / 69.6 ms | 46.8 ms / 78.2 ms | - |
| invoice_form_data_sales | 76.6 ms / 102 ms | 79.6 ms / 95.8 ms | 73.9 ms / 121 ms | - |
| items_list | 32.3 ms / 58.3 ms | 28.5 ms / 58.9 ms | 31.3 ms / 56.8 ms | - |
| stock_summary | 44.1 ms / 71.0 ms | 56.0 ms / 74.2 ms | 131 ms / 197 ms | 38.7 ms / 49.4 ms |
| item_ledger_busiest | 28.2 ms / 58.7 ms | 32.7 ms / 73.6 ms | 41.3 ms / 54.2 ms | 27.1 ms / 57.0 ms |
| item_ledger_busiest_export | 28.2 ms / 43.0 ms | 37.9 ms / 63.4 ms | 47.9 ms / 67.1 ms | - |
| gst_report_year | 63.2 ms / 82.6 ms | 175 ms / 237 ms | 501 ms / 580 ms | 65.4 ms / 82.4 ms |
| gst_report_quarter | 57.1 ms / 80.7 ms | 84.2 ms / 138 ms | 265 ms / 330 ms | - |
| gst_working_papers_year | 75.0 ms / 101 ms | 213 ms / 256 ms | 603 ms / 760 ms | - |
| audit_page_first | 97.5 ms / 115 ms | 661 ms / 756 ms | 1502 ms / 1876 ms | 61.4 ms / 74.0 ms |
| audit_page_deep | 99.4 ms / 163 ms | 281 ms / 317 ms | 1470 ms / 1560 ms | - |
| audit_page_filtered | 101 ms / 123 ms | 529 ms / 575 ms | 1475 ms / 1516 ms | - |
| audit_export_all | 1929 ms / 2047 ms | 3950 ms / 4377 ms | 3428 ms / 3468 ms | - |
| company_export_zip | 3567 ms / 3585 ms | 15.7 s / 16.4 s | 128 ms / 199 ms | 1583 ms / 1676 ms |

**What the what-if shows.**

- **Every page that timed out as shipped answers** at 200,070 lines: Trial Balance 659 ms (as shipped: timeout, 43.8 s under `EXPLAIN`), Balance Sheet 728 ms, Profit and Loss 385 ms, parties list 371 ms, GST report 501 ms, ledger statement of the busiest ledger 141 ms, Dashboard 1.8 s. The ones that took 10 to 20 s answer in a fraction of a second: voucher list 19.3 s to 135 ms, invoice list 17.9 s to 264 ms, ageing 14.3 s to 548 ms, stock summary 10.5 s to 131 ms.
- **At 50,077 lines** every page is under 700 ms except the exports (Audit page 661 ms); at **10,015 lines** every page is under 300 ms at p50 (the exports and the Audit CSV take 2 to 4 s). The small company T01 (5,013 lines): Dashboard 4542 to 96 ms, Trial Balance 1216 to 62 ms, Audit page 2490 to 61 ms, whole-company export 24 s timeout to 1.6 s.
- **A floor remains**: a request that reads almost nothing (one voucher, the voucher form, the items list) costs 25 to 37 ms; that is the 7 or 8 statements every call issues (transaction, context, membership and permission checks) at about 3.5 ms each on this machine, and it does not grow with the data.
- **Growth with size is now roughly linear and mild**: Trial Balance 138 ms, 274 ms, 659 ms at 10,015, 50,077 and 200,070 lines (about 3 ms per 1,000 lines), against 3.5 s, 11.5 s and more than 43 s as shipped.

**What remains above 1 s at 200,070 lines after recommendation 1** (the work for recommendations 2 to 8):

| Operation | p50 | Why (from the plans and statement counts) |
|---|---|---|
| `dashboard` | 1.8 s | 17 statements: the activity statement 864 ms (the text-sorted `ORDER BY id` of F-4 reads the whole audit table), the cash-and-bank and party-balance statements 410 ms and 393 ms (each reads every line of the company); recommendations 2 and 8 |
| `year_end_view` | 1.05 s | 12 statements and 72 MB of process growth; one statement of 534 ms reads every line of the company (the per-ledger sums of Trial Balance) |
| `day_book_year_export` | 1.4 s | the whole year as one result set, built in memory (an export; the page variant `day_book_year_page` takes 638 ms) |
| `audit_page_*` | 1.5 s | the "Who" list reads the whole 816,394-row audit table with a sequential scan (66,287 buffers read, sort spilling to disk): after the rewrite the planner no longer prefers the index, so this is now the audit page's whole cost (recommendation 3) |
| `audit_export_all` | 3.4 s | reads `AUDIT_EXPORT_LIMIT + 1` = 50,001 rows, then answers "too many" (by design) |
| `company_export_zip` | 128 ms at 200,070 lines (refused by the row cap) but **15.7 s at 50,077 lines** (55 statements, 23 audit chunks, 208 MB process growth) and 1.6 s with 290 MB at 5,013 lines | recommendation 5 |

**Two things the rewrite did not fix.** (1) The small-company ledger statement (T01) is 1292 ms against 40 s as shipped: the plan cliff of F-3 is made 30 times cheaper (the function filter no longer inflates the repeated work), but the plan after the rewrite still runs the `opening` aggregate 164 times (8 ms each, estimate 4 rows against 528 real); this is a planner decision that a SQL change (`AS MATERIALIZED`) or extended statistics should remove (recommendation 4: measured in `validate-fixes` on another data set, where it removes the cliff as shipped; I did not re-measure it on T01 after the rewrite). (2) The audit actors statement got worse in plan terms: with the function call out of the per-row filter the planner now reads the audit table sequentially, because it is the cheapest way to read 53 % of 816,000 rows (recommendation 3).

**Memory.** Process growth per call (RSS delta, includes garbage not yet collected, so an upper bound for live data): under 75 MB for every page, 180 MB for the audit CSV at 10,015 lines (28,339 rows built in memory), 34 MB, 208 MB and 290 MB for the whole-company export at 10,015, 50,077 and 5,013 lines (the three are not ordered by size because the figure depends on when the garbage collector ran; the export builds every file and the ZIP in memory). On a hosting plan with a small memory limit the export is the request to size first.

### Detail, S50k with the proposed policy rewrite

| Operation | First call | p50 | p95 | min | max | Runs | SQL statements | Longest repeated statement | DB time | RSS delta |
|---|---|---|---|---|---|---|---|---|---|---|
| dashboard | 394 ms | 348 ms | 432 ms | 317 ms | 683 ms | 20 | 17 | 1x | 382 ms | 0.1 MB |
| report_form_data | 36.4 ms | 37.7 ms | 57.9 ms | 32.6 ms | 92.0 ms | 20 | 8 | 1x | 30.0 ms | 2.2 MB |
| trial_balance_year | 462 ms | 274 ms | 436 ms | 262 ms | 460 ms | 20 | 8 | 1x | 220 ms | 53.7 MB |
| trial_balance_as_on | 389 ms | 299 ms | 398 ms | 273 ms | 402 ms | 20 | 8 | 1x | 159 ms | 28.4 MB |
| profit_loss_year | 282 ms | 124 ms | 254 ms | 116 ms | 295 ms | 20 | 8 | 1x | 265 ms | 0 MB |
| balance_sheet_as_on | 540 ms | 314 ms | 350 ms | 289 ms | 513 ms | 20 | 9 | 1x | 270 ms | 9.7 MB |
| year_end_view | 796 ms | 638 ms | 726 ms | 580 ms | 746 ms | 20 | 12 | 1x | 214 ms | 65.3 MB |
| day_book_month | 91.7 ms | 52.9 ms | 95.4 ms | 48.5 ms | 102 ms | 20 | 8 | 1x | 81.1 ms | 0 MB |
| day_book_year_page | 300 ms | 125 ms | 152 ms | 113 ms | 175 ms | 20 | 8 | 1x | 281 ms | 0.1 MB |
| day_book_year_export | 481 ms | 294 ms | 348 ms | 277 ms | 490 ms | 20 | 8 | 1x | 403 ms | 4.8 MB |
| ledger_statement_busiest_year | 179 ms | 86.3 ms | 128 ms | 75.9 ms | 143 ms | 20 | 9 | 1x | 163 ms | 0.1 MB |
| ledger_statement_busiest_export | 214 ms | 119 ms | 134 ms | 106 ms | 144 ms | 20 | 9 | 1x | 189 ms | 0 MB |
| party_statement_busiest_year | 290 ms | 145 ms | 305 ms | 131 ms | 345 ms | 20 | 9 | 1x | 284 ms | 0 MB |
| party_view_busiest | 68.9 ms | 52.4 ms | 85.0 ms | 50.2 ms | 156 ms | 20 | 11 | 1x | 60.3 ms | 0 MB |
| parties_list_with_balances | 159 ms | 98.5 ms | 141 ms | 73.5 ms | 183 ms | 20 | 9 | 1x | 140 ms | 0.7 MB |
| ageing_receivables | 391 ms | 174 ms | 219 ms | 164 ms | 229 ms | 20 | 9 | 1x | 223 ms | 0 MB |
| ageing_payables | 236 ms | 147 ms | 223 ms | 121 ms | 228 ms | 20 | 9 | 1x | 137 ms | 0 MB |
| voucher_list_first | 123 ms | 53.1 ms | 64.8 ms | 49.3 ms | 98.5 ms | 20 | 9 | 1x | 117 ms | 0 MB |
| voucher_list_deep | 321 ms | 169 ms | 208 ms | 159 ms | 271 ms | 20 | 9 | 1x | 316 ms | 0 MB |
| voucher_list_filtered | 34.8 ms | 32.8 ms | 58.9 ms | 30.6 ms | 98.0 ms | 20 | 9 | 1x | 29.7 ms | 0 MB |
| voucher_list_search_text | 158 ms | 78.4 ms | 91.2 ms | 73.9 ms | 99.0 ms | 20 | 9 | 1x | 152 ms | 0 MB |
| voucher_list_sort_amount | 393 ms | 160 ms | 240 ms | 155 ms | 296 ms | 20 | 9 | 1x | 385 ms | 0 MB |
| voucher_form_data | 57.7 ms | 39.7 ms | 61.2 ms | 33.3 ms | 95.8 ms | 20 | 8 | 1x | 51.4 ms | 0 MB |
| voucher_detail | 25.2 ms | 26.6 ms | 40.8 ms | 23.4 ms | 76.6 ms | 20 | 8 | 1x | 20.5 ms | 0.1 MB |
| invoice_list_first | 178 ms | 99.3 ms | 146 ms | 89.2 ms | 153 ms | 20 | 12 | 2x | 164 ms | 0 MB |
| invoice_list_filtered_party | 61.9 ms | 42.6 ms | 52.4 ms | 40.6 ms | 110 ms | 20 | 10 | 1x | 53.1 ms | 0 MB |
| invoice_list_deep | 178 ms | 94.3 ms | 120 ms | 87.2 ms | 124 ms | 20 | 12 | 2x | 164 ms | 0 MB |
| invoice_detail | 72.7 ms | 48.6 ms | 69.6 ms | 43.3 ms | 109 ms | 20 | 12 | 1x | 65.2 ms | 0 MB |
| invoice_form_data_sales | 187 ms | 79.6 ms | 95.8 ms | 72.3 ms | 216 ms | 20 | 14 | 1x | 172 ms | 0 MB |
| items_list | 28.6 ms | 28.5 ms | 58.9 ms | 23.1 ms | 67.8 ms | 20 | 8 | 1x | 23.6 ms | 0 MB |
| stock_summary | 96.4 ms | 56.0 ms | 74.2 ms | 46.5 ms | 93.8 ms | 20 | 10 | 1x | 85.9 ms | 0 MB |
| item_ledger_busiest | 32.9 ms | 32.7 ms | 73.6 ms | 26.8 ms | 79.6 ms | 20 | 8 | 1x | 26.8 ms | 0.1 MB |
| item_ledger_busiest_export | 30.2 ms | 37.9 ms | 63.4 ms | 28.0 ms | 67.0 ms | 20 | 8 | 1x | 25.1 ms | 0 MB |
| gst_report_year | 339 ms | 175 ms | 237 ms | 163 ms | 238 ms | 20 | 12 | 1x | 290 ms | 0 MB |
| gst_report_quarter | 187 ms | 84.2 ms | 138 ms | 80.7 ms | 155 ms | 20 | 12 | 1x | 152 ms | 0.1 MB |
| gst_working_papers_year | 342 ms | 213 ms | 256 ms | 196 ms | 299 ms | 20 | 13 | 1x | 291 ms | 0 MB |
| audit_page_first | 1009 ms | 661 ms | 756 ms | 636 ms | 882 ms | 20 | 10 | 1x | 1003 ms | 0 MB |
| audit_page_deep | 423 ms | 281 ms | 317 ms | 262 ms | 400 ms | 20 | 10 | 1x | 417 ms | 0 MB |
| audit_page_filtered | 725 ms | 529 ms | 575 ms | 514 ms | 687 ms | 20 | 10 | 1x | 718 ms | 0 MB |
| audit_export_all | 4574 ms | 3950 ms | 4377 ms | 3896 ms | 4377 ms | 3 | 7 | 1x | 4376 ms | 26.4 MB |
| company_export_zip | 15.9 s | 15.7 s | 16.4 s | 15.2 s | 16.4 s | 3 | 55 | 23x | 10.5 s | 208 MB |

### Detail, S200k with the proposed policy rewrite

| Operation | First call | p50 | p95 | min | max | Runs | SQL statements | Longest repeated statement | DB time | RSS delta |
|---|---|---|---|---|---|---|---|---|---|---|
| dashboard | 1804 ms | 1790 ms | 1849 ms | 1707 ms | 2027 ms | 20 | 17 | 1x | 1794 ms | 0 MB |
| report_form_data | 33.8 ms | 36.6 ms | 52.3 ms | 31.8 ms | 107 ms | 20 | 8 | 1x | 27.9 ms | 0 MB |
| trial_balance_year | 1144 ms | 659 ms | 721 ms | 623 ms | 781 ms | 20 | 8 | 1x | 917 ms | 10 MB |
| trial_balance_as_on | 970 ms | 724 ms | 890 ms | 680 ms | 949 ms | 20 | 8 | 1x | 770 ms | 0 MB |
| profit_loss_year | 610 ms | 385 ms | 430 ms | 370 ms | 520 ms | 20 | 8 | 1x | 596 ms | 0 MB |
| balance_sheet_as_on | 900 ms | 728 ms | 806 ms | 692 ms | 1038 ms | 20 | 9 | 1x | 673 ms | 1.9 MB |
| year_end_view | 1117 ms | 1051 ms | 1132 ms | 984 ms | 1373 ms | 20 | 12 | 1x | 558 ms | 72.3 MB |
| day_book_month | 215 ms | 105 ms | 163 ms | 92.5 ms | 187 ms | 20 | 8 | 1x | 189 ms | 0 MB |
| day_book_year_page | 835 ms | 638 ms | 725 ms | 613 ms | 727 ms | 20 | 8 | 1x | 822 ms | 0 MB |
| day_book_year_export | 1680 ms | 1446 ms | 1533 ms | 1381 ms | 1626 ms | 20 | 8 | 1x | 1415 ms | 1.6 MB |
| ledger_statement_busiest_year | 230 ms | 141 ms | 225 ms | 128 ms | 382 ms | 20 | 9 | 1x | 218 ms | 0.1 MB |
| ledger_statement_busiest_export | 501 ms | 363 ms | 412 ms | 335 ms | 456 ms | 20 | 9 | 1x | 416 ms | 8.7 MB |
| party_statement_busiest_year | 122 ms | 54.2 ms | 92.3 ms | 48.6 ms | 94.8 ms | 20 | 9 | 1x | 113 ms | 0 MB |
| party_view_busiest | 190 ms | 63.9 ms | 79.4 ms | 57.8 ms | 85.7 ms | 20 | 11 | 1x | 177 ms | 0 MB |
| parties_list_with_balances | 521 ms | 371 ms | 474 ms | 359 ms | 564 ms | 20 | 9 | 1x | 502 ms | 0.1 MB |
| ageing_receivables | 797 ms | 548 ms | 675 ms | 515 ms | 744 ms | 20 | 9 | 1x | 292 ms | 0 MB |
| ageing_payables | 599 ms | 413 ms | 522 ms | 381 ms | 540 ms | 20 | 9 | 1x | 244 ms | 0 MB |
| voucher_list_first | 212 ms | 135 ms | 219 ms | 121 ms | 254 ms | 20 | 9 | 1x | 206 ms | 0 MB |
| voucher_list_deep | 743 ms | 593 ms | 654 ms | 571 ms | 726 ms | 20 | 9 | 1x | 738 ms | 0 MB |
| voucher_list_filtered | 39.3 ms | 41.4 ms | 61.9 ms | 35.8 ms | 106 ms | 20 | 9 | 1x | 34.2 ms | 0 MB |
| voucher_list_search_text | 315 ms | 220 ms | 282 ms | 199 ms | 311 ms | 20 | 9 | 1x | 310 ms | 0 MB |
| voucher_list_sort_amount | 706 ms | 562 ms | 657 ms | 538 ms | 693 ms | 20 | 9 | 1x | 701 ms | 0 MB |
| voucher_form_data | 35.3 ms | 36.9 ms | 53.8 ms | 32.4 ms | 97.3 ms | 20 | 8 | 1x | 29.9 ms | 6.3 MB |
| voucher_detail | 24.6 ms | 25.5 ms | 48.4 ms | 21.8 ms | 72.2 ms | 20 | 8 | 1x | 19.8 ms | 0 MB |
| invoice_list_first | 356 ms | 264 ms | 363 ms | 240 ms | 418 ms | 20 | 12 | 2x | 338 ms | 0.1 MB |
| invoice_list_filtered_party | 89.8 ms | 57.5 ms | 85.4 ms | 48.6 ms | 85.5 ms | 20 | 10 | 1x | 79.2 ms | 0.1 MB |
| invoice_list_deep | 426 ms | 254 ms | 291 ms | 239 ms | 299 ms | 20 | 12 | 2x | 410 ms | 0 MB |
| invoice_detail | 54.7 ms | 46.8 ms | 78.2 ms | 43.3 ms | 117 ms | 20 | 12 | 1x | 47.7 ms | 0 MB |
| invoice_form_data_sales | 232 ms | 73.9 ms | 121 ms | 68.4 ms | 201 ms | 20 | 14 | 1x | 215 ms | 0 MB |
| items_list | 26.6 ms | 31.3 ms | 56.8 ms | 24.5 ms | 67.0 ms | 20 | 8 | 1x | 21.3 ms | 0 MB |
| stock_summary | 242 ms | 131 ms | 197 ms | 124 ms | 260 ms | 20 | 10 | 1x | 234 ms | 0 MB |
| item_ledger_busiest | 91.5 ms | 41.3 ms | 54.2 ms | 37.5 ms | 104 ms | 20 | 8 | 1x | 83.3 ms | 0 MB |
| item_ledger_busiest_export | 93.8 ms | 47.9 ms | 67.1 ms | 43.3 ms | 97.9 ms | 20 | 8 | 1x | 85.0 ms | 0 MB |
| gst_report_year | 699 ms | 501 ms | 580 ms | 476 ms | 601 ms | 20 | 12 | 1x | 507 ms | 0 MB |
| gst_report_quarter | 376 ms | 265 ms | 330 ms | 247 ms | 356 ms | 20 | 12 | 1x | 327 ms | 0 MB |
| gst_working_papers_year | 752 ms | 603 ms | 760 ms | 567 ms | 806 ms | 20 | 13 | 1x | 595 ms | 0 MB |
| audit_page_first | 2368 ms | 1502 ms | 1876 ms | 1430 ms | 1884 ms | 20 | 10 | 1x | 2361 ms | 0 MB |
| audit_page_deep | 1789 ms | 1470 ms | 1560 ms | 1416 ms | 1671 ms | 20 | 10 | 1x | 1782 ms | 0 MB |
| audit_page_filtered | 1813 ms | 1475 ms | 1516 ms | 1417 ms | 1566 ms | 20 | 10 | 1x | 1806 ms | 0 MB |
| audit_export_all | 4387 ms | 3428 ms | 3468 ms | 3379 ms | 3468 ms | 3 | 7 | 1x | 4150 ms | 6.6 MB |
| company_export_zip | 287 ms | 128 ms | 199 ms | 118 ms | 215 ms | 20 | 7 | 1x | 282 ms | 0 MB |

### Detail, T01 (5,000 lines) with the proposed policy rewrite

| Operation | First call | p50 | p95 | min | max | Runs | SQL statements | Longest repeated statement | DB time | RSS delta |
|---|---|---|---|---|---|---|---|---|---|---|
| dashboard | 113 ms | 95.9 ms | 100 ms | 88.6 ms | 103 ms | 20 | 17 | 1x | 101 ms | 0 MB |
| trial_balance_year | 164 ms | 62.4 ms | 92.7 ms | 52.2 ms | 94.2 ms | 20 | 8 | 1x | 88.6 ms | 39.6 MB |
| profit_loss_year | 66.3 ms | 46.9 ms | 95.9 ms | 41.1 ms | 119 ms | 20 | 8 | 1x | 54.0 ms | 3.2 MB |
| balance_sheet_as_on | 96.1 ms | 86.7 ms | 109 ms | 76.3 ms | 135 ms | 20 | 9 | 1x | 38.0 ms | 22.8 MB |
| day_book_month | 46.8 ms | 37.1 ms | 51.4 ms | 32.2 ms | 93.3 ms | 20 | 8 | 1x | 38.3 ms | 1.6 MB |
| ledger_statement_busiest_year | 1720 ms | 1292 ms | 1395 ms | 1232 ms | 1527 ms | 20 | 9 | 1x | 1712 ms | 0.1 MB |
| party_statement_busiest_year | 57.6 ms | 37.1 ms | 51.3 ms | 33.7 ms | 102 ms | 20 | 9 | 1x | 52.0 ms | 2.4 MB |
| parties_list_with_balances | 52.3 ms | 38.0 ms | 50.1 ms | 34.2 ms | 106 ms | 20 | 9 | 1x | 38.5 ms | 11.8 MB |
| ageing_receivables | 88.2 ms | 47.9 ms | 64.7 ms | 40.8 ms | 116 ms | 20 | 9 | 1x | 56.8 ms | 15.6 MB |
| voucher_list_first | 132 ms | 38.3 ms | 78.0 ms | 30.1 ms | 109 ms | 20 | 9 | 1x | 115 ms | 0.2 MB |
| voucher_list_filtered | 36.2 ms | 32.5 ms | 56.4 ms | 28.3 ms | 79.6 ms | 20 | 9 | 1x | 30.0 ms | 1.4 MB |
| invoice_list_first | 130 ms | 60.1 ms | 76.7 ms | 53.6 ms | 83.6 ms | 20 | 12 | 2x | 113 ms | 14.4 MB |
| stock_summary | 53.6 ms | 38.7 ms | 49.4 ms | 34.7 ms | 99.7 ms | 20 | 10 | 1x | 43.4 ms | 7.7 MB |
| item_ledger_busiest | 31.5 ms | 27.1 ms | 57.0 ms | 23.9 ms | 67.9 ms | 20 | 8 | 1x | 24.3 ms | 3.5 MB |
| gst_report_year | 146 ms | 65.4 ms | 82.4 ms | 53.9 ms | 88.4 ms | 20 | 12 | 1x | 127 ms | 1 MB |
| audit_page_first | 144 ms | 61.4 ms | 74.0 ms | 56.2 ms | 74.2 ms | 20 | 10 | 1x | 136 ms | 2.2 MB |
| company_export_zip | 1938 ms | 1583 ms | 1676 ms | 1513 ms | 1782 ms | 20 | 35 | 3x | 1268 ms | 289.6 MB |

**S200k (200,070 lines) after the proposed policy rewrite, statements over 1 s** (what remains slow once recommendation 1 is in):

### audit_page_first: 2298 ms (EXPLAIN ANALYZE execution 1495 ms, planning 1.2 ms)

```sql
SELECT a.actor_user_id::text AS id, (array_agg(a.actor_name ORDER BY a.id DESC) FILTER (WHERE a.actor_name IS NOT NULL))[1] AS snapshot, max(u.full_name) AS liv
```

Rows visited 816,394; sequential scans audit_log (816,370), users (23); buffers hit 833 read 66,287; JIT 0.0 ms; spills Sort: external merge 31864 kB; workers 0.

- Seq Scan audit_log: visited 816,370
- Seq Scan users: visited 23
- Index Only Scan memberships using memberships_company_id_user_id_key: visited 1

### audit_page_deep: 1681 ms (EXPLAIN ANALYZE execution 1477 ms, planning 1.2 ms)

```sql
SELECT a.actor_user_id::text AS id, (array_agg(a.actor_name ORDER BY a.id DESC) FILTER (WHERE a.actor_name IS NOT NULL))[1] AS snapshot, max(u.full_name) AS liv
```

Rows visited 816,394; sequential scans audit_log (816,370), users (23); buffers hit 1,574 read 65,546; JIT 0.0 ms; spills Sort: external merge 31864 kB; workers 0.

- Seq Scan audit_log: visited 816,370
- Seq Scan users: visited 23
- Index Only Scan memberships using memberships_company_id_user_id_key: visited 1

### audit_page_filtered: 1730 ms (EXPLAIN ANALYZE execution 1752 ms, planning 1.1 ms)

```sql
SELECT a.actor_user_id::text AS id, (array_agg(a.actor_name ORDER BY a.id DESC) FILTER (WHERE a.actor_name IS NOT NULL))[1] AS snapshot, max(u.full_name) AS liv
```

Rows visited 816,394; sequential scans audit_log (816,370), users (23); buffers hit 2,298 read 64,822; JIT 0.0 ms; spills Sort: external merge 31864 kB; workers 0.

- Seq Scan audit_log: visited 816,370
- Seq Scan users: visited 23
- Index Only Scan memberships using memberships_company_id_user_id_key: visited 1

### audit_export_all: 4129 ms (EXPLAIN ANALYZE execution 2671 ms, planning 1.8 ms)

```sql
WITH page AS ( SELECT a.id, a.occurred_at, a.actor_user_id, a.actor_name, a.source, a.action, a.entity_type, a.entity_id, a.before, a.after, a.details, CASE WHE
```

Rows visited 122,183; sequential scans users (23); buffers hit 33,316 read 0; JIT 0.0 ms; spills Sort: external merge 32544 kB; workers 0.

- Bitmap Heap Scan vouchers: visited 53,310
- Index Scan audit_log using audit_log_pkey: visited 50,030
- Bitmap Heap Scan voucher_lines: visited 18,819 (6,273 loops)
- Seq Scan users: visited 23
- Index Only Scan memberships using memberships_company_id_user_id_key: visited 1

## 11. Recommendations

Nothing below was applied to `src` or `prisma`; the lead decides. Each item says where, the exact change, the expected effect (**measured** by the what-if of section 10 or by `scripts/perf/validate-fixes.mjs` of section 12, otherwise labelled an estimate) and what to check. **Order = what to do first.** Item 1 removes the time-outs of F-2 and is where nearly all the gain is. Items 2 to 5 are what remains after it (a correctness defect, the Audit page, a planner cliff, the export). Items 6 to 9 were measured to matter little once item 1 is in and can wait for a larger company. Item 10 is housekeeping.

### 1. Evaluate the permission once per statement, not once per row (F-1) - a new migration

**Change.** In every SELECT policy of `app_runtime` that calls `app.has_permission(...)`, wrap the call in a scalar sub-select. The function is `STABLE` and its inputs (the transaction-local session settings) cannot change inside a statement, so the meaning is identical; PostgreSQL plans `(SELECT f(...))` as an InitPlan, computed once per statement.

```sql
-- prisma/migrations/<timestamp>_policies_initplan/migration.sql   (as app_owner, like every policy migration)
DO $$
DECLARE
  p record;
  rewritten text;
  n int := 0;
BEGIN
  -- pg_policies prints the policy text with the CURRENT search_path: make sure the function name comes out as "app.has_permission"
  PERFORM set_config('search_path', '', true);
  FOR p IN
    SELECT tablename, policyname, qual
      FROM pg_policies
     WHERE schemaname = 'app' AND cmd = 'SELECT' AND 'app_runtime' = ANY (roles)
       AND regexp_replace(qual, '\(\s*SELECT app\.has_permission\(', '', 'g') LIKE '%app.has_permission(%'   -- only unwrapped calls
  LOOP
    rewritten := regexp_replace(p.qual, 'app\.has_permission\((''[^'']*''::text)\)', '(SELECT app.has_permission(\1))', 'g');
    IF rewritten <> p.qual THEN
      EXECUTE format('ALTER POLICY %I ON app.%I USING (%s)', p.policyname, p.tablename, rewritten);
      n := n + 1;
    END IF;
  END LOOP;
  IF n = 0 OR EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'app' AND cmd = 'SELECT' AND 'app_runtime' = ANY (roles)
                         AND regexp_replace(qual, '\(\s*SELECT app\.has_permission\(', '', 'g') ~ 'app\.has_permission\(') THEN
    RAISE EXCEPTION 'policy rewrite incomplete (% rewritten)', n;   -- fail the migration rather than ship a silent no-op
  END IF;
END
$$;
```

The statement list that `scripts/perf/whatif.mjs` applies to the scratch database is the same thing (it rewrote 25 policies, one per table: `audit_log`, `memberships`, `users`, `financial_years`, `invitations`, `account_groups`, `ledgers`, `vouchers`, `voucher_lines`, `voucher_reversals`, `voucher_sequences`, `voucher_number_formats`, `invoices`, `invoice_lines`, `invoice_settings`, `items`, `stock_settings`, `stock_positions`, `stock_movements`, `stock_adjustment_lines`, `gst_registration`, `gst_settings`, `tax_rates`, `party_tax_details`, `invoice_tax_lines`). A hand-written migration with one explicit `ALTER POLICY ... USING (company_id = app.current_company_id() AND (SELECT app.has_permission('vouchers.view')))` per table is more reviewable than the generator above and is what I would ship; the DO block is the compact form for review. **Every new SELECT policy from now on must use the wrapped form**: add a check to `tests/db/rls-catalog.test.ts` that fails when any `app_runtime` SELECT policy contains `has_permission(` outside a sub-select (the test pins policy names, roles and commands, not their text, so the rewrite itself does not break it; the new check is an addition. The catalog prints a wrapped call as `( SELECT app.has_permission(...) AS has_permission)`, so strip `/\(\s*SELECT app\.has_permission\(/g` before testing for a bare call). WITH CHECK and INSERT/UPDATE policies are not on the read path and need no change. Consider the same wrapping for `app.is_member(...)` where a policy calls it per row (the `users` and `memberships` policies; the tables are small).

**Expected effect (measured, what-if on the scratch database).** The isolation query: 35.6 s to 101 ms at 200,070 lines (0.3 microseconds per row instead of 178). Whole operations (section 10): at 200,070 lines Trial Balance timeout to 659 ms, Balance Sheet timeout to 728 ms, Dashboard timeout to 1.8 s, voucher list 19.3 s to 135 ms, ageing 14.3 s to 548 ms, invoice list 17.9 s to 264 ms, stock summary 10.5 s to 131 ms, GST report timeout to 501 ms; at 5,013 lines Dashboard 4542 ms to 96 ms. The 46 measured cases that took 1 s or more as shipped became 14 to 150 times faster (median 29 times; the timeouts have no ratio, and operations that were already fast, such as reading one voucher, are unchanged). The harness compares no results here because only the policy text changed; the 25 policies keep their meaning.

**Check.** `pnpm test:db` (the isolation matrix, `rls-catalog`, `roles-and-grants`, `adversarial` must stay green: nothing is weakened, and the pinned policy names, roles and commands do not change (I read `rls-catalog.test.ts` for this; `adversarial` and `migrations` also query `pg_policies` and were not read in detail)); the permission denial paths (a role without `vouchers.view` must still see zero rows: the InitPlan is evaluated per statement with the same session settings, and an expired or tampered token must still give zero rows, because `has_permission` still verifies it, once). This changes security-relevant policy text: it needs the same review as any policy change, and the SD-02 position is unchanged (the policy is still a guardrail evaluated by the database). **Checked here:** `node scripts/perf/check-policy-migration.mjs` runs the DO block above, read from this document, in its own scratch database (`khata_perf_pol`, dropped afterwards) on the repository's 18 migrations: it rewrites 25 policies, leaves no unwrapped call, refuses a second run (0 to rewrite), and produces exactly the policy text of the what-if. PostgreSQL prints a wrapped call as `( SELECT app.has_permission('vouchers.view'::text) AS has_permission)` (with a blank and an alias), so a check written for `(SELECT` fails: my first version of the completeness check did and would have failed the migration; the version above is the corrected one. **Not done here:** the project's test suite was not run against the rewrite.

### 2. Dashboard "recent activity": a correctness defect with a one-line fix (F-4)

`src/modules/dashboard/index.ts`, `loadActivity`: qualify the column so `ORDER BY` does not resolve to the text alias.

```ts
const rows = await tx.$queryRaw<{ id: string; at: string; source: string; action: string; entity_type: string }[]>`
  SELECT a.id::text AS id, to_char(a.occurred_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') AS at,
         a.source, a.action, a.entity_type
    FROM app.audit_log a
   WHERE a.company_id = app.current_company_id() AND a.entity_type <> 'voucher_lines'
   ORDER BY a.id DESC
   LIMIT ${RECENT_LIMIT}::int`;
```

**Expected effect (measured, `validate-fixes`).** As shipped the statement returned the ids **99999 and 99998 as the "newest" rows when the newest audit id was 113724** (text order); the corrected statement returns 113724 and 113723. Time on a 50,085-line company (113,709 audit rows of its own): **12.0 s as shipped -> 65 ms** with the corrected statement (the as-shipped statement reads and text-sorts every audit row of the company, with the per-row policy cost of item 1); with item 1 in place the as-shipped statement takes 210 ms and the corrected one 63 ms. The corrected plan is an index scan on the primary key `audit_log_pkey` with the company as a filter (57,252 buffer hits for 8 rows: it steps over other companies' rows), so its cost depends on how the company's newest rows sit among the other tenants' rows; `ORDER BY a.company_id DESC, a.id DESC` would let the existing `(company_id, id)` index serve it directly (an idea, not measured). Add a database test that posts enough vouchers to cross a power of ten in the audit id and asserts that the newest row comes first. (The Audit page's own list orders by the numeric `id` and is not affected.)

### 3. Audit viewer: do not read the whole log to list the people (F-7)

`src/modules/audit/index.ts`, `loadActors`: read one row per actor through an index instead of aggregating every row of the company.

```sql
CREATE INDEX audit_log_company_actor_idx ON app.audit_log (company_id, actor_user_id, id DESC) WHERE actor_user_id IS NOT NULL;

WITH RECURSIVE actors AS (
  (SELECT a.actor_user_id FROM app.audit_log a
    WHERE a.company_id = app.current_company_id() AND a.actor_user_id IS NOT NULL ORDER BY a.actor_user_id LIMIT 1)
  UNION ALL
  SELECT (SELECT a.actor_user_id FROM app.audit_log a
           WHERE a.company_id = app.current_company_id() AND a.actor_user_id > s.actor_user_id ORDER BY a.actor_user_id LIMIT 1)
    FROM actors s WHERE s.actor_user_id IS NOT NULL
)
SELECT s.actor_user_id::text AS id,
       (SELECT a.actor_name FROM app.audit_log a WHERE a.company_id = app.current_company_id()
           AND a.actor_user_id = s.actor_user_id AND a.actor_name IS NOT NULL ORDER BY a.id DESC LIMIT 1) AS snapshot,
       (SELECT u.full_name FROM app.users u WHERE u.id = s.actor_user_id) AS live
  FROM actors s WHERE s.actor_user_id IS NOT NULL
 LIMIT 200;
```

The audit table is append-only, so the index only adds write cost and size: 11.0 MB (11,001,856 bytes) for about 185,000 audit rows in the test database (about 60 bytes per row; the row count is an estimate from the audit ids), against 701 MB for the whole audit table with its indexes at 361,000 lines; weigh it with item 5b. **Expected effect (measured, `validate-fixes`, 50,085-line company plus six small ones):** as shipped **21.9 s -> 5.4 ms** (692,614 buffer hits -> 35: the shipped statement aggregates all 113,709 audit rows of the company and calls the policy for each); with item 1 in place 329 ms -> 56 ms. In the rewritten phase the new statement's lookup of the latest name per actor read 57,230 buffers (44 ms execution) where in the as-shipped phase it read 35, so the plan differs between the two phases; I did not investigate why (the lookup of the latest non-null name per actor is the likely part), and an index with `INCLUDE (actor_name)` is the first thing to try (not measured). The saving grows with the audit table: the shipped statement is linear in the company's audit rows, the new one in the number of people. After item 1 this statement is the whole cost of the Audit page at 200,070 lines (1.5 s of 1.5 s: the planner now reads all 816,394 audit rows of all companies sequentially).

### 4. Make the ledger statement robust against the planner (F-3)

`src/modules/reports/index.ts` (`getLedgerStatement`, the `opening` CTE): compute it once with `AS MATERIALIZED`, and give the planner the correlation it lacks.

```sql
), opening AS MATERIALIZED (
  SELECT coalesce(sum(l.debit::numeric - l.credit::numeric), 0) AS net ...
```
```sql
-- migration, as app_owner
CREATE STATISTICS app.voucher_lines_company_ledger_stx (ndistinct, dependencies, mcv) ON company_id, ledger_id FROM app.voucher_lines;
ANALYZE app.voucher_lines;
```

`MATERIALIZED` makes the CTE a one-time computation whatever the row estimate is; it is the change that matters and cost nothing measurable here. The statistics help the planner for any statement that filters on both columns (every report does); they are an extra object to analyse after bulk loads. Look for the same pattern (a CTE referenced once, cross-joined into a nested loop) in the other report statements before the first release: any statement whose plan flips with other tenants' data is a support incident. **Expected effect (measured, `validate-fixes`, 50,085-line company plus six small ones; the busiest ledger of one company, 530 lines, 172 rows shown, the first rows are identical):** as shipped, the statement took **34.5 s** (33.8 to 34.5 s over 3 runs; the plan re-ran the `opening` aggregate 172 times: 1,484,354 buffer hits); with `AS MATERIALIZED` **326 ms** (14,951 buffer hits), and **277 ms** with the extended statistics alone (the statement unchanged), about 100 times faster in both cases. With item 1 in place the same statement already takes 11.0 ms here, 9.3 ms with `MATERIALIZED` and 8.1 ms with the statistics: once the per-row policy cost is gone the planner's mistake is cheap in this 7-company database, so `MATERIALIZED` is protection against a plan flip, not a speed-up. In the 23-company baseline database the same kind of statement (T01) still took 1.29 s after the rewrite (F-3); I did not run the `MATERIALIZED` variant on that database, so I cannot say that it brings that figure down. Both changes are cheap, and neither changes the result.

### 5. Whole-company export and audit volume: needs decisions (F-7, F-8)

a. **Export.** (i) Read the whole bundle in one `REPEATABLE READ`, read-only transaction (Prisma: `isolationLevel: 'RepeatableRead'`, per-call `timeout`) and delete `fingerprint()`, the second fingerprint and the three-attempt retry loop: one snapshot gives the consistency the fingerprints try to detect, and removes 32 `count(*)` sub-selects (one fingerprint ran 36 s under `EXPLAIN` at 50,077 lines as shipped, and it runs twice). `TRANSACTION_OPTIONS` in `src/lib/db/context.server.ts` is a single constant (`maxWait: 5_000, timeout: 20_000`) today; the export needs its own budget, and a `SET LOCAL statement_timeout` inside the transaction. (ii) Decide the **cap semantics**: `MAX_ROWS_PER_FILE = 200_000` refuses a company of 200,070 lines by design (it did: 128 ms after the rewrite); either raise it together with streaming, or state in the product that very large companies are exported by year. (iii) Build the ZIP as a stream instead of in memory (`src/modules/company-export/zip.ts` creates every entry fully in memory; process growth 208 MB at 50,077 lines); measure the memory of the largest case after (i). (iv) Even after item 1 the export takes 15.7 s at 50,077 lines (55 statements, 23 chunked audit reads) against the 20 s limit: run large exports as a background job with a download link rather than inside a web request (the request-duration limit of the hosting plan was not checked). **Expected effect:** item 1 alone moves the export from "fails at 5,013 lines" to 1.6 s at 5,013, 3.6 s at 10,015 and 15.7 s at 50,077 lines (measured); (i) removes the two fingerprints (an estimate of their share after item 1: a few hundred milliseconds at 50,077 lines, not measured separately). The export code under test is the committed version; workstream H's uncommitted change was not measured.

b. **Audit volume.** One audit row per inserted or updated row of every table is about **2 KB per voucher line** including indexes (523 MB of table and 178 MB of indexes for 816,145 rows = 0.86 KB per audit row, 2.2 rows per line); a company of 200,000 lines a year therefore adds roughly 400 MB a year, which matters under the seven-year retention answer (D-063). Options for the owner and the CA: keep as is; audit child rows (`voucher_lines`, `invoice_lines`, `invoice_tax_lines`, `stock_movements`) inside the parent's audit row (the voucher post event) instead of one row each (about 2.7 times fewer rows in this data: 7,496 of the 11,912 audit rows of T01 are child rows: 5,013 `voucher_lines`, 1,060 `invoice_lines`, 774 `invoice_tax_lines`, 649 `stock_movements`); partition `audit_log` by month for cheap archival. None of this is a performance fix to apply without that decision: the audit trail is evidence (D-041, D-061 to D-063).

### 6. Voucher list: rank before summing, and an index for the order (F-5) - small after item 1

`src/modules/vouchers/index.ts`, `getVoucherList`: for `sort = date` and `sort = number`, cut the page out of `vouchers` first and compute the total only for the 25 rows of the page; keep the current shape for `sort = amount`.

```sql
CREATE INDEX vouchers_company_date_created_idx ON app.vouchers (company_id, voucher_date DESC, created_at DESC, id DESC);

WITH page AS (
  SELECT v.id, v.voucher_type, v.status, v.number, v.voucher_date, v.created_at, v.narration,
         v.replaces_voucher_id, v.is_year_end_closing
    FROM app.vouchers v
   WHERE v.company_id = app.current_company_id()
     AND (<the same filters as today>)
   ORDER BY v.voucher_date DESC, v.created_at DESC, v.id DESC      -- ASC variants for dir = asc
   OFFSET ${offset}::int LIMIT ${limit}::int
)
SELECT p.id::text AS id, p.voucher_type AS type, p.status, p.number, p.voucher_date::text AS date, p.narration,
       coalesce((SELECT sum(l.debit) FROM app.voucher_lines l
                  WHERE l.company_id = app.current_company_id() AND l.voucher_id = p.id
                    AND (l.line_kind IN ('normal', 'tax') OR p.voucher_type = 'stock_adjustment')), 0.00)::numeric(18,2)::text AS total
       /* , the reversal and replacement joins exactly as today, on the page rows only */
  FROM page p
 ORDER BY p.voucher_date DESC, p.created_at DESC, p.id DESC;
```

For `sort = amount` the total of every voucher is the sort key: accept it after item 1 (562 ms at 200,070 lines) or store the total on the voucher when it is posted (a column written by the definer functions: a decision for the lead, it touches the posting functions). `OFFSET` is linear in the offset; if lists of thousands of pages matter, switch to keyset paging (`WHERE (voucher_date, created_at, id) < ($d, $c, $i)`). **Expected effect (measured, `validate-fixes`, 50,085-line company; the "after" includes the index `vouchers_company_date_created_idx`, 1.4 MB):** first page of 25 in the default sort **2592 ms -> 28 ms** as shipped (81,452 -> 794 buffer hits) and 34.1 ms -> 4.7 ms with item 1; page 40 (offset 975) **3221 ms -> 203 ms** as shipped and 43.3 ms -> 4.9 ms with item 1 (it reads 1,000 `vouchers` rows through the index and sums the lines of the 25 it shows); the returned rows are the same. With item 1 in place the whole first page costs 135 ms at 200,070 lines, so this is a "when the list matters" item, not a time-out fix.

### 7. Ageing, invoice list and payment status: group once, load less (F-6)

`src/modules/invoices/index.ts`, `getAgeing` (line 1317) and `paymentStatuses` (line 228): replace the per-party `open.filter(...)` by a map built once.

```ts
const openByParty = new Map<string, OpenInvoiceRow[]>();
for (const o of open) {
  const list = openByParty.get(o.party_id);
  if (list) list.push(o);
  else openByParty.set(o.party_id, [o]);
}
// ...inside the loop: (openByParty.get(ledger.id) ?? []).map(...)
```

The invoice list's two statements (`loadNetBalances`, `loadOpenInvoices`) run twice per page view: compute them once and reuse the result (they depend only on the page's parties). The larger change (load only the newest invoices whose cumulative total covers the party's balance, with a window function) must give exactly the result of `allocateOldestFirst` (AC-12, CA-validated); do it only if the case is still slow after item 1 (ageing: 548 ms at 200,070 lines with 11,759 invoices), and only with the existing model tests as the oracle. **Expected effect:** removes an O(parties x invoices) loop that costs about 0.3 s at 200,070 lines (estimate: wall time minus database time as shipped); the database part is item 1.

### 8. Dashboard: one pass over the lines, and cheap set-up counts (F-4) - after items 1 and 2

After items 1 and 2 the Dashboard's 1.8 s at 200,070 lines is 864 ms for the activity statement (item 2 removes most of it, measured at 63 to 65 ms on a 50,085-line company in `validate-fixes`, not at 200,070 lines) and two statements of about 400 ms that each aggregate every posted line (cash and bank balances, party balances). Run one `net` per ledger (`SELECT vl.ledger_id, sum(vl.debit) - sum(vl.credit) AS net FROM app.voucher_lines vl JOIN app.vouchers v ON v.company_id = vl.company_id AND v.id = vl.voucher_id WHERE vl.company_id = app.current_company_id() AND v.status = 'posted' GROUP BY vl.ledger_id`) and derive both lists in TypeScript with the `Money` module (never JavaScript arithmetic on amounts). Replace the set-up checklist's `count(*)` of five tables by `EXISTS (SELECT 1 ... LIMIT 1)` (it only needs "is there at least one"). **Expected effect (estimate from the plans, not measured at 200,070 lines):** item 2 alone takes the Dashboard from 1.8 s to about 1.0 s (the activity statement 864 ms to the 65 ms measured at 50,085 lines); this item then saves about 0.4 s of the rest, leaving about 0.6 s.

### 9. Covering indexes for the balance aggregates - measured as modest

```sql
CREATE INDEX voucher_lines_company_voucher_cover_idx ON app.voucher_lines (company_id, voucher_id) INCLUDE (ledger_id, debit, credit);
CREATE INDEX vouchers_company_posted_cover_idx ON app.vouchers (company_id, id) INCLUDE (voucher_date) WHERE status = 'posted';
```

**Expected effect (measured, `validate-fixes`, 50,085-line company):** as shipped the covering indexes barely help, because the per-row policy call dominates: Trial Balance sums 13.4 s -> 8.2 s, party and ledger balances 12.4 s -> 12.9 s (no gain). With item 1 in place they roughly halve both: Trial Balance sums 134 ms -> 62 ms and party balances 105 ms -> 48 ms (about 2.2 times; both reads become index-only, buffer hits 1,486 -> 738 and 1,884 -> 720). Index sizes in the 80,000-line test database (the 50,085-line company plus six of 5,000): 6.86 MB (`voucher_lines_company_voucher_cover_idx`) and 1.29 MB (`vouchers_company_posted_cover_idx`); the existing indexes of `voucher_lines` and `vouchers` are 64 MB and 38 MB in the 361,000-line database. They make the aggregates index-only, but with item 1 in place Trial Balance is already 659 ms at 200,070 lines, so I would not add these indexes yet (their write cost, an extra 8 MB per 80,000 lines and one more index entry per posted line, was not measured). Beyond that, the structural answer is a maintained per-ledger, per-month balance table written by the posting functions (the books are append-only, so it never needs a recompute except for a reversal). That changes the posting functions and the reporting source of truth (INV-02, INV-09): an architecture decision (`D-xxx`) and a CA review, not a tuning step.

### 10. Limits, monitoring and a regression guard

- **Do not raise the 15 s and 20 s limits to make pages pass**: they protect the connection pool and the single database; fix the queries (item 1), then keep the limits.
- Turn on `pg_stat_statements` and `auto_explain` (`log_min_duration = 2s`) on the hosted database (not verified here whether the chosen plan allows it) and log, from `withTenant`, a structured line per request with its duration and statement count, so a regression is seen before a user reports it.
- Add the policy check of item 1 to `tests/db/rls-catalog.test.ts`. Run `node scripts/perf/run.mjs --smoke` (a few minutes) before each release and the full baseline when a migration touches a policy, an index or a reporting query.
- Not covered here and worth a separate run: concurrency (several users on one company, and the per-company stock lock), the connection pooler, and the hosted instance size.

## 12. Expected effect of the other recommendations (measured by `validate-fixes`)

`node scripts/perf/validate-fixes.mjs` builds its own scratch database (`khata_perf_fix`, dropped at the end) and runs every case twice: with the policies as shipped, and after the policy rewrite of recommendation 1, so that the effect of each fix is visible on its own and on top of item 1. Every case drops its own indexes and statistics before and after it runs, so no case sees another's leftovers.

One company of 50,085 voucher lines next to 6 small ones, its own scratch database. Median of 5 runs (3 when the first took over 3 s) as `app_runtime` with the application's context; "before" is the application's statement as committed, "after" the proposed statement and/or index. Rows: what each returned; "same first rows" compares the first two rows of both.

### policies as shipped

| Case | Before | After | Rows before / after | Same first rows | Plan after (scans) |
|---|---|---|---|---|---|
| Dashboard recent activity: ORDER BY resolves to the text alias `id` | 12.0 s | 65.1 ms | 8 / 8 | **no** | Index Scan audit_log via audit_log_pkey: 8 x loops 1 |
| Ledger statement of a small company's busiest ledger, next to larger companies in the same tables: the 'opening' CTE read once (MATERIALIZED) | 34.5 s | 326 ms | 172 / 172 | yes | Index Scan voucher_lines via voucher_lines_company_ledger_idx: 530 x loops 1; Index Scan vouchers via vouchers_pkey: 0 x loops 530; Seq Scan financial_years: 2 x loops 173; Index Scan voucher_lines via voucher_lines_company_ledger_idx: 530 x loops 1 |
| The same statement as shipped, with multi-column statistics on voucher_lines (company_id, ledger_id) so that the planner knows a hot ledger is hot | 34.8 s | 277 ms | 172 / 172 | yes | Seq Scan financial_years: 2 x loops 1; Index Only Scan vouchers via vouchers_company_status_date_idx: 431 x loops 1; Index Scan voucher_lines via voucher_lines_company_ledger_idx: 0 x loops 0; Bitmap Heap Scan voucher_lines: 530 x loops 1 |
| Audit viewer, the 'Who' list: loose index scan over (company, actor) instead of reading every audit row | 21.9 s | 5.4 ms | 1 / 1 | yes | Index Only Scan audit_log via audit_log_company_actor_idx: 1 x loops 1; WorkTable Scan : 0 x loops 2; Index Only Scan audit_log via audit_log_company_actor_idx: 0 x loops 1; CTE Scan : 1 x loops 1 |
| Voucher list, first page of 25, default sort: totals only for the page, ordered index | 2592 ms | 28.0 ms | 25 / 25 | yes | Subquery Scan : 25 x loops 1; Index Scan vouchers via vouchers_company_date_created_idx: 25 x loops 1; Bitmap Heap Scan voucher_lines: 4 x loops 25; Bitmap Index Scan  via voucher_lines_voucher_line_key: 4 x loops 25 |
| Voucher list, page 40 (offset 975) | 3221 ms | 203 ms | 25 / 25 | yes | Subquery Scan : 25 x loops 1; Index Scan vouchers via vouchers_company_date_created_idx: 1000 x loops 1; Bitmap Heap Scan voucher_lines: 3 x loops 25; Bitmap Index Scan  via voucher_lines_voucher_line_key: 3 x loops 25 |
| Trial Balance per-ledger sums: covering indexes (index-only reads of the lines and of the voucher date and status) | 13.4 s | 8200 ms | 1,941 / 1,941 | yes | Seq Scan financial_years: 2 x loops 1; Index Only Scan vouchers via vouchers_company_status_date_idx: 8566 x loops 1; Index Only Scan voucher_lines via voucher_lines_company_voucher_cover_idx: 4 x loops 8566; Bitmap Heap Scan ledgers: 2199 x loops 1 |
| Party and ledger balances (dashboard, parties list): the same covering indexes | 12.4 s | 12.9 s | 1,914 / 1,914 | yes | Bitmap Heap Scan ledgers: 2000 x loops 1; Bitmap Index Scan  via ledgers_company_party_idx: 2000 x loops 1; Index Only Scan vouchers via vouchers_company_posted_cover_idx: 13410 x loops 1; Index Only Scan voucher_lines via voucher_lines_company_voucher_cover_idx: 4 x loops 13410 |

### policies rewritten (what-if)

| Case | Before | After | Rows before / after | Same first rows | Plan after (scans) |
|---|---|---|---|---|---|
| Dashboard recent activity: ORDER BY resolves to the text alias `id` | 210 ms | 63.4 ms | 8 / 8 | **no** | Index Scan audit_log via audit_log_pkey: 8 x loops 1 |
| Ledger statement of a small company's busiest ledger, next to larger companies in the same tables: the 'opening' CTE read once (MATERIALIZED) | 11.0 ms | 9.3 ms | 172 / 172 | yes | Seq Scan financial_years: 2 x loops 1; Index Scan voucher_lines via voucher_lines_company_ledger_idx: 530 x loops 1; Index Only Scan vouchers via vouchers_company_status_date_idx: 431 x loops 1; CTE Scan : 1 x loops 1 |
| The same statement as shipped, with multi-column statistics on voucher_lines (company_id, ledger_id) so that the planner knows a hot ledger is hot | 11.0 ms | 8.1 ms | 172 / 172 | yes | Seq Scan financial_years: 2 x loops 1; Index Only Scan vouchers via vouchers_company_status_date_idx: 431 x loops 1; Index Scan voucher_lines via voucher_lines_company_ledger_idx: 0 x loops 0; Bitmap Heap Scan voucher_lines: 530 x loops 1 |
| Audit viewer, the 'Who' list: loose index scan over (company, actor) instead of reading every audit row | 329 ms | 56.1 ms | 1 / 1 | yes | Index Only Scan audit_log via audit_log_company_actor_idx: 1 x loops 1; WorkTable Scan : 0 x loops 2; Index Only Scan audit_log via audit_log_company_actor_idx: 0 x loops 1; CTE Scan : 1 x loops 1 |
| Voucher list, first page of 25, default sort: totals only for the page, ordered index | 34.1 ms | 4.7 ms | 25 / 25 | yes | Subquery Scan : 25 x loops 1; Index Scan vouchers via vouchers_company_date_created_idx: 25 x loops 1; Bitmap Heap Scan voucher_lines: 4 x loops 25; Bitmap Index Scan  via voucher_lines_voucher_line_key: 4 x loops 25 |
| Voucher list, page 40 (offset 975) | 43.3 ms | 4.9 ms | 25 / 25 | yes | Subquery Scan : 25 x loops 1; Index Scan vouchers via vouchers_company_date_created_idx: 1000 x loops 1; Bitmap Heap Scan voucher_lines: 3 x loops 25; Bitmap Index Scan  via voucher_lines_voucher_line_key: 3 x loops 25 |
| Trial Balance per-ledger sums: covering indexes (index-only reads of the lines and of the voucher date and status) | 134 ms | 61.8 ms | 1,941 / 1,941 | yes | Seq Scan financial_years: 2 x loops 1; Index Only Scan voucher_lines via voucher_lines_company_voucher_cover_idx: 50084 x loops 1; Index Only Scan vouchers via vouchers_company_posted_cover_idx: 8566 x loops 1; Bitmap Heap Scan ledgers: 2199 x loops 1 |
| Party and ledger balances (dashboard, parties list): the same covering indexes | 105 ms | 47.6 ms | 1,914 / 1,914 | yes | Index Only Scan voucher_lines via voucher_lines_company_voucher_cover_idx: 50085 x loops 1; Index Only Scan vouchers via vouchers_company_posted_cover_idx: 13410 x loops 1; Bitmap Heap Scan ledgers: 2000 x loops 1; Bitmap Index Scan  via ledgers_company_party_idx: 2000 x loops 1 |

**Reading the table** (medians of 5 runs, 3 when the first took over 3 s; "Plan after" lists the leading scans with rows x loops):

- **Most of what the policies cost shows in the "as shipped" half.** With the per-row policy call in place, indexes alone do almost nothing: the covering indexes take Trial Balance sums from 13.4 s to 8.2 s and leave the party and ledger balances at 12.4 s -> 12.9 s. After the rewrite of recommendation 1 the same indexes give about 2.2 times (134 -> 62 ms and 105 -> 48 ms). Order matters: ship recommendation 1 first, then decide on indexes.
- **The statement rewrites do help as shipped, because they read fewer rows**: Dashboard activity 12.0 s -> 65 ms, audit "Who" list 21.9 s -> 5.4 ms, voucher list first page 2592 -> 28 ms, page 40 3221 -> 203 ms, ledger statement 34.5 s -> 326 ms (`MATERIALIZED`) or 277 ms (statistics). On top of recommendation 1 they are worth 3 to 9 times on small figures (63 vs 210 ms, 56 vs 329 ms, 4.7 vs 34.1 ms, 4.9 vs 43.3 ms) and only 1.2 to 1.4 times for the ledger statement (9.3 and 8.1 ms vs 11.0 ms), where the benefit is robustness, not speed.
- **"Same first rows: no" for the Dashboard activity is the point of that case**: the shipped statement returned the ids 99999 and 99998 as the newest, the fixed one 113724 and 113723 (recommendation 2). Every other case returns the same first rows and the same number of rows before and after.
- **What this table does not show**: the sizes are one 50,085-line company next to six small ones, not 200,070 lines; each case was measured at this one size; write cost of the new indexes was not measured (posting throughput with and without them was not compared); the effect of recommendation 1 on the isolation, adversarial and role tests was not run.

## 13. Measurement limits (what this baseline does not show)

- **Local Docker on one Windows laptop** (Ryzen 5 3550H, 8 logical CPUs, 21.9 GB RAM, Docker Desktop, PostgreSQL 17.12 with `shared_buffers` 160 MB, `work_mem` 4 MB, `random_page_cost` 4, JIT on). **Hosted Supabase was not measured**: different CPU, storage, `shared_buffers`, network round-trips (this baseline has none), a connection pooler, and possibly different JIT and parallelism settings. The per-row policy cost is CPU-bound, so its order of magnitude should carry over; every absolute figure should not.
- **One user at a time.** No concurrency, no lock contention (in particular the per-company stock sequence lock and the voucher number sequence were not exercised by parallel writers), no pooler, no sustained load. Posting throughput is a single writer.
- **Warm caches, partly cold buffers.** The operating-system cache was warm from seeding; PostgreSQL's 160 MB of shared buffers could not hold the 949 MB database, so the 200,000-line runs include some reads (buffers "read" columns) served from the OS cache. A true cold start would need a restart of the shared PostgreSQL container, which this tool must not do.
- **Other builders' load.** Two other workstreams used the same machine and the same Docker daemon while this ran; their load is in the numbers (the per-row policy cost of one identical statement on identical data was 278 microseconds in the first run and 176 in the second, 58 % apart). Absolute figures are +/- 40 %. The 20 repetitions per fast operation and the 3 repetitions per slow one (a time budget per operation) give p50 and p95 that describe this run, not a distribution over days.
- **The web layer is not measured**: no Next.js rendering, no React Server Component streaming, no network, no browser, no CSV streaming to a client. A page's time is the module call plus these.
- **Code under test is the committed `HEAD` (`52441dd`)**; the other builders' uncommitted work (the export change, the quotations and orders migration) is not measured. The generated Prisma client is from the working tree.
- **Data is synthetic**: a skewed but regular generator (6 voucher types, 3 financial years, 200 ledgers and 2,000 parties for the large companies, a regular GST registration with tax lines on most invoices). Real data has other shapes (a few ledgers with hundreds of thousands of lines, years of history, many drafts and discarded vouchers, attachments). The one shape that matters most here, a hot ledger, is in the data (the "Round Off" ledger carries 10 % of all lines).
- **Statement counts are from the application's own queries** (Prisma query events). Statements run by the database's functions inside a call (posting, numbering) are not separately timed.
- **The what-if and `validate-fixes` measure ideas on scratch databases.** They show what the proposed change does to the measured statements; they are not tests of the change (the isolation, adversarial and role tests were not run against it). `check-policy-migration.mjs` checks only that the DO block of recommendation 1 does what the document says.
- **The maintenance database `postgres` was used only to create and drop the scratch databases** (`khata_perf`, `khata_perf_fix`, `khata_perf_pol`); the cluster-level roles `app_owner`, `app_runtime`, `app_definer` are shared with the development stack, and `scripts/db/bootstrap.mjs` re-applies their (unchanged) passwords and settings idempotently when it prepares a scratch database. No table of the development database `khata` was opened.

## 14. After the fixes (workstream L, 2026-12-09)

> **What this section is.** What was built from section 11, what was measured afterwards, what was skipped and why, and what is left for the lead. Code under test for the "after" figures: the working tree on 2026-12-09 (HEAD `119c5b9` plus the changes listed here, nothing committed by this workstream). Everything was measured in scratch databases that the tool creates and drops; the shared development database was never used for measurement. Absolute figures are +/- 40 % (shared laptop); the ratios and orders of magnitude are the findings.

### 14.1 What was built

| Recommendation | Built | Where |
|---|---|---|
| 1. Permission once per statement | **Yes.** 28 `ALTER POLICY` (the 25 of section 8 plus the three business-document tables added since), derived from `pg_policies`; the migration refuses to run unless the policies that call `has_permission()` are exactly the 28 reviewed ones and fails if any plain call is left | migration `20261206000000_performance_policies_and_indexes`, section 1 |
| 2. Dashboard "recent activity" order | **Yes** (`ORDER BY a.id`, company filtered explicitly) | `src/modules/dashboard/index.ts` |
| 3. Audit "Who" list | **Yes**: loose index scan and the index `audit_log_company_actor_idx (company_id, actor_user_id, id DESC) INCLUDE (actor_name) WHERE actor_user_id IS NOT NULL` (the `INCLUDE` was measured: 46 ms without it, 5.6 ms with it, see 14.3) | `src/modules/audit/index.ts`, migration section 2 |
| 4. Ledger statement planner robustness | **Yes**: `opening AS MATERIALIZED` and `CREATE STATISTICS voucher_lines_company_ledger_stx (ndistinct, dependencies, mcv) ON company_id, ledger_id` + `ANALYZE` | `src/modules/reports/index.ts`, migration section 3 |
| 7. Ageing and payment status: group once | **Yes, the grouping only** (a `Map` built once instead of `open.filter(...)` per party); the invoice list's double load and the window-function allocation were not touched | `src/modules/invoices/index.ts` |
| 10. Regression guard | **Yes** (below) | `tests/db/performance-policies.test.ts` |

**Not built, and why.**
- **5. Export snapshot, caps, audit volume**: needs owner decisions (the row cap, background jobs, whether child rows keep one audit row each); the 15 s and 20 s limits and the company-export code were not touched.
- **6. Voucher list rank-before-sum and `vouchers_company_date_created_idx`**: skipped. After recommendation 1 the first page costs 30 to 60 ms at every measured size (section 10), the measured gain of the fix on top of it is about 30 ms (34 -> 4.7 ms at 50,085 lines), it needs a second statement shape per sort and direction (the shipped statement is one statement for eight sort and direction combinations) and one more index on the largest business table whose write cost was never measured.
- **7 (rest)**, **8. Dashboard single pass**: skipped. Not measured (section 11 labels both estimates), and item 8 moves money arithmetic into TypeScript.
- **9. Covering indexes**: skipped; section 11 itself says not to add them yet (2.2 times on 62 ms).
- **Not pure `has_permission(...)` calls, left alone and listed**: `app.is_member(company_id)` takes the row's company and cannot be hoisted (`company_policies_select_company`, `roles_select_scoped`, and the second term of `memberships_select_company` and `users_select_company_members`: tables with a handful of rows per company); `app.current_user_id()` in `memberships_select_own`, `users_select_self`, `companies_select_member` (indexed lookups of the user's own rows). The migration lists them in its header.

### 14.2 Measured: before and after (smoke run, 1,571 to 6,034 lines)

`node scripts/perf/run.mjs --smoke` is the tool's own quick check: three companies of 1,571, 3,024 and 6,034 voucher lines (the headers `S10k`, `S50k` and `S200k` are only the tool's names), three small ones of about 600, three timed runs. **Before** = the committed code `119c5b9` with the policies as shipped, followed in the same run by the what-if of section 10 (the 28 policies rewritten by script); **after** = the working tree with the real migration applied by `prisma migrate deploy` (20 migrations) and the statement changes, same data shapes. p50 of the whole module call, **as shipped -> what-if (policies only) -> after**; `timeout` = failed at the 15 s or 20 s limit. The 17 core operations only (the run also measured 23 others on the smallest company; not reproduced here):

| Operation | 1,571 lines | 3,024 lines | 6,034 lines | a small company (about 600) |
|---|---|---|---|---|
| dashboard | 2.0 s -> 75.4 ms -> 93.9 ms | 2.8 s -> 94.7 ms -> 83.9 ms | 5.4 s -> 125 ms -> 100 ms | 997 ms -> 77.0 ms -> 79.8 ms |
| trial_balance_year | 421 ms -> 39.1 ms -> 72.9 ms | 541 ms -> 41.9 ms -> 47.3 ms | 1.4 s -> 57.9 ms -> 63.4 ms | 243 ms -> 34.8 ms -> 33.7 ms |
| profit_loss_year | 165 ms -> 28.5 ms -> 32.8 ms | 296 ms -> 31.7 ms -> 34.6 ms | 595 ms -> 63.0 ms -> 46.6 ms | 116 ms -> 29.9 ms -> 29.6 ms |
| balance_sheet_as_on | 475 ms -> 62.0 ms -> 68.0 ms | 1.2 s -> 59.5 ms -> 71.0 ms | 2.5 s -> 67.3 ms -> 66.4 ms | 370 ms -> 44.3 ms -> 54.9 ms |
| day_book_month | 51.5 ms -> 25.4 ms -> 30.2 ms | 80.7 ms -> 28.4 ms -> 34.4 ms | 150 ms -> 26.5 ms -> 27.8 ms | 37.5 ms -> 27.0 ms -> 29.3 ms |
| ledger_statement_busiest_year | 142 ms -> 33.4 ms -> 40.8 ms | 357 ms -> 32.7 ms -> 36.1 ms | 794 ms -> 35.5 ms -> 41.3 ms | 537 ms -> 33.4 ms -> 33.0 ms |
| party_statement_busiest_year | 73.0 ms -> 31.3 ms -> 41.8 ms | 231 ms -> 32.6 ms -> 34.7 ms | 469 ms -> 39.3 ms -> 34.4 ms | 100 ms -> 31.8 ms -> 32.4 ms |
| parties_list_with_balances | 256 ms -> 33.0 ms -> 37.5 ms | 340 ms -> 35.3 ms -> 38.8 ms | 631 ms -> 41.3 ms -> 44.6 ms | 295 ms -> 33.2 ms -> 34.1 ms |
| ageing_receivables | 153 ms -> 33.6 ms -> 35.8 ms | 251 ms -> 36.6 ms -> 57.8 ms | 428 ms -> 41.0 ms -> 44.7 ms | 105 ms -> 40.5 ms -> 33.3 ms |
| voucher_list_first | 296 ms -> 30.2 ms -> 34.1 ms | 434 ms -> 30.4 ms -> 33.4 ms | 726 ms -> 59.4 ms -> 33.3 ms | 216 ms -> 30.8 ms -> 31.0 ms |
| voucher_list_filtered | 99.9 ms -> 29.4 ms -> 29.7 ms | 105 ms -> 30.9 ms -> 29.1 ms | 122 ms -> 27.6 ms -> 29.4 ms | 83.2 ms -> 28.9 ms -> 29.5 ms |
| invoice_list_first | 261 ms -> 66.6 ms -> 59.2 ms | 712 ms -> 64.3 ms -> 59.2 ms | 994 ms -> 68.3 ms -> 61.8 ms | 201 ms -> 50.5 ms -> 51.0 ms |
| stock_summary | 136 ms -> 39.0 ms -> 31.8 ms | 265 ms -> 31.4 ms -> 33.8 ms | 359 ms -> 34.1 ms -> 35.5 ms | 96.9 ms -> 42.5 ms -> 32.1 ms |
| item_ledger_busiest | 31.6 ms -> 22.8 ms -> 23.0 ms | 47.3 ms -> 25.0 ms -> 28.1 ms | 86.2 ms -> 24.1 ms -> 25.2 ms | 33.0 ms -> 27.3 ms -> 29.1 ms |
| gst_report_year | 191 ms -> 45.5 ms -> 42.9 ms | 326 ms -> 48.2 ms -> 48.9 ms | 688 ms -> 66.8 ms -> 55.3 ms | 120 ms -> 45.1 ms -> 42.2 ms |
| audit_page_first | 859 ms -> 68.0 ms -> 39.0 ms | 1.5 s -> 70.9 ms -> 37.4 ms | 2.9 s -> 82.0 ms -> 47.5 ms | 497 ms -> 51.0 ms -> 47.5 ms |
| company_export_zip | 7.0 s -> 818 ms -> 692 ms | 13.2 s -> 1.1 s -> 1.2 s | **timeout** -> 1.9 s -> 2.0 s | 4.1 s -> 562 ms -> 500 ms |

Over the 56 operation and size combinations that took 100 ms or more as shipped, the speed-up from as shipped to after is **2.9 to 61.5 times (median 8.8)**; the whole-company export that timed out at 6,034 lines now finishes in 2.0 s.

**What the smoke run shows:** that the migration, applied the way the repository applies migrations, gives the speed-up the what-if promised (the "after" column is within the noise of the what-if column nearly everywhere; the Audit page is the intended exception, where the new index and statement take it from 68-82 ms to 37-48 ms; three cells went the other way by 20 to 34 ms: Dashboard 1,571 lines 75 -> 94 ms, Trial Balance 1,571 lines 39 -> 73 ms, ageing 3,024 lines 37 -> 58 ms, and one went the right way by 26 ms: voucher list 6,034 lines 59 -> 33 ms; with three runs per cell I cannot tell these apart from noise and did not investigate them), that no operation errors, and that the machinery works. **What it does not show:** anything about 50,000 or 200,000 lines (the largest company here has 6,034), the plan cliffs that appear only next to many companies in the same tables (F-3), a cold cache, hosted Supabase, or concurrency; at these sizes every "after" figure sits near the floor of 25 to 40 ms per request, so differences of 5 to 15 ms between the what-if and the after columns are noise, not a regression or an improvement.

### 14.3 Measured: the three statements, on a scratch database with real plans

`khata_perf_l` (dropped afterwards): one company of 20,061 voucher lines and three of about 3,000 in the same tables, 86,962 audit rows (64,210 in the big company, which also got 12 synthetic people with 1,500 audit rows each, a third of them partly without a name snapshot), `VACUUM (ANALYZE)`, the 28 policies wrapped. Median of 5, as `app_runtime` with the application's context; buffers = shared hits.

| Statement | Variant | Time | Buffers | Plan |
|---|---|---|---|---|
| Audit "Who" list, big company, 13 people | as shipped (aggregate over every audit row) | 310 ms | 5,932 | seq scan, 64,210 rows |
| | loose index scan, no index | 991 ms | 93,771 | worse than shipped: 13 seq scans |
| | loose index scan, index without `INCLUDE` | 46 ms | 11,425 | the newest-name lookup walked the primary key |
| | **loose index scan, index with `INCLUDE (actor_name)` (shipped)** | **5.6 ms** | **136** | index-only scans |
| Dashboard recent activity, big company | as shipped (`ORDER BY id`, text order, seq scan of 44,149 rows) | 121 ms | 5,897 | wrong rows as well as slow |
| | `ORDER BY a.id DESC` (shipped) | 2.8 ms | 15 | primary-key scan backwards |
| Dashboard recent activity, **quiet small company** | `ORDER BY a.id DESC` (shipped) | 31 ms | 5,138 | primary-key scan backwards stepping over 33,099 newer rows of other companies |
| | partial index `(company_id, id DESC) WHERE entity_type <> 'voucher_lines'` and a two-step statement (not shipped) | 1.5 ms | 52 | index-only scan of the partial index |
| Ledger statement, small company's busiest ledger (324 lines) | as shipped | 8.2 ms | 1,147 | |
| | `AS MATERIALIZED` | 8.5 ms | 1,147 | same plan, one more CTE scan |
| | statistics only | 6.8 ms | 224 | the planner now expects the real row count |
| | `AS MATERIALIZED` + statistics (shipped) | 7.3 ms | 224 | |

What these say, honestly: (a) recommendation 3 needs the `INCLUDE` column, which section 11 only suggested as "the first thing to try"; without it the new statement is 3 times worse than the old one with no index and only 6 times better with a plain index. (b) Recommendation 2 fixes the wrong rows for certain, and the speed for a busy company, but for a **quiet company in a big shared table** the planner prefers the primary key and walks every newer audit row of every other company (31 ms here; it grows with the audit volume of the other companies). `ORDER BY a.company_id, a.id DESC`, the idea of section 11, does **not** change the plan (measured: identical). The partial index plus a two-step statement does (1.5 ms) but adds a third index to the largest table (its size was not measured) and was not shipped: **a decision for the lead** (14.6). (c) The ledger-statement cliff of F-3 (40 s) **did not reproduce** in this four-company database with the policies wrapped, so this run cannot say that `MATERIALIZED` and the statistics prevent it; they cost nothing measurable and the statistics cut the buffers of a statement that filters on both columns from 1,147 to 224. (The run of 14.4 did reproduce the cliff as shipped, and it is gone after all changes together.)

### 14.4 Measured: one 50,000-line company (50,077 lines, as shipped against the working tree)

The same tool and the same seeds, twice, each in a fresh scratch database (`khata_perf_l5`, dropped afterwards): `node scripts/perf/run.mjs --sizes 1500,50000,3000 --tenants 3 --tenant-lines 5000 --runs 5 --ops <the 17 core operations> --no-whatif`. **Before** = the committed code `119c5b9` (the tool freezes git HEAD; 19 migrations; policies as shipped). **After** = the working tree (20 migrations, the real migration applied by `prisma migrate deploy`, plus the statement changes). Both runs use the same steps, so every company has the same neighbours when it is measured: the 1,574-line company alone; then the 50,077-line company next to it; then a 3,098-line company and three of about 5,000 lines seeded next to the 50,077-line one (the table below shows the 3,098-line company and the first of the three, 5,013 lines). The audit table held 173,697 rows before and 173,703 after. Cells are the p50 of the whole module call over 5 timed runs (fewer when a call is slow; 3 runs for the as-shipped export), as `app_runtime` with a verified token; `timeout` = the call failed at the 15 s statement or 20 s transaction limit. The 17 core operations only. One user, local Docker, +/- 40 % noise.

| Operation | 1,574 lines, alone | **50,077 lines** | 3,098 lines, beside the 50,077-line one | 5,013 lines, same |
|---|---|---|---|---|
| dashboard | 4.0 s -> 81.8 ms | **timeout** -> 384 ms | 5.1 s -> 97.2 ms | 4.6 s -> 84.6 ms |
| trial_balance_year | 450 ms -> 50.0 ms | 8.2 s -> 334 ms | 1.1 s -> 88.5 ms | 1.2 s -> 55.7 ms |
| profit_loss_year | 277 ms -> 31.6 ms | 5.0 s -> 113 ms | 357 ms -> 55.3 ms | 504 ms -> 40.3 ms |
| balance_sheet_as_on | 1.0 s -> 69.5 ms | **timeout** -> 377 ms | 1.4 s -> 89.6 ms | 1.3 s -> 66.4 ms |
| day_book_month | 51.3 ms -> 40.2 ms | 1.0 s -> 130 ms | 72.3 ms -> 28.4 ms | 135 ms -> 28.0 ms |
| ledger_statement_busiest_year | 165 ms -> 34.6 ms | 4.2 s -> 87.0 ms | 11.4 s -> 35.5 ms | **timeout** -> 36.5 ms |
| party_statement_busiest_year | 42.3 ms -> 31.4 ms | 272 ms -> 52.9 ms | 49.0 ms -> 32.8 ms | 298 ms -> 33.1 ms |
| parties_list_with_balances | 851 ms -> 51.9 ms | 4.6 s -> 118 ms | 1.3 s -> 49.7 ms | 660 ms -> 36.5 ms |
| ageing_receivables | 410 ms -> 56.0 ms | 3.8 s -> 142 ms | 562 ms -> 57.9 ms | 406 ms -> 41.5 ms |
| voucher_list_first | 616 ms -> 40.3 ms | 5.3 s -> 67.7 ms | 783 ms -> 36.1 ms | 894 ms -> 31.9 ms |
| voucher_list_filtered | 408 ms -> 29.8 ms | 667 ms -> 33.8 ms | 447 ms -> 30.1 ms | 141 ms -> 29.6 ms |
| invoice_list_first | 251 ms -> 52.9 ms | 5.7 s -> 145 ms | 576 ms -> 60.0 ms | 1.0 s -> 55.9 ms |
| stock_summary | 321 ms -> 38.3 ms | 2.8 s -> 63.9 ms | 366 ms -> 37.5 ms | 306 ms -> 33.5 ms |
| item_ledger_busiest | 27.6 ms -> 24.2 ms | 142 ms -> 31.7 ms | 30.6 ms -> 35.1 ms | 52.2 ms -> 26.1 ms |
| gst_report_year | 211 ms -> 43.1 ms | 5.5 s -> 153 ms | 454 ms -> 54.2 ms | 700 ms -> 67.4 ms |
| audit_page_first | 2.1 s -> 35.1 ms | **timeout** -> 44.8 ms | 2.7 s -> 41.1 ms | 2.6 s -> 43.3 ms |
| company_export_zip | 15.0 s -> 1.3 s | **timeout** -> **14.6 s** | **timeout** -> 1.9 s | **timeout** -> 1.8 s |

What this shows, and what it does not:
- Over the 54 operation and company combinations that took 100 ms or more as shipped, the speed-up is **4.5 to 320 times (median 15.3)**. At 50,077 lines three operations that failed at the statement limit as shipped (Dashboard, Balance Sheet, Audit page) now take 384, 377 and 45 ms; every other operation except the export takes 31.7 to 334 ms (142 ms to 8.2 s as shipped).
- **The whole-company export at 50,077 lines is not fixed**: 14.6 s, 0.4 s below the 15 s statement limit (it failed at 15.07 s as shipped, so a company slightly larger than this one, or a slower machine, fails again). That is recommendation 5 (snapshot, caps, background job), which this workstream was told not to do. The small companies' exports (1.3 to 1.9 s) are fine.
- **The plan cliff of F-3 reproduced as shipped in this run** (the 5,013-line company's busiest-ledger statement hit the 15 s limit; the 3,098-line company's took 11.4 s) and is gone after (36.5 and 35.5 ms). This run has no what-if column, so it cannot say how much of that is the policy rewrite and how much `MATERIALIZED` and the statistics; section 10 measured the policy alone at 1.3 s for the small company next to the 200,070-line one, a different neighbour.
- The difference between "as shipped" at 50,077 lines here and in section 6 is within the noise (Trial Balance 8.2 s against 11.5 s, Dashboard timeout against timeout).
- **Not shown:** the 200,000-line company (the run was sized to fit under an hour: 7 minutes after, 25 minutes before), a cold cache, hosted Supabase, concurrent users, and a second small-company measurement beyond T01.
- **Cost on the write side and in size:** the audit table with its indexes grew from 156.8 MB to 181.3 MB (+15.7 %) on the same 173,70x rows: the new index is **24.5 MB, about 141 bytes per audit row** (the migration's header comment says "about 77 bytes", which was an estimate and is wrong; the comment cannot be corrected without editing an applied migration, so `db.md` and this section carry the measured figure). The whole database grew from 222 MB to 247 MB. Insert cost into the audit table was not benchmarked; seeding the 50,077-line company (every posting writes its audit rows through the application's functions) took 188.0 s before and 192.5 s after (+2.4 %, within the noise, and not a write benchmark).

### 14.5 Regression guard and gate results

**New tests (all additive, none weakens or changes an existing test):**
- `tests/db/performance-policies.test.ts` (10 tests): (1) no policy of the schema calls `has_permission()` outside a scalar sub-select, checked in `pg_policies` for `USING` and `WITH CHECK` of every policy, so a future migration that adds the plain form fails here; (2) the check is not vacuous (at least 28 wrapped policies, six named ones present); (3) SELF-TEST on a throwaway table: a plain call, a plain call next to a wrapped one and a plain call in a `WITH CHECK` are caught, the wrapped form passes; (4) run-time proof with PostgreSQL's function statistics (`track_functions`): a statement reading 60 rows calls the function once, a join costs at most 2, a member without the permission still sees 0 rows, a member of another company sees 0, a token that is not a token gives 0 rows; (5) SELF-TEST of the counter: the same table with the policy written the plain way calls the function 25 times for 25 rows (rolled back); (6) plan structure for six tables: an `InitPlan` is present and no scan filter calls the function. No timing is asserted anywhere.
- `tests/db/performance-queries.test.ts` (7 tests): the Dashboard shows the newest audit rows by number for ids of 13 and 14 digits (it fails on the old statement: it returned `9000000042253, 239447, 239446` where the 14-digit ids were expected; verified by putting the old `ORDER BY id` back for one run); only the company's own rows and a non-member gets nothing; the "Who" list is one entry per person with the newest non-empty name, unnamed and system rows add nothing; another company's people never appear; at most 200 people; the index exists with the definition the statement needs; the statistics object exists and was analysed.

**Gate results (2026-12-09):** `pnpm db:migrate` applied only this migration to the development database; `pnpm db:drift` reports no drift (Prisma does not model the partial `INCLUDE` index or the statistics object, so they are invisible to it by design); `tsc --noEmit`, `eslint --max-warnings 0` and `prettier --check` are clean on the changed files; unit suite: 109 files, 2,540 tests passed (4 expected failures, as before); **full database suite** (`vitest.db.config.ts`, 485 s): 42 files, 41 passed and 1 failed; 1,542 tests passed, 1 failed, 9 skipped. `isolation-matrix`, `adversarial`, `permission-matrix`, `rls-catalog` (133 policies, unchanged), `roles-and-grants` and `migrations` (rebuild from an empty database, compare catalogs) passed unchanged: no existing test was edited.

The one failure is **not caused by this work**: `tests/db/business-documents.test.ts`, "a discarded document is final..." (line 828, `expected 8 to be 1`; it fails the same way when the file is run alone). The test counts `app.business_documents` as the superuser over all companies after `direct()` has switched to that role, so it assumes the shared development database holds no committed document. It holds 7 (two companies named "Docs Co <timestamp>", created at 06:06 and 06:17 local time today by an earlier run: that name is used by the Playwright spec `tests/e2e/business-documents.spec.ts`, and also by the module test, which deletes its rows in `afterAll` unless a run is aborted); 7 plus the test's own row is 8. The module test's run inside this suite left nothing behind. This workstream ran no Playwright and did not delete those rows (the table is append-only by trigger, and removing data from the shared development database is out of scope). Expected to pass on a database no browser run has touched (not verified here); a lasting fix is to scope that count to the test's company, which is another workstream's file and was not changed.

### 14.6 For the lead

1. **Decide** whether to add the partial index `audit_log (company_id, id DESC) WHERE entity_type <> 'voucher_lines'` with a two-step recent-activity statement (14.3: 31 ms -> 1.5 ms for a quiet company at 87,000 audit rows; the gap grows with the other companies' audit volume).
2. **Recommendation 5** (export snapshot and time budget, row caps, background export, audit volume and retention) still needs the owner. After recommendation 1 the export takes 1.2 s at 3,000 lines and 15.7 s at 50,077 lines (section 10); the 15 s and 20 s limits were not changed.
3. New policies (credit and debit notes and everything after): write `(SELECT app.has_permission('x'))`; `tests/db/performance-policies.test.ts` fails otherwise. `scripts/perf/run.mjs --smoke` before each release; the full run when a migration touches a policy, an index or a reporting query.
4. The audit index was created in a transaction by `prisma migrate deploy` (a write lock on the audit table while it builds: instant here, not measured at scale). On a large hosted audit table use `CREATE INDEX CONCURRENTLY` by hand instead (it cannot run inside a migration transaction); the index name and definition must stay the same. Its size is about 141 bytes per audit row (14.4); the comment in the migration header says 77, which is wrong, and an applied migration cannot be edited (Prisma checks its checksum), so `db.md` and this section carry the measured figure. If you prefer the comment fixed, it needs a new migration or a decision to accept the checksum change.
5. `scripts/perf/check-policy-migration.mjs` still checks the compact DO block printed in section 11 against the what-if on a snapshot of HEAD; the shipped migration is a stricter version of it (an expected list of 28, a check that nothing is already wrapped). The two policies that still call `current_user_id()` or `is_member(...)` per row are on a handful of rows per company and were left alone.
6. Proposed decision entry (the number is the lead's):

> ### D-069 - Row-level-security reads evaluate the permission once per statement; the audit "Who" list reads one index entry per person (**Accepted (delegated 2026-12-09)**; the owner may override; no accounting rule is involved)
> - **What.** Migration `20261206000000_performance_policies_and_indexes`: the 28 company-scoped SELECT policies of `app_runtime` that call `app.has_permission('x')` call `(SELECT app.has_permission('x'))` instead (PostgreSQL plans it as an InitPlan: once per statement, not once per row; 176 to 180 microseconds per row measured before). Same meaning (user, company, permission and token are the same for every row of one statement; the only difference is that a token that expires during one long statement is judged once at its start). The migration refuses to run unless the policies that call the function are exactly the 28 reviewed ones. **Rule for every new policy: write the call wrapped**; `tests/db/performance-policies.test.ts` fails otherwise. Also: index `audit_log_company_actor_idx`, statistics `voucher_lines_company_ledger_stx`, the Dashboard's recent activity ordered by the numeric id (it sorted as text and showed the wrong rows), the ledger statement's opening balance `AS MATERIALIZED`, ageing grouped by party once.
> - **Measured** (docs/performance-baseline.md sections 10 and 14): the what-if on the baseline machine (section 10) and then the real migration with the statement changes: at 50,077 lines the operations that failed at the 15 s limit as shipped (Dashboard, Balance Sheet, Audit page) take 45 to 384 ms; over 54 operation and company combinations of 100 ms or more the speed-up is 4.5 to 320 times (median 15.3); the whole-company export is still 14.6 s there. The new audit index is 24.5 MB on 173,703 audit rows (about 141 bytes a row).
> - **Not done / open.** The export snapshot, caps and background job (recommendation 5), the audit volume and retention, the voucher-list rank-before-sum, the Dashboard single pass and covering indexes; a quiet company's recent-activity plan (14.3). Hosted Supabase, concurrency and a cold cache were not measured. The 15 s and 20 s limits are unchanged.

## 15. After the export work (workstream M, 2026-12-09)

> **What this section is.** The whole-company export (`docs/features/6e-company-export.md`) was the one operation section 14 left unfixed: 14.6 s at 50,077 voucher lines against a 15 s statement limit (it failed at 15.07 s as shipped), 23 of its 55 statements being audit-trail chunks. This section says what was changed, the measured before and after at three sizes plus two larger ones, where the rest of the time goes, and what is not shown. Code under test: "before" = the committed code (HEAD `143bce3`, a frozen copy made by the tool); "after" = the working tree on 2026-12-09, nothing committed by this workstream. Everything ran in scratch databases that the tool creates and drops (`khata_perf_x`, `khata_perf_y`, `khata_perf_z`); the development database was never used for measurement. One user, local Docker, one run at a time; run-to-run spread of 0.1 to 0.4 s at 50,000 lines, so differences under about 0.3 s are noise.

### 15.1 What was changed

| Change | Why | Where |
|---|---|---|
| The audit trail is read by its own lean statement: one JSON text per chunk, only the keys of a row's before and after images that the four CSV facts need (chosen by kind of record), amounts taken with `->>` (text, never a number), the voucher number and type, the voucher totals and the people's names looked up once and joined in JavaScript; the viewer's `fieldChanges` and `summary` (about 40 of 51 microseconds a row, unused by the CSV) are not computed | the audit trail was 7.0 s of the 8.85 s of database time at 50,093 lines (8.2 s of 10.4 s in the first measurement of this workstream) | `src/modules/audit/export-read.ts`, `export-rows.ts`, `describe.ts` (`describeForCsv`), `csv.ts` (`auditCsvRow`) |
| The next chunk is asked for before the current one is turned into rows (the cursor, the oldest id, comes back with the chunk); chunks of 10,000 rows | the database and this process were taking turns; now they overlap. Still one statement at a time on the transaction | `export-read.ts`, `limits.ts` (`AUDIT_CHUNK_ROWS`) |
| One snapshot: the read runs `REPEATABLE READ, READ ONLY` through a narrow option `{ snapshot: true }` of `withTenant` and `readInCompany` (only the export passes it); the "fingerprint before and after, read again up to 3 times, then refuse as changed" loop and the `changed` message are gone | one consistent moment without a second pass over the counts | `src/lib/db/context.server.ts`, `src/lib/tenant.server.ts`, `company-export/read.ts`, `index.ts` |
| `audit.exported` is written by a second, short company transaction after the file is built (a read-only transaction cannot write; the file is returned only after the event exists) | keeps "a failed or refused export records nothing" | `company-export/index.ts` |
| The counts are taken once and each stops at 200,001 rows; the row cap is checked from them before anything heavy is read | a company beyond the cap costs one bounded statement, never a read | `company-export/read.ts` |
| The trial balance sorts with one `Intl.Collator` instead of `localeCompare(b, "en", options)` (the same order by definition; V8 builds a collator on each such call) | 0.6 s of an export that sorts three financial years' trial balances | `src/modules/reports/trial-balance.ts` |

No migration, table, function or privilege was added. The global 15 s statement and 20 s transaction limits are unchanged and no export-specific time budget exists (15.5).

### 15.2 Measured: before and after

`node scripts/perf/export-bench.mjs` (seed, `--measure head` for the committed code, `--measure tree` for the working tree, `--report`, `--compare`, `--drop`); the harness is `tests/perf/export.perf.ts`: the real `exportCompany` as a verified Owner (real-shaped signed token, the application's own Prisma boundary, role `app_runtime`), wall time from the call to the return of the ZIP in memory. (An earlier version of the harness also timed its own SHA-256 hashing of the result, about 1 s at 50,000 lines; it was moved out of the timed span and the "before" figures were measured again, which is why S50k as shipped is 13.6 s here and 15.0 to 18.1 s in the first run of this workstream.) Companies are seeded through the database's own functions (section 5); 'S3k', 'S5k' and so on are the seed's names.

| Company | voucher lines | audit rows | before: wall median (runs) | after: wall median (runs) | database time, before -> after | statements |
|---|---|---|---|---|---|---|
| S3k | 3,032 | 7,695 | 1.09 s (1.09 to 1.49, 3 runs) | **0.75 s** (0.65 to 0.97, 5 runs) | 0.73 -> 0.54 s | 43 -> 52 |
| S5k | 5,079 | 12,158 | 1.52 s (1.52 to 1.62, 3 runs) | **0.82 s** (0.80 to 0.84, 5 runs) | 1.09 -> 0.67 s | 44 -> 53 |
| S50k | 50,093 | 113,851 | 13.63 s (13.60 to 16.85, 3 runs) | **5.83 s** (5.73 to 5.88, 5 runs) | 8.85 -> 4.78 s | 64 -> 63 |
| S85k | 85,076 | 188,422 | **fails after 20.5 and 20.7 s** (2 runs: "a query cannot be executed on an expired transaction") | **11.17 s** (10.82 to 12.12, 5 runs), 49.7 MB of CSV | 14.79 s at the failure -> 8.99 s | 66 -> 70 |
| S200k | 200,001 | 433,276 | refused, 0.52 s and 0.24 s (2 runs) | refused, 0.25 s (0.22 to 0.46, 5 runs) | 0.24 -> 0.21 s | 7 -> 9 |

The statement count rises a little because the read and the recording are now two transactions (two sets of transaction-control and context statements). **The files are the same**: `--compare` hashes every CSV file (SHA-256; the audit file without its own export events, which every run adds by design) of the last run of each version: S3k, S5k and S50k, 26 files each, **0 different**. S85k has no "before" files (the committed code failed), so the new 85,076-line copy was not compared with anything; the equality of the audit file with the page's rows is tested instead (15.6). S200k: both versions refuse; the committed code also counted before reading, so early refusal is not new, but its counts were unbounded and the new ones stop at 200,001 per table (a company ten times larger was not tried; at 200,001 lines the saving is 223 -> 195 ms).

### 15.3 Per-statement groups at S50k (50,093 lines, 113,851 audit rows; last run of each version)

| What the statement reads | before | after |
|---|---|---|
| Audit trail chunks | 23 statements of 5,000 rows, 7,033 ms (largest 385 ms) | 12 statements of 10,000 rows, 2,982 ms (largest 386 ms) |
| Audit lookups (voucher numbers, voucher totals, people's names) | none (inside the chunk statement) | 3 statements, 163 ms |
| `voucher_lines` (the file and three trial balances) | 4 statements, 805 ms (largest 476 ms) | 4 statements, 837 ms (largest 498 ms) |
| `vouchers` | 196 ms | 143 ms |
| `invoice_lines` | 170 ms | 156 ms |
| Row counts | 2 statements, 170 ms | 1 statement, 83 ms |
| `invoices` | 92 ms | 81 ms |
| `stock_movements` | 90 ms | 80 ms |
| `invoice_tax_lines` | 76 ms | 78 ms |
| The other 40-odd statements (context, permissions, small tables, the event) | 219 ms | 176 ms |
| **Database total** | **64 statements, 8,851 ms; largest 476 ms** | **63 statements, 4,779 ms; largest 498 ms** |
| Not the database (driver, JSON, rows, CSV, SHA-256, ZIP) | about 4.8 s (13.63 s minus 8.85 s) | about 1.05 s (5.83 s minus 4.78 s); the audit rows are made while the database works on the next chunk, so wall time is not the sum of the two |

At S3k and S5k the audit trail went from 436 ms (2 statements) to 170 ms (1 statement, plus 19 ms of lookups) and from 758 ms (3) to 323 ms (2, plus 19 ms of lookups). No statement is near the 15 s limit at any size: the largest is 0.5 s at 50,093 lines and 0.93 s (`voucher_lines`) at 85,076.

### 15.4 Where the rest of the time goes (50,093 lines)

A phase profile of one export, taken with the CPU profiler attached **before** the last two changes of 15.1 (the collator and the overlap; one run, so indicative only, 9.9 s of profile): 4.6 s idle (the process waiting for the database), 0.6 s sorting the trial balances (`localeCompare` with options), about 1.4 s turning the audit JSON into CSV rows (`describeForCsv`, `formatIst`, money parsing of amounts for the sentence), 0.75 s `buildBundle` (0.44 s of it the CSV encoding of the audit rows), 0.5 s garbage collection, about 0.4 s decoding the chunk text, 0.09 s the ZIP's CRC-32. The collator removed the 0.6 s; the overlap hides most of the 1.4 s behind the database's own 3 s of chunk time. What is left (after the last read the profile gives about 0.85 s for the bundle and the ZIP) is mostly database time: 3.1 s of audit chunks and lookups (about 0.25 s of statement time per 10,000 rows; on a 20,000-row chunk taking the images out of the statement moved it from 380 to 165 ms, so building the images is about half of it) and 1.6 s of the other reads.

**Audit chunk size** (wall time of the whole export at 50,093 lines, 4 runs each; the differences are about the size of the noise): 5,000 rows 5.8 to 6.4 s, **10,000 rows 5.5 to 6.1 s (chosen)**, 20,000 rows 5.8 to 6.5 s, 40,000 rows 5.8 to 6.5 s. The committed code read 5,000 rows a time and took 23 statements.

### 15.5 The cap, the 200,000-line company and the time budget

- The row cap (200,000 rows in any one file) is checked first and the audit file reaches it first: the seeded companies hold 2.27 audit rows per voucher line, so 200,000 audit rows stand for about 88,000 voucher lines (a company that edits and reverses more reaches it sooner, one that does less later). The 200,001-line company (433,276 audit rows) is **refused after 0.25 s** with the existing fixed message ("This company is too large to be copied in one download ..."), nothing recorded, never a timeout after seconds of work.
- A company just under the cap completes: **85,076 lines, 188,422 audit rows (94 % of the cap): 11.2 s on this machine, the largest statement 0.93 s, the read transaction open for most of it** (not timed separately at this size; at 50,093 lines the build after the last read is about 1 s), against a 20 s transaction limit: about 1.8 times of headroom here. The committed code failed this company at 20.5 s.
- **No export-specific time budget was added**, because the export fits the existing limits up to the cap on this machine. The headroom is not large: a database that is twice as slow as this one would take a company near the cap past the 20 s limit, and the person would see the fixed "failed" message with nothing recorded. If a budget is needed later it goes through the same narrow option (for example `{ snapshot: true, transactionTimeoutMs: 60_000 }` with a statement limit of 30 s set inside the transaction): effect, a connection held for up to 60 s per export (one per person per process, so at most the number of exporting people; on the hosted transaction pooler a held connection is a scarce one) and a hosted function duration of at least that long for the download route. None of it was built, and no hosting configuration (Vercel, Supabase) was read or changed here.

### 15.6 Tests added (all additive; no existing test was changed except one block added to `tests/db/company-export.test.ts`)

- `src/modules/audit/export-rows.test.ts` (unit): the JSON-chunk reader, field by field, the live-name and voucher lookups, the total only where the page reads it, the application event's details, malformed chunks throw; nine cases that the trimmed images give the same sentence and amount as the full images; `describeForCsv` against `describeEvent`.
- `tests/db/company-export.test.ts`: every row of `audit_log.csv` equals the page's statement for the same company byte for byte, with the fixture covering 14 kinds of record (checked to fail when the lean statement is altered).
- `tests/db/company-export-snapshot.test.ts` (15 tests, real PostgreSQL): the boundary option opens `REPEATABLE READ, READ ONLY` with the company set and an ordinary transaction is unchanged; a second connection's commit after the first read is not seen in a snapshot and is seen in an ordinary transaction; the one write the export makes is refused inside a snapshot; an outsider and a malformed id get nothing and the callback never runs; **a voucher posted by another connection between the voucher file's read and the line file's read appears in neither file, and the same interleaving on an ordinary transaction is caught by the reader's count check**; the finished export under such an interleaving; a company with 200,001 audit rows is refused after exactly one statement and `exportCompany` answers `too_large` and records nothing; a database error and a time-limit error in the middle of the read record no `audit.exported` event, release the guard and the next export works and records its one event; a person whose access ends between the read and the recording gets nothing and nothing is recorded; the audit file is the same for chunks of 1, 7, half, n-1, n and n+1 rows; a statement that fails in the middle of the chunks is thrown to the caller with no unhandled rejection. The interleavings are built by wrapping the transaction the reader is given, in the test file only: no hook exists in product code. **That the next chunk really is asked for early is shown by the timings above, not by a test.**

### 15.7 What this does not show

Hosted Supabase and its pooler (statements inside a transaction on the transaction pooler were not tried), concurrent exports or an export beside other traffic, a cold database cache, a company between 85,076 and 88,000 lines, a company of 200,000 lines that is under the cap in audit rows (the cap binds first), memory beyond the resident-set growth the harness records (up to about 720 MB in the first run of a fresh process at 85,076 lines, 200 to 480 MB at 50,093; one process, not a limit), and the download through the browser (the Playwright spec was not run). The seed has three financial years; a seven-year company has seven trial balances (each one pass over the voucher lines, about 0.1 s here).

### 15.8 Gate results (2026-12-09)

`tsc --noEmit` clean; `eslint --max-warnings 0` and `prettier --check` clean on every file this workstream changed or added; `pnpm db:drift` "No difference detected" (no migration was added); unit suite (`vitest run`): 113 files, 2,686 tests passed (4 expected failures, as before), including `tests/structure` (the database-boundary rules: `set_config(` only in `context.server.ts`, three guarded entry points); **full database suite** (`vitest.db.config.ts`, serialised, 748 s): 47 files passed, 1,709 tests passed, 9 skipped, 0 failed, with `tests/db/company-export.test.ts` (25) and `tests/db/company-export-snapshot.test.ts` (15) among them. Not run: `pnpm verify`, `pnpm build`, Playwright (`tests/e2e/company-export.spec.ts` was read for text this work changed: it refers to none of it, since the `changed` message was never asserted).

### 15.9 For the lead

1. **Decide** whether the cap of 200,000 rows per file (about 88,000 voucher lines through the audit trail) is acceptable for the largest company the owner expects (Q-011), or whether a budget (15.5) or a background export is wanted. Open and not built: background and scheduled exports, streaming, a per-financial-year partial export, and any hosted verification.
2. Proposed decision entry (the number is the lead's):

> ### D-072 - The whole-company export reads one snapshot, reads the audit trail through its own lean statement and is refused early beyond its caps (**Accepted (delegated 2026-12-09)**; the owner may override; no accounting rule is involved)
> - **What.** (a) One new option on the database boundary, `withTenant(user, hint, fn, { snapshot: true })` and `readInCompany(..., { snapshot: true })`, passed only by the export: the company transaction opens `REPEATABLE READ, READ ONLY`; the verified identity, the membership and permission re-check, the tenant `SET LOCAL`, the three guarded entry points and the global 15 s statement and 20 s transaction limits are unchanged and were not raised. (b) The export reads every file in that snapshot, builds the files outside any transaction and records `audit.exported` in a second, short company transaction that verifies the person again, after the file exists and before it is returned; a refused or failed export (cap, database error, time-limit error) records nothing. (c) The "changed, read again up to 3 times" loop, its second fingerprint and the `changed` message are removed. (d) The counts are taken once and stop at 200,001 per table; the row cap is checked from them first. (e) The audit file is read by `readAuditCsvRows` (one JSON text per chunk of 10,000 rows, the next chunk asked for while the previous is turned into rows), proven equal to the audit page's rows by a database test over 14 kinds of record and by byte-identical files against the committed code at 3,032, 5,079 and 50,093 voucher lines. (f) The trial balance sorts with one collator. No migration.
> - **Measured** (docs/performance-baseline.md section 15): 50,093 voucher lines 13.6 s -> 5.8 s (database time 8.85 -> 4.78 s); 5,079 lines 1.52 -> 0.82 s; 3,032 lines 1.09 -> 0.75 s; 85,076 lines (94 % of the audit cap) failed at 20.5 s -> completes in 11.2 s; 200,001 lines refused in 0.25 s.
> - **Budget.** None: no export-specific time limit; the export fits the existing limits up to the cap on the measured machine, with about 1.8 times of headroom near the cap. If one is needed later it uses the same narrow option (for example 60 s transaction, 30 s statement), holds a connection that long and needs a hosted function duration of at least that long; nothing of that was built and no hosting configuration was changed.
> - **Not done / open.** Background and scheduled exports, streaming, a per-financial-year partial export; the audit-row cap stands for about 88,000 voucher lines (Q-011); hosted Supabase and its pooler, concurrent exports and a cold cache were not measured; the browser journey (Playwright) was not run.
