import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { Alert } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { cn } from "@/lib/utils";
import {
  getNote,
  getNoteSource,
  isNoteNotice,
  noteHeading,
  NOTE_SLUGS,
  NOTE_WORDS,
  type NoteDetail,
  type NoteKind,
  type NoteNotice,
} from "@/modules/credit-debit-notes";
import { todayInIndia } from "@/modules/vouchers";
import { one } from "../invoices/format";
import { NoteDiscardButton, NotePostButton } from "./note-detail-actions";
import { NoteForm } from "./note-form";
import { rowsFromSaved } from "./note-model";
import { NoteCorrections, NoteDocument, NotePostingsCard, RelatedNotes } from "./note-view";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const actionLink = cn(buttonVariants({ variant: "outline", size: "sm" }), "h-10 sm:h-8");

/** What a page shows after an action sent the person here: fixed words and the facts of the note, never URL text. */
function noticeContent(
  notice: NoteNotice,
  note: NoteDetail,
  base: string,
  section: string,
  can: { reverse: boolean },
): { text: ReactNode; actions?: ReactNode } | null {
  const words = NOTE_WORDS[note.kind];
  switch (notice) {
    case "saved":
      return { text: "Draft saved. Keep editing it, or post it when it is ready." };
    case "posted":
      return {
        text: (
          <>
            <p className="font-medium">Posted as {note.number ?? "a number"}. It is now part of your books.</p>
            <p className="text-muted-foreground text-xs">
              It can no longer be edited; a mistake is corrected by reversing it.
            </p>
          </>
        ),
        actions: (
          <>
            <Link className={actionLink} href={`${section}/${note.id}/print`}>
              Print
            </Link>
            <Link className={actionLink} href={`${base}/${words.originalSlug}/${note.original.id}`}>
              Back to the {words.originalShort}
            </Link>
            {can.reverse && !note.reversedBy ? (
              <Link className={actionLink} href="#corrections">
                <Icon name="undo" className="size-3.5" />
                Reverse
              </Link>
            ) : null}
          </>
        ),
      };
    case "reversed":
      return {
        text: (
          <>
            {words.title} reversed.
            {note.reversedBy ? (
              <>
                {" "}
                The reversal is{" "}
                <Link
                  className="font-medium underline underline-offset-4"
                  href={`${base}/vouchers/${note.reversedBy.id}`}
                >
                  voucher {note.reversedBy.number ?? ""}
                </Link>
                .
              </>
            ) : null}{" "}
            The {words.noun} is kept unchanged.
          </>
        ),
      };
    case "replacement":
      return { text: `Replacement draft created from the reversed ${words.noun}. Fix what was wrong, then post it.` };
    default:
      return null;
  }
}

/**
 * One credit or debit note. `companyId` and `voucherId` are a SELECTION HINT and a TARGET (tenant-input review TIR-078):
 * membership and `vouchers.view` are verified in the database, which resolves the note inside the verified company (anything
 * else, including a reversal voucher, which has no note header, a note of the other kind than this route's and an invoice, is the
 * same generic 404). A DRAFT opens in the entry form (when its invoice or bill can still take a note); a POSTED note is
 * read-only and has no edit control at all: the only way to correct it is to reverse it and post a replacement.
 */
