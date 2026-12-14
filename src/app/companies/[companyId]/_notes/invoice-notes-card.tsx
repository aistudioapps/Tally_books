import Link from "next/link";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { NOTE_SLUGS, NOTE_WORDS, type InvoiceNotes } from "@/modules/credit-debit-notes";
import { readableDate, VOUCHER_STATUS_LABELS } from "@/modules/vouchers";
import { showAmount } from "../invoices/format";

const linkClass =
  "text-primary focus-visible:ring-ring rounded-sm font-medium underline underline-offset-4 outline-none focus-visible:ring-2";

/**
 * "Notes against this invoice": the credit notes raised against a sales invoice (or the debit notes against a purchase bill),
 * with a link to raise another. Shown on the page of a POSTED invoice or bill. A note that was reversed or is still a draft
 * does not reduce the invoice; the sentence under the table says so, and says that an invoice with a live note cannot be
 * reversed. `canCreate` only hides the button: the database re-checks `vouchers.create`, and refuses a note against an invoice
 * that has been reversed.
 */
export function InvoiceNotesCard({
  notes,
  base,
  invoiceId,
  canCreate,
  invoiceReversed,
}: {
  notes: InvoiceNotes;
  /** `/companies/<id>`. */
  base: string;
  invoiceId: string;
  canCreate: boolean;
  /** The invoice or bill itself has been reversed: no new note can be raised. */
  invoiceReversed: boolean;
}) {
  const words = NOTE_WORDS[notes.noteKind];
  const section = `${base}/${NOTE_SLUGS[notes.noteKind]}`;
  const showCreate = canCreate && !invoiceReversed;
  if (notes.notes.length === 0 && !showCreate) return null;
  return (
    <section aria-labelledby="notes-heading" className="bg-card rounded-lg border" data-testid="invoice-notes-card">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b px-4 py-3 sm:px-5">
        <div>
          <h2 id="notes-heading" className="text-[15px] font-semibold">
            Notes against this {words.originalShort}
          </h2>
          <p className="text-muted-foreground mt-0.5 text-sm">
            {notes.notes.length === 0
              ? `No ${words.noun} has been raised against this ${words.originalShort}. A ${words.noun} reduces it for goods ${notes.noteKind === "credit_note" ? "returned" : "sent back"} or an allowance; the ${words.originalShort} itself is never edited.`
              : `A ${words.noun} that is posted and not reversed reduces what this ${words.originalShort} is worth: ${showAmount(notes.liveTotal, true)} so far.`}
          </p>
        </div>
        {showCreate ? (
          <Link
            className={cn(buttonVariants({ variant: "outline", size: "sm" }), "h-10 sm:h-8")}
            href={`${section}/new?original=${invoiceId}`}
            data-testid="create-note-link"
          >
            <Icon name="plus" className="size-3.5" />
            Create {words.noun}
          </Link>
        ) : null}
      </div>
      {notes.notes.length > 0 ? (
        <div
          tabIndex={0}
          role="region"
          aria-label={`${words.plural} against this ${words.originalShort}`}
          className="focus-visible:ring-ring relative overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset"
        >
          <table className="w-full min-w-[30rem] text-left text-[13px]">
            <caption className="sr-only">
              {words.plural} against this {words.originalShort}
            </caption>
            <thead className="bg-muted/50 text-muted-foreground text-xs font-medium">
              <tr className="h-9">
                <th scope="col" className="px-4 font-medium">
                  Number
                </th>
                <th scope="col" className="px-3 font-medium">
                  Date
                </th>
                <th scope="col" className="px-3 font-medium">
                  Reason
                </th>
                <th scope="col" className="px-3 font-medium">
                  State
                </th>
                <th scope="col" className="px-4 text-right font-medium whitespace-nowrap">
                  Total (₹)
                </th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {notes.notes.map((n) => (
                <tr key={n.id} className="h-10">
                  <th scope="row" className="px-4 py-2 font-medium">
                    <Link className={linkClass} href={`${section}/${n.id}`}>
                      {n.number ?? `${words.title} draft`}
                    </Link>
                  </th>
                  <td className="px-3 whitespace-nowrap">
                    <time dateTime={n.date}>{readableDate(n.date)}</time>
                  </td>
                  <td className="max-w-[16rem] truncate px-3" title={n.reason}>
                    {n.reason}
                  </td>
                  <td className="px-3">
                    {n.reversed ? (
                      <Badge variant="warning">Reversed</Badge>
                    ) : (
                      <Badge variant={n.status === "posted" ? "success" : "warning"}>
                        {VOUCHER_STATUS_LABELS[n.status]}
                      </Badge>
                    )}
                  </td>
                  <td className="px-4 text-right whitespace-nowrap tabular-nums">{showAmount(n.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {notes.notes.some((n) => n.status === "posted" && !n.reversed) ? (
        <p className="text-muted-foreground border-t px-4 py-3 text-xs sm:px-5" data-testid="notes-reverse-note">
          This {words.originalShort} cannot be reversed while a {words.noun} against it is posted and not reversed:
          reverse the {words.noun} first.
        </p>
      ) : null}
    </section>
  );
}
