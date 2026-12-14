/**
 * The checks of the HOSTED restore drill, run on the restored scratch copy against the MANIFEST only (there is no live
 * database to compare with, unlike the local drill in scripts/db/restore-drill.mjs, whose checks these are adapted from;
 * that script is deliberately left unchanged). Each check records PASS / WARN / FAIL through the reporter.
 *
 * What the manifest can and cannot prove: counts, per-table content digests, the catalog fingerprint (tables, columns,
 * constraints, indexes, triggers, policies, functions, owners, privileges), the migration history and the sequence
 * positions are compared with what was read inside the dump's own snapshot. The accounting and audit invariants are
 * then re-checked on the copy itself with SQL.
 */
import { readdirSync } from "node:fs";
import path from "node:path";
import { ROOT, SCHEMAS, compareCatalog, compareTables, sample } from "../db/backup-lib.mjs";

/** Collects results and prints one line each, in the same style as the local drill. */
export function createReporter(print = console.log) {
  const results = [];
  const record = (status, name, detail = "") => {
    results.push({ status, name, detail });
    print(`${status.padEnd(4)}  ${name}${detail ? ` - ${detail}` : ""}`);
  };
  return {
    results,
    pass: (name, detail) => record("PASS", name, detail),
    fail: (name, detail) => record("FAIL", name, detail),
    warn: (name, detail) => record("WARN", name, detail),
    counts() {
      const c = { PASS: 0, WARN: 0, FAIL: 0 };
      for (const r of results) c[r.status] += 1;
      return c;
    },
  };
}

/** Row counts and content digests equal the manifest, and the table list is the same. */
export function checkTables(manifest, got, rep) {
  const t = compareTables(manifest.tables, got.tables);
  const countTotal = Object.values(manifest.tables).reduce((n, x) => n + x.rows, 0);
  if (t.missing.length + t.extra.length + t.countDiff.length === 0) {
    rep.pass("row counts equal the manifest", `${Object.keys(manifest.tables).length} tables, ${countTotal} rows`);
  } else {
    const parts = [];
    if (t.missing.length) parts.push(`missing tables: ${sample(t.missing)}`);
    if (t.extra.length) parts.push(`unexpected tables: ${sample(t.extra)}`);
    if (t.countDiff.length) parts.push(`counts differ: ${sample(t.countDiff)}`);
    rep.fail("row counts equal the manifest", parts.join("; "));
  }
  if (t.digestDiff.length === 0 && t.countDiff.length === 0 && t.missing.length === 0) {
    rep.pass("row contents equal the manifest", "per-table sha256 digest of every row matches");
  } else {
    rep.fail(
      "row contents equal the manifest",
      t.digestDiff.length ? `content differs: ${sample(t.digestDiff)}` : "see the row-count failure above",
    );
  }
}

const BALANCE = "posted vouchers balance (sum of debits = sum of credits)";

export async function checkVouchers(scratch, rep) {
  try {
    const bal = (
      await scratch.query(`
        SELECT count(*)::text AS lines, count(DISTINCT v.id)::text AS vouchers,
               coalesce(sum(l.debit), 0)::text AS debit, coalesce(sum(l.credit), 0)::text AS credit,
               coalesce(sum(l.debit), 0) = coalesce(sum(l.credit), 0) AS equal
          FROM app.voucher_lines l JOIN app.vouchers v ON v.company_id = l.company_id AND v.id = l.voucher_id
         WHERE v.status = 'posted'`)
    ).rows[0];
    const unbalanced = (
      await scratch.query(`
        SELECT count(*)::text AS n FROM (
          SELECT v.id FROM app.vouchers v LEFT JOIN app.voucher_lines l ON l.company_id = v.company_id AND l.voucher_id = v.id
           WHERE v.status = 'posted' GROUP BY v.id
          HAVING coalesce(sum(l.debit), 0) <> coalesce(sum(l.credit), 0) OR count(l.id) = 0) x`)
    ).rows[0].n;
    const detail = `${bal.vouchers} posted vouchers, ${bal.lines} lines, total debit ${bal.debit} = total credit ${bal.credit}`;
    if (bal.equal && unbalanced === "0") rep.pass(BALANCE, detail);
    else rep.fail(BALANCE, `${detail}; ${unbalanced} unbalanced or line-less posted voucher(s)`);
    if (bal.vouchers === "0")
      rep.warn(BALANCE, "the backup holds no posted vouchers, so this check was trivially true");
  } catch (e) {
    rep.fail(BALANCE, e.message);
  }

  const NUMBERED = "every posted voucher has a number and an existing financial year";
  try {
    const r = (
      await scratch.query(`
        SELECT count(*)::text AS posted,
               count(*) FILTER (WHERE v.number IS NULL OR v.number = '' OR v.fy_id IS NULL
                                   OR NOT EXISTS (SELECT 1 FROM app.financial_years f WHERE f.company_id = v.company_id AND f.id = v.fy_id))::text AS bad
          FROM app.vouchers v WHERE v.status = 'posted'`)
    ).rows[0];
    if (r.bad === "0") rep.pass(NUMBERED, `${r.posted} posted vouchers`);
    else rep.fail(NUMBERED, `${r.bad} of ${r.posted} posted vouchers lack one`);
  } catch (e) {
    rep.fail(NUMBERED, e.message);
  }
}

