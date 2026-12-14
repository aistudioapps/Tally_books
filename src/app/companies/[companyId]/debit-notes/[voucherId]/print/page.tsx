import type { Metadata } from "next";
import { NotePrintPage } from "../../../_notes/print-page";

export const metadata: Metadata = { title: "Print Debit note" };

/** The printable debit note: the shared print page (`_notes/print-page.tsx`) for this kind. */
export default function PrintDebitNoteRoute(props: { params: Promise<{ companyId: string; voucherId: string }> }) {
  return <NotePrintPage kind="debit_note" {...props} />;
}
