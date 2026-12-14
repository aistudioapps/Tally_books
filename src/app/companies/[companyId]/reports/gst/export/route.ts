import { redirect } from "next/navigation";
import type { NextRequest } from "next/server";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import {
  getGstWorkingPapers,
  gstFileName,
  hsnSummaryCsv,
  isGstFile,
  purchaseRegisterCsv,
  salesRegisterCsv,
  totalsCsv,
  unregisteredSummaryCsv,
} from "@/modules/gst";
import { PERIOD_MESSAGES, readPeriodParams } from "@/modules/reports";
import { badRequestResponse, csvResponse, notFoundResponse } from "../../_lib/csv-response";
import { toSearchParams } from "../../_lib/links";

/**
 * One GST CSV working paper (Phase 4, D-065): "Working paper, not the GSTN upload format"; not verified by a Chartered Accountant.
 * `companyId` is a SELECTION HINT (TIR-002) verified in the database; `from` / `to` are untrusted FILTER inputs and `file` an
 * untrusted CHOICE from a fixed list (TIR-072): none reaches a header or a query unvalidated. The files exist only for a company
 * that is Regular with a GSTIN AND chose "tax invoices and return working papers"; with "tax invoices only", or for anyone else
 * or without `vouchers.view` and `accounts.view`, the answer is the same 404.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ companyId: string }> }) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const query = toSearchParams(request.nextUrl.searchParams);
  const file = query.file;
  if (!isGstFile(file)) return badRequestResponse("Choose one of the GST working papers.");
  const requested = readPeriodParams(query);
  if (requested.kind !== "ok") {
    return badRequestResponse(requested.kind === "invalid" ? requested.message : PERIOD_MESSAGES.both);
  }
  const { period } = requested;
  const papers = await getGstWorkingPapers(user, companyId, period);
  if (!papers) return notFoundResponse();
  const company = { gstin: papers.gstin };
  const rows =
    file === "sales-register"
      ? salesRegisterCsv(papers.events, company, period)
      : file === "purchase-register"
        ? purchaseRegisterCsv(papers.events, company, period)
        : file === "unregistered-summary"
          ? unregisteredSummaryCsv(papers.events, company, period)
          : file === "hsn-summary"
            ? hsnSummaryCsv(papers.hsn, company, period)
            : totalsCsv(papers.events, company, period);
  return csvResponse(gstFileName(file, period), rows);
}
