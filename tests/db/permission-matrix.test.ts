/**
 * Role x permission matrix (AC-3) and catalogue consistency (D-040). Generated from the code catalogue: for EVERY
 * system role and EVERY write function, the database must allow the call exactly when the role holds the required
 * permission. Reads are covered the same way. Real PostgreSQL; each case is one rolled-back scenario.
 */
import { describe, expect, it } from "vitest";
import {
  PERMISSIONS,
  PERMISSION_LABELS,
  SYSTEM_ROLES,
  SYSTEM_ROLE_NAMES,
  type Permission,
  type SystemRoleName,
} from "../../src/lib/permissions";
import { newToken, scenario, withClient, type Scenario } from "./support/db";

describe("the code catalogue mirrors the database (a drift fails here)", () => {
  it("app.permission_catalogue() equals PERMISSIONS and every permission has a label", async () => {
    await withClient("admin", async (c) => {
      const { rows } = await c.query<{ p: string[] }>("SELECT app.permission_catalogue() AS p");
      expect([...rows[0]!.p].sort()).toEqual([...PERMISSIONS].sort());
    });
    expect(Object.keys(PERMISSION_LABELS).sort()).toEqual([...PERMISSIONS].sort());
  });

  it("the six system roles in the database hold exactly the permissions the code says", async () => {
    await withClient("admin", async (c) => {
      const { rows } = await c.query<{ name: string; permissions: string[]; is_system: boolean }>(
        "SELECT name, permissions, is_system FROM app.roles WHERE company_id IS NULL AND name = ANY($1) ORDER BY name",
        [[...SYSTEM_ROLE_NAMES]],
      );
      expect(rows.map((r) => r.name).sort()).toEqual([...SYSTEM_ROLE_NAMES].sort());
      for (const r of rows) {
        expect(r.is_system).toBe(true);
        expect([...r.permissions].sort(), r.name).toEqual([...SYSTEM_ROLES[r.name as SystemRoleName]].sort());
      }
    });
  });

  it("Owner holds every permission; Admin lacks only fy.unlock (so only an Owner can mint an Owner)", () => {
    expect([...SYSTEM_ROLES.Owner].sort()).toEqual([...PERMISSIONS].sort());
    expect(PERMISSIONS.filter((p) => !SYSTEM_ROLES.Admin.includes(p))).toEqual(["fy.unlock"]);
  });
});

interface Subject {
  s: Scenario;
  co: string;
  target: string;
  customRole: string;
  fy: string;
  lockedFy: string;
  invitation: string;
  group: string;
  otherGroup: string;
  ledger: string;
  ledger2: string;
  /** An active ledger marked as a customer (the party of an invoice). */
  partyLedger: string;
  draftVoucher: string;
  postedVoucher: string;
  draftInvoice: string;
  /** An item with stock history rows (D-064), and the company's three stock ledgers (already chosen). */
  item: string;
  stockInventory: string;
  stockCogs: string;
  stockAdjustment: string;
}

