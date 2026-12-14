import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Icon } from "@/components/icons";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { gstStateLabel } from "@/lib/gst/states";
import { displayRate, Money } from "@/lib/money";
import {
  getInvoice,
  INVOICE_DOCUMENT_TITLES,
  INVOICE_PARTY_LABELS,
  invoiceNumberLabel,
  NO_GST_NOTE,
} from "@/modules/invoices";
import { readableDate, VOUCHER_STATUS_LABELS } from "@/modules/vouchers";
import { PrintButton } from "../../../reports/_components/print-button";
import { showAmount, showQuantity } from "../../format";
import { signedRoundOff } from "../../invoice-model";

export const metadata: Metadata = { title: "Print invoice" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CELL = "border-b border-foreground/20 px-1 py-1.5 align-top sm:px-2";

/**
 * The printable invoice or bill (AC-13). `companyId` and `voucherId` are a SELECTION HINT and a TARGET (tenant-input reviews
 * TIR-002 / TIR-004): membership and `vouchers.view` are verified in the database, which resolves the invoice inside the
 * verified company; anything else is the same generic 404. The page names the company (no tax identifier and no address:
 * none is specified, CA-08), the document, its number, dates, party, lines, subtotal, round off, total, the total in words
 * and the sentence that no GST is applied. Everything around it (top bar, sidebar, breadcrumbs, the toolbar below) is
 * hidden when printing. A draft prints too and says "Draft".
 *
 * A TAXED document (Phase 4, D-065; `invoice.gst` is set: the company was Regular with a GSTIN and a line carried a rate) prints
 * a different layout from the same saved data: a sales invoice is titled "Tax Invoice", and every taxed document shows the
 * supplier's and the recipient's GSTIN and state, the place of supply, an HSN/SAC and rate on each line, the tax summary by
 * rate (CGST + SGST or IGST), the tax, the round off and the total, and the total in words. The layout and wording are NOT
 * verified by a Chartered Accountant. An untaxed document prints exactly as before.
 */
export default async function PrintInvoicePage({
  params,
}: {
  params: Promise<{ companyId: string; voucherId: string }>;
}) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId, voucherId } = await params;
  if (!UUID.test(voucherId)) notFound();
  const view = await getInvoice(user, companyId, voucherId);
  if (!view) notFound();
  const { invoice, companyName } = view;
  const gst = invoice.gst;
  const title = gst && invoice.kind === "sales" ? "Tax Invoice" : INVOICE_DOCUMENT_TITLES[invoice.kind];
  // With GST the line table has two more columns (HSN/SAC and rate) before the amount, and the party block names the GSTINs.
  const spanBeforeAmount = gst ? 6 : 4;
  const stateWord =
    invoice.status === "draft"
      ? VOUCHER_STATUS_LABELS.draft
      : invoice.status === "discarded"
        ? "Discarded draft"
        : invoice.reversedBy
          ? "Reversed"
          : null;

  return (
    <div className="space-y-4 print:space-y-0">
      <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <Link
          href={`/companies/${companyId}/invoices/${invoice.id}`}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring -ml-1 inline-flex items-center gap-0.5 rounded-sm px-1 text-[13px] underline-offset-4 outline-none hover:underline focus-visible:ring-2"
        >
          <Icon name="chevron-left" className="size-3.5" /> Back to the {title.toLowerCase()}
        </Link>
        <PrintButton />
      </div>

      <article
        aria-label={`${title} ${invoiceNumberLabel(invoice.number)}, printable`}
        className="bg-card mx-auto w-full max-w-3xl space-y-6 rounded-lg border p-4 sm:p-8 print:max-w-none print:rounded-none print:border-0 print:bg-transparent print:p-0"
      >
        <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 border-b pb-4 print:border-foreground/40">
          <div className="min-w-0">
            <p className="text-lg font-semibold break-words" data-testid="print-company">
              {companyName}
            </p>
            {gst ? (
              <p className="text-sm" data-testid="print-supplier">
                {invoice.kind === "sales" ? "GSTIN" : "Recipient GSTIN"}:{" "}
                <span className="font-medium tabular-nums" data-testid="print-company-gstin">
                  {gst.companyGstin}
                </span>
                , {gstStateLabel(gst.companyState)}
              </p>
            ) : null}
            <h1 className="mt-1 text-2xl font-semibold tracking-tight" data-testid="print-title">
              {title}
            </h1>
            {stateWord ? (
              <p className="mt-1 text-sm font-semibold tracking-wide uppercase" data-testid="print-state">
                {stateWord}
              </p>
            ) : null}
          </div>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted-foreground">Number</dt>
            <dd className="font-medium" data-testid="print-number">
              {invoiceNumberLabel(invoice.number)}
            </dd>
            <dt className="text-muted-foreground">Date</dt>
            <dd className="font-medium">{readableDate(invoice.date)}</dd>
            <dt className="text-muted-foreground">Due date</dt>
            <dd className="font-medium">{invoice.dueDate ? readableDate(invoice.dueDate) : "—"}</dd>
          </dl>
        </header>

        <section aria-label="Party" className="text-sm">
          <p className="text-muted-foreground text-xs font-medium">{INVOICE_PARTY_LABELS[invoice.kind]}</p>
          <p className="text-base font-semibold break-words">{invoice.party.name}</p>
          {gst ? (
            <>
              <p className="mt-0.5" data-testid="print-party-gstin">
                {invoice.kind === "sales" ? "Customer GSTIN" : "Supplier GSTIN"}:{" "}
                {gst.partyGstin ? (
                  <span className="font-medium tabular-nums">{gst.partyGstin}</span>
                ) : (
                  <span className="text-muted-foreground">none recorded (unregistered)</span>
                )}
                {gst.partyState ? `, ${gstStateLabel(gst.partyState)}` : ""}
              </p>
              <p className="mt-0.5" data-testid="print-place">
                Place of supply: <span className="font-medium">{gstStateLabel(gst.place)}</span>
              </p>
            </>
          ) : null}
          {invoice.kind === "purchase" && invoice.partyReference ? (
            <p className="text-muted-foreground mt-0.5">
              Supplier bill number: <span className="text-foreground font-medium">{invoice.partyReference}</span>
            </p>
          ) : null}
        </section>

        <div className="overflow-x-auto print:overflow-visible">
          <table className="w-full border-collapse text-left text-xs sm:text-[13px]">
            <caption className="sr-only">Lines of this {title.toLowerCase()}</caption>
            <thead>
              <tr className="border-y border-foreground/40">
                <th scope="col" className="w-6 px-1 py-1.5 text-center font-semibold sm:w-10 sm:px-2">
                  #
                </th>
                <th scope="col" className="px-1 py-1.5 font-semibold sm:px-2">
                  Description
                </th>
                {gst ? (
                  <th scope="col" className="px-1 py-1.5 font-semibold whitespace-nowrap sm:px-2">
                    HSN/SAC
                  </th>
                ) : null}
                <th scope="col" className="px-1 py-1.5 text-right font-semibold whitespace-nowrap sm:px-2">
                  <span aria-hidden="true" className="sm:hidden">
                    Qty
                  </span>
                  <span className="sr-only sm:not-sr-only">Quantity</span>
                </th>
                <th scope="col" className="px-1 py-1.5 text-right font-semibold whitespace-nowrap sm:px-2">
                  Rate<span className="sr-only sm:not-sr-only"> (₹)</span>
                </th>
                {gst ? (
                  <th scope="col" className="px-1 py-1.5 text-right font-semibold whitespace-nowrap sm:px-2">
                    Tax rate
                  </th>
                ) : null}
                <th scope="col" className="px-1 py-1.5 text-right font-semibold whitespace-nowrap sm:px-2">
                  {gst ? "Taxable value" : "Amount"}
                  <span className="sr-only sm:not-sr-only"> (₹)</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {invoice.lines.map((l) => (
                <tr key={l.lineNo}>
                  <td className={`${CELL} text-center tabular-nums`}>{l.lineNo}</td>
                  <td className={`${CELL} break-words`}>{l.description}</td>
                  {gst ? <td className={`${CELL} whitespace-nowrap tabular-nums`}>{l.hsnSac ?? "—"}</td> : null}
                  <td className={`${CELL} text-right whitespace-nowrap tabular-nums`}>{showQuantity(l.quantity)}</td>
                  <td className={`${CELL} text-right whitespace-nowrap tabular-nums`}>{showAmount(l.rate)}</td>
                  {gst ? (
                    <td className={`${CELL} text-right whitespace-nowrap tabular-nums`}>
                      {l.taxRatePercent ? `${displayRate(l.taxRatePercent)}%` : "—"}
                    </td>
                  ) : null}
                  <td className={`${CELL} text-right whitespace-nowrap tabular-nums`}>{showAmount(l.amount)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row" colSpan={spanBeforeAmount} className="px-1 py-1.5 text-right font-medium sm:px-2">
                  {gst ? "Taxable value" : "Subtotal"}
                </th>
                <td
                  className="px-1 py-1.5 text-right whitespace-nowrap tabular-nums sm:px-2"
                  data-testid="print-subtotal"
                >
                  {showAmount(invoice.subtotal)}
                </td>
              </tr>
              {gst ? (
                <tr>
                  <th scope="row" colSpan={spanBeforeAmount} className="px-1 py-1.5 text-right font-medium sm:px-2">
                    Tax ({gst.interstate ? "IGST" : "CGST + SGST"})
                  </th>
                  <td
                    className="px-1 py-1.5 text-right whitespace-nowrap tabular-nums sm:px-2"
                    data-testid="print-tax-total"
                  >
                    {showAmount(invoice.taxTotal)}
                  </td>
                </tr>
              ) : null}
              <tr>
                <th scope="row" colSpan={spanBeforeAmount} className="px-1 py-1.5 text-right font-medium sm:px-2">
                  Round off
                </th>
                <td
                  className="px-1 py-1.5 text-right whitespace-nowrap tabular-nums sm:px-2"
                  data-testid="print-round-off"
                >
                  {signedRoundOff(Money.parse(invoice.roundOff))}
                </td>
              </tr>
              <tr className="border-t border-foreground/40 text-base font-semibold">
                <th scope="row" colSpan={spanBeforeAmount} className="px-1 py-2 text-right font-semibold sm:px-2">
                  Total
                </th>
                <td className="px-1 py-2 text-right whitespace-nowrap tabular-nums sm:px-2" data-testid="print-total">
                  {showAmount(invoice.total, true)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>

        {gst ? (
          <section aria-label="Tax summary" className="text-xs sm:text-[13px]" data-testid="print-tax-summary">
            <h2 className="mb-1 text-sm font-semibold">Tax summary</h2>
            <div className="overflow-x-auto print:overflow-visible">
              <table className="w-full border-collapse text-left">
                <caption className="sr-only">Tax by rate: taxable value, CGST, SGST and IGST</caption>
                <thead>
                  <tr className="border-y border-foreground/40">
                    <th scope="col" className="px-1 py-1.5 font-semibold sm:px-2">
                      Rate
                    </th>
                    <th scope="col" className="px-1 py-1.5 text-right font-semibold sm:px-2">
                      Taxable value (₹)
                    </th>
                    <th scope="col" className="px-1 py-1.5 text-right font-semibold sm:px-2">
                      CGST (₹)
                    </th>
                    <th scope="col" className="px-1 py-1.5 text-right font-semibold sm:px-2">
                      SGST (₹)
                    </th>
                    <th scope="col" className="px-1 py-1.5 text-right font-semibold sm:px-2">
                      IGST (₹)
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {gst.rows.map((r) => (
                    <tr key={r.ratePercent} data-testid={`print-tax-row-${displayRate(r.ratePercent)}`}>
                      <td className={CELL}>{displayRate(r.ratePercent)}%</td>
                      <td className={`${CELL} text-right whitespace-nowrap tabular-nums`}>{showAmount(r.taxable)}</td>
                      <td className={`${CELL} text-right whitespace-nowrap tabular-nums`}>{showAmount(r.cgst)}</td>
                      <td className={`${CELL} text-right whitespace-nowrap tabular-nums`}>{showAmount(r.sgst)}</td>
                      <td className={`${CELL} text-right whitespace-nowrap tabular-nums`}>{showAmount(r.igst)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ) : null}

        <p className="text-sm font-medium" data-testid="print-words">
          {invoice.totalInWords}
        </p>

        <footer className="border-t pt-3 text-xs print:border-foreground/40">
          {gst ? (
            <p data-testid="print-gst-note-taxed">
              {gst.interstate
                ? "Tax is charged as IGST at the full rate because the place of supply is another state."
                : "Tax is charged as CGST and SGST, each at half the rate, because the place of supply is the supplier's state."}{" "}
              {gst.taxRounding === "invoice_total_only"
                ? "Tax is worked out once for each rate and rounded half-up to the paisa; only the total is rounded to the whole rupee."
                : "Tax is worked out line by line, each rounded half-up to the paisa; only the total is rounded to the whole rupee."}{" "}
              The layout and wording of this document are not verified by a Chartered Accountant.
            </p>
          ) : (
            <p data-testid="print-gst-note">{NO_GST_NOTE}</p>
          )}
        </footer>
      </article>
    </div>
  );
}
