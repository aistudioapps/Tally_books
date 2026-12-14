import { redirect } from "next/navigation";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { getItemLedger, itemLedgerCsv, stockCsvFileName } from "@/modules/stock";
import { todayInIndia } from "@/modules/vouchers";
import { csvResponse, notFoundResponse, tooLargeResponse } from "../../../reports/_lib/csv-response";

/**
 * One item's stock ledger as CSV (every movement in posting order with the running quantity and value). Same checks as the
 * page: `companyId` is a SELECTION HINT (TIR-002) and `itemId` a TARGET (TIR-066), both resolved by the database inside the
 * verified company; a missing company, permission or item is the same 404. A ledger longer than the export cap is refused
 * rather than cut short (a silently shortened file would look complete).
 */
export async function GET(_request: Request, { params }: { params: Promise<{ companyId: string; itemId: string }> }) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId, itemId } = await params;
  const ledger = await getItemLedger(user, companyId, itemId, { forExport: true });
  if (!ledger) return notFoundResponse();
  if (ledger.truncated) return tooLargeResponse();
  return csvResponse(stockCsvFileName("item-ledger", todayInIndia()), itemLedgerCsv(ledger));
}
