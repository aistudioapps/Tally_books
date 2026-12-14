#!/usr/bin/env node
/**
 * Decrypt a hosted backup to a plain pg_dump file.   pnpm db:backup:decrypt <file.kgbak> <out.dump>
 *
 * For the restore drill and for a real recovery. The passphrase comes from KHATA_BACKUP_PASSPHRASE or a hidden prompt.
 * Refuses to overwrite an existing file. A wrong passphrase, a damaged or altered file and a truncated file each give a
 * fixed message and leave NO output file behind. When the manifest sits next to the .kgbak, the encrypted file's SHA-256
 * and the decrypted dump's size and SHA-256 must equal it, or nothing is kept.
 *
 * THE OUTPUT IS A PLAIN COPY OF THE WHOLE DATABASE. Delete it when you are done with it.
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { decryptFile } from "./kgbak.mjs";
import { UsageError, getPassphrase, manifestPathFor } from "./hosted-lib.mjs";

const USAGE = "Usage: pnpm db:backup:decrypt <file.kgbak> <out.dump>";

async function sha256File(file) {
  const hash = createHash("sha256");
  for await (const piece of createReadStream(file, { highWaterMark: 1024 * 1024 })) hash.update(piece);
  return hash.digest("hex");
}

async function main() {
  const [inFile, outFile, ...rest] = process.argv.slice(2);
  if (!inFile || !outFile || rest.length > 0) throw new UsageError(USAGE);
  if (!existsSync(inFile)) throw new UsageError("The backup file does not exist.");
  if (existsSync(outFile)) throw new UsageError("The output file already exists; refusing to overwrite it.");

  let manifest;
  const manifestPath = manifestPathFor(inFile);
  if (existsSync(manifestPath)) {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const size = statSync(inFile).size;
    if (manifest.encryptedSizeBytes !== size || manifest.encryptedSha256 !== (await sha256File(inFile))) {
      throw new UsageError(
        "The backup file does not match its manifest (it was altered or replaced). Not decrypting it.",
      );
    }
    console.log(`Manifest ${path.basename(manifestPath)}: size and SHA-256 of the encrypted file match.`);
  } else {
    console.log("No manifest next to the file: the decrypted dump cannot be compared with a recorded digest.");
  }

  const passphrase = await getPassphrase({ confirm: false });
  const result = await decryptFile({
    inFile,
    outFile,
    passphrase,
    expected: manifest ? { sizeBytes: manifest.dump.sizeBytes, sha256: manifest.dump.sha256 } : undefined,
  });
  console.log(`Decrypted ${result.bytes} bytes to ${outFile} (sha256 ${result.sha256}).`);
  console.log("This is a plain copy of the whole database. Delete it when you are done.");
}

main().catch((error) => {
  const fixed = error instanceof UsageError || error?.name === "KgbakError";
  console.error(`decrypt failed: ${fixed ? error.message : String(error?.message ?? "unknown error").slice(0, 300)}`);
  process.exit(1);
});