/** The audit log is complete (rows checked with the counts), its triggers exist, and they still REJECT changes. */
export async function checkAudit(scratch, got, rep) {
  const NAME = "audit log intact and append-only triggers present";
  try {
    const auditRows = got.tables["app.audit_log"]?.rows ?? 0;
    const trg = (
      await scratch.query(`
        SELECT coalesce(bit_or(t.tgtype) FILTER (WHERE t.tgenabled = 'O' AND (t.tgtype & 2) = 2), 0) AS bits, count(*)::text AS n
          FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
         WHERE t.tgrelid = 'app.audit_log'::regclass AND NOT t.tgisinternal
           AND p.proname = 'audit_log_reject_change' AND p.pronamespace = 'app'::regnamespace`)
    ).rows[0];
    const bits = Number(trg.bits);
    const hasRow = (bits & 1) === 1 && (bits & 8) === 8 && (bits & 16) === 16; // BEFORE ROW, DELETE, UPDATE
    const hasTruncate = (bits & 32) === 32;
    const attempt = async (sql) => {
      await scratch.query("BEGIN");
      try {
        await scratch.query(sql);
        return "allowed";
      } catch (e) {
        return String(e.message).includes("kg_audit_append_only")
          ? "rejected"
          : `error: ${String(e.message).slice(0, 80)}`;
      } finally {
        await scratch.query("ROLLBACK");
      }
    };
    const outcomes = {
      update:
        auditRows > 0
          ? await attempt("UPDATE app.audit_log SET source = source WHERE id = (SELECT min(id) FROM app.audit_log)")
          : "no rows",
      delete:
        auditRows > 0
          ? await attempt("DELETE FROM app.audit_log WHERE id = (SELECT min(id) FROM app.audit_log)")
          : "no rows",
      truncate: await attempt("TRUNCATE app.audit_log"),
    };
    const after = (await scratch.query("SELECT count(*)::text AS n FROM app.audit_log")).rows[0].n;
    const detail = `UPDATE ${outcomes.update}, DELETE ${outcomes.delete}, TRUNCATE ${outcomes.truncate}; rows unchanged: ${after === String(auditRows)}`;
    if (
      hasRow &&
      hasTruncate &&
      outcomes.update !== "allowed" &&
      outcomes.delete !== "allowed" &&
      outcomes.truncate === "rejected" &&
      after === String(auditRows) &&
      (auditRows === 0 || (outcomes.update === "rejected" && outcomes.delete === "rejected"))
    ) {
      rep.pass(NAME, `${auditRows} rows, update/delete and truncate triggers enabled; ${detail}`);
    } else {
      rep.fail(NAME, `row trigger: ${hasRow}, truncate trigger: ${hasTruncate}; ${detail}`);
    }
    if (auditRows === 0) rep.warn(NAME, "the audit log is empty, so UPDATE/DELETE could not be exercised");
  } catch (e) {
    rep.fail(NAME, e.message);
  }
}

/** Every table that had row-level security in the source (recorded in the manifest) has it enabled AND forced on the copy. */
export async function checkRls(scratch, manifest, rep) {
  const NAME = "row-level security enabled and forced on every table that had it in the source";
  try {
    const expected = manifest.rls;
    if (!Array.isArray(expected) || expected.length === 0) {
      rep.fail(NAME, "the manifest records no row-level-security tables");
      return;
    }
    const rows = (
      await scratch.query(
        `SELECT n.nspname || '.' || c.relname AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = ANY($1::text[]) AND c.relkind IN ('r', 'p')`,
        [SCHEMAS],
      )
    ).rows;
    const got = new Map(rows.map((r) => [r.name, r]));
    const bad = [];
    for (const e of expected) {
      const g = got.get(e.name);
      if (!g) bad.push(`${e.name} (missing)`);
      else if (!(g.enabled && g.forced)) bad.push(`${e.name} (enabled ${g.enabled}, forced ${g.forced})`);
      else if (!(e.enabled && e.forced))
        bad.push(`${e.name} (the source was enabled ${e.enabled}, forced ${e.forced})`);
    }
    if (bad.length === 0) rep.pass(NAME, `${expected.length} tables`);
    else rep.fail(NAME, sample(bad));
  } catch (e) {
    rep.fail(NAME, e.message);
  }
}

