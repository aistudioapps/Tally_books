#!/usr/bin/env node
/**
 * Provision the HOSTED database from the owner's own computer.   pnpm db:provision:hosted <mode> --confirm-host <host>
 *
 *   --check    strictly read-only report (PASS / WARN / FAIL)
 *   --apply    create roles and schemas, apply the migrations, set the identity mode (CHANGES the project)
 *   --verify   read-only proof that the project matches this repository
 *
 * Inputs come from environment variables ONLY (never arguments, never a file): KHATA_HOSTED_ADMIN_URL,
 * KHATA_HOSTED_OWNER_PASSWORD, KHATA_HOSTED_RUNTIME_PASSWORD, and for --identity verified_hs256 KHATA_HOSTED_JWT_SECRET.
 * See docs/runbooks/hosted-provision.md. This is the second script that may reach a non-local database (the first is
 * scripts/hosted/backup-hosted.mjs); scripts/db/* still refuse anything but 127.0.0.1.
 */
import { createInterface } from "node:readline";
import { scrub, secretsOf } from "./hosted-lib.mjs";
import {
  ADMIN_URL_ENV,
  JWT_SECRET_ENV,
  OWNER_PASSWORD_ENV,
  RUNTIME_PASSWORD_ENV,
  USAGE,
  UsageError,
  extraSecrets,
  parseAdminUrl,
  parseProvisionArgs,
} from "./provision-lib.mjs";
import { ProvisionFailure, runApply, runCheck, runVerify } from "./provision.mjs";

/** The second latch at a terminal: the owner types the host name. Returns undefined when no terminal is attached. */
function terminalAsker() {
  if (!process.stdin.isTTY) return undefined;
  return (host) =>
    new Promise((resolve) => {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      rl.question(`This will CHANGE the project. Type the host name (${host}) to continue: `, (answer) => {
        rl.close();
        resolve(answer);
      });
    });
}

async function main() {
  const args = parseProvisionArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }
  const env = process.env;
  const common = {
    url: env[ADMIN_URL_ENV],
    confirmHost: args.confirmHost,
    caFile: args.caFile,
    ownerPassword: env[OWNER_PASSWORD_ENV],
    runtimePassword: env[RUNTIME_PASSWORD_ENV],
  };
  let result;
  if (args.mode === "check") result = await runCheck(common);
  else if (args.mode === "verify") result = await runVerify(common);
  else {
    result = await runApply({
      ...common,
      yesConfirm: args.yesConfirm,
      askConfirm: terminalAsker(),
      identity: args.identity,
      jwtSecret: env[JWT_SECRET_ENV],
    });
  }
  if (result && result.ok === false) process.exitCode = 1;
}

main().catch((error) => {
  if (error instanceof ProvisionFailure) {
    process.exit(1); // the reason was already printed
  }
  let secrets = [];
  try {
    secrets = [
      ...secretsOf(parseAdminUrl(process.env[ADMIN_URL_ENV]), process.env[ADMIN_URL_ENV]),
      ...extraSecrets({
        ownerPassword: process.env[OWNER_PASSWORD_ENV],
        runtimePassword: process.env[RUNTIME_PASSWORD_ENV],
        jwtSecret: process.env[JWT_SECRET_ENV],
      }),
    ];
  } catch {
    secrets = extraSecrets({
      ownerPassword: process.env[OWNER_PASSWORD_ENV],
      runtimePassword: process.env[RUNTIME_PASSWORD_ENV],
      jwtSecret: process.env[JWT_SECRET_ENV],
    });
  }
  const message = error instanceof UsageError ? error.message : scrub(error?.message, secrets);
  console.error(`provision failed: ${message}`);
  process.exit(error instanceof UsageError ? 2 : 1);
});
