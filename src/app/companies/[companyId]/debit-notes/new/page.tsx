import type { Metadata } from "next";
import { NoteNewPage } from "../../_notes/new-page";

export const metadata: Metadata = { title: "New Debit note" };

/** A new debit note: the shared note form (`_notes/new-page.tsx`) for this kind. */
export default function NewDebitNoteRoute(props: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<{ original?: string | string[] }>;
}) {
  return <NoteNewPage kind="debit_note" {...props} />;
}
