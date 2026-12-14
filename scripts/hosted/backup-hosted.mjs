#!/usr/bin/env node
/**
 * Encrypted logical dump of the HOSTED database, taken from the owner's own computer.   pnpm db:backup:hosted
 *
 *   pnpm db:backup:hosted --confirm-host <host>                       take the backup
 *   pnpm db:backup:hosted --confirm-host <host> --check               read-only rehearsal: can this connection take it?
 *   pnpm db:backup:hosted --confirm-host <host> --no-startup-options  do not pin the session read-only with PGOPTIONS
 *                                                                     (only if the pooler rejects it; see the runbook)
 *
 * The connection string comes from the environment variable KHATA_HOSTED_BACKUP_URL ONLY (never an argument, never a
 * file). The passphrase comes from KHATA_BACKUP_PASSPHRASE or a hidden prompt. See docs/runbooks/hosted-backup.md.
 * This is the only script in the repository that may connect to a non-local database; scripts/db/* still refuse
 * anything but 127.0.0.1.
 */
import { runHostedBackup, runHostedCheck } from "./hosted-backup.mjs";
import {
  URL_ENV,
  UsageError,
  checkConfirmHost,
  getPassphrase,
  parseTargetUrl,
  redactedTarget,
  scrub,
  secretsOf,
} from "./hosted-lib.mjs";

const USAGE = `Usage: pnpm db:backup:hosted --confirm-host <host> [--check] [--no-startup-options]
  The connection string is read from the environment variable ${URL_ENV}.`;

/** Never echo an argument value: it could be a pasted connection string. */
function parseArgs(argv) {
  const out = { confirmHost: undefined, check: false, readOnlySession: true, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--confirm-host") {
      out.confirmHost = argv[i + 1];
      i += 1;
    } else if (arg === "--check") out.check = true;
    else if (arg === "--no-startup-options") out.readOnlySession = false;
    else if (arg === "--help" || arg === "-h") out.help = true;
    else throw new UsageError(`Unknown argument. ${USAGE}`);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }
  const url = process.env[URL_ENV];
  const abort = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.once(sig, () => {
      abort.abort(); // stops the dump container and removes the partial file
      setTimeout(() => process.exit(130), 5000).unref(); // whatever is not abortable still ends
    });
  }

  if (args.check) {
    const result = await runHostedCheck({ url, confirmHost: args.confirmHost });
    if (!result.ok) process.exitCode = 1;
    return;
  }

  // Parse, show the target and check the latch BEFORE asking for a passphrase or touching any connection.
  const target = parseTargetUrl(url);
  console.log(`Target: ${redactedTarget(target)}`);
  checkConfirmHost(target, args.confirmHost);
  const passphrase = await getPassphrase({ confirm: true });
  await runHostedBackup({
    url,
    confirmHost: args.confirmHost,
    passphrase,
    readOnlySession: args.readOnlySession,
    signal: abort.signal,
    log: (line) => {
      // runHostedBackup prints the target line itself; the CLI has just printed it.
      if (!line.startsWith("Target: ")) console.log(line);
    },
  });
}

main().catch((error) => {
  let secrets = [];
  try {
    secrets = secretsOf(parseTargetUrl(process.env[URL_ENV]), process.env[URL_ENV]);
  } catch {
    secrets = [];
  }
  const message =
    error instanceof UsageError || error?.name === "KgbakError" ? error.message : scrub(error?.message, secrets);
  console.error(`hosted backup failed: ${message}`);
  process.exit(1);
});
