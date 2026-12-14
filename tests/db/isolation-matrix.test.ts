/**
 * Auto-generated tenant-isolation matrix (AC-8; INV-06; roadmap 1A exit). For EVERY tenant table in schema `app`
 * the matrix proves, as app_runtime with each kind of context:
 *   - a member of company X sees X's rows and never Y's;
 *   - a member of Y, with a FORGED context for X, sees nothing of X;
 *   - a signed-in non-member with context X sees nothing of X;
 *   - no company context, or no user context, shows nothing company-scoped;
 *   - no write is possible except through the reviewed functions (INSERT/UPDATE/DELETE/TRUNCATE all refused).
 * A new tenant table fails the first test until it is registered here, so isolation cannot be forgotten.
 * Guardrail reminder (SD-02): this proves the policies and grants against application MISTAKES; it is not a claim
 * about a compromised application (see adversarial.test.ts).
 */
import { describe, expect, it } from "vitest";
import { newToken, scenario, withClient, type Scenario } from "./support/db";

interface Entry {
  /** The column that carries the tenant. */
  col: "company_id" | "id";
  /** Rows an Owner of the company sees with NO company context (user-scoped policies only). */
  userScopedRows: number;
  /** An internal table the application role has no SELECT grant on at all (D-064: FIFO layers, the stock posting counter). */
  noRead?: boolean;
  seed(s: Scenario, company: string, owner: string): Promise<void>;
}

/** One sales invoice (a draft voucher, its header, and optionally a line) for a company, written as the superuser. */
async function seedInvoice(s: Scenario, co: string, label: string, withLine: boolean): Promise<void> {
  const g = (
    await s.c.query("INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,$2,'asset') RETURNING id", [
      co,
      `${label} group`,
    ])
  ).rows[0].id as string;
  const l = (
    await s.c.query(
      "INSERT INTO app.ledgers (company_id, group_id, name, party_kind) VALUES ($1,$2,$3,'customer') RETURNING id",
      [co, g, `${label} customer`],
    )
  ).rows[0].id as string;
  const v = (
    await s.c.query(
      "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'sales','2026-06-05') RETURNING id",
      [co],
    )
  ).rows[0].id as string;
  await s.c.query(
    "INSERT INTO app.invoices (voucher_id, company_id, kind, party_ledger_id, subtotal, round_off, total) VALUES ($1,$2,'sales',$3,100.00,0.00,100.00)",
    [v, co, l],
  );
  if (withLine) {
    await s.c.query(
      "INSERT INTO app.invoice_lines (voucher_id, line_no, company_id, description, quantity, rate, amount, ledger_id) VALUES ($1,1,$2,'Matrix goods',2,50.00,100.00,$3)",
      [v, co, l],
    );
  }
}

/** One item for a company (written as the superuser, triggers off). */
async function seedItem(s: Scenario, co: string, name: string): Promise<string> {
  return (
    await s.c.query("INSERT INTO app.items (company_id, name, unit) VALUES ($1,$2,'pcs') RETURNING id", [co, name])
  ).rows[0].id as string;
}

/** One draft quotation (header; optionally a line and a tax line) of a company, written as the superuser (Phase 3c). */
async function seedDocument(s: Scenario, co: string, label: string, withChildren: boolean): Promise<string> {
  const g = (
    await s.c.query("INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,$2,'asset') RETURNING id", [
      co,
      `${label} group`,
    ])
  ).rows[0].id as string;
  const l = (
    await s.c.query(
      "INSERT INTO app.ledgers (company_id, group_id, name, party_kind) VALUES ($1,$2,$3,'customer') RETURNING id",
      [co, g, `${label} customer`],
    )
  ).rows[0].id as string;
  const d = (
    await s.c.query(
      `INSERT INTO app.business_documents (company_id, kind, document_date, party_ledger_id, subtotal, round_off, total)
       VALUES ($1,'quotation','2026-06-09',$2,100.00,0.00,100.00) RETURNING id`,
      [co, l],
    )
  ).rows[0].id as string;
  if (withChildren) {
    await s.c.query(
      "INSERT INTO app.business_document_lines (document_id, line_no, company_id, description, quantity, rate, amount) VALUES ($1,1,$2,'Matrix quoted goods',2,50.00,100.00)",
      [d, co],
    );
    await s.c.query(
      "INSERT INTO app.business_document_tax_lines (document_id, rate_percent, company_id, taxable, cgst, sgst, igst) VALUES ($1,18,$2,100.00,9.00,9.00,0.00)",
      [d, co],
    );
  }
  return d;
}

