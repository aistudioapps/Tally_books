-- Phase 6c, migration 1 (D-061; docs/features/6c-company-policies.md): company policies behind a setting, and the
-- year-end alternative `close_to_reserves`. Runs as `app_owner`.
-- Where a question to the Chartered Accountant is a choice between two workable answers, the product holds BOTH and a
-- company Owner or Admin (permission `company.update`) picks one. This migration adds:
--   * table `company_policies` (one row per company): year-end treatment, tax rounding, stock valuation, negative stock,
--     GST scope and the record-retention period. CHECK constraints allow only the listed values. Only the year-end
--     treatment is ACTIVE; the next four are recorded and audited and nothing reads them yet; the retention period is a
--     recorded value (nothing is ever deleted automatically);
--   * the reviewed SECURITY DEFINER function `set_company_policy` (needs company.update). Changing the year-end
--     treatment is refused (`kg_policy_locked`) once any financial year of the company is locked or any year-end closing
--     voucher exists, so two treatments can never be mixed in one company's books;
--   * `vouchers.is_year_end_closing`: an immutable marker, set only by the closing function (and by the re-open
--     reversal of a closing voucher), never by a user;
--   * `close_year_to_reserves`: ONE closing JOURNAL dated the last day of the year, posted atomically with locking that
--     year (needs fy.manage and vouchers.post). Every income and expense ledger with a net posted amount inside the year
--     gets one line that brings it to zero; one balancing line goes to the chosen reserves ledger. The year-end
--     treatment `balance_forward` (D-060) is unchanged and posts nothing;
--   * re-opening a locked year (existing `set_financial_year_status`, same permission and 30-character reason) also
--     reverses its closing voucher in the same transaction: a locked year holds a live closing voucher if and only if
--     the company's treatment is `close_to_reserves`. The generic reversal is now a thin wrapper over an internal core
--     function; a closing voucher can be reversed only through the re-open path and never gets a replacement draft;
--   * `create_company` also creates the company's policy row (every existing company is back-filled).
-- A voucher is never edited in place; ALL arithmetic is exact `numeric` in SQL. The reserves ledger must be an active
-- ledger of a LIABILITY-class group: the chart (D-051) has four classes and capital is part of the liability class
-- (reports/nature.ts); there is no separate capital class, and none is invented here (see the feature spec, open question).
-- No comment INSIDE a function body may use the words that the review gate looks for as SQL (from, join, execute,
-- update, insert into ...), so the comments below are worded around them.

-- ===== 1. The policies table ================================================================================
CREATE TABLE "app"."company_policies" (
    "company_id" UUID NOT NULL,
    "year_end_treatment" TEXT NOT NULL DEFAULT 'balance_forward',
    "tax_rounding" TEXT NOT NULL DEFAULT 'invoice_total_only',
    "stock_valuation" TEXT NOT NULL DEFAULT 'weighted_average',
    "negative_stock" TEXT NOT NULL DEFAULT 'not_allowed',
    "gst_scope" TEXT NOT NULL DEFAULT 'tax_invoice_only',
    "retention_years" INTEGER NOT NULL DEFAULT 7,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "updated_by" UUID,

    CONSTRAINT "company_policies_pkey" PRIMARY KEY ("company_id")
);
ALTER TABLE "app"."company_policies" ADD CONSTRAINT "company_policies_company_fkey"
  FOREIGN KEY ("company_id") REFERENCES "app"."companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."company_policies" ADD CONSTRAINT "company_policies_year_end_valid"
  CHECK ("year_end_treatment" IN ('balance_forward', 'close_to_reserves'));
ALTER TABLE "app"."company_policies" ADD CONSTRAINT "company_policies_tax_rounding_valid"
  CHECK ("tax_rounding" IN ('invoice_total_only', 'per_tax_line'));
ALTER TABLE "app"."company_policies" ADD CONSTRAINT "company_policies_stock_valuation_valid"
  CHECK ("stock_valuation" IN ('weighted_average', 'fifo'));
ALTER TABLE "app"."company_policies" ADD CONSTRAINT "company_policies_negative_stock_valid"
  CHECK ("negative_stock" IN ('not_allowed', 'allowed'));
ALTER TABLE "app"."company_policies" ADD CONSTRAINT "company_policies_gst_scope_valid"
  CHECK ("gst_scope" IN ('tax_invoice_only', 'tax_invoice_plus_returns'));
-- CA answer: records, invoices, the audit trail and backups are kept at least 7 years from the date the audit report is
-- issued; a company may choose more. The upper bound is a typo guard, not a rule. Nothing is deleted automatically.
ALTER TABLE "app"."company_policies" ADD CONSTRAINT "company_policies_retention_valid"
  CHECK ("retention_years" BETWEEN 7 AND 100);

