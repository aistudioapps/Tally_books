import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Table, TableWrap, TBody, Td, Th, THead } from "@/components/ui/table";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { displayRate } from "@/lib/money";
import { cn } from "@/lib/utils";
import {
  getGstReport,
  GST_FILES,
  gstFileName,
  NOT_CA_VERIFIED_NOTE,
  NOT_GSTN_FORMAT_LABEL,
  WORKING_PAPER_LABEL,
  type GstFile,
  type GstRateTotals,
  type GstReport,
  type GstSideTotals,
} from "@/modules/gst";
import { formatAmount, getReportFormData, readableDate, readPeriodParams, type Period } from "@/modules/reports";
import { PrintButton } from "../_components/print-button";
import { ReportFrame } from "../_components/report-frame";
import { SummaryStrip } from "../_components/summary-strip";
import { getCompanyName } from "../_lib/company-name";
import { reportHref, textParam, type SearchParams } from "../_lib/links";

export const metadata: Metadata = { title: "GST working paper" };

const FILE_TEXT: Readonly<Record<GstFile, { title: string; text: string }>> = {
  "sales-register": {
    title: "Sales register",
    text: "Every outward invoice and reversal, one row per rate, with the customer, GSTIN, place of supply, taxable value and tax.",
  },
  "purchase-register": {
    title: "Purchase register",
    text: "The same for bills: tax as recorded on the bills of suppliers.",
  },
  "unregistered-summary": {
    title: "Rate and state summary, buyers without a GSTIN",
    text: "Outward supplies to buyers who have no GSTIN on the invoice, summed by place of supply and rate.",
  },
  "hsn-summary": {
    title: "HSN or SAC summary",
    text: "Outward taxed lines grouped by HSN or SAC, unit and rate, with quantity and taxable value.",
  },
  totals: {
    title: "Totals (3B-style)",
    text: "Outward and inward totals split by taxed and 0% lines, and the net, in the manner of a return summary.",
  },
};

const REPORT_NOTE =
  "From posted invoices and bills only. An invoice counts in the period of its own date; a reversed invoice counts again, with the opposite sign, in the period of its reversal voucher's date, which is when the GST ledgers move. Tax on a line with no rate, and on any invoice saved before the company became Regular with a GSTIN, is not here. Input tax is shown as recorded on bills: no input-credit rule is applied and nothing here says what can be claimed.";

function Figure({ value, testId }: { value: string; testId?: string }) {
  return <span data-testid={testId}>{formatAmount(value)}</span>;
}

/** One table of tax by rate with a total row. */
function RateTable({
  caption,
  testId,
  rows,
  total,
}: {
  caption: string;
  testId: string;
  rows: readonly GstRateTotals[];
  total: GstSideTotals;
}) {
  return (
    <TableWrap className="rounded-lg shadow-none">
      <Table aria-label={caption} className="text-[13px]" data-testid={testId}>
        <THead>
          <tr>
            <Th className="px-3 py-2 text-xs">Rate</Th>
            <Th className="px-3 py-2 text-right text-xs">Taxable value</Th>
            <Th className="px-3 py-2 text-right text-xs">CGST</Th>
            <Th className="px-3 py-2 text-right text-xs">SGST</Th>
            <Th className="px-3 py-2 text-right text-xs">IGST</Th>
            <Th className="px-3 py-2 text-right text-xs">Total tax</Th>
          </tr>
        </THead>
        <TBody>
          {rows.length === 0 ? (
            <tr>
              <Td colSpan={6} className="text-muted-foreground px-3 py-3">
                Nothing in this period.
              </Td>
            </tr>
          ) : (
            rows.map((r) => (
              <tr key={r.ratePercent} data-testid={`${testId}-${displayRate(r.ratePercent)}`}>
                <Td className="px-3 py-2 align-middle tabular-nums">{displayRate(r.ratePercent)}%</Td>
                <Td className="px-3 py-2 text-right align-middle tabular-nums">{formatAmount(r.taxable)}</Td>
                <Td className="px-3 py-2 text-right align-middle tabular-nums">{formatAmount(r.cgst)}</Td>
                <Td className="px-3 py-2 text-right align-middle tabular-nums">{formatAmount(r.sgst)}</Td>
                <Td className="px-3 py-2 text-right align-middle tabular-nums">{formatAmount(r.igst)}</Td>
                <Td className="px-3 py-2 text-right align-middle tabular-nums">{formatAmount(r.tax)}</Td>
              </tr>
            ))
          )}
          <tr className="bg-muted/40 font-semibold">
            <Td className="px-3 py-2">Total</Td>
            <Td className="px-3 py-2 text-right tabular-nums" data-testid={`${testId}-taxable`}>
              {formatAmount(total.taxable)}
            </Td>
            <Td className="px-3 py-2 text-right tabular-nums" data-testid={`${testId}-cgst`}>
              {formatAmount(total.cgst)}
            </Td>
            <Td className="px-3 py-2 text-right tabular-nums" data-testid={`${testId}-sgst`}>
              {formatAmount(total.sgst)}
            </Td>
            <Td className="px-3 py-2 text-right tabular-nums" data-testid={`${testId}-igst`}>
              {formatAmount(total.igst)}
            </Td>
            <Td className="px-3 py-2 text-right tabular-nums" data-testid={`${testId}-tax`}>
              {formatAmount(total.tax)}
            </Td>
          </tr>
        </TBody>
      </Table>
    </TableWrap>
  );
}

