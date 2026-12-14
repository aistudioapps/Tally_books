import { redirect } from "next/navigation";
import type { NextRequest } from "next/server";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { auditCsvRows, exportAuditLog, formatIst, parseAuditFilters } from "@/modules/audit";
import { csvResponse, notFoundResponse, tooLargeResponse } from "../../reports/_lib/csv-response";

/**
 * The audit log as CSV, for the filters in the address (D-063). `companyId` is a SELECTION HINT (TIR-002) verified in the
 * database; the filters are untrusted FILTER inputs (TIR-063), validated by `parseAuditFilters` (a bad value is dropped).
 * Needs `audit.view`; a missing company, a non-member and a missing permission are the same 404. The export is itself
 * recorded as the application event `audit.exported` (the filter summary, never any data). Because it writes that event,
 * a request the browser marks as cross-site is refused: a page on another site cannot make a signed-in person export.
 * The file name is a fixed word and a date.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ companyId: string }> }) {
  if (request.headers.get("sec-fetch-site") === "cross-site") return notFoundResponse();
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const raw: Record<string, string> = {};
  for (const [key, value] of request.nextUrl.searchParams) if (!(key in raw)) raw[key] = value;
  const result = await exportAuditLog(user, companyId, parseAuditFilters(raw));
  if (!result) return notFoundResponse();
  if (result.kind === "too_many") return tooLargeResponse();
  const today = formatIst(`${new Date().toISOString().slice(0, 19)}Z`)?.csvIst.slice(0, 10) ?? "export";
  return csvResponse(`audit-log_${today}.csv`, auditCsvRows(result.rows));
}
