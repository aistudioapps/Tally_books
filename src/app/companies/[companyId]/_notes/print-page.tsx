import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Icon } from "@/components/icons";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { gstStateLabel } from "@/lib/gst/states";
import { displayRate, Money } from "@/lib/money";
import { getNote, NOTE_SLUGS, NOTE_STRUCTURE_NOTE, NOTE_WORDS, type NoteKind } from "@/modules/credit-debit-notes";
import { readableDate, VOUCHER_STATUS_LABELS } from "@/modules/vouchers";
import { PrintButton } from "../reports/_components/print-button";
import { showAmount, showQuantity } from "../invoices/format";
import { signedRoundOff } from "../invoices/invoice-model";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CELL = "border-b border-foreground/20 px-1 py-1.5 align-top sm:px-2";

/**
 * The printable credit or debit note. `companyId` and `voucherId` are a SELECTION HINT and a TARGET (tenant-input review
 * TIR-078): membership and `vouchers.view` are verified in the database, which resolves the note inside the verified company;
 * anything else (or a note of the other kind) is the same generic 404. The page names the company (no address: none is specified,
 * CA-08), the document, its number, date, the invoice or bill it is against, the party, the reason, the lines, the subtotal, the
 * tax, the round off, the total and the total in words. Everything around it (top bar, sidebar, breadcrumbs, the toolbar below)
 * is hidden when printing. A draft prints too and says "Draft". The layout and wording are NOT verified by a Chartered
 * Accountant, and the page never calls the note compliant.
 */
export async function NotePrintPage({
  kind,
  params,
}: {
  kind: NoteKind;
  params: Promise<{ companyId: string; voucherId: string }>;
}) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId, voucherId } = await params;
  if (!UUID.test(voucherId)) notFound();
  const view = await getNote(user, companyId, voucherId);
  if (!view || view.note.kind !== kind) notFound();
  const { note, companyName } = view;
  const words = NOTE_WORDS[kind];
  const gst = note.gst;
  // With GST the line table has two more columns (HSN/SAC and rate) before the amount.
  const spanBeforeAmount = gst ? 6 : 4;
  const stateWord =
    note.status === "draft"
      ? VOUCHER_STATUS_LABELS.draft
      : note.status === "discarded"
        ? "Discarded draft"
        : note.reversedBy
          ? "Reversed"
          : null;

  return (
    <div className="space-y-4 print:space-y-0">
      <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <Link
          href={`/companies/${companyId}/${NOTE_SLUGS[kind]}/${note.id}`}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring -ml-1 inline-flex items-center gap-0.5 rounded-sm px-1 text-[13px] underline-offset-4 outline-none hover:underline focus-visible:ring-2"
        >
          <Icon name="chevron-left" className="size-3.5" /> Back to the {words.noun}
        </Link>
        <PrintButton />
      </div>

      <article
        aria-label={`${words.title} ${note.number ?? "draft"}, printable`}
        className="bg-card mx-auto w-full max-w-3xl space-y-6 rounded-lg border p-4 sm:p-8 print:max-w-none print:rounded-none print:border-0 print:bg-transparent print:p-0"
      >
        <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 border-b pb-4 print:border-foreground/40">
          <div className="min-w-0">
            <p className="text-lg font-semibold break-words" data-testid="print-company">
              {companyName}
            </p>
            {gst ? (
              <p className="text-sm" data-testid="print-supplier">
                {kind === "credit_note" ? "GSTIN" : "Recipient GSTIN"}:{" "}
                <span className="font-medium tabular-nums" data-testid="print-company-gstin">
                  {gst.companyGstin}
                </span>
                , {gstStateLabel(gst.companyState)}
              </p>
            ) : null}
            <h1 className="mt-1 text-2xl font-semibold tracking-tight" data-testid="print-title">
              {words.title}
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
              {note.number ?? "—"}
            </dd>
            <dt className="text-muted-foreground">Date</dt>
            <dd className="font-medium">{readableDate(note.date)}</dd>
            <dt className="text-muted-foreground">Against</dt>
            <dd className="font-medium" data-testid="print-original">
              {words.originalTitle} {note.original.number ?? "—"} ({readableDate(note.original.date)})
            </dd>
          </dl>
        </header>

        <section aria-label="Party" className="text-sm">
          <p className="text-muted-foreground text-xs font-medium">{words.party}</p>
          <p className="text-base font-semibold break-words">{note.party.name}</p>
          {gst ? (
            <>
              <p className="mt-0.5" data-testid="print-party-gstin">
                {words.party} GSTIN:{" "}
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
          <p className="text-muted-foreground mt-2 break-words">
            Reason:{" "}
            <span className="text-foreground" data-testid="print-reason">
              {note.reason}
            </span>
          </p>
        </section>

        <div className="overflow-x-auto print:overflow-visible">
          <table className="w-full border-collapse text-left text-xs sm:text-[13px]">
            <caption className="sr-only">Lines of this {words.noun}</caption>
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
              {note.lines.map((l) => (
                <tr key={l.lineNo}>
                  <td className={`${CELL} text-center tabular-nums`}>{l.lineNo}</td>
                  <td className={`${CELL} break-words`}>
                    {l.description}
                    {l.mode === "amount" ? <span className="block text-xs">Allowance</span> : null}
                  </td>
                  {gst ? <td className={`${CELL} whitespace-nowrap tabular-nums`}>{l.hsnSac ?? "—"}</td> : null}
                  <td className={`${CELL} text-right whitespace-nowrap tabular-nums`}>
                    {l.quantity ? showQuantity(l.quantity) : "—"}
                  </td>
                  <td className={`${CELL} text-right whitespace-nowrap tabular-nums`}>
                    {l.rate ? showAmount(l.rate) : "—"}
                  </td>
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
                  {showAmount(note.subtotal)}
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
                    {showAmount(note.taxTotal)}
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
                  {signedRoundOff(Money.parse(note.roundOff))}
                </td>
              </tr>
              <tr className="border-t border-foreground/40 text-base font-semibold">
                <th scope="row" colSpan={spanBeforeAmount} className="px-1 py-2 text-right font-semibold sm:px-2">
                  Total
                </th>
                <td className="px-1 py-2 text-right whitespace-nowrap tabular-nums sm:px-2" data-testid="print-total">
                  {showAmount(note.total, true)}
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
          {note.totalInWords}
        </p>

        <footer className="border-t pt-3 text-xs print:border-foreground/40">
          <p data-testid="print-note-footer">{NOTE_STRUCTURE_NOTE}</p>
        </footer>
      </article>
    </div>
  );
}