-- Nothing here is ever deleted or truncated (the reject function is the voucher engine's own).
CREATE TRIGGER "company_policies_no_delete" BEFORE DELETE ON "app"."company_policies"
  FOR EACH ROW EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "company_policies_no_truncate" BEFORE TRUNCATE ON "app"."company_policies"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."vouchers_reject_change"();

-- Row-level security and grants: any ACTIVE member of the company may read its policies (they are display and
-- behaviour settings, not secrets, and every screen that depends on one must always see the real row); only the
-- reviewed definer functions write, and only the policy columns (the company never changes).
ALTER TABLE "app"."company_policies" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app"."company_policies" FORCE ROW LEVEL SECURITY;
CREATE POLICY "company_policies_select_company" ON "app"."company_policies" FOR SELECT TO app_runtime
  USING ("company_id" = "app"."current_company_id"() AND "app"."is_member"("company_id"));
CREATE POLICY "company_policies_definer_select" ON "app"."company_policies" FOR SELECT TO app_definer USING (true);
CREATE POLICY "company_policies_definer_insert" ON "app"."company_policies" FOR INSERT TO app_definer WITH CHECK (true);
CREATE POLICY "company_policies_definer_update" ON "app"."company_policies" FOR UPDATE TO app_definer USING (true) WITH CHECK (true);
GRANT SELECT ON "app"."company_policies" TO app_runtime;
GRANT SELECT, INSERT ON "app"."company_policies" TO app_definer;
GRANT UPDATE ("year_end_treatment", "tax_rounding", "stock_valuation", "negative_stock", "gst_scope", "retention_years", "updated_at", "updated_by")
  ON "app"."company_policies" TO app_definer;

-- Back-fill: one row with the defaults for every existing company (written as the definer role, which can see the
-- companies; the audit trigger is attached AFTER this so the initial defaults are not recorded as a user change).
SET ROLE app_definer;
INSERT INTO "app"."company_policies" ("company_id") SELECT c."id" FROM "app"."companies" c ON CONFLICT ("company_id") DO NOTHING;
RESET ROLE;

CREATE TRIGGER "audit_capture" AFTER INSERT OR UPDATE OR DELETE ON "app"."company_policies"
  FOR EACH ROW EXECUTE FUNCTION "app"."audit_capture"();

-- ===== 2. The closing-voucher marker =========================================================================
ALTER TABLE "app"."vouchers" ADD COLUMN "is_year_end_closing" BOOLEAN NOT NULL DEFAULT false;
-- Only a journal can be a year-end closing voucher (the reversal of one is a journal as well).
ALTER TABLE "app"."vouchers" ADD CONSTRAINT "vouchers_closing_is_journal"
  CHECK (NOT "is_year_end_closing" OR "voucher_type" = 'journal');
-- No UPDATE grant covers the column; the guard trigger refuses a change too (it also binds direct SQL).
CREATE OR REPLACE FUNCTION "app"."vouchers_guard"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ''
  AS $$
DECLARE
  v_debit numeric;
  v_credit numeric;
  v_lines integer;
  v_fy record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'draft' THEN
      RAISE EXCEPTION 'kg_voucher_immutable' USING ERRCODE = 'restrict_violation'; -- a voucher is born a draft
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE (DELETE is refused by its own trigger). Only a draft can change, and only forwards.
  IF OLD."status" <> 'draft' THEN
    RAISE EXCEPTION 'kg_voucher_immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."company_id" <> OLD."company_id" OR NEW."voucher_type" <> OLD."voucher_type"
     OR NEW."replaces_voucher_id" IS DISTINCT FROM OLD."replaces_voucher_id"
     OR NEW."idempotency_key" IS DISTINCT FROM OLD."idempotency_key" OR NEW."created_at" <> OLD."created_at"
     OR NEW."created_by" IS DISTINCT FROM OLD."created_by"
     OR NEW."is_year_end_closing" <> OLD."is_year_end_closing" THEN
    RAISE EXCEPTION 'kg_immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."status" = 'posted' THEN
    -- INV-08: the date lies inside an OPEN financial year of this company, and fy_id is that year.
    SELECT f."start_date", f."end_date", f."status" INTO v_fy
      FROM "app"."financial_years" f WHERE f."company_id" = NEW."company_id" AND f."id" = NEW."fy_id";
    IF NOT FOUND OR NEW."voucher_date" < v_fy."start_date" OR NEW."voucher_date" > v_fy."end_date" THEN
      RAISE EXCEPTION 'kg_no_financial_year' USING ERRCODE = 'check_violation';
    END IF;
    IF v_fy."status" <> 'open' THEN
      RAISE EXCEPTION 'kg_fy_locked' USING ERRCODE = 'check_violation';
    END IF;
    -- INV-01 (immediate): at least two lines, debits equal credits exactly, and not zero.
    SELECT coalesce(sum(l."debit"), 0), coalesce(sum(l."credit"), 0), count(*) INTO v_debit, v_credit, v_lines
      FROM "app"."voucher_lines" l WHERE l."company_id" = NEW."company_id" AND l."voucher_id" = NEW."id";
    IF v_lines < 2 OR v_debit <> v_credit OR v_debit <= 0 THEN
      RAISE EXCEPTION 'kg_voucher_unbalanced' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

-- ===== 3. New functions (review checklist as in the voucher migration) =======================================
-- owner app_definer | SET search_path = '' | schema-qualified | permission re-checked here | company from the verified
-- context (the company argument must EQUAL it) | EXECUTE only app_runtime (internal helper: nobody) | no dynamic SQL.
GRANT CREATE ON SCHEMA "app" TO app_definer;

-- Choose one policy. `p_key` is one of the six settings; `p_value` is checked against that setting's allowed values.
CREATE FUNCTION "app"."set_company_policy"(p_company uuid, p_key text, p_value text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('company.update');
  v_current text;
  v_current_years integer;
  v_years integer;
BEGIN
  IF p_company IS NULL OR p_company <> v_company THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF p_key IS NULL OR p_key NOT IN ('year_end_treatment', 'tax_rounding', 'stock_valuation', 'negative_stock', 'gst_scope', 'retention_years') THEN
    RAISE EXCEPTION 'kg_invalid_policy' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_value IS NULL OR length(p_value) > 40 THEN
    RAISE EXCEPTION 'kg_invalid_policy' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- Every company has a row; one is created here for a company that was added without one.
  INSERT INTO "app"."company_policies" ("company_id") VALUES (v_company) ON CONFLICT ("company_id") DO NOTHING;

  IF p_key = 'retention_years' THEN
    -- Digits only (no sign, no decimals, no spaces), an integer of at least 7 and at most 100.
    IF p_value !~ '^[0-9]{1,3}$' THEN
      RAISE EXCEPTION 'kg_invalid_retention' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_years := p_value::integer;
    IF v_years < 7 OR v_years > 100 THEN
      RAISE EXCEPTION 'kg_invalid_retention' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT p."retention_years" INTO v_current_years FROM "app"."company_policies" p WHERE p."company_id" = v_company FOR UPDATE;
    IF v_current_years = v_years THEN
      RETURN;
    END IF;
    UPDATE "app"."company_policies"
       SET "retention_years" = v_years, "updated_at" = clock_timestamp(), "updated_by" = "app"."current_user_id"()
     WHERE "company_id" = v_company;
    RETURN;
  END IF;

  IF p_key = 'year_end_treatment' THEN
    IF p_value NOT IN ('balance_forward', 'close_to_reserves') THEN
      RAISE EXCEPTION 'kg_invalid_policy' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    -- The row lock serialises this change with the lock of a financial year (which takes a shared lock on the row).
    SELECT p."year_end_treatment" INTO v_current FROM "app"."company_policies" p WHERE p."company_id" = v_company FOR UPDATE;
    IF v_current = p_value THEN
      RETURN;
    END IF;
    -- Mixed treatments must never occur: no change once a year is locked or any closing voucher exists.
    IF EXISTS (SELECT 1 FROM "app"."financial_years" f WHERE f."company_id" = v_company AND f."status" = 'locked')
       OR EXISTS (SELECT 1 FROM "app"."vouchers" x WHERE x."company_id" = v_company AND x."is_year_end_closing") THEN
      RAISE EXCEPTION 'kg_policy_locked' USING ERRCODE = 'check_violation';
    END IF;
    UPDATE "app"."company_policies"
       SET "year_end_treatment" = p_value, "updated_at" = clock_timestamp(), "updated_by" = "app"."current_user_id"()
     WHERE "company_id" = v_company;
  ELSIF p_key = 'tax_rounding' THEN
    IF p_value NOT IN ('invoice_total_only', 'per_tax_line') THEN
      RAISE EXCEPTION 'kg_invalid_policy' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT p."tax_rounding" INTO v_current FROM "app"."company_policies" p WHERE p."company_id" = v_company FOR UPDATE;
    IF v_current <> p_value THEN
      UPDATE "app"."company_policies"
         SET "tax_rounding" = p_value, "updated_at" = clock_timestamp(), "updated_by" = "app"."current_user_id"()
       WHERE "company_id" = v_company;
    END IF;
  ELSIF p_key = 'stock_valuation' THEN
    IF p_value NOT IN ('weighted_average', 'fifo') THEN
      RAISE EXCEPTION 'kg_invalid_policy' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT p."stock_valuation" INTO v_current FROM "app"."company_policies" p WHERE p."company_id" = v_company FOR UPDATE;
    IF v_current <> p_value THEN
      UPDATE "app"."company_policies"
         SET "stock_valuation" = p_value, "updated_at" = clock_timestamp(), "updated_by" = "app"."current_user_id"()
       WHERE "company_id" = v_company;
    END IF;
  ELSIF p_key = 'negative_stock' THEN
    IF p_value NOT IN ('not_allowed', 'allowed') THEN
      RAISE EXCEPTION 'kg_invalid_policy' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT p."negative_stock" INTO v_current FROM "app"."company_policies" p WHERE p."company_id" = v_company FOR UPDATE;
    IF v_current <> p_value THEN
      UPDATE "app"."company_policies"
         SET "negative_stock" = p_value, "updated_at" = clock_timestamp(), "updated_by" = "app"."current_user_id"()
       WHERE "company_id" = v_company;
    END IF;
  ELSE
    IF p_value NOT IN ('tax_invoice_only', 'tax_invoice_plus_returns') THEN
      RAISE EXCEPTION 'kg_invalid_policy' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT p."gst_scope" INTO v_current FROM "app"."company_policies" p WHERE p."company_id" = v_company FOR UPDATE;
    IF v_current <> p_value THEN
      UPDATE "app"."company_policies"
         SET "gst_scope" = p_value, "updated_at" = clock_timestamp(), "updated_by" = "app"."current_user_id"()
       WHERE "company_id" = v_company;
    END IF;
  END IF;
END
$$;

-- Internal: the single place a posted voucher is reversed (the old body of reverse_voucher, unchanged, plus the closing
-- marker rules). Nobody but other definer functions can call it; every caller has already checked its own permission
-- and validated the reason and the date. `p_allow_closing` is true only on the re-open path of a financial year.
CREATE FUNCTION "app"."reverse_voucher_core"(p_company uuid, p_id uuid, p_reason text, p_date date, p_allow_closing boolean) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v "app"."vouchers"%ROWTYPE;
  v_new uuid;
  v_number text;
BEGIN
  SELECT * INTO v FROM "app"."vouchers" x WHERE x."id" = p_id AND x."company_id" = p_company FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v."status" <> 'posted' THEN
    RAISE EXCEPTION 'kg_not_reversible' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM "app"."voucher_reversals" r WHERE r."original_id" = v."id") THEN
    RAISE EXCEPTION 'kg_already_reversed' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM "app"."voucher_reversals" r WHERE r."reversal_id" = v."id") THEN
    RAISE EXCEPTION 'kg_not_reversible' USING ERRCODE = 'check_violation'; -- a reversal is never itself reversed
  END IF;
  IF v."is_year_end_closing" AND NOT coalesce(p_allow_closing, false) THEN
    RAISE EXCEPTION 'kg_closing_voucher_protected' USING ERRCODE = 'check_violation';
  END IF;
  -- The reversal of a closing voucher carries the marker too, so reports treat the pair alike.
  INSERT INTO "app"."vouchers" ("company_id", "voucher_type", "voucher_date", "narration", "created_by", "is_year_end_closing")
  VALUES (p_company, v."voucher_type", p_date, left('Reversal of ' || v."number" || ': ' || p_reason, 500), "app"."current_user_id"(), v."is_year_end_closing")
  RETURNING "id" INTO v_new;
  INSERT INTO "app"."voucher_lines" ("company_id", "voucher_id", "line_no", "ledger_id", "debit", "credit", "narration")
  SELECT p_company, v_new, l."line_no", l."ledger_id", l."credit", l."debit", l."narration"
    FROM "app"."voucher_lines" l WHERE l."voucher_id" = v."id" AND l."company_id" = p_company ORDER BY l."line_no";
  v_number := "app"."post_voucher_core"(p_company, v_new, true); -- a retired ledger must not make a correction impossible
  INSERT INTO "app"."voucher_reversals" ("company_id", "original_id", "reversal_id", "reason", "reversed_by")
  VALUES (p_company, v."id", v_new, p_reason, "app"."current_user_id"());
  RETURN v_new;
