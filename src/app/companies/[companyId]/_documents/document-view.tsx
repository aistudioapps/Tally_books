import Link from "next/link";
import type { ReactNode } from "react";
import {
  DOCUMENT_KIND_LABELS,
  DOCUMENT_PARTY_LABELS,
  DOCUMENT_SLUGS,
  DOCUMENT_STATUS_LABELS,
  type DocumentKind,
} from "@/components/documents/document-pure";
import { Badge } from "@/components/ui/badge";
import { gstStateLabel } from "@/lib/gst/states";
import { displayRate, Money } from "@/lib/money";
import { cn } from "@/lib/utils";
import { documentNumberLabel, type DocumentDetail } from "@/modules/business-documents";
import { readableDate, readableDateTime } from "@/modules/vouchers";
import { showAmount, showQuantity } from "../invoices/format";
import { signedRoundOff } from "../invoices/invoice-model";
import { DocumentStateBadges } from "./document-badges";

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
 * A quotation, sales order or purchase order as a read-only document: a header block (kind, number, dates, party, state, and
 * the GST details when the document is taxed), the lines with quantity, rate and exact amount, then the subtotal, the tax, the
 * round-off, the whole-rupee total and the total in words. The amounts are display only: nothing here is a tax invoice and
 * nothing reaches the books. Nothing on this page can change the document; the actions live in their own cards.
 */
export function DocumentSheet({
  document: doc,
  base,
  canViewParty,
}: {
  document: DocumentDetail;
  /** `/companies/<id>`, for the links to the party. */
  base: string;
  canViewParty: boolean;
}) {
  const label = DOCUMENT_KIND_LABELS[doc.kind];
  const quote = doc.kind === "quotation";
  return (
    <article aria-label={`${label} ${documentNumberLabel(doc.number)}`} className="bg-card rounded-lg border">
      <dl className="grid gap-x-8 gap-y-3 border-b px-4 py-4 sm:grid-cols-2 sm:px-5 lg:grid-cols-4">
        <Item label="Document">{label}</Item>
        <Item label="Number">{doc.number ?? none("Not numbered yet (the number is given when it is issued)")}</Item>
        <Item label="Date">
          <time dateTime={doc.date}>{readableDate(doc.date)}</time>
        </Item>
        <Item label={quote ? "Valid until" : "Delivery date"}>
          {(quote ? doc.validUntil : doc.deliveryDate) ? (
            <time dateTime={(quote ? doc.validUntil : doc.deliveryDate) ?? undefined}>
              {readableDate((quote ? doc.validUntil : doc.deliveryDate) ?? "")}
            </time>
          ) : (
            none("None")
          )}
        </Item>
        <Item label={DOCUMENT_PARTY_LABELS[doc.kind]}>
          {canViewParty ? (
            <Link className={linkClass} href={`${base}/parties/${doc.party.id}`}>
              {doc.party.name}
            </Link>
          ) : (
            doc.party.name
          )}
          {doc.party.active ? null : (
            <>
              {" "}
              <Badge variant="neutral">Inactive</Badge>
            </>
          )}
        </Item>
        <Item label="Status">
          <DocumentStateBadges status={doc.status} revises={doc.revises !== null} />
        </Item>
        <Item label="Issued on">{doc.issuedAt ? readableDateTime(doc.issuedAt) : none("Not issued")}</Item>
        {doc.statusReason ? <Item label="Reason">{doc.statusReason}</Item> : null}
        {doc.gst ? (
          <>
            <Item label="Place of supply (GST)">{gstStateLabel(doc.gst.place)}</Item>
            <Item label="Your GSTIN">
              <span className="tabular-nums">{doc.gst.companyGstin}</span>
              <span className="text-muted-foreground block text-xs font-normal">
                {gstStateLabel(doc.gst.companyState)}
              </span>
            </Item>
            <Item label={doc.kind === "purchase_order" ? "Supplier GSTIN" : "Customer GSTIN"}>
              {doc.gst.partyGstin ? (
                <span className="tabular-nums">{doc.gst.partyGstin}</span>
              ) : (
                none("None recorded (treated as an unregistered party)")
              )}
              {doc.gst.partyState ? (
                <span className="text-muted-foreground block text-xs font-normal">
                  {gstStateLabel(doc.gst.partyState)}
                </span>
              ) : null}
            </Item>
            <Item label="Tax shown as">{doc.gst.interstate ? "IGST (another state)" : "CGST + SGST (same state)"}</Item>
          </>
        ) : null}
        <Item label="Notes" wide>
          {doc.notes ?? none("None")}
        </Item>
      </dl>
      <LinesTable document={doc} />
      {doc.gst ? <TaxBreakup document={doc} /> : null}
    </article>
  );
}