/** The restored migration history equals the manifest; the repository's migration folders are compared for information. */
export function checkMigrations(manifest, got, rep, migrationsDir = path.join(ROOT, "prisma", "migrations")) {
  const NAME = "migration history matches the manifest";
  try {
    const key = (m) => `${m.name}|${m.checksum}|${m.finished}|${m.rolled_back}`;
    const a = manifest.migrations.map(key);
    const b = got.migrations.map(key);
    const unfinished = got.migrations.filter((m) => !m.finished || m.rolled_back).map((m) => m.name);
    const same = a.length === b.length && a.every((x, i) => x === b[i]);
    if (same && got.migrations.length > 0 && unfinished.length === 0) {
      rep.pass(NAME, `${got.migrations.length} migrations, all finished, names and checksums equal the manifest`);
    } else {
      const parts = [];
      if (!same) parts.push("restored history differs from the manifest");
      if (got.migrations.length === 0) parts.push("history is empty");
      if (unfinished.length) parts.push(`unfinished or rolled back: ${sample(unfinished)}`);
      rep.fail(NAME, parts.join("; "));
    }
    const onDisk = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    const inBackup = new Set(got.migrations.map((m) => m.name));
    const notInBackup = onDisk.filter((n) => !inBackup.has(n));
    const notOnDisk = got.migrations.map((m) => m.name).filter((n) => !onDisk.includes(n));
    if (notInBackup.length)
      rep.warn("migration folders not in this backup", `this checkout is newer: ${sample(notInBackup)}`);
    if (notOnDisk.length)
      rep.warn("backup has migrations this checkout does not", `this checkout is older: ${sample(notOnDisk)}`);
  } catch (e) {
    rep.fail(NAME, e.message);
  }
}

/** The whole structure equals the manifest's catalog fingerprint. */
export function checkCatalog(manifest, got, rep) {
  const { problems, equivalent } = compareCatalog(manifest.catalog, got.catalog);
  const items = Object.values(got.catalog).reduce((n, c) => n + c.count, 0);
  if (problems.length === 0) {
    const c = got.catalog;
    rep.pass(
      "structure restored identically",
      `${items} catalog items: ${c.relation?.count ?? 0} relations, ${c.function?.count ?? 0} functions, ${c.trigger?.count ?? 0} triggers, ${c.policy?.count ?? 0} policies, ${c.constraint?.count ?? 0} constraints, ${c.index?.count ?? 0} indexes, owners and grants`,
    );
  } else {
    rep.fail("structure restored identically", problems.join(" | "));
  }
  if (equivalent.length > 0) {
    rep.warn(
      "expressions re-grouped by PostgreSQL on restore",
      `${equivalent.length} item(s) differ only in redundant parentheses (same boolean expression, re-parsed from the dump): ${sample(equivalent, 6)}`,
    );
  }
}

/** The security-definer convention survived: owner app_definer, empty search_path. */
export async function checkDefiner(scratch, rep) {
  const NAME = "SECURITY DEFINER functions keep owner app_definer and an empty search_path";
  try {
    const sd = (
      await scratch.query(`
        SELECT count(*)::text AS n,
               count(*) FILTER (WHERE pg_get_userbyid(p.proowner) <> 'app_definer'
                                   OR NOT coalesce(p.proconfig @> ARRAY['search_path=""'], false))::text AS bad
          FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.prosecdef`)
    ).rows[0];
    if (sd.bad === "0" && sd.n !== "0") rep.pass(NAME, `${sd.n} functions`);
    else rep.fail(NAME, `${sd.bad} of ${sd.n} deviate`);
  } catch (e) {
    rep.fail(NAME, e.message);
  }
}

/** Sequences did not move backwards, and the audit id sequence is past the highest audit id. */
export async function checkSequences(scratch, manifest, got, rep) {
  const NAME = "sequences restored at or beyond the backed-up positions";
  try {
    const behind = Object.entries(manifest.sequences).filter(([name, v]) => {
      const g = got.sequences[name];
      if (g === undefined) return true;
      return v !== null && (g === null || BigInt(g) < BigInt(v));
    });
    const au = (
      await scratch.query(`
        SELECT s.last_value::text AS seq, (SELECT coalesce(max(id), 0)::text FROM app.audit_log) AS max_id
          FROM pg_sequences s WHERE (s.schemaname || '.' || s.sequencename) = pg_get_serial_sequence('app.audit_log', 'id')`)
    ).rows[0];
    const auditOk = au ? au.seq !== null && BigInt(au.seq) >= BigInt(au.max_id) : false;
    if (behind.length === 0 && auditOk) {
      rep.pass(NAME, `audit id sequence ${au.seq} >= highest audit id ${au.max_id}`);
    } else {
      rep.fail(
        NAME,
        behind.length
          ? `behind or missing: ${sample(behind.map(([n]) => n))}`
          : "the audit id sequence is behind the highest audit id (the next insert would collide)",
      );
    }
  } catch (e) {
    rep.fail(NAME, e.message);
  }
}