/** Every write function with the permission it requires and a call that can only fail for lack of that permission. */
const WRITES: {
  fn: string;
  permission: Permission;
  call: (x: Subject) => Promise<[string, unknown[]]>;
  /** What a role that HOLDS the permission gets (default "OK"); a role without it always gets kg_forbidden. */
  allowed?: string;
}[] = [
  {
    fn: "update_company_profile",
    permission: "company.update",
    call: async () => ["SELECT app.update_company_profile('N', NULL)", []],
  },
  {
    fn: "change_member_role",
    permission: "members.manage",
    call: async (x) => ["SELECT app.change_member_role($1,$2)", [x.target, await x.s.roleId("Data Entry")]],
  },
  {
    fn: "set_member_status",
    permission: "members.manage",
    call: async (x) => ["SELECT app.set_member_status($1,'suspended')", [x.target]],
  },
  {
    fn: "create_custom_role",
    permission: "roles.manage",
    call: async () => ["SELECT app.create_custom_role('Matrix', $1)", [["company.view"]]],
  },
  {
    fn: "update_custom_role",
    permission: "roles.manage",
    call: async (x) => ["SELECT app.update_custom_role($1,'Renamed',$2)", [x.customRole, ["company.view"]]],
  },
  {
    fn: "create_financial_year",
    permission: "fy.manage",
    call: async () => ["SELECT app.create_financial_year('2030-31','2030-04-01','2031-03-31')", []],
  },
  {
    fn: "set_financial_year_status(lock)",
    permission: "fy.manage",
    call: async (x) => ["SELECT app.set_financial_year_status($1,'locked',NULL)", [x.fy]],
  },
  {
    fn: "set_financial_year_status(unlock)",
    permission: "fy.unlock",
    call: async (x) => [
      "SELECT app.set_financial_year_status($1,'open','a sufficient reason for the matrix test')",
      [x.lockedFy],
    ],
  },
  {
    fn: "create_invitation",
    permission: "members.invite",
    call: async (x) => [
      "SELECT app.create_invitation('matrix@example.test',$1,$2,24)",
      [await x.s.roleId("Data Entry"), newToken().hash],
    ],
  },
  {
    fn: "revoke_invitation",
    permission: "members.invite",
    call: async (x) => ["SELECT app.revoke_invitation($1)", [x.invitation]],
  },
  {
    fn: "create_account_group",
    permission: "accounts.manage",
    call: async () => ["SELECT app.create_account_group('Matrix group', NULL, 'asset')", []],
  },
  {
    fn: "update_account_group",
    permission: "accounts.manage",
    call: async (x) => ["SELECT app.update_account_group($1,'Renamed group',NULL)", [x.group]],
  },
  {
    fn: "set_account_group_active",
    permission: "accounts.manage",
    call: async (x) => ["SELECT app.set_account_group_active($1,true)", [x.group]],
  },
  {
    fn: "set_ledger_party_kind",
    permission: "accounts.manage",
    call: async (x) => ["SELECT app.set_ledger_party_kind($1,'customer')", [x.ledger]],
  },
  {
    fn: "create_ledger",
    permission: "accounts.manage",
    call: async (x) => ["SELECT app.create_ledger($1,'Matrix ledger',NULL,NULL)", [x.group]],
  },
  {
    fn: "update_ledger",
    permission: "accounts.manage",
    call: async (x) => ["SELECT app.update_ledger($1,$2,'Renamed ledger',NULL,NULL)", [x.ledger, x.otherGroup]],
  },
  {
    fn: "set_ledger_active",
    permission: "accounts.manage",
    call: async (x) => ["SELECT app.set_ledger_active($1,true)", [x.ledger]],
  },
  {
    fn: "save_voucher_draft",
    permission: "vouchers.create",
    call: async (x) => [
      "SELECT app.save_voucher_draft(NULL,'journal','2026-06-01',NULL,$1::jsonb,NULL)",
      [
        JSON.stringify([
          { ledger_id: x.ledger, debit: "5.00" },
          { ledger_id: x.ledger2, credit: "5.00" },
        ]),
      ],
    ],
  },
  {
    fn: "discard_voucher_draft",
    permission: "vouchers.create",
    call: async (x) => ["SELECT app.discard_voucher_draft($1)", [x.draftVoucher]],
  },
  {
    fn: "create_replacement_draft",
    permission: "vouchers.create",
    call: async (x) => ["SELECT app.create_replacement_draft($1)", [x.postedVoucher]],
    allowed: "kg_original_not_reversed", // permission passes; the voucher has not been reversed yet
  },
  {
    fn: "post_voucher",
    permission: "vouchers.post",
    call: async (x) => ["SELECT app.post_voucher($1)", [x.draftVoucher]],
  },
  {
    fn: "reverse_voucher",
    permission: "vouchers.reverse",
    call: async (x) => ["SELECT app.reverse_voucher($1,'matrix reason','2026-06-20')", [x.postedVoucher]],
  },
  {
    fn: "set_voucher_number_format",
    permission: "company.update",
    call: async () => ["SELECT app.set_voucher_number_format('journal','J-',3)", []],
  },
  {
    fn: "save_invoice_draft",
    permission: "vouchers.create",
    call: async (x) => [
      "SELECT app.save_invoice_draft(NULL,'sales',$1,'2026-06-01',NULL,NULL,NULL,$2::jsonb,NULL)",
      [
        x.partyLedger,
        JSON.stringify([{ description: "Matrix goods", quantity: "2", rate: "10.00", ledger_id: x.ledger2 }]),
      ],
    ],
  },
  {
    fn: "save_invoice_draft(edit)",
    permission: "vouchers.create",
    call: async (x) => [
      "SELECT app.save_invoice_draft($1,'sales',$2,'2026-06-01',NULL,NULL,NULL,$3::jsonb,NULL)",
      [
        x.draftInvoice,
        x.partyLedger,
        JSON.stringify([{ description: "Edited", quantity: "3", rate: "10.00", ledger_id: x.ledger2 }]),
      ],
    ],
  },
  {
    fn: "set_round_off_ledger",
    permission: "company.update",
    call: async (x) => ["SELECT app.set_round_off_ledger($1)", [x.ledger]],
  },
  {
    fn: "create_item",
    permission: "accounts.manage",
    call: async () => ["SELECT app.create_item('Matrix new item',NULL,'pcs',NULL,NULL)", []],
  },
  {
    fn: "update_item",
    permission: "accounts.manage",
    call: async (x) => ["SELECT app.update_item($1,'Matrix renamed item',NULL,'pcs',NULL,NULL)", [x.item]],
  },
  {
    fn: "set_item_active",
    permission: "accounts.manage",
    call: async (x) => ["SELECT app.set_item_active($1,true)", [x.item]],
  },
  {
    // Choosing the stock ledgers needs company.update; the fixture's own ledgers are valid choices.
    fn: "set_stock_ledgers",
    permission: "company.update",
    call: async (x) => ["SELECT app.set_stock_ledgers($1,$2,$3)", [x.stockInventory, x.stockCogs, x.stockAdjustment]],
  },
  {
    fn: "save_stock_adjustment_draft",
    permission: "vouchers.create",
    call: async (x) => [
      "SELECT app.save_stock_adjustment_draft(NULL,'2026-06-01',NULL,$1::jsonb,NULL)",
      [JSON.stringify([{ item_id: x.item, direction: "in", quantity: "1", value: "10.00" }])],
    ],
  },
  {
    // D-063: records the audit-report date of a LOCKED year (the fixture's lockedFy); needs fy.manage.
    fn: "set_audit_report_date",
    permission: "fy.manage",
    call: async (x) => ["SELECT app.set_audit_report_date($1,$2,'2028-06-30')", [x.co, x.lockedFy]],
  },
  {
    fn: "set_company_policy",
    permission: "company.update",
    call: async (x) => ["SELECT app.set_company_policy($1,'tax_rounding','per_tax_line')", [x.co]],
  },
  {
    // Needs fy.manage AND vouchers.post (every system role holding the first also holds the second). The fixture company
    // keeps the default treatment, so a holder passes both permission checks and meets the treatment rule.
    fn: "close_year_to_reserves",
    permission: "fy.manage",
    call: async (x) => ["SELECT app.close_year_to_reserves($1,$2,$3,NULL)", [x.co, x.fy, x.ledger]],
    allowed: "kg_closing_not_enabled",
  },
  {
    // The company already has groups in this fixture: a holder passes the permission check and meets the emptiness rule.
    fn: "apply_starter_chart",
    permission: "accounts.manage",
    call: async () => ["SELECT app.apply_starter_chart()", []],
    allowed: "kg_chart_not_empty",
  },
];

