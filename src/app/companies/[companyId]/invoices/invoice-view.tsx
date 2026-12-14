import Link from "next/link";
import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { gstStateLabel } from "@/lib/gst/states";
import { displayRate, Money } from "@/lib/money";
import { cn } from "@/lib/utils";
import {
  INVOICE_DOCUMENT_TITLES,
  INVOICE_KIND_LABELS,
  INVOICE_PARTY_LABELS,
  invoiceNumberLabel,
  type InvoiceDetail,
} from "@/modules/invoices";
import { readableDate, readableDateTime, VOUCHER_STATUS_LABELS } from "@/modules/vouchers";
import { showAmount, showQuantity } from "./format";
import { InvoiceStateBadges, PaymentBadge } from "./invoice-badges";
import { InvoiceReplacementButton, InvoiceReverseForm } from "./invoice-detail-actions";
import { signedRoundOff } from "./invoice-model";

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

/**
 * An invoice or bill as a read-only document: a header block (kind, number, date, due date, party, state, payment), the
 * lines with quantity, rate and exact amount, then the subtotal, the round-off, the whole-rupee total and the total in
 * words. Nothing here can change the invoice; corrections live in their own card (reverse, then replace).
 */
export function InvoiceDocument({
  invoice,
  base,
  canViewParty,
}: {
  invoice: InvoiceDetail;
  /** `/companies/<id>`, for the links to the party. */
  base: string;
  canViewParty: boolean;
}) {
  const label = INVOICE_KIND_LABELS[invoice.kind];
  return (
    <article aria-label={`${label} ${invoiceNumberLabel(invoice.number)}`} className="bg-card rounded-lg border">
      <dl className="grid gap-x-8 gap-y-3 border-b px-4 py-4 sm:grid-cols-2 sm:px-5 lg:grid-cols-4">
        <Item label="Document">{label}</Item>
        <Item label="Number">{invoice.number ?? none("Not numbered yet (numbers are given when it is posted)")}</Item>
        <Item label="Date">
          <time dateTime={invoice.date}>{readableDate(invoice.date)}</time>
        </Item>
        <Item label="Due date">
          {invoice.dueDate ? <time dateTime={invoice.dueDate}>{readableDate(invoice.dueDate)}</time> : none("None")}
        </Item>
        <Item label={INVOICE_PARTY_LABELS[invoice.kind]}>
          {canViewParty ? (
            <Link className={linkClass} href={`${base}/parties/${invoice.party.id}`}>
              {invoice.party.name}
            </Link>
          ) : (
            invoice.party.name
          )}
          {invoice.party.active ? null : (
            <>
              {" "}
              <Badge variant="neutral">Inactive</Badge>
            </>
          )}
        </Item>
        {invoice.kind === "purchase" ? (
          <Item label="Supplier bill number">{invoice.partyReference ?? none("None")}</Item>
        ) : null}
        <Item label="Status">
          <InvoiceStateBadges status={invoice.status} reversedBy={invoice.reversedBy} replaces={invoice.replaces} />
        </Item>
        <Item label="Payment">
          <PaymentBadge payment={invoice.payment} />
        </Item>
        <Item label="Posted on">{invoice.postedAt ? readableDateTime(invoice.postedAt) : none("Not posted")}</Item>
        {invoice.gst ? (
          <>
            <Item label="Place of supply (GST)">{gstStateLabel(invoice.gst.place)}</Item>
            <Item label={invoice.kind === "sales" ? "Your GSTIN" : "Your GSTIN (recipient)"}>
              <span className="tabular-nums">{invoice.gst.companyGstin}</span>
              <span className="text-muted-foreground block text-xs font-normal">
                {gstStateLabel(invoice.gst.companyState)}
              </span>
            </Item>
            <Item label={invoice.kind === "sales" ? "Customer GSTIN" : "Supplier GSTIN"}>
              {invoice.gst.partyGstin ? (
                <span className="tabular-nums">{invoice.gst.partyGstin}</span>
              ) : (
                none("None recorded (treated as an unregistered party)")
              )}
              {invoice.gst.partyState ? (
                <span className="text-muted-foreground block text-xs font-normal">
                  {gstStateLabel(invoice.gst.partyState)}
                </span>
              ) : null}
            </Item>
            <Item label="Tax charged as">
              {invoice.gst.interstate ? "IGST (another state)" : "CGST + SGST (same state)"}
            </Item>
          </>
        ) : null}
        <Item label="Notes" wide>
          {invoice.notes ?? none("None")}
        </Item>
      </dl>
      <LinesTable invoice={invoice} />
      {invoice.gst ? <TaxBreakup invoice={invoice} /> : null}
    </article>
  );
}

