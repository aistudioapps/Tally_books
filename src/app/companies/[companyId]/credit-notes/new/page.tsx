import type { Metadata } from "next";
import { NoteNewPage } from "../../_notes/new-page";

export const metadata: Metadata = { title: "New Credit note" };

/** A new credit note: the shared note form (`_notes/new-page.tsx`) for this kind. */
export default function NewCreditNoteRoute(props: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<{ original?: string | string[] }>;
}) {
  return <NoteNewPage kind="credit_note" {...props} />;
}