function Report({ companyId, report, period }: { companyId: string; report: GstReport; period: Period }) {
  const { outward, inward, net } = report;
  return (
    <>
      <SummaryStrip
        label="GST summary"
        items={[
          {
            label: "Output tax",
            value: <Figure value={outward.total.tax} testId="gst-output-tax" />,
            hint: "On sales invoices",
          },
          {
            label: "Input tax",
            value: <Figure value={inward.total.tax} testId="gst-input-tax" />,
            hint: "As recorded on bills",
          },
          {
            label: "Output less input",
            value: <Figure value={net.tax} testId="gst-net-tax" />,
            hint: "Before any input-credit rule",
          },
          {
            label: "Documents",
            value: outward.invoices + inward.invoices,
            hint: `${outward.reversals + inward.reversals} reversal(s)`,
          },
        ]}
      />

      <section aria-labelledby="gst-outward-heading" className="space-y-2">
        <h3 id="gst-outward-heading" className="text-[15px] font-semibold">
          Outward supplies (sales invoices) by rate
        </h3>
        <RateTable
          caption="Outward supplies by rate"
          testId="gst-outward"
          rows={outward.byRate}
          total={outward.total}
        />
        <p className="text-muted-foreground text-[13px]">
          {outward.invoices} invoice(s) and {outward.reversals} reversal(s) in the period.
        </p>
        {outward.notes + outward.noteReversals > 0 ? (
          <p className="text-muted-foreground text-[13px]" data-testid="gst-outward-notes">
            {outward.notes} credit note(s) are in these figures, as negative amounts
            {outward.noteReversals > 0 ? `; ${outward.noteReversals} note reversal(s) add them back` : ""}.
          </p>
        ) : null}
      </section>

      <section aria-labelledby="gst-inward-heading" className="space-y-2">
        <h3 id="gst-inward-heading" className="text-[15px] font-semibold">
          Inward supplies (purchase bills) by rate
        </h3>
        <RateTable caption="Inward supplies by rate" testId="gst-inward" rows={inward.byRate} total={inward.total} />
        <p className="text-muted-foreground text-[13px]">
          {inward.invoices} bill(s) and {inward.reversals} reversal(s) in the period.
        </p>
        {inward.notes + inward.noteReversals > 0 ? (
          <p className="text-muted-foreground text-[13px]" data-testid="gst-inward-notes">
            {inward.notes} debit note(s) are in these figures, as negative amounts
            {inward.noteReversals > 0 ? `; ${inward.noteReversals} note reversal(s) add them back` : ""}.
          </p>
        ) : null}
      </section>

      <section aria-labelledby="gst-net-heading" className="space-y-2">
        <h3 id="gst-net-heading" className="text-[15px] font-semibold">
          Net tax (output less input)
        </h3>
        <TableWrap className="rounded-lg shadow-none">
          <Table aria-label="Net tax" className="text-[13px]" data-testid="gst-net">
            <THead>
              <tr>
                <Th className="px-3 py-2 text-right text-xs">CGST</Th>
                <Th className="px-3 py-2 text-right text-xs">SGST</Th>
                <Th className="px-3 py-2 text-right text-xs">IGST</Th>
                <Th className="px-3 py-2 text-right text-xs">Total</Th>
              </tr>
            </THead>
            <TBody>
              <tr>
                <Td className="px-3 py-2 text-right tabular-nums" data-testid="gst-net-cgst">
                  {formatAmount(net.cgst)}
                </Td>
                <Td className="px-3 py-2 text-right tabular-nums" data-testid="gst-net-sgst">
                  {formatAmount(net.sgst)}
                </Td>
                <Td className="px-3 py-2 text-right tabular-nums" data-testid="gst-net-igst">
                  {formatAmount(net.igst)}
                </Td>
                <Td className="px-3 py-2 text-right font-semibold tabular-nums" data-testid="gst-net-total">
                  {formatAmount(net.tax)}
                </Td>
              </tr>
            </TBody>
          </Table>
        </TableWrap>
        <p className="text-muted-foreground text-[13px]">
          A negative figure means the tax on bills was more than the tax on sales in the period. Nothing here says what
          is payable or what can be claimed.
        </p>
      </section>

      {report.ledgerCheck ? (
        <section aria-labelledby="gst-check-heading" className="space-y-2">
          <h3 id="gst-check-heading" className="text-[15px] font-semibold">
            Check against the six GST ledgers
          </h3>
          <TableWrap className="rounded-lg shadow-none">
            <Table aria-label="GST ledger check" className="text-[13px]" data-testid="gst-ledger-check">
              <THead>
                <tr>
                  <Th className="px-3 py-2 text-xs">Ledger</Th>
                  <Th className="px-3 py-2 text-right text-xs">This report</Th>
                  <Th className="px-3 py-2 text-right text-xs">Ledger movement</Th>
                  <Th className="px-3 py-2 text-right text-xs">Difference</Th>
                </tr>
              </THead>
              <TBody>
                {report.ledgerCheck.map((row) => (
                  <tr key={row.label}>
                    <Td className="px-3 py-2">{row.label}</Td>
                    <Td className="px-3 py-2 text-right tabular-nums">{formatAmount(row.report)}</Td>
                    <Td className="px-3 py-2 text-right tabular-nums">{formatAmount(row.ledger)}</Td>
                    <Td className="px-3 py-2 text-right tabular-nums">{formatAmount(row.difference)}</Td>
                  </tr>
                ))}
              </TBody>
            </Table>
          </TableWrap>
          <p className="text-muted-foreground text-[13px]">
            A difference means something other than an invoice or its reversal was posted to a GST ledger in the period
            (for example a journal).{" "}
            <Link
              className="text-primary underline underline-offset-4"
              href={`/companies/${companyId}/reports/day-book?from=${period.from}&to=${period.to}`}
            >
              Open the Day Book
            </Link>{" "}
            for the period.
          </p>
        </section>
      ) : (
        <Alert variant="info" className="px-3 py-2 text-[13px]" data-testid="gst-ledgers-missing">
          The six GST ledgers are not chosen yet, so there is nothing to check against.{" "}
          <Link
            className="text-primary font-medium underline underline-offset-4"
            href={`/companies/${companyId}/settings/gst`}
          >
            Choose them in GST settings
          </Link>
          .
        </Alert>
      )}

      {report.untaxedInvoices.sales + report.untaxedInvoices.purchase > 0 ? (
        <p className="text-muted-foreground text-[13px]" data-testid="gst-untaxed">
          Not in these figures: {report.untaxedInvoices.sales} posted sales invoice(s) and{" "}
          {report.untaxedInvoices.purchase} posted purchase bill(s) of the period that carry no tax at all.
        </p>
      ) : null}
    </>
  );
}