/**
 * One credit note (its draft voucher and header, and optionally a note line or a tax line) against one sales invoice with one line,
 * of a company, written as the superuser with triggers off (Phase 3d, D-068).
 */
async function seedNote(s: Scenario, co: string, label: string, children: "none" | "line" | "tax"): Promise<void> {
  const g = (
    await s.c.query("INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,$2,'asset') RETURNING id", [
      co,
      `${label} group`,
    ])
  ).rows[0].id as string;
  const l = (
    await s.c.query(
      "INSERT INTO app.ledgers (company_id, group_id, name, party_kind) VALUES ($1,$2,$3,'customer') RETURNING id",
      [co, g, `${label} customer`],
    )
  ).rows[0].id as string;
  const inv = (
    await s.c.query(
      "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'sales','2026-06-05') RETURNING id",
      [co],
    )
  ).rows[0].id as string;
  await s.c.query(
    "INSERT INTO app.invoices (voucher_id, company_id, kind, party_ledger_id, subtotal, round_off, total) VALUES ($1,$2,'sales',$3,100.00,0.00,100.00)",
    [inv, co, l],
  );
  await s.c.query(
    "INSERT INTO app.invoice_lines (voucher_id, line_no, company_id, description, quantity, rate, amount, ledger_id) VALUES ($1,1,$2,'Matrix goods',2,50.00,100.00,$3)",
    [inv, co, l],
  );
  const note = (
    await s.c.query(
      "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'credit_note','2026-06-09') RETURNING id",
      [co],
    )
  ).rows[0].id as string;
  if (children === "tax") {
    await s.c.query(
      `INSERT INTO app.credit_debit_notes (voucher_id, company_id, kind, original_voucher_id, party_ledger_id, reason, subtotal, tax_total, round_off, total,
                                           gst_taxed, place_of_supply, company_gstin, company_state, tax_rounding)
       VALUES ($1,$2,'credit_note',$3,$4,'Matrix reason',100.00,18.00,0.00,118.00,true,'27','27AAAAA0000A1Z5','27','invoice_total_only')`,
      [note, co, inv, l],
    );
    await s.c.query(
      "INSERT INTO app.credit_debit_note_tax_lines (voucher_id, rate_percent, company_id, taxable, cgst, sgst, igst) VALUES ($1,18,$2,100.00,9.00,9.00,0.00)",
      [note, co],
    );
    return;
  }
  await s.c.query(
    `INSERT INTO app.credit_debit_notes (voucher_id, company_id, kind, original_voucher_id, party_ledger_id, reason, subtotal, round_off, total)
     VALUES ($1,$2,'credit_note',$3,$4,'Matrix reason',10.00,0.00,10.00)`,
    [note, co, inv, l],
  );
  if (children === "line") {
    await s.c.query(
      `INSERT INTO app.credit_debit_note_lines (voucher_id, line_no, company_id, original_voucher_id, original_line_no, mode, description, amount, ledger_id)
       VALUES ($1,1,$2,$3,1,'amount','Matrix goods',10.00,$4)`,
      [note, co, inv, l],
    );
  }
}