async function build(s: Scenario, roleName: SystemRoleName): Promise<Subject & { subject: string }> {
  const [owner, subject, target] = [await s.user("owner"), await s.user("subject"), await s.user("target")];
  const co = await s.company("matrix");
  await s.member(co, owner.id, "Owner");
  await s.member(co, subject.id, roleName);
  await s.member(co, target.id, "Viewer");
  const customRole = await s.customRole(co, "Pre-existing", ["company.view"]);
  await s.admin();
  const fy = (
    await s.c.query(
      "INSERT INTO app.financial_years (company_id, label, start_date, end_date) VALUES ($1,'open-fy','2026-04-01','2027-03-31') RETURNING id",
      [co],
    )
  ).rows[0].id as string;
  const lockedFy = (
    await s.c.query(
      "INSERT INTO app.financial_years (company_id, label, start_date, end_date, status) VALUES ($1,'locked-fy','2027-04-01','2028-03-31','locked') RETURNING id",
      [co],
    )
  ).rows[0].id as string;
  const group = (
    await s.c.query(
      "INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,'Matrix group A','asset') RETURNING id",
      [co],
    )
  ).rows[0].id as string;
  const otherGroup = (
    await s.c.query(
      "INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,'Matrix group B','asset') RETURNING id",
      [co],
    )
  ).rows[0].id as string;
  const ledger = (
    await s.c.query(
      "INSERT INTO app.ledgers (company_id, group_id, name) VALUES ($1,$2,'Matrix ledger seed') RETURNING id",
      [co, group],
    )
  ).rows[0].id as string;
  const ledger2 = (
    await s.c.query(
      "INSERT INTO app.ledgers (company_id, group_id, name) VALUES ($1,$2,'Matrix ledger two') RETURNING id",
      [co, group],
    )
  ).rows[0].id as string;
  const partyLedger = (
    await s.c.query(
      "INSERT INTO app.ledgers (company_id, group_id, name, party_kind) VALUES ($1,$2,'Matrix customer','customer') RETURNING id",
      [co, group],
    )
  ).rows[0].id as string;
  const insertVoucher = async (status: string) => {
    const posted = status === "posted";
    const id = (
      await s.c.query(
        `INSERT INTO app.vouchers (company_id, voucher_type, voucher_date, status, number, fy_id, posted_at, posted_by)
         VALUES ($1,'journal','2026-06-01',$2,$3,$4,$5,$6) RETURNING id`,
        [co, status, posted ? "1" : null, posted ? fy : null, posted ? new Date() : null, posted ? owner.id : null],
      )
    ).rows[0].id as string;
    await s.c.query(
      "INSERT INTO app.voucher_lines (company_id, voucher_id, line_no, ledger_id, debit) VALUES ($1,$2,1,$3,10)",
      [co, id, ledger],
    );
    await s.c.query(
      "INSERT INTO app.voucher_lines (company_id, voucher_id, line_no, ledger_id, credit) VALUES ($1,$2,2,$3,10)",
      [co, id, ledger2],
    );
    return id;
  };
  const draftVoucher = await insertVoucher("draft");
  const postedVoucher = await insertVoucher("posted");
  // A draft sales invoice (voucher, header, one line) and the company's Round Off setting, so the reads below have rows.
  const draftInvoice = (
    await s.c.query(
      "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'sales','2026-06-02') RETURNING id",
      [co],
    )
  ).rows[0].id as string;
  await s.c.query(
    "INSERT INTO app.invoices (voucher_id, company_id, kind, party_ledger_id, subtotal, round_off, total) VALUES ($1,$2,'sales',$3,10.00,0.00,10.00)",
    [draftInvoice, co, partyLedger],
  );
  await s.c.query(
    "INSERT INTO app.invoice_lines (voucher_id, line_no, company_id, description, quantity, rate, amount, ledger_id) VALUES ($1,1,$2,'Seed goods',1,10.00,10.00,$3)",
    [draftInvoice, co, ledger2],
  );
  await s.c.query("INSERT INTO app.invoice_settings (company_id, round_off_ledger_id) VALUES ($1,$2)", [co, ledger2]);
  await s.c.query("INSERT INTO app.company_policies (company_id) VALUES ($1)", [co]);
  // Stock (D-064): the three stock ledgers, one item with a position, a movement and a stock adjustment, so the reads have rows.
  const costGroup = (
    await s.c.query(
      "INSERT INTO app.account_groups (company_id, name, nature) VALUES ($1,'Matrix cost group','expense') RETURNING id",
      [co],
    )
  ).rows[0].id as string;
  const stockLedger = async (name: string, g: string) =>
    (
      await s.c.query("INSERT INTO app.ledgers (company_id, group_id, name) VALUES ($1,$2,$3) RETURNING id", [
        co,
        g,
        name,
      ])
    ).rows[0].id as string;
  const stockInventory = await stockLedger("Matrix Inventory", group);
  const stockCogs = await stockLedger("Matrix COGS", costGroup);
  const stockAdjustment = await stockLedger("Matrix Stock Adjustment", costGroup);
  await s.c.query(
    "INSERT INTO app.stock_settings (company_id, inventory_ledger_id, cogs_ledger_id, adjustment_ledger_id) VALUES ($1,$2,$3,$4)",
    [co, stockInventory, stockCogs, stockAdjustment],
  );
  const item = (
    await s.c.query("INSERT INTO app.items (company_id, name, unit) VALUES ($1,'Matrix item','pcs') RETURNING id", [co])
  ).rows[0].id as string;
  await s.c.query('INSERT INTO app.stock_positions (company_id, item_id, qty, "value") VALUES ($1,$2,1,10.00)', [
    co,
    item,
  ]);
  const stockVoucher = (
    await s.c.query(
      "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'purchase','2026-06-03') RETURNING id",
      [co],
    )
  ).rows[0].id as string;
  await s.c.query(
    `INSERT INTO app.stock_movements (company_id, item_id, voucher_id, line_no, movement_date, movement_type, qty_in, value_in, posting_seq)
     VALUES ($1,$2,$3,1,'2026-06-03','purchase',1,10.00,1)`,
    [co, item, stockVoucher],
  );
  const adjustmentVoucher = (
    await s.c.query(
      "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'stock_adjustment','2026-06-04') RETURNING id",
      [co],
    )
  ).rows[0].id as string;
  await s.c.query(
    `INSERT INTO app.stock_adjustment_lines (voucher_id, line_no, company_id, item_id, direction, quantity, "value")
     VALUES ($1,1,$2,$3,'in',1,10.00)`,
    [adjustmentVoucher, co, item],
  );
  // Credit/debit notes (D-068): a draft credit note against a POSTED sales invoice (an own one, so editing the draft invoice
  // above is never blocked by a note), with one line and one tax line, so the reads have rows.
  const noteOriginal = (
    await s.c.query(
      `INSERT INTO app.vouchers (company_id, voucher_type, voucher_date, status, number, fy_id, posted_at, posted_by)
       VALUES ($1,'sales','2026-06-03','posted','7',$2,$3,$4) RETURNING id`,
      [co, fy, new Date(), owner.id],
    )
  ).rows[0].id as string;
  await s.c.query(
    "INSERT INTO app.invoices (voucher_id, company_id, kind, party_ledger_id, subtotal, round_off, total) VALUES ($1,$2,'sales',$3,10.00,0.00,10.00)",
    [noteOriginal, co, partyLedger],
  );
  await s.c.query(
    "INSERT INTO app.invoice_lines (voucher_id, line_no, company_id, description, quantity, rate, amount, ledger_id) VALUES ($1,1,$2,'Seed goods',1,10.00,10.00,$3)",
    [noteOriginal, co, ledger2],
  );
  const noteVoucher = (
    await s.c.query(
      "INSERT INTO app.vouchers (company_id, voucher_type, voucher_date) VALUES ($1,'credit_note','2026-06-05') RETURNING id",
      [co],
    )
  ).rows[0].id as string;
  await s.c.query(
    `INSERT INTO app.credit_debit_notes (voucher_id, company_id, kind, original_voucher_id, party_ledger_id, reason, subtotal, round_off, total)
     VALUES ($1,$2,'credit_note',$3,$4,'Matrix note reason',10.00,0.00,10.00)`,
    [noteVoucher, co, noteOriginal, partyLedger],
  );
  await s.c.query(
    `INSERT INTO app.credit_debit_note_lines (voucher_id, line_no, company_id, original_voucher_id, original_line_no, mode, description, amount, ledger_id)
     VALUES ($1,1,$2,$3,1,'amount','Seed goods',10.00,$4)`,
    [noteVoucher, co, noteOriginal, ledger2],
  );
  await s.c.query(
    "INSERT INTO app.credit_debit_note_tax_lines (voucher_id, rate_percent, company_id, taxable, cgst, sgst, igst) VALUES ($1,18,$2,10.00,0.90,0.90,0.00)",
    [noteVoucher, co],
  );
  await s.c.query(
    "INSERT INTO app.voucher_sequences (company_id, fy_id, voucher_type, last_number) VALUES ($1,$2,'journal',1)",
    [co, fy],
  );
  const invitation = (
    await s.c.query(
      "INSERT INTO app.invitations (company_id, email, role_id, token_hash, expires_at, invited_by) VALUES ($1,'pending@example.test',$2,$3, now() + interval '1 day', $4) RETURNING id",
      [co, await s.roleId("Viewer"), newToken().hash, owner.id],
    )
  ).rows[0].id as string;
  await s.c.query(
    "INSERT INTO app.audit_log (company_id, source, action, entity_type, details) VALUES ($1,'app','matrix.seed','t','{}')",
    [co],
  );
  await s.as(subject.id, co);
  return {
    s,
    co,
    target: target.id,
    customRole,
    fy,
    lockedFy,
    invitation,
    group,
    otherGroup,
    ledger,
    ledger2,
    partyLedger,
    draftVoucher,
    postedVoucher,
    draftInvoice,
    item,
    stockInventory,
    stockCogs,
    stockAdjustment,
    subject: subject.id,
  };
}

