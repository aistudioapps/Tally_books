import type { Metadata } from "next";
import { NoteDetailPage } from "../../_notes/detail-page";

export const metadata: Metadata = { title: "Debit note" };

/** One debit note: the shared note page (`_notes/detail-page.tsx`) for this kind. */
export default function DebitNoteDetailRoute(props: {
  params: Promise<{ companyId: string; voucherId: string }>;
  searchParams: Promise<{ notice?: string | string[] }>;
}) {
  return <NoteDetailPage kind="debit_note" {...props} />;
}
