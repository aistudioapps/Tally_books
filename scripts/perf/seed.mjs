/**
 * Deterministic seeding of the SCRATCH database through the database's OWN functions (workstream J).
 *
 * Everything goes through the same reviewed SECURITY DEFINER functions the application calls (create_company,
 * create_ledger, save_voucher_draft, save_invoice_draft, post_voucher, save_stock_adjustment_draft, ...), connected as the
 * restricted `app_runtime` role with a real-shaped signed token, one transaction per small batch: every trigger, policy,
 * numbering rule, stock rule and audit capture runs exactly as in production. The only direct writes (as the local
 * superuser, on the scratch database only) are the `app.users` rows the test fixtures also arrange.
 *
 * The data SHAPE is deterministic (a fixed pseudo-random seed per company): the same ledgers, parties, items, dates,
 * amounts and voucher mix every run. Generated ids and timestamps differ, as they must.
 *
 * Money in this file is whole paise held in integers (never a floating point amount) and written as decimal strings.
 */
import { randomUUID } from "node:crypto";
import { connectScratch, mintToken } from "./lib.mjs";

/** mulberry32: a tiny, well-known, fully deterministic 32-bit generator. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Whole paise -> "1234.56". */
const money = (paise) => `${Math.floor(paise / 100)}.${String(paise % 100).padStart(2, "0")}`;
const pad = (n, width) => String(n).padStart(width, "0");

const START = Date.UTC(2024, 3, 1); // 2024-04-01
const END = Date.UTC(2027, 2, 31); // 2027-03-31
const DAY = 86_400_000;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const FYS = [
  ["2024-25", "2024-04-01", "2025-03-31"],
  ["2025-26", "2025-04-01", "2026-03-31"],
  ["2026-27", "2026-04-01", "2027-03-31"],
];

const GSTIN_BODY = "AAAAA0000A1Z5"; // format-valid test GSTIN body; the 2-digit state prefix is added per party
const STATES = ["27", "27", "27", "29", "24", "07", "33"]; // 27 = the company's own state (Maharashtra): ~3/7 intra-state parties
const RATES = ["5", "12", "18", "28"];

const NARRATION_POOL = [
  "Monthly settlement",
  "Against invoice",
  "Advance received",
  "Rent for the month",
  "Freight and cartage",
  "Salary payment",
  "Electricity bill",
  "Bank charges",
  "Cash deposit",
  "Quarterly adjustment",
  "Stationery and printing",
  "Travel expenses",
];