/** The lines of a document with the exact amounts, then the subtotal, tax, round off, total and the total in words. */
function LinesTable({ document: doc }: { document: DocumentDetail }) {
  const taxed = doc.gst !== null;
  const spanBeforeAmount = taxed ? 5 : 4;
  const spanAllColumns = taxed ? 6 : 5; // a column count, not money
  return (
    <div
      // A scrollable region must be keyboard focusable (WCAG 2.1.1); on a phone the table scrolls inside this box.
      tabIndex={0}
      role="region"
      aria-label="Document lines"
      className="focus-visible:ring-ring relative overflow-x-auto rounded-b-lg outline-none focus-visible:ring-2 focus-visible:ring-inset"
    >
      <table className="w-full min-w-[34rem] text-left text-[13px]">
        <caption className="sr-only">Lines of this {DOCUMENT_KIND_LABELS[doc.kind].toLowerCase()} with amounts</caption>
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
            <th scope="col" className="px-4 text-right font-medium whitespace-nowrap">
              Amount (₹)
            </th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {doc.lines.map((l) => (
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
              {showAmount(doc.subtotal)}
            </td>
          </tr>
          {taxed ? (
            <tr className="h-9">
              <th scope="row" colSpan={spanBeforeAmount} className="px-4 text-right font-medium">
                Tax (GST)
              </th>
              <td className="px-4 text-right whitespace-nowrap tabular-nums" data-testid="doc-tax">
                {showAmount(doc.taxTotal)}
              </td>
            </tr>
          ) : null}
          <tr className="h-9">
            <th scope="row" colSpan={spanBeforeAmount} className="px-4 text-right font-medium">
              Round off
            </th>
            <td className="px-4 text-right whitespace-nowrap tabular-nums" data-testid="doc-round-off">
              {signedRoundOff(Money.parse(doc.roundOff))}
            </td>
          </tr>
          <tr className="h-10 font-semibold">
            <th scope="row" colSpan={spanBeforeAmount} className="px-4 text-right font-semibold">
              Total
            </th>
            <td className="px-4 text-right whitespace-nowrap tabular-nums" data-testid="doc-total">
              {showAmount(doc.total, true)}
            </td>
          </tr>
          <tr>
            <td
              colSpan={spanAllColumns}
              className="text-muted-foreground px-4 py-2 text-right text-xs"
              data-testid="doc-words"
            >
              {doc.totalInWords}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

/**
 * The tax summary of a taxed document, by rate, as saved (NOT CA-verified): the taxable value and the CGST + SGST or IGST of
 * each rate. Nothing is recomputed here: these are the stored rows. Display only.
 */
function TaxBreakup({ document: doc }: { document: DocumentDetail }) {
  const gst = doc.gst;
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
        Saved with the document: changing the company or party details later never alters it. Shown for your reference
        only: it is not a tax invoice. Not verified by a Chartered Accountant.
      </p>
    </section>
  );
}

/**
 * How a document is tied to the others: the earlier version it revises, the revision of it, and the invoice or bill draft
 * created from it. Each link opens the other document (or the invoice page). Renders nothing for a document with no links.
 */
export function DocumentLinks({
  document: doc,
  base,
  kind,
}: {
  document: DocumentDetail;
  base: string;
  kind: DocumentKind;
}) {
  const slug = DOCUMENT_SLUGS[kind];
  const noun = DOCUMENT_KIND_LABELS[kind].toLowerCase();
  const steps: { key: string; node: ReactNode; note?: string }[] = [];
  if (doc.revises) {
    steps.push({
      key: "revises",
      node: (
        <Link className={linkClass} href={`${base}/${slug}/${doc.revises.id}`}>
          Revises {documentNumberLabel(doc.revises.number)}
        </Link>
      ),
      note: DOCUMENT_STATUS_LABELS[doc.revises.status],
    });
  }
  if (doc.revisedBy) {
    steps.push({
      key: "revisedBy",
      node: (
        <Link className={linkClass} href={`${base}/${slug}/${doc.revisedBy.id}`}>
          Revised by {doc.revisedBy.number ?? "a draft"}
        </Link>
      ),
      note:
        doc.revisedBy.status === "draft"
          ? "Draft: not yet issued. Issuing it supersedes this one."
          : DOCUMENT_STATUS_LABELS[doc.revisedBy.status],
    });
  }
  if (doc.converted) {
    const invoiceNoun = doc.kind === "purchase_order" ? "purchase bill" : "sales invoice";
    steps.push({
      key: "converted",
      node: (
        <Link className={linkClass} href={`${base}/invoices/${doc.converted.id}`}>
          {doc.converted.number ? `${invoiceNoun} ${doc.converted.number}` : `${invoiceNoun} draft`}
        </Link>
      ),
      note: doc.converted.discarded
        ? "That draft was discarded, so another can be created."
        : doc.converted.status === "draft"
          ? "Draft: not yet posted. Nothing has reached your books."
          : "Posted from this document.",
    });
  }
  if (steps.length === 0) return null;
  return (
    <section aria-labelledby="links-heading" className="bg-card rounded-lg border p-4 sm:p-5">
      <h2 id="links-heading" className="text-[15px] font-semibold">
        Related documents
      </h2>
      <p className="text-muted-foreground mt-0.5 text-xs">
        How this {noun} is tied to others. Each earlier version is kept exactly as it was.
      </p>
      <ul className="mt-3 space-y-2">
        {steps.map((s) => (
          <li key={s.key} className="text-sm">
            {s.node}
            {s.note ? <p className="text-muted-foreground mt-0.5 text-xs break-words">{s.note}</p> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
