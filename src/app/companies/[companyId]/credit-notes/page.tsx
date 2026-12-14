import type { Metadata } from "next";
import { NoteListPage } from "../_notes/list-page";

export const metadata: Metadata = { title: "Credit notes" };

/** The list of credit notes: the shared note list (`_notes/list-page.tsx`) for this kind. */
export default function CreditNoteListRoute(props: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <NoteListPage kind="credit_note" {...props} />;
}