/** A purchase-type voucher with one stock movement of one item, for the stock tables. */
async function seedMovement(
  s: Scenario,
  co: string,
  label: string,
  seq: number,
): Promise<{ item: string; movement: string }> {
  const item = await seedItem(s, co, `${label} item`);
  const v = (
    await s.c.query(
      "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'purchase','2026-06-06') RETURNING id",
      [co],
    )
  ).rows[0].id as string;
  const movement = (
    await s.c.query(
      `INSERT INTO app.stock_movements (company_id, item_id, voucher_id, line_no, movement_date, movement_type, qty_in, value_in, posting_seq)
       VALUES ($1,$2,$3,1,'2026-06-06','purchase',1,10.00,$4) RETURNING id`,
      [co, item, v, seq],
    )
  ).rows[0].id as string;
  return { item, movement };
}

const TENANT_TABLES: Record<string, Entry> = {
  companies: { col: "id", userScopedRows: 1, seed: async () => undefined }, // created by s.company()
  memberships: { col: "company_id", userScopedRows: 1, seed: async () => undefined }, // created by s.member()
  roles: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => void (await s.customRole(co, "Matrix Role", ["company.view"])),
  },
  financial_years: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      await s.c.query(
        "INSERT INTO app.financial_years (company_id, label, start_date, end_date) VALUES ($1,'m','2026-04-01','2027-03-31')",
        [co],
      );
    },
  },
  account_groups: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      await s.c.query("INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,'Matrix group','asset')", [
        co,
      ]);
    },
  },
  ledgers: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      const { rows } = await s.c.query<{ id: string }>(
        "INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,'Matrix ledger group','asset') RETURNING id",
        [co],
      );
      await s.c.query("INSERT INTO app.ledgers (company_id, group_id, name) VALUES ($1,$2,'Matrix ledger')", [
        co,
        rows[0]!.id,
      ]);
    },
  },
  vouchers: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      await s.c.query(
        "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'journal','2026-06-01')",
        [co],
      );
    },
  },
  voucher_lines: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      const g = (
        await s.c.query(
          "INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,'Matrix lines group','asset') RETURNING id",
          [co],
        )
      ).rows[0].id as string;
      const l = (
        await s.c.query(
          "INSERT INTO app.ledgers (company_id, group_id, name) VALUES ($1,$2,'Matrix lines ledger') RETURNING id",
          [co, g],
        )
      ).rows[0].id as string;
      const v = (
        await s.c.query(
          "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'journal','2026-06-02') RETURNING id",
          [co],
        )
      ).rows[0].id as string;
      await s.c.query(
        "INSERT INTO app.voucher_lines (company_id, voucher_id, line_no, ledger_id, debit) VALUES ($1,$2,1,$3,1)",
        [co, v, l],
      );
    },
  },
  voucher_reversals: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co, owner) => {
      await s.admin();
      const mk = async (d: string) =>
        (
          await s.c.query(
            "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'journal',$2) RETURNING id",
            [co, d],
          )
        ).rows[0].id as string;
      const [a, b] = [await mk("2026-06-03"), await mk("2026-06-04")];
      await s.c.query(
        "INSERT INTO app.voucher_reversals (company_id, original_id, reversal_id, reason, reversed_by) VALUES ($1,$2,$3,'matrix reason',$4)",
        [co, a, b, owner],
      );
    },
  },
  voucher_sequences: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      const fy = (
        await s.c.query(
          "INSERT INTO app.financial_years (company_id, label, start_date, end_date) VALUES ($1,'seq','2030-04-01','2031-03-31') RETURNING id",
          [co],
        )
      ).rows[0].id as string;
      await s.c.query(
        "INSERT INTO app.voucher_sequences (company_id, fy_id, voucher_type, last_number) VALUES ($1,$2,'journal',1)",
        [co, fy],
      );
    },
  },
  voucher_number_formats: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      await s.c.query(
        "INSERT INTO app.voucher_number_formats (company_id, voucher_type, prefix, min_digits) VALUES ($1,'journal','J-',3)",
        [co],
      );
    },
  },
  invoices: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      await seedInvoice(s, co, "Matrix invoice", false);
    },
  },
  invoice_lines: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      await seedInvoice(s, co, "Matrix invoice lines", true);
    },
  },
  invoice_settings: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      const g = (
        await s.c.query(
          "INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,'Matrix settings group','expense') RETURNING id",
          [co],
        )
      ).rows[0].id as string;
      const l = (
        await s.c.query(
          "INSERT INTO app.ledgers (company_id, group_id, name) VALUES ($1,$2,'Matrix Round Off') RETURNING id",
          [co, g],
        )
      ).rows[0].id as string;
      await s.c.query("INSERT INTO app.invoice_settings (company_id, round_off_ledger_id) VALUES ($1,$2)", [co, l]);
    },
  },
  company_policies: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      await s.c.query("INSERT INTO app.company_policies (company_id) VALUES ($1)", [co]);
    },
  },
  items: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      await seedItem(s, co, "Matrix item");
    },
  },
  stock_settings: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      const g = (
        await s.c.query(
          "INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,'Matrix stock group','asset') RETURNING id",
          [co],
        )
      ).rows[0].id as string;
      const ledger = async (name: string) =>
        (
          await s.c.query("INSERT INTO app.ledgers (company_id, group_id, name) VALUES ($1,$2,$3) RETURNING id", [
            co,
            g,
            name,
          ])
        ).rows[0].id as string;
      const [inventory, cogs, adjustment] = [
        await ledger("Matrix Inventory"),
        await ledger("Matrix COGS"),
        await ledger("Matrix Adjustment"),
      ];
      await s.c.query(
        "INSERT INTO app.stock_settings (company_id, inventory_ledger_id, cogs_ledger_id, adjustment_ledger_id) VALUES ($1,$2,$3,$4)",
        [co, inventory, cogs, adjustment],
      );
    },
  },
  gst_registration: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      await s.c.query(
        "INSERT INTO app.gst_registration (company_id, registration_type, gstin, state_code) VALUES ($1,'regular','27AAAAA0000A1Z5','27')",
        [co],
      );
    },
  },
  gst_settings: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      const g = (
        await s.c.query(
          "INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,'Matrix GST group','liability') RETURNING id",
          [co],
        )
      ).rows[0].id as string;
      const ids: string[] = [];
      for (const name of ["OCGST", "OSGST", "OIGST", "ICGST", "ISGST", "IIGST"]) {
        ids.push(
          (
            await s.c.query("INSERT INTO app.ledgers (company_id, group_id, name) VALUES ($1,$2,$3) RETURNING id", [
              co,
              g,
              `Matrix ${name}`,
            ])
          ).rows[0].id as string,
        );
      }
      await s.c.query(
        `INSERT INTO app.gst_settings (company_id, output_cgst_ledger_id, output_sgst_ledger_id, output_igst_ledger_id,
                                       input_cgst_ledger_id, input_sgst_ledger_id, input_igst_ledger_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [co, ...ids],
      );
    },
  },
  tax_rates: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      await s.c.query("INSERT INTO app.tax_rates (company_id, name, rate_percent) VALUES ($1,'Matrix 18',18)", [co]);
    },
  },
  party_tax_details: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      const g = (
        await s.c.query(
          "INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,'Matrix party group','asset') RETURNING id",
          [co],
        )
      ).rows[0].id as string;
      const l = (
        await s.c.query(
          "INSERT INTO app.ledgers (company_id, group_id, name, party_kind) VALUES ($1,$2,'Matrix GST customer','customer') RETURNING id",
          [co, g],
        )
      ).rows[0].id as string;
      await s.c.query(
        "INSERT INTO app.party_tax_details (company_id, ledger_id, gstin, state_code) VALUES ($1,$2,'29AAAAA0000A1Z5','29')",
        [co, l],
      );
    },
  },
  invoice_tax_lines: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      const g = (
        await s.c.query(
          "INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,'Matrix tax invoice group','asset') RETURNING id",
          [co],
        )
      ).rows[0].id as string;
      const l = (
        await s.c.query(
          "INSERT INTO app.ledgers (company_id, group_id, name, party_kind) VALUES ($1,$2,'Matrix tax customer','customer') RETURNING id",
          [co, g],
        )
      ).rows[0].id as string;
      const v = (
        await s.c.query(
          "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'sales','2026-06-08') RETURNING id",
          [co],
        )
      ).rows[0].id as string;
      await s.c.query(
        `INSERT INTO app.invoices (voucher_id, company_id, kind, party_ledger_id, subtotal, round_off, total, tax_total, gst_taxed,
                                   place_of_supply, company_gstin, company_state, tax_rounding)
         VALUES ($1,$2,'sales',$3,100.00,0.00,118.00,18.00,true,'27','27AAAAA0000A1Z5','27','invoice_total_only')`,
        [v, co, l],
      );
      await s.c.query(
        "INSERT INTO app.invoice_tax_lines (voucher_id, rate_percent, company_id, taxable, cgst, sgst, igst) VALUES ($1,18,$2,100.00,9.00,9.00,0.00)",
        [v, co],
      );
    },
  },
  credit_debit_notes: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      await seedNote(s, co, "Matrix note", "none");
    },
  },
  credit_debit_note_lines: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      await seedNote(s, co, "Matrix note line", "line");
    },
  },
  credit_debit_note_tax_lines: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      await seedNote(s, co, "Matrix note tax", "tax");
    },
  },
  business_documents: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      await seedDocument(s, co, "Matrix document", false);
    },
  },
  business_document_lines: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      await seedDocument(s, co, "Matrix document line", true);
    },
  },
  business_document_tax_lines: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      await seedDocument(s, co, "Matrix document tax", true);
    },
  },
  business_document_sequences: {
    col: "company_id",
    userScopedRows: 0,
    noRead: true, // internal: the quotation/order number counter
    seed: async (s, co) => {
      await s.admin();
      const fy = (
        await s.c.query(
          "INSERT INTO app.financial_years (company_id, label, start_date, end_date) VALUES ($1,'bd','2025-04-01','2026-03-31') RETURNING id",
          [co],
        )
      ).rows[0].id as string;
      await s.c.query(
        "INSERT INTO app.business_document_sequences (company_id, fy_id, kind, last_number) VALUES ($1,$2,'quotation',1)",
        [co, fy],
      );
    },
  },
  stock_sequences: {
    col: "company_id",
    userScopedRows: 0,
    noRead: true,
    seed: async (s, co) => {
      await s.admin();
      await s.c.query("INSERT INTO app.stock_sequences (company_id, last_seq) VALUES ($1,1)", [co]);
    },
  },
  stock_positions: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      const item = await seedItem(s, co, "Matrix position item");
      await s.c.query('INSERT INTO app.stock_positions (company_id, item_id, qty, "value") VALUES ($1,$2,1,10.00)', [
        co,
        item,
      ]);
    },
  },
  stock_movements: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      await seedMovement(s, co, "Matrix movement", 1);
    },
  },
  stock_layers: {
    col: "company_id",
    userScopedRows: 0,
    noRead: true,
    seed: async (s, co) => {
      await s.admin();
      const { item, movement } = await seedMovement(s, co, "Matrix layer", 2);
      await s.c.query(
        "INSERT INTO app.stock_layers (company_id, item_id, source_movement_id, seq, qty_in, qty_remaining, value_remaining) VALUES ($1,$2,$3,1,1,1,10.00)",
        [co, item, movement],
      );
    },
  },
  stock_adjustment_lines: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      const item = await seedItem(s, co, "Matrix adjustment item");
      const v = (
        await s.c.query(
          "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'stock_adjustment','2026-06-07') RETURNING id",
          [co],
        )
      ).rows[0].id as string;
      await s.c.query(
        "INSERT INTO app.stock_adjustment_lines (voucher_id, line_no, company_id, item_id, direction, quantity, \"value\") VALUES ($1,1,$2,$3,'in',1,10.00)",
        [v, co, item],
      );
    },
  },
  invitations: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co, owner) => {
      await s.admin();
      await s.c.query(
        "INSERT INTO app.invitations (company_id, email, role_id, token_hash, expires_at, invited_by) VALUES ($1,'m@example.test',(SELECT id FROM app.roles WHERE company_id IS NULL AND name='Viewer'),$2, now() + interval '1 day', $3)",
        [co, newToken().hash, owner],
      );
    },
  },
  audit_log: {
    col: "company_id",
    userScopedRows: 0,
    seed: async (s, co) => {
      await s.admin();
      await s.c.query(
        "INSERT INTO app.audit_log (company_id, source, action, entity_type, details) VALUES ($1,'app','matrix.seed','t','{}')",
        [co],
      );
    },
  },
};

describe("the registry covers every tenant table", () => {
  it("every table in schema app with a company_id column (or `companies`) is registered; `users` is the one user-scoped table", async () => {
    await withClient("admin", async (c) => {
      const { rows } = await c.query<{ relname: string }>(
        `SELECT DISTINCT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'company_id' AND NOT a.attisdropped
          WHERE n.nspname = 'app' AND c.relkind = 'r' AND (a.attname IS NOT NULL OR c.relname = 'companies') ORDER BY 1`,
      );
      expect(rows.map((r) => r.relname)).toEqual(Object.keys(TENANT_TABLES).sort());
      const { rows: all } = await c.query<{ relname: string }>(
        "SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'app'::regnamespace AND c.relkind = 'r' ORDER BY 1",
      );
      // `users` is user-scoped; `auth_settings` is the platform singleton for identity verification (no grant, no policy for the application role)
      expect(all.map((r) => r.relname).filter((t) => !(t in TENANT_TABLES))).toEqual(["auth_settings", "users"]);
    });
  });
});

async function world(s: Scenario) {
  const [ownerX, ownerY, plain] = [await s.user("ownerX"), await s.user("ownerY"), await s.user("plain")];
  const [x, y] = [await s.company("X"), await s.company("Y")];
  await s.member(x, ownerX.id, "Owner");
  await s.member(y, ownerY.id, "Owner");
  for (const t of Object.values(TENANT_TABLES)) {
    await t.seed(s, x, ownerX.id);
    await t.seed(s, y, ownerY.id);
  }
  return { ownerX, ownerY, plain, x, y };
}

const count = async (s: Scenario, table: string, col: string, company: string): Promise<number> =>
  (await s.q<{ n: number }>(`SELECT count(*)::int AS n FROM app.${table} WHERE ${col} = $1`, [company]))[0]!.n;

describe.each(Object.entries(TENANT_TABLES))("isolation of app.%s", (table, entry) => {
  if (entry.noRead) {
    it("the application role has no grant to read it at all: every read is refused, in every context (internal table)", async () => {
      await scenario(async (s) => {
        const w = await world(s);
        await s.as(w.ownerX.id, w.x);
        expect(await s.kg(`SELECT count(*) FROM app.${table}`)).toBe("42501");
        await s.as(w.ownerY.id, w.x);
        expect(await s.kg(`SELECT count(*) FROM app.${table}`)).toBe("42501");
        await s.as(undefined);
        expect(await s.kg(`SELECT count(*) FROM app.${table}`)).toBe("42501");
      });
    });
  }
  it.skipIf(entry.noRead)("a member of X sees X and never Y (all the rows of X; none of Y)", async () => {
    await scenario(async (s) => {
      const w = await world(s);
      await s.as(w.ownerX.id, w.x);
      expect(await count(s, table, entry.col, w.x)).toBeGreaterThan(0);
      expect(await count(s, table, entry.col, w.y)).toBe(0);
      const all = await s.q<{ n: number }>(
        `SELECT count(*)::int AS n FROM app.${table} WHERE ${entry.col} IS DISTINCT FROM $1 AND ${entry.col} IS NOT NULL`,
        [w.x],
      );
      expect(all[0]!.n).toBe(0); // no row of ANY other company is visible, not just Y
    });
  });

  it.skipIf(entry.noRead)(
    "a member of Y with a FORGED context for X sees nothing of X; a signed-in non-member with context X sees nothing",
    async () => {
      await scenario(async (s) => {
        const w = await world(s);
        await s.as(w.ownerY.id, w.x);
        expect(await count(s, table, entry.col, w.x)).toBe(0);
        await s.as(w.plain.id, w.x);
        expect(await count(s, table, entry.col, w.x)).toBe(0);
        expect(await count(s, table, entry.col, w.y)).toBe(0);
      });
    },
  );

  it.skipIf(entry.noRead)(
    "without a company context only the user-scoped rows (if any) are visible; without a user nothing is",
    async () => {
      await scenario(async (s) => {
        const w = await world(s);
        await s.as(w.ownerX.id);
        expect(await count(s, table, entry.col, w.x)).toBe(entry.userScopedRows);
        expect(await count(s, table, entry.col, w.y)).toBe(0);
        await s.as(undefined, w.x);
        expect(await count(s, table, entry.col, w.x)).toBe(0);
        await s.as(undefined);
        expect(await count(s, table, entry.col, w.x)).toBe(0);
      });
    },
  );

  it("no direct write of any kind (INSERT, UPDATE, DELETE, TRUNCATE) is possible, even for an Owner in the right company", async () => {
    await scenario(async (s) => {
      const w = await world(s);
      await s.as(w.ownerX.id, w.x);
      const { first } = await s.one<{ first: string }>(
        `SELECT a.attname AS first FROM pg_attribute a
          WHERE a.attrelid = ('app.' || $1)::regclass AND a.attnum > 0 AND NOT a.attisdropped
            AND a.attidentity = '' AND a.attgenerated = '' ORDER BY a.attnum LIMIT 1`,
        [table],
      );
      expect(await s.kg(`INSERT INTO app.${table} DEFAULT VALUES`)).toBe("42501");
      expect(await s.kg(`UPDATE app.${table} SET ${first} = ${first}`)).toBe("42501");
      expect(await s.kg(`DELETE FROM app.${table}`)).toBe("42501");
      expect(await s.kg(`TRUNCATE app.${table}`)).toBe("42501");
    });
  });
});

describe("app.users (the user-scoped table)", () => {
  it("a user sees their own row; co-members only with members.view in the CURRENT company; never a stranger", async () => {
    await scenario(async (s) => {
      const w = await world(s);
      const viewer = await s.user("viewer");
      await s.member(w.x, viewer.id, "Viewer");
      const ids = async (user: string | undefined, company?: string) => {
        await s.as(user, company);
        return (await s.q<{ id: string }>("SELECT id FROM app.users")).map((r) => r.id).sort();
      };
      expect(await ids(w.ownerX.id)).toEqual([w.ownerX.id]);
      expect(await ids(w.ownerX.id, w.x)).toEqual([w.ownerX.id, viewer.id].sort());
      expect(await ids(w.ownerY.id, w.x)).toEqual([w.ownerY.id]); // forged context: only themselves
      expect(await ids(w.plain.id, w.x)).toEqual([w.plain.id]);
      expect(await ids(undefined, w.x)).toEqual([]);
    });
  });

  it("writes are limited to the user's own row (insert) and their own full_name (update); no DELETE", async () => {
    await scenario(async (s) => {
      const w = await world(s);
      await s.as(w.plain.id, w.x);
      expect(await s.kg("UPDATE app.users SET full_name = 'Me' WHERE id = $1", [w.plain.id])).toBe("OK");
      expect((await s.c.query("UPDATE app.users SET full_name = 'Not me' WHERE id = $1", [w.ownerX.id])).rowCount).toBe(
        0,
      );
      expect(await s.kg("UPDATE app.users SET email = 'x@y.z' WHERE id = $1", [w.plain.id])).toBe("42501");
      expect(await s.kg("UPDATE app.users SET is_active = false WHERE id = $1", [w.plain.id])).toBe("42501");
      expect(await s.kg("DELETE FROM app.users WHERE id = $1", [w.plain.id])).toBe("42501");
      expect(await s.kg("INSERT INTO app.users (id, email) VALUES (gen_random_uuid(), 'forged@example.test')")).toBe(
        "42501",
      );
    });
  });
});
