-- Performance (docs/performance-baseline.md, recommendations 1, 3 and 4). Runs as `app_owner`. NOTHING here changes who may read
-- what: no policy is added, removed or loosened, no table, column, function or grant changes.
--
--   1. Permission checks in the read policies run ONCE PER STATEMENT, not once per row. Every company-scoped SELECT policy of
--      `app_runtime` calls `app.has_permission('x')`. That function is SECURITY DEFINER (it verifies the user's token in SQL and
--      looks the membership up), so PostgreSQL can neither inline nor hoist it and called it once for every row a statement read:
--      about 176 microseconds each, which made a 5,000-line company's Dashboard take 4.5 s and books of 50,000 voucher lines run
--      into the statement time-outs (finding F-1 of the baseline). Written as a scalar sub-select, `(SELECT
--      app.has_permission('x'))`, PostgreSQL plans it as an InitPlan and evaluates it once per statement. The meaning is the
--      same: the verified user, the company and the permission cannot change inside one statement (all three come from
--      transaction-local settings and committed rows read under one snapshot); the only difference is that a token that
--      expires DURING a long statement is judged once at the start of the statement, not row by row. A denied user is still
--      denied (the function is still called, once), a tampered or expired token still gives no row.
--      The policies are re-derived from the catalog, not retyped: each one keeps every other term it has (the company, the
--      non-null company of the audit log, `app.is_member(...)`, the membership sub-select of `users`); only the call is wrapped.
--      The migration REFUSES to run unless the policies that call the function are exactly the 28 reviewed ones named below,
--      and fails (nothing is applied) if any call is left unwrapped afterwards, so a change of PostgreSQL's policy text can never
--      turn it into a silent no-op.
--      Left alone on purpose (not a pure `has_permission(...)` call): `app.is_member(company_id)` takes the ROW's company, so it
--      cannot be hoisted (company_policies_select_company, roles_select_scoped, and the second term of memberships_select_company
--      and users_select_company_members: those tables hold a handful of rows per company), and `app.current_user_id()` in
--      memberships_select_own, users_select_self and companies_select_member (indexed lookups of the user's own rows).
--   2. `audit_log_company_actor_idx`: the audit viewer's "Who" list now reads one index entry per person instead of every audit
--      row of the company (the list was the whole cost of the Audit page: 7.7 s at 10,000 lines). The audit log is append-only,
--      so the index only adds write cost and size (about 77 bytes per audit row, name included). It is a partial index with an
--      INCLUDE column, which Prisma cannot model: it has no entry in schema.prisma and `pnpm db:drift` does not see it.
--   3. `voucher_lines_company_ledger_stx`: multi-column statistics on (company_id, ledger_id), so that the planner knows a busy
--      ledger of a small company is busy (it multiplied two independent selectivities over a table that holds every company and
--      expected a handful of rows for hundreds: finding F-3). Nothing reads it but the planner.

-- ===== 1. The permission check once per statement ===================================================================
DO $$
DECLARE
  reviewed CONSTANT text[] := ARRAY[
    'account_groups.account_groups_select_company',
    'audit_log.audit_log_select_company',
    'business_document_lines.business_document_lines_select_company',
    'business_document_tax_lines.business_document_tax_lines_select_company',
    'business_documents.business_documents_select_company',
    'financial_years.financial_years_select_company',
    'gst_registration.gst_registration_select_company',
    'gst_settings.gst_settings_select_company',
    'invitations.invitations_select_company',
    'invoice_lines.invoice_lines_select_company',
    'invoice_settings.invoice_settings_select_company',
    'invoice_tax_lines.invoice_tax_lines_select_company',
    'invoices.invoices_select_company',
    'items.items_select_company',
    'ledgers.ledgers_select_company',
    'memberships.memberships_select_company',
    'party_tax_details.party_tax_details_select_company',
    'stock_adjustment_lines.stock_adjustment_lines_select_company',
    'stock_movements.stock_movements_select_company',
    'stock_positions.stock_positions_select_company',
    'stock_settings.stock_settings_select_company',
    'tax_rates.tax_rates_select_company',
    'users.users_select_company_members',
    'voucher_lines.voucher_lines_select_company',
    'voucher_number_formats.voucher_number_formats_select_company',
    'voucher_reversals.voucher_reversals_select_company',
    'voucher_sequences.voucher_sequences_select_company',
    'vouchers.vouchers_select_company'
  ];
  calling text[];
  p record;
  rewritten text;
  n integer := 0;
  saved_path text := pg_catalog.current_setting('search_path');
BEGIN
  -- The catalog prints a policy with the CURRENT search_path: an empty one prints every function as "app.name".
  PERFORM pg_catalog.set_config('search_path', '', true);

  SELECT pg_catalog.array_agg(x.id) INTO calling
    FROM (SELECT pol.tablename || '.' || pol.policyname AS id
            FROM pg_catalog.pg_policies pol
           WHERE pol.schemaname = 'app'
             AND (coalesce(pol.qual, '') || ' ' || coalesce(pol.with_check, '')) LIKE '%has_permission(%') x;
  IF calling IS NULL OR NOT (calling @> reviewed AND calling <@ reviewed) THEN
    RAISE EXCEPTION 'the policies that call has_permission() are not the 28 reviewed ones: %', calling;
  END IF;

  FOR p IN
    SELECT pol.tablename, pol.policyname, pol.qual
      FROM pg_catalog.pg_policies pol
     WHERE pol.schemaname = 'app' AND pol.cmd = 'SELECT' AND pol.roles = '{app_runtime}' AND pol.qual LIKE '%has_permission(%'
     ORDER BY pol.tablename, pol.policyname
  LOOP
    IF p.qual LIKE '%SELECT app.has_permission(%' THEN
      RAISE EXCEPTION 'policy %.% already evaluates the permission once per statement', p.tablename, p.policyname;
    END IF;
    rewritten := pg_catalog.regexp_replace(p.qual, 'app\.has_permission\((''[^'']*''::text)\)', '(SELECT app.has_permission(\1))', 'g');
    IF rewritten = p.qual THEN
      RAISE EXCEPTION 'policy %.% was not rewritten (not a call with a literal permission)', p.tablename, p.policyname;
    END IF;
    EXECUTE pg_catalog.format('ALTER POLICY %I ON app.%I USING (%s)', p.policyname, p.tablename, rewritten);
    n := n + 1;
  END LOOP;

  -- PostgreSQL prints a wrapped call as "( SELECT app.has_permission('x'::text) AS has_permission)" (a blank and an alias).
  IF n <> pg_catalog.array_length(reviewed, 1) OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_policies pol
        WHERE pol.schemaname = 'app'
          AND pg_catalog.regexp_replace(coalesce(pol.qual, '') || ' ' || coalesce(pol.with_check, ''), '\(\s*SELECT app\.has_permission\(', '', 'g')
              LIKE '%has_permission(%') THEN
    RAISE EXCEPTION 'policy rewrite incomplete (% rewritten)', n;
  END IF;
  PERFORM pg_catalog.set_config('search_path', saved_path, true);
END
$$;

-- ===== 2. The audit viewer's list of people ===================================================================
-- INCLUDE ("actor_name"): the newest name of a person is then read from the index too (measured: 46 ms without it against 6 ms
-- on 87,000 audit rows, because the name lookup otherwise walked the primary key through other companies' rows).
CREATE INDEX "audit_log_company_actor_idx" ON "app"."audit_log"("company_id", "actor_user_id", "id" DESC) INCLUDE ("actor_name")
  WHERE "actor_user_id" IS NOT NULL;

-- ===== 3. Statistics for a busy ledger of a small company ======================================================
CREATE STATISTICS "app"."voucher_lines_company_ledger_stx" (ndistinct, dependencies, mcv) ON "company_id", "ledger_id" FROM "app"."voucher_lines";
ANALYZE "app"."voucher_lines";
