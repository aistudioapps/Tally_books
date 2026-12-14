import type { Metadata } from "next";
import { NoteDetailPage } from "../../_notes/detail-page";

export const metadata: Metadata = { title: "Credit note" };

/** One credit note: the shared note page (`_notes/detail-page.tsx`) for this kind. */
export default function CreditNoteDetailRoute(props: {
  params: Promise<{ companyId: string; voucherId: string }>;
  searchParams: Promise<{ notice?: string | string[] }>;
}) {
  return <NoteDetailPage kind="credit_note" {...props} />;
}
