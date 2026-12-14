/**
 * A small ZIP writer (company export, D-063): "stored" entries only (no compression), so the whole format is a local
 * header and the bytes of every file, a central directory and one end record (PKWARE APPNOTE 6.3.x, the parts every
 * extractor reads). File names are UTF-8 (general-purpose flag bit 11). No ZIP64: a bundle larger than 4 GiB, a file
 * larger than 4 GiB or more than 65,535 files is refused with a `RangeError` (the export caps are far below that).
 *
 * Pure: no I/O, no framework, no dependency; unit-tested with a tiny reader written in the test, and checked once by hand
 * with an independent extractor. The output is NOT encrypted: whoever holds the file can read it.
 */

const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const END_RECORD_SIGNATURE = 0x06054b50;
/** "version needed to extract" 2.0 and "version made by" 2.0 on MS-DOS/FAT (host 0): plain files, no attributes. */
const VERSION = 20;
/** Bit 11: the file name is UTF-8. */
const UTF8_FLAG = 0x0800;
const METHOD_STORED = 0;
const MAX_ENTRIES = 0xffff;
const MAX_SIZE = 0xffffffff;
const MAX_NAME_BYTES = 255;

export interface ZipEntry {
  /** A relative path with `/` separators; see `assertZipName`. */
  readonly name: string;
  readonly data: Uint8Array;
}

/* ------------------------------------------------------------------------------------------------------------ */
/* CRC-32 (IEEE 802.3, the polynomial every ZIP tool uses)                                                          */
/* ------------------------------------------------------------------------------------------------------------ */

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** The CRC-32 of `data` as an unsigned 32-bit integer. */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = (CRC_TABLE[(crc ^ (data[i] as number)) & 0xff] as number) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/* ------------------------------------------------------------------------------------------------------------ */
/* DOS date and time                                                                                                */
/* ------------------------------------------------------------------------------------------------------------ */

const IST_OFFSET_MS = 330 * 60_000;

/**
 * The MS-DOS date and time of `at`, as India time (the clock the rest of the export uses). The format cannot hold a year
 * before 1980 or after 2107 (it is clamped to 1980-01-01 00:00:00) and has a two-second resolution.
 */
export function dosDateTime(at: Date): { time: number; date: number } {
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  const year = ist.getUTCFullYear();
  if (Number.isNaN(year) || year < 1980) return { time: 0, date: (1 << 5) | 1 };
  const clamped = Math.min(year, 2107);
  return {
    time: (ist.getUTCHours() << 11) | (ist.getUTCMinutes() << 5) | (ist.getUTCSeconds() >> 1),
    date: ((clamped - 1980) << 9) | ((ist.getUTCMonth() + 1) << 5) | ist.getUTCDate(),
  };
}

/* ------------------------------------------------------------------------------------------------------------ */
/* Names                                                                                                            */
/* ------------------------------------------------------------------------------------------------------------ */

const encoder = new TextEncoder();

/** True when `name` has a control character (U+0000 to U+001F, U+007F) or a backslash. */
function hasControlOrBackslash(name: string): boolean {
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || code === 0x5c) return true;
  }
  return false;
}

/** A name that no extractor can turn into a path outside the target folder: relative, no `..`, no backslash, no control character. */
export function assertZipName(name: string): void {
  if (name === "" || encoder.encode(name).length > MAX_NAME_BYTES) {
    throw new RangeError("A ZIP entry name must be 1 to 255 bytes.");
  }
  if (hasControlOrBackslash(name)) {
    throw new RangeError("A ZIP entry name must not contain control characters or a backslash.");
  }
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) throw new RangeError("A ZIP entry name must be relative.");
  if (name.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new RangeError("A ZIP entry name must not contain empty, '.' or '..' parts.");
  }
}

/* ------------------------------------------------------------------------------------------------------------ */
/* The writer                                                                                                       */
/* ------------------------------------------------------------------------------------------------------------ */