END
$$;

-- The year-end closing journal (treatment `close_to_reserves` only). Needs fy.manage AND vouchers.post. One voucher,
-- dated the last day of the year, posted and the year locked in ONE transaction. A repeated call with the same key
-- returns the voucher the first call created. Only active ledgers of a liability-class group can receive the result.
CREATE FUNCTION "app"."close_year_to_reserves"(p_company uuid, p_fy uuid, p_reserves_ledger uuid, p_key text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('fy.manage');
  v_key text := nullif(btrim(coalesce(p_key, '')), '');
  v_fy record;
  v_treatment text;
  v_active boolean;
  v_nature text;
  v_existing uuid;
  v_id uuid;
  v_number text;
  v_row record;
  v_ledgers uuid[] := ARRAY[]::uuid[];
  v_nets numeric[] := ARRAY[]::numeric[];
  v_count integer := 0;
  v_debits numeric := 0;
  v_credits numeric := 0;
  v_profit numeric;
  i integer;
BEGIN
  PERFORM "app"."assert_actor"('vouchers.post');
  IF p_company IS NULL OR p_company <> v_company THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF p_fy IS NULL OR p_reserves_ledger IS NULL THEN
    RAISE EXCEPTION 'kg_invalid_argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_key IS NOT NULL AND v_key !~ '^[A-Za-z0-9_-]{8,64}$' THEN
    RAISE EXCEPTION 'kg_invalid_argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- The year row lock makes a double click or two sessions take turns; postings into the year wait for it as well.
  SELECT f."id", f."label", f."start_date", f."end_date", f."status" INTO v_fy
    FROM "app"."financial_years" f WHERE f."id" = p_fy AND f."company_id" = v_company FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  -- The shared lock on the policy row stops a change of treatment while this closing is in flight.
  SELECT p."year_end_treatment" INTO v_treatment FROM "app"."company_policies" p WHERE p."company_id" = v_company FOR SHARE;
  IF v_treatment IS DISTINCT FROM 'close_to_reserves' THEN
    RAISE EXCEPTION 'kg_closing_not_enabled' USING ERRCODE = 'check_violation';
  END IF;
  IF v_key IS NOT NULL THEN
    SELECT x."id" INTO v_existing FROM "app"."vouchers" x WHERE x."company_id" = v_company AND x."idempotency_key" = v_key;
    IF FOUND THEN
      IF EXISTS (SELECT 1 FROM "app"."vouchers" x
                  WHERE x."id" = v_existing AND x."is_year_end_closing" AND x."status" = 'posted' AND x."voucher_date" = v_fy."end_date") THEN
        RETURN v_existing;
      END IF;
      RAISE EXCEPTION 'kg_conflict' USING ERRCODE = 'unique_violation';
    END IF;
  END IF;
  IF v_fy."status" <> 'open' THEN
    RAISE EXCEPTION 'kg_fy_locked' USING ERRCODE = 'check_violation';
  END IF;
  -- The checklist, enforced here as well: no draft dated in the year (it could never be posted once the year is locked)
  -- and the next financial year exists.
  IF EXISTS (SELECT 1 FROM "app"."vouchers" x
              WHERE x."company_id" = v_company AND x."status" = 'draft'
                AND x."voucher_date" BETWEEN v_fy."start_date" AND v_fy."end_date") THEN
    RAISE EXCEPTION 'kg_drafts_in_year' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "app"."financial_years" n
                  WHERE n."company_id" = v_company AND n."start_date" = v_fy."end_date" + 1) THEN
    RAISE EXCEPTION 'kg_next_year_missing' USING ERRCODE = 'check_violation';
  END IF;
  -- The reserves ledger: an ACTIVE ledger of this company, in a liability-class group (capital is part of that class).
  SELECT g."is_active", a."nature" INTO v_active, v_nature
    FROM "app"."ledgers" g JOIN "app"."account_groups" a ON a."company_id" = g."company_id" AND a."id" = g."group_id"
   WHERE g."id" = p_reserves_ledger AND g."company_id" = v_company;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF NOT v_active THEN
    RAISE EXCEPTION 'kg_ledger_inactive' USING ERRCODE = 'check_violation';
  END IF;
  IF v_nature <> 'liability' THEN
    RAISE EXCEPTION 'kg_invalid_reserves_ledger' USING ERRCODE = 'check_violation';
  END IF;

  -- The net POSTED amount of every income and expense ledger inside the year, never counting a draft, a discarded
  -- voucher or any closing voucher (an earlier closing, or the reversal of one). Exact numeric; one pass.
  FOR v_row IN
    SELECT l."ledger_id" AS ledger_id, sum(l."debit") - sum(l."credit") AS net
      FROM "app"."voucher_lines" l
      JOIN "app"."vouchers" x ON x."company_id" = l."company_id" AND x."id" = l."voucher_id"
      JOIN "app"."ledgers" g ON g."company_id" = l."company_id" AND g."id" = l."ledger_id"
      JOIN "app"."account_groups" a ON a."company_id" = g."company_id" AND a."id" = g."group_id"
     WHERE l."company_id" = v_company AND x."status" = 'posted' AND NOT x."is_year_end_closing"
       AND x."voucher_date" BETWEEN v_fy."start_date" AND v_fy."end_date"
       AND a."nature" IN ('income', 'expense')
     GROUP BY l."ledger_id", g."name"
    HAVING sum(l."debit") - sum(l."credit") <> 0
     ORDER BY g."name", l."ledger_id"
  LOOP
    v_count := v_count + 1;
    IF v_count > 199 THEN
      RAISE EXCEPTION 'kg_too_many_closing_lines' USING ERRCODE = 'program_limit_exceeded';
    END IF;
    v_ledgers := array_append(v_ledgers, v_row.ledger_id);
    v_nets := array_append(v_nets, v_row.net);
    IF v_row.net < 0 THEN
      v_debits := v_debits - v_row.net;
    ELSE
      v_credits := v_credits + v_row.net;
    END IF;
  END LOOP;
  IF v_count = 0 THEN
    RAISE EXCEPTION 'kg_nothing_to_close' USING ERRCODE = 'check_violation';
  END IF;

  INSERT INTO "app"."vouchers" ("company_id", "voucher_type", "voucher_date", "narration", "idempotency_key", "created_by", "is_year_end_closing")
  VALUES (v_company, 'journal', v_fy."end_date", 'Year-end closing journal for ' || v_fy."label", v_key, "app"."current_user_id"(), true)
  RETURNING "id" INTO v_id;
  -- One line per ledger that brings it to zero: a credit balance (income) is debited, a debit balance (expense) is credited.
  FOR i IN 1 .. v_count LOOP
    INSERT INTO "app"."voucher_lines" ("company_id", "voucher_id", "line_no", "ledger_id", "debit", "credit")
    VALUES (v_company, v_id, i, v_ledgers[i],
            (CASE WHEN v_nets[i] < 0 THEN -v_nets[i] ELSE 0 END)::numeric(18,2),
            (CASE WHEN v_nets[i] > 0 THEN v_nets[i] ELSE 0 END)::numeric(18,2));
  END LOOP;
  -- The balancing line: the profit (credit) or the loss (debit) of the year goes to the reserves ledger. When income and
  -- expense cancel exactly the voucher already balances and carries no reserves line.
  v_profit := v_debits - v_credits;
  IF v_profit <> 0 THEN
    INSERT INTO "app"."voucher_lines" ("company_id", "voucher_id", "line_no", "ledger_id", "debit", "credit", "narration")
    VALUES (v_company, v_id, v_count + 1, p_reserves_ledger,
            (CASE WHEN v_profit < 0 THEN -v_profit ELSE 0 END)::numeric(18,2),
            (CASE WHEN v_profit > 0 THEN v_profit ELSE 0 END)::numeric(18,2),
            'Result of the year carried to reserves');
  END IF;
  v_number := "app"."post_voucher_core"(v_company, v_id, true); -- a retired income or expense ledger with a balance must not block the close
  UPDATE "app"."financial_years"
     SET "status" = 'locked', "status_reason" = 'Closed by year-end closing journal ' || v_number,
         "status_changed_at" = clock_timestamp(), "status_changed_by" = "app"."current_user_id"()
   WHERE "id" = p_fy AND "company_id" = v_company;
  PERFORM "app"."record_audit_event"('fy.closed_to_reserves', 'financial_years', p_fy::text,
            jsonb_build_object('voucher_id', v_id, 'voucher_number', v_number, 'reserves_ledger_id', p_reserves_ledger, 'closing_lines', v_count));
  RETURN v_id;
