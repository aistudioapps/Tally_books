-- Phase 3b, migration 1 (D-064; docs/features/3b-items-and-stock.md): items and PERPETUAL STOCK. Runs as `app_owner`.
-- Stock is part of the books (INV-01): the stock value is a ledger (the company's Inventory ledger), purchases of items
-- debit it, sales of items post the cost of goods sold, and the stock report must equal the ledger balance. This migration:
--   * adds the master `items` (never deleted, only deactivated) and the company's choice of stock ledgers (`stock_settings`:
--     Inventory = an active asset ledger, COGS = an active expense ledger, Adjustment = any active ledger);
--   * adds the voucher type `stock_adjustment` (opening stock and count differences) and `voucher_lines.line_kind`
--     ('normal' | 'stock_cost'): a `stock_cost` line is the SYSTEM pair Dr COGS / Cr Inventory (or Dr Adjustment / Cr
--     Inventory) written at posting; it is never part of an invoice's lines, totals or print;
--   * adds `invoice_lines.item_id` (optional) and the tables `stock_movements` (the immutable stock ledger, written ONLY
--     by definer functions while a voucher is being posted, in the SAME transaction), `stock_positions` (running quantity
--     and value per item), `stock_layers` (FIFO), `stock_sequences` (the posting-order counter), `stock_adjustment_lines`;
--   * wires the posting engine: `post_voucher_core` calls the internal `stock_post_voucher`, `reverse_voucher_core` records
--     the link before posting so the stock hook mirrors the original movements at the ORIGINAL cost.
-- THE RULES (all PROVISIONAL, not CA-verified; owner decisions D-061 and D-064 under delegation):
--   1. POSTING ORDER. Cost is computed when the voucher is posted, in posting order (`posting_seq`, a per-company counter
--      whose row lock serialises all stock postings of a company). A back-dated document never re-values earlier issues.
--   2. WEIGHTED AVERAGE: an issue is valued at (position value / position quantity) x quantity issued. FIFO: the oldest
--      purchase layers are consumed first, each at its own cost. Both are rounded half up to the paisa, ONLY here, ONLY for
--      the system cost lines (not the invoice-total rounding of CA-12; the customer's invoice never includes it).
--   3. An issue of the WHOLE quantity on hand takes the whole position value (never below zero), so nothing is left behind.
--   4. NEGATIVE STOCK `not_allowed`: an issue above the quantity on hand is refused (`kg_negative_stock`) under a row lock
--      on the item's position. `allowed`: the short quantity is costed at the last known unit cost (the most recent
--      purchase or adjustment-in with a value), zero when the item never had one. Costs are never negative.
--   5. REVERSAL posts the mirror movements at the ORIGINAL recorded cost (never re-valued). Reversing a receipt that would
--      leave a negative quantity is refused under `not_allowed`. A reversed sale returns to stock as a new FIFO layer.
--   6. The position value is the exact sum of the movement values, so it always equals the Inventory ledger postings of the
--      stock vouchers; a value difference left by negative stock or by a reversal stays on the position until the item is
--      issued out completely (rule 3). The Inventory ledger can carry only stock postings (`kg_stock_ledger_reserved`).
--   7. The valuation method, the negative-stock choice and the Inventory ledger cannot be changed once a posted stock
--      movement exists (`kg_policy_locked`).
-- ALL arithmetic is exact `numeric` in SQL, never a float. No comment INSIDE a function body may use the words that the
-- review gate looks for as SQL (from, join, execute, update, insert into ...), so the comments below are worded around them.

-- ===== 1. Voucher type and line kind ======================================================================
ALTER TABLE "app"."vouchers" DROP CONSTRAINT "vouchers_type_valid";
ALTER TABLE "app"."vouchers" ADD CONSTRAINT "vouchers_type_valid"
  CHECK ("voucher_type" IN ('payment', 'receipt', 'contra', 'journal', 'sales', 'purchase', 'stock_adjustment'));
ALTER TABLE "app"."voucher_sequences" DROP CONSTRAINT "voucher_sequences_type_valid";
ALTER TABLE "app"."voucher_sequences" ADD CONSTRAINT "voucher_sequences_type_valid"
  CHECK ("voucher_type" IN ('payment', 'receipt', 'contra', 'journal', 'sales', 'purchase', 'stock_adjustment'));
ALTER TABLE "app"."voucher_number_formats" DROP CONSTRAINT "voucher_number_formats_type_valid";
ALTER TABLE "app"."voucher_number_formats" ADD CONSTRAINT "voucher_number_formats_type_valid"
  CHECK ("voucher_type" IN ('payment', 'receipt', 'contra', 'journal', 'sales', 'purchase', 'stock_adjustment'));

ALTER TABLE "app"."voucher_lines" ADD COLUMN "line_kind" TEXT NOT NULL DEFAULT 'normal';
ALTER TABLE "app"."voucher_lines" ADD CONSTRAINT "voucher_lines_kind_valid" CHECK ("line_kind" IN ('normal', 'stock_cost'));

-- ===== 2. Items ===========================================================================================
CREATE TABLE "app"."items" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "company_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT,
    "unit" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "sale_rate" "app"."money_amount",
    "purchase_rate" "app"."money_amount",
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" UUID,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by" UUID,

    CONSTRAINT "items_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "items_company_id_id_key" ON "app"."items"("company_id", "id");
CREATE UNIQUE INDEX "items_company_name_key" ON "app"."items"("company_id", lower("name"));
CREATE UNIQUE INDEX "items_company_code_key" ON "app"."items"("company_id", lower("code")) WHERE "code" IS NOT NULL;
ALTER TABLE "app"."items" ADD CONSTRAINT "items_company_id_fkey"
  FOREIGN KEY ("company_id") REFERENCES "app"."companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."items" ADD CONSTRAINT "items_name_valid"
  CHECK (btrim("name") = "name" AND length("name") BETWEEN 1 AND 100 AND "name" !~ '[[:cntrl:]]');
ALTER TABLE "app"."items" ADD CONSTRAINT "items_code_valid"
  CHECK ("code" IS NULL OR "code" ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,19}$');
ALTER TABLE "app"."items" ADD CONSTRAINT "items_unit_valid"
  CHECK (btrim("unit") = "unit" AND length("unit") BETWEEN 1 AND 10 AND "unit" !~ '[[:cntrl:]]');
ALTER TABLE "app"."items" ADD CONSTRAINT "items_rates_valid"
  CHECK (("sale_rate" IS NULL OR "sale_rate" >= 0) AND ("purchase_rate" IS NULL OR "purchase_rate" >= 0));

-- ===== 3. Stock tables ====================================================================================
-- The company's stock ledgers (a row exists only once they were chosen; all three are chosen together).
CREATE TABLE "app"."stock_settings" (
    "company_id" UUID NOT NULL,
    "inventory_ledger_id" UUID NOT NULL,
    "cogs_ledger_id" UUID NOT NULL,
    "adjustment_ledger_id" UUID NOT NULL,

    CONSTRAINT "stock_settings_pkey" PRIMARY KEY ("company_id")
);
ALTER TABLE "app"."stock_settings" ADD CONSTRAINT "stock_settings_inventory_fkey"
  FOREIGN KEY ("company_id", "inventory_ledger_id") REFERENCES "app"."ledgers"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."stock_settings" ADD CONSTRAINT "stock_settings_cogs_fkey"
  FOREIGN KEY ("company_id", "cogs_ledger_id") REFERENCES "app"."ledgers"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."stock_settings" ADD CONSTRAINT "stock_settings_adjustment_fkey"
  FOREIGN KEY ("company_id", "adjustment_ledger_id") REFERENCES "app"."ledgers"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- The Inventory ledger is only for stock: it is never also the COGS or the adjustment ledger.
ALTER TABLE "app"."stock_settings" ADD CONSTRAINT "stock_settings_distinct"
  CHECK ("inventory_ledger_id" <> "cogs_ledger_id" AND "inventory_ledger_id" <> "adjustment_ledger_id");

-- The posting-order counter: ONE row per company. Incremented under its row lock inside the posting transaction, so the
-- order of the numbers is the order of the commits and the lock serialises all stock postings of the company.
CREATE TABLE "app"."stock_sequences" (
    "company_id" UUID NOT NULL,
    "last_seq" BIGINT NOT NULL,

    CONSTRAINT "stock_sequences_pkey" PRIMARY KEY ("company_id")
);
ALTER TABLE "app"."stock_sequences" ADD CONSTRAINT "stock_sequences_company_fkey"
  FOREIGN KEY ("company_id") REFERENCES "app"."companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."stock_sequences" ADD CONSTRAINT "stock_sequences_positive" CHECK ("last_seq" >= 1);

-- Running quantity and value per item (derived; the movements are the record). The value may be negative only through
-- negative stock (setting `allowed`) or a reversal after the goods were sold.
CREATE TABLE "app"."stock_positions" (
    "company_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "qty" NUMERIC(18,3) NOT NULL DEFAULT 0,
    "value" "app"."money_amount" NOT NULL DEFAULT 0,
    "last_in_qty" NUMERIC(18,3) NOT NULL DEFAULT 0,
    "last_in_value" "app"."money_amount" NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "stock_positions_pkey" PRIMARY KEY ("company_id", "item_id")
);
ALTER TABLE "app"."stock_positions" ADD CONSTRAINT "stock_positions_item_fkey"
  FOREIGN KEY ("company_id", "item_id") REFERENCES "app"."items"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."stock_positions" ADD CONSTRAINT "stock_positions_last_in_valid" CHECK ("last_in_qty" >= 0 AND "last_in_value" >= 0);

-- The stock ledger: one immutable row per stock movement.
CREATE TABLE "app"."stock_movements" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "company_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "voucher_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "movement_date" DATE NOT NULL,
    "movement_type" TEXT NOT NULL,
    "qty_in" NUMERIC(18,3) NOT NULL DEFAULT 0,
    "qty_out" NUMERIC(18,3) NOT NULL DEFAULT 0,
    "value_in" "app"."money_amount" NOT NULL DEFAULT 0,
    "value_out" "app"."money_amount" NOT NULL DEFAULT 0,
    "posting_seq" BIGINT NOT NULL,
    "reverses_movement_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "stock_movements_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "stock_movements_company_id_id_key" ON "app"."stock_movements"("company_id", "id");
CREATE UNIQUE INDEX "stock_movements_seq_key" ON "app"."stock_movements"("company_id", "posting_seq");
-- A movement is reversed at most once.
CREATE UNIQUE INDEX "stock_movements_one_reversal" ON "app"."stock_movements"("company_id", "reverses_movement_id")
  WHERE "reverses_movement_id" IS NOT NULL;
