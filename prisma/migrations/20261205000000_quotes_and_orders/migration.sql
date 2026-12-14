-- Phase 3c (docs/features/3c-quotations-and-orders.md): quotations, sales orders and purchase orders. Runs as `app_owner`.
-- THE FRAME: these are BUSINESS DOCUMENTS, not accounting entries. A document never posts, never changes stock, never reaches a
-- ledger, the trial balance, the stock summary or any report (INV-02, INV-09), and it is not a tax invoice. No accounting rule is
-- needed here and none is invented: the amounts are DISPLAY ONLY, worked out with the same exact arithmetic and the same
-- rounding choices as an invoice (an exact line amount, the company's `tax_rounding` option, CA-12 whole-rupee total), and the
-- document has no Round Off ledger because nothing is posted. The only decisions below are structural and are listed in the
-- feature spec as `Accepted (delegated)` proposals for the owner and the Chartered Accountant. NOT CA-verified.
--
-- WHAT THIS MIGRATION ADDS
--   * `business_documents` (the header: kind quotation | sales_order | purchase_order, status, number, dates, party, GST
--     snapshot and the display totals), `business_document_lines`, `business_document_tax_lines`, and
--     `business_document_sequences` (a counter per company, financial year and kind that never touches a voucher number);
--   * guard triggers: content can change only while the document is a draft, status moves only along the allowed paths,
--     numbers can only go up by one, nothing is deleted or truncated;
--   * the reviewed SECURITY DEFINER functions save / discard / issue / set status / revise / convert. `convert_business_document`
--     creates an ordinary DRAFT invoice or bill through the existing `save_invoice_draft` and records the link; it reserves
--     no stock and checks no stock (the invoice checks apply when that invoice is posted).
-- No new permission: every write needs vouchers.create, every read vouchers.view (the existing catalogue is unchanged).
-- ALL arithmetic is exact `numeric` in SQL, never a float. No comment INSIDE a function body may use the words that the review
-- gate looks for as SQL (from, join, execute, update, insert into ...), so those comments are worded around them.

-- ===== 1. Tables ============================================================================================
CREATE TABLE "app"."business_documents" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "company_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    -- NULL while a draft: the year, the number and the issuing are set when the document is issued.
    "fy_id" UUID,
    "number" TEXT,
    "document_date" DATE NOT NULL,
    "valid_until" DATE,
    "delivery_date" DATE,
    "party_ledger_id" UUID NOT NULL,
    "notes" TEXT,
    "subtotal" "app"."money_amount" NOT NULL,
    "tax_total" "app"."money_amount" NOT NULL DEFAULT 0,
    "round_off" "app"."money_amount" NOT NULL,
    "total" "app"."money_amount" NOT NULL,
    "gst_taxed" BOOLEAN NOT NULL DEFAULT false,
    "place_of_supply" TEXT,
    "company_gstin" TEXT,
    "company_state" TEXT,
    "party_gstin" TEXT,
    "party_state" TEXT,
    "tax_rounding" TEXT,
    -- The earlier version this draft revises, and the invoice draft or bill draft created from this document.
    "revises_id" UUID,
    "converted_voucher_id" UUID,
    "status_reason" TEXT,
    "status_changed_at" TIMESTAMPTZ(6),
    "status_changed_by" UUID,
    "idempotency_key" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" UUID,
    "issued_at" TIMESTAMPTZ(6),
    "issued_by" UUID,
    "discarded_at" TIMESTAMPTZ(6),
    "discarded_by" UUID,

    CONSTRAINT "business_documents_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "business_documents_company_id_id_key" ON "app"."business_documents"("company_id", "id");
-- A number is unique per company, year and kind, and is never given to another document.
CREATE UNIQUE INDEX "business_documents_number_key" ON "app"."business_documents"("company_id", "fy_id", "kind", "number") WHERE "number" IS NOT NULL;
CREATE UNIQUE INDEX "business_documents_idempotency_key" ON "app"."business_documents"("company_id", "idempotency_key") WHERE "idempotency_key" IS NOT NULL;
-- At most one live (not discarded) revision per document.
CREATE UNIQUE INDEX "business_documents_one_revision" ON "app"."business_documents"("company_id", "revises_id")
  WHERE "revises_id" IS NOT NULL AND "status" <> 'discarded';
CREATE INDEX "business_documents_company_kind_idx" ON "app"."business_documents"("company_id", "kind", "document_date" DESC, "id");
CREATE INDEX "business_documents_company_party_idx" ON "app"."business_documents"("company_id", "party_ledger_id");
ALTER TABLE "app"."business_documents" ADD CONSTRAINT "business_documents_company_fkey"
  FOREIGN KEY ("company_id") REFERENCES "app"."companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."business_documents" ADD CONSTRAINT "business_documents_fy_fkey"
  FOREIGN KEY ("company_id", "fy_id") REFERENCES "app"."financial_years"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."business_documents" ADD CONSTRAINT "business_documents_party_fkey"
  FOREIGN KEY ("company_id", "party_ledger_id") REFERENCES "app"."ledgers"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."business_documents" ADD CONSTRAINT "business_documents_revises_fkey"
  FOREIGN KEY ("company_id", "revises_id") REFERENCES "app"."business_documents"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."business_documents" ADD CONSTRAINT "business_documents_converted_fkey"
  FOREIGN KEY ("company_id", "converted_voucher_id") REFERENCES "app"."vouchers"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."business_documents" ADD CONSTRAINT "business_documents_kind_valid"
  CHECK ("kind" IN ('quotation', 'sales_order', 'purchase_order'));
ALTER TABLE "app"."business_documents" ADD CONSTRAINT "business_documents_status_valid"
  CHECK ("status" IN ('draft', 'issued', 'accepted', 'rejected', 'expired', 'confirmed', 'cancelled', 'converted', 'superseded', 'discarded'));
-- accepted, rejected and expired belong to a quotation; confirmed and cancelled to an order.
ALTER TABLE "app"."business_documents" ADD CONSTRAINT "business_documents_status_kind"
  CHECK (("kind" = 'quotation' AND "status" NOT IN ('confirmed', 'cancelled'))
      OR ("kind" <> 'quotation' AND "status" NOT IN ('accepted', 'rejected', 'expired')));
ALTER TABLE "app"."business_documents" ADD CONSTRAINT "business_documents_date_sane"
  CHECK ("document_date" BETWEEN DATE '2000-01-01' AND DATE '2100-12-31');
-- Valid-until belongs to a quotation and delivery date to an order; neither is before the document date.
ALTER TABLE "app"."business_documents" ADD CONSTRAINT "business_documents_dates_valid" CHECK (
  ("valid_until" IS NULL OR ("kind" = 'quotation' AND "valid_until" BETWEEN "document_date" AND DATE '2100-12-31'))
  AND ("delivery_date" IS NULL OR ("kind" <> 'quotation' AND "delivery_date" BETWEEN "document_date" AND DATE '2100-12-31'))
);
ALTER TABLE "app"."business_documents" ADD CONSTRAINT "business_documents_notes_valid"
  CHECK ("notes" IS NULL OR (length("notes") BETWEEN 1 AND 500 AND "notes" !~ '[[:cntrl:]]'));
ALTER TABLE "app"."business_documents" ADD CONSTRAINT "business_documents_number_valid"
  CHECK ("number" IS NULL OR (length("number") BETWEEN 1 AND 40 AND "number" !~ '[[:cntrl:]]'));
ALTER TABLE "app"."business_documents" ADD CONSTRAINT "business_documents_idempotency_key_valid"
  CHECK ("idempotency_key" IS NULL OR "idempotency_key" ~ '^[A-Za-z0-9_-]{8,64}$');
-- A draft or discarded document has no number, year or issuing; every other one has all four.
ALTER TABLE "app"."business_documents" ADD CONSTRAINT "business_documents_issued_shape" CHECK (
  ("status" IN ('draft', 'discarded') AND "number" IS NULL AND "fy_id" IS NULL AND "issued_at" IS NULL AND "issued_by" IS NULL)
  OR ("status" NOT IN ('draft', 'discarded') AND "number" IS NOT NULL AND "fy_id" IS NOT NULL AND "issued_at" IS NOT NULL AND "issued_by" IS NOT NULL)
);
ALTER TABLE "app"."business_documents" ADD CONSTRAINT "business_documents_discarded_shape"
  CHECK (("status" = 'discarded') = ("discarded_at" IS NOT NULL AND "discarded_by" IS NOT NULL));
-- The link to the invoice or bill draft exists exactly while the document is `converted`.
ALTER TABLE "app"."business_documents" ADD CONSTRAINT "business_documents_converted_shape"
  CHECK (("status" = 'converted') = ("converted_voucher_id" IS NOT NULL));
-- A reason is at most 500 characters; cancelling needs one of at least 10 (a structural proposal, see the feature spec).
ALTER TABLE "app"."business_documents" ADD CONSTRAINT "business_documents_reason_valid" CHECK (
  ("status_reason" IS NULL OR (length("status_reason") BETWEEN 1 AND 500 AND "status_reason" !~ '[[:cntrl:]]'))
  AND ("status" <> 'cancelled' OR ("status_reason" IS NOT NULL AND length("status_reason") >= 10))
);
ALTER TABLE "app"."business_documents" ADD CONSTRAINT "business_documents_not_own_revision" CHECK ("revises_id" IS DISTINCT FROM "id");
-- The same arithmetic as an invoice (the total is the whole-rupee amount floor(subtotal + tax + 0.5), CA-12), shown, never posted.
ALTER TABLE "app"."business_documents" ADD CONSTRAINT "business_documents_amounts_valid" CHECK (
  "subtotal" > 0
  AND "tax_total" >= 0
  AND "total" > 0
  AND "total" = floor("subtotal" + "tax_total" + 0.5)
  AND "round_off" = "total" - "subtotal" - "tax_total"
  AND "round_off" BETWEEN -0.49 AND 0.50
);
ALTER TABLE "app"."business_documents" ADD CONSTRAINT "business_documents_gst_valid" CHECK (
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

CREATE TABLE "app"."business_document_lines" (
    "document_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "company_id" UUID NOT NULL,
    "description" TEXT NOT NULL,
    "item_id" UUID,
    "quantity" NUMERIC(15,3) NOT NULL,
    "rate" "app"."money_amount" NOT NULL,
    "amount" "app"."money_amount" NOT NULL,
    "tax_rate_id" UUID,
    "tax_rate_percent" DECIMAL(6,3),
    "hsn_sac" TEXT,
    "cgst" "app"."money_amount",
    "sgst" "app"."money_amount",
    "igst" "app"."money_amount",

    CONSTRAINT "business_document_lines_pkey" PRIMARY KEY ("document_id", "line_no")
);
ALTER TABLE "app"."business_document_lines" ADD CONSTRAINT "business_document_lines_document_fkey"
  FOREIGN KEY ("company_id", "document_id") REFERENCES "app"."business_documents"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."business_document_lines" ADD CONSTRAINT "business_document_lines_item_fkey"
  FOREIGN KEY ("company_id", "item_id") REFERENCES "app"."items"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."business_document_lines" ADD CONSTRAINT "business_document_lines_tax_rate_fkey"
  FOREIGN KEY ("company_id", "tax_rate_id") REFERENCES "app"."tax_rates"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."business_document_lines" ADD CONSTRAINT "business_document_lines_line_no_valid" CHECK ("line_no" BETWEEN 1 AND 100);
ALTER TABLE "app"."business_document_lines" ADD CONSTRAINT "business_document_lines_description_valid"
  CHECK (length("description") BETWEEN 1 AND 200 AND "description" !~ '[[:cntrl:]]');
ALTER TABLE "app"."business_document_lines" ADD CONSTRAINT "business_document_lines_quantity_valid" CHECK ("quantity" > 0);
ALTER TABLE "app"."business_document_lines" ADD CONSTRAINT "business_document_lines_rate_valid" CHECK ("rate" >= 0);
-- D-027: the amount is EXACTLY quantity x rate; a product with more than two decimals cannot be stored (it is refused, never rounded).
ALTER TABLE "app"."business_document_lines" ADD CONSTRAINT "business_document_lines_amount_exact"
  CHECK ("amount" > 0 AND "amount" = "quantity" * "rate");
ALTER TABLE "app"."business_document_lines" ADD CONSTRAINT "business_document_lines_tax_valid" CHECK (
  (("tax_rate_id" IS NULL) = ("tax_rate_percent" IS NULL))
  AND ("tax_rate_percent" IS NULL OR ("tax_rate_percent" >= 0 AND "tax_rate_percent" <= 100))
  AND ("hsn_sac" IS NULL OR "hsn_sac" ~ '^([0-9]{4}|[0-9]{6}|[0-9]{8})$')
  AND (("cgst" IS NULL) = ("sgst" IS NULL) AND ("sgst" IS NULL) = ("igst" IS NULL))
  AND ("cgst" IS NULL OR ("tax_rate_id" IS NOT NULL AND "cgst" >= 0 AND "sgst" >= 0 AND "igst" >= 0
                          AND "cgst" = "sgst" AND ("igst" = 0 OR "cgst" = 0)))
);

-- The tax of one document per rate, worked out under the company's `tax_rounding` option when the document was saved.
CREATE TABLE "app"."business_document_tax_lines" (
    "document_id" UUID NOT NULL,
    "rate_percent" DECIMAL(6,3) NOT NULL,
    "company_id" UUID NOT NULL,
    "taxable" "app"."money_amount" NOT NULL,
    "cgst" "app"."money_amount" NOT NULL,
    "sgst" "app"."money_amount" NOT NULL,
    "igst" "app"."money_amount" NOT NULL,

    CONSTRAINT "business_document_tax_lines_pkey" PRIMARY KEY ("document_id", "rate_percent")
);
ALTER TABLE "app"."business_document_tax_lines" ADD CONSTRAINT "business_document_tax_lines_document_fkey"
  FOREIGN KEY ("company_id", "document_id") REFERENCES "app"."business_documents"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."business_document_tax_lines" ADD CONSTRAINT "business_document_tax_lines_valid" CHECK (
  "rate_percent" >= 0 AND "rate_percent" <= 100 AND "taxable" > 0
  AND "cgst" >= 0 AND "sgst" >= 0 AND "igst" >= 0
  AND "cgst" = "sgst"
  AND ("igst" = 0 OR "cgst" = 0));

-- One counter per company, financial year and kind. It is its own table, so a document number can never collide with, or
-- consume, a voucher number. Internal: only the issuing function touches it, and it can only go up by one.
CREATE TABLE "app"."business_document_sequences" (
    "company_id" UUID NOT NULL,
    "fy_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "last_number" BIGINT NOT NULL,

    CONSTRAINT "business_document_sequences_pkey" PRIMARY KEY ("company_id", "fy_id", "kind")
);
ALTER TABLE "app"."business_document_sequences" ADD CONSTRAINT "business_document_sequences_fy_fkey"
  FOREIGN KEY ("company_id", "fy_id") REFERENCES "app"."financial_years"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."business_document_sequences" ADD CONSTRAINT "business_document_sequences_positive" CHECK ("last_number" >= 1);
ALTER TABLE "app"."business_document_sequences" ADD CONSTRAINT "business_document_sequences_kind_valid"
  CHECK ("kind" IN ('quotation', 'sales_order', 'purchase_order'));

-- ===== 2. Guards and immutability (triggers: they also bind direct SQL) =====================================
-- Plain SECURITY INVOKER, like the voucher engine's own guards: they read other tables with the privileges of the invoking role.
CREATE FUNCTION "app"."business_documents_guard"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ''
  AS $$
DECLARE
  v_free text[];
  v_allowed boolean;
  v_party_kind text;
  v_want text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'draft' THEN
      RAISE EXCEPTION 'kg_document_status' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NEW."id" <> OLD."id" OR NEW."company_id" <> OLD."company_id" OR NEW."kind" <> OLD."kind"
       OR NEW."revises_id" IS DISTINCT FROM OLD."revises_id" OR NEW."created_at" <> OLD."created_at"
       OR NEW."created_by" IS DISTINCT FROM OLD."created_by" OR NEW."idempotency_key" IS DISTINCT FROM OLD."idempotency_key" THEN
      RAISE EXCEPTION 'kg_immutable' USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD."status" = 'discarded' THEN
      RAISE EXCEPTION 'kg_document_immutable' USING ERRCODE = 'restrict_violation';
    END IF;
    -- The paths a status may take. A draft may stay a draft (its content is edited); nothing else may stay where it is,
    -- except a converted document, whose link is replaced when the earlier invoice draft was discarded.
    v_allowed := CASE OLD."status"
      WHEN 'draft' THEN NEW."status" IN ('draft', 'issued', 'discarded')
      WHEN 'issued' THEN NEW."status" IN ('accepted', 'rejected', 'expired', 'confirmed', 'cancelled', 'superseded', 'converted')
      WHEN 'accepted' THEN NEW."status" IN ('converted', 'superseded')
      WHEN 'rejected' THEN NEW."status" = 'superseded'
      WHEN 'expired' THEN NEW."status" = 'superseded'
      WHEN 'confirmed' THEN NEW."status" IN ('cancelled', 'converted', 'superseded')
      WHEN 'converted' THEN NEW."status" = 'converted'
      ELSE false
    END;
    IF NOT v_allowed THEN
      RAISE EXCEPTION 'kg_document_status' USING ERRCODE = 'check_violation';
    END IF;
    -- Once a document leaves the draft state its content never changes: only the lifecycle columns of the step taken may.
    IF OLD."status" = 'draft' AND NEW."status" = 'issued' THEN
      v_free := ARRAY['status', 'number', 'fy_id', 'issued_at', 'issued_by', 'status_changed_at', 'status_changed_by'];
    ELSIF OLD."status" = 'draft' AND NEW."status" = 'discarded' THEN
      v_free := ARRAY['status', 'discarded_at', 'discarded_by', 'status_changed_at', 'status_changed_by'];
    ELSIF OLD."status" <> 'draft' THEN
      v_free := ARRAY['status', 'status_reason', 'status_changed_at', 'status_changed_by', 'converted_voucher_id'];
    END IF;
    IF v_free IS NOT NULL AND (to_jsonb(NEW) - v_free) IS DISTINCT FROM (to_jsonb(OLD) - v_free) THEN
      RAISE EXCEPTION 'kg_document_immutable' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  -- A draft's party is a customer (quotation, sales order) or a supplier (purchase order).
  IF NEW."status" = 'draft' THEN
    SELECT g."party_kind" INTO v_party_kind FROM "app"."ledgers" g WHERE g."id" = NEW."party_ledger_id" AND g."company_id" = NEW."company_id";
    v_want := CASE WHEN NEW."kind" = 'purchase_order' THEN 'supplier' ELSE 'customer' END;
    IF v_party_kind IS DISTINCT FROM v_want THEN
      RAISE EXCEPTION 'kg_document_party_kind' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER "business_documents_guard" BEFORE INSERT OR UPDATE ON "app"."business_documents"
  FOR EACH ROW EXECUTE FUNCTION "app"."business_documents_guard"();

-- Lines and tax lines may be added or removed only while their document is a draft; they are never changed in place.
CREATE FUNCTION "app"."business_document_lines_guard"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ''
  AS $$
DECLARE
  v_status text;
  v_document uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD."document_id" ELSE NEW."document_id" END;
BEGIN
  SELECT d."status" INTO v_status FROM "app"."business_documents" d WHERE d."id" = v_document;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'kg_document_immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'kg_immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;
CREATE TRIGGER "business_document_lines_guard" BEFORE INSERT OR UPDATE OR DELETE ON "app"."business_document_lines"
  FOR EACH ROW EXECUTE FUNCTION "app"."business_document_lines_guard"();
CREATE TRIGGER "business_document_tax_lines_guard" BEFORE INSERT OR UPDATE OR DELETE ON "app"."business_document_tax_lines"
  FOR EACH ROW EXECUTE FUNCTION "app"."business_document_lines_guard"();

-- The counter can only move up by exactly one, and its key never changes, whoever runs the statement (a number is never reused).
CREATE FUNCTION "app"."business_document_sequences_monotonic"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ''
  AS $$
BEGIN
  IF NEW."company_id" IS DISTINCT FROM OLD."company_id"
     OR NEW."fy_id" IS DISTINCT FROM OLD."fy_id"
     OR NEW."kind" IS DISTINCT FROM OLD."kind"
     OR NEW."last_number" <> OLD."last_number" + 1 THEN
    RAISE EXCEPTION 'kg_number_never_reused' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER "business_document_sequences_monotonic" BEFORE UPDATE ON "app"."business_document_sequences"
  FOR EACH ROW EXECUTE FUNCTION "app"."business_document_sequences_monotonic"();

-- Nothing here is ever deleted or truncated (the reject function is the voucher engine's own).
CREATE TRIGGER "business_documents_no_delete" BEFORE DELETE ON "app"."business_documents"
  FOR EACH ROW EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "business_documents_no_truncate" BEFORE TRUNCATE ON "app"."business_documents"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "business_document_lines_no_truncate" BEFORE TRUNCATE ON "app"."business_document_lines"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "business_document_tax_lines_no_truncate" BEFORE TRUNCATE ON "app"."business_document_tax_lines"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "business_document_sequences_no_delete" BEFORE DELETE ON "app"."business_document_sequences"
  FOR EACH ROW EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "business_document_sequences_no_truncate" BEFORE TRUNCATE ON "app"."business_document_sequences"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."vouchers_reject_change"();

-- ===== 3. Audit capture (full row images; the counter is not captured, like the voucher counters) =============
CREATE TRIGGER "audit_capture" AFTER INSERT OR UPDATE OR DELETE ON "app"."business_documents"
  FOR EACH ROW EXECUTE FUNCTION "app"."audit_capture"();
CREATE TRIGGER "audit_capture" AFTER INSERT OR UPDATE OR DELETE ON "app"."business_document_lines"
  FOR EACH ROW EXECUTE FUNCTION "app"."audit_capture"();
CREATE TRIGGER "audit_capture" AFTER INSERT OR UPDATE OR DELETE ON "app"."business_document_tax_lines"
  FOR EACH ROW EXECUTE FUNCTION "app"."audit_capture"();

-- ===== 4. Row-level security and grants (the application role can only READ) ================================
ALTER TABLE "app"."business_documents" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app"."business_documents" FORCE ROW LEVEL SECURITY;
CREATE POLICY "business_documents_select_company" ON "app"."business_documents" FOR SELECT TO app_runtime
  USING ("company_id" = "app"."current_company_id"() AND "app"."has_permission"('vouchers.view'));
CREATE POLICY "business_documents_definer_select" ON "app"."business_documents" FOR SELECT TO app_definer USING (true);
CREATE POLICY "business_documents_definer_insert" ON "app"."business_documents" FOR INSERT TO app_definer WITH CHECK (true);
CREATE POLICY "business_documents_definer_update" ON "app"."business_documents" FOR UPDATE TO app_definer USING (true) WITH CHECK (true);
GRANT SELECT ON "app"."business_documents" TO app_runtime;
GRANT SELECT, INSERT ON "app"."business_documents" TO app_definer;
-- Column-level: the id, company, kind, revised document, idempotency key and creation facts of a document never change.
GRANT UPDATE ("status", "fy_id", "number", "document_date", "valid_until", "delivery_date", "party_ledger_id", "notes",
              "subtotal", "tax_total", "round_off", "total", "gst_taxed", "place_of_supply", "company_gstin", "company_state",
              "party_gstin", "party_state", "tax_rounding", "converted_voucher_id", "status_reason", "status_changed_at",
              "status_changed_by", "issued_at", "issued_by", "discarded_at", "discarded_by")
  ON "app"."business_documents" TO app_definer;

ALTER TABLE "app"."business_document_lines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app"."business_document_lines" FORCE ROW LEVEL SECURITY;
CREATE POLICY "business_document_lines_select_company" ON "app"."business_document_lines" FOR SELECT TO app_runtime
  USING ("company_id" = "app"."current_company_id"() AND "app"."has_permission"('vouchers.view'));
CREATE POLICY "business_document_lines_definer_select" ON "app"."business_document_lines" FOR SELECT TO app_definer USING (true);
CREATE POLICY "business_document_lines_definer_insert" ON "app"."business_document_lines" FOR INSERT TO app_definer WITH CHECK (true);
CREATE POLICY "business_document_lines_definer_delete" ON "app"."business_document_lines" FOR DELETE TO app_definer USING (true);
GRANT SELECT ON "app"."business_document_lines" TO app_runtime;
-- DELETE is granted for replacing the lines of a DRAFT; the trigger above refuses it for any other document.
GRANT SELECT, INSERT, DELETE ON "app"."business_document_lines" TO app_definer;

ALTER TABLE "app"."business_document_tax_lines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app"."business_document_tax_lines" FORCE ROW LEVEL SECURITY;
CREATE POLICY "business_document_tax_lines_select_company" ON "app"."business_document_tax_lines" FOR SELECT TO app_runtime
  USING ("company_id" = "app"."current_company_id"() AND "app"."has_permission"('vouchers.view'));
CREATE POLICY "business_document_tax_lines_definer_select" ON "app"."business_document_tax_lines" FOR SELECT TO app_definer USING (true);
CREATE POLICY "business_document_tax_lines_definer_insert" ON "app"."business_document_tax_lines" FOR INSERT TO app_definer WITH CHECK (true);
CREATE POLICY "business_document_tax_lines_definer_delete" ON "app"."business_document_tax_lines" FOR DELETE TO app_definer USING (true);
GRANT SELECT ON "app"."business_document_tax_lines" TO app_runtime;
GRANT SELECT, INSERT, DELETE ON "app"."business_document_tax_lines" TO app_definer;

-- Internal: the application role cannot even read the counter (like the stock posting counter).
ALTER TABLE "app"."business_document_sequences" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app"."business_document_sequences" FORCE ROW LEVEL SECURITY;
CREATE POLICY "business_document_sequences_definer_select" ON "app"."business_document_sequences" FOR SELECT TO app_definer USING (true);
CREATE POLICY "business_document_sequences_definer_insert" ON "app"."business_document_sequences" FOR INSERT TO app_definer WITH CHECK (true);
CREATE POLICY "business_document_sequences_definer_update" ON "app"."business_document_sequences" FOR UPDATE TO app_definer USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON "app"."business_document_sequences" TO app_definer;
GRANT UPDATE ("last_number") ON "app"."business_document_sequences" TO app_definer;

-- ===== 5. Functions (review checklist as in the voucher migration) ==========================================
-- owner app_definer | SET search_path = '' | schema-qualified | permission re-checked here | company from the verified
-- context (never an argument) | EXECUTE only app_runtime | no dynamic SQL.
-- PROVISIONAL technical cap (a resource guard, not a business rule): 100 lines per document.

-- Create or edit a DRAFT. `p_lines` is a JSON array of
--   {"description": "text", "quantity": "2.5", "rate": "10.50", "item_id": uuid, "tax_rate_id": uuid, "hsn_sac": "1234"}
-- with quantity and rate as decimal STRINGS (never JSON numbers); item_id, tax_rate_id and hsn_sac are optional. The database
-- computes every amount exactly: amount = quantity x rate (REFUSED when it has more than two decimals), the subtotal, the tax
-- under the company's tax_rounding option (only when the company is regular with a GSTIN), and the total rounded to the whole
-- rupee (CA-12). Nothing is posted and no ledger is chosen: a document has none.
CREATE FUNCTION "app"."save_business_document_draft"(p_id uuid, p_kind text, p_party uuid, p_date date, p_valid_until date, p_delivery date, p_place text, p_notes text, p_lines jsonb, p_key text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('vouchers.create');
  v_notes text := nullif(btrim(coalesce(p_notes, '')), '');
  v_key text := nullif(btrim(coalesce(p_key, '')), '');
  v_place_in text := nullif(btrim(coalesce(p_place, '')), '');
  v_id uuid := p_id;
  v_status text;
  v_kind text;
  v_party_kind text;
  v_want text;
  v_active boolean;
  v_count integer;
  v_line jsonb;
  v_text text;
  v_item uuid;
  v_description text;
  v_qty numeric;
  v_rate numeric;
  v_exact numeric;
  v_amount numeric;
  v_descriptions text[] := ARRAY[]::text[];
  v_items uuid[] := ARRAY[]::uuid[];
  v_qtys numeric[] := ARRAY[]::numeric[];
  v_rates numeric[] := ARRAY[]::numeric[];
  v_amounts numeric[] := ARRAY[]::numeric[];
  v_pos integer;
  v_subtotal numeric := 0;
  v_total numeric;
  v_round_off numeric;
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
  i integer;
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('quotation', 'sales_order', 'purchase_order') THEN
    RAISE EXCEPTION 'kg_invalid_document_kind' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_date IS NULL OR p_date < DATE '2000-01-01' OR p_date > DATE '2100-12-31' THEN
    RAISE EXCEPTION 'kg_invalid_date' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_valid_until IS NOT NULL AND (p_kind <> 'quotation' OR p_valid_until < p_date OR p_valid_until > DATE '2100-12-31') THEN
    RAISE EXCEPTION 'kg_invalid_valid_until' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_delivery IS NOT NULL AND (p_kind = 'quotation' OR p_delivery < p_date OR p_delivery > DATE '2100-12-31') THEN
    RAISE EXCEPTION 'kg_invalid_delivery_date' USING ERRCODE = 'invalid_parameter_value';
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
    RAISE EXCEPTION 'kg_invalid_document_lines' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_count := jsonb_array_length(p_lines);
  IF v_count < 1 OR v_count > 100 THEN
    RAISE EXCEPTION 'kg_invalid_document_lines' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- The party: an active ledger of THIS company, a customer for a quotation or a sales order, a supplier for a purchase order.
  IF p_party IS NULL THEN
    RAISE EXCEPTION 'kg_invalid_party' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT g."party_kind", g."is_active" INTO v_party_kind, v_active
    FROM "app"."ledgers" g WHERE g."id" = p_party AND g."company_id" = v_company;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  v_want := CASE WHEN p_kind = 'purchase_order' THEN 'supplier' ELSE 'customer' END;
  IF v_party_kind IS DISTINCT FROM v_want THEN
    RAISE EXCEPTION 'kg_document_party_kind' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT v_active THEN
    RAISE EXCEPTION 'kg_ledger_inactive' USING ERRCODE = 'check_violation';
  END IF;

  -- Tax can be shown only for a company that is regular AND has a GSTIN (the same rule as an invoice).
  SELECT r."registration_type", r."gstin", r."state_code" INTO v_reg_type, v_reg_gstin, v_reg_state
    FROM "app"."gst_registration" r WHERE r."company_id" = v_company;
  v_company_taxable := coalesce(FOUND AND v_reg_type = 'regular' AND v_reg_gstin IS NOT NULL AND v_reg_state IS NOT NULL, false);

  IF v_id IS NULL THEN
    -- A repeated submission with the same key returns the document the first call created (never another kind).
    IF v_key IS NOT NULL THEN
      SELECT x."id", x."kind" INTO v_id, v_kind
        FROM "app"."business_documents" x WHERE x."company_id" = v_company AND x."idempotency_key" = v_key;
      IF FOUND THEN
        IF v_kind <> p_kind THEN
          RAISE EXCEPTION 'kg_conflict' USING ERRCODE = 'unique_violation';
        END IF;
        RETURN v_id;
      END IF;
    END IF;
  ELSE
    SELECT x."status", x."kind" INTO v_status, v_kind
      FROM "app"."business_documents" x WHERE x."id" = v_id AND x."company_id" = v_company FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
    END IF;
    IF v_status <> 'draft' THEN
      RAISE EXCEPTION 'kg_document_immutable' USING ERRCODE = 'restrict_violation';
    END IF;
    IF v_kind <> p_kind THEN
      RAISE EXCEPTION 'kg_immutable' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;

  -- Pass 1: validate every line and compute its exact amount; nothing is written yet.
  FOR i IN 0 .. v_count - 1 LOOP
    v_line := p_lines -> i;
    IF jsonb_typeof(v_line) <> 'object' THEN
      RAISE EXCEPTION 'kg_invalid_document_lines' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF jsonb_typeof(v_line -> 'description') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'kg_invalid_line_description' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_description := btrim(v_line ->> 'description');
    IF length(v_description) NOT BETWEEN 1 AND 200 OR v_description ~ '[[:cntrl:]]' THEN
      RAISE EXCEPTION 'kg_invalid_line_description' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    -- The item (optional): an active item of THIS company. Nothing about stock is checked: a document does not touch stock.
    v_item := NULL;
    IF jsonb_typeof(v_line -> 'item_id') = 'string' THEN
      v_text := v_line ->> 'item_id';
      IF v_text !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
        RAISE EXCEPTION 'kg_invalid_document_lines' USING ERRCODE = 'invalid_parameter_value';
      END IF;
      v_item := v_text::uuid;
    ELSIF jsonb_typeof(v_line -> 'item_id') IS NOT NULL AND jsonb_typeof(v_line -> 'item_id') <> 'null' THEN
      RAISE EXCEPTION 'kg_invalid_document_lines' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_hsn := NULL;
    IF v_item IS NOT NULL THEN
      SELECT it."is_active", it."hsn_sac" INTO v_active, v_hsn FROM "app"."items" it WHERE it."id" = v_item AND it."company_id" = v_company;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
      END IF;
      IF NOT v_active THEN
        RAISE EXCEPTION 'kg_item_inactive' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    -- The HSN/SAC code of the line: the one given, else the item's (copied now, so a later change to the item never alters this document).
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
        RAISE EXCEPTION 'kg_invalid_document_lines' USING ERRCODE = 'invalid_parameter_value';
      END IF;
      v_rate_id := v_text::uuid;
    ELSIF jsonb_typeof(v_line -> 'tax_rate_id') IS NOT NULL AND jsonb_typeof(v_line -> 'tax_rate_id') <> 'null' THEN
      RAISE EXCEPTION 'kg_invalid_document_lines' USING ERRCODE = 'invalid_parameter_value';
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

    v_descriptions := array_append(v_descriptions, v_description);
    v_items := array_append(v_items, v_item);
    v_qtys := array_append(v_qtys, v_qty);
    v_rates := array_append(v_rates, v_rate);
    v_amounts := array_append(v_amounts, v_amount);
    v_rate_ids := array_append(v_rate_ids, v_rate_id);
    v_rate_pcts := array_append(v_rate_pcts, v_rate_pct);
    v_hsns := array_append(v_hsns, v_hsn);
    v_subtotal := v_subtotal + v_amount;
  END LOOP;

  -- GST: only when a line carries a rate (a rate on a line already refused a company that may not charge tax, above).
  IF v_any_tax THEN
    SELECT p."tax_rounding" INTO v_policy FROM "app"."company_policies" p WHERE p."company_id" = v_company;
    v_policy := coalesce(v_policy, 'invoice_total_only'); -- a company without a policy row has the defaults
    SELECT d."gstin", d."state_code" INTO v_party_gstin, v_party_state
      FROM "app"."party_tax_details" d WHERE d."company_id" = v_company AND d."ledger_id" = p_party;
    -- Place of supply: the one given, else the party's state, else the company's. Inside the company's state: CGST + SGST, each at
    -- half the rate; anywhere else: IGST at the full rate (exactly the rule an invoice uses).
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
  END IF;

  -- CA-12: round ONLY the final total, to the whole rupee: below 50 paise goes down, 50 paise or more goes up. The round-off is kept
  -- on the document so that the shown figures add up; it is never posted.
  IF v_subtotal + v_tax_total > 9999999999999999.99 THEN
    RAISE EXCEPTION 'kg_invalid_amount' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_total := floor(v_subtotal + v_tax_total + 0.5);
  v_round_off := v_total - v_subtotal - v_tax_total;
  IF v_total <= 0 THEN
    RAISE EXCEPTION 'kg_document_total_zero' USING ERRCODE = 'check_violation';
  END IF;
  IF v_total > 9999999999999999 THEN
    RAISE EXCEPTION 'kg_invalid_amount' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Write the header (or replace the contents of the existing draft).
  IF v_id IS NULL THEN
    BEGIN
      INSERT INTO "app"."business_documents" ("company_id", "kind", "document_date", "valid_until", "delivery_date", "party_ledger_id", "notes",
                                              "subtotal", "tax_total", "round_off", "total", "gst_taxed", "place_of_supply", "company_gstin",
                                              "company_state", "party_gstin", "party_state", "tax_rounding", "idempotency_key", "created_by")
      VALUES (v_company, p_kind, p_date, p_valid_until, p_delivery, p_party, v_notes,
              v_subtotal::numeric(18,2), v_tax_total::numeric(18,2), v_round_off::numeric(18,2), v_total::numeric(18,2), v_any_tax,
              CASE WHEN v_any_tax THEN v_place END, CASE WHEN v_any_tax THEN v_reg_gstin END, CASE WHEN v_any_tax THEN v_reg_state END,
              CASE WHEN v_any_tax THEN v_party_gstin END, CASE WHEN v_any_tax THEN v_party_state END, CASE WHEN v_any_tax THEN v_policy END,
              v_key, "app"."current_user_id"())
      RETURNING "id" INTO v_id;
    EXCEPTION WHEN unique_violation THEN
      -- The same form submitted twice at the same moment: both calls found no document for the key, one insert won. The loser
      -- returns the winner's document (the unique index made it wait for the winner to commit) and creates nothing.
      IF v_key IS NOT NULL THEN
        SELECT x."id", x."kind" INTO v_id, v_kind
          FROM "app"."business_documents" x WHERE x."company_id" = v_company AND x."idempotency_key" = v_key;
        IF FOUND THEN
          IF v_kind <> p_kind THEN
            RAISE EXCEPTION 'kg_conflict' USING ERRCODE = 'unique_violation';
          END IF;
          RETURN v_id;
        END IF;
      END IF;
      RAISE;
    END;
  ELSE
    DELETE FROM "app"."business_document_tax_lines" WHERE "document_id" = v_id AND "company_id" = v_company;
    DELETE FROM "app"."business_document_lines" WHERE "document_id" = v_id AND "company_id" = v_company;
    UPDATE "app"."business_documents"
       SET "document_date" = p_date, "valid_until" = p_valid_until, "delivery_date" = p_delivery, "party_ledger_id" = p_party, "notes" = v_notes,
           "subtotal" = v_subtotal::numeric(18,2), "tax_total" = v_tax_total::numeric(18,2), "round_off" = v_round_off::numeric(18,2),
           "total" = v_total::numeric(18,2), "gst_taxed" = v_any_tax, "place_of_supply" = CASE WHEN v_any_tax THEN v_place END,
           "company_gstin" = CASE WHEN v_any_tax THEN v_reg_gstin END, "company_state" = CASE WHEN v_any_tax THEN v_reg_state END,
           "party_gstin" = CASE WHEN v_any_tax THEN v_party_gstin END, "party_state" = CASE WHEN v_any_tax THEN v_party_state END,
           "tax_rounding" = CASE WHEN v_any_tax THEN v_policy END
     WHERE "id" = v_id AND "company_id" = v_company;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
    END IF;
  END IF;

  FOR i IN 1 .. v_count LOOP
    INSERT INTO "app"."business_document_lines" ("document_id", "line_no", "company_id", "description", "item_id", "quantity", "rate", "amount",
                                                 "tax_rate_id", "tax_rate_percent", "hsn_sac", "cgst", "sgst", "igst")
    VALUES (v_id, i, v_company, v_descriptions[i], v_items[i], v_qtys[i]::numeric(15,3), v_rates[i]::numeric(18,2), v_amounts[i]::numeric(18,2),
            v_rate_ids[i], v_rate_pcts[i]::numeric(6,3), v_hsns[i],
            CASE WHEN v_any_tax AND v_policy = 'per_tax_line' THEN v_l_cgst[i]::numeric(18,2) END,
            CASE WHEN v_any_tax AND v_policy = 'per_tax_line' THEN v_l_sgst[i]::numeric(18,2) END,
            CASE WHEN v_any_tax AND v_policy = 'per_tax_line' THEN v_l_igst[i]::numeric(18,2) END);
  END LOOP;
  FOR i IN 1 .. cardinality(v_g_rates) LOOP
    INSERT INTO "app"."business_document_tax_lines" ("document_id", "rate_percent", "company_id", "taxable", "cgst", "sgst", "igst")
    VALUES (v_id, v_g_rates[i]::numeric(6,3), v_company, v_g_taxable[i]::numeric(18,2), v_g_cgst[i]::numeric(18,2),
            v_g_sgst[i]::numeric(18,2), v_g_igst[i]::numeric(18,2));
  END LOOP;
  RETURN v_id;
END
$$;

-- Throw away a DRAFT document (it was never numbered). Nothing is deleted: the row stays, marked discarded, with who and when.
CREATE FUNCTION "app"."discard_business_document_draft"(p_id uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('vouchers.create');
  v_status text;
BEGIN
  SELECT d."status" INTO v_status FROM "app"."business_documents" d WHERE d."id" = p_id AND d."company_id" = v_company FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_status = 'discarded' THEN
    RETURN; -- discarding twice is harmless
  END IF;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'kg_document_status' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE "app"."business_documents"
     SET "status" = 'discarded', "discarded_at" = clock_timestamp(), "discarded_by" = "app"."current_user_id"(),
         "status_changed_at" = clock_timestamp(), "status_changed_by" = "app"."current_user_id"()
   WHERE "id" = p_id AND "company_id" = v_company;
END
$$;

-- Issue a DRAFT: it takes the next number of its kind in the financial year that contains its date, becomes read-only, and (when it
-- revises an earlier document) the earlier one becomes superseded. Issuing twice returns the number the first call gave.
CREATE FUNCTION "app"."issue_business_document"(p_id uuid) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('vouchers.create');
  v "app"."business_documents"%ROWTYPE;
  v_active boolean;
  v_fy uuid;
  v_orig_status text;
  v_n bigint;
  v_number text;
BEGIN
  SELECT * INTO v FROM "app"."business_documents" d WHERE d."id" = p_id AND d."company_id" = v_company FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v."status" = 'issued' THEN
    RETURN v."number";
  END IF;
  IF v."status" <> 'draft' THEN
    RAISE EXCEPTION 'kg_document_status' USING ERRCODE = 'check_violation';
  END IF;
  SELECT g."is_active" INTO v_active FROM "app"."ledgers" g WHERE g."id" = v."party_ledger_id" AND g."company_id" = v_company;
  IF NOT FOUND OR NOT v_active THEN
    RAISE EXCEPTION 'kg_ledger_inactive' USING ERRCODE = 'check_violation';
  END IF;
  -- The financial year that contains the document date. Its lock status is not consulted: a document posts nothing.
  SELECT f."id" INTO v_fy FROM "app"."financial_years" f
   WHERE f."company_id" = v_company AND v."document_date" BETWEEN f."start_date" AND f."end_date";
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_no_financial_year' USING ERRCODE = 'check_violation';
  END IF;
  -- The earlier version, when this draft revises one: it must still be in a state that may be revised.
  IF v."revises_id" IS NOT NULL THEN
    SELECT o."status" INTO v_orig_status FROM "app"."business_documents" o
     WHERE o."id" = v."revises_id" AND o."company_id" = v_company FOR UPDATE;
    IF NOT FOUND OR v_orig_status NOT IN ('issued', 'accepted', 'rejected', 'expired', 'confirmed') THEN
      RAISE EXCEPTION 'kg_document_status' USING ERRCODE = 'check_violation';
    END IF;
    UPDATE "app"."business_documents"
       SET "status" = 'superseded', "status_changed_at" = clock_timestamp(), "status_changed_by" = "app"."current_user_id"()
     WHERE "id" = v."revises_id" AND "company_id" = v_company;
  END IF;
  -- The number: the counter of this company, year and kind goes up by one under its row lock (never reused, never touching a voucher counter).
  INSERT INTO "app"."business_document_sequences" ("company_id", "fy_id", "kind", "last_number")
  VALUES (v_company, v_fy, v."kind", 1)
  ON CONFLICT ("company_id", "fy_id", "kind")
    DO UPDATE SET "last_number" = "app"."business_document_sequences"."last_number" + 1
  RETURNING "last_number" INTO v_n;
  v_number := (CASE v."kind" WHEN 'quotation' THEN 'QT-' WHEN 'sales_order' THEN 'SO-' ELSE 'PO-' END) || v_n::text;
  UPDATE "app"."business_documents"
     SET "status" = 'issued', "number" = v_number, "fy_id" = v_fy, "issued_at" = clock_timestamp(), "issued_by" = "app"."current_user_id"(),
         "status_changed_at" = clock_timestamp(), "status_changed_by" = "app"."current_user_id"()
   WHERE "id" = v."id" AND "company_id" = v_company;
  RETURN v_number;
END
$$;

-- Move an issued document along its path: a quotation to accepted, rejected or expired; an order to confirmed or cancelled.
-- Cancelling needs a written reason of at least 10 characters; the others may carry one. A quotation expires only after its
-- valid-until date (India date). Asking for the status the document already has changes nothing.
CREATE FUNCTION "app"."set_business_document_status"(p_id uuid, p_status text, p_reason text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('vouchers.create');
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v "app"."business_documents"%ROWTYPE;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('accepted', 'rejected', 'expired', 'confirmed', 'cancelled') THEN
    RAISE EXCEPTION 'kg_invalid_status' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_reason IS NOT NULL AND (length(v_reason) > 500 OR v_reason ~ '[[:cntrl:]]') THEN
    RAISE EXCEPTION 'kg_invalid_reason' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_status = 'cancelled' AND (v_reason IS NULL OR length(v_reason) < 10) THEN
    RAISE EXCEPTION 'kg_document_reason_required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO v FROM "app"."business_documents" d WHERE d."id" = p_id AND d."company_id" = v_company FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF (v."kind" = 'quotation' AND p_status NOT IN ('accepted', 'rejected', 'expired'))
     OR (v."kind" <> 'quotation' AND p_status NOT IN ('confirmed', 'cancelled')) THEN
    RAISE EXCEPTION 'kg_document_status' USING ERRCODE = 'check_violation';
  END IF;
  IF v."status" = p_status THEN
    RETURN;
  END IF;
  IF NOT (v."status" = 'issued' OR (p_status = 'cancelled' AND v."status" = 'confirmed')) THEN
    RAISE EXCEPTION 'kg_document_status' USING ERRCODE = 'check_violation';
  END IF;
  IF p_status = 'expired' AND (v."valid_until" IS NULL OR v."valid_until" >= (clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date) THEN
    RAISE EXCEPTION 'kg_document_not_expired' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE "app"."business_documents"
     SET "status" = p_status, "status_reason" = v_reason, "status_changed_at" = clock_timestamp(), "status_changed_by" = "app"."current_user_id"()
   WHERE "id" = v."id" AND "company_id" = v_company;
END
$$;

-- Revise: a NEW DRAFT that carries the header and lines of an issued document as they are, linked to it. The earlier document
-- becomes superseded only when the revision is issued, so discarding the revision leaves the earlier one exactly as it was.
-- One live revision per document.
CREATE FUNCTION "app"."revise_business_document"(p_id uuid) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('vouchers.create');
  v "app"."business_documents"%ROWTYPE;
  v_new uuid;
BEGIN
  SELECT * INTO v FROM "app"."business_documents" d WHERE d."id" = p_id AND d."company_id" = v_company FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v."status" NOT IN ('issued', 'accepted', 'rejected', 'expired', 'confirmed') THEN
    RAISE EXCEPTION 'kg_document_status' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM "app"."business_documents" r WHERE r."company_id" = v_company AND r."revises_id" = v."id" AND r."status" <> 'discarded') THEN
    RAISE EXCEPTION 'kg_revision_exists' USING ERRCODE = 'unique_violation';
  END IF;
  INSERT INTO "app"."business_documents" ("company_id", "kind", "document_date", "valid_until", "delivery_date", "party_ledger_id", "notes",
                                          "subtotal", "tax_total", "round_off", "total", "gst_taxed", "place_of_supply", "company_gstin",
                                          "company_state", "party_gstin", "party_state", "tax_rounding", "revises_id", "created_by")
  VALUES (v_company, v."kind", v."document_date", v."valid_until", v."delivery_date", v."party_ledger_id", v."notes",
          v."subtotal", v."tax_total", v."round_off", v."total", v."gst_taxed", v."place_of_supply", v."company_gstin",
          v."company_state", v."party_gstin", v."party_state", v."tax_rounding", v."id", "app"."current_user_id"())
  RETURNING "id" INTO v_new;
  INSERT INTO "app"."business_document_lines" ("document_id", "line_no", "company_id", "description", "item_id", "quantity", "rate", "amount",
                                               "tax_rate_id", "tax_rate_percent", "hsn_sac", "cgst", "sgst", "igst")
  SELECT v_new, l."line_no", l."company_id", l."description", l."item_id", l."quantity", l."rate", l."amount",
         l."tax_rate_id", l."tax_rate_percent", l."hsn_sac", l."cgst", l."sgst", l."igst"
    FROM "app"."business_document_lines" l WHERE l."document_id" = v."id" AND l."company_id" = v_company ORDER BY l."line_no";
  INSERT INTO "app"."business_document_tax_lines" ("document_id", "rate_percent", "company_id", "taxable", "cgst", "sgst", "igst")
  SELECT v_new, t."rate_percent", t."company_id", t."taxable", t."cgst", t."sgst", t."igst"
    FROM "app"."business_document_tax_lines" t WHERE t."document_id" = v."id" AND t."company_id" = v_company ORDER BY t."rate_percent";
  RETURN v_new;
END
$$;

-- Convert: create an ordinary DRAFT sales invoice (quotation, sales order) or purchase bill (purchase order) through the existing
-- save_invoice_draft, with the lines, quantities, rates, tax rates, HSN/SAC codes, party, place of supply and notes of the
-- document, and record the link. The lines of a document have no ledger, so the caller chooses ONE ledger for the lines that
-- need one (the invoice checks apply to it as to any invoice). The invoice is dated today (India) and is the user's to review and
-- post. No stock is reserved or checked here. Allowed from an issued or accepted quotation, or a confirmed order. A document that
-- is already converted is refused unless the invoice draft it created was discarded; a repeated call with the same key returns
-- the invoice the first call created.
CREATE FUNCTION "app"."convert_business_document"(p_id uuid, p_ledger uuid, p_key text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('vouchers.create');
  v_key text := nullif(btrim(coalesce(p_key, '')), '');
  v "app"."business_documents"%ROWTYPE;
  v_link_status text;
  v_ok boolean;
  v_lines jsonb;
  v_invoice uuid;
BEGIN
  IF p_ledger IS NULL THEN
    RAISE EXCEPTION 'kg_document_ledger_required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_key IS NOT NULL AND v_key !~ '^[A-Za-z0-9_-]{8,64}$' THEN
    RAISE EXCEPTION 'kg_invalid_argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO v FROM "app"."business_documents" d WHERE d."id" = p_id AND d."company_id" = v_company FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v."status" = 'converted' THEN
    IF v_key IS NOT NULL AND EXISTS (SELECT 1 FROM "app"."vouchers" x
                                      WHERE x."id" = v."converted_voucher_id" AND x."company_id" = v_company AND x."idempotency_key" = v_key) THEN
      RETURN v."converted_voucher_id";
    END IF;
    SELECT x."status" INTO v_link_status FROM "app"."vouchers" x WHERE x."id" = v."converted_voucher_id" AND x."company_id" = v_company;
    IF v_link_status IS DISTINCT FROM 'discarded' THEN
      RAISE EXCEPTION 'kg_already_converted' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    v_ok := CASE WHEN v."kind" = 'quotation' THEN v."status" IN ('issued', 'accepted') ELSE v."status" = 'confirmed' END;
    IF NOT v_ok THEN
      RAISE EXCEPTION 'kg_document_status' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  SELECT jsonb_agg(jsonb_build_object('description', l."description", 'quantity', l."quantity"::text, 'rate', l."rate"::text,
                                      'ledger_id', p_ledger::text, 'item_id', l."item_id"::text, 'tax_rate_id', l."tax_rate_id"::text,
                                      'hsn_sac', l."hsn_sac") ORDER BY l."line_no")
    INTO v_lines
    FROM "app"."business_document_lines" l WHERE l."document_id" = v."id" AND l."company_id" = v_company;
  v_invoice := "app"."save_invoice_draft"(NULL::uuid, CASE WHEN v."kind" = 'purchase_order' THEN 'purchase' ELSE 'sales' END, v."party_ledger_id",
                                          (clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date, NULL::date, NULL::text, v."notes", v_lines,
                                          v_key, v."place_of_supply");
  UPDATE "app"."business_documents"
     SET "status" = 'converted', "converted_voucher_id" = v_invoice, "status_changed_at" = clock_timestamp(),
         "status_changed_by" = "app"."current_user_id"()
   WHERE "id" = v."id" AND "company_id" = v_company;
  RETURN v_invoice;
END
$$;

REVOKE ALL ON FUNCTION
  "app"."save_business_document_draft"(uuid, text, uuid, date, date, date, text, text, jsonb, text),
  "app"."discard_business_document_draft"(uuid), "app"."issue_business_document"(uuid),
  "app"."set_business_document_status"(uuid, text, text), "app"."revise_business_document"(uuid),
  "app"."convert_business_document"(uuid, uuid, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  "app"."save_business_document_draft"(uuid, text, uuid, date, date, date, text, text, jsonb, text),
  "app"."discard_business_document_draft"(uuid), "app"."issue_business_document"(uuid),
  "app"."set_business_document_status"(uuid, text, text), "app"."revise_business_document"(uuid),
  "app"."convert_business_document"(uuid, uuid, text)
  TO app_runtime;

COMMENT ON FUNCTION "app"."save_business_document_draft"(uuid, text, uuid, date, date, date, text, text, jsonb, text) IS
  'SECURITY DEFINER (owner app_definer, search_path empty): creates or edits a DRAFT quotation, sales order or purchase order of the CURRENT company; needs vouchers.create; the party is a customer (quotation, sales order) or a supplier (purchase order); computes every amount in exact numeric for DISPLAY (CA-12 rounding of the total only; a line amount with more than 2 decimals is refused; GST under the company tax_rounding option); posts nothing and touches no stock. Phase 3c.';
COMMENT ON FUNCTION "app"."discard_business_document_draft"(uuid) IS
  'SECURITY DEFINER (owner app_definer, search_path empty): discards a DRAFT business document of the CURRENT company (it stays, marked discarded); needs vouchers.create. Phase 3c.';
COMMENT ON FUNCTION "app"."issue_business_document"(uuid) IS
  'SECURITY DEFINER (owner app_definer, search_path empty): issues a DRAFT business document of the CURRENT company: gives it the next number of its kind (QT-, SO-, PO-) in the financial year of its date, makes it read-only, and supersedes the document it revises; needs vouchers.create. Its own counter, never a voucher number. Phase 3c.';
COMMENT ON FUNCTION "app"."set_business_document_status"(uuid, text, text) IS
  'SECURITY DEFINER (owner app_definer, search_path empty): accepts, rejects or expires a quotation, confirms or cancels an order, of the CURRENT company; cancelling needs a reason of at least 10 characters; needs vouchers.create. Phase 3c.';
COMMENT ON FUNCTION "app"."revise_business_document"(uuid) IS
  'SECURITY DEFINER (owner app_definer, search_path empty): creates a new linked DRAFT that carries the header and lines of an issued business document of the CURRENT company; the earlier one is superseded when the revision is issued; needs vouchers.create. Phase 3c.';
COMMENT ON FUNCTION "app"."convert_business_document"(uuid, uuid, text) IS
  'SECURITY DEFINER (owner app_definer, search_path empty): creates a DRAFT sales invoice or purchase bill from an issued or accepted quotation, a confirmed sales order or a confirmed purchase order of the CURRENT company, through save_invoice_draft, and records the link; no stock is reserved or checked; once only unless that draft was discarded; needs vouchers.create. Phase 3c.';

GRANT CREATE ON SCHEMA "app" TO app_definer;
ALTER FUNCTION "app"."save_business_document_draft"(uuid, text, uuid, date, date, date, text, text, jsonb, text) OWNER TO app_definer;
ALTER FUNCTION "app"."discard_business_document_draft"(uuid) OWNER TO app_definer;
ALTER FUNCTION "app"."issue_business_document"(uuid) OWNER TO app_definer;
ALTER FUNCTION "app"."set_business_document_status"(uuid, text, text) OWNER TO app_definer;
ALTER FUNCTION "app"."revise_business_document"(uuid) OWNER TO app_definer;
ALTER FUNCTION "app"."convert_business_document"(uuid, uuid, text) OWNER TO app_definer;
REVOKE CREATE ON SCHEMA "app" FROM app_definer;
