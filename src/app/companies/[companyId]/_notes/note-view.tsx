import Link from "next/link";
import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { gstStateLabel } from "@/lib/gst/states";
import { displayRate, Money } from "@/lib/money";
import { cn } from "@/lib/utils";
import {
  CREDIT_NOTE_STOCK_NOTE,
  DEBIT_NOTE_STOCK_NOTE,
  NOTE_MODE_LABELS,
  NOTE_STRUCTURE_NOTE,
  NOTE_WORDS,
  type NoteDetail,
} from "@/modules/credit-debit-notes";
import { readableDate, readableDateTime, VOUCHER_STATUS_LABELS } from "@/modules/vouchers";
import { showAmount, showQuantity } from "../invoices/format";
import { InvoiceStateBadges } from "../invoices/invoice-badges";
import { signedRoundOff } from "../invoices/invoice-model";
import { NoteReplacementButton, NoteReverseForm } from "./note-detail-actions";

const linkClass =
  "text-primary focus-visible:ring-ring rounded-sm font-medium underline underline-offset-4 outline-none focus-visible:ring-2";

function Item({ label, children, wide }: { label: string; children: ReactNode; wide?: boolean }) {
  return (
    <div className={cn("min-w-0", wide && "sm:col-span-2 lg:col-span-4")}>
      <dt className="text-muted-foreground text-xs font-medium">{label}</dt>
      <dd className="mt-1 text-sm font-medium break-words">{children}</dd>
    </div>
  );
}

const none = (words: string) => <span className="text-muted-foreground font-normal">{words}</span>;

const numberLabel = (number: string | null) => number ?? "Not numbered";

/**
 * A credit or debit note as a read-only document: a header block (kind, number, date, the invoice or bill it is against, party,
 * state, reason and the GST details when the original is taxed), the lines with quantity, rate and exact amount, then the
 * subtotal, the tax, the round-off, the whole-rupee total and the total in words. Nothing here can change the note;
 * corrections live in their own card (reverse, then replace).
 */
