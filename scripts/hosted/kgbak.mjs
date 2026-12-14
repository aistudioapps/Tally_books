/**
 * The `.kgbak` file format: an authenticated, chunked, passphrase-encrypted container (no dependency, `node:crypto`).
 *
 * Why a format of our own and not a tool: the owner must be able to decrypt a seven-year-old backup with nothing but
 * the passphrase and this repository, and a multi-gigabyte dump must never be held in memory. Everything here is
 * written for that: streaming in both directions, one small header, no external binary.
 *
 * Layout (all integers big-endian):
 *
 *   header, 44 bytes
 *     0   8  magic "KGBAK\0\r\n"
 *     8   2  format version                    (1)
 *    10   1  cipher                            (1 = AES-256-GCM)
 *    11   1  key derivation                    (1 = scrypt)
 *    12   1  scrypt log2(N)                    (17, so N = 131072)
 *    13   1  scrypt r                          (8)
 *    14   1  scrypt p                          (1)
 *    15   1  log2(chunk size)                  (16, so 64 KiB of plaintext per chunk)
 *    16  16  salt   (random per file)
 *    32  12  nonce  (random per file)
 *   records, one after the other:  length(4) | ciphertext(length) | tag(16)
 *     record 0   the key check: AES-GCM of a fixed sentence. It fails first, and alone, when the passphrase is wrong.
 *     records 1.. the data, `chunk size` bytes each, except the LAST record (1..chunk size bytes, or 0 for an empty file).
 *   The high bit of `length` marks the last record. Nothing may follow it.
 *
 * Security properties:
 *   - key = scrypt(passphrase UTF-8, salt, N=2^17, r=8, p=1) -> 32 bytes (about 128 MiB of memory, a fraction of a second);
 *   - every record is sealed with its own IV = nonce XOR record number, so no IV is ever reused under the file's key
 *     (the key itself is unique per file because the salt is);
 *   - the header, the record number and the record kind (key check, data, last) are authenticated data of every record:
 *     a flipped header bit, a reordered, repeated, dropped or spliced record, or a changed "last" flag fails;
 *   - the last-record flag makes truncation at a record boundary detectable (no "last" record ever arrives), so a file
 *     cut short can never be mistaken for a complete one, and trailing bytes after the last record are refused;
 *   - plaintext of a record is released only after its tag verifies. A consumer that writes plaintext to disk must still
 *     delete its output when the stream ends with an error (earlier records had already verified).
 * Not provided: hiding the file's length (it is visible), or any protection of a weak passphrase: the passphrase rule
 * (at least 16 characters) is enforced by the callers, and scrypt only slows guessing down.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { moveNoOverwrite, removeFile } from "./hosted-lib.mjs";

export const MAGIC = Buffer.from([0x4b, 0x47, 0x42, 0x41, 0x4b, 0x00, 0x0d, 0x0a]); // "KGBAK\0\r\n"
export const FORMAT_VERSION = 1;
export const CIPHER_AES_256_GCM = 1;
export const KDF_SCRYPT = 1;
export const HEADER_LENGTH = 44;
export const TAG_LENGTH = 16;
export const SALT_LENGTH = 16;
export const NONCE_LENGTH = 12;
export const DEFAULT_KDF = Object.freeze({ logN: 17, r: 8, p: 1 });
export const DEFAULT_CHUNK_LOG2 = 16;
const FINAL_FLAG = 0x80000000;
const KEY_CHECK_PLAINTEXT = Buffer.from("Khata Grid backup key check v1", "utf8");
const KIND_KEY_CHECK = 0;
const KIND_DATA = 1;
const KIND_FINAL = 2;

const MESSAGES = {
  not_kgbak: "This is not a Khata Grid encrypted backup (.kgbak) file.",
  unsupported_version: "This backup uses a file format version this tool cannot read.",
  bad_header: "The backup header is damaged or asks for settings this tool does not accept.",
  wrong_passphrase: "Wrong passphrase, or the start of the file was altered.",
  altered: "The backup file is damaged or has been altered (a block failed its integrity check). Do not use it.",
  truncated: "The backup file is incomplete (it ends early). Do not use it.",
  trailing_data: "The backup file has unexpected data after its end. Do not use it.",
};

/** An error with a fixed message: safe to print as it is (it never contains file content or the passphrase). */
export class KgbakError extends Error {
  constructor(code) {
    super(MESSAGES[code]);
    this.name = "KgbakError";
    this.code = code;
  }
}

const scryptAsync = promisify(scrypt);

async function deriveKey(passphrase, salt, { logN, r, p }) {
  const N = 2 ** logN;
  return scryptAsync(Buffer.from(String(passphrase), "utf8"), salt, 32, { N, r, p, maxmem: 256 * N * r });
}

