#!/usr/bin/env node
/**
 * Control the local database stack.   node scripts/db/stack.mjs <up|down|reset|status>
 *   up     generate local secrets if needed, start Postgres + Auth (+ the `mail` profile: the e-mail sign-up Auth server
 *          and the mail sink, D-062), wait until all are healthy
 *   down   stop the containers (data kept)
 *   reset  stop AND delete the database volume (everything is rebuilt from migrations afterwards)
 */
import { spawnSync } from "node:child_process";
import {
  AUTH_SIGNUP_URL,
  AUTH_URL,
  COMPOSE_FILE,
  DB_HOST,
  DB_PORT,
  ENV_FILE,
  LOCAL_DIR,
  MAILSINK_URL,
  ensureLocalEnv,
} from "./lib.mjs";
import net from "node:net";

function compose(args, { allowFail = false } = {}) {
  // `--profile mail` selects the e-mail services too, so `down`, `reset` and `status` see (and remove) them (D-062).
  const r = spawnSync("docker", ["compose", "--env-file", ENV_FILE, "-f", COMPOSE_FILE, "--profile", "mail", ...args], {
    cwd: LOCAL_DIR,
    stdio: "inherit",
  });
  if (r.error) throw new Error(`Could not run docker: ${r.error.message}. Is Docker Desktop installed and running?`);
  if (r.status !== 0 && !allowFail) throw new Error(`docker compose ${args.join(" ")} failed (exit ${r.status}).`);
  return r.status;
}

function tcpOpen(host, port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok) => (s.destroy(), resolve(ok));
    s.setTimeout(timeoutMs, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

async function waitFor(label, probe, seconds = 180) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await probe()) return console.log(`  ${label}: healthy`);
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`${label} did not become healthy within ${seconds}s. See \`docker compose logs\` in infra/local.`);
}

const httpHealthy = (url) => async () => {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
};
const authHealthy = httpHealthy(`${AUTH_URL}/health`);

const cmd = process.argv[2];
if (cmd === "up") {
  if (ensureLocalEnv()) console.log("Generated infra/local/.env (random local-only secrets).");
  compose(["up", "-d", "--wait", "--wait-timeout", "240"]);
  await waitFor("postgres (127.0.0.1:54322)", () => tcpOpen(DB_HOST, DB_PORT));
  await waitFor("auth (127.0.0.1:54321)", authHealthy);
  await waitFor("mail sink (127.0.0.1:8025)", httpHealthy(`${MAILSINK_URL}/health`));
  await waitFor("auth with e-mail sign-up (127.0.0.1:54323)", httpHealthy(`${AUTH_SIGNUP_URL}/health`));
} else if (cmd === "down") {
  compose(["down"]);
} else if (cmd === "reset") {
  ensureLocalEnv();
  compose(["down", "--volumes", "--remove-orphans"], { allowFail: true });
  console.log("Local database volume deleted. Run `pnpm db:up && pnpm db:setup` to rebuild.");
} else if (cmd === "status") {
  ensureLocalEnv();
  compose(["ps"], { allowFail: true });
} else {
  console.error("usage: node scripts/db/stack.mjs <up|down|reset|status>");
  process.exit(2);
}
