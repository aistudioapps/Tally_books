-- The audit trail the Chartered Accountant described, and the retention date (D-063). Runs as `app_owner`.
-- Built to the CA's description (relayed by the owner on 2026-12-08); not a statement of legal compliance.
--   1. `audit_log.actor_name`: the actor's display name AT THE MOMENT of the event, a snapshot (a later rename never
--      rewrites history; rows written before this migration stay NULL: the log is immutable and nothing is backfilled).
--   2. `audit_capture()` and `record_audit_event()` write that snapshot. Everything else about them is unchanged: the
--      owner, the empty search_path, the ACL, the comment and every exclusion argument (users e-mail and full name,
--      invitations token hash, auth_settings key material stay OUT of the images).
--   3. `financial_years.audit_report_issued_on`: the date the audit report of a locked year was issued, the start of the
--      retention period, and `app.set_audit_report_date()` to record or correct it (audited by the existing trigger).
-- Retention itself is information only: nothing here deletes, archives or purges anything.

-- ===== 1. The actor's name, as a snapshot ================================================================
-- ADD COLUMN and ADD CONSTRAINT are not row changes, so the append-only trigger (UPDATE/DELETE/TRUNCATE) is not involved.
ALTER TABLE "app"."audit_log" ADD COLUMN "actor_name" TEXT;
ALTER TABLE "app"."audit_log" ADD CONSTRAINT "audit_log_actor_name_valid"
  CHECK ("actor_name" IS NULL OR length("actor_name") BETWEEN 1 AND 200);
COMMENT ON COLUMN "app"."audit_log"."actor_name" IS
  'The display name of the acting user (users.full_name) at the moment of the event: a snapshot, never rewritten. NULL for the system, for a user without a name, and for rows written before D-063. No e-mail address is ever stored here.';

-- ===== 2. The audit-report date of a financial year ======================================================
-- Bounds are the books own (2000-01-01 .. 2100-12-31, CA-03). The date is set only through the function below, which
-- accepts a locked year only; the definer role may change this one column and nothing else of the year.
ALTER TABLE "app"."financial_years" ADD COLUMN "audit_report_issued_on" DATE;
ALTER TABLE "app"."financial_years" ADD CONSTRAINT "financial_years_audit_report_date_sane"
  CHECK ("audit_report_issued_on" IS NULL OR "audit_report_issued_on" BETWEEN DATE '2000-01-01' AND DATE '2100-12-31');
GRANT UPDATE ("audit_report_issued_on") ON "app"."financial_years" TO app_definer;

-- owner app_definer | SET search_path = '' | schema-qualified | permission re-checked here | company from the verified
-- context (the company argument must EQUAL it) | EXECUTE only app_runtime | no dynamic SQL.
-- Records or CORRECTS the date; only a LOCKED year is accepted. A change is allowed and is kept in the audit log by the
-- financial-year trigger (before and after image), so a corrected date never erases the earlier one.
CREATE FUNCTION "app"."set_audit_report_date"(p_company uuid, p_fy uuid, p_date date) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('fy.manage');
  v_status text;
  v_current date;
BEGIN
  IF p_company IS NULL OR p_company <> v_company THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF p_date IS NULL OR p_date NOT BETWEEN DATE '2000-01-01' AND DATE '2100-12-31' THEN
    RAISE EXCEPTION 'kg_invalid_date' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT f."status", f."audit_report_issued_on" INTO v_status, v_current
    FROM "app"."financial_years" f WHERE f."id" = p_fy AND f."company_id" = v_company FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_status <> 'locked' THEN
    RAISE EXCEPTION 'kg_fy_not_locked' USING ERRCODE = 'check_violation';
  END IF;
  IF v_current IS DISTINCT FROM p_date THEN
    UPDATE "app"."financial_years" SET "audit_report_issued_on" = p_date WHERE "id" = p_fy;
  END IF;
