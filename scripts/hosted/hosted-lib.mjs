/**
 * Pure helpers for the HOSTED backup tooling (`pnpm db:backup:hosted`, `pnpm db:backup:decrypt`,
 * `pnpm db:restore-drill:hosted`; docs/runbooks/hosted-backup.md). No database or network access happens here.
 *
 * The one rule that shapes this file: the connection string of the hosted database is a SECRET. It is read from the
 * environment variable KHATA_HOSTED_BACKUP_URL only; it is never taken from argv, never read from a file, and never
 * appears in a log line, an error message, a manifest or a process argument list. Every error these helpers throw is a
 * `UsageError` with a FIXED message that cannot contain any part of the URL (the user, the password, the project).
 * What may be shown is the redacted target: `host:port/database`.
 */
import { linkSync, existsSync, renameSync, unlinkSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

export const URL_ENV = "KHATA_HOSTED_BACKUP_URL";
export const PASSPHRASE_ENV = "KHATA_BACKUP_PASSPHRASE";
export const MIN_PASSPHRASE_LENGTH = 16;
export const MAX_PASSPHRASE_LENGTH = 512;

/**
 * The image whose `pg_dump` takes the dump: the SAME pinned image as the local database (the compose file of the local
 * stack; a test keeps the two identical), so the tool version is known and already on the machine after `pnpm db:up`.
 */
export const PG_IMAGE =
  "supabase/postgres:17.12.0.000@sha256:8630950b489ecc70563300180287a98c192a4a48f5ae00b4febdaeea1abe85de";

export const HOSTED_PREFIX = "khata-grid-hosted-";
export const KGBAK_SUFFIX = ".kgbak";
export const MANIFEST_SUFFIX = ".manifest.json";
export const HOSTED_SCHEMAS = ["app", "app_meta"];

/** An error whose message is fixed text, safe to print as it is. */
export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "host.docker.internal"]);

/**
 * Parse the connection string. Only what the tooling needs is accepted: postgres:// or postgresql://, a user, a
 * password, a host, a database, and `sslmode`. Any other query parameter is refused (a smuggled `options=` could turn
 * the read-only session off). Throws UsageError with fixed text; the input is never echoed.
 * `envName` names the variable in messages; `backupPooler: false` skips the backup-specific port 6543 refusal (the
 * provisioning tool has its own, provision-lib.mjs).
 */
export function parseTargetUrl(raw, { envName = URL_ENV, backupPooler = true } = {}) {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new UsageError(
      `${envName} is not set. See docs/runbooks/${envName === URL_ENV ? "hosted-backup" : "hosted-provision"}.md.`,
    );
  }
  const bad = () =>
    new UsageError(
      `${envName} could not be read as a connection string (postgresql://user:password@host:5432/database). ` +
        "Special characters in the password must be percent-encoded.",
    );
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw bad();
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") throw bad();
  let user;
  let password;
  let database;
  try {
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
    database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  } catch {
    throw bad();
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "" || user === "" || password === "" || database === "" || database.includes("/")) throw bad();
  const port = url.port === "" ? 5432 : Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw bad();

  let sslmode = "require";
  for (const [name, value] of url.searchParams) {
    if (name !== "sslmode") {
      throw new UsageError(
        `${envName} has a query parameter this tool does not accept (only sslmode is allowed). Remove everything after the database name.`,
      );
    }
    sslmode = value;
  }
  if (sslmode === "disable") {
    if (!LOOPBACK_HOSTS.has(host)) {
      throw new UsageError(
        "sslmode=disable is only accepted for a database on this computer. A hosted database needs TLS.",
      );
    }
  } else if (sslmode !== "require") {
    throw new UsageError(
      "Only sslmode=require is supported (the connection is encrypted; the server certificate is not verified). See the runbook.",
    );
  }
  if (backupPooler && host.endsWith("pooler.supabase.com") && port === 6543) {
    throw new UsageError(
      "Port 6543 is the transaction-mode pooler. pg_dump needs the SESSION-mode pooler string (port 5432); see the runbook.",
    );
  }
  return { host, port, database, user, password, sslmode };
}

/** `host:port/database`: no user, no password. IPv6 hosts are bracketed. */
export function redactedTarget(target) {
  const host = target.host.includes(":") ? `[${target.host}]` : target.host;
  return `${host}:${target.port}/${target.database}`;
}

/**
 * The safety latch: the operator must type the host again, so a wrong URL (another project, another environment) cannot
 * be dumped by accident. The value typed is never echoed (a whole URL pasted by mistake would otherwise be printed).
 */