describe("every system role x every write function: allowed exactly when the role holds the permission", () => {
  const cases = SYSTEM_ROLE_NAMES.flatMap((role) => WRITES.map((w) => ({ role, w })));
  it.each(cases)("$role -> $w.fn ($w.permission)", async ({ role, w }) => {
    await scenario(async (s) => {
      const x = await build(s, role);
      const [sql, params] = await w.call(x);
      const expected = SYSTEM_ROLES[role].includes(w.permission) ? (w.allowed ?? "OK") : "kg_forbidden";
      expect(await s.kg(sql, params)).toBe(expected);
    });
  });

  it("every catalogue permission that gates a WRITE is exercised above (a new write permission needs a case)", () => {
    const covered = new Set(WRITES.map((w) => w.permission));
    const readOnly = new Set<Permission>([
      "accounts.view",
      "audit.view",
      "company.view",
      "fy.view",
      "members.view",
      "roles.view",
      "vouchers.view",
    ]);
    expect(PERMISSIONS.filter((p) => !covered.has(p) && !readOnly.has(p))).toEqual([]);
  });
});

describe("every system role x every protected read: visible exactly when the role holds the permission (AC-3)", () => {
  const READS: { what: string; permission: Permission; sql: string }[] = [
    { what: "audit log", permission: "audit.view", sql: "SELECT count(*)::int AS n FROM app.audit_log" },
    { what: "financial years", permission: "fy.view", sql: "SELECT count(*)::int AS n FROM app.financial_years" },
    { what: "account groups", permission: "accounts.view", sql: "SELECT count(*)::int AS n FROM app.account_groups" },
    { what: "ledgers", permission: "accounts.view", sql: "SELECT count(*)::int AS n FROM app.ledgers" },
    { what: "vouchers", permission: "vouchers.view", sql: "SELECT count(*)::int AS n FROM app.vouchers" },
    { what: "voucher lines", permission: "vouchers.view", sql: "SELECT count(*)::int AS n FROM app.voucher_lines" },
    { what: "invoices", permission: "vouchers.view", sql: "SELECT count(*)::int AS n FROM app.invoices" },
    { what: "invoice lines", permission: "vouchers.view", sql: "SELECT count(*)::int AS n FROM app.invoice_lines" },
    {
      what: "credit and debit notes",
      permission: "vouchers.view",
      sql: "SELECT count(*)::int AS n FROM app.credit_debit_notes",
    },
    {
      what: "credit and debit note lines",
      permission: "vouchers.view",
      sql: "SELECT count(*)::int AS n FROM app.credit_debit_note_lines",
    },
    {
      what: "credit and debit note tax lines",
      permission: "vouchers.view",
      sql: "SELECT count(*)::int AS n FROM app.credit_debit_note_tax_lines",
    },
    {
      what: "invoice settings",
      permission: "vouchers.view",
      sql: "SELECT count(*)::int AS n FROM app.invoice_settings",
    },
    {
      what: "company policies",
      permission: "company.view",
      sql: "SELECT count(*)::int AS n FROM app.company_policies",
    },
    { what: "items", permission: "accounts.view", sql: "SELECT count(*)::int AS n FROM app.items" },
    { what: "stock settings", permission: "vouchers.view", sql: "SELECT count(*)::int AS n FROM app.stock_settings" },
    { what: "stock positions", permission: "vouchers.view", sql: "SELECT count(*)::int AS n FROM app.stock_positions" },
    { what: "stock movements", permission: "vouchers.view", sql: "SELECT count(*)::int AS n FROM app.stock_movements" },
    {
      what: "stock adjustment lines",
      permission: "vouchers.view",
      sql: "SELECT count(*)::int AS n FROM app.stock_adjustment_lines",
    },
    {
      what: "other members' rows",
      permission: "members.view",
      sql: "SELECT count(*)::int AS n FROM app.memberships WHERE user_id <> app.current_user_id()",
    },
    {
      what: "other members' user rows",
      permission: "members.view",
      sql: "SELECT count(*)::int AS n FROM app.users WHERE id <> app.current_user_id()",
    },
    {
      what: "pending invitations",
      permission: "members.invite",
      sql: "SELECT count(*)::int AS n FROM app.invitations",
    },
  ];
  const cases = SYSTEM_ROLE_NAMES.flatMap((role) => READS.map((r) => ({ role, r })));
  it.each(cases)("$role reads the $r.what", async ({ role, r }) => {
    await scenario(async (s) => {
      await build(s, role);
      const { n } = await s.one<{ n: number }>(r.sql);
      if (SYSTEM_ROLES[role].includes(r.permission)) expect(n).toBeGreaterThan(0);
      else expect(n).toBe(0);
    });
  });
});