END
$$;
REVOKE ALL ON FUNCTION "app"."set_audit_report_date"(uuid, uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "app"."set_audit_report_date"(uuid, uuid, date) TO app_runtime;
COMMENT ON FUNCTION "app"."set_audit_report_date"(uuid, uuid, date) IS
  'SECURITY DEFINER (owner app_definer, search_path empty): records or corrects the date the audit report of a LOCKED financial year of the CURRENT company was issued (the start of the retention period); needs fy.manage; the change is audited by the financial-year trigger. Information only: nothing is deleted. D-063.';

-- ===== 3. Hand-over of the new function, and the two functions this feature changes ======================
GRANT CREATE ON SCHEMA "app" TO app_definer;
ALTER FUNCTION "app"."set_audit_report_date"(uuid, uuid, date) OWNER TO app_definer;

-- The replaced functions are owned by app_definer: they are re-created as that role (app_owner may SET ROLE to it, exactly
-- as migrations 20261130010000, 20261201000000 and 20261201020000 do); their ACL and comments are kept by CREATE OR REPLACE.
SET ROLE app_definer;

-- from 20261201020000_invoices. The ONLY change: the row also records the actor's display name at this moment
-- (`actor_name`). `app.users` is readable by app_definer (policy users_definer_read); a missing user or an empty name gives NULL.
CREATE OR REPLACE FUNCTION "app"."audit_capture"() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_old jsonb;
  v_new jsonb;
  v_row jsonb;
  v_company uuid;
  v_col text;
  v_actor uuid := "app"."current_user_id"();
  v_actor_name text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_new := to_jsonb(NEW); v_row := v_new;
  ELSIF TG_OP = 'UPDATE' THEN
    v_old := to_jsonb(OLD); v_new := to_jsonb(NEW); v_row := v_new;
  ELSE
    v_old := to_jsonb(OLD); v_row := v_old;
  END IF;
  IF TG_NARGS > 0 THEN  -- TG_ARGV is NULL, not empty, when the trigger has no arguments
    FOREACH v_col IN ARRAY TG_ARGV LOOP
      v_old := v_old - v_col;
      v_new := v_new - v_col;
    END LOOP;
  END IF;
  IF TG_OP = 'UPDATE' AND v_old = v_new THEN
    RETURN NULL; -- nothing that is recorded changed
  END IF;
  v_company := CASE TG_TABLE_NAME
    WHEN 'companies' THEN (v_row ->> 'id')::uuid
    WHEN 'users' THEN NULL
    ELSE (v_row ->> 'company_id')::uuid
  END;
  IF v_actor IS NOT NULL THEN
    SELECT nullif(left(btrim(u."full_name"), 200), '') INTO v_actor_name FROM "app"."users" u WHERE u."id" = v_actor;
  END IF;
  INSERT INTO "app"."audit_log" ("company_id", "actor_user_id", "actor_name", "source", "action", "entity_type", "entity_id", "before", "after")
  VALUES (v_company, v_actor, v_actor_name, 'trigger', lower(TG_OP), TG_TABLE_NAME, coalesce(v_row ->> 'id', v_row ->> 'voucher_id'), v_old, v_new);
  RETURN NULL;
END
$$;

-- from 20261129000000_audit_and_permissions. The ONLY change: the row also records the actor's display name.
CREATE OR REPLACE FUNCTION "app"."record_audit_event"(p_action text, p_entity_type text, p_entity_id text, p_details jsonb)
  RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_user uuid := "app"."current_user_id"();
  v_company uuid := "app"."current_company_id"();
  v_actor_name text;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'kg_not_authenticated' USING ERRCODE = 'invalid_authorization_specification';
  END IF;
  IF v_company IS NOT NULL AND NOT "app"."is_member"(v_company) THEN
    RAISE EXCEPTION 'kg_forbidden' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT nullif(left(btrim(u."full_name"), 200), '') INTO v_actor_name FROM "app"."users" u WHERE u."id" = v_user;
  INSERT INTO "app"."audit_log" ("company_id", "actor_user_id", "actor_name", "source", "action", "entity_type", "entity_id", "details")
  VALUES (v_company, v_user, v_actor_name, 'app', p_action, p_entity_type, p_entity_id, coalesce(p_details, '{}'::jsonb));
END
$$;

RESET ROLE;
REVOKE CREATE ON SCHEMA "app" FROM app_definer;