export function buildHeader({ kdf, chunkLog2, salt, nonce }) {
  const header = Buffer.alloc(HEADER_LENGTH);
  MAGIC.copy(header, 0);
  header.writeUInt16BE(FORMAT_VERSION, 8);
  header[10] = CIPHER_AES_256_GCM;
  header[11] = KDF_SCRYPT;
  header[12] = kdf.logN;
  header[13] = kdf.r;
  header[14] = kdf.p;
  header[15] = chunkLog2;
  salt.copy(header, 16);
  nonce.copy(header, 32);
  return header;
}

/** Validate and decode a header. Settings outside sane bounds are refused so a crafted file cannot exhaust memory. */
export function parseHeader(bytes) {
  if (bytes.length < MAGIC.length || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) throw new KgbakError("not_kgbak");
  if (bytes.length < HEADER_LENGTH) throw new KgbakError("truncated");
  if (bytes.readUInt16BE(8) !== FORMAT_VERSION) throw new KgbakError("unsupported_version");
  const kdf = { logN: bytes[12], r: bytes[13], p: bytes[14] };
  const chunkLog2 = bytes[15];
  const ok =
    bytes[10] === CIPHER_AES_256_GCM &&
    bytes[11] === KDF_SCRYPT &&
    kdf.logN >= 10 &&
    kdf.logN <= 20 &&
    kdf.r >= 1 &&
    kdf.r <= 16 &&
    kdf.p >= 1 &&
    kdf.p <= 4 &&
    128 * 2 ** kdf.logN * kdf.r <= 1024 * 1024 * 1024 &&
    chunkLog2 >= 12 &&
    chunkLog2 <= 24;
  if (!ok) throw new KgbakError("bad_header");
  return {
    kdf,
    chunkLog2,
    chunkSize: 2 ** chunkLog2,
    salt: Buffer.from(bytes.subarray(16, 16 + SALT_LENGTH)),
    nonce: Buffer.from(bytes.subarray(32, 32 + NONCE_LENGTH)),
    bytes: Buffer.from(bytes.subarray(0, HEADER_LENGTH)),
  };
}

function recordIv(nonce, counter) {
  const iv = Buffer.from(nonce);
  const n = Buffer.alloc(8);
  n.writeBigUInt64BE(BigInt(counter));
  for (let i = 0; i < 8; i += 1) iv[4 + i] ^= n[i];
  return iv;
}

function recordAad(header, counter, kind) {
  const aad = Buffer.alloc(HEADER_LENGTH + 9);
  header.copy(aad, 0);
  aad.writeBigUInt64BE(BigInt(counter), HEADER_LENGTH);
  aad[HEADER_LENGTH + 8] = kind;
  return aad;
}

function sealRecord(key, header, nonce, counter, kind, plaintext) {
  const cipher = createCipheriv("aes-256-gcm", key, recordIv(nonce, counter), { authTagLength: TAG_LENGTH });
  cipher.setAAD(recordAad(header, counter, kind));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length + (kind === KIND_FINAL ? FINAL_FLAG : 0));
  return Buffer.concat([length, body, cipher.getAuthTag()]);
}

/** Returns the plaintext, or null when the tag does not verify. */
function openRecord(key, header, nonce, counter, kind, body, tag) {
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, recordIv(nonce, counter), { authTagLength: TAG_LENGTH });
    decipher.setAAD(recordAad(header, counter, kind));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    return null;
  }
}

const asBuffer = (piece) => (Buffer.isBuffer(piece) ? piece : Buffer.from(piece));

/**
 * Encrypt a stream of bytes. `source` is any async iterable of Buffers (a child process's stdout, a file stream).
 * Yields the encrypted file piece by piece. `options.kdf`, `chunkLog2`, `salt` and `nonce` exist for tests only;
 * production callers pass none of them.
 */
export async function* encryptStream(source, passphrase, options = {}) {
  const kdf = options.kdf ?? DEFAULT_KDF;
  const chunkLog2 = options.chunkLog2 ?? DEFAULT_CHUNK_LOG2;
  const salt = options.salt ?? randomBytes(SALT_LENGTH);
  const nonce = options.nonce ?? randomBytes(NONCE_LENGTH);
  const header = buildHeader({ kdf, chunkLog2, salt, nonce });
  parseHeader(header); // the writer obeys the same bounds as the reader
  const chunkSize = 2 ** chunkLog2;
  const key = await deriveKey(passphrase, salt, kdf);

  yield header;
  yield sealRecord(key, header, nonce, 0, KIND_KEY_CHECK, KEY_CHECK_PLAINTEXT);

  let counter = 1;
  let pending = Buffer.alloc(0);
  for await (const piece of source) {
    const bytes = asBuffer(piece);
    pending = pending.length === 0 ? bytes : Buffer.concat([pending, bytes]);
    // Keep at least one byte back: the last record must be marked as the last, and only the end of the input tells.
    while (pending.length > chunkSize) {
      yield sealRecord(key, header, nonce, counter, KIND_DATA, pending.subarray(0, chunkSize));
      counter += 1;
      pending = pending.subarray(chunkSize);
    }
  }
  yield sealRecord(key, header, nonce, counter, KIND_FINAL, pending);
}

