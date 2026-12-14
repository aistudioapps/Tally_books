import { redirect } from "next/navigation";
import type { NextRequest } from "next/server";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { getStockSummary, stockCsvFileName, stockSummaryCsv } from "@/modules/stock";
import { csvResponse, notFoundResponse } from "../../reports/_lib/csv-response";

/**
 * The stock summary as CSV, as on the date in the address (`asOn`, default today). Same checks as the page: `companyId` is a
 * SELECTION HINT (TIR-002); `asOn` is an untrusted FILTER input (TIR-066) validated as a real calendar date (anything else
 * is the same 404). The file name is a fixed word and the validated date.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ companyId: string }> }) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const summary = await getStockSummary(user, companyId, request.nextUrl.searchParams.get("asOn"));
  if (!summary) return notFoundResponse();
  return csvResponse(
    stockCsvFileName("stock", summary.asOn),
    stockSummaryCsv({
      asOn: summary.asOn,
      rows: summary.rows,
      totalValue: summary.totalValue,
      inventoryLedgerName: summary.inventoryLedger?.name ?? null,
      ledgerBalance: summary.ledgerBalance,
      difference: summary.reconciliation?.difference ?? null,
    }),
  );
}