CREATE INDEX "stock_movements_item_idx" ON "app"."stock_movements"("company_id", "item_id", "posting_seq");
CREATE INDEX "stock_movements_voucher_idx" ON "app"."stock_movements"("company_id", "voucher_id");
CREATE INDEX "stock_movements_date_idx" ON "app"."stock_movements"("company_id", "movement_date");
ALTER TABLE "app"."stock_movements" ADD CONSTRAINT "stock_movements_item_fkey"
  FOREIGN KEY ("company_id", "item_id") REFERENCES "app"."items"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."stock_movements" ADD CONSTRAINT "stock_movements_voucher_fkey"
  FOREIGN KEY ("company_id", "voucher_id") REFERENCES "app"."vouchers"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."stock_movements" ADD CONSTRAINT "stock_movements_reverses_fkey"
  FOREIGN KEY ("company_id", "reverses_movement_id") REFERENCES "app"."stock_movements"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."stock_movements" ADD CONSTRAINT "stock_movements_type_valid"
  CHECK ("movement_type" IN ('purchase', 'sale', 'adjustment', 'reversal'));
-- Exactly one direction, with a positive quantity; a movement never carries a value on the side it does not use.
ALTER TABLE "app"."stock_movements" ADD CONSTRAINT "stock_movements_one_direction" CHECK (
  ("qty_in" > 0 AND "qty_out" = 0 AND "value_out" = 0) OR ("qty_out" > 0 AND "qty_in" = 0 AND "value_in" = 0)
);
ALTER TABLE "app"."stock_movements" ADD CONSTRAINT "stock_movements_values_valid" CHECK ("value_in" >= 0 AND "value_out" >= 0);
ALTER TABLE "app"."stock_movements" ADD CONSTRAINT "stock_movements_type_direction" CHECK (
  ("movement_type" <> 'purchase' OR "qty_in" > 0) AND ("movement_type" <> 'sale' OR "qty_out" > 0)
);
ALTER TABLE "app"."stock_movements" ADD CONSTRAINT "stock_movements_reversal_link"
  CHECK (("movement_type" = 'reversal') = ("reverses_movement_id" IS NOT NULL));
ALTER TABLE "app"."stock_movements" ADD CONSTRAINT "stock_movements_line_no_valid" CHECK ("line_no" BETWEEN 1 AND 200);
ALTER TABLE "app"."stock_movements" ADD CONSTRAINT "stock_movements_seq_positive" CHECK ("posting_seq" >= 1);

-- FIFO layers: the quantity of one receipt that is still on hand (never below zero, never above what was received).
CREATE TABLE "app"."stock_layers" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "company_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "source_movement_id" UUID NOT NULL,
    "seq" BIGINT NOT NULL,
    "qty_in" NUMERIC(18,3) NOT NULL,
    "qty_remaining" NUMERIC(18,3) NOT NULL,
    "value_remaining" "app"."money_amount" NOT NULL,

    CONSTRAINT "stock_layers_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "stock_layers_source_key" ON "app"."stock_layers"("company_id", "source_movement_id");
CREATE INDEX "stock_layers_open_idx" ON "app"."stock_layers"("company_id", "item_id", "seq") WHERE "qty_remaining" > 0;
ALTER TABLE "app"."stock_layers" ADD CONSTRAINT "stock_layers_item_fkey"
  FOREIGN KEY ("company_id", "item_id") REFERENCES "app"."items"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."stock_layers" ADD CONSTRAINT "stock_layers_source_fkey"
  FOREIGN KEY ("company_id", "source_movement_id") REFERENCES "app"."stock_movements"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."stock_layers" ADD CONSTRAINT "stock_layers_qty_valid"
  CHECK ("qty_in" > 0 AND "qty_remaining" >= 0 AND "qty_remaining" <= "qty_in");
ALTER TABLE "app"."stock_layers" ADD CONSTRAINT "stock_layers_value_valid"
  CHECK ("value_remaining" >= 0 AND ("qty_remaining" > 0 OR "value_remaining" = 0));

