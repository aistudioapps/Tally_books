import { describe, expect, it } from "vitest";
import { assertZipName, buildZip, buildZipParts, crc32, dosDateTime, type ZipEntry } from "./zip";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (data: Uint8Array): string => new TextDecoder().decode(data);

interface ReadEntry {
  name: string;
  data: Uint8Array;
  crc: number;
  flags: number;
  method: number;
  time: number;
  date: number;
}

/**
 * A tiny independent reader, written from the format description (not from the writer): finds the end record at the end of
 * the file, walks the central directory, and for every entry follows its offset to the local header and the data, checking
 * that the two headers agree and that the stored CRC-32 matches the bytes.
 */
function readZip(zip: Uint8Array): ReadEntry[] {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  expect(view.getUint32(zip.length - 22, true)).toBe(0x06054b50); // end record, no comment
  const total = view.getUint16(zip.length - 22 + 10, true);
  const centralSize = view.getUint32(zip.length - 22 + 12, true);
  const centralOffset = view.getUint32(zip.length - 22 + 16, true);
  expect(centralOffset + centralSize + 22).toBe(zip.length);
  const out: ReadEntry[] = [];
  let at = centralOffset;
  for (let i = 0; i < total; i++) {
    expect(view.getUint32(at, true)).toBe(0x02014b50);
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const time = view.getUint16(at + 12, true);
    const date = view.getUint16(at + 14, true);
    const crc = view.getUint32(at + 16, true);
    const compressed = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const offset = view.getUint32(at + 42, true);
    const name = text(zip.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + extraLength + commentLength;

    expect(view.getUint32(offset, true)).toBe(0x04034b50);
    expect(view.getUint16(offset + 6, true)).toBe(flags);
    expect(view.getUint32(offset + 14, true)).toBe(crc);
    expect(view.getUint32(offset + 18, true)).toBe(compressed);
    expect(view.getUint32(offset + 22, true)).toBe(size);
    const localNameLength = view.getUint16(offset + 26, true);
    const localExtra = view.getUint16(offset + 28, true);
    expect(text(zip.subarray(offset + 30, offset + 30 + localNameLength))).toBe(name);
    const start = offset + 30 + localNameLength + localExtra;
    const data = zip.subarray(start, start + size);
    expect(compressed).toBe(size); // stored
    expect(crc32(data)).toBe(crc);
    out.push({ name, data, crc, flags, method, time, date });
  }
  expect(at).toBe(centralOffset + centralSize);
  return out;
}

describe("crc32", () => {
  it("matches the published check values", () => {
    expect(crc32(bytes(""))).toBe(0x00000000);
    expect(crc32(bytes("123456789"))).toBe(0xcbf43926); // the standard CRC-32 check value
    expect(crc32(bytes("a"))).toBe(0xe8b7be43);
    expect(crc32(bytes("abc"))).toBe(0x352441c2);
    expect(crc32(bytes("The quick brown fox jumps over the lazy dog"))).toBe(0x414fa339);
    expect(crc32(new Uint8Array(32))).toBe(0x190a55ad); // 32 zero bytes
    expect(crc32(new Uint8Array(32).fill(0xff))).toBe(0xff6cab0b); // 32 bytes of 0xFF
  });

  it("always returns an unsigned 32-bit integer", () => {
    for (const value of [crc32(bytes("x")), crc32(bytes("\u00ff\u00fe")), crc32(new Uint8Array(1000).fill(200))]) {
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(0xffffffff);
    }
  });
});

describe("dosDateTime", () => {
  it("encodes India time with two-second resolution", () => {
    // 2026-12-09T09:02:07Z is 14:32:07 IST on 9 December 2026
    const { time, date } = dosDateTime(new Date("2026-12-09T09:02:07Z"));
    expect(time).toBe((14 << 11) | (32 << 5) | 3);
    expect(date).toBe(((2026 - 1980) << 9) | (12 << 5) | 9);
  });

  it("uses the India date when it differs from the UTC date", () => {
    const { date } = dosDateTime(new Date("2026-12-31T20:00:00Z")); // 1 January 2027 01:30 IST
    expect(date).toBe(((2027 - 1980) << 9) | (1 << 5) | 1);
  });

  it("clamps what the format cannot hold", () => {
    expect(dosDateTime(new Date("1970-01-01T00:00:00Z"))).toEqual({ time: 0, date: (1 << 5) | 1 });
    expect(dosDateTime(new Date("2200-01-01T00:00:00Z")).date >> 9).toBe(2107 - 1980);
    expect(dosDateTime(new Date(Number.NaN))).toEqual({ time: 0, date: (1 << 5) | 1 });
  });
});

describe("buildZip", () => {
  const when = new Date("2026-12-09T09:02:07Z");

  it("has the exact byte layout of a stored archive (one small file)", () => {
    const zip = buildZip([{ name: "a.txt", data: bytes("hi") }], when);
    const view = new DataView(zip.buffer);
    // local header (30 + 5), data (2), central header (46 + 5), end record (22)
    expect(zip.length).toBe(35 + 2 + 51 + 22);
    expect(Array.from(zip.subarray(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]); // "PK\3\4"
    expect(view.getUint16(4, true)).toBe(20); // version needed
    expect(view.getUint16(6, true)).toBe(0x0800); // UTF-8 names
    expect(view.getUint16(8, true)).toBe(0); // stored
    expect(view.getUint32(14, true)).toBe(crc32(bytes("hi")));
    expect(view.getUint32(18, true)).toBe(2);
    expect(view.getUint32(22, true)).toBe(2);
    expect(view.getUint16(26, true)).toBe(5);
    expect(view.getUint16(28, true)).toBe(0);
    expect(text(zip.subarray(30, 35))).toBe("a.txt");
    expect(text(zip.subarray(35, 37))).toBe("hi");
    expect(Array.from(zip.subarray(37, 41))).toEqual([0x50, 0x4b, 0x01, 0x02]); // "PK\1\2"
    expect(view.getUint32(37 + 42, true)).toBe(0); // offset of the local header
    expect(Array.from(zip.subarray(zip.length - 22, zip.length - 18))).toEqual([0x50, 0x4b, 0x05, 0x06]); // "PK\5\6"
    expect(view.getUint16(zip.length - 22 + 8, true)).toBe(1);
    expect(view.getUint16(zip.length - 22 + 10, true)).toBe(1);
    expect(view.getUint32(zip.length - 22 + 12, true)).toBe(51);
    expect(view.getUint32(zip.length - 22 + 16, true)).toBe(37);
    expect(view.getUint16(zip.length - 22 + 20, true)).toBe(0); // no archive comment
  });

  it("round-trips several files, in order, byte for byte (empty file and non-ASCII name included)", () => {
    const big = new Uint8Array(70_000);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) & 0xff;
    const entries: ZipEntry[] = [
      { name: "manifest.json", data: bytes('{"a":1}\n') },
      { name: "empty.csv", data: new Uint8Array(0) },
      { name: "ledgers.csv", data: bytes("\ufeffName,Amount\r\nRent \u20b9,1200.50\r\n") },
      { name: "p\u00e4rties \u0928\u093e\u092e.csv", data: bytes("x") },
      { name: "big.bin", data: big },
    ];
    const read = readZip(buildZip(entries, when));
    expect(read.map((r) => r.name)).toEqual(entries.map((e) => e.name));
    read.forEach((r, i) => {
      expect(Array.from(r.data)).toEqual(Array.from(entries[i]!.data));
      expect(r.flags).toBe(0x0800);
      expect(r.method).toBe(0);
      expect(r.time).toBe(dosDateTime(when).time);
      expect(r.date).toBe(dosDateTime(when).date);
    });
  });

  it("an archive with no files is just the end record", () => {
    const zip = buildZip([], when);
    expect(zip.length).toBe(22);
    expect(readZip(zip)).toEqual([]);
  });

  it("the parts are the same bytes as the single buffer and do not copy the files", () => {
    const data = bytes("same bytes");
    const { parts, size, entries } = buildZipParts([{ name: "f.txt", data }], when);
    expect(entries).toBe(1);
    expect(parts).toContain(data); // the file's own array, not a copy
    expect(parts.reduce((sum, p) => sum + p.length, 0)).toBe(size);
    expect(size).toBe(buildZip([{ name: "f.txt", data }], when).length);
  });

  it("refuses unsafe, empty, over-long and duplicate names", () => {
    for (const name of [
      "",
      "/etc/passwd",
      "../x.csv",
      "a/../b",
      "a//b",
      "./a",
      "C:\\x",
      "C:x",
      "a\\b",
      "a\u0000b",
      "a\nb",
      "x".repeat(256),
    ]) {
      expect(() => assertZipName(name), name).toThrow(RangeError);
    }
    for (const name of ["a.csv", "trial_balance_2026-27.csv", "folder/a.csv", "n\u00e4me.csv", "x".repeat(255)]) {
      expect(() => assertZipName(name), name).not.toThrow();
    }
    expect(() => buildZip([{ name: "../x", data: bytes("x") }], when)).toThrow(RangeError);
    expect(() =>
      buildZip(
        [
          { name: "a.csv", data: bytes("1") },
          { name: "a.csv", data: bytes("2") },
        ],
        when,
      ),
    ).toThrow(RangeError);
  });

  it("refuses more files than a ZIP without ZIP64 can list", () => {
    const empty = new Uint8Array(0);
    const many = Array.from({ length: 65_536 }, (_, i) => ({ name: `f${i}.csv`, data: empty }));
    expect(() => buildZip(many, when)).toThrow(RangeError);
  });
});