export function checkConfirmHost(target, confirmHost) {
  const typed = typeof confirmHost === "string" ? confirmHost.trim().toLowerCase() : "";
  if (typed === "") {
    throw new UsageError(
      `Add --confirm-host <host> (the host part of the target above) to proceed. Nothing was contacted.`,
    );
  }
  if (typed !== target.host) {
    throw new UsageError("--confirm-host does not match the target host. Refusing; nothing was contacted.");
  }
}

/** Every string that must never reach a screen or a file: the whole URL, the user, the password in its three forms. */
export function secretsOf(target, rawUrl) {
  const out = new Set();
  const add = (value) => {
    if (typeof value === "string" && value.length >= 1) out.add(value);
  };
  add(rawUrl);
  add(typeof rawUrl === "string" ? rawUrl.trim() : undefined);
  if (target) {
    add(target.password);
    add(encodeURIComponent(target.password));
    add(encodeURI(target.password));
    add(target.user);
    add(encodeURIComponent(target.user));
  }
  // Longest first, so the whole URL is replaced before the pieces inside it.
  return [...out].sort((a, b) => b.length - a.length);
}

/** Remove every secret (and anything shaped like a connection string or a password setting) from text before it is shown. */
export function scrub(text, secrets = []) {
  let out = String(text ?? "");
  for (const secret of secrets) out = out.split(secret).join("***");
  out = out.replace(/postgres(?:ql)?:\/\/\S+/gi, "postgresql://***");
  out = out.replace(/(password\s*[=:]\s*)\S+/gi, "$1***");
  return out;
}

/** Keep error text short: a failing tool can echo a data line, so never print a whole stderr. */
export function tail(text, max = 700) {
  const t = String(text ?? "").trim();
  return t.length > max ? `...${t.slice(-max)}` : t;
}

/**
 * The connection settings handed to the container as ENVIRONMENT VARIABLES (libpq reads them; a process argument list
 * is visible to every user of the machine, the environment of a child is not). `containerHost` exists for the local
 * test harness only, where the container must reach the host's published port by another name.
 */
export function buildPgEnv(target, { readOnlySession = true, containerHost } = {}) {
  const env = {
    PGHOST: containerHost ?? target.host,
    PGPORT: String(target.port),
    PGUSER: target.user,
    PGPASSWORD: target.password,
    PGDATABASE: target.database,
    PGSSLMODE: target.sslmode,
    PGCONNECT_TIMEOUT: "30",
    PGAPPNAME: "khata-hosted-backup",
  };
  if (readOnlySession) env.PGOPTIONS = "-c default_transaction_read_only=on";
  return env;
}

/**
 * `docker run` arguments for pg_dump. Only the NAMES of the environment variables appear (`-e PGHOST`): docker takes the
 * values from its own environment. Output goes to stdout (custom format), so the plain dump is never a file.
 */
export function buildPgDumpDockerArgs({
  image = PG_IMAGE,
  containerName,
  envNames,
  snapshot,
  schemas = HOSTED_SCHEMAS,
  extraDockerArgs = [],
}) {
  if (!/^[0-9A-Fa-f-]+$/.test(snapshot ?? "")) throw new Error("unexpected snapshot identifier");
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(containerName ?? "")) throw new Error("bad container name");
  return [
    "run",
    "--rm",
    "--name",
    containerName,
    ...envNames.flatMap((name) => ["-e", name]),
    ...extraDockerArgs,
    "--entrypoint",
    "pg_dump",
    image,
    "--format=custom",
    ...schemas.flatMap((schema) => ["--schema", schema]),
    `--snapshot=${snapshot}`,
    "--lock-wait-timeout=60s",
    "--no-password",
  ];
}

/** The major version of the PostgreSQL in an image reference such as `supabase/postgres:17.12.0.000@sha256:...`. */
export function imageMajor(image = PG_IMAGE) {
  const m = /:(\d+)\./.exec(image);
  return m ? Number(m[1]) : undefined;
}

/** The three places a backup passphrase may come from, in order; the value is never printed. */
export function assertPassphrase(passphrase) {
  if (typeof passphrase !== "string") throw new UsageError("No passphrase was given.");
  const length = [...passphrase].length;
  if (length < MIN_PASSPHRASE_LENGTH) {
    throw new UsageError(`The passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters long.`);
  }
  if (length > MAX_PASSPHRASE_LENGTH)
    throw new UsageError(`The passphrase must be at most ${MAX_PASSPHRASE_LENGTH} characters long.`);
  return passphrase;
}

/**
 * The pure core of a hidden prompt: apply what the keyboard sent to the characters typed so far. Enter finishes,
 * Ctrl-C aborts, Backspace removes one character, escape sequences (arrow keys) and other control keys are ignored.
 */
