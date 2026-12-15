-- Application-held TOTP second factor (Neon Auth has no MFA of its own; decision D-0xx "TOTP held by the application").
-- One row per user. The TOTP seed is stored ENCRYPTED by the application (AES-256-GCM, key outside the database, bound
-- to the user id), so a database dump or a read of this table does not yield working seeds. This table never holds a
-- plaintext secret, a session or a recovery code.

CREATE TABLE "app"."user_totp" (
  "user_id"           UUID         NOT NULL,
  "secret_ciphertext" TEXT         NOT NULL,
  "status"            TEXT         NOT NULL DEFAULT 'pending',
  -- The last accepted 30-second step: a code can be used once (replay guard), enforced by an atomic UPDATE.
  "last_used_step"    BIGINT,
  "failed_attempts"   INTEGER      NOT NULL DEFAULT 0,
  "locked_until"      TIMESTAMPTZ(6),
  "created_at"        TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "verified_at"       TIMESTAMPTZ(6),
  CONSTRAINT "user_totp_pkey" PRIMARY KEY ("user_id"),
  CONSTRAINT "user_totp_status_valid" CHECK ("status" IN ('pending', 'verified')),
  CONSTRAINT "user_totp_failed_nonneg" CHECK ("failed_attempts" >= 0),
  CONSTRAINT "user_totp_verified_has_time" CHECK ("status" <> 'verified' OR "verified_at" IS NOT NULL)
);
ALTER TABLE "app"."user_totp"
  ADD CONSTRAINT "user_totp_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app"."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A verified factor can never be replaced or downgraded from a session (an aal1 session must not be able to swap the
-- second factor for its own seed). Only the counters and the replay step may change once verified; a pending factor may
-- be replaced (re-enrolment) and becomes verified exactly once.
CREATE FUNCTION "app"."user_totp_guard"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ''
  AS $$
BEGIN
  IF OLD."status" = 'verified' AND (
       NEW."user_id" IS DISTINCT FROM OLD."user_id"
    OR NEW."secret_ciphertext" IS DISTINCT FROM OLD."secret_ciphertext"
    OR NEW."status" IS DISTINCT FROM OLD."status"
    OR NEW."verified_at" IS DISTINCT FROM OLD."verified_at"
  ) THEN
    RAISE EXCEPTION 'a verified two-step factor cannot be changed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER "user_totp_guard" BEFORE UPDATE ON "app"."user_totp"
  FOR EACH ROW EXECUTE FUNCTION "app"."user_totp_guard"();

-- Row-level security: a user sees and writes only their own row (a guardrail against application mistakes, SD-02).
ALTER TABLE "app"."user_totp" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app"."user_totp" FORCE ROW LEVEL SECURITY;
CREATE POLICY "user_totp_select_self" ON "app"."user_totp" FOR SELECT TO app_runtime
  USING ("user_id" = "app"."current_user_id"());
CREATE POLICY "user_totp_insert_self" ON "app"."user_totp" FOR INSERT TO app_runtime
  WITH CHECK ("user_id" = "app"."current_user_id"() AND "status" = 'pending');
CREATE POLICY "user_totp_update_self" ON "app"."user_totp" FOR UPDATE TO app_runtime
  USING ("user_id" = "app"."current_user_id"()) WITH CHECK ("user_id" = "app"."current_user_id"());

-- Least privilege: no DELETE or TRUNCATE (SD-05). UPDATE is limited to the columns the flow changes.
GRANT SELECT, INSERT ON "app"."user_totp" TO app_runtime;
GRANT UPDATE ("secret_ciphertext", "status", "last_used_step", "failed_attempts", "locked_until", "verified_at")
  ON "app"."user_totp" TO app_runtime;

COMMENT ON TABLE "app"."user_totp" IS
  'Application-held TOTP factor. secret_ciphertext is AES-256-GCM (v1.<iv>.<tag>.<ct>), bound to user_id; the key lives outside the database. A verified row is immutable except the counters (trigger user_totp_guard).';