/**
 * The GST working paper (Phase 4, D-065): outward and inward tax by rate from POSTED invoices and bills, and the net. "Working
 * paper, not a return": it is not in the GSTN's format and nothing is filed from it. `companyId` is a SELECTION HINT (TIR-002);
 * `from` / `to` are untrusted FILTER inputs (TIR-004/TIR-072). Membership, `vouchers.view` and `accounts.view` are verified in
 * the database; every refusal is the same 404. The CSV working papers are offered only with the scope "tax invoices and return
 * working papers". Not verified by a Chartered Accountant.
 */
export default async function GstReportPage({
  params,
  searchParams,
}: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const [form, companyName] = await Promise.all([getReportFormData(user, companyId), getCompanyName(user, companyId)]);
  if (!form) notFound();

  const sp = await searchParams;
  const requested = readPeriodParams(sp);
  const period: Period | null =
    requested.kind === "ok" ? requested.period : requested.kind === "none" ? form.defaultPeriod : null;
  const view = period ? await getGstReport(user, companyId, period) : null;
  if (period && !view) notFound();
  const withReturns = view?.scope === "tax_invoice_plus_returns";

  return (
    <ReportFrame
      companyId={companyId}
      companyName={companyName}
      form={form}
      title="GST working paper"
      description="Output and input tax by rate for a period, from posted invoices and bills."
      path="/gst"
      from={period?.from ?? textParam(sp, "from")}
      to={period?.to ?? textParam(sp, "to")}
      periodError={requested.kind === "invalid" ? requested.message : null}
      exportHref={null}
      provisional={`${WORKING_PAPER_LABEL}. ${NOT_CA_VERIFIED_NOTE}`}
    >
      {!period || !view ? (
        <EmptyState title={requested.kind === "invalid" ? "Choose a valid period." : "No financial year yet."}>
          {requested.kind === "invalid"
            ? "Fix the dates above and press Show report."
            : "Pick a first and a last date above, or create a financial year first."}
        </EmptyState>
      ) : !view.available ? (
        <EmptyState title="This report is available once the company is a Regular taxpayer with a GSTIN.">
          Until then every invoice is a plain invoice with no tax. Record the registration in{" "}
          <Link
            className="text-primary font-medium underline underline-offset-4"
            href={`/companies/${companyId}/settings/gst`}
          >
            GST settings
          </Link>
          .
        </EmptyState>
      ) : view.tooLarge || !view.report ? (
        <EmptyState title="That period has too many rows to show.">Choose a shorter period.</EmptyState>
      ) : (
        <section aria-labelledby="gst-heading" className="space-y-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="gst-heading" className="text-[15px] font-semibold">
                {readableDate(period.from)} to {readableDate(period.to)}
              </h2>
              <Badge variant="warning" data-testid="gst-working-paper-label">
                {WORKING_PAPER_LABEL}
              </Badge>
            </div>
            <p className="text-muted-foreground max-w-4xl text-[13px] leading-5">{REPORT_NOTE}</p>
          </div>

          <div className="print:hidden">
            <PrintButton />
          </div>

          <Report companyId={companyId} report={view.report} period={period} />

          {withReturns ? (
            <section aria-labelledby="gst-papers-heading" className="space-y-2 print:hidden" data-testid="gst-papers">
              <div className="flex flex-wrap items-center gap-2">
                <h3 id="gst-papers-heading" className="text-[15px] font-semibold">
                  CSV working papers
                </h3>
                <Badge variant="warning">{NOT_GSTN_FORMAT_LABEL}</Badge>
              </div>
              <p className="text-muted-foreground max-w-4xl text-[13px]">
                For your Chartered Accountant to work from. They are not the file the GST portal accepts and nothing is
                filed or uploaded. Each starts with that label and the period.
              </p>
              <ul className="grid gap-3 sm:grid-cols-2">
                {GST_FILES.map((file) => (
                  <li key={file} className="bg-card flex items-start justify-between gap-3 rounded-lg border p-3">
                    <div className="min-w-0 space-y-0.5">
                      <p className="text-sm font-semibold">{FILE_TEXT[file].title}</p>
                      <p className="text-muted-foreground text-[13px]">{FILE_TEXT[file].text}</p>
                    </div>
                    <a
                      href={reportHref(companyId, "/gst/export", { file, from: period.from, to: period.to })}
                      download={gstFileName(file, period)}
                      data-testid={`gst-csv-${file}`}
                      className={cn(buttonVariants({ variant: "outline" }), "h-11 shrink-0 sm:h-9")}
                    >
                      Download CSV
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          ) : (
            <p className="text-muted-foreground text-[13px] print:hidden" data-testid="gst-csv-hidden">
              The CSV working papers are off: the company&apos;s GST scope is &quot;tax invoices only&quot;. Change it
              on the{" "}
              <Link
                className="text-primary font-medium underline underline-offset-4"
                href={`/companies/${companyId}/settings`}
              >
                Settings page
              </Link>
              .
            </p>
          )}
        </section>
      )}
    </ReportFrame>
  );
}