/** The lines of an invoice with the exact amounts, then the subtotal, round off, total and the total in words. */
function LinesTable({ invoice }: { invoice: InvoiceDetail }) {
  const taxed = invoice.gst !== null;
  const spanBeforeAmount = taxed ? 6 : 5;
  const spanAllColumns = taxed ? 7 : 6; // a column count, not money
  return (
    <div
      // A scrollable region must be keyboard focusable (WCAG 2.1.1); on a phone the table scrolls inside this box.
      tabIndex={0}
      role="region"
      aria-label="Invoice lines"
      className="focus-visible:ring-ring relative overflow-x-auto rounded-b-lg outline-none focus-visible:ring-2 focus-visible:ring-inset"
    >
      <table className="w-full min-w-[38rem] text-left text-[13px]">
        <caption className="sr-only">
          Lines of this {INVOICE_DOCUMENT_TITLES[invoice.kind].toLowerCase()} with amounts
        </caption>
        <thead className="bg-muted/50 text-muted-foreground text-xs font-medium">
          <tr className="h-9">
            <th scope="col" className="w-12 px-4 text-center font-medium">
              Line
            </th>
            <th scope="col" className="px-3 font-medium">
              Description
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
          {invoice.lines.map((l) => (
            <tr key={l.lineNo} className="h-10">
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
              <td className="px-3 text-right whitespace-nowrap tabular-nums">{showQuantity(l.quantity)}</td>
              <td className="px-3 text-right whitespace-nowrap tabular-nums">{showAmount(l.rate)}</td>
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
              <td className="px-3 py-2 break-words">
                {l.ledgerName}
                {l.ledgerActive ? null : (
                  <>
                    {" "}
                    <Badge variant="neutral">Inactive ledger</Badge>
                  </>
                )}
              </td>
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
              {showAmount(invoice.subtotal)}
            </td>
          </tr>
          {taxed ? (
            <tr className="h-9">
              <th scope="row" colSpan={spanBeforeAmount} className="px-4 text-right font-medium">
                Tax (GST)
              </th>
              <td className="px-4 text-right whitespace-nowrap tabular-nums" data-testid="doc-tax">
                {showAmount(invoice.taxTotal)}
              </td>
            </tr>
          ) : null}
          <tr className="h-9">
            <th scope="row" colSpan={spanBeforeAmount} className="px-4 text-right font-medium">
              Round off
            </th>
            <td className="px-4 text-right whitespace-nowrap tabular-nums" data-testid="doc-round-off">
              {signedRoundOff(Money.parse(invoice.roundOff))}
            </td>
          </tr>
          <tr className="h-10 font-semibold">
            <th scope="row" colSpan={spanBeforeAmount} className="px-4 text-right font-semibold">
              Total
            </th>
            <td className="px-4 text-right whitespace-nowrap tabular-nums" data-testid="doc-total">
              {showAmount(invoice.total, true)}
            </td>
          </tr>
          <tr>
            <td
              colSpan={spanAllColumns}
              className="text-muted-foreground px-4 py-2 text-right text-xs"
              data-testid="doc-words"
            >
              {invoice.totalInWords}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

/**
 * The tax summary of a taxed invoice, by rate, as saved (Phase 4; NOT CA-verified): the taxable value and the CGST + SGST or
 * IGST of each rate, then the total tax. Nothing is recomputed here: these are the stored `invoice_tax_lines`.
 */
function TaxBreakup({ invoice }: { invoice: InvoiceDetail }) {
  const gst = invoice.gst;
  if (!gst) return null;
  return (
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
        {gst.taxRounding === "invoice_total_only"
          ? "Worked out once for each rate and rounded half-up to the paisa; only the total was rounded to the whole rupee."
          : "Worked out line by line, each rounded half-up to the paisa; only the total was rounded to the whole rupee."}{" "}
        {gst.interstate
          ? ""
          : "CGST and SGST are each the tax at half the rate, so together they can differ by a paisa from the tax at the full rate. "}
        Saved with the invoice: changing the company or party details later never alters it. Not verified by a Chartered
        Accountant.
      </p>
    </section>
  );
}

/** The postings the database generated from this invoice: what reaches the books. */
export function PostingsCard({ invoice, voucherHref }: { invoice: InvoiceDetail; voucherHref: string | null }) {
  const debitTotal = Money.sum(invoice.postings.map((p) => Money.parse(p.debit)));
  const creditTotal = Money.sum(invoice.postings.map((p) => Money.parse(p.credit)));
  const side = (text: string) => (Money.parse(text).isZero() ? "" : showAmount(text));
  return (
    <section aria-labelledby="postings-heading" className="bg-card rounded-lg border">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b px-4 py-3 sm:px-5">
        <div>
          <h2 id="postings-heading" className="text-[15px] font-semibold">
            Postings in your books
          </h2>
          <p className="text-muted-foreground mt-0.5 text-sm">
            {invoice.status === "posted"
              ? "What this document posted: the database generated these entries from the lines above."
              : "What this draft will post once it is posted. Nothing reaches your books until then."}
          </p>
          {invoice.postings.some((p) => p.kind === "tax") ? (
            <p className="text-muted-foreground mt-0.5 text-sm" data-testid="tax-posting-note">
              The &ldquo;GST&rdquo; lines are the {invoice.kind === "sales" ? "output" : "input"} tax of this document:
              they are part of its total and of the books.
            </p>
          ) : null}
          {invoice.postings.some((p) => p.kind === "stock_cost") ? (
            <p className="text-muted-foreground mt-0.5 text-sm" data-testid="stock-cost-note">
              The &ldquo;System: stock cost&rdquo; lines are the cost of the goods sold, taken from your stock when it
              was posted. They are part of your books but not of the invoice: they are not on the printed copy and not
              in its total.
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
            {invoice.postings.map((p) => (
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

/** Paid and outstanding, from the same oldest-first matching as the ageing report. Only for a posted, not reversed invoice. */
export function PaymentCard({ invoice, ageingHref }: { invoice: InvoiceDetail; ageingHref: string | null }) {
  if (!invoice.payment) return null;
  return (
    <section aria-labelledby="payment-heading" className="bg-card rounded-lg border p-4 sm:p-5">
      <h2 id="payment-heading" className="flex flex-wrap items-center gap-2 text-[15px] font-semibold">
        Payment <PaymentBadge payment={invoice.payment} />
      </h2>
      <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 text-sm">
        <div>
          <dt className="text-muted-foreground text-xs font-medium">
            {invoice.kind === "sales" ? "Received so far" : "Paid so far"}
          </dt>
          <dd className="font-semibold tabular-nums" data-testid="payment-paid">
            {showAmount(invoice.payment.paid, true)}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground text-xs font-medium">Still outstanding</dt>
          <dd className="font-semibold tabular-nums" data-testid="payment-outstanding">
            {showAmount(invoice.payment.outstanding, true)}
          </dd>
        </div>
      </dl>
      <p className="text-muted-foreground mt-3 text-xs">
        Worked out by matching the party&apos;s payments to the oldest invoices first. It is a presentation convention,
        not an allocation recorded in your books.
        {ageingHref ? (
          <>
            {" "}
            <Link className={linkClass} href={ageingHref}>
              Open the ageing report
            </Link>
            .
          </>
        ) : null}
      </p>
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
 * The correction chain of an invoice as a small vertical timeline, oldest first: "Replaces 12" (earlier), this invoice,
 * "Reversed by 14" / "Replaced by 15" (later). The reversal is an ordinary voucher with no invoice page, so it links to the
 * voucher page; a replacement is an invoice again and links to its invoice page.
 */
export function RelatedInvoices({ invoice, base }: { invoice: InvoiceDetail; base: string }) {
  const before: Step[] = [];
  const after: Step[] = [];
  if (invoice.replaces) {
    before.push({
      key: "replaces",
      link: (
        <Link className={linkClass} href={`${base}/invoices/${invoice.replaces.id}`}>
          Replaces {invoiceNumberLabel(invoice.replaces.number)}
        </Link>
      ),
    });
  }
  if (invoice.reversedBy) {
    after.push({
      key: "reversedBy",
      link: (
        <Link className={linkClass} href={`${base}/vouchers/${invoice.reversedBy.id}`}>
          Reversed by voucher {invoiceNumberLabel(invoice.reversedBy.number)}
        </Link>
      ),
      note: invoice.reversedBy.reason ? `Reason: ${invoice.reversedBy.reason}` : undefined,
    });
  }
  if (invoice.replacedBy) {
    after.push({
      key: "replacedBy",
      link: (
        <Link className={linkClass} href={`${base}/invoices/${invoice.replacedBy.id}`}>
          Replaced by {invoice.replacedBy.number ?? "a draft"}
        </Link>
      ),
      note: invoice.replacedBy.status === "draft" ? `${VOUCHER_STATUS_LABELS.draft}: not yet posted` : undefined,
    });
  }
  if (before.length + after.length === 0) return null;

  const steps: Step[] = [
    ...before,
    {
      key: "current",
      current: (
        <>
          This {INVOICE_DOCUMENT_TITLES[invoice.kind].toLowerCase()}{" "}
          {invoice.number ? <span className="text-muted-foreground font-normal">({invoice.number})</span> : null}
        </>
      ),
      note:
        invoice.status === "draft"
          ? `${VOUCHER_STATUS_LABELS.draft}: not yet posted`
          : VOUCHER_STATUS_LABELS[invoice.status],
    },
    ...after,
  ];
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
 * The corrections of a POSTED invoice, in a card of their own: the original is never edited, so a mistake is corrected in
 * two steps (a reversal, then a replacement). Only what this person may do and what is still open is offered; the database
 * re-checks every action. Renders nothing when there is nothing to explain or do.
 */
export function InvoiceCorrections({
  invoice,
  companyId,
  today,
  canReverse,
  canCreate,
}: {
  invoice: InvoiceDetail;
  companyId: string;
  /** Today's date for the reversal, "YYYY-MM-DD" (decided on the server so the first render matches). */
  today: string;
  canReverse: boolean;
  canCreate: boolean;
}) {
  if (invoice.status !== "posted") return null;
  const reversed = invoice.reversedBy !== null;
  const replaced = invoice.replacedBy !== null;
  const canReverseNow = !reversed && canReverse;
  const canReplaceNow = reversed && !replaced && canCreate;
  if (!canReverseNow && !canReplaceNow) return null;
  const noun = INVOICE_DOCUMENT_TITLES[invoice.kind].toLowerCase();

  const steps = [
    {
      key: "reverse",
      title: "Reverse it",
      text: `A mirror voucher with every debit and credit swapped cancels this ${noun} in your books. This ${noun} is kept unchanged.`,
      done: reversed,
    },
    {
      key: "replace",
      title: "Create a replacement draft",
      text: `A new ${noun} draft, pre-filled with the original lines. Fix what was wrong.`,
      done: replaced,
    },
    {
      key: "post",
      title: "Post the replacement",
      text: "It gets its own number and links back to the original.",
      done: invoice.replacedBy?.status === "posted",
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
          A posted {noun} is never edited or deleted: the original and its history are always kept. A mistake is
          corrected with a reversal and a replacement.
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
              <h3 className="text-sm font-semibold">Reverse this {noun}</h3>
              <p className="text-muted-foreground mt-0.5 text-sm">
                Reversing posts a new voucher on the date below. A reversal cannot itself be reversed; correct a mistake
                with a replacement.
              </p>
            </div>
            <InvoiceReverseForm companyId={companyId} voucherId={invoice.id} today={today} noun={noun} />
          </div>
        ) : null}

        {canReplaceNow ? (
          <div className="space-y-3">
            <div>
              <h3 className="text-sm font-semibold">Correct it with a replacement</h3>
              <p className="text-muted-foreground mt-0.5 text-sm">
                This {noun} has been reversed. Create a draft pre-filled with its lines, fix what was wrong, then post
                it.
              </p>
            </div>
            <InvoiceReplacementButton companyId={companyId} voucherId={invoice.id} />
          </div>
        ) : null}
      </div>
    </section>
  );
}
