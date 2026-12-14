#!/usr/bin/env node
/**
 * DEV / TEST ONLY seed (queue item Q7, decision D-023, D-037): two demo companies, three demo users and the six
 * system role templates. Idempotent. It can only ever touch the LOCAL stack (127.0.0.1): the Auth admin API of
 * the local GoTrue and the local Postgres. It has no code path to a hosted environment, and the demo password
 * is random, local-only, and never printed.
 *
 *   Users are created through the REAL Auth service (admin API; the service-role JWT is minted here, from the
 *   local-only secret, for this script ONLY - the application never has or needs one, D-011).
 *   Rows are written as the local superuser `supabase_admin`, which bypasses the FORCE'd row-level security that
 *   deliberately has no policy for owners (SD-03: data seeding is not an application path).
 *
 *   alice  Owner of Sharma Traders (active)
 *   bob    Owner of Patel Hardware (active)  +  Accountant at Sharma Traders (active)
 *   carol  Viewer at Patel Hardware (active)  +  INVITED (not yet active) at Sharma Traders
 *   (so: multi-company switching, an invitation that grants nothing, and a user who cannot see a company)
 */
import { createHmac } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import pg from "pg";
import { AUTH_URL, demoPassword, loadLocalEnv, localConnection } from "./lib.mjs";

export const DEMO_COMPANIES = [
  {
    key: "sharma",
    id: "00000000-0000-4000-8000-00000000a001",
    name: "Sharma Traders",
    legalName: "Sharma Traders Private Limited",
  },
  {
    key: "patel",
    id: "00000000-0000-4000-8000-00000000a002",
    name: "Patel Hardware",
    legalName: "Patel Hardware & Tools LLP",
  },
];

export const DEMO_USERS = [
  { key: "alice", email: "alice@demo.example.test", fullName: "Alice Sharma" },
  { key: "bob", email: "bob@demo.example.test", fullName: "Bob Patel" },
  { key: "carol", email: "carol@demo.example.test", fullName: "Carol Iyer" },
];

export const SYSTEM_ROLES = ["Owner", "Admin", "Accountant", "Data Entry", "Viewer", "Auditor"];

/** user key -> [company key, role name, status] */
export const DEMO_MEMBERSHIPS = [
  ["alice", "sharma", "Owner", "active"],
  ["bob", "patel", "Owner", "active"],
  ["bob", "sharma", "Accountant", "active"],
  ["carol", "patel", "Viewer", "active"],
  ["carol", "sharma", "Viewer", "invited"],
];

/**
 * A service-role JWT for the LOCAL Auth server, signed with the local-only secret from infra/local/.env. `ttlSeconds` is
 * short (120) for the seed's own calls; `pnpm db:dev-env` mints a long-lived one for the app's AUTH_ADMIN_KEY (D-062) so
 * local development needs no hosted key. It is only ever valid for the local stack (the secret is local-only).
 */
export function mintServiceRoleJwt(ttlSeconds = 120, issuer = "khata-local-seed") {
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "HS256", typ: "JWT" });
  const body = b64({ role: "service_role", iss: issuer, iat: now, exp: now + ttlSeconds });
  const secret = loadLocalEnv().GOTRUE_JWT_SECRET;
  return `${head}.${body}.${createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url")}`;
}

function serviceRoleJwt() {
  return mintServiceRoleJwt();
}

/** LOCAL Auth admin API call (service-role JWT minted here, for scripts and test harnesses only; never the app). */
export async function authAdmin(method, route, body) {
  const res = await fetch(`${AUTH_URL}${route}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${serviceRoleJwt()}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

/** Create the user (confirmed e-mail) or, if it exists, set its password to the current demo password. LOCAL only. */
export async function ensureAuthUser(user, password) {
  const created = await authAdmin("POST", "/admin/users", {
    email: user.email,
    password,
    email_confirm: true,
    user_metadata: { full_name: user.fullName },
  });
  if (created.status < 300) return created.json.id;
  const list = await authAdmin("GET", "/admin/users?page=1&per_page=1000");
  const existing = (list.json.users ?? []).find((u) => u.email === user.email);
  if (!existing) throw new Error(`could not create or find Auth user ${user.key} (HTTP ${created.status})`);
  const updated = await authAdmin("PUT", `/admin/users/${existing.id}`, { password, email_confirm: true });
  if (updated.status >= 300) throw new Error(`could not reset the password of Auth user ${user.key}`);
  return existing.id;
}

/** @returns {Promise<{ users: Record<string, string>, companies: Record<string, string> }>} Auth/app ids by key */
export async function seedDemo() {
  const password = demoPassword();
  const userIds = {};
  for (const u of DEMO_USERS) userIds[u.key] = await ensureAuthUser(u, password);

  const db = new pg.Client(localConnection("supabase_admin"));
  await db.connect();
  try {
    await db.query("BEGIN");
    for (const u of DEMO_USERS) {
      await db.query(
        `INSERT INTO app.users (id, email, full_name) VALUES ($1, $2, $3)
         ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, full_name = EXCLUDED.full_name, is_active = true`,
        [userIds[u.key], u.email, u.fullName],
      );
    }
    // The system role templates (with their permissions) are written by a MIGRATION (SD-03, D-040), never by the seed.
    const { rows: present } = await db.query("SELECT name FROM app.roles WHERE company_id IS NULL AND is_system");
    const missing = SYSTEM_ROLES.filter((r) => !present.some((p) => p.name === r));
    if (missing.length > 0) throw new Error(`system roles missing (${missing.join(", ")}): run pnpm db:setup first`);
    for (const c of DEMO_COMPANIES) {
      await db.query(
        `INSERT INTO app.companies (id, name, legal_name, books_begin_date) VALUES ($1, $2, $3, DATE '2026-04-01')
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, legal_name = EXCLUDED.legal_name, is_active = true`,
        [c.id, c.name, c.legalName],
      );
    }
    for (const [userKey, companyKey, roleName, status] of DEMO_MEMBERSHIPS) {
      const company = DEMO_COMPANIES.find((c) => c.key === companyKey);
      await db.query(
        `INSERT INTO app.memberships (company_id, user_id, role_id, status)
         SELECT $1, $2, r.id, $4 FROM app.roles r WHERE r.company_id IS NULL AND r.name = $3
         ON CONFLICT (company_id, user_id) DO UPDATE SET role_id = EXCLUDED.role_id, status = EXCLUDED.status`,
        [company.id, userIds[userKey], roleName, status],
      );
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await db.end();
  }
  return { users: userIds, companies: Object.fromEntries(DEMO_COMPANIES.map((c) => [c.key, c.id])) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  seedDemo()
    .then(() => {
      console.log(
        `Seeded ${DEMO_COMPANIES.length} demo companies, ${DEMO_USERS.length} demo users (${DEMO_USERS.map((u) => u.email).join(", ")}) and ${SYSTEM_ROLES.length} system roles.\n` +
          "The demo password is in infra/local/.env (DEMO_USER_PASSWORD). LOCAL stack only.",
      );
    })
    .catch((error) => {
      console.error(`seed failed: ${error.message}`);
      process.exit(1);
    });
}
