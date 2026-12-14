-- Phase 4, migration 1 (D-065; docs/features/4-gst.md): GST on sales invoices and purchase bills. Runs as `app_owner`.
-- THE FRAME (written on every GST screen too): no Chartered Accountant has specified GST for this product. This is the
-- STATUTORY STRUCTURE as understood by the builder: CGST + SGST inside a state, IGST between states, tax calculated on the
-- taxable value at a rate the company enters. Every legal input (the registration, the state, the GSTIN, each rate, each
-- HSN/SAC code) is COMPANY DATA: no rate, no code and no registration is built into the program. A Chartered Accountant must
-- verify it before any return is filed from it. NOT CA-verified.
--
-- WHAT THIS MIGRATION ADDS
--   * `gst_registration` (type regular | composition | unregistered, optional GSTIN, state), `gst_settings` (six ledgers
--     chosen by the company), `tax_rates` (entered by the company; nothing is seeded; the percentage never changes once
--     created), `party_tax_details` (optional GSTIN and state of a party), `invoice_tax_lines` (the tax of an invoice per rate);
--   * new columns on `invoices` (tax total, the GST snapshot taken when the invoice is saved), `invoice_lines` (tax rate, its
--     percentage, the HSN/SAC code, and the line's own tax under the per-line option) and `items` (HSN/SAC, default rate);
--   * `voucher_lines.line_kind` gains `'tax'`: the CGST/SGST/IGST postings of an invoice, written by `save_invoice_draft`,
--     shown in ledger statements, included in the invoice total, never edited (the voucher is immutable once posted);
--   * `save_invoice_draft` (a tenth, optional argument: the place of supply) and `create_replacement_draft` are re-created.
-- THE ONLY TAX RULES (everything else is a question for the Chartered Accountant, see docs/features/4-gst.md):
--   1. Tax can be charged only when the company is `regular` AND has a GSTIN; otherwise a line may not carry a rate and the
--      invoice is exactly today's plain invoice. A line without a rate is simply untaxed.
--   2. Place of supply defaults to the party's state, else the company's. Same state as the company: CGST and SGST, each at
--      HALF the rate; any other state: IGST at the full rate. No export, SEZ, reverse charge, composition purchase, exempt.
--   3. Taxable value of a line = its amount (quantity x rate, exact to the paisa, CA-12, unchanged). `tax_rounding`:
--      invoice_total_only: tax is worked out ONCE PER RATE on the sum of that rate's taxable values; each resulting amount
--        (CGST, SGST or IGST) is rounded half up to the paisa;
--      per_tax_line: the tax of EACH LINE is rounded half up to the paisa and the invoice tax is the sum of those.
--      In both, CGST and SGST are equal (the half-rate tax, rounded half up), so CGST + SGST can differ from the full-rate tax
--      by one paisa. Tax is stored to the paisa, so this is the one place a tax amount is rounded to two decimals.
--      Only the FINAL invoice total is then rounded to the whole rupee (CA-12: exactly .50 up) with the Round Off ledger.
--   4. Posting. Sales: Dr party (taxable + tax, then Round Off as today), Cr each line's ledger (taxable), Cr output CGST /
--      SGST / IGST. Purchases: Dr each line's ledger or the Inventory ledger (taxable), Dr input CGST / SGST / IGST, Cr party.
--      No input-credit eligibility, blocking or reversal rules. The stock cost pair is unaffected by tax.
-- ALL arithmetic is exact `numeric` in SQL, never a float. No comment INSIDE a function body may use the words that the
-- review gate looks for as SQL (from, join, execute, update, insert into ...), so those comments are worded around them.

-- ===== 1. The fixed list of GST state and union territory codes =============================================
-- The codes as published on the GSTN e-invoice portal's master-code page (checked 2026-12-09) with 99 added as the brief names
-- it: 01-27, 29-38, 97 and 99. Code 28 (the former Andhra Pradesh code) is NOT in that list and is not accepted. The same list
-- is the TypeScript constant in src/lib/gst/states.ts; a database test compares the two.
CREATE FUNCTION "app"."is_gst_state_code"(p_code text) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path = ''
  AS $$
  SELECT coalesce(p_code IN (
    '01','02','03','04','05','06','07','08','09','10','11','12','13','14','15','16','17','18','19','20',
    '21','22','23','24','25','26','27','29','30','31','32','33','34','35','36','37','38','97','99'), false)
$$;

-- Tax on a taxable value at a rate, rounded HALF UP to the paisa, in exact integer arithmetic (a quotient of numerics has
-- limited digits and must not be rounded). `p_half` = the half-rate tax of CGST or SGST. Zero for anything not positive.
-- taxable x rate / 100 (or / 200), where the taxable value has at most two decimals and the rate at most three.
CREATE FUNCTION "app"."gst_tax_amount"(p_taxable numeric, p_rate numeric, p_half boolean) RETURNS numeric
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path = ''
  AS $$
  SELECT CASE
    WHEN p_taxable IS NULL OR p_rate IS NULL OR p_taxable <= 0 OR p_rate <= 0 THEN 0::numeric
    ELSE div(2 * (p_taxable * 100) * (p_rate * 1000) + (CASE WHEN p_half THEN 200000 ELSE 100000 END),
             2 * (CASE WHEN p_half THEN 200000 ELSE 100000 END)) / 100
  END
$$;

-- ===== 2. Line kind 'tax' ===================================================================================
ALTER TABLE "app"."voucher_lines" DROP CONSTRAINT "voucher_lines_kind_valid";
ALTER TABLE "app"."voucher_lines" ADD CONSTRAINT "voucher_lines_kind_valid" CHECK ("line_kind" IN ('normal', 'stock_cost', 'tax'));

-- ===== 3. Tables ============================================================================================
-- The company's registration (one row per company, a row exists only once it was entered).
CREATE TABLE "app"."gst_registration" (
    "company_id" UUID NOT NULL,
    "registration_type" TEXT NOT NULL,
    "gstin" TEXT,
    "state_code" TEXT,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "updated_by" UUID,

    CONSTRAINT "gst_registration_pkey" PRIMARY KEY ("company_id")
);
ALTER TABLE "app"."gst_registration" ADD CONSTRAINT "gst_registration_company_fkey"
  FOREIGN KEY ("company_id") REFERENCES "app"."companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."gst_registration" ADD CONSTRAINT "gst_registration_type_valid"
  CHECK ("registration_type" IN ('regular', 'composition', 'unregistered'));
-- FORMAT only (15 characters); the check digit is NOT validated. The first two digits are the state code.
ALTER TABLE "app"."gst_registration" ADD CONSTRAINT "gst_registration_gstin_valid"
  CHECK ("gstin" IS NULL OR "gstin" ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$');
ALTER TABLE "app"."gst_registration" ADD CONSTRAINT "gst_registration_state_valid"
  CHECK ("state_code" IS NULL OR "app"."is_gst_state_code"("state_code"));
ALTER TABLE "app"."gst_registration" ADD CONSTRAINT "gst_registration_gstin_state"
  CHECK ("gstin" IS NULL OR ("state_code" IS NOT NULL AND substring("gstin" for 2) = "state_code"));

-- The six GST ledgers (a row exists only once they were chosen; all six are chosen together).
CREATE TABLE "app"."gst_settings" (
    "company_id" UUID NOT NULL,
    "output_cgst_ledger_id" UUID NOT NULL,
    "output_sgst_ledger_id" UUID NOT NULL,
    "output_igst_ledger_id" UUID NOT NULL,
    "input_cgst_ledger_id" UUID NOT NULL,
    "input_sgst_ledger_id" UUID NOT NULL,
    "input_igst_ledger_id" UUID NOT NULL,

    CONSTRAINT "gst_settings_pkey" PRIMARY KEY ("company_id")
);
ALTER TABLE "app"."gst_settings" ADD CONSTRAINT "gst_settings_output_cgst_fkey"
  FOREIGN KEY ("company_id", "output_cgst_ledger_id") REFERENCES "app"."ledgers"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."gst_settings" ADD CONSTRAINT "gst_settings_output_sgst_fkey"
  FOREIGN KEY ("company_id", "output_sgst_ledger_id") REFERENCES "app"."ledgers"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."gst_settings" ADD CONSTRAINT "gst_settings_output_igst_fkey"
  FOREIGN KEY ("company_id", "output_igst_ledger_id") REFERENCES "app"."ledgers"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."gst_settings" ADD CONSTRAINT "gst_settings_input_cgst_fkey"
  FOREIGN KEY ("company_id", "input_cgst_ledger_id") REFERENCES "app"."ledgers"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."gst_settings" ADD CONSTRAINT "gst_settings_input_sgst_fkey"
  FOREIGN KEY ("company_id", "input_sgst_ledger_id") REFERENCES "app"."ledgers"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."gst_settings" ADD CONSTRAINT "gst_settings_input_igst_fkey"
  FOREIGN KEY ("company_id", "input_igst_ledger_id") REFERENCES "app"."ledgers"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- The six are six different ledgers (a posting to one must never be confused with another).
ALTER TABLE "app"."gst_settings" ADD CONSTRAINT "gst_settings_distinct" CHECK (
  "output_cgst_ledger_id" <> "output_sgst_ledger_id" AND "output_cgst_ledger_id" <> "output_igst_ledger_id"
  AND "output_cgst_ledger_id" <> "input_cgst_ledger_id" AND "output_cgst_ledger_id" <> "input_sgst_ledger_id"
  AND "output_cgst_ledger_id" <> "input_igst_ledger_id"
  AND "output_sgst_ledger_id" <> "output_igst_ledger_id" AND "output_sgst_ledger_id" <> "input_cgst_ledger_id"
  AND "output_sgst_ledger_id" <> "input_sgst_ledger_id" AND "output_sgst_ledger_id" <> "input_igst_ledger_id"
  AND "output_igst_ledger_id" <> "input_cgst_ledger_id" AND "output_igst_ledger_id" <> "input_sgst_ledger_id"
  AND "output_igst_ledger_id" <> "input_igst_ledger_id"
  AND "input_cgst_ledger_id" <> "input_sgst_ledger_id" AND "input_cgst_ledger_id" <> "input_igst_ledger_id"
  AND "input_sgst_ledger_id" <> "input_igst_ledger_id");

-- The tax rates master: entered by the company, NONE is seeded. The percentage never changes once created.
CREATE TABLE "app"."tax_rates" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "company_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "rate_percent" DECIMAL(6,3) NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" UUID,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by" UUID,

    CONSTRAINT "tax_rates_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "tax_rates_company_id_id_key" ON "app"."tax_rates"("company_id", "id");
CREATE UNIQUE INDEX "tax_rates_company_rate_key" ON "app"."tax_rates"("company_id", "rate_percent");
CREATE UNIQUE INDEX "tax_rates_company_name_key" ON "app"."tax_rates"("company_id", lower("name"));
ALTER TABLE "app"."tax_rates" ADD CONSTRAINT "tax_rates_company_fkey"
  FOREIGN KEY ("company_id") REFERENCES "app"."companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."tax_rates" ADD CONSTRAINT "tax_rates_name_valid"
  CHECK (btrim("name") = "name" AND length("name") BETWEEN 1 AND 40 AND "name" !~ '[[:cntrl:]]');
ALTER TABLE "app"."tax_rates" ADD CONSTRAINT "tax_rates_rate_valid" CHECK ("rate_percent" >= 0 AND "rate_percent" <= 100);

-- The optional GSTIN and state of a party (a ledger marked as a customer or a supplier). No contact details (D-054).
CREATE TABLE "app"."party_tax_details" (
    "company_id" UUID NOT NULL,
    "ledger_id" UUID NOT NULL,
    "gstin" TEXT,
    "state_code" TEXT,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),
    "updated_by" UUID,

    CONSTRAINT "party_tax_details_pkey" PRIMARY KEY ("company_id", "ledger_id")
);
ALTER TABLE "app"."party_tax_details" ADD CONSTRAINT "party_tax_details_ledger_fkey"
  FOREIGN KEY ("company_id", "ledger_id") REFERENCES "app"."ledgers"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."party_tax_details" ADD CONSTRAINT "party_tax_details_gstin_valid"
  CHECK ("gstin" IS NULL OR "gstin" ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$');
ALTER TABLE "app"."party_tax_details" ADD CONSTRAINT "party_tax_details_state_valid"
  CHECK ("state_code" IS NULL OR "app"."is_gst_state_code"("state_code"));
ALTER TABLE "app"."party_tax_details" ADD CONSTRAINT "party_tax_details_gstin_state"
  CHECK ("gstin" IS NULL OR ("state_code" IS NOT NULL AND substring("gstin" for 2) = "state_code"));

-- The tax of one invoice per rate: the taxable value of the lines at that rate and the CGST, SGST and IGST worked out under
-- the company's `tax_rounding` option. Written only by save_invoice_draft (and the replacement copy); immutable once posted.
CREATE TABLE "app"."invoice_tax_lines" (
    "voucher_id" UUID NOT NULL,
    "rate_percent" DECIMAL(6,3) NOT NULL,
    "company_id" UUID NOT NULL,
    "taxable" "app"."money_amount" NOT NULL,
    "cgst" "app"."money_amount" NOT NULL,
    "sgst" "app"."money_amount" NOT NULL,
    "igst" "app"."money_amount" NOT NULL,

    CONSTRAINT "invoice_tax_lines_pkey" PRIMARY KEY ("voucher_id", "rate_percent")
);
ALTER TABLE "app"."invoice_tax_lines" ADD CONSTRAINT "invoice_tax_lines_invoice_fkey"
  FOREIGN KEY ("company_id", "voucher_id") REFERENCES "app"."invoices"("company_id", "voucher_id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."invoice_tax_lines" ADD CONSTRAINT "invoice_tax_lines_valid" CHECK (
  "rate_percent" >= 0 AND "rate_percent" <= 100 AND "taxable" > 0
  AND "cgst" >= 0 AND "sgst" >= 0 AND "igst" >= 0
  AND "cgst" = "sgst"                         -- CGST and SGST are always equal
  AND ("igst" = 0 OR "cgst" = 0));            -- an invoice is intra-state (CGST + SGST) or inter-state (IGST), never both

-- New columns on invoices, invoice lines and items.
ALTER TABLE "app"."invoices" ADD COLUMN "tax_total" "app"."money_amount" NOT NULL DEFAULT 0,
  ADD COLUMN "gst_taxed" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "place_of_supply" TEXT,
  ADD COLUMN "company_gstin" TEXT,
  ADD COLUMN "company_state" TEXT,
  ADD COLUMN "party_gstin" TEXT,
  ADD COLUMN "party_state" TEXT,
  ADD COLUMN "tax_rounding" TEXT;
ALTER TABLE "app"."invoice_lines" ADD COLUMN "tax_rate_id" UUID,
  ADD COLUMN "tax_rate_percent" DECIMAL(6,3),
  ADD COLUMN "hsn_sac" TEXT,
  ADD COLUMN "cgst" "app"."money_amount",
  ADD COLUMN "sgst" "app"."money_amount",
  ADD COLUMN "igst" "app"."money_amount";
ALTER TABLE "app"."items" ADD COLUMN "hsn_sac" TEXT, ADD COLUMN "default_tax_rate_id" UUID;

ALTER TABLE "app"."invoice_lines" ADD CONSTRAINT "invoice_lines_tax_rate_fkey"
  FOREIGN KEY ("company_id", "tax_rate_id") REFERENCES "app"."tax_rates"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."items" ADD CONSTRAINT "items_default_tax_rate_fkey"
  FOREIGN KEY ("company_id", "default_tax_rate_id") REFERENCES "app"."tax_rates"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The invoice: a taxed invoice carries the whole snapshot, an untaxed one none of it (and no tax). The total is now
-- floor(subtotal + tax_total + 0.5) and the round-off the difference; with tax_total = 0 this is EXACTLY the earlier rule.
ALTER TABLE "app"."invoices" DROP CONSTRAINT "invoices_amounts_valid";
ALTER TABLE "app"."invoices" ADD CONSTRAINT "invoices_amounts_valid" CHECK (
  "subtotal" > 0
  AND "tax_total" >= 0
  AND "total" > 0
  AND "total" = floor("subtotal" + "tax_total" + 0.5)
  AND "round_off" = "total" - "subtotal" - "tax_total"
  AND "round_off" BETWEEN -0.49 AND 0.50
);
ALTER TABLE "app"."invoices" ADD CONSTRAINT "invoices_gst_valid" CHECK (
  ("gst_taxed"
    AND "place_of_supply" IS NOT NULL AND "company_gstin" IS NOT NULL AND "company_state" IS NOT NULL
    AND "tax_rounding" IN ('invoice_total_only', 'per_tax_line')
    AND "app"."is_gst_state_code"("place_of_supply") AND "app"."is_gst_state_code"("company_state")
    AND ("party_state" IS NULL OR "app"."is_gst_state_code"("party_state"))
    AND "company_gstin" ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'
    AND ("party_gstin" IS NULL OR "party_gstin" ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'))
  OR (NOT "gst_taxed"
    AND "place_of_supply" IS NULL AND "company_gstin" IS NULL AND "company_state" IS NULL
    AND "party_gstin" IS NULL AND "party_state" IS NULL AND "tax_rounding" IS NULL AND "tax_total" = 0)
);
ALTER TABLE "app"."invoice_lines" ADD CONSTRAINT "invoice_lines_tax_valid" CHECK (
  (("tax_rate_id" IS NULL) = ("tax_rate_percent" IS NULL))
  AND ("tax_rate_percent" IS NULL OR ("tax_rate_percent" >= 0 AND "tax_rate_percent" <= 100))
  AND ("hsn_sac" IS NULL OR "hsn_sac" ~ '^([0-9]{4}|[0-9]{6}|[0-9]{8})$')
  -- the line's own tax exists only under the per-line option: all three amounts or none, on a taxed line, CGST = SGST
  AND (("cgst" IS NULL) = ("sgst" IS NULL) AND ("sgst" IS NULL) = ("igst" IS NULL))
  AND ("cgst" IS NULL OR ("tax_rate_id" IS NOT NULL AND "cgst" >= 0 AND "sgst" >= 0 AND "igst" >= 0
                          AND "cgst" = "sgst" AND ("igst" = 0 OR "cgst" = 0)))
);
ALTER TABLE "app"."items" ADD CONSTRAINT "items_hsn_valid" CHECK ("hsn_sac" IS NULL OR "hsn_sac" ~ '^([0-9]{4}|[0-9]{6}|[0-9]{8})$');

-- ===== 4. Guards and immutability (triggers: they also bind direct SQL) =====================================
-- The percentage of a rate, its id and its company never change (a posted invoice carries its own copy as well).
CREATE FUNCTION "app"."tax_rates_guard"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ''
  AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW."id" <> OLD."id" OR NEW."company_id" <> OLD."company_id" OR NEW."rate_percent" <> OLD."rate_percent") THEN
    RAISE EXCEPTION 'kg_immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER "tax_rates_guard" BEFORE INSERT OR UPDATE ON "app"."tax_rates"
  FOR EACH ROW EXECUTE FUNCTION "app"."tax_rates_guard"();

-- The tax lines of an invoice may be added or removed only while their voucher is a draft; never changed in place.
CREATE FUNCTION "app"."invoice_tax_lines_guard"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ''
  AS $$
DECLARE
  v_status text;
  v_voucher uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD."voucher_id" ELSE NEW."voucher_id" END;
BEGIN
  SELECT v."status" INTO v_status FROM "app"."vouchers" v WHERE v."id" = v_voucher;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'kg_voucher_immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'kg_immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;
CREATE TRIGGER "invoice_tax_lines_guard" BEFORE INSERT OR UPDATE OR DELETE ON "app"."invoice_tax_lines"
  FOR EACH ROW EXECUTE FUNCTION "app"."invoice_tax_lines_guard"();

-- Nothing here is ever deleted or truncated (the reject functions are the engine's own).
CREATE TRIGGER "gst_registration_no_delete" BEFORE DELETE ON "app"."gst_registration"
  FOR EACH ROW EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "gst_registration_no_truncate" BEFORE TRUNCATE ON "app"."gst_registration"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "gst_settings_no_delete" BEFORE DELETE ON "app"."gst_settings"
  FOR EACH ROW EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "gst_settings_no_truncate" BEFORE TRUNCATE ON "app"."gst_settings"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "tax_rates_no_delete" BEFORE DELETE ON "app"."tax_rates"
  FOR EACH ROW EXECUTE FUNCTION "app"."masters_reject_delete"();
CREATE TRIGGER "tax_rates_no_truncate" BEFORE TRUNCATE ON "app"."tax_rates"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."masters_reject_delete"();
CREATE TRIGGER "party_tax_details_no_delete" BEFORE DELETE ON "app"."party_tax_details"
  FOR EACH ROW EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "party_tax_details_no_truncate" BEFORE TRUNCATE ON "app"."party_tax_details"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "invoice_tax_lines_no_truncate" BEFORE TRUNCATE ON "app"."invoice_tax_lines"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."vouchers_reject_change"();

-- ===== 5. Audit capture (full row images: rates, registrations and amounts are business data) ================
CREATE TRIGGER "audit_capture" AFTER INSERT OR UPDATE OR DELETE ON "app"."gst_registration"
  FOR EACH ROW EXECUTE FUNCTION "app"."audit_capture"();
CREATE TRIGGER "audit_capture" AFTER INSERT OR UPDATE OR DELETE ON "app"."gst_settings"
  FOR EACH ROW EXECUTE FUNCTION "app"."audit_capture"();
CREATE TRIGGER "audit_capture" AFTER INSERT OR UPDATE OR DELETE ON "app"."tax_rates"
  FOR EACH ROW EXECUTE FUNCTION "app"."audit_capture"();
CREATE TRIGGER "audit_capture" AFTER INSERT OR UPDATE OR DELETE ON "app"."party_tax_details"
  FOR EACH ROW EXECUTE FUNCTION "app"."audit_capture"();
CREATE TRIGGER "audit_capture" AFTER INSERT OR UPDATE OR DELETE ON "app"."invoice_tax_lines"
  FOR EACH ROW EXECUTE FUNCTION "app"."audit_capture"();

-- ===== 6. Row-level security and grants (the application role can only READ) ================================
ALTER TABLE "app"."gst_registration" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app"."gst_registration" FORCE ROW LEVEL SECURITY;
CREATE POLICY "gst_registration_select_company" ON "app"."gst_registration" FOR SELECT TO app_runtime
  USING ("company_id" = "app"."current_company_id"() AND "app"."has_permission"('vouchers.view'));
CREATE POLICY "gst_registration_definer_select" ON "app"."gst_registration" FOR SELECT TO app_definer USING (true);
CREATE POLICY "gst_registration_definer_insert" ON "app"."gst_registration" FOR INSERT TO app_definer WITH CHECK (true);
CREATE POLICY "gst_registration_definer_update" ON "app"."gst_registration" FOR UPDATE TO app_definer USING (true) WITH CHECK (true);
GRANT SELECT ON "app"."gst_registration" TO app_runtime;
GRANT SELECT, INSERT ON "app"."gst_registration" TO app_definer;
GRANT UPDATE ("registration_type", "gstin", "state_code", "updated_at", "updated_by") ON "app"."gst_registration" TO app_definer;

ALTER TABLE "app"."gst_settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app"."gst_settings" FORCE ROW LEVEL SECURITY;
CREATE POLICY "gst_settings_select_company" ON "app"."gst_settings" FOR SELECT TO app_runtime
  USING ("company_id" = "app"."current_company_id"() AND "app"."has_permission"('vouchers.view'));
CREATE POLICY "gst_settings_definer_select" ON "app"."gst_settings" FOR SELECT TO app_definer USING (true);
CREATE POLICY "gst_settings_definer_insert" ON "app"."gst_settings" FOR INSERT TO app_definer WITH CHECK (true);
CREATE POLICY "gst_settings_definer_update" ON "app"."gst_settings" FOR UPDATE TO app_definer USING (true) WITH CHECK (true);
GRANT SELECT ON "app"."gst_settings" TO app_runtime;
GRANT SELECT, INSERT ON "app"."gst_settings" TO app_definer;
GRANT UPDATE ("output_cgst_ledger_id", "output_sgst_ledger_id", "output_igst_ledger_id",
              "input_cgst_ledger_id", "input_sgst_ledger_id", "input_igst_ledger_id") ON "app"."gst_settings" TO app_definer;

ALTER TABLE "app"."tax_rates" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app"."tax_rates" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tax_rates_select_company" ON "app"."tax_rates" FOR SELECT TO app_runtime
  USING ("company_id" = "app"."current_company_id"() AND "app"."has_permission"('vouchers.view'));
CREATE POLICY "tax_rates_definer_select" ON "app"."tax_rates" FOR SELECT TO app_definer USING (true);
CREATE POLICY "tax_rates_definer_insert" ON "app"."tax_rates" FOR INSERT TO app_definer WITH CHECK (true);
CREATE POLICY "tax_rates_definer_update" ON "app"."tax_rates" FOR UPDATE TO app_definer USING (true) WITH CHECK (true);
GRANT SELECT ON "app"."tax_rates" TO app_runtime;
GRANT SELECT, INSERT ON "app"."tax_rates" TO app_definer;
-- Column-level: the percentage, the id and the company of a rate never change.
GRANT UPDATE ("name", "is_active", "updated_at", "updated_by") ON "app"."tax_rates" TO app_definer;

ALTER TABLE "app"."party_tax_details" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app"."party_tax_details" FORCE ROW LEVEL SECURITY;
CREATE POLICY "party_tax_details_select_company" ON "app"."party_tax_details" FOR SELECT TO app_runtime
  USING ("company_id" = "app"."current_company_id"() AND "app"."has_permission"('accounts.view'));
CREATE POLICY "party_tax_details_definer_select" ON "app"."party_tax_details" FOR SELECT TO app_definer USING (true);
CREATE POLICY "party_tax_details_definer_insert" ON "app"."party_tax_details" FOR INSERT TO app_definer WITH CHECK (true);
CREATE POLICY "party_tax_details_definer_update" ON "app"."party_tax_details" FOR UPDATE TO app_definer USING (true) WITH CHECK (true);
GRANT SELECT ON "app"."party_tax_details" TO app_runtime;
GRANT SELECT, INSERT ON "app"."party_tax_details" TO app_definer;
GRANT UPDATE ("gstin", "state_code", "updated_at", "updated_by") ON "app"."party_tax_details" TO app_definer;

ALTER TABLE "app"."invoice_tax_lines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app"."invoice_tax_lines" FORCE ROW LEVEL SECURITY;
CREATE POLICY "invoice_tax_lines_select_company" ON "app"."invoice_tax_lines" FOR SELECT TO app_runtime
  USING ("company_id" = "app"."current_company_id"() AND "app"."has_permission"('vouchers.view'));
CREATE POLICY "invoice_tax_lines_definer_select" ON "app"."invoice_tax_lines" FOR SELECT TO app_definer USING (true);
CREATE POLICY "invoice_tax_lines_definer_insert" ON "app"."invoice_tax_lines" FOR INSERT TO app_definer WITH CHECK (true);
CREATE POLICY "invoice_tax_lines_definer_delete" ON "app"."invoice_tax_lines" FOR DELETE TO app_definer USING (true);
GRANT SELECT ON "app"."invoice_tax_lines" TO app_runtime;
-- DELETE is granted for replacing the tax lines of a DRAFT; the trigger above refuses it for any other voucher.
GRANT SELECT, INSERT, DELETE ON "app"."invoice_tax_lines" TO app_definer;

-- New columns the definer functions may change: the GST snapshot of a DRAFT invoice (the guard trigger refuses a posted one),
-- the item's HSN/SAC code and default rate.
GRANT UPDATE ("tax_total", "gst_taxed", "place_of_supply", "company_gstin", "company_state", "party_gstin", "party_state",
              "tax_rounding") ON "app"."invoices" TO app_definer;
GRANT UPDATE ("hsn_sac", "default_tax_rate_id") ON "app"."items" TO app_definer;

-- ===== 7. Functions (review checklist as in the voucher migration) ==========================================
-- owner app_definer | SET search_path = '' | schema-qualified | permission re-checked here | company from the verified
-- context (never an argument) | EXECUTE only app_runtime | no dynamic SQL.
-- PROVISIONAL technical cap (a resource guard, not statutory): 100 tax rates per company.

-- The company's registration (needs company.update). The GSTIN is checked for format only: 15 characters and its first two
-- digits equal the chosen state; the check digit is NOT validated.
CREATE FUNCTION "app"."set_gst_registration"(p_type text, p_gstin text, p_state text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('company.update');
  v_gstin text := nullif(upper(btrim(coalesce(p_gstin, ''))), '');
  v_state text := nullif(btrim(coalesce(p_state, '')), '');
BEGIN
  IF p_type IS NULL OR p_type NOT IN ('regular', 'composition', 'unregistered') THEN
    RAISE EXCEPTION 'kg_invalid_registration' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_state IS NOT NULL AND NOT "app"."is_gst_state_code"(v_state) THEN
    RAISE EXCEPTION 'kg_invalid_state' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_gstin IS NOT NULL THEN
    IF v_gstin !~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$' OR v_state IS NULL OR substring(v_gstin for 2) <> v_state THEN
      RAISE EXCEPTION 'kg_invalid_gstin' USING ERRCODE = 'invalid_parameter_value';
    END IF;
  END IF;
  INSERT INTO "app"."gst_registration" ("company_id", "registration_type", "gstin", "state_code", "updated_by")
  VALUES (v_company, p_type, v_gstin, v_state, "app"."current_user_id"())
  ON CONFLICT ("company_id") DO UPDATE
    SET "registration_type" = EXCLUDED."registration_type", "gstin" = EXCLUDED."gstin", "state_code" = EXCLUDED."state_code",
        "updated_at" = clock_timestamp(), "updated_by" = EXCLUDED."updated_by";
END
$$;

-- The six GST ledgers (needs company.update): the three output ledgers are active LIABILITY-class ledgers, the three input
-- ledgers active ASSET-class ledgers, all different, and none of them is the company's Inventory ledger.
CREATE FUNCTION "app"."set_gst_ledgers"(p_out_cgst uuid, p_out_sgst uuid, p_out_igst uuid, p_in_cgst uuid, p_in_sgst uuid, p_in_igst uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('company.update');
  v_ids uuid[] := ARRAY[p_out_cgst, p_out_sgst, p_out_igst, p_in_cgst, p_in_sgst, p_in_igst];
  v_active boolean;
  v_nature text;
  v_inventory uuid;
  v_id uuid;
  i integer;
BEGIN
  IF p_out_cgst IS NULL OR p_out_sgst IS NULL OR p_out_igst IS NULL OR p_in_cgst IS NULL OR p_in_sgst IS NULL OR p_in_igst IS NULL THEN
    RAISE EXCEPTION 'kg_invalid_argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF cardinality(ARRAY(SELECT DISTINCT unnest(v_ids))) <> 6 THEN
    RAISE EXCEPTION 'kg_invalid_gst_ledger' USING ERRCODE = 'check_violation';
  END IF;
  SELECT s."inventory_ledger_id" INTO v_inventory FROM "app"."stock_settings" s WHERE s."company_id" = v_company;
  FOR i IN 1 .. 6 LOOP
    v_id := v_ids[i];
    SELECT g."is_active", a."nature" INTO v_active, v_nature
      FROM "app"."ledgers" g JOIN "app"."account_groups" a ON a."company_id" = g."company_id" AND a."id" = g."group_id"
     WHERE g."id" = v_id AND g."company_id" = v_company;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
    END IF;
    IF NOT v_active THEN
      RAISE EXCEPTION 'kg_ledger_inactive' USING ERRCODE = 'check_violation';
    END IF;
    IF v_nature <> (CASE WHEN i <= 3 THEN 'liability' ELSE 'asset' END) OR v_id = v_inventory THEN
      RAISE EXCEPTION 'kg_invalid_gst_ledger' USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  INSERT INTO "app"."gst_settings" ("company_id", "output_cgst_ledger_id", "output_sgst_ledger_id", "output_igst_ledger_id",
                                    "input_cgst_ledger_id", "input_sgst_ledger_id", "input_igst_ledger_id")
  VALUES (v_company, p_out_cgst, p_out_sgst, p_out_igst, p_in_cgst, p_in_sgst, p_in_igst)
  ON CONFLICT ("company_id") DO UPDATE
    SET "output_cgst_ledger_id" = EXCLUDED."output_cgst_ledger_id", "output_sgst_ledger_id" = EXCLUDED."output_sgst_ledger_id",
        "output_igst_ledger_id" = EXCLUDED."output_igst_ledger_id", "input_cgst_ledger_id" = EXCLUDED."input_cgst_ledger_id",
        "input_sgst_ledger_id" = EXCLUDED."input_sgst_ledger_id", "input_igst_ledger_id" = EXCLUDED."input_igst_ledger_id";
END
$$;

-- A tax rate (needs company.update): a name (1 to 40 characters, unique ignoring capitals) and a percentage from 0 to 100 with
-- at most three decimals, as a decimal STRING (unique per company). Nothing is built in: the company enters every rate.
CREATE FUNCTION "app"."create_tax_rate"(p_name text, p_rate text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('company.update');
  v_name text := btrim(coalesce(p_name, ''));
  v_rate text := btrim(coalesce(p_rate, ''));
  v_id uuid;
BEGIN
  IF length(v_name) NOT BETWEEN 1 AND 40 OR v_name ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'kg_invalid_tax_rate' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- the pattern is checked first and the cast only happens for a well-formed text (CASE fixes the order of evaluation)
  IF (CASE WHEN v_rate !~ '^[0-9]{1,3}(\.[0-9]{1,3})?$' THEN true ELSE v_rate::numeric > 100 END) THEN
    RAISE EXCEPTION 'kg_invalid_tax_rate' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF (SELECT count(*) FROM "app"."tax_rates" r WHERE r."company_id" = v_company) >= 100 THEN
    RAISE EXCEPTION 'kg_limit_reached' USING ERRCODE = 'program_limit_exceeded';
  END IF;
  BEGIN
    INSERT INTO "app"."tax_rates" ("company_id", "name", "rate_percent", "created_by", "updated_by")
    VALUES (v_company, v_name, v_rate::numeric(6,3), "app"."current_user_id"(), "app"."current_user_id"())
    RETURNING "id" INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'kg_conflict' USING ERRCODE = 'unique_violation';
  END;
  RETURN v_id;
END
$$;

-- Rename or (de)activate a rate (needs company.update). The percentage is never changed: add a new rate instead.
CREATE FUNCTION "app"."update_tax_rate"(p_id uuid, p_name text, p_active boolean) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('company.update');
  v_name text := btrim(coalesce(p_name, ''));
BEGIN
  IF length(v_name) NOT BETWEEN 1 AND 40 OR v_name ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'kg_invalid_tax_rate' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_active IS NULL THEN
    RAISE EXCEPTION 'kg_invalid_status' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM 1 FROM "app"."tax_rates" r WHERE r."id" = p_id AND r."company_id" = v_company FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  BEGIN
    UPDATE "app"."tax_rates"
       SET "name" = v_name, "is_active" = p_active, "updated_at" = clock_timestamp(), "updated_by" = "app"."current_user_id"()
     WHERE "id" = p_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'kg_conflict' USING ERRCODE = 'unique_violation';
  END;
END
$$;

-- The optional GSTIN and state of a PARTY (needs accounts.manage): a ledger of this company marked as a customer or a supplier.
-- A GSTIN needs a state and its first two digits must equal it. A party without a state is treated as being in the company's state.
CREATE FUNCTION "app"."set_party_tax_details"(p_ledger uuid, p_gstin text, p_state text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('accounts.manage');
  v_gstin text := nullif(upper(btrim(coalesce(p_gstin, ''))), '');
  v_state text := nullif(btrim(coalesce(p_state, '')), '');
  v_kind text;
BEGIN
  IF v_state IS NOT NULL AND NOT "app"."is_gst_state_code"(v_state) THEN
    RAISE EXCEPTION 'kg_invalid_state' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_gstin IS NOT NULL THEN
    IF v_gstin !~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$' OR v_state IS NULL OR substring(v_gstin for 2) <> v_state THEN
      RAISE EXCEPTION 'kg_invalid_gstin' USING ERRCODE = 'invalid_parameter_value';
    END IF;
  END IF;
  SELECT g."party_kind" INTO v_kind FROM "app"."ledgers" g WHERE g."id" = p_ledger AND g."company_id" = v_company;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_kind IS NULL THEN
    RAISE EXCEPTION 'kg_invalid_party' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO "app"."party_tax_details" ("company_id", "ledger_id", "gstin", "state_code", "updated_by")
  VALUES (v_company, p_ledger, v_gstin, v_state, "app"."current_user_id"())
  ON CONFLICT ("company_id", "ledger_id") DO UPDATE
    SET "gstin" = EXCLUDED."gstin", "state_code" = EXCLUDED."state_code",
        "updated_at" = clock_timestamp(), "updated_by" = EXCLUDED."updated_by";
END
$$;

-- An item's HSN/SAC code (4, 6 or 8 digits, optional) and default tax rate (optional) (needs accounts.manage). Both are only
-- SUGGESTIONS for a new invoice line: a line without a rate is untaxed. An inactive rate may stay as it is but cannot be newly chosen.
CREATE FUNCTION "app"."set_item_tax"(p_id uuid, p_hsn text, p_rate uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('accounts.manage');
  v_hsn text := nullif(btrim(coalesce(p_hsn, '')), '');
  v_current uuid;
  v_active boolean;
BEGIN
  IF v_hsn IS NOT NULL AND v_hsn !~ '^([0-9]{4}|[0-9]{6}|[0-9]{8})$' THEN
    RAISE EXCEPTION 'kg_invalid_hsn' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT i."default_tax_rate_id" INTO v_current FROM "app"."items" i WHERE i."id" = p_id AND i."company_id" = v_company FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF p_rate IS NOT NULL THEN
    SELECT r."is_active" INTO v_active FROM "app"."tax_rates" r WHERE r."id" = p_rate AND r."company_id" = v_company;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
    END IF;
    IF NOT v_active AND p_rate IS DISTINCT FROM v_current THEN
      RAISE EXCEPTION 'kg_tax_rate_inactive' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  UPDATE "app"."items"
     SET "hsn_sac" = v_hsn, "default_tax_rate_id" = p_rate, "updated_at" = clock_timestamp(), "updated_by" = "app"."current_user_id"()
   WHERE "id" = p_id;
END
$$;

-- ===== 8. Hand-over of the new functions ====================================================================
REVOKE ALL ON FUNCTION
  "app"."is_gst_state_code"(text), "app"."gst_tax_amount"(numeric, numeric, boolean),
  "app"."set_gst_registration"(text, text, text), "app"."set_gst_ledgers"(uuid, uuid, uuid, uuid, uuid, uuid),
  "app"."create_tax_rate"(text, text), "app"."update_tax_rate"(uuid, text, boolean),
  "app"."set_party_tax_details"(uuid, text, text), "app"."set_item_tax"(uuid, text, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  "app"."set_gst_registration"(text, text, text), "app"."set_gst_ledgers"(uuid, uuid, uuid, uuid, uuid, uuid),
  "app"."create_tax_rate"(text, text), "app"."update_tax_rate"(uuid, text, boolean),
  "app"."set_party_tax_details"(uuid, text, text), "app"."set_item_tax"(uuid, text, uuid)
  TO app_runtime;
-- The two pure helpers are called by the definer functions and by CHECK constraints (like permission_catalogue); nobody else needs them.
GRANT EXECUTE ON FUNCTION "app"."is_gst_state_code"(text), "app"."gst_tax_amount"(numeric, numeric, boolean) TO app_definer;

COMMENT ON FUNCTION "app"."set_gst_registration"(text, text, text) IS
  'SECURITY DEFINER (owner app_definer, search_path empty): records the GST registration (regular, composition or unregistered; optional GSTIN checked for format only; state) of the CURRENT company; needs company.update. Phase 4, D-065. Not CA-verified.';
COMMENT ON FUNCTION "app"."set_gst_ledgers"(uuid, uuid, uuid, uuid, uuid, uuid) IS
  'SECURITY DEFINER (owner app_definer, search_path empty): chooses the six GST ledgers (output = liability class, input = asset class, all different, never the Inventory ledger) of the CURRENT company; needs company.update. Phase 4, D-065.';
COMMENT ON FUNCTION "app"."create_tax_rate"(text, text) IS
  'SECURITY DEFINER (owner app_definer, search_path empty): creates a tax rate (name, percentage 0 to 100 with at most three decimals) of the CURRENT company; needs company.update; nothing is seeded. Phase 4, D-065.';
COMMENT ON FUNCTION "app"."update_tax_rate"(uuid, text, boolean) IS
  'SECURITY DEFINER (owner app_definer, search_path empty): renames or (de)activates a tax rate of the CURRENT company (the percentage never changes); needs company.update. Phase 4, D-065.';
COMMENT ON FUNCTION "app"."set_party_tax_details"(uuid, text, text) IS
  'SECURITY DEFINER (owner app_definer, search_path empty): sets the optional GSTIN and state of a party ledger of the CURRENT company; needs accounts.manage. Phase 4, D-065.';
COMMENT ON FUNCTION "app"."set_item_tax"(uuid, text, uuid) IS
  'SECURITY DEFINER (owner app_definer, search_path empty): sets the HSN/SAC code and default tax rate of an item of the CURRENT company; needs accounts.manage. Phase 4, D-065.';

GRANT CREATE ON SCHEMA "app" TO app_definer;
ALTER FUNCTION "app"."set_gst_registration"(text, text, text) OWNER TO app_definer;
ALTER FUNCTION "app"."set_gst_ledgers"(uuid, uuid, uuid, uuid, uuid, uuid) OWNER TO app_definer;
ALTER FUNCTION "app"."create_tax_rate"(text, text) OWNER TO app_definer;
ALTER FUNCTION "app"."update_tax_rate"(uuid, text, boolean) OWNER TO app_definer;
ALTER FUNCTION "app"."set_party_tax_details"(uuid, text, text) OWNER TO app_definer;
ALTER FUNCTION "app"."set_item_tax"(uuid, text, uuid) OWNER TO app_definer;

-- ===== 9. The two functions this feature changes ============================================================
-- Re-created as app_definer (app_owner may SET ROLE to it, exactly as migrations 20261201020000 and 20261203000000 do).
SET ROLE app_definer;

-- from 20261203000000_items_and_stock. The ONLY changes: the copy also takes the tax postings (line kind `tax`), the new invoice
-- columns and the tax lines of the original, so a replacement posted without editing carries the same tax and still balances.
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
  INSERT INTO "app"."voucher_lines" ("company_id", "voucher_id", "line_no", "ledger_id", "debit", "credit", "narration", "line_kind")
  SELECT v_company, v_new, l."line_no", l."ledger_id", l."debit", l."credit", l."narration", l."line_kind"
    FROM "app"."voucher_lines" l WHERE l."voucher_id" = v."id" AND l."company_id" = v_company AND l."line_kind" IN ('normal', 'tax') ORDER BY l."line_no";
  IF v."voucher_type" IN ('sales', 'purchase') THEN
    INSERT INTO "app"."invoices" ("voucher_id", "company_id", "kind", "party_ledger_id", "due_date", "party_reference", "notes", "subtotal", "round_off", "total",
                                  "tax_total", "gst_taxed", "place_of_supply", "company_gstin", "company_state", "party_gstin", "party_state", "tax_rounding")
    SELECT v_new, i."company_id", i."kind", i."party_ledger_id", i."due_date", i."party_reference", i."notes", i."subtotal", i."round_off", i."total",
           i."tax_total", i."gst_taxed", i."place_of_supply", i."company_gstin", i."company_state", i."party_gstin", i."party_state", i."tax_rounding"
      FROM "app"."invoices" i WHERE i."voucher_id" = v."id" AND i."company_id" = v_company;
    GET DIAGNOSTICS v_copied = ROW_COUNT;
    IF v_copied <> 1 THEN
      RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
    END IF;
    INSERT INTO "app"."invoice_lines" ("voucher_id", "line_no", "company_id", "description", "quantity", "rate", "amount", "ledger_id", "item_id",
                                       "tax_rate_id", "tax_rate_percent", "hsn_sac", "cgst", "sgst", "igst")
    SELECT v_new, n."line_no", n."company_id", n."description", n."quantity", n."rate", n."amount", n."ledger_id", n."item_id",
           n."tax_rate_id", n."tax_rate_percent", n."hsn_sac", n."cgst", n."sgst", n."igst"
      FROM "app"."invoice_lines" n WHERE n."voucher_id" = v."id" AND n."company_id" = v_company ORDER BY n."line_no";
    INSERT INTO "app"."invoice_tax_lines" ("voucher_id", "rate_percent", "company_id", "taxable", "cgst", "sgst", "igst")
    SELECT v_new, t."rate_percent", t."company_id", t."taxable", t."cgst", t."sgst", t."igst"
      FROM "app"."invoice_tax_lines" t WHERE t."voucher_id" = v."id" AND t."company_id" = v_company ORDER BY t."rate_percent";
  ELSIF v."voucher_type" = 'stock_adjustment' THEN
    INSERT INTO "app"."stock_adjustment_lines" ("voucher_id", "line_no", "company_id", "item_id", "direction", "quantity", "value", "reason")
    SELECT v_new, n."line_no", n."company_id", n."item_id", n."direction", n."quantity", n."value", n."reason"
      FROM "app"."stock_adjustment_lines" n WHERE n."voucher_id" = v."id" AND n."company_id" = v_company ORDER BY n."line_no";
  END IF;
  RETURN v_new;
END
$$;

-- The old nine-argument signature is replaced by one with a tenth, OPTIONAL argument (the place of supply), so every earlier
-- caller keeps working unchanged and a call without it behaves exactly as before.
DROP FUNCTION "app"."save_invoice_draft"(uuid, text, uuid, date, date, text, text, jsonb, text);

-- from 20261203000000_items_and_stock. The ONLY changes are the GST ones: a line may carry `tax_rate_id` and `hsn_sac`; when the
-- company is regular with a GSTIN and at least one line has a rate, the tax is worked out under the company's `tax_rounding`
-- option, the GST snapshot is stored, the tax lines are posted (line kind `tax`) and the total includes the tax. A line without
-- a rate, a company that is not regular with a GSTIN, or an invoice with no rate on any line behaves EXACTLY as before.
CREATE FUNCTION "app"."save_invoice_draft"(p_id uuid, p_kind text, p_party uuid, p_date date, p_due date, p_reference text, p_notes text, p_lines jsonb, p_key text, p_place text DEFAULT NULL) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('vouchers.create');
  v_reference text := nullif(btrim(coalesce(p_reference, '')), '');
  v_notes text := nullif(btrim(coalesce(p_notes, '')), '');
  v_key text := nullif(btrim(coalesce(p_key, '')), '');
  v_place_in text := nullif(btrim(coalesce(p_place, '')), '');
  v_id uuid := p_id;
  v_sales boolean := (p_kind = 'sales');
  v_status text;
  v_type text;
  v_party_kind text;
  v_active boolean;
  v_count integer;
  v_line jsonb;
  v_text text;
  v_ledger uuid;
  v_item uuid;
  v_description text;
  v_qty numeric;
  v_rate numeric;
  v_exact numeric;
  v_amount numeric;
  v_descriptions text[] := ARRAY[]::text[];
  v_ledgers uuid[] := ARRAY[]::uuid[];
  v_items uuid[] := ARRAY[]::uuid[];
  v_qtys numeric[] := ARRAY[]::numeric[];
  v_rates numeric[] := ARRAY[]::numeric[];
  v_amounts numeric[] := ARRAY[]::numeric[];
  v_group_ledgers uuid[] := ARRAY[]::uuid[];
  v_group_amounts numeric[] := ARRAY[]::numeric[];
  v_pos integer;
  v_subtotal numeric := 0;
  v_total numeric;
  v_round_off numeric;
  v_round_ledger uuid;
  v_ro_credit boolean;
  v_inventory uuid;
  v_has_stock boolean;
  -- GST
  v_reg_type text;
  v_reg_gstin text;
  v_reg_state text;
  v_company_taxable boolean := false;
  v_rate_id uuid;
  v_rate_pct numeric;
  v_hsn text;
  v_rate_ids uuid[] := ARRAY[]::uuid[];
  v_rate_pcts numeric[] := ARRAY[]::numeric[];
  v_hsns text[] := ARRAY[]::text[];
  v_any_tax boolean := false;
  v_policy text;
  v_gset "app"."gst_settings"%ROWTYPE;
  v_party_gstin text;
  v_party_state text;
  v_place text;
  v_interstate boolean := false;
  v_g_rates numeric[] := ARRAY[]::numeric[];
  v_g_taxable numeric[] := ARRAY[]::numeric[];
  v_g_cgst numeric[] := ARRAY[]::numeric[];
  v_g_sgst numeric[] := ARRAY[]::numeric[];
  v_g_igst numeric[] := ARRAY[]::numeric[];
  v_l_cgst numeric[] := ARRAY[]::numeric[];
  v_l_sgst numeric[] := ARRAY[]::numeric[];
  v_l_igst numeric[] := ARRAY[]::numeric[];
  v_half numeric;
  v_full numeric;
  v_cgst_total numeric := 0;
  v_sgst_total numeric := 0;
  v_igst_total numeric := 0;
  v_tax_total numeric := 0;
  v_tax_lines integer := 0;
  v_tax_ledger uuid;
  v_tax_amount numeric;
  v_tax_label text;
  i integer;
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('sales', 'purchase') THEN
    RAISE EXCEPTION 'kg_invalid_invoice_kind' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_date IS NULL OR p_date < DATE '2000-01-01' OR p_date > DATE '2100-12-31' THEN
    RAISE EXCEPTION 'kg_invalid_date' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_due IS NOT NULL AND (p_due < p_date OR p_due > DATE '2100-12-31') THEN
    RAISE EXCEPTION 'kg_invalid_due_date' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_reference IS NOT NULL AND (length(v_reference) > 60 OR v_reference ~ '[[:cntrl:]]') THEN
    RAISE EXCEPTION 'kg_invalid_reference' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_notes IS NOT NULL AND (length(v_notes) > 500 OR v_notes ~ '[[:cntrl:]]') THEN
    RAISE EXCEPTION 'kg_invalid_notes' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_key IS NOT NULL AND v_key !~ '^[A-Za-z0-9_-]{8,64}$' THEN
    RAISE EXCEPTION 'kg_invalid_argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_place_in IS NOT NULL AND NOT "app"."is_gst_state_code"(v_place_in) THEN
    RAISE EXCEPTION 'kg_invalid_state' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' THEN
    RAISE EXCEPTION 'kg_invalid_invoice_lines' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_count := jsonb_array_length(p_lines);
  IF v_count < 1 OR v_count > 100 THEN
    RAISE EXCEPTION 'kg_invalid_invoice_lines' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- The party: an active ledger of THIS company that is marked as a customer or a supplier (either kind is accepted).
  IF p_party IS NULL THEN
    RAISE EXCEPTION 'kg_invalid_party' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT g."party_kind", g."is_active" INTO v_party_kind, v_active
    FROM "app"."ledgers" g WHERE g."id" = p_party AND g."company_id" = v_company;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_party_kind IS NULL THEN
    RAISE EXCEPTION 'kg_invalid_party' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF NOT v_active THEN
    RAISE EXCEPTION 'kg_ledger_inactive' USING ERRCODE = 'check_violation';
  END IF;

  -- The company's Inventory ledger, when it has chosen one (a row exists only once the stock ledgers were chosen).
  SELECT s."inventory_ledger_id" INTO v_inventory FROM "app"."stock_settings" s WHERE s."company_id" = v_company;
  v_has_stock := FOUND;

  -- Tax can be charged only by a company that is regular AND has a GSTIN.
  SELECT r."registration_type", r."gstin", r."state_code" INTO v_reg_type, v_reg_gstin, v_reg_state
    FROM "app"."gst_registration" r WHERE r."company_id" = v_company;
  v_company_taxable := coalesce(FOUND AND v_reg_type = 'regular' AND v_reg_gstin IS NOT NULL AND v_reg_state IS NOT NULL, false);

  IF v_id IS NULL THEN
    -- A repeated submission with the same key returns the invoice the first call created (never another kind of voucher).
    IF v_key IS NOT NULL THEN
      SELECT x."id", x."voucher_type" INTO v_id, v_type
        FROM "app"."vouchers" x WHERE x."company_id" = v_company AND x."idempotency_key" = v_key;
      IF FOUND THEN
        IF v_type <> p_kind THEN
          RAISE EXCEPTION 'kg_conflict' USING ERRCODE = 'unique_violation';
        END IF;
        RETURN v_id;
      END IF;
    END IF;
  ELSE
    SELECT x."status", x."voucher_type" INTO v_status, v_type
      FROM "app"."vouchers" x WHERE x."id" = v_id AND x."company_id" = v_company FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_status <> 'draft' THEN
      RAISE EXCEPTION 'kg_voucher_immutable' USING ERRCODE = 'restrict_violation';
    END IF;
    IF v_type <> p_kind THEN
      RAISE EXCEPTION 'kg_immutable' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;

  -- Pass 1: validate every line and compute its exact amount; nothing is written yet.
  FOR i IN 0 .. v_count - 1 LOOP
    v_line := p_lines -> i;
    IF jsonb_typeof(v_line) <> 'object' THEN
      RAISE EXCEPTION 'kg_invalid_invoice_lines' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF jsonb_typeof(v_line -> 'description') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'kg_invalid_line_description' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_description := btrim(v_line ->> 'description');
    IF length(v_description) NOT BETWEEN 1 AND 200 OR v_description ~ '[[:cntrl:]]' THEN
      RAISE EXCEPTION 'kg_invalid_line_description' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    -- The item (optional): an active item of THIS company; the stock ledgers must have been chosen.
    v_item := NULL;
    IF jsonb_typeof(v_line -> 'item_id') = 'string' THEN
      v_text := v_line ->> 'item_id';
      IF v_text !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
        RAISE EXCEPTION 'kg_invalid_invoice_lines' USING ERRCODE = 'invalid_parameter_value';
      END IF;
      v_item := v_text::uuid;
    ELSIF jsonb_typeof(v_line -> 'item_id') IS NOT NULL AND jsonb_typeof(v_line -> 'item_id') <> 'null' THEN
      RAISE EXCEPTION 'kg_invalid_invoice_lines' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_hsn := NULL;
    IF v_item IS NOT NULL THEN
      IF NOT v_has_stock THEN
        RAISE EXCEPTION 'kg_stock_ledgers_required' USING ERRCODE = 'check_violation';
      END IF;
      SELECT it."is_active", it."hsn_sac" INTO v_active, v_hsn FROM "app"."items" it WHERE it."id" = v_item AND it."company_id" = v_company;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
      END IF;
      IF NOT v_active THEN
        RAISE EXCEPTION 'kg_item_inactive' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    IF v_item IS NOT NULL AND NOT v_sales THEN
      v_ledger := v_inventory; -- a purchase item line is always posted to the Inventory ledger
    ELSE
      v_text := v_line ->> 'ledger_id';
      IF jsonb_typeof(v_line -> 'ledger_id') IS DISTINCT FROM 'string'
         OR v_text !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
        RAISE EXCEPTION 'kg_invalid_invoice_lines' USING ERRCODE = 'invalid_parameter_value';
      END IF;
      v_ledger := v_text::uuid;
      -- The Inventory ledger carries stock postings only.
      IF v_has_stock AND v_ledger = v_inventory THEN
        RAISE EXCEPTION 'kg_stock_ledger_reserved' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    -- The HSN/SAC code of the line: the one given, else the item's (copied now, so a later change to the item never alters this invoice).
    IF jsonb_typeof(v_line -> 'hsn_sac') = 'string' THEN
      v_text := btrim(v_line ->> 'hsn_sac');
      IF v_text <> '' THEN
        IF v_text !~ '^([0-9]{4}|[0-9]{6}|[0-9]{8})$' THEN
          RAISE EXCEPTION 'kg_invalid_hsn' USING ERRCODE = 'invalid_parameter_value';
        END IF;
        v_hsn := v_text;
      END IF;
    ELSIF jsonb_typeof(v_line -> 'hsn_sac') IS NOT NULL AND jsonb_typeof(v_line -> 'hsn_sac') <> 'null' THEN
      RAISE EXCEPTION 'kg_invalid_hsn' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    -- The tax rate of the line (optional; none = an untaxed line): an ACTIVE rate of this company, and only for a company that is
    -- regular with a GSTIN.
    v_rate_id := NULL;
    v_rate_pct := NULL;
    IF jsonb_typeof(v_line -> 'tax_rate_id') = 'string' THEN
      v_text := v_line ->> 'tax_rate_id';
      IF v_text !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
        RAISE EXCEPTION 'kg_invalid_invoice_lines' USING ERRCODE = 'invalid_parameter_value';
      END IF;
      v_rate_id := v_text::uuid;
    ELSIF jsonb_typeof(v_line -> 'tax_rate_id') IS NOT NULL AND jsonb_typeof(v_line -> 'tax_rate_id') <> 'null' THEN
      RAISE EXCEPTION 'kg_invalid_invoice_lines' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_rate_id IS NOT NULL THEN
      IF NOT v_company_taxable THEN
        RAISE EXCEPTION 'kg_gst_not_registered' USING ERRCODE = 'check_violation';
      END IF;
      SELECT r."rate_percent", r."is_active" INTO v_rate_pct, v_active FROM "app"."tax_rates" r WHERE r."id" = v_rate_id AND r."company_id" = v_company;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
      END IF;
      IF NOT v_active THEN
        RAISE EXCEPTION 'kg_tax_rate_inactive' USING ERRCODE = 'check_violation';
      END IF;
      v_any_tax := true;
    END IF;
    -- Quantity: a decimal string, greater than zero, at most 3 decimals (numeric(15,3): 12 integer digits).
    IF jsonb_typeof(v_line -> 'quantity') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'kg_invalid_quantity' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_text := btrim(v_line ->> 'quantity');
    IF v_text !~ '^[0-9]{1,12}(\.[0-9]{1,3})?$' THEN
      RAISE EXCEPTION 'kg_invalid_quantity' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_qty := v_text::numeric;
    IF v_qty <= 0 THEN
      RAISE EXCEPTION 'kg_invalid_quantity' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    -- Rate: a decimal string, zero or more, at most 2 decimals.
    IF jsonb_typeof(v_line -> 'rate') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'kg_invalid_rate' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_text := btrim(v_line ->> 'rate');
    IF v_text !~ '^[0-9]{1,16}(\.[0-9]{1,2})?$' THEN
      RAISE EXCEPTION 'kg_invalid_rate' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_rate := v_text::numeric;
    -- amount = quantity x rate, exactly. A product with more than two decimals is REFUSED, never rounded (D-027).
    v_exact := v_qty * v_rate;
    IF v_exact <> trunc(v_exact, 2) THEN
      RAISE EXCEPTION 'kg_line_amount_inexact' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_exact <= 0 THEN
      RAISE EXCEPTION 'kg_line_amount_zero' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF v_exact > 9999999999999999.99 THEN
      RAISE EXCEPTION 'kg_invalid_amount' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_amount := trunc(v_exact, 2); -- the product was just proven to have no digit beyond the second decimal
    -- The ledger must be an ACTIVE ledger of this company.
    SELECT g."is_active" INTO v_active FROM "app"."ledgers" g WHERE g."id" = v_ledger AND g."company_id" = v_company;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
    END IF;
    IF NOT v_active THEN
      RAISE EXCEPTION 'kg_ledger_inactive' USING ERRCODE = 'check_violation';
    END IF;

    v_descriptions := array_append(v_descriptions, v_description);
    v_ledgers := array_append(v_ledgers, v_ledger);
    v_items := array_append(v_items, v_item);
    v_qtys := array_append(v_qtys, v_qty);
    v_rates := array_append(v_rates, v_rate);
    v_amounts := array_append(v_amounts, v_amount);
    v_rate_ids := array_append(v_rate_ids, v_rate_id);
    v_rate_pcts := array_append(v_rate_pcts, v_rate_pct);
    v_hsns := array_append(v_hsns, v_hsn);
    -- One posting per distinct ledger, in order of first use.
    v_pos := array_position(v_group_ledgers, v_ledger);
    IF v_pos IS NULL THEN
      v_group_ledgers := array_append(v_group_ledgers, v_ledger);
      v_group_amounts := array_append(v_group_amounts, v_amount);
    ELSE
      v_group_amounts[v_pos] := v_group_amounts[v_pos] + v_amount;
    END IF;
    v_subtotal := v_subtotal + v_amount;
  END LOOP;

  -- GST: only when a line carries a rate (and the company may charge tax: a rate on a line already refused it above).
  IF v_any_tax THEN
    SELECT * INTO v_gset FROM "app"."gst_settings" s WHERE s."company_id" = v_company;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'kg_gst_ledgers_required' USING ERRCODE = 'check_violation';
    END IF;
    -- The GST ledgers are never the Inventory ledger (it carries stock postings only).
    IF v_has_stock AND v_inventory IN (v_gset."output_cgst_ledger_id", v_gset."output_sgst_ledger_id", v_gset."output_igst_ledger_id",
                                       v_gset."input_cgst_ledger_id", v_gset."input_sgst_ledger_id", v_gset."input_igst_ledger_id") THEN
      RAISE EXCEPTION 'kg_invalid_gst_ledger' USING ERRCODE = 'check_violation';
    END IF;
    SELECT p."tax_rounding" INTO v_policy FROM "app"."company_policies" p WHERE p."company_id" = v_company;
    v_policy := coalesce(v_policy, 'invoice_total_only'); -- a company without a policy row has the defaults
    SELECT d."gstin", d."state_code" INTO v_party_gstin, v_party_state
      FROM "app"."party_tax_details" d WHERE d."company_id" = v_company AND d."ledger_id" = p_party;
    -- Place of supply: the one given, else the party's state, else the company's. Inside the company's state: CGST + SGST, each at
    -- half the rate; anywhere else: IGST at the full rate.
    v_place := coalesce(v_place_in, v_party_state, v_reg_state);
    v_interstate := (v_place <> v_reg_state);

    -- Group the taxable values by rate (in order of first use); the per-line option also keeps each line's own tax.
    FOR i IN 1 .. v_count LOOP
      v_l_cgst := array_append(v_l_cgst, NULL);
      v_l_sgst := array_append(v_l_sgst, NULL);
      v_l_igst := array_append(v_l_igst, NULL);
      IF v_rate_pcts[i] IS NULL THEN
        CONTINUE;
      END IF;
      v_pos := array_position(v_g_rates, v_rate_pcts[i]);
      IF v_pos IS NULL THEN
        v_g_rates := array_append(v_g_rates, v_rate_pcts[i]);
        v_g_taxable := array_append(v_g_taxable, 0::numeric);
        v_g_cgst := array_append(v_g_cgst, 0::numeric);
        v_g_sgst := array_append(v_g_sgst, 0::numeric);
        v_g_igst := array_append(v_g_igst, 0::numeric);
        v_pos := cardinality(v_g_rates);
      END IF;
      v_g_taxable[v_pos] := v_g_taxable[v_pos] + v_amounts[i];
      IF v_policy = 'per_tax_line' THEN
        v_half := "app"."gst_tax_amount"(v_amounts[i], v_rate_pcts[i], true);
        v_full := "app"."gst_tax_amount"(v_amounts[i], v_rate_pcts[i], false);
        v_l_cgst[i] := CASE WHEN v_interstate THEN 0 ELSE v_half END;
        v_l_sgst[i] := CASE WHEN v_interstate THEN 0 ELSE v_half END;
        v_l_igst[i] := CASE WHEN v_interstate THEN v_full ELSE 0 END;
        v_g_cgst[v_pos] := v_g_cgst[v_pos] + v_l_cgst[i];
        v_g_sgst[v_pos] := v_g_sgst[v_pos] + v_l_sgst[i];
        v_g_igst[v_pos] := v_g_igst[v_pos] + v_l_igst[i];
      END IF;
    END LOOP;
    IF v_policy <> 'per_tax_line' THEN
      -- Once per rate, on the sum of that rate's taxable values; each resulting amount is rounded half up to the paisa.
      FOR i IN 1 .. cardinality(v_g_rates) LOOP
        v_half := "app"."gst_tax_amount"(v_g_taxable[i], v_g_rates[i], true);
        v_full := "app"."gst_tax_amount"(v_g_taxable[i], v_g_rates[i], false);
        v_g_cgst[i] := CASE WHEN v_interstate THEN 0 ELSE v_half END;
        v_g_sgst[i] := CASE WHEN v_interstate THEN 0 ELSE v_half END;
        v_g_igst[i] := CASE WHEN v_interstate THEN v_full ELSE 0 END;
      END LOOP;
    END IF;
    FOR i IN 1 .. cardinality(v_g_rates) LOOP
      v_cgst_total := v_cgst_total + v_g_cgst[i];
      v_sgst_total := v_sgst_total + v_g_sgst[i];
      v_igst_total := v_igst_total + v_g_igst[i];
    END LOOP;
    v_tax_total := v_cgst_total + v_sgst_total + v_igst_total;
    -- Every GST ledger that will receive a posting must be active.
    FOR i IN 1 .. 3 LOOP
      v_tax_amount := CASE i WHEN 1 THEN v_cgst_total WHEN 2 THEN v_sgst_total ELSE v_igst_total END;
      v_tax_ledger := CASE WHEN v_sales
                           THEN CASE i WHEN 1 THEN v_gset."output_cgst_ledger_id" WHEN 2 THEN v_gset."output_sgst_ledger_id" ELSE v_gset."output_igst_ledger_id" END
                           ELSE CASE i WHEN 1 THEN v_gset."input_cgst_ledger_id" WHEN 2 THEN v_gset."input_sgst_ledger_id" ELSE v_gset."input_igst_ledger_id" END END;
      IF v_tax_amount > 0 THEN
        SELECT g."is_active" INTO v_active FROM "app"."ledgers" g WHERE g."id" = v_tax_ledger AND g."company_id" = v_company;
        IF NOT FOUND OR NOT v_active THEN
          RAISE EXCEPTION 'kg_ledger_inactive' USING ERRCODE = 'check_violation';
        END IF;
      END IF;
    END LOOP;
  END IF;

  -- CA-12: round ONLY the final total, to the whole rupee: below 50 paise goes down, 50 paise or more goes up. With GST the amount
  -- rounded is the taxable value plus the tax (each tax amount was already stored to the paisa above).
  IF v_subtotal + v_tax_total > 9999999999999999.99 THEN
    RAISE EXCEPTION 'kg_invalid_amount' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_total := floor(v_subtotal + v_tax_total + 0.5);
  v_round_off := v_total - v_subtotal - v_tax_total;
  IF v_total <= 0 THEN
    RAISE EXCEPTION 'kg_invoice_total_zero' USING ERRCODE = 'check_violation';
  END IF;
  IF v_total > 9999999999999999 THEN
    RAISE EXCEPTION 'kg_invalid_amount' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_round_off <> 0 THEN
    SELECT s."round_off_ledger_id" INTO v_round_ledger FROM "app"."invoice_settings" s WHERE s."company_id" = v_company;
    IF v_round_ledger IS NULL THEN
      RAISE EXCEPTION 'kg_round_off_ledger_required' USING ERRCODE = 'check_violation';
    END IF;
    SELECT g."is_active" INTO v_active FROM "app"."ledgers" g WHERE g."id" = v_round_ledger AND g."company_id" = v_company;
    IF NOT FOUND OR NOT v_active THEN
      RAISE EXCEPTION 'kg_ledger_inactive' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  -- Write the voucher and the header (or replace the contents of the existing draft).
  IF v_id IS NULL THEN
    INSERT INTO "app"."vouchers" ("company_id", "voucher_type", "voucher_date", "idempotency_key", "created_by")
    VALUES (v_company, p_kind, p_date, v_key, "app"."current_user_id"())
    RETURNING "id" INTO v_id;
    INSERT INTO "app"."invoices" ("voucher_id", "company_id", "kind", "party_ledger_id", "due_date", "party_reference", "notes", "subtotal", "round_off", "total",
                                  "tax_total", "gst_taxed", "place_of_supply", "company_gstin", "company_state", "party_gstin", "party_state", "tax_rounding")
    VALUES (v_id, v_company, p_kind, p_party, p_due, v_reference, v_notes, v_subtotal::numeric(18,2), v_round_off::numeric(18,2), v_total::numeric(18,2),
            v_tax_total::numeric(18,2), v_any_tax, CASE WHEN v_any_tax THEN v_place END, CASE WHEN v_any_tax THEN v_reg_gstin END,
            CASE WHEN v_any_tax THEN v_reg_state END, CASE WHEN v_any_tax THEN v_party_gstin END, CASE WHEN v_any_tax THEN v_party_state END,
            CASE WHEN v_any_tax THEN v_policy END);
  ELSE
    UPDATE "app"."vouchers" SET "voucher_date" = p_date WHERE "id" = v_id AND "company_id" = v_company;
    DELETE FROM "app"."voucher_lines" WHERE "voucher_id" = v_id AND "company_id" = v_company;
    DELETE FROM "app"."invoice_tax_lines" WHERE "voucher_id" = v_id AND "company_id" = v_company;
    DELETE FROM "app"."invoice_lines" WHERE "voucher_id" = v_id AND "company_id" = v_company;
    UPDATE "app"."invoices"
       SET "party_ledger_id" = p_party, "due_date" = p_due, "party_reference" = v_reference, "notes" = v_notes,
           "subtotal" = v_subtotal::numeric(18,2), "round_off" = v_round_off::numeric(18,2), "total" = v_total::numeric(18,2),
           "tax_total" = v_tax_total::numeric(18,2), "gst_taxed" = v_any_tax, "place_of_supply" = CASE WHEN v_any_tax THEN v_place END,
           "company_gstin" = CASE WHEN v_any_tax THEN v_reg_gstin END, "company_state" = CASE WHEN v_any_tax THEN v_reg_state END,
           "party_gstin" = CASE WHEN v_any_tax THEN v_party_gstin END, "party_state" = CASE WHEN v_any_tax THEN v_party_state END,
           "tax_rounding" = CASE WHEN v_any_tax THEN v_policy END
     WHERE "voucher_id" = v_id AND "company_id" = v_company;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
    END IF;
  END IF;

  FOR i IN 1 .. v_count LOOP
    INSERT INTO "app"."invoice_lines" ("voucher_id", "line_no", "company_id", "description", "quantity", "rate", "amount", "ledger_id", "item_id",
                                       "tax_rate_id", "tax_rate_percent", "hsn_sac", "cgst", "sgst", "igst")
    VALUES (v_id, i, v_company, v_descriptions[i], v_qtys[i]::numeric(15,3), v_rates[i]::numeric(18,2), v_amounts[i]::numeric(18,2), v_ledgers[i], v_items[i],
            v_rate_ids[i], v_rate_pcts[i]::numeric(6,3), v_hsns[i],
            CASE WHEN v_any_tax AND v_policy = 'per_tax_line' THEN v_l_cgst[i]::numeric(18,2) END,
            CASE WHEN v_any_tax AND v_policy = 'per_tax_line' THEN v_l_sgst[i]::numeric(18,2) END,
            CASE WHEN v_any_tax AND v_policy = 'per_tax_line' THEN v_l_igst[i]::numeric(18,2) END);
  END LOOP;
  FOR i IN 1 .. cardinality(v_g_rates) LOOP
    INSERT INTO "app"."invoice_tax_lines" ("voucher_id", "rate_percent", "company_id", "taxable", "cgst", "sgst", "igst")
    VALUES (v_id, v_g_rates[i]::numeric(6,3), v_company, v_g_taxable[i]::numeric(18,2), v_g_cgst[i]::numeric(18,2),
            v_g_sgst[i]::numeric(18,2), v_g_igst[i]::numeric(18,2));
  END LOOP;

  -- AC-4: the postings. Sales: debit the party by the total; credit each distinct line ledger by the sum of its lines, then the
  -- output CGST, SGST and IGST ledgers by the tax (flagged `tax`, only when above zero); a positive round-off is credited to the
  -- Round Off ledger, a negative one debited (by its absolute value).
  -- Purchase is the mirror image: credit the party, debit the line ledgers and the input tax ledgers, positive round-off debited,
  -- negative credited.
  INSERT INTO "app"."voucher_lines" ("company_id", "voucher_id", "line_no", "ledger_id", "debit", "credit")
  VALUES (v_company, v_id, 1, p_party,
          (CASE WHEN v_sales THEN v_total ELSE 0 END)::numeric(18,2),
          (CASE WHEN v_sales THEN 0 ELSE v_total END)::numeric(18,2));
  FOR i IN 1 .. cardinality(v_group_ledgers) LOOP
    INSERT INTO "app"."voucher_lines" ("company_id", "voucher_id", "line_no", "ledger_id", "debit", "credit")
    VALUES (v_company, v_id, i + 1, v_group_ledgers[i],
            (CASE WHEN v_sales THEN 0 ELSE v_group_amounts[i] END)::numeric(18,2),
            (CASE WHEN v_sales THEN v_group_amounts[i] ELSE 0 END)::numeric(18,2));
  END LOOP;
  IF v_any_tax THEN
    FOR i IN 1 .. 3 LOOP
      v_tax_amount := CASE i WHEN 1 THEN v_cgst_total WHEN 2 THEN v_sgst_total ELSE v_igst_total END;
      IF v_tax_amount > 0 THEN
        v_tax_ledger := CASE WHEN v_sales
                             THEN CASE i WHEN 1 THEN v_gset."output_cgst_ledger_id" WHEN 2 THEN v_gset."output_sgst_ledger_id" ELSE v_gset."output_igst_ledger_id" END
                             ELSE CASE i WHEN 1 THEN v_gset."input_cgst_ledger_id" WHEN 2 THEN v_gset."input_sgst_ledger_id" ELSE v_gset."input_igst_ledger_id" END END;
        v_tax_label := (CASE WHEN v_sales THEN 'Output ' ELSE 'Input ' END) || (CASE i WHEN 1 THEN 'CGST' WHEN 2 THEN 'SGST' ELSE 'IGST' END);
        v_tax_lines := v_tax_lines + 1;
        INSERT INTO "app"."voucher_lines" ("company_id", "voucher_id", "line_no", "ledger_id", "debit", "credit", "narration", "line_kind")
        VALUES (v_company, v_id, cardinality(v_group_ledgers) + 1 + v_tax_lines, v_tax_ledger,
                (CASE WHEN v_sales THEN 0 ELSE v_tax_amount END)::numeric(18,2),
                (CASE WHEN v_sales THEN v_tax_amount ELSE 0 END)::numeric(18,2), v_tax_label, 'tax');
      END IF;
    END LOOP;
  END IF;
  IF v_round_off <> 0 THEN
    v_ro_credit := (v_sales AND v_round_off > 0) OR (NOT v_sales AND v_round_off < 0);
    INSERT INTO "app"."voucher_lines" ("company_id", "voucher_id", "line_no", "ledger_id", "debit", "credit")
    VALUES (v_company, v_id, cardinality(v_group_ledgers) + 2 + v_tax_lines, v_round_ledger,
            (CASE WHEN v_ro_credit THEN 0 ELSE abs(v_round_off) END)::numeric(18,2),
            (CASE WHEN v_ro_credit THEN abs(v_round_off) ELSE 0 END)::numeric(18,2));
  END IF;
  RETURN v_id;
END
$$;

REVOKE ALL ON FUNCTION "app"."save_invoice_draft"(uuid, text, uuid, date, date, text, text, jsonb, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION "app"."save_invoice_draft"(uuid, text, uuid, date, date, text, text, jsonb, text, text) TO app_runtime;
COMMENT ON FUNCTION "app"."save_invoice_draft"(uuid, text, uuid, date, date, text, text, jsonb, text, text) IS
  'SECURITY DEFINER (owner app_definer, search_path empty): creates or edits a DRAFT sales invoice or purchase bill of the CURRENT company; needs vouchers.create; computes every amount in exact numeric (CA-12 rounding of the total only; a line amount with more than 2 decimals is refused) and writes the balanced voucher lines; with GST (a line carrying a tax rate, a regular company with a GSTIN) it works out CGST + SGST or IGST under the company tax_rounding option and posts the tax lines. Phase 3a, D-058; GST Phase 4, D-065. Not CA-verified.';

RESET ROLE;
REVOKE CREATE ON SCHEMA "app" FROM app_definer;