/** Run `fn` in ONE transaction as app_runtime with the verified-user context (what withTenant() sets), commit, return its value. */
async function inTx(client, { userId, companyId }, fn) {
  await client.query("BEGIN");
  try {
    await client.query(
      "SELECT set_config('app.user_id', $1, true), set_config('app.company_id', $2, true), set_config('app.jwt', $3, true)",
      [userId, companyId ?? "", mintToken(userId)],
    );
    const value = await fn();
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

/** Insert the owner's `app.users` row (arrangement, as the local superuser, triggers off: like tests/db/support). */
export async function createOwner(label) {
  const admin = await connectScratch("supabase_admin");
  try {
    const id = randomUUID();
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query("INSERT INTO app.users (id, email, full_name) VALUES ($1, $2, $3)", [
      id,
      `perf-${label.toLowerCase()}-${id.slice(0, 8)}@example.test`,
      `Perf Owner ${label}`,
    ]);
    await admin.query("COMMIT");
    return id;
  } finally {
    await admin.end();
  }
}

/**
 * Build one company's masters and books.
 * @param {object} o
 * @param {string} o.label        short name used in names and reports ("S10k")
 * @param {number} o.targetLines  stop once at least this many POSTED voucher lines exist
 * @param {number} o.seed         deterministic seed
 * @param {number} [o.ledgers=200]  non-party ledgers (including the system-purpose ones)
 * @param {number} [o.parties=2000]
 * @param {number} [o.items=500]
 * @param {"weighted_average"|"fifo"} [o.valuation]
 * @param {(msg: string) => void} [o.log]
 */
export async function seedCompany(o) {
  const log = o.log ?? (() => undefined);
  const rand = rng(o.seed);
  const pick = (n) => Math.min(n - 1, Math.floor(rand() * n));
  /** Skewed pick: low indexes are chosen much more often (a few very busy ledgers, parties and items). */
  const skew = (n) => Math.min(n - 1, Math.floor(n * rand() ** 2.2));
  const nLedgers = o.ledgers ?? 200;
  const nParties = o.parties ?? 2000;
  const nItems = o.items ?? 500;
  const t0 = Date.now();

  const userId = await createOwner(o.label);
  const db = await connectScratch("app_runtime", `khata-perf-seed-${o.label}`);
  const ctx = { userId, companyId: "" };
  const stats = { vouchers: 0, byType: {}, failures: 0, batches: 0, secondsMasters: 0, secondsBooks: 0 };
  try {
    // ---- company, years, chart --------------------------------------------------------------------------------------
    const companyName = `Perf ${o.label} Traders ${randomUUID().slice(0, 6)}`;
    ctx.companyId = await inTx(db, ctx, async () => {
      const r = await db.query("SELECT app.create_company($1, $2, 4, DATE '2024-04-01') AS id", [companyName, null]);
      return r.rows[0].id;
    });
    const one = async (sql, params) => (await db.query(sql, params)).rows[0];
    await inTx(db, ctx, async () => {
      for (const [label, from, to] of FYS)
        await db.query("SELECT app.create_financial_year($1, $2, $3)", [label, from, to]);
      await db.query("SELECT app.apply_starter_chart()");
    });
    const groupRows = await inTx(
      db,
      ctx,
      async () => (await db.query("SELECT id::text, name FROM app.account_groups")).rows,
    );
    const group = (name) => {
      const g = groupRows.find((x) => x.name === name);
      if (!g) throw new Error(`starter group missing: ${name}`);
      return g.id;
    };
    const taxCredits = await inTx(
      db,
      ctx,
      async () =>
        (await one("SELECT app.create_account_group('Tax credits', $1, 'asset') AS id", [group("Current Assets")])).id,
    );

    // ---- non-party ledgers (200) ------------------------------------------------------------------------------------
    // [group, base name, how many]; the remainder up to nLedgers goes to Indirect Expenses.
    const plan = [
      ["Cash-in-hand", "Cash", 2],
      ["Bank Accounts", "Bank", 5],
      ["Sales Accounts", "Sales", 10],
      ["Purchase Accounts", "Purchases", 10],
      ["Direct Expenses", "Direct Expense", 30],
      ["Direct Incomes", "Direct Income", 5],
      ["Indirect Incomes", "Other Income", 10],
      ["Capital Account", "Capital", 4],
      ["Reserves & Surplus", "Reserve", 2],
      ["Secured Loans", "Secured Loan", 3],
      ["Unsecured Loans", "Unsecured Loan", 3],
      ["Fixed Assets", "Fixed Asset", 10],
      ["Provisions", "Provision", 5],
    ];
    const byBase = {}; // base name -> ledger ids
    const addLedger = async (groupId, name) =>
      (await one("SELECT app.create_ledger($1, $2, NULL, NULL) AS id", [groupId, name])).id;
    const reservedForSystem = 11; // six GST ledgers + Round Off + Inventory + COGS + Adjustment
    const planned = plan.reduce((n, p) => n + p[2], 0);
    const indirect = Math.max(10, nLedgers - reservedForSystem - planned);
    await inTx(db, ctx, async () => {
      for (const [groupName, base, count] of [...plan, ["Indirect Expenses", "Indirect Expense", indirect]]) {
        byBase[base] = [];
        for (let i = 1; i <= count; i++) byBase[base].push(await addLedger(group(groupName), `${base} ${pad(i, 3)}`));
      }
    });
    const sys = {};
    await inTx(db, ctx, async () => {
      const duties = group("Duties & Taxes");
      sys.outCgst = await addLedger(duties, "Output CGST");
      sys.outSgst = await addLedger(duties, "Output SGST");
      sys.outIgst = await addLedger(duties, "Output IGST");
      sys.inCgst = await addLedger(taxCredits, "Input CGST");
      sys.inSgst = await addLedger(taxCredits, "Input SGST");
      sys.inIgst = await addLedger(taxCredits, "Input IGST");
      sys.roundOff = await addLedger(group("Indirect Expenses"), "Round Off");
      sys.inventory = await addLedger(group("Stock-in-hand"), "Inventory");
      sys.cogs = await addLedger(group("Direct Expenses"), "Cost of Goods Sold");
      sys.adjustment = await addLedger(group("Indirect Expenses"), "Stock Adjustments");
    });

    // ---- parties (customers 60%, suppliers 40%) ---------------------------------------------------------------------
    const customers = [];
    const suppliers = [];
    const nCustomers = Math.round(nParties * 0.6);
    for (let from = 0; from < nParties; from += 200) {
      await inTx(db, ctx, async () => {
        for (let i = from; i < Math.min(nParties, from + 200); i++) {
          const customer = i < nCustomers;
          const name = `${customer ? "Customer" : "Supplier"} ${pad(i + 1, 4)} ${["Traders", "Enterprises", "Agencies", "Stores", "Industries"][i % 5]}`;
          const id = await addLedger(group(customer ? "Sundry Debtors" : "Sundry Creditors"), name);
          await db.query("SELECT app.set_ledger_party_kind($1, $2)", [id, customer ? "customer" : "supplier"]);
          (customer ? customers : suppliers).push({ id, state: STATES[i % STATES.length], idx: i });
        }
      });
    }

    // ---- GST, stock settings, rates, items --------------------------------------------------------------------------
    const rateIds = {};
    await inTx(db, ctx, async () => {
      await db.query("SELECT app.set_round_off_ledger($1)", [sys.roundOff]);
      await db.query("SELECT app.set_gst_registration('regular', $1, '27')", [`27${GSTIN_BODY}`]);
      await db.query("SELECT app.set_gst_ledgers($1,$2,$3,$4,$5,$6)", [
        sys.outCgst,
        sys.outSgst,
        sys.outIgst,
        sys.inCgst,
        sys.inSgst,
        sys.inIgst,
      ]);
      await db.query("SELECT app.set_stock_ledgers($1,$2,$3)", [sys.inventory, sys.cogs, sys.adjustment]);
      if (o.valuation)
        await db.query("SELECT app.set_company_policy($1, 'stock_valuation', $2)", [ctx.companyId, o.valuation]);
      // "tax invoices and return working papers": lets the harness measure the GST working-paper read as well as the report.
      await db.query("SELECT app.set_company_policy($1, 'gst_scope', 'tax_invoice_plus_returns')", [ctx.companyId]);
      for (const r of RATES) rateIds[r] = (await one("SELECT app.create_tax_rate($1, $2) AS id", [`GST ${r}%`, r])).id;
    });
    // Party GST details for ~40% of the parties (state only for half of those, GSTIN + state for the other half).
    for (let from = 0; from < nParties; from += 200) {
      await inTx(db, ctx, async () => {
        for (const p of [...customers, ...suppliers].filter((x) => x.idx >= from && x.idx < from + 200)) {
          if (p.idx % 5 < 2) {
            const gstin = p.idx % 2 === 0 ? `${p.state}${GSTIN_BODY}` : null;
            await db.query("SELECT app.set_party_tax_details($1, $2, $3)", [p.id, gstin, p.state]);
          }
        }
      });
    }
    const items = [];
    for (let from = 0; from < nItems; from += 100) {
      await inTx(db, ctx, async () => {
        for (let i = from; i < Math.min(nItems, from + 100); i++) {
          const salePaise = 5_000 + Math.floor(rand() * 195_000); // 50.00 .. 2000.00
          const purchasePaise = Math.floor(salePaise * 0.7);
          const rate = RATES[i % RATES.length];
          const id = (
            await one("SELECT app.create_item($1, $2, $3, $4, $5) AS id", [
              `Item ${pad(i + 1, 4)} ${["Bolt", "Nut", "Pipe", "Cable", "Switch", "Valve"][i % 6]}`,
              `IT${pad(i + 1, 4)}`,
              ["nos", "kg", "box", "m"][i % 4],
              money(salePaise),
              money(purchasePaise),
            ])
          ).id;
          await db.query("SELECT app.set_item_tax($1, $2, $3)", [id, `${7300 + (i % 90)}`, rateIds[rate]]);
          items.push({ id, sale: salePaise, purchase: purchasePaise, rate, onHand: 0 });
        }
      });
    }
    stats.secondsMasters = (Date.now() - t0) / 1000;
    log(`masters done in ${stats.secondsMasters.toFixed(1)} s (${nParties} parties, ${nItems} items)`);

    // ---- opening stock: 50 items per adjustment voucher, dated on the first day, posted -----------------------------
    const OPENING_QTY = 4000;
    for (let from = 0; from < nItems; from += 50) {
      await inTx(db, ctx, async () => {
        const lines = items.slice(from, from + 50).map((it) => ({
          item_id: it.id,
          direction: "in",
          quantity: String(OPENING_QTY),
          value: money(OPENING_QTY * it.purchase),
          reason: "Opening stock",
        }));
        const id = (
          await one(
            "SELECT app.save_stock_adjustment_draft(NULL, DATE '2024-04-01', 'Opening stock', $1::jsonb, NULL) AS id",
            [JSON.stringify(lines)],
          )
        ).id;
        await db.query("SELECT app.post_voucher($1)", [id]);
      });
      for (const it of items.slice(from, from + 50)) it.onHand = OPENING_QTY;
    }

    // ---- the books --------------------------------------------------------------------------------------------------
    const banks = [...byBase.Bank, ...byBase.Cash];
    const expenseLedgers = [...byBase["Direct Expense"], ...byBase["Indirect Expense"]];
    const otherLedgers = [
      ...expenseLedgers,
      ...byBase["Other Income"],
      ...byBase["Direct Income"],
      ...byBase.Capital,
      ...byBase.Reserve,
      ...byBase["Fixed Asset"],
      ...byBase.Provision,
    ];
    const lastInvoice = new Map(); // party index -> last invoice total in paise (for believable receipts and payments)
    const estimatedVouchers = Math.ceil(o.targetLines / 3.9);
    const spanDays = Math.round((END - START) / DAY);
    const dateOf = (i) => isoDay(START + Math.min(spanDays, Math.floor((i / estimatedVouchers) * spanDays)) * DAY);

    /** Make one voucher spec; returns { run(), commit() } so state only changes when the batch commits. */
    const make = (i) => {
      const date = dateOf(i);
      const w = rand();
      const narration = rand() < 0.5 ? NARRATION_POOL[pick(NARRATION_POOL.length)] : null;
      if (w < 0.22 || (w >= 0.22 && w < 0.4)) {
        const kind = w < 0.22 ? "sales" : "purchase";
        const pool = kind === "sales" ? customers : suppliers;
        const party = pool[skew(pool.length)];
        const lines = [];
        const consumed = [];
        let total = 0;
        const nl = 1 + pick(3);
        for (let k = 0; k < nl; k++) {
          const useItem = rand() < 0.55;
          if (useItem) {
            const it = items[skew(items.length)];
            if (kind === "sales") {
              const qty = 1 + pick(12);
              if (it.onHand - qty < 5) continue;
              lines.push({
                description: "Goods",
                quantity: String(qty),
                rate: money(it.sale),
                ledger_id: byBase.Sales[pick(10)],
                item_id: it.id,
                tax_rate_id: rand() < 0.9 ? rateIds[it.rate] : undefined,
              });
              consumed.push([it, -qty]);
              total += qty * it.sale;
            } else {
              const qty = 20 + pick(180);
              lines.push({
                description: "Goods",
                quantity: String(qty),
                rate: money(it.purchase),
                item_id: it.id,
                tax_rate_id: rand() < 0.9 ? rateIds[it.rate] : undefined,
              });
              consumed.push([it, qty]);
              total += qty * it.purchase;
            }
          } else {
            const amount = 50_000 + pick(2_000_000); // 500.00 .. 20,500.00
            lines.push({
              description: kind === "sales" ? "Service" : "Expense",
              quantity: "1",
              rate: money(amount),
              ledger_id: kind === "sales" ? byBase.Sales[pick(10)] : byBase.Purchases[pick(10)],
              tax_rate_id: rand() < 0.8 ? rateIds[RATES[pick(RATES.length)]] : undefined,
            });
            total += amount;
          }
        }
        if (lines.length === 0) return makeReceipt(date, narration);
        return {
          type: kind,
          run: async () => {
            const dueDate = isoDay(Date.parse(date) + 30 * DAY);
            const ref = rand() < 0.3 ? `PO-${pad(1 + pick(99999), 5)}` : null;
            const id = (
              await one("SELECT app.save_invoice_draft(NULL, $1, $2, $3, $4, $5, NULL, $6::jsonb, NULL, NULL) AS id", [
                kind,
                party.id,
                date,
                dueDate,
                ref,
                JSON.stringify(lines),
              ])
            ).id;
            await db.query("SELECT app.post_voucher($1)", [id]);
          },
          commit: () => {
            for (const [it, d] of consumed) it.onHand += d;
            lastInvoice.set(`${kind}:${party.idx}`, Math.round(total * 1.18));
          },
        };
      }
      if (w < 0.62) return makeReceipt(date, narration);
      if (w < 0.82) {
        const supplier = suppliers[skew(suppliers.length)];
        const toParty = rand() < 0.6;
        const base = lastInvoice.get(`purchase:${supplier.idx}`);
        const amount =
          toParty && base ? Math.max(100, Math.round(base * (0.3 + rand() * 0.7))) : 10_000 + pick(5_000_000);
        const bank = banks[pick(banks.length)];
        const debit = toParty ? supplier.id : expenseLedgers[pick(expenseLedgers.length)];
        return voucher("payment", date, narration, [
          { ledger_id: debit, debit: money(amount) },
          { ledger_id: bank, credit: money(amount) },
        ]);
      }
      if (w < 0.94) {
        const a = otherLedgers[pick(otherLedgers.length)];
        let b = otherLedgers[pick(otherLedgers.length)];
        if (b === a) b = otherLedgers[(otherLedgers.indexOf(a) + 1) % otherLedgers.length];
        const amount = 10_000 + pick(3_000_000);
        const split = rand() < 0.4;
        const first = split ? Math.floor(amount / 2) : amount;
        const lines = [{ ledger_id: a, debit: money(amount) }];
        if (split) {
          const c = banks[pick(banks.length)];
          lines.push({ ledger_id: b, credit: money(first) }, { ledger_id: c, credit: money(amount - first) });
        } else lines.push({ ledger_id: b, credit: money(amount) });
        return voucher("journal", date, narration, lines);
      }
      const x = banks[pick(banks.length)];
      let y = banks[pick(banks.length)];
      if (y === x) y = banks[(banks.indexOf(x) + 1) % banks.length];
      const amount = 100_000 + pick(5_000_000);
      return voucher("contra", date, narration, [
        { ledger_id: x, debit: money(amount) },
        { ledger_id: y, credit: money(amount) },
      ]);
    };
    function makeReceipt(date, narration) {
      const customer = customers[skew(customers.length)];
      const base = lastInvoice.get(`sales:${customer.idx}`);
      const amount = base ? Math.max(100, Math.round(base * (0.3 + rand() * 0.7))) : 10_000 + pick(4_000_000);
      const bank = banks[pick(banks.length)];
      return voucher("receipt", date, narration, [
        { ledger_id: bank, debit: money(amount) },
        { ledger_id: customer.id, credit: money(amount) },
      ]);
    }
    function voucher(type, date, narration, lines) {
      return {
        type,
        run: async () => {
          const id = (
            await one("SELECT app.save_voucher_draft(NULL, $1, $2, $3, $4::jsonb, NULL) AS id", [
              type,
              date,
              narration,
              JSON.stringify(lines),
            ])
          ).id;
          await db.query("SELECT app.post_voucher($1)", [id]);
        },
        commit: () => undefined,
      };
    }

    // The progress count is read as the local superuser (policies bypassed). Counting as `app_runtime` would pay the
    // row-level-security cost per row (hundreds of microseconds each, see the baseline report) and make seeding quadratic.
    const counter = await connectScratch("supabase_admin");
    const countLines = async () =>
      (await counter.query("SELECT count(*)::int AS n FROM app.voucher_lines WHERE company_id = $1", [ctx.companyId]))
        .rows[0].n;
    const tBooks = Date.now();
    let lines = await countLines();
    let i = 0;
    let lastLog = Date.now();
    const BATCH = 25;
    let postMs = 0;
    while (lines < o.targetLines) {
      const tBatch = Date.now();
      const specs = [];
      for (let k = 0; k < BATCH; k++) specs.push(make(i++));
      try {
        await inTx(db, ctx, async () => {
          for (const s of specs) await s.run();
        });
        for (const s of specs) {
          s.commit();
          stats.byType[s.type] = (stats.byType[s.type] ?? 0) + 1;
        }
        stats.vouchers += specs.length;
      } catch (error) {
        // A refused voucher (for example a stock rule) must not lose the whole batch: redo it one by one and count the refusals.
        stats.failures += 1;
        for (const s of specs) {
          try {
            await inTx(db, ctx, () => s.run());
            s.commit();
            stats.byType[s.type] = (stats.byType[s.type] ?? 0) + 1;
            stats.vouchers += 1;
          } catch (inner) {
            stats.refused = (stats.refused ?? 0) + 1;
            stats.lastRefusal = String(inner.message).slice(0, 120);
          }
        }
        if (stats.failures > 50)
          throw new Error(`too many failed batches; last: ${stats.lastRefusal ?? error.message}`);
      }
      postMs += Date.now() - tBatch;
      stats.batches += 1;
      lines = await countLines();
      if (Date.now() - lastLog > 15_000) {
        lastLog = Date.now();
        log(
          `${o.label}: ${lines}/${o.targetLines} lines, ${stats.vouchers} vouchers, ${((Date.now() - tBooks) / 1000).toFixed(0)} s`,
        );
      }
    }
    await counter.end();
    stats.secondsBooks = (Date.now() - tBooks) / 1000;
    stats.secondsPosting = postMs / 1000;
    stats.lines = lines;
    stats.seconds = (Date.now() - t0) / 1000;
    return {
      label: o.label,
      companyId: ctx.companyId,
      ownerId: userId,
      companyName,
      valuation: o.valuation ?? "weighted_average",
      targetLines: o.targetLines,
      parties: nParties,
      ledgers: nLedgers,
      items: nItems,
      stats,
      // The busiest customer (index 0 under the skewed pick) and the busiest item, for the "busiest" statements.
      samples: {
        busiestCustomer: customers[0]?.id ?? null,
        busiestSupplier: suppliers[0]?.id ?? null,
        busiestItem: items[0]?.id ?? null,
        salesLedger: byBase.Sales[0],
        bankLedger: byBase.Bank[0],
      },
    };
  } finally {
    await db.end().catch(() => undefined);
  }
}