export function applyKeys(state, text) {
  const chars = [...state.chars];
  let { done, aborted } = state;
  const input = [...text];
  for (let i = 0; i < input.length && !done && !aborted; i += 1) {
    const ch = input[i];
    if (ch === "\r" || ch === "\n") done = true;
    else if (ch === "\u0003") aborted = true;
    else if (ch === "\u007f" || ch === "\b") chars.pop();
    else if (ch === "\u001b") {
      // CSI / SS3: ESC [ ... final byte, or ESC O x; skip the whole sequence.
      if (input[i + 1] === "[" || input[i + 1] === "O") {
        i += 1;
        while (i + 1 < input.length && !/[@-~]/.test(input[i + 1] ?? "")) i += 1;
        i += 1;
      }
    } else if (ch >= " ") chars.push(ch);
  }
  return { chars, done, aborted };
}

/** Read one line from a terminal without echoing it. Needs a TTY on stdin. */
export function readHiddenLine(label, { input = process.stdin, output = process.stderr } = {}) {
  return new Promise((resolve, reject) => {
    if (!input.isTTY || typeof input.setRawMode !== "function") {
      reject(
        new UsageError(
          `Cannot ask for the passphrase without a terminal. Set ${PASSPHRASE_ENV} for this session instead.`,
        ),
      );
      return;
    }
    let state = { chars: [], done: false, aborted: false };
    output.write(label);
    const finish = (error, value) => {
      input.off("data", onData);
      input.setRawMode(false);
      input.pause();
      output.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (data) => {
      state = applyKeys(state, data.toString("utf8"));
      if (state.aborted) finish(new UsageError("Cancelled."));
      else if (state.done) finish(undefined, state.chars.join(""));
    };
    input.setRawMode(true);
    input.resume();
    input.on("data", onData);
  });
}

/**
 * The passphrase: from KHATA_BACKUP_PASSPHRASE when set, otherwise typed on a terminal (hidden; twice when `confirm`).
 * Every route is checked by `assertPassphrase`. `ask` is a seam for tests.
 */
export async function getPassphrase({ confirm = false, env = process.env, ask = readHiddenLine } = {}) {
  const fromEnv = env[PASSPHRASE_ENV];
  if (typeof fromEnv === "string" && fromEnv !== "") return assertPassphrase(fromEnv);
  const first = assertPassphrase(
    await ask(confirm ? "New backup passphrase (hidden): " : "Backup passphrase (hidden): "),
  );
  if (confirm) {
    const second = await ask("Type it again (hidden): ");
    if (second !== first) throw new UsageError("The two entries differ. Nothing was written.");
  }
  return first;
}

export function utcStamp(date = new Date()) {
  return date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z"); // 20261209T101500Z
}

/** The file names of one hosted backup, all derived from one UTC second. */
export function hostedFileNames(date = new Date()) {
  const stamp = utcStamp(date);
  const kgbak = `${HOSTED_PREFIX}${stamp}${KGBAK_SUFFIX}`;
  return { stamp, kgbak, partial: `${kgbak}.partial`, manifest: `${HOSTED_PREFIX}${stamp}${MANIFEST_SUFFIX}` };
}

export const isHostedBackupName = (name) => /^khata-grid-hosted-\d{8}T\d{6}Z\.kgbak$/.test(name);

/** `x.kgbak` -> `x.manifest.json` (same folder). */
export function manifestPathFor(kgbakPath) {
  return kgbakPath.endsWith(KGBAK_SUFFIX)
    ? `${kgbakPath.slice(0, -KGBAK_SUFFIX.length)}${MANIFEST_SUFFIX}`
    : `${kgbakPath}${MANIFEST_SUFFIX}`;
}

/** Move a finished file into place without ever replacing an existing one. */
export function moveNoOverwrite(from, to) {
  let linked = false;
  try {
    linkSync(from, to); // fails with EEXIST rather than replacing
    linked = true;
  } catch (error) {
    if (error?.code === "EEXIST") throw new Error("The target file already exists; refusing to overwrite it.");
    // Some file systems (exFAT on an external drive, for example) have no hard links: fall back to a checked rename.
  }
  if (linked) {
    unlinkSync(from);
    return;
  }
  if (existsSync(to)) throw new Error("The target file already exists; refusing to overwrite it.");
  renameSync(from, to);
}

/** Delete a file if it exists, retrying briefly (Windows keeps a file busy for a moment after a stream is closed). */
export async function removeFile(file) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      unlinkSync(file);
      return;
    } catch (error) {
      if (error?.code === "ENOENT") return;
      if (attempt === 5) throw error;
      await sleep(100 * (attempt + 1));
    }
  }
}
