import type { Metadata } from "next";
import { NotePrintPage } from "../../../_notes/print-page";

export const metadata: Metadata = { title: "Print Credit note" };

/** The printable credit note: the shared print page (`_notes/print-page.tsx`) for this kind. */
export default function PrintCreditNoteRoute(props: { params: Promise<{ companyId: string; voucherId: string }> }) {
  return <NotePrintPage kind="credit_note" {...props} />;
}
