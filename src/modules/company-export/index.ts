import "server-only";
import type { VerifiedUser } from "@/lib/auth/verified-user.server";
import type { Permission } from "@/lib/permissions";
import { readInCompany } from "@/lib/tenant.server";
import { formatIst } from "@/modules/audit";
import { buildBundle } from "./bundle";
import { personName } from "./files";
import { beginExport } from "./guard";
import { EXPORT_SCOPE, exportFileName } from "./limits";
import { readCompanyData, readExportPage } from "./read";
import { buildZipParts } from "./zip";

/**
 * The whole-company export, a copy of the books for safekeeping (workstream G, D-061, D-063). It is NOT a backup the
 * application can restore, it has not been verified by a Chartered Accountant, and it makes no statement of legal compliance.
 *
 * WHO. The permission that opens it is `audit.view` (held by the Owner, the Admin and the Auditor): the person who may read
 * the whole audit trail may take a copy of the books, and nobody else in the company's roles does. Because row-level security
 * lets a person read each table only with that table's own permission, the export ALSO requires the permissions that unlock
 * every table it copies (`accounts.view`, `vouchers.view`, `fy.view`, `members.view`); a custom role that lacks one would
 * otherwise get a copy with whole files silently empty. A missing company, a non-member, a missing permission and a missing
 * read permission are all the same `null`, which the page and the download turn into the same 404.
 *
 * `companyIdHint` is only a SELECTION HINT (TIR-070): `readInCompany` verifies an active membership in the database before
 * anything runs, every query is the verified person's own and carries the verified company, and nothing here writes except
 * the one application event the download records (`audit.exported`, filter summary and counts only, never any data).
 */
export {
  MAX_ROWS_PER_FILE,
  MAX_BUNDLE_BYTES,
  EXPORT_SCOPE,
  SAFE_ZIP_NAME,
  exportFileName,
  slugify,
  trialBalanceFileName,
} from "./limits";
export { NOT_INCLUDED, SAFEKEEPING_SENTENCE } from "./manifest";

/** The permissions that unlock every table the export copies, besides the gate `audit.view`. */
export const EXPORT_READ_PERMISSIONS: readonly Permission[] = [
  "accounts.view",
  "vouchers.view",
  "fy.view",
  "members.view",
];

export interface ExportPage {
  companyName: string;
  /** Years the records are kept from the audit report date (at least 7). */
  retentionYears: number;
  /** The last download of the copy, in India time, or `null` when there was none. */
  last: { display: string; by: string } | null;
}

/** What the export page shows; `null` = not found / not allowed (SD-12). */
export async function getExportPage(user: VerifiedUser, companyIdHint: string): Promise<ExportPage | null> {
  return readInCompany(user, companyIdHint, "audit.view", async ({ tx, permissions }) => {
    if (!EXPORT_READ_PERMISSIONS.every((p) => permissions.has(p))) return null;
    const read = await readExportPage(tx);
    const when = read.last ? formatIst(read.last.atUtc) : null;
    return {
      companyName: read.companyName,
      retentionYears: read.retentionYears,
      last: read.last && when ? { display: when.display, by: personName(read.last.actor) } : null,
    };
  });
}

export type ExportOutcome =
  | {
      kind: "ready";
      companyId: string;
      fileName: string;
      /** The ZIP as byte pieces in order (not concatenated, to avoid a second copy of a large bundle). */
      parts: Uint8Array[];
      size: number;
      files: number;
    }
  /** A file is over the row cap or the bundle over the size cap; nothing was recorded. */
  | { kind: "too_large"; companyId: string }
  /** This person already has an export running in this server process. */
  | { kind: "busy" };

/**
 * Builds the copy for the verified person (needs `audit.view` and the read permissions above) and records the download as
 * the application event `audit.exported` with the scope "company data export" and the file and row counts.
 *
 * THREE STEPS, in this order, each for its own reason (workstream M, D-072):
 *  1. READ, in one company transaction opened `REPEATABLE READ, READ ONLY` (`{ snapshot: true }`): every file comes from the one
 *     moment the transaction began, nothing can be written by mistake, and the transaction holds a connection only while the
 *     database is being read;
 *  2. BUILD the CSV files, the manifest and the ZIP from what was read, in memory, outside any transaction (hashing and
 *     assembling 30 MB is CPU work that must not run against the transaction's time limit);
 *  3. RECORD the download in a second, short company transaction that verifies the person's membership and permission again.
 * The event is written only after the file exists, and the file is returned only after the event was written: a refused or failed
 * export (a database error, a time-limit error, a cap) records nothing, and an export is never delivered unrecorded. The file
 * does not contain its own event (the snapshot is older than it). Returns `null` for "not found / not allowed". Anything
 * unexpected is thrown for the caller to turn into a fixed message.
 */
export async function exportCompany(user: VerifiedUser, companyIdHint: string): Promise<ExportOutcome | null> {
  const release = beginExport(user.id);
  if (!release) return { kind: "busy" };
  try {
    const read = await readInCompany(
      user,
      companyIdHint,
      "audit.view",
      async ({ tx, companyId, permissions }) => {
        if (!EXPORT_READ_PERMISSIONS.every((p) => permissions.has(p))) return null;
        return { companyId, outcome: await readCompanyData(tx) };
      },
      { snapshot: true },
    );
    if (read === null) return null;
    const { companyId, outcome } = read;
    if (outcome.kind === "too_large") return { kind: "too_large", companyId };

    const built = buildBundle(outcome.data, outcome.moment);
    if (built.kind === "too_large") return { kind: "too_large", companyId };
    const zip = buildZipParts(built.bundle.entries, new Date(outcome.moment.utc));
    const details = JSON.stringify({
      scope: EXPORT_SCOPE,
      files: built.bundle.entries.length,
      rows: built.bundle.totalRows,
    });
    const recorded = await readInCompany(user, companyIdHint, "audit.view", async ({ tx, permissions }) => {
      if (!EXPORT_READ_PERMISSIONS.every((p) => permissions.has(p))) return false;
      await tx.$executeRaw`SELECT app.record_audit_event('audit.exported', 'audit_log', NULL, ${details}::jsonb)`;
      return true;
    });
    if (recorded !== true) return null;
    return {
      kind: "ready",
      companyId,
      fileName: exportFileName(outcome.data.company.name, outcome.moment.ist.slice(0, 10)),
      parts: zip.parts,
      size: zip.size,
      files: zip.entries,
    };
  } finally {
    release();
  }
}
