import { redirect, unstable_rethrow } from "next/navigation";
import type { NextRequest } from "next/server";
import { notifyAdmin } from "@/lib/alerts";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { logger } from "@/lib/logger.server";
import { exportCompany, SAFE_ZIP_NAME } from "@/modules/company-export";
import { notFoundResponse } from "../../reports/_lib/csv-response";

/**
 * The whole company as a ZIP of CSV files, a copy of the books for safekeeping (workstream G, D-063). `companyId` is a
 * SELECTION HINT (TIR-070) verified in the database; nothing else is read from the request. Needs `audit.view` (and the read
 * permissions that unlock every table); a missing company, a non-member and a missing permission are the same 404, exactly
 * as for the audit CSV. Because the download writes the application event `audit.exported`, a request the browser marks as
 * cross-site is refused: a page on another site cannot make a signed-in person take a copy. The file name is the fixed word
 * `khata-grid`, a slug of the company name and the India-time date, checked again here.
 *
 * A refusal the person can act on (too large, an export already running, an unexpected failure) is a
 * redirect to the export page with one fixed code; the page shows a fixed message (no internals, no data, no query echoed).
 */
const NO_STORE = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function backToPage(companyId: string, problem: "too_large" | "busy" | "failed"): never {
  redirect(`/companies/${companyId}/export?problem=${problem}`);
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ companyId: string }> }) {
  if (request.headers.get("sec-fetch-site") === "cross-site") return notFoundResponse();
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId: hint } = await params;
  if (!UUID.test(hint)) return notFoundResponse();
  const companyId = hint.toLowerCase();

  let outcome;
  try {
    outcome = await exportCompany(user, companyId);
  } catch (error) {
    unstable_rethrow(error); // Next.js control flow (the sign-in, password and two-step redirects) passes through
    const errorClass = error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,59}$/.test(error.name) ? error.name : "Error";
    // Class name only: never the message (it can carry SQL or data), the stack or the request.
    logger.error("company_export.failed", { error_class: errorClass });
    await notifyAdmin({
      kind: "server_error",
      detail: { route: "/companies/[companyId]/export/download", errorClass },
    });
    return backToPage(companyId, "failed");
  }

  if (outcome === null) return notFoundResponse();
  if (outcome.kind === "busy") return backToPage(companyId, "busy");
  if (outcome.kind === "too_large") return backToPage(companyId, "too_large");

  const fileName = SAFE_ZIP_NAME.test(outcome.fileName) ? outcome.fileName : "khata-grid-company.zip";
  return new Response(new Blob(outcome.parts as BlobPart[], { type: "application/zip" }), {
    status: 200,
    headers: {
      ...NO_STORE,
      "Content-Type": "application/zip",
      "Content-Length": String(outcome.size),
      "Content-Disposition": `attachment; filename="${fileName}"`,
    },
  });
}
