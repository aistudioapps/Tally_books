/**
 * The hosted backup tooling (docs/runbooks/hosted-backup.md): the pure parts and the command-line refusals. Nothing here
 * contacts a database or a network; the end-to-end proof against the local stack is tests/db/hosted-backup.test.ts.
 *
 * Fake credentials are assembled at run time so this file contains no connection-string-shaped literal.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_CHUNK_LOG2,
  DEFAULT_KDF,
  HEADER_LENGTH,
  KgbakError,
  decryptStream,
  encryptStream,
  parseHeader,
  type KgbakErrorCode,
} from "../../scripts/hosted/kgbak.mjs";
import {
  PG_IMAGE,
  UsageError,
  applyKeys,
  assertPassphrase,
  buildPgDumpDockerArgs,
  buildPgEnv,
  checkConfirmHost,
  getPassphrase,
  hostedFileNames,
  imageMajor,
  isHostedBackupName,
  manifestPathFor,
  moveNoOverwrite,
  parseTargetUrl,
  redactedTarget,
  scrub,
  secretsOf,
} from "../../scripts/hosted/hosted-lib.mjs";

const ROOT = path.resolve(__dirname, "../..");
const FAST = { logN: 10, r: 8, p: 1 }; // scrypt cost is not what these tests are about; the default is asserted once
const PASS = "correct horse battery staple";

const USER = ["postgres", "abcdefghijklmnop"].join(".");
const PW = ["S3cr3t", "P@ss/word", "x9"].join("");
const PW_ENCODED = encodeURIComponent(PW);
const HOST = "aws-0-ap-south-1.pooler.supabase.com";
const makeUrl = (extra = "", host = HOST, port = 5432, pw = PW_ENCODED, user = USER) =>
  ["postgresql://", encodeURIComponent(user), ":", pw, "@", host, ":", String(port), "/postgres", extra].join("");

async function collect(source: AsyncIterable<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const piece of source) parts.push(piece);
  return Buffer.concat(parts);
}
async function* feed(bytes: Buffer, step = 50_000): AsyncGenerator<Buffer> {
  for (let i = 0; i < bytes.length; i += step) yield bytes.subarray(i, i + step);
}
const encrypt = (plain: Buffer, options: Parameters<typeof encryptStream>[2] = { kdf: FAST }, step?: number) =>
  collect(encryptStream(feed(plain, step), PASS, options));
const decrypt = (file: Buffer, pass = PASS) => collect(decryptStream(feed(file, 7_001), pass));
async function failureCode(file: Buffer, pass = PASS): Promise<KgbakErrorCode | "no error"> {
  try {
    await decrypt(file, pass);
    return "no error";
  } catch (error) {
    if (error instanceof KgbakError) return error.code;
    throw error;
  }
}

describe("the .kgbak format: round trips at every chunk boundary", () => {
  const CHUNK = 2 ** DEFAULT_CHUNK_LOG2;
  it.each([0, 1, CHUNK - 1, CHUNK, CHUNK + 1, 2 * CHUNK, 3 * 1024 * 1024 + 17])("size %i bytes", async (size) => {
    const plain = randomBytes(size);
    const file = await encrypt(plain);
    expect((await decrypt(file)).equals(plain)).toBe(true);
    // header (44) + key check record (4 + 30 + 16) + one record of 20 bytes overhead per started chunk (at least one)
    const records = Math.max(1, Math.ceil(size / CHUNK));
    expect(file.length).toBe(HEADER_LENGTH + 50 + records * 20 + size);
  });

  it("also with small chunks and uneven input pieces", async () => {
    for (const size of [0, 4095, 4096, 4097, 8192, 20_000]) {
      const plain = randomBytes(size);
      for (const step of [1, 999, 4096, 100_000]) {
        const file = await collect(encryptStream(feed(plain, step), PASS, { kdf: FAST, chunkLog2: 12 }));
        expect((await decrypt(file)).equals(plain), `${size}/${step}`).toBe(true);
      }
    }
  });

  it("writes the documented header with the DEFAULT parameters (scrypt N=131072 r=8 p=1, 64 KiB chunks, version 1)", async () => {
    const file = await encrypt(Buffer.from("x"), {});
    expect([...file.subarray(0, 8)]).toEqual([0x4b, 0x47, 0x42, 0x41, 0x4b, 0x00, 0x0d, 0x0a]);
    const h = parseHeader(file.subarray(0, HEADER_LENGTH));
    expect(h.kdf).toEqual({ logN: 17, r: 8, p: 1 });
    expect(DEFAULT_KDF).toEqual({ logN: 17, r: 8, p: 1 });
    expect(h.chunkSize).toBe(65_536);
    expect(file.readUInt16BE(8)).toBe(1);
    expect((await decrypt(file)).toString()).toBe("x");
  }, 30_000);

  it("uses a fresh salt and nonce every time: two encryptions of the same bytes differ", async () => {
    const plain = Buffer.from("the same bytes");
    const [a, b] = [await encrypt(plain), await encrypt(plain)];
    expect(a.equals(b)).toBe(false);
    expect(a.subarray(16, 44).equals(b.subarray(16, 44))).toBe(false);
  });

  it("does not hold the whole input in memory: pieces are released as records complete", async () => {
    // 20 MiB through the encryptor must yield many output pieces, not one big one.
    let pieces = 0;
    let largest = 0;
    for await (const out of encryptStream(feed(Buffer.alloc(20 * 1024 * 1024, 7), 1024 * 1024), PASS, { kdf: FAST })) {
      pieces += 1;
      largest = Math.max(largest, out.length);
    }
    expect(pieces).toBeGreaterThan(300);
    expect(largest).toBeLessThanOrEqual(65_536 + 20);
  });
});

describe("the .kgbak format: every kind of damage is detected, with a fixed message", () => {
  const CHUNK = 2 ** DEFAULT_CHUNK_LOG2;
  const SIZE = 2 * CHUNK + 1234; // two full data records and a final one
  const KEY_CHECK_END = HEADER_LENGTH + 50;
  const R1 = KEY_CHECK_END; // first data record starts here
  const R_LEN = CHUNK + 20;
  const R2 = R1 + R_LEN;
  const R3 = R2 + R_LEN; // final record

  let plain: Buffer;
  let file: Buffer;
  beforeEach(async () => {
    plain = randomBytes(SIZE);
    file = await encrypt(plain);
  });
  const flip = (offset: number, mask = 0x01) => {
    const copy = Buffer.from(file);
    copy[offset] = (copy[offset] ?? 0) ^ mask;
    return copy;
  };

  it("a wrong passphrase fails at the key check and says so", async () => {
    expect(await failureCode(file, "this is NOT the passphrase")).toBe("wrong_passphrase");
    expect(new KgbakError("wrong_passphrase").message).toBe("Wrong passphrase, or the start of the file was altered.");
  });

  it("a file that is not a .kgbak, or from another version, is recognised", async () => {
    expect(await failureCode(Buffer.alloc(0))).toBe("not_kgbak");
    expect(await failureCode(Buffer.from("PGDMP this is a plain pg_dump archive, not ours"))).toBe("not_kgbak");
    expect(await failureCode(flip(0))).toBe("not_kgbak");
    const v2 = Buffer.from(file);
    v2.writeUInt16BE(2, 8);
    expect(await failureCode(v2)).toBe("unsupported_version");
    expect(await failureCode(flip(10))).toBe("bad_header"); // cipher id
    expect(await failureCode(flip(11))).toBe("bad_header"); // kdf id
    const huge = Buffer.from(file);
    huge[12] = 31; // an absurd scrypt cost (would exhaust memory): refused before any work
    expect(await failureCode(huge)).toBe("bad_header");
    const bigChunk = Buffer.from(file);
    bigChunk[15] = 40;
    expect(await failureCode(bigChunk)).toBe("bad_header");
  });

  it("a flipped bit anywhere in the header changes the key or the authenticated data: detected", async () => {
    for (const offset of [12, 13, 14, 15, 16, 20, 31, 32, 40, 43]) {
      // logN/r/p flips may make the header invalid (bad_header) or the key wrong: never "no error".
      expect(["bad_header", "wrong_passphrase"], `offset ${offset}`).toContain(await failureCode(flip(offset)));
    }
  });

  it("a flipped bit in the key check record is a wrong-passphrase style failure", async () => {
    for (const offset of [HEADER_LENGTH, HEADER_LENGTH + 3, HEADER_LENGTH + 10, KEY_CHECK_END - 1]) {
      expect(await failureCode(flip(offset)), `offset ${offset}`).toBe("wrong_passphrase");
    }
  });

  it("a flipped bit in any data record (ciphertext, tag, length field, last flag) is detected as alteration", async () => {
    const offsets = [
      R1, // first byte of the length field of record 1 (its high bit is the "last" flag position)
      R1 + 3, // low byte of the length
      R1 + 4, // first ciphertext byte
      R1 + 4 + 1000,
      R1 + R_LEN - 1, // last tag byte
      R2 + 4 + 5,
      R3 + 4 + 5,
      file.length - 1, // last tag byte of the final record
    ];
    for (const offset of offsets)
      expect(["altered", "truncated"], `offset ${offset}`).toContain(await failureCode(flip(offset)));
    // the flags specifically:
    expect(await failureCode(flip(R1, 0x80))).toBe("altered"); // a data record claims to be the last one
    expect(await failureCode(flip(R3, 0x80))).toBe("altered"); // the last record claims to be an ordinary one
  });

  it("truncation is detected everywhere, including exactly at a record boundary", async () => {
    const cuts = [0, 3, 20, HEADER_LENGTH, HEADER_LENGTH + 2, KEY_CHECK_END, R1 + 2, R2, R3, R3 + 6, file.length - 1];
    for (const cut of cuts) {
      const code = await failureCode(file.subarray(0, cut));
      expect(["not_kgbak", "truncated"], `cut at ${cut}`).toContain(code);
      expect(code, `cut at ${cut}`).not.toBe("no error");
    }
    expect(await failureCode(file.subarray(0, R3))).toBe("truncated"); // all complete records, but no "last" one
    expect(await failureCode(file.subarray(0, 20))).toBe("truncated"); // a valid magic, then nothing
  });

  it("data after the end is refused", async () => {
    expect(await failureCode(Buffer.concat([file, Buffer.from([0])]))).toBe("trailing_data");
    expect(await failureCode(Buffer.concat([file, file]))).toBe("trailing_data");
  });

  it("reordering, repeating, dropping or splicing records is detected", async () => {
    const rec = (from: number, to: number) => file.subarray(from, to);
    const head = file.subarray(0, R1);
    const swapped = Buffer.concat([head, rec(R2, R3), rec(R1, R2), rec(R3, file.length)]);
    expect(await failureCode(swapped)).toBe("altered");
    const repeated = Buffer.concat([head, rec(R1, R2), rec(R1, R2), rec(R2, R3), rec(R3, file.length)]);
    expect(await failureCode(repeated)).toBe("altered");
    const dropped = Buffer.concat([head, rec(R1, R2), rec(R3, file.length)]);
    expect(await failureCode(dropped)).toBe("altered");
    // a record from ANOTHER backup (same passphrase, other salt/nonce) spliced in
    const other = await encrypt(randomBytes(SIZE));
    const spliced = Buffer.concat([head, rec(R1, R2), other.subarray(R2, R3), rec(R3, file.length)]);
    expect(await failureCode(spliced)).toBe("altered");
  });

  it("releases no plaintext of a record whose tag fails (earlier verified records may already have been released)", async () => {
    const damaged = flip(R2 + 10);
    const released: Buffer[] = [];
    await expect(
      (async () => {
        for await (const piece of decryptStream(feed(damaged, 4096), PASS)) released.push(piece);
      })(),
    ).rejects.toBeInstanceOf(KgbakError);
    expect(Buffer.concat(released).equals(plain.subarray(0, CHUNK))).toBe(true); // exactly the first, intact record
  });

  it("error messages are fixed text: no file content, no passphrase", async () => {
    for (const code of [
      "not_kgbak",
      "unsupported_version",
      "bad_header",
      "wrong_passphrase",
      "altered",
      "truncated",
      "trailing_data",
    ] as const) {
      const m = new KgbakError(code).message;
      expect(m).not.toContain(PASS);
      expect(m.length).toBeGreaterThan(20);
    }
  });
});

describe("the connection string is a secret", () => {
  it("is parsed (percent-decoded) and shown only as host:port/database", () => {
    const t = parseTargetUrl(makeUrl());
    expect(t).toEqual({ host: HOST, port: 5432, database: "postgres", user: USER, password: PW, sslmode: "require" });
    const shown = redactedTarget(t);
    expect(shown).toBe(`${HOST}:5432/postgres`);
    expect(shown).not.toContain(PW);
    expect(shown).not.toContain("abcdefghijklmnop"); // the project reference lives in the user name
    expect(redactedTarget(parseTargetUrl(makeUrl("?sslmode=disable", "[::1]")))).toBe("[::1]:5432/postgres");
  });

  it.each([
    [undefined, "is not set"],
    ["", "is not set"],
    ["not a url at all", "could not be read"],
    ["mysql://u:p@h/d", "could not be read"],
    ["postgresql://u@h:5432/d", "could not be read"], // no password
    ["postgresql://:p@h:5432/d", "could not be read"], // no user
    ["postgresql://u:p@h:5432/", "could not be read"], // no database
    ["postgresql://u:p@h:99999/d", "could not be read"],
    ["postgresql://u:100%@h:5432/d", "could not be read"], // malformed percent-encoding
  ])("refuses %s with a fixed message", (input, expected) => {
    expect(() => parseTargetUrl(input)).toThrow(UsageError);
    expect(() => parseTargetUrl(input)).toThrow(expected);
  });

  it("never puts any part of the string into an error message", () => {
    const bad = [
      makeUrl("?options=-c%20default_transaction_read_only%3Doff"),
      makeUrl("?sslmode=verify-full"),
      makeUrl("?sslmode=disable"), // remote host with TLS off
      makeUrl("", "aws-0-ap-south-1.pooler.supabase.com", 6543),
      makeUrl("?application_name=x"),
    ];
    for (const url of bad) {
      let message = "";
      try {
        parseTargetUrl(url);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, url.length.toString()).not.toBe("");
      for (const secret of [PW, PW_ENCODED, USER, "abcdefghijklmnop", url]) expect(message).not.toContain(secret);
    }
  });

  it("accepts sslmode=disable only for a database on this computer, and only sslmode as a parameter", () => {
    expect(parseTargetUrl(makeUrl("?sslmode=disable", "127.0.0.1")).sslmode).toBe("disable");
    expect(parseTargetUrl(makeUrl("?sslmode=disable", "host.docker.internal")).sslmode).toBe("disable");
    expect(() => parseTargetUrl(makeUrl("?sslmode=disable"))).toThrow(/only accepted for a database on this computer/);
    expect(() => parseTargetUrl(makeUrl("?options=-c%20x%3Dy"))).toThrow(/only sslmode is allowed/);
  });

  it("refuses the transaction-mode pooler port with a pointer to session mode", () => {
    expect(() => parseTargetUrl(makeUrl("", HOST, 6543))).toThrow(/SESSION-mode pooler/);
    expect(parseTargetUrl(makeUrl("", HOST, 5432)).port).toBe(5432);
  });

  it("scrub removes the URL, the user and the password in every form, and anything connection-string shaped", () => {
    const url = makeUrl();
    const t = parseTargetUrl(url);
    const secrets = secretsOf(t, url);
    const text = [
      `connection to ${url} failed`,
      `FATAL: password authentication failed for user "${USER}"`,
      `bad password ${PW} / ${PW_ENCODED}`,
      "postgres://other:thing@elsewhere/db",
      "password=hunter22hunter22",
    ].join("\n");
    const clean = scrub(text, secrets);
    for (const s of [PW, PW_ENCODED, USER, "abcdefghijklmnop", "hunter22hunter22", "elsewhere"]) {
      expect(clean).not.toContain(s);
    }
    expect(clean).toContain("failed");
  });
});

describe("--confirm-host: the latch that stops a wrong URL being dumped", () => {
  const target = () => parseTargetUrl(makeUrl());
  it("passes only when the typed host equals the target host (case and spaces ignored)", () => {
    expect(() => checkConfirmHost(target(), HOST)).not.toThrow();
    expect(() => checkConfirmHost(target(), `  ${HOST.toUpperCase()} `)).not.toThrow();
  });
  it.each([undefined, "", "   ", "db.other.supabase.co", "127.0.0.1", `${HOST}:5432`, `${HOST}.evil.test`])(
    "refuses %j",
    (typed) => {
      expect(() => checkConfirmHost(target(), typed)).toThrow(UsageError);
    },
  );
  it("never echoes what was typed (a whole URL pasted by mistake must not be printed)", () => {
    const pasted = makeUrl();
    let message = "";
    try {
      checkConfirmHost(target(), pasted);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("does not match");
    expect(message).not.toContain(PW);
    expect(message).not.toContain(pasted);
  });
});

describe("pg_dump runs in a pinned image with the connection in the ENVIRONMENT, never in the arguments", () => {
  const t = parseTargetUrl(makeUrl());
  const env = buildPgEnv(t);
  const args = buildPgDumpDockerArgs({
    containerName: "khata-hosted-dump-1-abc",
    envNames: Object.keys(env),
    snapshot: "00000003-0000002A-1",
  });
  const flat = args.join(" ");

  it("the argument list contains no host, user, password, URL or project reference", () => {
    for (const secret of [PW, PW_ENCODED, USER, "abcdefghijklmnop", HOST, "postgresql://"]) {
      expect(flat, secret).not.toContain(secret);
    }
  });
  it("the values are in the environment of the child process, and `-e NAME` takes them from there", () => {
    expect(env).toMatchObject({
      PGHOST: HOST,
      PGPORT: "5432",
      PGUSER: USER,
      PGPASSWORD: PW,
      PGDATABASE: "postgres",
      PGSSLMODE: "require",
      PGOPTIONS: "-c default_transaction_read_only=on",
    });
    for (const name of Object.keys(env)) expect(args).toContain(name);
    for (const value of Object.values(env)) expect(args).not.toContain(value);
  });
  it("is a read-only, schemas app and app_meta only, custom format, snapshot-consistent dump to stdout", () => {
    expect(args.slice(0, 2)).toEqual(["run", "--rm"]);
    expect(args).toContain("--format=custom");
    expect(args.join(" ")).toContain("--schema app --schema app_meta");
    expect(args).toContain("--snapshot=00000003-0000002A-1");
    expect(args).not.toContain("--file");
    expect(args).not.toContain("--no-owner");
    expect(args).not.toContain("--no-acl");
    expect(args.indexOf("--entrypoint")).toBeLessThan(args.indexOf(PG_IMAGE));
    expect(args[args.indexOf("--entrypoint") + 1]).toBe("pg_dump");
  });
  it("the session is pinned read-only unless the operator explicitly drops the startup option", () => {
    expect(buildPgEnv(t, { readOnlySession: false }).PGOPTIONS).toBeUndefined();
  });
  it("the image is pinned by digest, is PostgreSQL 17, and is the SAME image as the local database", () => {
    expect(PG_IMAGE).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(imageMajor(PG_IMAGE)).toBe(17);
    const compose = readFileSync(path.join(ROOT, "infra", "local", "compose.yaml"), "utf8");
    expect(compose).toContain(`image: ${PG_IMAGE}`);
  });
  it("refuses a snapshot or container name that is not what PostgreSQL / docker produce", () => {
    const base = { envNames: ["PGHOST"], containerName: "ok-name" };
    expect(() => buildPgDumpDockerArgs({ ...base, snapshot: "1; DROP" })).toThrow();
    expect(() => buildPgDumpDockerArgs({ ...base, snapshot: "00000003-0000002A-1", containerName: "a b" })).toThrow();
  });
});

describe("the passphrase", () => {
  it("must be at least 16 characters (code points), at most 512, and a string", () => {
    expect(() => assertPassphrase("a".repeat(15))).toThrow(/at least 16/);
    expect(assertPassphrase("a".repeat(16))).toHaveLength(16);
    expect(() => assertPassphrase("\u{1F512}".repeat(15))).toThrow(/at least 16/);
    expect(() => assertPassphrase("\u{1F512}".repeat(16))).not.toThrow();
    expect(() => assertPassphrase("a".repeat(513))).toThrow(/at most 512/);
    expect(() => assertPassphrase(undefined)).toThrow(UsageError);
    expect(() => assertPassphrase("short")).toThrow(/at least 16/);
  });

  it("an error about it never contains it", () => {
    const tooShort = "S3cretPw!";
    try {
      assertPassphrase(tooShort);
    } catch (error) {
      expect((error as Error).message).not.toContain(tooShort);
    }
  });

  it("comes from KHATA_BACKUP_PASSPHRASE when set, otherwise from a hidden prompt (asked twice when creating)", async () => {
    const never = () => Promise.reject(new Error("must not prompt"));
    expect(await getPassphrase({ env: { KHATA_BACKUP_PASSPHRASE: PASS }, ask: never })).toBe(PASS);
    await expect(getPassphrase({ env: { KHATA_BACKUP_PASSPHRASE: "short" }, ask: never })).rejects.toThrow(
      /at least 16/,
    );

    const labels: string[] = [];
    const seq =
      (...answers: string[]) =>
      (label: string) => {
        labels.push(label);
        return Promise.resolve(answers.shift() ?? "");
      };
    expect(await getPassphrase({ confirm: true, env: {}, ask: seq(PASS, PASS) })).toBe(PASS);
    expect(labels).toHaveLength(2);
    await expect(getPassphrase({ confirm: true, env: {}, ask: seq(PASS, `${PASS}!`) })).rejects.toThrow(/differ/);
    await expect(getPassphrase({ confirm: true, env: {}, ask: seq("short") })).rejects.toThrow(/at least 16/);
    expect(await getPassphrase({ confirm: false, env: { KHATA_BACKUP_PASSPHRASE: "" }, ask: seq(PASS) })).toBe(PASS);
  });

  it("the hidden prompt's key handling: typing, backspace, paste, Enter, Ctrl-C, arrow keys", () => {
    const start = { chars: [] as string[], done: false, aborted: false };
    expect(applyKeys(start, "abc").chars.join("")).toBe("abc");
    expect(applyKeys(start, "abcd\u007f\u007f").chars.join("")).toBe("ab");
    expect(applyKeys(start, "ab\bc").chars.join("")).toBe("ac");
    expect(applyKeys(start, "\u007f\u007f").chars).toEqual([]); // backspace on nothing
    expect(applyKeys(start, "pasted text\r").done).toBe(true);
    expect(applyKeys(start, "pasted text\r").chars.join("")).toBe("pasted text");
    expect(applyKeys(start, "ab\ncd").chars.join("")).toBe("ab"); // nothing after Enter counts
    expect(applyKeys(start, "ab\u0003cd").aborted).toBe(true);
    expect(applyKeys(start, "a\u001b[Ab\u001b[1;5Cc\u001bOPd").chars.join("")).toBe("abcd"); // arrows / function keys ignored
    expect(applyKeys(start, "\u0001\u0002x\t").chars.join("")).toBe("x"); // other control keys ignored
    expect(applyKeys(applyKeys(start, "ab"), "cd\r").chars.join("")).toBe("abcd"); // state carries across data events
    expect(applyKeys(start, "\u{1F512}\u{1F512}").chars).toHaveLength(2);
  });
});

describe("file names", () => {
  it("are derived from one UTC second", () => {
    const n = hostedFileNames(new Date("2026-12-09T10:15:30.123Z"));
    expect(n).toEqual({
      stamp: "20261209T101530Z",
      kgbak: "khata-grid-hosted-20261209T101530Z.kgbak",
      partial: "khata-grid-hosted-20261209T101530Z.kgbak.partial",
      manifest: "khata-grid-hosted-20261209T101530Z.manifest.json",
    });
    expect(isHostedBackupName(n.kgbak)).toBe(true);
    for (const bad of [
      n.partial,
      "khata-grid-app-20261209T101530Z.dump",
      "khata-grid-hosted-2026.kgbak",
      `x${n.kgbak}`,
    ]) {
      expect(isHostedBackupName(bad), bad).toBe(false);
    }
    expect(manifestPathFor(path.join("a", n.kgbak))).toBe(path.join("a", n.manifest));
  });
});

describe("moving a finished file into place never replaces an existing file", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "khata-move-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  it("moves when the target is free, refuses and keeps both when it exists", () => {
    writeFileSync(path.join(dir, "a.partial"), "new");
    moveNoOverwrite(path.join(dir, "a.partial"), path.join(dir, "a"));
    expect(readFileSync(path.join(dir, "a"), "utf8")).toBe("new");
    expect(existsSync(path.join(dir, "a.partial"))).toBe(false);

    writeFileSync(path.join(dir, "b.partial"), "second");
    expect(() => moveNoOverwrite(path.join(dir, "b.partial"), path.join(dir, "a"))).toThrow(/refusing to overwrite/);
    expect(readFileSync(path.join(dir, "a"), "utf8")).toBe("new");
    expect(readFileSync(path.join(dir, "b.partial"), "utf8")).toBe("second");
  });
});

describe("the dump tooling never reads an environment file or the local stack's secrets", () => {
  const files = ["hosted-lib.mjs", "hosted-backup.mjs", "backup-hosted.mjs", "kgbak.mjs", "decrypt.mjs"];
  it.each(files)("scripts/hosted/%s", (name) => {
    const text = readFileSync(path.join(ROOT, "scripts", "hosted", name), "utf8");
    expect(text).not.toMatch(
      /(^|[^.\w])\.env\b|infra\/local|ENV_FILE|loadLocalEnv|localConnection|localUrl|ensureLocalEnv/,
    );
    expect(text).not.toMatch(/shell:\s*true|(^|[^.\w])exec(Sync)?\(/);
    expect(text).not.toMatch(/--password|PGPASSWORD=/);
  });
  it("the local guard in scripts/db/lib.mjs is untouched: it still only knows 127.0.0.1", () => {
    const text = readFileSync(path.join(ROOT, "scripts", "db", "lib.mjs"), "utf8");
    expect(text).toContain('export const DB_HOST = "127.0.0.1";');
    expect(text).toContain("refuses anything else");
  });
});

describe("the command line (no database, no docker: every case here must end before any connection)", () => {
  const SCRIPT = path.join(ROOT, "scripts", "hosted", "backup-hosted.mjs");
  const REMOTE = "203.0.113.9"; // TEST-NET-3: a connection attempt here would hang, which these tests would notice
  const cleanEnv = (extra: Record<string, string>): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
    for (const k of ["KHATA_HOSTED_BACKUP_URL", "KHATA_BACKUP_PASSPHRASE"]) if (!(k in extra)) delete env[k];
    return env;
  };
  const run = (args: string[], extra: Record<string, string>) => {
    const started = Date.now();
    const r = spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: ROOT,
      env: cleanEnv(extra),
      encoding: "utf8",
      timeout: 20_000,
    });
    return { status: r.status, out: `${r.stdout}\n${r.stderr}`, ms: Date.now() - started };
  };
  const url = makeUrl("", REMOTE, 5432);
  const URL_VAR = { KHATA_HOSTED_BACKUP_URL: url };
  const noSecrets = (out: string) => {
    for (const s of [PW, PW_ENCODED, USER, "abcdefghijklmnop", url]) expect(out).not.toContain(s);
  };

  it("without the connection string: refuses and names the variable", () => {
    const r = run(["--confirm-host", REMOTE], {});
    expect(r.status).toBe(1);
    expect(r.out).toContain("KHATA_HOSTED_BACKUP_URL is not set");
  });

  it("without --confirm-host: shows only the redacted target and refuses, before any connection", () => {
    const r = run([], URL_VAR);
    expect(r.status).toBe(1);
    expect(r.out).toContain(`Target: ${REMOTE}:5432/postgres`);
    expect(r.out).toContain("--confirm-host");
    expect(r.ms).toBeLessThan(8_000);
    noSecrets(r.out);
  });

  it("with a WRONG --confirm-host (even a whole pasted URL): refuses, echoes nothing secret", () => {
    for (const typed of ["198.51.100.1", url]) {
      const r = run(["--confirm-host", typed], URL_VAR);
      expect(r.status).toBe(1);
      expect(r.out).toContain("does not match the target host");
      expect(r.ms).toBeLessThan(8_000);
      noSecrets(r.out);
    }
  });

  it("with the right host but a passphrase under 16 characters: refuses before any connection", () => {
    const r = run(["--confirm-host", REMOTE], { ...URL_VAR, KHATA_BACKUP_PASSPHRASE: "tooshort" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("at least 16 characters");
    expect(r.out).not.toContain("tooshort");
    expect(r.ms).toBeLessThan(8_000);
    noSecrets(r.out);
  });

  it("with the right host and no passphrase and no terminal: refuses and says how to supply one", () => {
    const r = run(["--confirm-host", REMOTE], URL_VAR);
    expect(r.status).toBe(1);
    expect(r.out).toContain("KHATA_BACKUP_PASSPHRASE");
    expect(r.ms).toBeLessThan(8_000);
    noSecrets(r.out);
  });

  it("an unknown argument is refused without echoing it (it could be a pasted connection string)", () => {
    const r = run(["--url", url], URL_VAR);
    expect(r.status).toBe(1);
    expect(r.out).toContain("Unknown argument");
    noSecrets(r.out);
  });

  it("a connection string with a smuggled option is refused", () => {
    const r = run(["--confirm-host", REMOTE], {
      KHATA_HOSTED_BACKUP_URL: makeUrl("?options=-c%20default_transaction_read_only%3Doff", REMOTE),
    });
    expect(r.status).toBe(1);
    expect(r.out).toContain("only sslmode is allowed");
    noSecrets(r.out);
  });

  it("--check applies the same latch", () => {
    const r = run(["--check", "--confirm-host", "198.51.100.1"], URL_VAR);
    expect(r.status).toBe(1);
    expect(r.out).toContain("does not match the target host");
    expect(r.ms).toBeLessThan(8_000);
  });
});

describe("pnpm db:backup:decrypt", () => {
  const SCRIPT = path.join(ROOT, "scripts", "hosted", "decrypt.mjs");
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "khata-decrypt-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (inFile: string, outFile: string, pass = PASS) => {
    const env: NodeJS.ProcessEnv = { ...process.env, KHATA_BACKUP_PASSPHRASE: pass };
    const r = spawnSync(process.execPath, [SCRIPT, inFile, outFile], {
      cwd: ROOT,
      env,
      encoding: "utf8",
      timeout: 60_000,
    });
    return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
  };
  const writeBackup = async (plain: Buffer, name = "b.kgbak") => {
    const file = path.join(dir, name);
    writeFileSync(file, await encrypt(plain));
    return file;
  };
  const leftovers = () => readdirSync(dir).filter((f) => f.startsWith("out"));

  it("decrypts to a plain file and refuses to overwrite it", async () => {
    const plain = randomBytes(150_000);
    const file = await writeBackup(plain);
    const out = path.join(dir, "out.dump");
    expect(run(file, out)).toMatchObject({ status: 0 });
    expect(readFileSync(out).equals(plain)).toBe(true);
    const again = run(file, out);
    expect(again.status).toBe(1);
    expect(again.out).toContain("refusing to overwrite");
    expect(readFileSync(out).equals(plain)).toBe(true); // the first output is untouched
  });

  it("a wrong passphrase gives the fixed message and leaves NO output file", async () => {
    const file = await writeBackup(randomBytes(100_000));
    const r = run(file, path.join(dir, "out.dump"), "a different passphrase entirely");
    expect(r.status).toBe(1);
    expect(r.out).toContain("Wrong passphrase, or the start of the file was altered.");
    expect(r.out).not.toContain("a different passphrase entirely");
    expect(leftovers()).toEqual([]);
  });

  it("a flipped bit leaves NO output file, not even a partial one", async () => {
    const file = await writeBackup(randomBytes(300_000));
    const bytes = readFileSync(file);
    bytes[200_000] = (bytes[200_000] ?? 0) ^ 0xff;
    writeFileSync(file, bytes);
    const r = run(file, path.join(dir, "out.dump"));
    expect(r.status).toBe(1);
    expect(r.out).toContain("altered");
    expect(leftovers()).toEqual([]);
  });

  it("a truncated file leaves NO output file", async () => {
    const file = await writeBackup(randomBytes(300_000));
    writeFileSync(file, readFileSync(file).subarray(0, 150_000));
    const r = run(file, path.join(dir, "out.dump"));
    expect(r.status).toBe(1);
    expect(r.out).toContain("incomplete");
    expect(leftovers()).toEqual([]);
  });

  it("checks the file and the decrypted dump against the manifest next to it", async () => {
    const plain = randomBytes(90_000);
    const file = await writeBackup(plain);
    const encrypted = readFileSync(file);
    const manifest = (dumpSha: string, encSha: string) => ({
      encryptedSizeBytes: encrypted.length,
      encryptedSha256: encSha,
      dump: { sizeBytes: plain.length, sha256: dumpSha },
    });
    const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    const manifestFile = path.join(dir, "b.manifest.json");

    writeFileSync(manifestFile, JSON.stringify(manifest(sha(plain), sha(encrypted))));
    expect(run(file, path.join(dir, "out1.dump")).status).toBe(0);

    writeFileSync(manifestFile, JSON.stringify(manifest(sha(plain), "0".repeat(64))));
    const replaced = run(file, path.join(dir, "out2.dump"));
    expect(replaced.status).toBe(1);
    expect(replaced.out).toContain("does not match its manifest");
    expect(existsSync(path.join(dir, "out2.dump"))).toBe(false);

    writeFileSync(manifestFile, JSON.stringify(manifest("1".repeat(64), sha(encrypted))));
    const wrongDump = run(file, path.join(dir, "out3.dump"));
    expect(wrongDump.status).toBe(1);
    expect(wrongDump.out).toContain("does not match its manifest");
    expect(existsSync(path.join(dir, "out3.dump"))).toBe(false);
    expect(existsSync(path.join(dir, "out3.dump.partial"))).toBe(false);
  });

  it("usage errors: missing arguments and a missing input file", () => {
    expect(spawnSync(process.execPath, [SCRIPT], { cwd: ROOT, encoding: "utf8" }).status).toBe(1);
    expect(run(path.join(dir, "nope.kgbak"), path.join(dir, "out.dump")).out).toContain("does not exist");
  });
});