export function NoteDocument({
  note,
  base,
  canViewParty,
}: {
  note: NoteDetail;
  /** `/companies/<id>`, for the links to the party and the original. */
  base: string;
  canViewParty: boolean;
}) {
  const words = NOTE_WORDS[note.kind];
  const gst = note.gst;
  const taxed = gst !== null;
  const spanBeforeAmount = taxed ? 7 : 6;
  const spanAllColumns = taxed ? 8 : 7; // a column count, not money
  return (
    <article aria-label={`${words.title} ${numberLabel(note.number)}`} className="bg-card rounded-lg border">
      <dl className="grid gap-x-8 gap-y-3 border-b px-4 py-4 sm:grid-cols-2 sm:px-5 lg:grid-cols-4">
        <Item label="Document">{words.title}</Item>
        <Item label="Number">{note.number ?? none("Not numbered yet (numbers are given when it is posted)")}</Item>
        <Item label="Date">
          <time dateTime={note.date}>{readableDate(note.date)}</time>
        </Item>
        <Item label="Against">
          <Link className={linkClass} href={`${base}/${words.originalSlug}/${note.original.id}`}>
            {words.originalTitle} {numberLabel(note.original.number)}
          </Link>
          <span className="text-muted-foreground block text-xs font-normal">
            {readableDate(note.original.date)}, total {showAmount(note.original.total, true)}
          </span>
          {note.original.reversed ? (
            <Badge variant="warning" className="mt-1">
              {words.originalTitle} reversed
            </Badge>
          ) : null}
        </Item>
        <Item label={words.party}>
          {canViewParty ? (
            <Link className={linkClass} href={`${base}/parties/${note.party.id}`}>
              {note.party.name}
            </Link>
          ) : (
            note.party.name
          )}
          {note.party.active ? null : (
            <>
              {" "}
              <Badge variant="neutral">Inactive</Badge>
            </>
          )}
        </Item>
        <Item label="Status">
          <InvoiceStateBadges status={note.status} reversedBy={note.reversedBy} replaces={note.replaces} />
        </Item>
        <Item label="Posted on">{note.postedAt ? readableDateTime(note.postedAt) : none("Not posted")}</Item>
        {gst ? (
          <Item label="Tax charged as">{gst.interstate ? "IGST (another state)" : "CGST + SGST (same state)"}</Item>
        ) : null}
        {gst ? (
          <>
            <Item label="Place of supply (GST)">{gstStateLabel(gst.place)}</Item>
            <Item label={note.kind === "credit_note" ? "Your GSTIN" : "Your GSTIN (recipient)"}>
              <span className="tabular-nums">{gst.companyGstin}</span>
              <span className="text-muted-foreground block text-xs font-normal">{gstStateLabel(gst.companyState)}</span>
            </Item>
            <Item label={note.kind === "credit_note" ? "Customer GSTIN" : "Supplier GSTIN"}>
              {gst.partyGstin ? (
                <span className="tabular-nums">{gst.partyGstin}</span>
              ) : (
                none("None recorded (treated as an unregistered party)")
              )}
            </Item>
          </>
        ) : null}
        <Item label="Reason" wide>
          <span data-testid="note-reason">{note.reason}</span>
        </Item>
      </dl>

      <div
        // A scrollable region must be keyboard focusable (WCAG 2.1.1); on a phone the table scrolls inside this box.
        tabIndex={0}
        role="region"
        aria-label={`${words.title} lines`}
        className="focus-visible:ring-ring relative overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset"
      >
        <table className="w-full min-w-[40rem] text-left text-[13px]">
          <caption className="sr-only">Lines of this {words.noun} with amounts</caption>
          <thead className="bg-muted/50 text-muted-foreground text-xs font-medium">
            <tr className="h-9">
              <th scope="col" className="w-12 px-4 text-center font-medium">
                Line
              </th>
              <th scope="col" className="px-3 font-medium">
                Description
              </th>
              <th scope="col" className="px-3 font-medium whitespace-nowrap">
                Against line
              </th>
              <th scope="col" className="px-3 text-right font-medium whitespace-nowrap">
                Quantity
              </th>
              <th scope="col" className="px-3 text-right font-medium whitespace-nowrap">
                Rate (₹)
              </th>
              {taxed ? (
                <th scope="col" className="px-3 font-medium whitespace-nowrap">
                  Tax rate, HSN/SAC
                </th>
              ) : null}
              <th scope="col" className="px-3 font-medium">
                Ledger
              </th>
              <th scope="col" className="px-4 text-right font-medium whitespace-nowrap">
                Amount (₹)
              </th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {note.lines.map((l) => (
              <tr key={l.lineNo} className="h-10" data-testid={`note-doc-line-${l.lineNo}`}>
                <td className="text-muted-foreground px-4 text-center tabular-nums">{l.lineNo}</td>
                <th scope="row" className="px-3 py-2 align-middle font-medium break-words">
                  {l.description}
                  {l.itemName ? (
                    <span className="text-muted-foreground block text-xs font-normal">
                      Item: {l.itemName}
                      {l.itemUnit ? ` (${l.itemUnit})` : ""}
                    </span>
                  ) : null}
                </th>
                <td className="px-3 py-2 whitespace-nowrap">
                  <span className="tabular-nums">Line {l.originalLineNo}</span>
                  <span className="text-muted-foreground block text-xs">{NOTE_MODE_LABELS[l.mode]}</span>
                </td>
                <td className="px-3 text-right whitespace-nowrap tabular-nums">
                  {l.quantity ? showQuantity(l.quantity) : <span className="text-muted-foreground">—</span>}
                </td>
                <td className="px-3 text-right whitespace-nowrap tabular-nums">
                  {l.rate ? showAmount(l.rate) : <span className="text-muted-foreground">—</span>}
                </td>
                {taxed ? (
                  <td className="px-3 py-2 whitespace-nowrap tabular-nums">
                    {l.taxRatePercent ? (
                      `${displayRate(l.taxRatePercent)}%`
                    ) : (
                      <span className="text-muted-foreground">No tax</span>
                    )}
                    {l.hsnSac ? <span className="text-muted-foreground block text-xs">HSN/SAC {l.hsnSac}</span> : null}
                  </td>
                ) : null}
                <td className="px-3 py-2 break-words">{l.ledgerName}</td>
                <td className="px-4 text-right whitespace-nowrap tabular-nums">{showAmount(l.amount)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot className="bg-muted/40 border-t">
            <tr className="h-9">
              <th scope="row" colSpan={spanBeforeAmount} className="px-4 text-right font-medium">
                Subtotal
              </th>
              <td className="px-4 text-right whitespace-nowrap tabular-nums" data-testid="doc-subtotal">
                {showAmount(note.subtotal)}
              </td>
            </tr>
            {taxed ? (
              <tr className="h-9">
                <th scope="row" colSpan={spanBeforeAmount} className="px-4 text-right font-medium">
                  Tax (GST)
                </th>
                <td className="px-4 text-right whitespace-nowrap tabular-nums" data-testid="doc-tax">
                  {showAmount(note.taxTotal)}
                </td>
              </tr>
            ) : null}
            <tr className="h-9">
              <th scope="row" colSpan={spanBeforeAmount} className="px-4 text-right font-medium">
                Round off
              </th>
              <td className="px-4 text-right whitespace-nowrap tabular-nums" data-testid="doc-round-off">
                {signedRoundOff(Money.parse(note.roundOff))}
              </td>
            </tr>
            <tr className="h-10 font-semibold">
              <th scope="row" colSpan={spanBeforeAmount} className="px-4 text-right font-semibold">
                Total
              </th>
              <td className="px-4 text-right whitespace-nowrap tabular-nums" data-testid="doc-total">
                {showAmount(note.total, true)}
              </td>
            </tr>
            <tr>
              <td
                colSpan={spanAllColumns}
                className="text-muted-foreground px-4 py-2 text-right text-xs"
                data-testid="doc-words"
              >
                {note.totalInWords}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>

      {gst ? (
        <section aria-label="Tax summary" className="border-t px-4 py-3 sm:px-5" data-testid="doc-tax-summary">
          <h2 className="text-[13px] font-semibold">GST by rate</h2>
          <div
            tabIndex={0}
            role="region"
            aria-label="Tax by rate"
            className="focus-visible:ring-ring relative mt-2 overflow-x-auto rounded-md border outline-none focus-visible:ring-2"
          >
            <table className="w-full min-w-[30rem] text-left text-[13px]">
              <caption className="sr-only">Tax by rate: taxable value, CGST, SGST and IGST</caption>
              <thead className="bg-muted/50 text-muted-foreground text-xs font-medium">
                <tr className="h-8">
                  <th scope="col" className="px-3 font-medium">
                    Rate
                  </th>
                  <th scope="col" className="px-3 text-right font-medium">
                    Taxable value (₹)
                  </th>
                  <th scope="col" className="px-3 text-right font-medium">
                    CGST (₹)
                  </th>
                  <th scope="col" className="px-3 text-right font-medium">
                    SGST (₹)
                  </th>
                  <th scope="col" className="px-3 text-right font-medium">
                    IGST (₹)
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {gst.rows.map((r) => (
                  <tr key={r.ratePercent} className="h-9" data-testid={`doc-tax-row-${displayRate(r.ratePercent)}`}>
                    <th scope="row" className="px-3 font-medium">
                      {displayRate(r.ratePercent)}%
                    </th>
                    <td className="px-3 text-right tabular-nums">{showAmount(r.taxable)}</td>
                    <td className="px-3 text-right tabular-nums">{showAmount(r.cgst)}</td>
                    <td className="px-3 text-right tabular-nums">{showAmount(r.sgst)}</td>
                    <td className="px-3 text-right tabular-nums">{showAmount(r.igst)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-muted-foreground mt-2 max-w-4xl text-xs leading-5">
            Taken over from the {words.original}: the same place of supply, rates and rounding option, applied to the
            amounts of this {words.noun}. Only the total is rounded, to the whole rupee.
          </p>
        </section>
      ) : null}

      <p
        className="text-muted-foreground border-t px-4 py-3 text-xs leading-5 sm:px-5"
        data-testid="note-structure-note"
      >
        {note.kind === "credit_note" ? CREDIT_NOTE_STOCK_NOTE : DEBIT_NOTE_STOCK_NOTE} {NOTE_STRUCTURE_NOTE}
      </p>
    </article>
  );
}

/** The postings the database generated from this note: what reaches the books. */
export function NotePostingsCard({ note, voucherHref }: { note: NoteDetail; voucherHref: string | null }) {
  const debitTotal = Money.sum(note.postings.map((p) => Money.parse(p.debit)));
  const creditTotal = Money.sum(note.postings.map((p) => Money.parse(p.credit)));
  const side = (text: string) => (Money.parse(text).isZero() ? "" : showAmount(text));
  const words = NOTE_WORDS[note.kind];
  return (
    <section aria-labelledby="postings-heading" className="bg-card rounded-lg border">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b px-4 py-3 sm:px-5">
        <div>
          <h2 id="postings-heading" className="text-[15px] font-semibold">
            Postings in your books
          </h2>
          <p className="text-muted-foreground mt-0.5 text-sm">
            {note.status === "posted"
              ? "What this document posted: the database generated these entries from the lines above."
              : `What this draft will post once it is posted. Nothing reaches your books until then.`}
          </p>
          {note.postings.some((p) => p.kind === "tax") ? (
            <p className="text-muted-foreground mt-0.5 text-sm" data-testid="tax-posting-note">
              The &ldquo;GST&rdquo; lines undo the {note.kind === "credit_note" ? "output" : "input"} tax of the{" "}
              {words.original} for the part this {words.noun} covers.
            </p>
          ) : null}
          {note.postings.some((p) => p.kind === "stock_cost") ? (
            <p className="text-muted-foreground mt-0.5 text-sm" data-testid="stock-cost-note">
              The &ldquo;System: stock cost&rdquo; lines carry the value of the goods that{" "}
              {note.kind === "credit_note" ? "came back into" : "went back out of"} stock. They are part of your books
              but not of the {words.noun}: they are not on the printed copy and not in its total.
            </p>
          ) : null}
        </div>
        {voucherHref ? (
          <Link className={linkClass} href={voucherHref}>
            View as voucher
          </Link>
        ) : null}
      </div>
      <div
        tabIndex={0}
        role="region"
        aria-label="Generated postings"
        className="focus-visible:ring-ring relative overflow-x-auto rounded-b-lg outline-none focus-visible:ring-2 focus-visible:ring-inset"
      >
        <table className="w-full min-w-[26rem] text-left text-[13px]">
          <caption className="sr-only">Generated postings with debit and credit amounts</caption>
          <thead className="bg-muted/50 text-muted-foreground text-xs font-medium">
            <tr className="h-9">
              <th scope="col" className="px-4 font-medium">
                Ledger
              </th>
              <th scope="col" className="px-3 text-right font-medium whitespace-nowrap">
                Debit (₹)
              </th>
              <th scope="col" className="px-4 text-right font-medium whitespace-nowrap">
                Credit (₹)
              </th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {note.postings.map((p) => (
              <tr key={p.lineNo} className="h-10">
                <th scope="row" className="px-4 py-2 align-middle font-medium break-words">
                  {p.ledgerName}
                  {p.kind === "stock_cost" ? (
                    <>
                      {" "}
                      <Badge variant="neutral">System: stock cost</Badge>
                    </>
                  ) : null}
                  {p.kind === "tax" ? (
                    <>
                      {" "}
                      <Badge variant="info">GST</Badge>
                    </>
                  ) : null}
                </th>
                <td className="px-3 text-right whitespace-nowrap tabular-nums">{side(p.debit)}</td>
                <td className="px-4 text-right whitespace-nowrap tabular-nums">{side(p.credit)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot className="bg-muted/40 border-t font-semibold">
            <tr className="h-10">
              <th scope="row" className="px-4 text-left font-semibold">
                Total
              </th>
              <td className="px-3 text-right whitespace-nowrap tabular-nums">{showAmount(debitTotal.toString())}</td>
              <td className="px-4 text-right whitespace-nowrap tabular-nums">{showAmount(creditTotal.toString())}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  );
}

interface Step {
  key: string;
  link?: ReactNode;
  current?: ReactNode;
  note?: string;
}

/**
 * How a note is tied to the others, oldest first: the invoice or bill it is against, "Replaces CN-1" (earlier), this note,
 * "Reversed by voucher 14" / "Replaced by CN-3" (later). The reversal is an ordinary voucher with no note page, so it links to the
 * voucher page; a replacement is a note again and links to its note page.
 */
export function RelatedNotes({ note, base }: { note: NoteDetail; base: string }) {
  const words = NOTE_WORDS[note.kind];
  const section = `${base}/${note.kind === "credit_note" ? "credit-notes" : "debit-notes"}`;
  const steps: Step[] = [
    {
      key: "original",
      link: (
        <Link className={linkClass} href={`${base}/${words.originalSlug}/${note.original.id}`}>
          Against {words.original} {numberLabel(note.original.number)}
        </Link>
      ),
      note: note.original.reversed ? `${words.originalTitle} reversed` : undefined,
    },
  ];
  if (note.replaces) {
    steps.push({
      key: "replaces",
      link: (
        <Link className={linkClass} href={`${section}/${note.replaces.id}`}>
          Replaces {numberLabel(note.replaces.number)}
        </Link>
      ),
    });
  }
  steps.push({
    key: "current",
    current: (
      <>
        This {words.noun}{" "}
        {note.number ? <span className="text-muted-foreground font-normal">({note.number})</span> : null}
      </>
    ),
    note:
      note.status === "draft" ? `${VOUCHER_STATUS_LABELS.draft}: not yet posted` : VOUCHER_STATUS_LABELS[note.status],
  });
  if (note.reversedBy) {
    steps.push({
      key: "reversedBy",
      link: (
        <Link className={linkClass} href={`${base}/vouchers/${note.reversedBy.id}`}>
          Reversed by voucher {numberLabel(note.reversedBy.number)}
        </Link>
      ),
      note: note.reversedBy.reason ? `Reason: ${note.reversedBy.reason}` : undefined,
    });
  }
  if (note.replacedBy) {
    steps.push({
      key: "replacedBy",
      link: (
        <Link className={linkClass} href={`${section}/${note.replacedBy.id}`}>
          Replaced by {note.replacedBy.number ?? "a draft"}
        </Link>
      ),
      note: note.replacedBy.status === "draft" ? `${VOUCHER_STATUS_LABELS.draft}: not yet posted` : undefined,
    });
  }
  return (
    <section aria-labelledby="chain-heading" className="bg-card rounded-lg border p-4 sm:p-5">
      <h2 id="chain-heading" className="text-[15px] font-semibold">
        Related documents
      </h2>
      <p className="text-muted-foreground mt-0.5 text-xs">
        How this document is tied to the others, oldest first. Each one is kept as it was posted.
      </p>
      <ol className="mt-4">
        {steps.map((step, index) => {
          const isCurrent = step.key === "current";
          const last = index === steps.length - 1;
          return (
            <li
              key={step.key}
              aria-current={isCurrent ? "step" : undefined}
              className={cn(
                "relative pb-4 pl-7 text-sm last:pb-0",
                !last && "before:bg-border before:absolute before:top-4 before:bottom-0 before:left-[7px] before:w-px",
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "absolute top-1 left-0 size-[15px] rounded-full border-2",
                  isCurrent ? "border-primary bg-primary" : "border-muted-foreground/50 bg-card",
                )}
              />
              <div className={cn("flex flex-wrap items-baseline gap-x-2 gap-y-0.5", isCurrent && "font-semibold")}>
                {step.current ?? step.link}
              </div>
              {step.note ? <p className="text-muted-foreground mt-0.5 text-xs break-words">{step.note}</p> : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/**
 * The corrections of a POSTED note, in a card of their own: the original note is never edited, so a mistake is corrected in two
 * steps (a reversal, then a replacement). Only what this person may do and what is still open is offered; the database
 * re-checks every action. Renders nothing when there is nothing to explain or do.
 */
export function NoteCorrections({
  note,
  companyId,
  today,
  canReverse,
  canCreate,
}: {
  note: NoteDetail;
  companyId: string;
  /** Today's date for the reversal, "YYYY-MM-DD" (decided on the server so the first render matches). */
  today: string;
  canReverse: boolean;
  canCreate: boolean;
}) {
  if (note.status !== "posted") return null;
  const reversed = note.reversedBy !== null;
  const replaced = note.replacedBy !== null;
  const canReverseNow = !reversed && canReverse;
  // A replacement needs an invoice or bill that has not been reversed: the database refuses it otherwise.
  const canReplaceNow = reversed && !replaced && canCreate && !note.original.reversed;
  if (!canReverseNow && !canReplaceNow) return null;
  const words = NOTE_WORDS[note.kind];

  const steps = [
    {
      key: "reverse",
      title: "Reverse it",
      text: `A mirror voucher with every debit and credit swapped cancels this ${words.noun} in your books, and what it used of the ${words.original} becomes available again. This ${words.noun} is kept unchanged.`,
      done: reversed,
    },
    {
      key: "replace",
      title: "Create a replacement draft",
      text: `A new ${words.noun} draft, pre-filled with the original lines. Fix what was wrong.`,
      done: replaced,
    },
    {
      key: "post",
      title: "Post the replacement",
      text: "It gets its own number and links back to this one.",
      done: note.replacedBy?.status === "posted",
    },
  ];
  const next = steps.find((s) => !s.done)?.key;

  return (
    <section id="corrections" aria-labelledby="corrections-heading" className="bg-card scroll-mt-20 rounded-lg border">
      <div className="border-b px-4 py-3 sm:px-5">
        <h2 id="corrections-heading" className="text-[15px] font-semibold">
          Corrections
        </h2>
        <p className="text-muted-foreground mt-0.5 text-sm">
          A posted {words.noun} is never edited or deleted: it and its history are always kept. A mistake is corrected
          with a reversal and a replacement.
        </p>
      </div>
      <div className="space-y-5 px-4 py-4 sm:px-5">
        <ol aria-label="How a correction works" className="grid gap-2 sm:grid-cols-3">
          {steps.map((step, index) => (
            <li
              key={step.key}
              className={cn(
                "rounded-md border px-3 py-2 text-xs",
                step.key === next ? "border-primary/40 bg-accent/50" : "bg-muted/30",
              )}
            >
              <p className="flex items-center gap-1.5 text-[13px] font-semibold">
                <span aria-hidden="true" className="text-muted-foreground tabular-nums">
                  {index + 1}.
                </span>
                {step.title}
                {step.done ? (
                  <Badge variant="success" className="ml-auto">
                    <Icon name="check" className="size-3" /> Done
                  </Badge>
                ) : step.key === next ? (
                  <Badge variant="info" className="ml-auto">
                    Next
                  </Badge>
                ) : null}
              </p>
              <p className="text-muted-foreground mt-1">{step.text}</p>
            </li>
          ))}
        </ol>

        {canReverseNow ? (
          <div className="space-y-3">
            <div>
              <h3 className="text-sm font-semibold">Reverse this {words.noun}</h3>
              <p className="text-muted-foreground mt-0.5 text-sm">
                Reversing posts a new voucher on the date below. A reversal cannot itself be reversed; correct a mistake
                with a replacement.
              </p>
            </div>
            <NoteReverseForm
              companyId={companyId}
              kind={note.kind}
              voucherId={note.id}
              today={today}
              noun={words.noun}
            />
          </div>
        ) : null}

        {canReplaceNow ? (
          <div className="space-y-3">
            <div>
              <h3 className="text-sm font-semibold">Correct it with a replacement</h3>
              <p className="text-muted-foreground mt-0.5 text-sm">
                This {words.noun} has been reversed. Create a draft pre-filled with its lines, fix what was wrong, then
                post it.
              </p>
            </div>
            <NoteReplacementButton companyId={companyId} kind={note.kind} voucherId={note.id} />
          </div>
        ) : null}
      </div>
    </section>
  );
}
