/**
 * Puts the rows of one read together as the files of the ZIP (company export, D-063): every CSV as UTF-8 bytes with its row
 * count and SHA-256, then the README and the manifest that list them. Pure apart from the hash (`node:crypto`).
 * The caps are enforced here once more, on what was really built: a file over `MAX_ROWS_PER_FILE` rows or a bundle over
 * `MAX_BUNDLE_BYTES` is refused as a whole (`too_large`), never cut short.
 */
import { createHash } from "node:crypto";
import { toCsv } from "@/lib/csv";
import { buildExportFiles } from "./files";
import { MAX_ROWS_PER_FILE, MAX_BUNDLE_BYTES } from "./limits";
import { buildManifest, buildReadme, type ManifestFile } from "./manifest";
import type { ExportData, ExportMoment } from "./types";
import type { ZipEntry } from "./zip";

export interface Bundle {
  /** README.txt, manifest.json, then the CSV files in the order of `files`. */
  entries: ZipEntry[];
  /** The CSV files (not the README or the manifest), as listed in the manifest. */
  files: ManifestFile[];
  /** Data rows of all CSV files together (headers not counted). */
  totalRows: number;
  /** Bytes of all files inside the ZIP, before the ZIP headers. */
  bundleBytes: number;
}

export type BundleResult = { kind: "ok"; bundle: Bundle } | { kind: "too_large" };

const encoder = new TextEncoder();
const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

export function buildBundle(data: ExportData, moment: ExportMoment): BundleResult {
  const csv: { info: ManifestFile; data: Uint8Array }[] = [];
  let bundleBytes = 0;
  let totalRows = 0;
  for (const file of buildExportFiles(data)) {
    const rows = Math.max(file.rows.length - 1, 0); // the header row is not data
    if (rows > MAX_ROWS_PER_FILE) return { kind: "too_large" };
    const bytes = encoder.encode(toCsv(file.rows));
    bundleBytes += bytes.length;
    if (bundleBytes > MAX_BUNDLE_BYTES) return { kind: "too_large" };
    totalRows += rows;
    csv.push({
      info: { name: file.name, description: file.description, rows, bytes: bytes.length, sha256: sha256(bytes) },
      data: bytes,
    });
  }

  const listed: ManifestFile[] = csv.map((c) => c.info);
  const readme = encoder.encode(buildReadme({ companyName: data.company.name, moment, files: listed }));
  const readmeInfo: ManifestFile = {
    name: "README.txt",
    description: "What this file is, what is and is not in it, and how to check it (plain text).",
    rows: null,
    bytes: readme.length,
    sha256: sha256(readme),
  };
  const manifest = encoder.encode(
    buildManifest({ companyName: data.company.name, moment, files: [readmeInfo, ...listed] }),
  );
  bundleBytes += readme.length + manifest.length;
  if (bundleBytes > MAX_BUNDLE_BYTES) return { kind: "too_large" };

  return {
    kind: "ok",
    bundle: {
      entries: [
        { name: "README.txt", data: readme },
        { name: "manifest.json", data: manifest },
        ...csv.map((c) => ({ name: c.info.name, data: c.data })),
      ],
      files: listed,
      totalRows,
      bundleBytes,
    },
  };
}
