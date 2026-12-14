import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { getNoteSource, NOTE_SLUGS, NOTE_WORDS, type NoteKind } from "@/modules/credit-debit-notes";
import { one } from "../invoices/format";
import { NoteForm } from "./note-form";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A new credit or debit note. `companyId` is a SELECTION HINT and `original` (the invoice or bill the note is raised against) a
 * TARGET (tenant-input review TIR-078): membership and `vouchers.create` are verified in the database, which resolves the
 * original inside the verified company (another company's id, an id that is not an invoice or bill, or one of the other kind than
 * this route's, is the same generic 404). Without an `original` there is nothing to raise a note against: the page says so and
 * links to the invoices. Nothing is saved until "Save draft".
 */
export async function NoteNewPage({
  kind,
  params,
  searchParams,
}: {
  kind: NoteKind;
  params: Promise<{ companyId: string }>;
  searchParams: Promise<{ original?: string | string[] }>;
}) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const hint = one((await searchParams).original);
  const words = NOTE_WORDS[kind];
  const base = `/companies/${companyId}`;
  const section = `${base}/${NOTE_SLUGS[kind]}`;

  if (!hint || !UUID.test(hint)) {
    return (
      <div className="space-y-6">
        <PageHeader
          title={`New ${words.noun}`}
          back={{ href: section, label: `Back to ${words.plural.toLowerCase()}` }}
          description={`A ${words.noun} is raised against one posted ${words.original}. Open the ${words.originalShort} and choose Create ${words.noun}.`}
        />
        <Alert variant="info" role="status">
          No {words.original} was chosen, so there is nothing to raise a {words.noun} against.{" "}
          <Link className="font-medium underline underline-offset-4" href={`${base}/invoices`}>
            Open the invoices
          </Link>
          .
        </Alert>
      </div>
    );
  }

  const source = await getNoteSource(user, companyId, hint);
  if (!source || source.kind !== kind) notFound();
  const original = source.original;
  const originalHref = `${base}/${words.originalSlug}/${original.id}`;

  return (
    <div className="space-y-6">
      <PageHeader
        title={`New ${words.noun}`}
        back={{ href: originalHref, label: `Back to the ${words.originalShort}` }}
        description={`Against ${words.original} ${original.number ?? ""}. A draft can be changed freely; posting it gives it a number and locks it. Amounts are exact: nothing is rounded except the final total, to the whole rupee.`}
      />
      {source.unavailable ? (
        <Alert variant="warning" role="status" className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <span data-testid="note-unavailable">
            {source.unavailable === "reversed"
              ? `This ${words.original} has been reversed, so no ${words.noun} can be raised against it.`
              : `This ${words.original} is not posted, so no ${words.noun} can be raised against it yet.`}
          </span>
          <Link className={buttonVariants({ variant: "outline", size: "sm" })} href={originalHref}>
            Back to the {words.originalShort}
          </Link>
        </Alert>
      ) : (
        <NoteForm
          companyId={companyId}
          kind={kind}
          noteId={null}
          original={{
            id: original.id,
            number: original.number,
            date: original.date,
            total: original.total,
            partyName: original.partyName,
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
          initial={{ date: source.today < original.date ? original.date : source.today, reason: "", rows: {} }}
          canPost={source.permissions.includes("vouchers.post")}
        />
      )}
    </div>
  );
}
