import type { Metadata } from "next";
import { NoteListPage } from "../_notes/list-page";

export const metadata: Metadata = { title: "Debit notes" };

/** The list of debit notes: the shared note list (`_notes/list-page.tsx`) for this kind. */
export default function DebitNoteListRoute(props: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <NoteListPage kind="debit_note" {...props} />;
}
