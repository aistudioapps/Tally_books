import { redirect } from "next/navigation";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { itemsCsv, listItems, stockCsvFileName } from "@/modules/stock";
import { todayInIndia } from "@/modules/vouchers";
import { csvResponse, notFoundResponse } from "../../reports/_lib/csv-response";

/**
 * The items register as CSV (every item, inactive ones marked). Same checks as the page, through the same module function:
 * `companyId` is a SELECTION HINT (TIR-002) verified in the database, a missing company or permission is the same 404 as on
 * the page, and the file name is a fixed word and today's date. Names, codes and units are text (the CSV writer guards a
 * cell a spreadsheet could run as a formula); rates, quantities and values are plain numbers.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ companyId: string }> }) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const view = await listItems(user, companyId);
  if (!view) return notFoundResponse();
  return csvResponse(stockCsvFileName("items", todayInIndia()), itemsCsv(view.items));
}