-- The lines of a stock adjustment (opening stock, count differences). `value` is the TOTAL value of an 'in' line and is
-- absent on an 'out' line (an issue is valued by the company's method at posting).
CREATE TABLE "app"."stock_adjustment_lines" (
    "voucher_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "company_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "direction" TEXT NOT NULL,
    "quantity" NUMERIC(18,3) NOT NULL,
    "value" "app"."money_amount",
    "reason" TEXT,

    CONSTRAINT "stock_adjustment_lines_pkey" PRIMARY KEY ("voucher_id", "line_no")
);
CREATE INDEX "stock_adjustment_lines_item_idx" ON "app"."stock_adjustment_lines"("company_id", "item_id");
ALTER TABLE "app"."stock_adjustment_lines" ADD CONSTRAINT "stock_adjustment_lines_voucher_fkey"
  FOREIGN KEY ("company_id", "voucher_id") REFERENCES "app"."vouchers"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."stock_adjustment_lines" ADD CONSTRAINT "stock_adjustment_lines_item_fkey"
  FOREIGN KEY ("company_id", "item_id") REFERENCES "app"."items"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app"."stock_adjustment_lines" ADD CONSTRAINT "stock_adjustment_lines_line_no_valid" CHECK ("line_no" BETWEEN 1 AND 100);
ALTER TABLE "app"."stock_adjustment_lines" ADD CONSTRAINT "stock_adjustment_lines_direction_valid" CHECK ("direction" IN ('in', 'out'));
ALTER TABLE "app"."stock_adjustment_lines" ADD CONSTRAINT "stock_adjustment_lines_quantity_valid" CHECK ("quantity" > 0);
ALTER TABLE "app"."stock_adjustment_lines" ADD CONSTRAINT "stock_adjustment_lines_value_valid"
  CHECK (("direction" = 'in') = ("value" IS NOT NULL) AND ("value" IS NULL OR "value" > 0));
ALTER TABLE "app"."stock_adjustment_lines" ADD CONSTRAINT "stock_adjustment_lines_reason_valid"
  CHECK ("reason" IS NULL OR (btrim("reason") = "reason" AND length("reason") BETWEEN 1 AND 200 AND "reason" !~ '[[:cntrl:]]'));

-- An invoice line may carry an item. A line without one behaves exactly as before.
ALTER TABLE "app"."invoice_lines" ADD COLUMN "item_id" UUID;
CREATE INDEX "invoice_lines_company_item_idx" ON "app"."invoice_lines"("company_id", "item_id") WHERE "item_id" IS NOT NULL;
ALTER TABLE "app"."invoice_lines" ADD CONSTRAINT "invoice_lines_item_fkey"
  FOREIGN KEY ("company_id", "item_id") REFERENCES "app"."items"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ===== 4. Structural guards and immutability (triggers: they also bind direct SQL) ============================
-- Plain SECURITY INVOKER, like the voucher engine's own guards.
CREATE FUNCTION "app"."items_guard"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ''
  AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."id" <> OLD."id" OR NEW."company_id" <> OLD."company_id" THEN
      RAISE EXCEPTION 'kg_immutable' USING ERRCODE = 'restrict_violation';
    END IF;
    -- The unit says what a quantity means: it never changes once the item has stock history.
    IF NEW."unit" <> OLD."unit" AND EXISTS (
         SELECT 1 FROM "app"."stock_movements" m WHERE m."company_id" = OLD."company_id" AND m."item_id" = OLD."id") THEN
      RAISE EXCEPTION 'kg_item_in_use' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER "items_guard" BEFORE INSERT OR UPDATE ON "app"."items"
  FOR EACH ROW EXECUTE FUNCTION "app"."items_guard"();

-- A movement is written only while its voucher is a draft being posted (the posting function writes it just before the
-- voucher becomes posted); never for any other voucher type; on the voucher's own date.
CREATE FUNCTION "app"."stock_movements_guard"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ''
  AS $$
DECLARE
  v_status text;
  v_type text;
  v_date date;
BEGIN
  SELECT v."status", v."voucher_type", v."voucher_date" INTO v_status, v_type, v_date
    FROM "app"."vouchers" v WHERE v."id" = NEW."voucher_id" AND v."company_id" = NEW."company_id";
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'kg_voucher_immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF v_type NOT IN ('sales', 'purchase', 'stock_adjustment') THEN
    RAISE EXCEPTION 'kg_invalid_voucher_type' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF NEW."movement_date" <> v_date THEN
    RAISE EXCEPTION 'kg_invalid_date' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER "stock_movements_guard" BEFORE INSERT ON "app"."stock_movements"
  FOR EACH ROW EXECUTE FUNCTION "app"."stock_movements_guard"();

-- Adjustment lines may be added or removed only while their voucher is a draft stock adjustment; never updated in place.
CREATE FUNCTION "app"."stock_adjustment_lines_guard"() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = ''
  AS $$
DECLARE
  v_status text;
  v_type text;
  v_voucher uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD."voucher_id" ELSE NEW."voucher_id" END;
BEGIN
  SELECT v."status", v."voucher_type" INTO v_status, v_type FROM "app"."vouchers" v WHERE v."id" = v_voucher;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'kg_voucher_immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'kg_immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'INSERT' AND v_type <> 'stock_adjustment' THEN
    RAISE EXCEPTION 'kg_invalid_voucher_type' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;
CREATE TRIGGER "stock_adjustment_lines_guard" BEFORE INSERT OR UPDATE OR DELETE ON "app"."stock_adjustment_lines"
  FOR EACH ROW EXECUTE FUNCTION "app"."stock_adjustment_lines_guard"();

-- Nothing here is ever deleted or truncated; the movements never change at all. (The reject functions are the engine's own.)
CREATE TRIGGER "items_no_delete" BEFORE DELETE ON "app"."items"
  FOR EACH ROW EXECUTE FUNCTION "app"."masters_reject_delete"();
CREATE TRIGGER "items_no_truncate" BEFORE TRUNCATE ON "app"."items"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."masters_reject_delete"();
CREATE TRIGGER "stock_settings_no_delete" BEFORE DELETE ON "app"."stock_settings"
  FOR EACH ROW EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "stock_settings_no_truncate" BEFORE TRUNCATE ON "app"."stock_settings"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "stock_sequences_no_delete" BEFORE DELETE ON "app"."stock_sequences"
  FOR EACH ROW EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "stock_sequences_no_truncate" BEFORE TRUNCATE ON "app"."stock_sequences"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "stock_positions_no_delete" BEFORE DELETE ON "app"."stock_positions"
  FOR EACH ROW EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "stock_positions_no_truncate" BEFORE TRUNCATE ON "app"."stock_positions"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "stock_movements_immutable" BEFORE UPDATE OR DELETE ON "app"."stock_movements"
  FOR EACH ROW EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "stock_movements_no_truncate" BEFORE TRUNCATE ON "app"."stock_movements"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "stock_layers_no_delete" BEFORE DELETE ON "app"."stock_layers"
  FOR EACH ROW EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "stock_layers_no_truncate" BEFORE TRUNCATE ON "app"."stock_layers"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."vouchers_reject_change"();
CREATE TRIGGER "stock_adjustment_lines_no_truncate" BEFORE TRUNCATE ON "app"."stock_adjustment_lines"
  FOR EACH STATEMENT EXECUTE FUNCTION "app"."vouchers_reject_change"();

-- ===== 5. Audit capture (full row images: names, quantities and values are business data) =====================
-- The running position, the layers and the counter are DERIVED from the movements and are not audited row by row.
CREATE TRIGGER "audit_capture" AFTER INSERT OR UPDATE OR DELETE ON "app"."items"
  FOR EACH ROW EXECUTE FUNCTION "app"."audit_capture"();
CREATE TRIGGER "audit_capture" AFTER INSERT OR UPDATE OR DELETE ON "app"."stock_settings"
  FOR EACH ROW EXECUTE FUNCTION "app"."audit_capture"();
CREATE TRIGGER "audit_capture" AFTER INSERT OR UPDATE OR DELETE ON "app"."stock_movements"
  FOR EACH ROW EXECUTE FUNCTION "app"."audit_capture"();
CREATE TRIGGER "audit_capture" AFTER INSERT OR UPDATE OR DELETE ON "app"."stock_adjustment_lines"
  FOR EACH ROW EXECUTE FUNCTION "app"."audit_capture"();

-- ===== 6. Row-level security and grants (the application role can only READ) ==================================
ALTER TABLE "app"."items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app"."items" FORCE ROW LEVEL SECURITY;
CREATE POLICY "items_select_company" ON "app"."items" FOR SELECT TO app_runtime
  USING ("company_id" = "app"."current_company_id"() AND "app"."has_permission"('accounts.view'));
CREATE POLICY "items_definer_select" ON "app"."items" FOR SELECT TO app_definer USING (true);
CREATE POLICY "items_definer_insert" ON "app"."items" FOR INSERT TO app_definer WITH CHECK (true);
CREATE POLICY "items_definer_update" ON "app"."items" FOR UPDATE TO app_definer USING (true) WITH CHECK (true);
GRANT SELECT ON "app"."items" TO app_runtime;
GRANT SELECT, INSERT ON "app"."items" TO app_definer;
GRANT UPDATE ("name", "code", "unit", "is_active", "sale_rate", "purchase_rate", "updated_at", "updated_by") ON "app"."items" TO app_definer;

ALTER TABLE "app"."stock_settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app"."stock_settings" FORCE ROW LEVEL SECURITY;
CREATE POLICY "stock_settings_select_company" ON "app"."stock_settings" FOR SELECT TO app_runtime
  USING ("company_id" = "app"."current_company_id"() AND "app"."has_permission"('vouchers.view'));
CREATE POLICY "stock_settings_definer_select" ON "app"."stock_settings" FOR SELECT TO app_definer USING (true);
CREATE POLICY "stock_settings_definer_insert" ON "app"."stock_settings" FOR INSERT TO app_definer WITH CHECK (true);
CREATE POLICY "stock_settings_definer_update" ON "app"."stock_settings" FOR UPDATE TO app_definer USING (true) WITH CHECK (true);
GRANT SELECT ON "app"."stock_settings" TO app_runtime;
GRANT SELECT, INSERT ON "app"."stock_settings" TO app_definer;
GRANT UPDATE ("inventory_ledger_id", "cogs_ledger_id", "adjustment_ledger_id") ON "app"."stock_settings" TO app_definer;

-- The counter is internal: the application role has no policy and no grant on it.
ALTER TABLE "app"."stock_sequences" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app"."stock_sequences" FORCE ROW LEVEL SECURITY;
CREATE POLICY "stock_sequences_definer_select" ON "app"."stock_sequences" FOR SELECT TO app_definer USING (true);
CREATE POLICY "stock_sequences_definer_insert" ON "app"."stock_sequences" FOR INSERT TO app_definer WITH CHECK (true);
CREATE POLICY "stock_sequences_definer_update" ON "app"."stock_sequences" FOR UPDATE TO app_definer USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON "app"."stock_sequences" TO app_definer;
GRANT UPDATE ("last_seq") ON "app"."stock_sequences" TO app_definer;

ALTER TABLE "app"."stock_positions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app"."stock_positions" FORCE ROW LEVEL SECURITY;
CREATE POLICY "stock_positions_select_company" ON "app"."stock_positions" FOR SELECT TO app_runtime
  USING ("company_id" = "app"."current_company_id"() AND "app"."has_permission"('vouchers.view'));
CREATE POLICY "stock_positions_definer_select" ON "app"."stock_positions" FOR SELECT TO app_definer USING (true);
CREATE POLICY "stock_positions_definer_insert" ON "app"."stock_positions" FOR INSERT TO app_definer WITH CHECK (true);
CREATE POLICY "stock_positions_definer_update" ON "app"."stock_positions" FOR UPDATE TO app_definer USING (true) WITH CHECK (true);
GRANT SELECT ON "app"."stock_positions" TO app_runtime;
GRANT SELECT, INSERT ON "app"."stock_positions" TO app_definer;
GRANT UPDATE ("qty", "value", "last_in_qty", "last_in_value", "updated_at") ON "app"."stock_positions" TO app_definer;

ALTER TABLE "app"."stock_movements" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app"."stock_movements" FORCE ROW LEVEL SECURITY;
CREATE POLICY "stock_movements_select_company" ON "app"."stock_movements" FOR SELECT TO app_runtime
  USING ("company_id" = "app"."current_company_id"() AND "app"."has_permission"('vouchers.view'));
CREATE POLICY "stock_movements_definer_select" ON "app"."stock_movements" FOR SELECT TO app_definer USING (true);
CREATE POLICY "stock_movements_definer_insert" ON "app"."stock_movements" FOR INSERT TO app_definer WITH CHECK (true);
GRANT SELECT ON "app"."stock_movements" TO app_runtime;
GRANT SELECT, INSERT ON "app"."stock_movements" TO app_definer;

-- FIFO layers are internal state: the application role has no policy and no grant on them.
ALTER TABLE "app"."stock_layers" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app"."stock_layers" FORCE ROW LEVEL SECURITY;
CREATE POLICY "stock_layers_definer_select" ON "app"."stock_layers" FOR SELECT TO app_definer USING (true);
CREATE POLICY "stock_layers_definer_insert" ON "app"."stock_layers" FOR INSERT TO app_definer WITH CHECK (true);
CREATE POLICY "stock_layers_definer_update" ON "app"."stock_layers" FOR UPDATE TO app_definer USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON "app"."stock_layers" TO app_definer;
GRANT UPDATE ("qty_remaining", "value_remaining") ON "app"."stock_layers" TO app_definer;

ALTER TABLE "app"."stock_adjustment_lines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app"."stock_adjustment_lines" FORCE ROW LEVEL SECURITY;
CREATE POLICY "stock_adjustment_lines_select_company" ON "app"."stock_adjustment_lines" FOR SELECT TO app_runtime
  USING ("company_id" = "app"."current_company_id"() AND "app"."has_permission"('vouchers.view'));
CREATE POLICY "stock_adjustment_lines_definer_select" ON "app"."stock_adjustment_lines" FOR SELECT TO app_definer USING (true);
CREATE POLICY "stock_adjustment_lines_definer_insert" ON "app"."stock_adjustment_lines" FOR INSERT TO app_definer WITH CHECK (true);
CREATE POLICY "stock_adjustment_lines_definer_delete" ON "app"."stock_adjustment_lines" FOR DELETE TO app_definer USING (true);
GRANT SELECT ON "app"."stock_adjustment_lines" TO app_runtime;
-- DELETE is granted for replacing the lines of a DRAFT; the trigger above refuses it for any other voucher.
GRANT SELECT, INSERT, DELETE ON "app"."stock_adjustment_lines" TO app_definer;

-- ===== 7. Functions (review checklist as in the voucher migration) ============================================
-- owner app_definer | SET search_path = '' | schema-qualified | permission re-checked here | company from the verified
-- context (never an argument) | EXECUTE only app_runtime (internal helper: nobody) | no dynamic SQL.
-- PROVISIONAL technical caps (resource guards, not statutory): 10 000 items per company, 100 lines per adjustment.

-- Pure arithmetic helper: value x part / whole, rounded HALF UP to the paisa, in exact integer arithmetic (a quotient of
-- numerics has limited digits and must not be rounded). Zero for any value, part or whole that is not positive.
CREATE FUNCTION "app"."stock_scaled_cost"(p_value numeric, p_part numeric, p_whole numeric) RETURNS numeric
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path = ''
  AS $$
  SELECT CASE
    WHEN p_value IS NULL OR p_part IS NULL OR p_whole IS NULL OR p_value <= 0 OR p_part <= 0 OR p_whole <= 0 THEN 0::numeric
    ELSE div(2 * (p_value * 100) * (p_part * 1000) + (p_whole * 1000), 2 * (p_whole * 1000)) / 100
  END
$$;

-- Master data. `p_sale_rate` and `p_purchase_rate` are decimal STRINGS (or null), at most two decimals.
CREATE FUNCTION "app"."create_item"(p_name text, p_code text, p_unit text, p_sale_rate text, p_purchase_rate text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('accounts.manage');
  v_name text := btrim(coalesce(p_name, ''));
  v_code text := nullif(btrim(coalesce(p_code, '')), '');
  v_unit text := btrim(coalesce(p_unit, ''));
  v_sale text := nullif(btrim(coalesce(p_sale_rate, '')), '');
  v_purchase text := nullif(btrim(coalesce(p_purchase_rate, '')), '');
  v_id uuid;
BEGIN
  IF length(v_name) NOT BETWEEN 1 AND 100 OR v_name ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'kg_invalid_name' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_code IS NOT NULL AND v_code !~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,19}$' THEN
    RAISE EXCEPTION 'kg_invalid_code' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF length(v_unit) NOT BETWEEN 1 AND 10 OR v_unit ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'kg_invalid_unit' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF (v_sale IS NOT NULL AND v_sale !~ '^[0-9]{1,16}(\.[0-9]{1,2})?$') OR (v_purchase IS NOT NULL AND v_purchase !~ '^[0-9]{1,16}(\.[0-9]{1,2})?$') THEN
    RAISE EXCEPTION 'kg_invalid_rate' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF (SELECT count(*) FROM "app"."items" i WHERE i."company_id" = v_company) >= 10000 THEN
    RAISE EXCEPTION 'kg_limit_reached' USING ERRCODE = 'program_limit_exceeded';
  END IF;
  BEGIN
    INSERT INTO "app"."items" ("company_id", "name", "code", "unit", "sale_rate", "purchase_rate", "created_by", "updated_by")
    VALUES (v_company, v_name, v_code, v_unit, v_sale::numeric(18,2), v_purchase::numeric(18,2), "app"."current_user_id"(), "app"."current_user_id"())
    RETURNING "id" INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'kg_conflict' USING ERRCODE = 'unique_violation';
  END;
  RETURN v_id;
END
$$;

CREATE FUNCTION "app"."update_item"(p_id uuid, p_name text, p_code text, p_unit text, p_sale_rate text, p_purchase_rate text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('accounts.manage');
  v_name text := btrim(coalesce(p_name, ''));
  v_code text := nullif(btrim(coalesce(p_code, '')), '');
  v_unit text := btrim(coalesce(p_unit, ''));
  v_sale text := nullif(btrim(coalesce(p_sale_rate, '')), '');
  v_purchase text := nullif(btrim(coalesce(p_purchase_rate, '')), '');
BEGIN
  IF length(v_name) NOT BETWEEN 1 AND 100 OR v_name ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'kg_invalid_name' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_code IS NOT NULL AND v_code !~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,19}$' THEN
    RAISE EXCEPTION 'kg_invalid_code' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF length(v_unit) NOT BETWEEN 1 AND 10 OR v_unit ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'kg_invalid_unit' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF (v_sale IS NOT NULL AND v_sale !~ '^[0-9]{1,16}(\.[0-9]{1,2})?$') OR (v_purchase IS NOT NULL AND v_purchase !~ '^[0-9]{1,16}(\.[0-9]{1,2})?$') THEN
    RAISE EXCEPTION 'kg_invalid_rate' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM 1 FROM "app"."items" i WHERE i."id" = p_id AND i."company_id" = v_company FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  BEGIN
    UPDATE "app"."items"
       SET "name" = v_name, "code" = v_code, "unit" = v_unit, "sale_rate" = v_sale::numeric(18,2),
           "purchase_rate" = v_purchase::numeric(18,2), "updated_at" = clock_timestamp(), "updated_by" = "app"."current_user_id"()
     WHERE "id" = p_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'kg_conflict' USING ERRCODE = 'unique_violation';
  END;
END
$$;

CREATE FUNCTION "app"."set_item_active"(p_id uuid, p_active boolean) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('accounts.manage');
BEGIN
  IF p_active IS NULL THEN
    RAISE EXCEPTION 'kg_invalid_status' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM 1 FROM "app"."items" i WHERE i."id" = p_id AND i."company_id" = v_company FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  UPDATE "app"."items" SET "is_active" = p_active, "updated_at" = clock_timestamp(), "updated_by" = "app"."current_user_id"()
   WHERE "id" = p_id;
END
$$;

-- The company's stock ledgers (needs company.update): the Inventory ledger is an active asset-class ledger, the COGS
-- ledger an active expense-class ledger, the adjustment ledger any active ledger. Only the Inventory ledger is locked once a
-- posted stock movement exists (the stock value is posted there: moving it would split the stock value over two ledgers).
CREATE FUNCTION "app"."set_stock_ledgers"(p_inventory uuid, p_cogs uuid, p_adjustment uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('company.update');
  v_active boolean;
  v_nature text;
  v_current uuid;
BEGIN
  IF p_inventory IS NULL OR p_cogs IS NULL OR p_adjustment IS NULL THEN
    RAISE EXCEPTION 'kg_invalid_argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_inventory = p_cogs OR p_inventory = p_adjustment THEN
    RAISE EXCEPTION 'kg_invalid_stock_ledger' USING ERRCODE = 'check_violation';
  END IF;
  -- Each ledger: one of THIS company's, active; the Inventory ledger an asset, the COGS ledger an expense.
  SELECT g."is_active", a."nature" INTO v_active, v_nature
    FROM "app"."ledgers" g JOIN "app"."account_groups" a ON a."company_id" = g."company_id" AND a."id" = g."group_id"
   WHERE g."id" = p_inventory AND g."company_id" = v_company;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF NOT v_active THEN
    RAISE EXCEPTION 'kg_ledger_inactive' USING ERRCODE = 'check_violation';
  END IF;
  IF v_nature <> 'asset' THEN
    RAISE EXCEPTION 'kg_invalid_stock_ledger' USING ERRCODE = 'check_violation';
  END IF;
  SELECT g."is_active", a."nature" INTO v_active, v_nature
    FROM "app"."ledgers" g JOIN "app"."account_groups" a ON a."company_id" = g."company_id" AND a."id" = g."group_id"
   WHERE g."id" = p_cogs AND g."company_id" = v_company;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF NOT v_active THEN
    RAISE EXCEPTION 'kg_ledger_inactive' USING ERRCODE = 'check_violation';
  END IF;
  IF v_nature <> 'expense' THEN
    RAISE EXCEPTION 'kg_invalid_stock_ledger' USING ERRCODE = 'check_violation';
  END IF;
  SELECT g."is_active" INTO v_active FROM "app"."ledgers" g WHERE g."id" = p_adjustment AND g."company_id" = v_company;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF NOT v_active THEN
    RAISE EXCEPTION 'kg_ledger_inactive' USING ERRCODE = 'check_violation';
  END IF;
  -- The row lock makes this change and a stock posting (which holds a shared lock on the row) take turns.
  SELECT s."inventory_ledger_id" INTO v_current FROM "app"."stock_settings" s WHERE s."company_id" = v_company FOR UPDATE;
  IF FOUND THEN
    IF v_current <> p_inventory AND EXISTS (SELECT 1 FROM "app"."stock_movements" m WHERE m."company_id" = v_company) THEN
      RAISE EXCEPTION 'kg_policy_locked' USING ERRCODE = 'check_violation';
    END IF;
    UPDATE "app"."stock_settings"
       SET "inventory_ledger_id" = p_inventory, "cogs_ledger_id" = p_cogs, "adjustment_ledger_id" = p_adjustment
     WHERE "company_id" = v_company;
  ELSE
    INSERT INTO "app"."stock_settings" ("company_id", "inventory_ledger_id", "cogs_ledger_id", "adjustment_ledger_id")
    VALUES (v_company, p_inventory, p_cogs, p_adjustment);
  END IF;
END
$$;

-- Internal: the next number of the company's posting order. The row lock is held until the transaction ends.
CREATE FUNCTION "app"."stock_next_seq"(p_company uuid) RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_seq bigint;
BEGIN
  INSERT INTO "app"."stock_sequences" ("company_id", "last_seq") VALUES (p_company, 1)
  ON CONFLICT ("company_id") DO UPDATE SET "last_seq" = "app"."stock_sequences"."last_seq" + 1
  RETURNING "last_seq" INTO v_seq;
  RETURN v_seq;
END
$$;

-- Internal: a quantity comes IN at a total value (a purchase, an adjustment-in, or the mirror of an issue that is reversed).
-- For FIFO the receipt becomes a layer, except for the part that only covers a negative quantity (already costed).
CREATE FUNCTION "app"."stock_receive"(p_company uuid, p_item uuid, p_voucher uuid, p_line_no integer, p_date date, p_type text,
                                      p_qty numeric, p_value numeric, p_reverses uuid, p_fifo boolean) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_seq bigint;
  v_qty numeric;
  v_value numeric;
  v_last_q numeric;
  v_last_v numeric;
  v_id uuid;
  v_cover numeric;
  v_layer_qty numeric;
  v_layer_value numeric;
BEGIN
  IF p_qty IS NULL OR p_qty <= 0 OR p_value IS NULL OR p_value < 0 THEN
    RAISE EXCEPTION 'kg_invalid_quantity' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_seq := "app"."stock_next_seq"(p_company);
  INSERT INTO "app"."stock_positions" ("company_id", "item_id") VALUES (p_company, p_item)
  ON CONFLICT ("company_id", "item_id") DO NOTHING;
  SELECT s."qty", s."value", s."last_in_qty", s."last_in_value" INTO v_qty, v_value, v_last_q, v_last_v
    FROM "app"."stock_positions" s WHERE s."company_id" = p_company AND s."item_id" = p_item FOR UPDATE;
  INSERT INTO "app"."stock_movements" ("company_id", "item_id", "voucher_id", "line_no", "movement_date", "movement_type",
                                       "qty_in", "value_in", "posting_seq", "reverses_movement_id")
  VALUES (p_company, p_item, p_voucher, p_line_no, p_date, p_type, p_qty::numeric(18,3), p_value::numeric(18,2), v_seq, p_reverses)
  RETURNING "id" INTO v_id;
  IF p_fifo THEN
    v_cover := least(greatest(-v_qty, 0), p_qty);
    v_layer_qty := p_qty - v_cover;
    IF v_layer_qty > 0 THEN
      v_layer_value := p_value - "app"."stock_scaled_cost"(p_value, v_cover, p_qty);
      INSERT INTO "app"."stock_layers" ("company_id", "item_id", "source_movement_id", "seq", "qty_in", "qty_remaining", "value_remaining")
      VALUES (p_company, p_item, v_id, v_seq, v_layer_qty::numeric(18,3), v_layer_qty::numeric(18,3), v_layer_value::numeric(18,2));
    END IF;
  END IF;
  UPDATE "app"."stock_positions"
     SET "qty" = (v_qty + p_qty)::numeric(18,3),
         "value" = (v_value + p_value)::numeric(18,2),
         "last_in_qty" = CASE WHEN p_type IN ('purchase', 'adjustment') AND p_value > 0 THEN p_qty ELSE v_last_q END,
         "last_in_value" = CASE WHEN p_type IN ('purchase', 'adjustment') AND p_value > 0 THEN p_value ELSE v_last_v END,
         "updated_at" = clock_timestamp()
   WHERE "company_id" = p_company AND "item_id" = p_item;
  RETURN v_id;
END
$$;

-- Internal: consume `p_qty` of the oldest FIFO layers and return their value (each partly used layer at its own cost,
-- rounded half up; a fully used layer at its whole remaining value).
CREATE FUNCTION "app"."stock_fifo_take"(p_company uuid, p_item uuid, p_qty numeric) RETURNS numeric
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_need numeric := p_qty;
  v_cost numeric := 0;
  v_layer record;
  v_take numeric;
  v_piece numeric;
BEGIN
  FOR v_layer IN
    SELECT l."id" AS id, l."qty_remaining" AS qty_remaining, l."value_remaining" AS value_remaining
      FROM "app"."stock_layers" l
     WHERE l."company_id" = p_company AND l."item_id" = p_item AND l."qty_remaining" > 0
     ORDER BY l."seq", l."id"
       FOR UPDATE
  LOOP
    EXIT WHEN v_need <= 0;
    v_take := least(v_layer.qty_remaining, v_need);
    IF v_take = v_layer.qty_remaining THEN
      v_piece := v_layer.value_remaining;
    ELSE
      v_piece := least("app"."stock_scaled_cost"(v_layer.value_remaining, v_take, v_layer.qty_remaining), v_layer.value_remaining);
    END IF;
    UPDATE "app"."stock_layers"
       SET "qty_remaining" = "qty_remaining" - v_take::numeric(18,3), "value_remaining" = "value_remaining" - v_piece::numeric(18,2)
     WHERE "id" = v_layer.id;
    v_cost := v_cost + v_piece;
    v_need := v_need - v_take;
  END LOOP;
  RETURN v_cost;
END
$$;

-- Internal: a quantity goes OUT. A sale or an adjustment-out is COSTED (rules 2 to 4 in the header); the mirror of a receipt
-- that is reversed (`p_reverses` set) goes out at exactly `p_fixed_value`, its original cost. The quantity on hand is
-- checked under the row lock of the item's position. Returns the value that left the stock.
CREATE FUNCTION "app"."stock_issue"(p_company uuid, p_item uuid, p_voucher uuid, p_line_no integer, p_date date, p_qty numeric,
                                    p_type text, p_fifo boolean, p_allow_negative boolean, p_reverses uuid, p_fixed_value numeric) RETURNS numeric
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_seq bigint;
  v_qty numeric;
  v_value numeric;
  v_last_q numeric;
  v_last_v numeric;
  v_onhand numeric;
  v_part numeric;
  v_short numeric;
  v_cost numeric := 0;
  v_total numeric;
  v_need numeric;
  v_take numeric;
  v_piece numeric;
  v_layer record;
BEGIN
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'kg_invalid_quantity' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_seq := "app"."stock_next_seq"(p_company);
  INSERT INTO "app"."stock_positions" ("company_id", "item_id") VALUES (p_company, p_item)
  ON CONFLICT ("company_id", "item_id") DO NOTHING;
  SELECT s."qty", s."value", s."last_in_qty", s."last_in_value" INTO v_qty, v_value, v_last_q, v_last_v
    FROM "app"."stock_positions" s WHERE s."company_id" = p_company AND s."item_id" = p_item FOR UPDATE;
  v_onhand := greatest(v_qty, 0);
  IF p_qty > v_onhand AND NOT p_allow_negative THEN
    RAISE EXCEPTION 'kg_negative_stock' USING ERRCODE = 'check_violation';
  END IF;
  v_part := least(p_qty, v_onhand); -- the part that is on hand
  v_short := p_qty - v_part;        -- the part that is not (only with negative stock allowed)

  IF p_reverses IS NOT NULL THEN
    -- The mirror of a receipt: its original cost, never a new valuation. FIFO: the receipt's own layer first, then the oldest.
    v_total := p_fixed_value;
    IF p_fifo AND v_part > 0 THEN
      IF v_part = v_qty THEN
        UPDATE "app"."stock_layers" SET "qty_remaining" = 0, "value_remaining" = 0.00
         WHERE "company_id" = p_company AND "item_id" = p_item AND "qty_remaining" > 0;
      ELSE
        v_need := v_part;
        SELECT l."id" AS id, l."qty_remaining" AS qty_remaining, l."value_remaining" AS value_remaining INTO v_layer
          FROM "app"."stock_layers" l
         WHERE l."company_id" = p_company AND l."source_movement_id" = p_reverses AND l."qty_remaining" > 0
           FOR UPDATE;
        IF FOUND THEN
          v_take := least(v_layer.qty_remaining, v_need);
          IF v_take = v_layer.qty_remaining THEN
            v_piece := v_layer.value_remaining;
          ELSE
            v_piece := least("app"."stock_scaled_cost"(v_layer.value_remaining, v_take, v_layer.qty_remaining), v_layer.value_remaining);
          END IF;
          UPDATE "app"."stock_layers"
             SET "qty_remaining" = "qty_remaining" - v_take::numeric(18,3), "value_remaining" = "value_remaining" - v_piece::numeric(18,2)
           WHERE "id" = v_layer.id;
          v_need := v_need - v_take;
        END IF;
        IF v_need > 0 THEN
          PERFORM "app"."stock_fifo_take"(p_company, p_item, v_need);
        END IF;
      END IF;
    END IF;
  ELSE
    IF v_part > 0 THEN
      IF v_part = v_qty THEN
        -- The whole quantity on hand: the whole value (never below zero), so nothing is left behind.
        v_cost := greatest(v_value, 0);
        IF p_fifo THEN
          UPDATE "app"."stock_layers" SET "qty_remaining" = 0, "value_remaining" = 0.00
           WHERE "company_id" = p_company AND "item_id" = p_item AND "qty_remaining" > 0;
        END IF;
      ELSIF p_fifo THEN
        v_cost := "app"."stock_fifo_take"(p_company, p_item, v_part);
      ELSE
        v_cost := least("app"."stock_scaled_cost"(v_value, v_part, v_qty), greatest(v_value, 0));
      END IF;
    END IF;
    IF v_short > 0 AND v_last_q > 0 THEN
      -- Negative stock: the short quantity at the last known unit cost.
      v_cost := v_cost + "app"."stock_scaled_cost"(v_last_v, v_short, v_last_q);
    END IF;
    v_total := v_cost;
  END IF;

  INSERT INTO "app"."stock_movements" ("company_id", "item_id", "voucher_id", "line_no", "movement_date", "movement_type",
                                       "qty_out", "value_out", "posting_seq", "reverses_movement_id")
  VALUES (p_company, p_item, p_voucher, p_line_no, p_date, p_type, p_qty::numeric(18,3), v_total::numeric(18,2), v_seq, p_reverses);
  UPDATE "app"."stock_positions"
     SET "qty" = (v_qty - p_qty)::numeric(18,3), "value" = (v_value - v_total)::numeric(18,2), "updated_at" = clock_timestamp()
   WHERE "company_id" = p_company AND "item_id" = p_item;
  RETURN v_total;
END
$$;

-- Internal: the stock hook of the posting engine, called by `post_voucher_core` while the voucher is still a draft.
--   * a reversal voucher: mirror the movements of its original, newest first, at the original cost;
--   * an invoice with item lines or a stock adjustment: write the movements, then the system cost lines;
--   * any other voucher: it may not touch the Inventory ledger (the ledger carries stock postings only).
-- Finally the movements must equal the postings on the Inventory ledger exactly (the stock value IS the ledger).
CREATE FUNCTION "app"."stock_post_voucher"(p_company uuid, p_voucher uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v "app"."vouchers"%ROWTYPE;
  v_set "app"."stock_settings"%ROWTYPE;
  v_has_set boolean;
  v_orig uuid;
  v_is_reversal boolean;
  v_has_items boolean;
  v_valuation text := 'weighted_average';
  v_negative text := 'not_allowed';
  v_fifo boolean;
  v_allow boolean;
  v_line record;
  v_cost numeric;
  v_total_cost numeric := 0;
  v_max integer;
  v_expect numeric;
  v_actual numeric;
  v_active boolean;
BEGIN
  SELECT * INTO v FROM "app"."vouchers" x WHERE x."id" = p_voucher AND x."company_id" = p_company;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  SELECT * INTO v_set FROM "app"."stock_settings" s WHERE s."company_id" = p_company;
  v_has_set := FOUND;
  SELECT r."original_id" INTO v_orig FROM "app"."voucher_reversals" r WHERE r."reversal_id" = p_voucher AND r."company_id" = p_company;
  v_is_reversal := FOUND;

  IF v_is_reversal THEN
    IF NOT EXISTS (SELECT 1 FROM "app"."stock_movements" m WHERE m."company_id" = p_company AND m."voucher_id" = v_orig) THEN
      RETURN; -- the original touched no stock
    END IF;
    PERFORM 1 FROM "app"."stock_settings" s WHERE s."company_id" = p_company FOR SHARE;
    SELECT p."stock_valuation", p."negative_stock" INTO v_valuation, v_negative
      FROM "app"."company_policies" p WHERE p."company_id" = p_company FOR SHARE;
    v_fifo := (coalesce(v_valuation, 'weighted_average') = 'fifo'); -- a company without a policy row has the defaults
    v_allow := (coalesce(v_negative, 'not_allowed') = 'allowed');
    FOR v_line IN
      SELECT m."id" AS id, m."item_id" AS item_id, m."line_no" AS line_no, m."qty_in" AS qty_in, m."qty_out" AS qty_out,
             m."value_in" AS value_in, m."value_out" AS value_out
        FROM "app"."stock_movements" m
       WHERE m."company_id" = p_company AND m."voucher_id" = v_orig AND m."movement_type" <> 'reversal'
       ORDER BY m."posting_seq" DESC
    LOOP
      IF v_line.qty_in > 0 THEN
        PERFORM "app"."stock_issue"(p_company, v_line.item_id, p_voucher, v_line.line_no, v.voucher_date, v_line.qty_in,
                                    'reversal', v_fifo, v_allow, v_line.id, v_line.value_in);
      ELSE
        PERFORM "app"."stock_receive"(p_company, v_line.item_id, p_voucher, v_line.line_no, v.voucher_date, 'reversal',
                                      v_line.qty_out, v_line.value_out, v_line.id, v_fifo);
      END IF;
    END LOOP;
  ELSE
    IF v."voucher_type" IN ('sales', 'purchase') THEN
      v_has_items := EXISTS (SELECT 1 FROM "app"."invoice_lines" il
                              WHERE il."company_id" = p_company AND il."voucher_id" = v."id" AND il."item_id" IS NOT NULL);
    ELSE
      v_has_items := (v."voucher_type" = 'stock_adjustment');
    END IF;
    IF NOT v_has_items THEN
      IF v_has_set AND EXISTS (SELECT 1 FROM "app"."voucher_lines" l
                                WHERE l."company_id" = p_company AND l."voucher_id" = v."id" AND l."ledger_id" = v_set."inventory_ledger_id") THEN
        RAISE EXCEPTION 'kg_stock_ledger_reserved' USING ERRCODE = 'check_violation';
      END IF;
      RETURN;
    END IF;
    IF NOT v_has_set THEN
      RAISE EXCEPTION 'kg_stock_ledgers_required' USING ERRCODE = 'check_violation';
    END IF;
    -- A shared lock on the settings row and on the policies row: neither can change while this posting is in flight.
    PERFORM 1 FROM "app"."stock_settings" s WHERE s."company_id" = p_company FOR SHARE;
    SELECT * INTO v_set FROM "app"."stock_settings" s WHERE s."company_id" = p_company;
    SELECT p."stock_valuation", p."negative_stock" INTO v_valuation, v_negative
      FROM "app"."company_policies" p WHERE p."company_id" = p_company FOR SHARE;
    v_fifo := (coalesce(v_valuation, 'weighted_average') = 'fifo'); -- a company without a policy row has the defaults
    v_allow := (coalesce(v_negative, 'not_allowed') = 'allowed');
    -- The three stock ledgers must be active (the generic check only sees the lines that already exist).
    SELECT g."is_active" INTO v_active FROM "app"."ledgers" g WHERE g."id" = v_set."inventory_ledger_id" AND g."company_id" = p_company;
    IF NOT FOUND OR NOT v_active THEN
      RAISE EXCEPTION 'kg_ledger_inactive' USING ERRCODE = 'check_violation';
    END IF;
    IF v."voucher_type" <> 'purchase' THEN
      SELECT g."is_active" INTO v_active FROM "app"."ledgers" g
       WHERE g."id" = CASE WHEN v."voucher_type" = 'sales' THEN v_set."cogs_ledger_id" ELSE v_set."adjustment_ledger_id" END
         AND g."company_id" = p_company;
      IF NOT FOUND OR NOT v_active THEN
        RAISE EXCEPTION 'kg_ledger_inactive' USING ERRCODE = 'check_violation';
      END IF;
    END IF;

    IF v."voucher_type" = 'stock_adjustment' THEN
      FOR v_line IN
        SELECT l."line_no" AS line_no, l."item_id" AS item_id, l."direction" AS direction, l."quantity" AS quantity, l."value" AS value
          FROM "app"."stock_adjustment_lines" l WHERE l."company_id" = p_company AND l."voucher_id" = v."id" ORDER BY l."line_no"
      LOOP
        SELECT i."is_active" INTO v_active FROM "app"."items" i WHERE i."id" = v_line.item_id AND i."company_id" = p_company;
        IF NOT FOUND OR NOT v_active THEN
          RAISE EXCEPTION 'kg_item_inactive' USING ERRCODE = 'check_violation';
        END IF;
        IF v_line.direction = 'in' THEN
          PERFORM "app"."stock_receive"(p_company, v_line.item_id, v."id", v_line.line_no, v.voucher_date, 'adjustment',
                                        v_line.quantity, v_line.value, NULL, v_fifo);
        ELSE
          v_cost := "app"."stock_issue"(p_company, v_line.item_id, v."id", v_line.line_no, v.voucher_date, v_line.quantity,
                                        'adjustment', v_fifo, v_allow, NULL, NULL);
          v_total_cost := v_total_cost + v_cost;
        END IF;
      END LOOP;
    ELSE
      FOR v_line IN
        SELECT il."line_no" AS line_no, il."item_id" AS item_id, il."quantity" AS quantity, il."amount" AS amount
          FROM "app"."invoice_lines" il
         WHERE il."company_id" = p_company AND il."voucher_id" = v."id" AND il."item_id" IS NOT NULL ORDER BY il."line_no"
      LOOP
        SELECT i."is_active" INTO v_active FROM "app"."items" i WHERE i."id" = v_line.item_id AND i."company_id" = p_company;
        IF NOT FOUND OR NOT v_active THEN
          RAISE EXCEPTION 'kg_item_inactive' USING ERRCODE = 'check_violation';
        END IF;
        IF v."voucher_type" = 'purchase' THEN
          PERFORM "app"."stock_receive"(p_company, v_line.item_id, v."id", v_line.line_no, v.voucher_date, 'purchase',
                                        v_line.quantity, v_line.amount, NULL, v_fifo);
        ELSE
          v_cost := "app"."stock_issue"(p_company, v_line.item_id, v."id", v_line.line_no, v.voucher_date, v_line.quantity,
                                        'sale', v_fifo, v_allow, NULL, NULL);
          v_total_cost := v_total_cost + v_cost;
        END IF;
      END LOOP;
    END IF;

    -- The system cost lines (flagged stock_cost, one pair per voucher): cost of goods sold (or the adjustment ledger) debited,
    -- Inventory credited. Any pair left on the draft by an earlier attempt is removed first.
    DELETE FROM "app"."voucher_lines" WHERE "company_id" = p_company AND "voucher_id" = v."id" AND "line_kind" = 'stock_cost';
    IF v_total_cost > 0 THEN
      SELECT coalesce(max(l."line_no"), 0) INTO v_max FROM "app"."voucher_lines" l WHERE l."company_id" = p_company AND l."voucher_id" = v."id";
      IF v_max > 198 THEN
        RAISE EXCEPTION 'kg_invalid_lines' USING ERRCODE = 'invalid_parameter_value';
      END IF;
      INSERT INTO "app"."voucher_lines" ("company_id", "voucher_id", "line_no", "ledger_id", "debit", "credit", "narration", "line_kind")
      VALUES (p_company, v."id", v_max + 1,
              CASE WHEN v."voucher_type" = 'sales' THEN v_set."cogs_ledger_id" ELSE v_set."adjustment_ledger_id" END,
              v_total_cost::numeric(18,2), 0.00,
              CASE WHEN v."voucher_type" = 'sales' THEN 'Cost of goods sold' ELSE 'Stock taken out' END, 'stock_cost');
      INSERT INTO "app"."voucher_lines" ("company_id", "voucher_id", "line_no", "ledger_id", "debit", "credit", "narration", "line_kind")
      VALUES (p_company, v."id", v_max + 2, v_set."inventory_ledger_id", 0.00, v_total_cost::numeric(18,2), 'Stock issued', 'stock_cost');
    END IF;
    IF v."voucher_type" = 'stock_adjustment' AND NOT EXISTS (
         SELECT 1 FROM "app"."voucher_lines" l WHERE l."company_id" = p_company AND l."voucher_id" = v."id") THEN
      RAISE EXCEPTION 'kg_stock_value_zero' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  -- The stock value IS the Inventory ledger: what the movements of this voucher add to stock equals what the voucher posts to it.
  SELECT coalesce(sum(m."value_in" - m."value_out"), 0) INTO v_expect
    FROM "app"."stock_movements" m WHERE m."company_id" = p_company AND m."voucher_id" = v."id";
  SELECT coalesce(sum(l."debit" - l."credit"), 0) INTO v_actual
    FROM "app"."voucher_lines" l
   WHERE l."company_id" = p_company AND l."voucher_id" = v."id" AND l."ledger_id" = v_set."inventory_ledger_id";
  IF v_expect <> v_actual THEN
    RAISE EXCEPTION 'kg_stock_ledger_reserved' USING ERRCODE = 'check_violation';
  END IF;
END
$$;

-- A stock adjustment draft (needs vouchers.create). `p_lines` is a JSON array of
--   {"item_id": uuid, "direction": "in", "quantity": "10.500", "value": "1234.50", "reason": "text"}   (an 'in' line carries
--   its TOTAL value) or {"item_id": uuid, "direction": "out", "quantity": "2"} (valued by the company's method at posting).
-- The 'in' lines are posted now as one pair (Inventory debited, the adjustment ledger credited); the cost of the 'out' lines
-- is known only at posting and is added then by the stock hook.
CREATE FUNCTION "app"."save_stock_adjustment_draft"(p_id uuid, p_date date, p_narration text, p_lines jsonb, p_key text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('vouchers.create');
  v_narration text := nullif(btrim(coalesce(p_narration, '')), '');
  v_key text := nullif(btrim(coalesce(p_key, '')), '');
  v_id uuid := p_id;
  v_status text;
  v_type text;
  v_count integer;
  v_line jsonb;
  v_text text;
  v_item uuid;
  v_active boolean;
  v_direction text;
  v_qty numeric;
  v_value numeric;
  v_reason text;
  v_items uuid[] := ARRAY[]::uuid[];
  v_directions text[] := ARRAY[]::text[];
  v_qtys numeric[] := ARRAY[]::numeric[];
  v_values numeric[] := ARRAY[]::numeric[];
  v_reasons text[] := ARRAY[]::text[];
  v_in_total numeric := 0;
  v_inventory uuid;
  v_adjustment uuid;
  i integer;
BEGIN
  IF p_date IS NULL OR p_date < DATE '2000-01-01' OR p_date > DATE '2100-12-31' THEN
    RAISE EXCEPTION 'kg_invalid_date' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_narration IS NOT NULL AND (length(v_narration) > 500 OR v_narration ~ '[[:cntrl:]]') THEN
    RAISE EXCEPTION 'kg_invalid_narration' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_key IS NOT NULL AND v_key !~ '^[A-Za-z0-9_-]{8,64}$' THEN
    RAISE EXCEPTION 'kg_invalid_argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' THEN
    RAISE EXCEPTION 'kg_invalid_stock_lines' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_count := jsonb_array_length(p_lines);
  IF v_count < 1 OR v_count > 100 THEN
    RAISE EXCEPTION 'kg_invalid_stock_lines' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT s."inventory_ledger_id", s."adjustment_ledger_id" INTO v_inventory, v_adjustment
    FROM "app"."stock_settings" s WHERE s."company_id" = v_company;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_stock_ledgers_required' USING ERRCODE = 'check_violation';
  END IF;

  IF v_id IS NULL THEN
    IF v_key IS NOT NULL THEN
      SELECT x."id", x."voucher_type" INTO v_id, v_type
        FROM "app"."vouchers" x WHERE x."company_id" = v_company AND x."idempotency_key" = v_key;
      IF FOUND THEN
        IF v_type <> 'stock_adjustment' THEN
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
    IF v_type <> 'stock_adjustment' THEN
      RAISE EXCEPTION 'kg_immutable' USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;

  -- Pass 1: validate every line; nothing is written yet.
  FOR i IN 0 .. v_count - 1 LOOP
    v_line := p_lines -> i;
    IF jsonb_typeof(v_line) <> 'object' THEN
      RAISE EXCEPTION 'kg_invalid_stock_lines' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_text := v_line ->> 'item_id';
    IF jsonb_typeof(v_line -> 'item_id') IS DISTINCT FROM 'string'
       OR v_text !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
      RAISE EXCEPTION 'kg_invalid_stock_lines' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_item := v_text::uuid;
    SELECT it."is_active" INTO v_active FROM "app"."items" it WHERE it."id" = v_item AND it."company_id" = v_company;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
    END IF;
    IF NOT v_active THEN
      RAISE EXCEPTION 'kg_item_inactive' USING ERRCODE = 'check_violation';
    END IF;
    IF jsonb_typeof(v_line -> 'direction') IS DISTINCT FROM 'string' OR (v_line ->> 'direction') NOT IN ('in', 'out') THEN
      RAISE EXCEPTION 'kg_invalid_stock_lines' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_direction := v_line ->> 'direction';
    IF jsonb_typeof(v_line -> 'quantity') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'kg_invalid_quantity' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_text := btrim(v_line ->> 'quantity');
    IF v_text !~ '^[0-9]{1,15}(\.[0-9]{1,3})?$' THEN
      RAISE EXCEPTION 'kg_invalid_quantity' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_qty := v_text::numeric;
    IF v_qty <= 0 THEN
      RAISE EXCEPTION 'kg_invalid_quantity' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_value := NULL;
    IF v_direction = 'in' THEN
      IF jsonb_typeof(v_line -> 'value') IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION 'kg_invalid_amount' USING ERRCODE = 'invalid_parameter_value';
      END IF;
      v_text := btrim(v_line ->> 'value');
      IF v_text !~ '^[0-9]{1,16}(\.[0-9]{1,2})?$' THEN
        RAISE EXCEPTION 'kg_invalid_amount' USING ERRCODE = 'invalid_parameter_value';
      END IF;
      v_value := v_text::numeric;
      IF v_value <= 0 THEN
        RAISE EXCEPTION 'kg_invalid_amount' USING ERRCODE = 'invalid_parameter_value';
      END IF;
      v_in_total := v_in_total + v_value;
    ELSIF jsonb_typeof(v_line -> 'value') IS NOT NULL AND jsonb_typeof(v_line -> 'value') <> 'null' THEN
      RAISE EXCEPTION 'kg_invalid_stock_lines' USING ERRCODE = 'invalid_parameter_value'; -- an issue is valued by the method, never by the user
    END IF;
    v_reason := NULL;
    IF jsonb_typeof(v_line -> 'reason') = 'string' THEN
      v_reason := nullif(btrim(v_line ->> 'reason'), '');
      IF v_reason IS NOT NULL AND (length(v_reason) > 200 OR v_reason ~ '[[:cntrl:]]') THEN
        RAISE EXCEPTION 'kg_invalid_narration' USING ERRCODE = 'invalid_parameter_value';
      END IF;
    ELSIF jsonb_typeof(v_line -> 'reason') IS NOT NULL AND jsonb_typeof(v_line -> 'reason') <> 'null' THEN
      RAISE EXCEPTION 'kg_invalid_stock_lines' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_items := array_append(v_items, v_item);
    v_directions := array_append(v_directions, v_direction);
    v_qtys := array_append(v_qtys, v_qty);
    v_values := array_append(v_values, v_value);
    v_reasons := array_append(v_reasons, v_reason);
  END LOOP;
  IF v_in_total > 9999999999999999.99 THEN
    RAISE EXCEPTION 'kg_invalid_amount' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF v_id IS NULL THEN
    INSERT INTO "app"."vouchers" ("company_id", "voucher_type", "voucher_date", "narration", "idempotency_key", "created_by")
    VALUES (v_company, 'stock_adjustment', p_date, v_narration, v_key, "app"."current_user_id"())
    RETURNING "id" INTO v_id;
  ELSE
    UPDATE "app"."vouchers" SET "voucher_date" = p_date, "narration" = v_narration WHERE "id" = v_id AND "company_id" = v_company;
    DELETE FROM "app"."voucher_lines" WHERE "voucher_id" = v_id AND "company_id" = v_company;
    DELETE FROM "app"."stock_adjustment_lines" WHERE "voucher_id" = v_id AND "company_id" = v_company;
  END IF;
  FOR i IN 1 .. v_count LOOP
    INSERT INTO "app"."stock_adjustment_lines" ("voucher_id", "line_no", "company_id", "item_id", "direction", "quantity", "value", "reason")
    VALUES (v_id, i, v_company, v_items[i], v_directions[i], v_qtys[i]::numeric(18,3), v_values[i]::numeric(18,2), v_reasons[i]);
  END LOOP;
  IF v_in_total > 0 THEN
    INSERT INTO "app"."voucher_lines" ("company_id", "voucher_id", "line_no", "ledger_id", "debit", "credit")
    VALUES (v_company, v_id, 1, v_inventory, v_in_total::numeric(18,2), 0.00);
    INSERT INTO "app"."voucher_lines" ("company_id", "voucher_id", "line_no", "ledger_id", "debit", "credit")
    VALUES (v_company, v_id, 2, v_adjustment, 0.00, v_in_total::numeric(18,2));
  END IF;
  RETURN v_id;
END
$$;

-- ===== 8. Hand-over of the new functions, and the functions this feature changes ==============================
REVOKE ALL ON FUNCTION
  "app"."create_item"(text, text, text, text, text), "app"."update_item"(uuid, text, text, text, text, text),
  "app"."set_item_active"(uuid, boolean), "app"."set_stock_ledgers"(uuid, uuid, uuid),
  "app"."stock_next_seq"(uuid),
  "app"."stock_receive"(uuid, uuid, uuid, integer, date, text, numeric, numeric, uuid, boolean),
  "app"."stock_fifo_take"(uuid, uuid, numeric),
  "app"."stock_issue"(uuid, uuid, uuid, integer, date, numeric, text, boolean, boolean, uuid, numeric),
  "app"."stock_post_voucher"(uuid, uuid), "app"."save_stock_adjustment_draft"(uuid, date, text, jsonb, text),
  "app"."stock_scaled_cost"(numeric, numeric, numeric)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  "app"."create_item"(text, text, text, text, text), "app"."update_item"(uuid, text, text, text, text, text),
  "app"."set_item_active"(uuid, boolean), "app"."set_stock_ledgers"(uuid, uuid, uuid),
  "app"."save_stock_adjustment_draft"(uuid, date, text, jsonb, text)
  TO app_runtime;
-- The pure helper is called by the definer functions (like permission_catalogue); nobody else needs it.
GRANT EXECUTE ON FUNCTION "app"."stock_scaled_cost"(numeric, numeric, numeric) TO app_definer;

COMMENT ON FUNCTION "app"."create_item"(text, text, text, text, text) IS
  'SECURITY DEFINER (owner app_definer, search_path empty): creates an item of the CURRENT company; needs accounts.manage; name and code unique per company. Phase 3b, D-064.';
COMMENT ON FUNCTION "app"."update_item"(uuid, text, text, text, text, text) IS
  'SECURITY DEFINER (owner app_definer, search_path empty): edits an item of the CURRENT company; needs accounts.manage; the unit cannot change once the item has stock history. Phase 3b, D-064.';
COMMENT ON FUNCTION "app"."set_item_active"(uuid, boolean) IS
  'SECURITY DEFINER (owner app_definer, search_path empty): activates or deactivates an item of the CURRENT company (never deleted); needs accounts.manage. Phase 3b, D-064.';
COMMENT ON FUNCTION "app"."set_stock_ledgers"(uuid, uuid, uuid) IS
  'SECURITY DEFINER (owner app_definer, search_path empty): chooses the Inventory (asset), COGS (expense) and adjustment ledgers of the CURRENT company; needs company.update; the Inventory ledger is locked once a posted stock movement exists. Phase 3b, D-064.';
COMMENT ON FUNCTION "app"."stock_next_seq"(uuid) IS
  'SECURITY DEFINER INTERNAL (owner app_definer, search_path empty, no EXECUTE for anyone but definer functions): the next number of the company posting order; its row lock serialises all stock postings of the company. Phase 3b, D-064.';
COMMENT ON FUNCTION "app"."stock_receive"(uuid, uuid, uuid, integer, date, text, numeric, numeric, uuid, boolean) IS
  'SECURITY DEFINER INTERNAL (owner app_definer, search_path empty, no EXECUTE for anyone but definer functions): writes an inbound stock movement, the position and (FIFO) the layer. Phase 3b, D-064.';
COMMENT ON FUNCTION "app"."stock_fifo_take"(uuid, uuid, numeric) IS
  'SECURITY DEFINER INTERNAL (owner app_definer, search_path empty, no EXECUTE for anyone but definer functions): consumes the oldest FIFO layers and returns their value. Phase 3b, D-064.';
COMMENT ON FUNCTION "app"."stock_issue"(uuid, uuid, uuid, integer, date, numeric, text, boolean, boolean, uuid, numeric) IS
  'SECURITY DEFINER INTERNAL (owner app_definer, search_path empty, no EXECUTE for anyone but definer functions): writes an outbound stock movement costed by the valuation method (or at the original cost for a reversal), under the row lock of the position. Phase 3b, D-064.';
COMMENT ON FUNCTION "app"."stock_post_voucher"(uuid, uuid) IS
  'SECURITY DEFINER INTERNAL (owner app_definer, search_path empty, no EXECUTE for anyone but definer functions): the stock hook called by post_voucher_core; writes the movements and the system cost lines, and proves movements equal the Inventory ledger postings. Phase 3b, D-064.';
COMMENT ON FUNCTION "app"."save_stock_adjustment_draft"(uuid, date, text, jsonb, text) IS
  'SECURITY DEFINER (owner app_definer, search_path empty): creates or edits a DRAFT stock adjustment of the CURRENT company; needs vouchers.create; quantities and values are strings validated exactly. Phase 3b, D-064.';

GRANT CREATE ON SCHEMA "app" TO app_definer;
ALTER FUNCTION "app"."create_item"(text, text, text, text, text) OWNER TO app_definer;
ALTER FUNCTION "app"."update_item"(uuid, text, text, text, text, text) OWNER TO app_definer;
ALTER FUNCTION "app"."set_item_active"(uuid, boolean) OWNER TO app_definer;
ALTER FUNCTION "app"."set_stock_ledgers"(uuid, uuid, uuid) OWNER TO app_definer;
ALTER FUNCTION "app"."stock_next_seq"(uuid) OWNER TO app_definer;
ALTER FUNCTION "app"."stock_receive"(uuid, uuid, uuid, integer, date, text, numeric, numeric, uuid, boolean) OWNER TO app_definer;
ALTER FUNCTION "app"."stock_fifo_take"(uuid, uuid, numeric) OWNER TO app_definer;
ALTER FUNCTION "app"."stock_issue"(uuid, uuid, uuid, integer, date, numeric, text, boolean, boolean, uuid, numeric) OWNER TO app_definer;
ALTER FUNCTION "app"."stock_post_voucher"(uuid, uuid) OWNER TO app_definer;
ALTER FUNCTION "app"."save_stock_adjustment_draft"(uuid, date, text, jsonb, text) OWNER TO app_definer;

-- The replaced functions are owned by app_definer: they are re-created as that role (ACL and comments are kept).
SET ROLE app_definer;

-- from 20261130020000_vouchers_and_posting. The ONLY change: the stock hook runs after the number is assigned and before the
-- voucher becomes posted (so the system cost lines are part of what is balanced), in the same transaction.
CREATE OR REPLACE FUNCTION "app"."post_voucher_core"(p_company uuid, p_id uuid, p_allow_inactive_ledgers boolean) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v "app"."vouchers"%ROWTYPE;
  v_fy record;
  v_n bigint;
  v_prefix text;
  v_digits integer;
  v_number text;
BEGIN
  SELECT * INTO v FROM "app"."vouchers" x WHERE x."id" = p_id AND x."company_id" = p_company FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v."status" = 'posted' THEN
    RETURN v."number"; -- idempotent: posting twice returns the number the first call assigned
  END IF;
  IF v."status" <> 'draft' THEN
    RAISE EXCEPTION 'kg_voucher_immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT p_allow_inactive_ledgers AND EXISTS (
       SELECT 1 FROM "app"."voucher_lines" l JOIN "app"."ledgers" g ON g."company_id" = l."company_id" AND g."id" = l."ledger_id"
        WHERE l."voucher_id" = v."id" AND NOT g."is_active") THEN
    RAISE EXCEPTION 'kg_ledger_inactive' USING ERRCODE = 'check_violation';
  END IF;
  IF v."replaces_voucher_id" IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM "app"."voucher_reversals" r WHERE r."original_id" = v."replaces_voucher_id") THEN
    RAISE EXCEPTION 'kg_original_not_reversed' USING ERRCODE = 'check_violation';
  END IF;
  -- The year containing the date, shared-locked so it cannot be locked while this posting is in flight.
  SELECT f."id", f."status" INTO v_fy FROM "app"."financial_years" f
   WHERE f."company_id" = p_company AND v."voucher_date" BETWEEN f."start_date" AND f."end_date" FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kg_no_financial_year' USING ERRCODE = 'check_violation';
  END IF;
  IF v_fy."status" <> 'open' THEN
    RAISE EXCEPTION 'kg_fy_locked' USING ERRCODE = 'check_violation';
  END IF;
  -- Number: incremented under the row lock of the counter; rolled back with this transaction (no gaps).
  INSERT INTO "app"."voucher_sequences" ("company_id", "fy_id", "voucher_type", "last_number")
  VALUES (p_company, v_fy."id", v."voucher_type", 1)
  ON CONFLICT ("company_id", "fy_id", "voucher_type")
    DO UPDATE SET "last_number" = "app"."voucher_sequences"."last_number" + 1
  RETURNING "last_number" INTO v_n;
  SELECT n."prefix", n."min_digits" INTO v_prefix, v_digits FROM "app"."voucher_number_formats" n
   WHERE n."company_id" = p_company AND n."voucher_type" = v."voucher_type";
  -- NOT lpad(): lpad truncates a number longer than the width ('10' would become '1' and collide).
  v_number := coalesce(v_prefix, '') || repeat('0', greatest(coalesce(v_digits, 1) - length(v_n::text), 0)) || v_n::text;
  -- Perpetual stock (D-064): movements, cost lines and the proof that they equal the Inventory ledger, same transaction.
  PERFORM "app"."stock_post_voucher"(p_company, v."id");
  BEGIN
    UPDATE "app"."vouchers"
       SET "status" = 'posted', "number" = v_number, "fy_id" = v_fy."id",
           "posted_at" = clock_timestamp(), "posted_by" = "app"."current_user_id"()
     WHERE "id" = v."id";
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'kg_conflict' USING ERRCODE = 'unique_violation'; -- a changed prefix produced an existing number
  END;
  RETURN v_number;
END
$$;

-- from 20261202000000_company_policies. The ONLY changes: the link to the original is recorded BEFORE the reversal is
-- posted (the stock hook reads it to mirror the original movements), and every line keeps its kind.
CREATE OR REPLACE FUNCTION "app"."reverse_voucher_core"(p_company uuid, p_id uuid, p_reason text, p_date date, p_allow_closing boolean) RETURNS uuid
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
  INSERT INTO "app"."voucher_lines" ("company_id", "voucher_id", "line_no", "ledger_id", "debit", "credit", "narration", "line_kind")
  SELECT p_company, v_new, l."line_no", l."ledger_id", l."credit", l."debit", l."narration", l."line_kind"
    FROM "app"."voucher_lines" l WHERE l."voucher_id" = v."id" AND l."company_id" = p_company ORDER BY l."line_no";
  INSERT INTO "app"."voucher_reversals" ("company_id", "original_id", "reversal_id", "reason", "reversed_by")
  VALUES (p_company, v."id", v_new, p_reason, "app"."current_user_id"());
  v_number := "app"."post_voucher_core"(p_company, v_new, true); -- a retired ledger must not make a correction impossible
  RETURN v_new;
END
$$;

-- from 20261202000000_company_policies. The ONLY changes: the valuation method and the negative-stock choice cannot change
-- once any posted stock movement exists (the two settings are now ACTIVE).
CREATE OR REPLACE FUNCTION "app"."set_company_policy"(p_company uuid, p_key text, p_value text) RETURNS void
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
      -- Two methods are never mixed in one company's stock: no change once a posted stock movement exists.
      IF EXISTS (SELECT 1 FROM "app"."stock_movements" m WHERE m."company_id" = v_company) THEN
        RAISE EXCEPTION 'kg_policy_locked' USING ERRCODE = 'check_violation';
      END IF;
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
      IF EXISTS (SELECT 1 FROM "app"."stock_movements" m WHERE m."company_id" = v_company) THEN
        RAISE EXCEPTION 'kg_policy_locked' USING ERRCODE = 'check_violation';
      END IF;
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

-- from 20261201020000_invoices. The ONLY change: the stock adjustment type is accepted.
CREATE OR REPLACE FUNCTION "app"."set_voucher_number_format"(p_type text, p_prefix text, p_min_digits integer) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('company.update');
  v_prefix text := btrim(coalesce(p_prefix, ''));
BEGIN
  IF p_type IS NULL OR p_type NOT IN ('payment', 'receipt', 'contra', 'journal', 'sales', 'purchase', 'stock_adjustment') THEN
    RAISE EXCEPTION 'kg_invalid_voucher_type' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_prefix !~ '^[A-Za-z0-9/_-]{0,10}$' OR p_min_digits IS NULL OR p_min_digits NOT BETWEEN 1 AND 10 THEN
    RAISE EXCEPTION 'kg_invalid_number_format' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO "app"."voucher_number_formats" ("company_id", "voucher_type", "prefix", "min_digits")
  VALUES (v_company, p_type, v_prefix, p_min_digits)
  ON CONFLICT ("company_id", "voucher_type") DO UPDATE SET "prefix" = EXCLUDED."prefix", "min_digits" = EXCLUDED."min_digits";
END
$$;

-- from 20261202000000_company_policies. The ONLY changes: the copied postings leave out the system cost lines (they are
-- recomputed when the replacement is posted), the invoice lines keep their item, and a stock adjustment copies its lines.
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
    FROM "app"."voucher_lines" l WHERE l."voucher_id" = v."id" AND l."company_id" = v_company AND l."line_kind" = 'normal' ORDER BY l."line_no";
  IF v."voucher_type" IN ('sales', 'purchase') THEN
    INSERT INTO "app"."invoices" ("voucher_id", "company_id", "kind", "party_ledger_id", "due_date", "party_reference", "notes", "subtotal", "round_off", "total")
    SELECT v_new, i."company_id", i."kind", i."party_ledger_id", i."due_date", i."party_reference", i."notes", i."subtotal", i."round_off", i."total"
      FROM "app"."invoices" i WHERE i."voucher_id" = v."id" AND i."company_id" = v_company;
    GET DIAGNOSTICS v_copied = ROW_COUNT;
    IF v_copied <> 1 THEN
      RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
    END IF;
    INSERT INTO "app"."invoice_lines" ("voucher_id", "line_no", "company_id", "description", "quantity", "rate", "amount", "ledger_id", "item_id")
    SELECT v_new, n."line_no", n."company_id", n."description", n."quantity", n."rate", n."amount", n."ledger_id", n."item_id"
      FROM "app"."invoice_lines" n WHERE n."voucher_id" = v."id" AND n."company_id" = v_company ORDER BY n."line_no";
  ELSIF v."voucher_type" = 'stock_adjustment' THEN
    INSERT INTO "app"."stock_adjustment_lines" ("voucher_id", "line_no", "company_id", "item_id", "direction", "quantity", "value", "reason")
    SELECT v_new, n."line_no", n."company_id", n."item_id", n."direction", n."quantity", n."value", n."reason"
      FROM "app"."stock_adjustment_lines" n WHERE n."voucher_id" = v."id" AND n."company_id" = v_company ORDER BY n."line_no";
  END IF;
  RETURN v_new;
END
$$;

-- from 20261201020000_invoices. The ONLY changes: an invoice line may carry an item (`item_id`). A PURCHASE item line is
-- posted to the company's Inventory ledger, which the function sets (the user does not choose a ledger for it); a SALES item
-- line keeps the revenue ledger the user chose (the cost of goods sold is added at posting). No other line may use the
-- Inventory ledger. A line without an item behaves exactly as before.
CREATE OR REPLACE FUNCTION "app"."save_invoice_draft"(p_id uuid, p_kind text, p_party uuid, p_date date, p_due date, p_reference text, p_notes text, p_lines jsonb, p_key text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = ''
  AS $$
DECLARE
  v_company uuid := "app"."assert_actor"('vouchers.create');
  v_reference text := nullif(btrim(coalesce(p_reference, '')), '');
  v_notes text := nullif(btrim(coalesce(p_notes, '')), '');
  v_key text := nullif(btrim(coalesce(p_key, '')), '');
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
    IF v_item IS NOT NULL THEN
      IF NOT v_has_stock THEN
        RAISE EXCEPTION 'kg_stock_ledgers_required' USING ERRCODE = 'check_violation';
      END IF;
      SELECT it."is_active" INTO v_active FROM "app"."items" it WHERE it."id" = v_item AND it."company_id" = v_company;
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

  -- CA-12: round ONLY the final total, to the whole rupee: below 50 paise goes down, 50 paise or more goes up.
  IF v_subtotal > 9999999999999999.99 THEN
    RAISE EXCEPTION 'kg_invalid_amount' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_total := floor(v_subtotal + 0.5);
  v_round_off := v_total - v_subtotal;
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
    INSERT INTO "app"."invoices" ("voucher_id", "company_id", "kind", "party_ledger_id", "due_date", "party_reference", "notes", "subtotal", "round_off", "total")
    VALUES (v_id, v_company, p_kind, p_party, p_due, v_reference, v_notes, v_subtotal::numeric(18,2), v_round_off::numeric(18,2), v_total::numeric(18,2));
  ELSE
    UPDATE "app"."vouchers" SET "voucher_date" = p_date WHERE "id" = v_id AND "company_id" = v_company;
    DELETE FROM "app"."voucher_lines" WHERE "voucher_id" = v_id AND "company_id" = v_company;
    DELETE FROM "app"."invoice_lines" WHERE "voucher_id" = v_id AND "company_id" = v_company;
    UPDATE "app"."invoices"
       SET "party_ledger_id" = p_party, "due_date" = p_due, "party_reference" = v_reference, "notes" = v_notes,
           "subtotal" = v_subtotal::numeric(18,2), "round_off" = v_round_off::numeric(18,2), "total" = v_total::numeric(18,2)
     WHERE "voucher_id" = v_id AND "company_id" = v_company;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'kg_not_found' USING ERRCODE = 'no_data_found';
    END IF;
  END IF;

  FOR i IN 1 .. v_count LOOP
    INSERT INTO "app"."invoice_lines" ("voucher_id", "line_no", "company_id", "description", "quantity", "rate", "amount", "ledger_id", "item_id")
    VALUES (v_id, i, v_company, v_descriptions[i], v_qtys[i]::numeric(15,3), v_rates[i]::numeric(18,2), v_amounts[i]::numeric(18,2), v_ledgers[i], v_items[i]);
  END LOOP;

  -- AC-4: the postings. Sales: debit the party by the total; credit each distinct line ledger by the sum of its lines;
  -- a positive round-off is credited to the Round Off ledger, a negative one debited (by its absolute value).
  -- Purchase is the mirror image: credit the party, debit the line ledgers, positive round-off debited, negative credited.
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
  IF v_round_off <> 0 THEN
    v_ro_credit := (v_sales AND v_round_off > 0) OR (NOT v_sales AND v_round_off < 0);
    INSERT INTO "app"."voucher_lines" ("company_id", "voucher_id", "line_no", "ledger_id", "debit", "credit")
    VALUES (v_company, v_id, cardinality(v_group_ledgers) + 2, v_round_ledger,
            (CASE WHEN v_ro_credit THEN 0 ELSE abs(v_round_off) END)::numeric(18,2),
            (CASE WHEN v_ro_credit THEN abs(v_round_off) ELSE 0 END)::numeric(18,2));
  END IF;
  RETURN v_id;
END
$$;

RESET ROLE;
REVOKE CREATE ON SCHEMA "app" FROM app_definer;