export async function NoteDetailPage({
  kind,
  params,
  searchParams,
}: {
  kind: NoteKind;
  params: Promise<{ companyId: string; voucherId: string }>;
  searchParams: Promise<{ notice?: string | string[] }>;
}) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId, voucherId } = await params;
  if (!UUID.test(voucherId)) notFound();
  const noticeParam = one((await searchParams).notice);
  const view = await getNote(user, companyId, voucherId);
  if (!view || view.note.kind !== kind) notFound();
  const { note, permissions } = view;
  const canCreate = permissions.includes("vouchers.create");
  const canPost = permissions.includes("vouchers.post");
  const canReverse = permissions.includes("vouchers.reverse");
  const canViewChart = permissions.includes("accounts.view");
  const words = NOTE_WORDS[kind];
  const base = `/companies/${companyId}`;
  const section = `${base}/${NOTE_SLUGS[kind]}`;

  // A draft is edited in the form when its person may create and the original can still take a note.
  const source =
    note.status === "draft" && canCreate ? await getNoteSource(user, companyId, note.original.id, note.id) : null;
  const editing = source !== null && source.unavailable === null && source.kind === kind;
  const orphaned = note.status === "draft" && source !== null && source.unavailable !== null;

  const description =
    note.status === "posted"
      ? `A posted ${words.noun} is never edited. To correct it, reverse it and post a replacement; it and its history are kept.`
      : note.status === "discarded"
        ? "This draft was discarded. It never reached your books."
        : "A draft is not part of your books until it is posted. You can change it freely until then.";
  const notice = isNoteNotice(noticeParam)
    ? noticeContent(noticeParam, note, base, section, { reverse: canReverse })
    : null;

  return (
    <div className="space-y-5">
      <PageHeader
        title={note.status === "discarded" ? `${words.title} (discarded draft)` : noteHeading(kind, note.number)}
        back={{ href: section, label: `Back to ${words.plural.toLowerCase()}` }}
        description={description}
        actions={
          <Link className={actionLink} href={`${section}/${note.id}/print`}>
            Print
          </Link>
        }
      />

      {notice ? (
        <Alert variant="success" role="status" className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 items-start gap-2.5">
            <Icon name="check" className="text-success mt-0.5 size-4 shrink-0" />
            <div className="min-w-0">{notice.text}</div>
          </div>
          {notice.actions ? <div className="flex flex-wrap items-center gap-2">{notice.actions}</div> : null}
        </Alert>
      ) : null}

      {note.status === "draft" && note.replaces ? (
        <Alert variant="info">
          This draft replaces{" "}
          <Link className="font-medium underline underline-offset-4" href={`${section}/${note.replaces.id}`}>
            {words.noun} {note.replaces.number ?? ""}
          </Link>
          , which has been reversed. Posting it completes the correction.
        </Alert>
      ) : null}

      {orphaned ? (
        <Alert variant="warning" role="status" data-testid="note-orphaned">
          {source?.unavailable === "reversed"
            ? `The ${words.original} this draft is against has been reversed, so this draft can no longer be posted. Discard it.`
            : `The ${words.original} this draft is against is not posted, so this draft cannot be posted.`}
        </Alert>
      ) : null}

      {editing && source ? (
        <NoteForm
          companyId={companyId}
          kind={kind}
          noteId={note.id}
          original={{
            id: source.original.id,
            number: source.original.number,
            date: source.original.date,
            total: source.original.total,
            partyName: source.original.partyName,
          }}
          lines={source.lines}
          gst={
            source.gst
              ? {
                  taxRounding: source.gst.taxRounding,
                  place: source.gst.place,
                  interstate: source.gst.interstate,
                  rates: source.gst.rates,
                }
              : null
          }
          initial={{
            date: note.date,
            reason: note.reason,
            rows: rowsFromSaved(
              note.lines.map((l) => ({
                originalLineNo: l.originalLineNo,
                mode: l.mode,
                quantity: l.quantity,
                amount: l.amount,
              })),
            ),
          }}
          canPost={canPost}
        />
      ) : (
        <NoteDocument note={note} base={base} canViewParty={canViewChart} />
      )}

      {note.status === "draft" && !editing && !orphaned && canPost ? (
        <section aria-labelledby="post-heading" className="bg-card space-y-2 rounded-lg border p-4 sm:p-5">
          <h2 id="post-heading" className="text-[15px] font-semibold">
            Post this draft
          </h2>
          <p className="text-muted-foreground text-sm">
            Posting gives the {words.noun} its number and adds it to your books. It must fall in an open financial year.
          </p>
          <NotePostButton companyId={companyId} kind={kind} voucherId={note.id} />
        </section>
      ) : null}

      {orphaned && canCreate ? (
        <section aria-labelledby="discard-heading" className="bg-card space-y-2 rounded-lg border p-4 sm:p-5">
          <h2 id="discard-heading" className="text-[15px] font-semibold">
            Discard this draft
          </h2>
          <p className="text-muted-foreground text-sm">
            A discarded draft never reaches your books; it stays in the audit history.
          </p>
          <NoteDiscardButton companyId={companyId} kind={kind} voucherId={note.id} />
        </section>
      ) : null}

      {note.status === "discarded" ? null : (
        <NotePostingsCard note={note} voucherHref={note.status === "posted" ? `${base}/vouchers/${note.id}` : null} />
      )}

      <div className="grid items-start gap-4 empty:hidden lg:grid-cols-2 lg:[&>*:only-child]:col-span-2 [&>*]:min-w-0">
        <RelatedNotes note={note} base={base} />
        <NoteCorrections
          note={note}
          companyId={companyId}
          today={todayInIndia()}
          canReverse={canReverse}
          canCreate={canCreate}
        />
      </div>
    </div>
  );
}
