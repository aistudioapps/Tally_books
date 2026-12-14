/**
 * Catalog tests (AC-C4): every table in `app` has row-level security enabled AND forced, and has policies.
 * A new table that forgets this fails here, in CI, before it can reach a database.
 */
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, inRolledBackTx } from "./support/db";

let admin: pg.Client;
beforeAll(async () => {
  admin = await connect("admin");
});
afterAll(async () => {
  await admin.end();
});

/** Tables in the application schema that are NOT protected as required. Used by the test and by its self-test. */
async function unprotectedTables(c: pg.Client): Promise<string[]> {
  const { rows } = await c.query<{ relname: string }>(
    `SELECT c.relname
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'app' AND c.relkind IN ('r', 'p')
        AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity
             OR NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid))
      ORDER BY 1`,
  );
  return rows.map((r) => r.relname);
}

describe("row-level security is enabled and forced on every application table", () => {
  it("lists the expected tables (a new table must be reviewed, added here AND to the isolation matrix)", async () => {
    const { rows } = await admin.query<{ relname: string }>(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'app' AND c.relkind IN ('r','p','v','m','f') ORDER BY 1`,
    );
    expect(rows.map((r) => r.relname)).toEqual([
      "account_groups",
      "audit_log",
      "auth_settings",
      "business_document_lines",
      "business_document_sequences",
      "business_document_tax_lines",
      "business_documents",
      "companies",
      "company_policies",
      "credit_debit_note_lines",
      "credit_debit_note_tax_lines",
      "credit_debit_notes",
      "financial_years",
      "gst_registration",
      "gst_settings",
      "invitations",
      "invoice_lines",
      "invoice_settings",
      "invoice_tax_lines",
      "invoices",
      "items",
      "ledgers",
      "memberships",
      "party_tax_details",
      "roles",
      "stock_adjustment_lines",
      "stock_layers",
      "stock_movements",
      "stock_positions",
      "stock_sequences",
      "stock_settings",
      "tax_rates",
      "users",
      "voucher_lines",
      "voucher_number_formats",
      "voucher_reversals",
      "voucher_sequences",
      "vouchers",
    ]);
  });

  it("every table has ENABLE + FORCE row level security and at least one policy", async () => {
    expect(await unprotectedTables(admin)).toEqual([]);
  });

  it("SELF-TEST: the check really catches a table without RLS, without FORCE, and without policies", async () => {
    await inRolledBackTx("owner", {}, async (c) => {
      await c.query("CREATE TABLE app.zz_plain (id int)");
      expect(await unprotectedTables(c)).toEqual(["zz_plain"]);
      await c.query("ALTER TABLE app.zz_plain ENABLE ROW LEVEL SECURITY");
      expect(await unprotectedTables(c)).toEqual(["zz_plain"]); // enabled, not forced, no policy
      await c.query("ALTER TABLE app.zz_plain FORCE ROW LEVEL SECURITY");
      expect(await unprotectedTables(c)).toEqual(["zz_plain"]); // forced but no policy
      await c.query("CREATE POLICY p ON app.zz_plain USING (false)");
      expect(await unprotectedTables(c)).toEqual([]);
    });
  });

  it("every policy is TO app_runtime, except the one narrow policy for the definer role (so the owner and everyone else get no access)", async () => {
    const { rows } = await admin.query<{ tablename: string; policyname: string; roles: string[] }>(
      "SELECT tablename, policyname, roles::text[] AS roles FROM pg_policies WHERE schemaname = 'app' ORDER BY 1, 2",
    );
    expect(rows.length).toBe(145); // 133 + the 12 of the credit/debit note tables (Phase 3d, D-068)
    for (const r of rows) {
      const expected = /_definer(_|$)/.test(r.policyname) ? ["app_definer"] : ["app_runtime"];
      expect(r.roles, `${r.tablename}.${r.policyname}`).toEqual(expected);
    }
  });

  it("the application role's policies are SELECT-only everywhere except the user's own row (writes only via reviewed definer functions)", async () => {
    const { rows } = await admin.query<{ tablename: string; policyname: string; cmd: string }>(
      `SELECT tablename, policyname, cmd FROM pg_policies WHERE schemaname = 'app' AND roles = '{app_runtime}' AND cmd <> 'SELECT' ORDER BY 1, 2`,
    );
    expect(rows.map((r) => `${r.tablename}.${r.policyname}`)).toEqual([
      "users.users_insert_self",
      "users.users_update_self",
    ]);
  });

  it("the policy set is exactly the reviewed one (a changed or added policy fails until reviewed)", async () => {
    const { rows } = await admin.query<{ p: string }>(
      "SELECT tablename || '.' || policyname || ':' || cmd AS p FROM pg_policies WHERE schemaname = 'app' ORDER BY 1",
    );
    expect(rows.map((r) => r.p)).toEqual([
      "account_groups.account_groups_definer_insert:INSERT",
      "account_groups.account_groups_definer_select:SELECT",
      "account_groups.account_groups_definer_update:UPDATE",
      "account_groups.account_groups_select_company:SELECT",
      "audit_log.audit_log_insert_definer:INSERT",
      "audit_log.audit_log_select_company:SELECT",
      "auth_settings.auth_settings_definer_read:SELECT",
      "auth_settings.auth_settings_definer_update:UPDATE",
      "business_document_lines.business_document_lines_definer_delete:DELETE",
      "business_document_lines.business_document_lines_definer_insert:INSERT",
      "business_document_lines.business_document_lines_definer_select:SELECT",
      "business_document_lines.business_document_lines_select_company:SELECT",
      "business_document_sequences.business_document_sequences_definer_insert:INSERT",
      "business_document_sequences.business_document_sequences_definer_select:SELECT",
      "business_document_sequences.business_document_sequences_definer_update:UPDATE",
      "business_document_tax_lines.business_document_tax_lines_definer_delete:DELETE",
      "business_document_tax_lines.business_document_tax_lines_definer_insert:INSERT",
      "business_document_tax_lines.business_document_tax_lines_definer_select:SELECT",
      "business_document_tax_lines.business_document_tax_lines_select_company:SELECT",
      "business_documents.business_documents_definer_insert:INSERT",
      "business_documents.business_documents_definer_select:SELECT",
      "business_documents.business_documents_definer_update:UPDATE",
      "business_documents.business_documents_select_company:SELECT",
      "companies.companies_definer_insert:INSERT",
      "companies.companies_definer_select:SELECT",
      "companies.companies_definer_update:UPDATE",
      "companies.companies_select_member:SELECT",
      "company_policies.company_policies_definer_insert:INSERT",
      "company_policies.company_policies_definer_select:SELECT",
      "company_policies.company_policies_definer_update:UPDATE",
      "company_policies.company_policies_select_company:SELECT",
      "credit_debit_note_lines.credit_debit_note_lines_definer_delete:DELETE",
      "credit_debit_note_lines.credit_debit_note_lines_definer_insert:INSERT",
      "credit_debit_note_lines.credit_debit_note_lines_definer_select:SELECT",
      "credit_debit_note_lines.credit_debit_note_lines_select_company:SELECT",
      "credit_debit_note_tax_lines.credit_debit_note_tax_lines_definer_delete:DELETE",
      "credit_debit_note_tax_lines.credit_debit_note_tax_lines_definer_insert:INSERT",
      "credit_debit_note_tax_lines.credit_debit_note_tax_lines_definer_select:SELECT",
      "credit_debit_note_tax_lines.credit_debit_note_tax_lines_select_company:SELECT",
      "credit_debit_notes.credit_debit_notes_definer_insert:INSERT",
      "credit_debit_notes.credit_debit_notes_definer_select:SELECT",
      "credit_debit_notes.credit_debit_notes_definer_update:UPDATE",
      "credit_debit_notes.credit_debit_notes_select_company:SELECT",
      "financial_years.financial_years_definer_insert:INSERT",
      "financial_years.financial_years_definer_select:SELECT",
      "financial_years.financial_years_definer_update:UPDATE",
      "financial_years.financial_years_select_company:SELECT",
      "gst_registration.gst_registration_definer_insert:INSERT",
      "gst_registration.gst_registration_definer_select:SELECT",
      "gst_registration.gst_registration_definer_update:UPDATE",
      "gst_registration.gst_registration_select_company:SELECT",
      "gst_settings.gst_settings_definer_insert:INSERT",
      "gst_settings.gst_settings_definer_select:SELECT",
      "gst_settings.gst_settings_definer_update:UPDATE",
      "gst_settings.gst_settings_select_company:SELECT",
      "invitations.invitations_definer_insert:INSERT",
      "invitations.invitations_definer_select:SELECT",
      "invitations.invitations_definer_update:UPDATE",
      "invitations.invitations_select_company:SELECT",
      "invoice_lines.invoice_lines_definer_delete:DELETE",
      "invoice_lines.invoice_lines_definer_insert:INSERT",
      "invoice_lines.invoice_lines_definer_select:SELECT",
      "invoice_lines.invoice_lines_select_company:SELECT",
      "invoice_settings.invoice_settings_definer_insert:INSERT",
      "invoice_settings.invoice_settings_definer_select:SELECT",
      "invoice_settings.invoice_settings_definer_update:UPDATE",
      "invoice_settings.invoice_settings_select_company:SELECT",
      "invoice_tax_lines.invoice_tax_lines_definer_delete:DELETE",
      "invoice_tax_lines.invoice_tax_lines_definer_insert:INSERT",
      "invoice_tax_lines.invoice_tax_lines_definer_select:SELECT",
      "invoice_tax_lines.invoice_tax_lines_select_company:SELECT",
      "invoices.invoices_definer_insert:INSERT",
      "invoices.invoices_definer_select:SELECT",
      "invoices.invoices_definer_update:UPDATE",
      "invoices.invoices_select_company:SELECT",
      "items.items_definer_insert:INSERT",
      "items.items_definer_select:SELECT",
      "items.items_definer_update:UPDATE",
      "items.items_select_company:SELECT",
      "ledgers.ledgers_definer_insert:INSERT",
      "ledgers.ledgers_definer_select:SELECT",
      "ledgers.ledgers_definer_update:UPDATE",
      "ledgers.ledgers_select_company:SELECT",
      "memberships.memberships_definer_insert:INSERT",
      "memberships.memberships_definer_read:SELECT",
      "memberships.memberships_definer_update:UPDATE",
      "memberships.memberships_select_company:SELECT",
      "memberships.memberships_select_own:SELECT",
      "party_tax_details.party_tax_details_definer_insert:INSERT",
      "party_tax_details.party_tax_details_definer_select:SELECT",
      "party_tax_details.party_tax_details_definer_update:UPDATE",
      "party_tax_details.party_tax_details_select_company:SELECT",
      "roles.roles_definer_insert:INSERT",
      "roles.roles_definer_read:SELECT",
      "roles.roles_definer_update:UPDATE",
      "roles.roles_select_scoped:SELECT",
      "stock_adjustment_lines.stock_adjustment_lines_definer_delete:DELETE",
      "stock_adjustment_lines.stock_adjustment_lines_definer_insert:INSERT",
      "stock_adjustment_lines.stock_adjustment_lines_definer_select:SELECT",
      "stock_adjustment_lines.stock_adjustment_lines_select_company:SELECT",
      "stock_layers.stock_layers_definer_insert:INSERT",
      "stock_layers.stock_layers_definer_select:SELECT",
      "stock_layers.stock_layers_definer_update:UPDATE",
      "stock_movements.stock_movements_definer_insert:INSERT",
      "stock_movements.stock_movements_definer_select:SELECT",
      "stock_movements.stock_movements_select_company:SELECT",
      "stock_positions.stock_positions_definer_insert:INSERT",
      "stock_positions.stock_positions_definer_select:SELECT",
      "stock_positions.stock_positions_definer_update:UPDATE",
      "stock_positions.stock_positions_select_company:SELECT",
      "stock_sequences.stock_sequences_definer_insert:INSERT",
      "stock_sequences.stock_sequences_definer_select:SELECT",
      "stock_sequences.stock_sequences_definer_update:UPDATE",
      "stock_settings.stock_settings_definer_insert:INSERT",
      "stock_settings.stock_settings_definer_select:SELECT",
      "stock_settings.stock_settings_definer_update:UPDATE",
      "stock_settings.stock_settings_select_company:SELECT",
      "tax_rates.tax_rates_definer_insert:INSERT",
      "tax_rates.tax_rates_definer_select:SELECT",
      "tax_rates.tax_rates_definer_update:UPDATE",
      "tax_rates.tax_rates_select_company:SELECT",
      "users.users_definer_read:SELECT",
      "users.users_insert_self:INSERT",
      "users.users_select_company_members:SELECT",
      "users.users_select_self:SELECT",
      "users.users_update_self:UPDATE",
      "voucher_lines.voucher_lines_definer_delete:DELETE",
      "voucher_lines.voucher_lines_definer_insert:INSERT",
      "voucher_lines.voucher_lines_definer_select:SELECT",
      "voucher_lines.voucher_lines_select_company:SELECT",
      "voucher_number_formats.voucher_number_formats_definer_insert:INSERT",
      "voucher_number_formats.voucher_number_formats_definer_select:SELECT",
      "voucher_number_formats.voucher_number_formats_definer_update:UPDATE",
      "voucher_number_formats.voucher_number_formats_select_company:SELECT",
      "voucher_reversals.voucher_reversals_definer_insert:INSERT",
      "voucher_reversals.voucher_reversals_definer_select:SELECT",
      "voucher_reversals.voucher_reversals_select_company:SELECT",
      "voucher_sequences.voucher_sequences_definer_insert:INSERT",
      "voucher_sequences.voucher_sequences_definer_select:SELECT",
      "voucher_sequences.voucher_sequences_definer_update:UPDATE",
      "voucher_sequences.voucher_sequences_select_company:SELECT",
      "vouchers.vouchers_definer_insert:INSERT",
      "vouchers.vouchers_definer_select:SELECT",
      "vouchers.vouchers_definer_update:UPDATE",
      "vouchers.vouchers_select_company:SELECT",
    ]);
  });
});