/** Pull exact byte counts out of an async iterable. */
function byteReader(source) {
  const iterator = source[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);
  let ended = false;
  return {
    async read(count) {
      while (buffer.length < count && !ended) {
        const next = await iterator.next();
        if (next.done) ended = true;
        else buffer = buffer.length === 0 ? asBuffer(next.value) : Buffer.concat([buffer, asBuffer(next.value)]);
      }
      const out = buffer.subarray(0, count);
      buffer = buffer.subarray(count);
      return out;
    },
    async close() {
      await iterator.return?.();
    },
  };
}

/**
 * Decrypt a stream. Yields plaintext Buffers, each only after its record verified. Throws a KgbakError with a fixed
 * message when the file is not a .kgbak file, the passphrase is wrong, a record was altered, the file is truncated or
 * has trailing data.
 */
export async function* decryptStream(source, passphrase) {
  const reader = byteReader(source);
  try {
    const header = parseHeader(await reader.read(HEADER_LENGTH));
    const key = await deriveKey(passphrase, header.salt, header.kdf);

    let counter = 0;
    for (;;) {
      const lengthBytes = await reader.read(4);
      if (lengthBytes.length < 4) throw new KgbakError("truncated"); // ended at or inside a record boundary, no "last" seen
      const field = lengthBytes.readUInt32BE(0);
      const isFinal = field >= FINAL_FLAG;
      const length = isFinal ? field - FINAL_FLAG : field;

      if (counter === 0) {
        if (isFinal || length !== KEY_CHECK_PLAINTEXT.length) throw new KgbakError("wrong_passphrase");
      } else if (length > header.chunkSize || (!isFinal && length !== header.chunkSize)) {
        throw new KgbakError("altered");
      }
      const body = await reader.read(length);
      const tag = await reader.read(TAG_LENGTH);
      if (body.length < length || tag.length < TAG_LENGTH) throw new KgbakError("truncated");

      const kind = counter === 0 ? KIND_KEY_CHECK : isFinal ? KIND_FINAL : KIND_DATA;
      const plain = openRecord(key, header.bytes, header.nonce, counter, kind, body, tag);
      if (plain === null) throw new KgbakError(counter === 0 ? "wrong_passphrase" : "altered");
      if (counter === 0) {
        if (!plain.equals(KEY_CHECK_PLAINTEXT)) throw new KgbakError("wrong_passphrase");
      } else if (plain.length > 0) {
        yield plain;
      }
      if (isFinal) {
        if ((await reader.read(1)).length > 0) throw new KgbakError("trailing_data");
        return;
      }
      counter += 1;
    }
  } finally {
    await reader.close().catch(() => undefined);
  }
}

/** A pass-through step for `pipeline`: calls `onChunk` with every piece that goes by. */
export function tap(onChunk) {
  return async function* tapped(source) {
    for await (const piece of source) {
      onChunk(piece);
      yield piece;
    }
  };
}

/** Decrypt a whole file and hand every plaintext piece to `onPlain`; resolves with the plaintext byte count. */
export async function readEncryptedFile(file, passphrase, onPlain) {
  let bytes = 0;
  await pipeline(
    createReadStream(file, { highWaterMark: 1024 * 1024 }),
    (source) => decryptStream(source, passphrase),
    async (plain) => {
      for await (const piece of plain) {
        bytes += piece.length;
        onPlain(piece);
      }
    },
  );
  return bytes;
}

/**
 * Decrypt `inFile` into `outFile`. Refuses to overwrite. The plaintext is written to `<outFile>.partial` and moved into
 * place only when the whole file verified (and, when `expected` is given, matches the recorded size and SHA-256);
 * on every failure the partial file is removed, so a failed decryption leaves nothing behind.
 */
export async function decryptFile({ inFile, outFile, passphrase, expected }) {
  if (existsSync(outFile)) throw new Error("The output file already exists; refusing to overwrite it.");
  const partial = `${outFile}.partial`;
  if (existsSync(partial))
    throw new Error("A leftover partial output file exists next to the target; remove it first.");
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    await pipeline(
      createReadStream(inFile, { highWaterMark: 1024 * 1024 }),
      (source) => decryptStream(source, passphrase),
      tap((piece) => {
        hash.update(piece);
        bytes += piece.length;
      }),
      createWriteStream(partial, { flags: "wx", mode: 0o600 }),
    );
    const sha256 = hash.digest("hex");
    if (expected && (expected.sizeBytes !== bytes || expected.sha256 !== sha256)) {
      throw new Error("The decrypted dump does not match its manifest (size or SHA-256). Not keeping it.");
    }
    moveNoOverwrite(partial, outFile);
    return { bytes, sha256 };
  } catch (error) {
    await removeFile(partial);
    throw error;
  }
}