END
$$;

REVOKE ALL ON FUNCTION
  "app"."set_company_policy"(uuid, text, text), "app"."reverse_voucher_core"(uuid, uuid, text, date, boolean),
  "app"."close_year_to_reserves"(uuid, uuid, uuid, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "app"."set_company_policy"(uuid, text, text), "app"."close_year_to_reserves"(uuid, uuid, uuid, text)
  TO app_runtime;
COMMENT ON FUNCTION "app"."set_company_policy"(uuid, text, text) IS
  'SECURITY DEFINER (owner app_definer, search_path empty): chooses one policy of the CURRENT company (the company argument must equal it); needs company.update; every value is checked against its setting; the year-end treatment cannot change once a year is locked or a closing voucher exists. Phase 6c, D-061.';
COMMENT ON FUNCTION "app"."reverse_voucher_core"(uuid, uuid, text, date, boolean) IS
  'SECURITY DEFINER INTERNAL (owner app_definer, search_path empty, no EXECUTE for anyone but definer functions): the single reversal body used by reverse_voucher and by the re-open of a year closed to reserves. Phase 6c, D-061.';
COMMENT ON FUNCTION "app"."close_year_to_reserves"(uuid, uuid, uuid, text) IS
  'SECURITY DEFINER: posts the year-end closing journal of a financial year of the CURRENT company (treatment close_to_reserves) and locks the year atomically; needs fy.manage and vouchers.post; idempotent per key. Phase 6c, D-061.';

ALTER FUNCTION "app"."set_company_policy"(uuid, text, text) OWNER TO app_definer;
ALTER FUNCTION "app"."reverse_voucher_core"(uuid, uuid, text, date, boolean) OWNER TO app_definer;
ALTER FUNCTION "app"."close_year_to_reserves"(uuid, uuid, uuid, text) OWNER TO app_definer;

-- ===== 4. Functions this feature changes (re-created as app_definer; ACL and comments are kept) ===============
SET ROLE app_definer;

-- from 20261201000000_ca_register_bounds. The ONLY change: the company also gets its policy row (defaults).
CREATE OR REPLACE FUNCTION "app"."create_company"(p_name text, p_legal_name text, p_fy_start_month integer, p_books_begin_date date)
  RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_user uuid := "app"."current_user_id"();
  v_name text := btrim(p_name);
  v_legal text := nullif(btrim(coalesce(p_legal_name, '')), '');
  v_company uuid;
  v_owner uuid;
BEGIN
  IF v_user IS NULL OR NOT EXISTS (SELECT 1 FROM "app"."users" u WHERE u."id" = v_user AND u."is_active") THEN
    RAISE EXCEPTION 'kg_not_authenticated' USING ERRCODE = 'invalid_authorization_specification';
  END IF;
  IF v_name IS NULL OR length(v_name) NOT BETWEEN 1 AND 200 OR v_name ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'kg_invalid_name' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_legal IS NOT NULL AND (length(v_legal) > 200 OR v_legal ~ '[[:cntrl:]]') THEN
    RAISE EXCEPTION 'kg_invalid_legal_name' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_fy_start_month IS NULL OR p_fy_start_month NOT BETWEEN 1 AND 12 THEN
    RAISE EXCEPTION 'kg_invalid_fy_start_month' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- Sanity bounds only (typo guard), not an accounting rule.
  IF p_books_begin_date IS NOT NULL AND p_books_begin_date NOT BETWEEN DATE '2000-01-01' AND DATE '2100-12-31' THEN
    RAISE EXCEPTION 'kg_invalid_books_begin_date' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM pg_advisory_xact_lock(1002, hashtext(v_user::text));
  IF (SELECT count(*) FROM "app"."memberships" m
        WHERE m."user_id" = v_user AND m."status" = 'active' AND "app"."is_owner_role"(m."role_id")) >= 10 THEN
    RAISE EXCEPTION 'kg_limit_reached' USING ERRCODE = 'program_limit_exceeded';
  END IF;

  SELECT r."id" INTO v_owner FROM "app"."roles" r WHERE r."company_id" IS NULL AND r."name" = 'Owner';
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;

  INSERT INTO "app"."companies" ("name", "legal_name", "fy_start_month", "books_begin_date")
  VALUES (v_name, v_legal, p_fy_start_month::smallint, p_books_begin_date)
  RETURNING "id" INTO v_company;
  INSERT INTO "app"."memberships" ("company_id", "user_id", "role_id", "status")
  VALUES (v_company, v_user, v_owner, 'active');
  INSERT INTO "app"."company_policies" ("company_id") VALUES (v_company);
  RETURN v_company;
END
$$;

-- from 20261201000000_ca_register_bounds. The ONLY changes: locking a year is refused while the company's treatment is
-- `close_to_reserves` (the year-end closing journal locks it instead), and re-opening a locked year also reverses the
-- closing voucher of that year, if it has a live one, in the same transaction (a normal reversal linked to it, dated the
-- closing day, which lies inside the year that was just re-opened). The permission is the re-open permission (fy.unlock).
CREATE OR REPLACE FUNCTION "app"."set_financial_year_status"(p_id uuid, p_status text, p_reason text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid;
  v_current text;
  v_start date;
  v_end date;
  v_treatment text;
  v_closing uuid;
  v_closing_date date;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('open', 'locked') THEN
    RAISE EXCEPTION 'kg_invalid_status' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_company := "app"."assert_actor"(CASE p_status WHEN 'locked' THEN 'fy.manage' ELSE 'fy.unlock' END);
  IF v_reason IS NOT NULL AND (length(v_reason) > 500 OR v_reason ~ '[[:cntrl:]]') THEN
    RAISE EXCEPTION 'kg_invalid_reason' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_status = 'open' AND (v_reason IS NULL OR length(v_reason) < 30) THEN
    RAISE EXCEPTION 'kg_reason_required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT f."status", f."start_date", f."end_date" INTO v_current, v_start, v_end
    FROM "app"."financial_years" f WHERE f."id" = p_id AND f."company_id" = v_company FOR UPDATE;
  IF v_current IS NULL THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_current <> p_status THEN
    IF p_status = 'locked' THEN
      -- The shared lock on the policy row makes this lock and a change of treatment take turns.
      SELECT p."year_end_treatment" INTO v_treatment FROM "app"."company_policies" p WHERE p."company_id" = v_company FOR SHARE;
      IF v_treatment = 'close_to_reserves' THEN
        RAISE EXCEPTION 'kg_closing_required' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    UPDATE "app"."financial_years"
       SET "status" = p_status, "status_reason" = v_reason,
           "status_changed_at" = clock_timestamp(), "status_changed_by" = "app"."current_user_id"()
     WHERE "id" = p_id;
    IF p_status = 'open' THEN
      -- The live closing voucher of the year: posted, inside the year, neither reversed nor itself a reversal.
      SELECT x."id", x."voucher_date" INTO v_closing, v_closing_date
        FROM "app"."vouchers" x
       WHERE x."company_id" = v_company AND x."is_year_end_closing" AND x."status" = 'posted'
         AND x."voucher_date" BETWEEN v_start AND v_end
         AND NOT EXISTS (SELECT 1 FROM "app"."voucher_reversals" r WHERE r."original_id" = x."id")
         AND NOT EXISTS (SELECT 1 FROM "app"."voucher_reversals" r WHERE r."reversal_id" = x."id")
       ORDER BY x."posted_at" DESC, x."id"
       LIMIT 1
         FOR UPDATE OF x;
      IF FOUND THEN
        PERFORM "app"."reverse_voucher_core"(v_company, v_closing, v_reason, v_closing_date, true);
      END IF;
    END IF;
  END IF;
END
$$;

-- from 20261130020000_vouchers_and_posting. The ONLY change: the validation stays here and the work moves to the
-- internal core, which also refuses a year-end closing voucher (it is reversed only by re-opening its year).
CREATE OR REPLACE FUNCTION "app"."reverse_voucher"(p_id uuid, p_reason text, p_date date) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('vouchers.reverse');
  v_reason text := btrim(coalesce(p_reason, ''));
BEGIN
  IF length(v_reason) < 5 OR length(v_reason) > 500 OR v_reason ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'kg_reason_required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_date IS NULL OR p_date < DATE '2000-01-01' OR p_date > DATE '2100-12-31' THEN
    RAISE EXCEPTION 'kg_invalid_date' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN "app"."reverse_voucher_core"(v_company, p_id, v_reason, p_date, false);
END
$$;

-- from 20261201020000_invoices. The ONLY change: a year-end closing voucher (and the reversal of one) never gets a
-- replacement draft: it is re-done by re-opening its year and closing it again.
CREATE OR REPLACE FUNCTION "app"."create_replacement_draft"(p_original_id uuid) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('vouchers.create');
  v "app"."vouchers"%ROWTYPE;
  v_new uuid;
  v_copied integer;
BEGIN
  SELECT * INTO v FROM "app"."vouchers" x WHERE x."id" = p_original_id AND x."company_id" = v_company FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v."status" <> 'posted' THEN
    RAISE EXCEPTION 'kg_not_reversible' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "app"."voucher_reversals" r WHERE r."original_id" = v."id") THEN
    RAISE EXCEPTION 'kg_original_not_reversed' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM "app"."voucher_reversals" r WHERE r."reversal_id" = v."id") THEN
    RAISE EXCEPTION 'kg_not_reversible' USING ERRCODE = 'check_violation';
  END IF;
  IF v."is_year_end_closing" THEN
    RAISE EXCEPTION 'kg_closing_voucher_protected' USING ERRCODE = 'check_violation';
  END IF;
  BEGIN
    INSERT INTO "app"."vouchers" ("company_id", "voucher_type", "voucher_date", "narration", "replaces_voucher_id", "created_by")
    VALUES (v_company, v."voucher_type", v."voucher_date", v."narration", v."id", "app"."current_user_id"())
    RETURNING "id" INTO v_new;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'kg_replacement_exists' USING ERRCODE = 'unique_violation';
  END;
  INSERT INTO "app"."voucher_lines" ("company_id", "voucher_id", "line_no", "ledger_id", "debit", "credit", "narration")
  SELECT v_company, v_new, l."line_no", l."ledger_id", l."debit", l."credit", l."narration"
    FROM "app"."voucher_lines" l WHERE l."voucher_id" = v."id" AND l."company_id" = v_company ORDER BY l."line_no";
  IF v."voucher_type" IN ('sales', 'purchase') THEN
    INSERT INTO "app"."invoices" ("voucher_id", "company_id", "kind", "party_ledger_id", "due_date", "party_reference", "notes", "subtotal", "round_off", "total")
    SELECT v_new, i."company_id", i."kind", i."party_ledger_id", i."due_date", i."party_reference", i."notes", i."subtotal", i."round_off", i."total"
      FROM "app"."invoices" i WHERE i."voucher_id" = v."id" AND i."company_id" = v_company;
    GET DIAGNOSTICS v_copied = ROW_COUNT;
    IF v_copied <> 1 THEN
      RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
    END IF;
    INSERT INTO "app"."invoice_lines" ("voucher_id", "line_no", "company_id", "description", "quantity", "rate", "amount", "ledger_id")
    SELECT v_new, n."line_no", n."company_id", n."description", n."quantity", n."rate", n."amount", n."ledger_id"
      FROM "app"."invoice_lines" n WHERE n."voucher_id" = v."id" AND n."company_id" = v_company ORDER BY n."line_no";
  END IF;
  RETURN v_new;
END
$$;

RESET ROLE;
REVOKE CREATE ON SCHEMA "app" FROM app_definer;