function localHeader(nameBytes: Uint8Array, crc: number, size: number, time: number, date: number): Uint8Array {
  const out = new Uint8Array(30 + nameBytes.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, LOCAL_HEADER_SIGNATURE, true);
  view.setUint16(4, VERSION, true);
  view.setUint16(6, UTF8_FLAG, true);
  view.setUint16(8, METHOD_STORED, true);
  view.setUint16(10, time, true);
  view.setUint16(12, date, true);
  view.setUint32(14, crc, true);
  view.setUint32(18, size, true); // compressed size = size (stored)
  view.setUint32(22, size, true);
  view.setUint16(26, nameBytes.length, true);
  view.setUint16(28, 0, true); // no extra field
  out.set(nameBytes, 30);
  return out;
}

function centralHeader(
  nameBytes: Uint8Array,
  crc: number,
  size: number,
  time: number,
  date: number,
  offset: number,
): Uint8Array {
  const out = new Uint8Array(46 + nameBytes.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, CENTRAL_HEADER_SIGNATURE, true);
  view.setUint16(4, VERSION, true); // version made by (host 0 = MS-DOS)
  view.setUint16(6, VERSION, true); // version needed
  view.setUint16(8, UTF8_FLAG, true);
  view.setUint16(10, METHOD_STORED, true);
  view.setUint16(12, time, true);
  view.setUint16(14, date, true);
  view.setUint32(16, crc, true);
  view.setUint32(20, size, true);
  view.setUint32(24, size, true);
  view.setUint16(28, nameBytes.length, true);
  // 30 extra length, 32 comment length, 34 disk number, 36 internal attributes, 38 external attributes: all zero
  view.setUint32(42, offset, true);
  out.set(nameBytes, 46);
  return out;
}

function endRecord(entries: number, centralSize: number, centralOffset: number): Uint8Array {
  const out = new Uint8Array(22);
  const view = new DataView(out.buffer);
  view.setUint32(0, END_RECORD_SIGNATURE, true);
  view.setUint16(8, entries, true); // entries on this disk
  view.setUint16(10, entries, true); // entries in total
  view.setUint32(12, centralSize, true);
  view.setUint32(16, centralOffset, true);
  return out;
}

/**
 * The archive as an ordered list of byte pieces (headers and the files' own bytes, not copied), so a very large bundle is
 * never duplicated in memory. Concatenated in order they are the `.zip` file; `size` is their total length.
 */
export function buildZipParts(
  entries: readonly ZipEntry[],
  modifiedAt: Date,
): { parts: Uint8Array[]; size: number; entries: number } {
  if (entries.length > MAX_ENTRIES) throw new RangeError("A ZIP file without ZIP64 holds at most 65,535 files.");
  const { time, date } = dosDateTime(modifiedAt);
  const seen = new Set<string>();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    assertZipName(entry.name);
    if (seen.has(entry.name)) throw new RangeError("A ZIP entry name must be unique.");
    seen.add(entry.name);
    if (entry.data.length > MAX_SIZE) throw new RangeError("A file inside a ZIP without ZIP64 is at most 4 GiB.");
    const nameBytes = encoder.encode(entry.name);
    const crc = crc32(entry.data);
    const header = localHeader(nameBytes, crc, entry.data.length, time, date);
    central.push(centralHeader(nameBytes, crc, entry.data.length, time, date, offset));
    parts.push(header, entry.data);
    offset += header.length + entry.data.length;
    if (offset > MAX_SIZE) throw new RangeError("A ZIP file without ZIP64 is at most 4 GiB.");
  }
  const centralSize = central.reduce((sum, c) => sum + c.length, 0);
  if (offset + centralSize + 22 > MAX_SIZE) throw new RangeError("A ZIP file without ZIP64 is at most 4 GiB.");
  parts.push(...central, endRecord(entries.length, centralSize, offset));
  return { parts, size: offset + centralSize + 22, entries: entries.length };
}

/** The whole archive in one buffer (for tests and small bundles; the download route uses the parts). */
export function buildZip(entries: readonly ZipEntry[], modifiedAt: Date): Uint8Array {
  const { parts, size } = buildZipParts(entries, modifiedAt);
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
