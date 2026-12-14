import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Fragment } from "react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { Table, TableWrap, Td, Th, THead } from "@/components/ui/table";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { cn } from "@/lib/utils";
import {
  formatAmount,
  getDayBook,
  getReportFormData,
  readableDate,
  readPeriodParams,
  voucherTypeLabel,
  type DayBookVoucher,
  type Period,
} from "@/modules/reports";
import { Amount } from "../_components/amount";
import { ReportFrame } from "../_components/report-frame";
import { AgreeChip, SummaryStrip } from "../_components/summary-strip";
import { getCompanyName } from "../_lib/company-name";
import { LINK_CLASS, reportHref, textParam, voucherHref, type SearchParams } from "../_lib/links";

export const metadata: Metadata = { title: "Day Book" };

const NUM = "px-1.5 text-right align-middle sm:px-3";
const STICKY_HEAD = "sticky top-0 z-20 bg-muted px-3 shadow-[inset_0_-1px_0_var(--border)] print:static";
const FOOT =
  "bg-muted text-foreground sticky bottom-0 z-[1] px-3 align-middle shadow-[inset_0_2px_0_var(--input)] print:static";

/** Consecutive vouchers of one date (the module already returns them oldest first). */
function groupByDate(vouchers: readonly DayBookVoucher[]): { date: string; vouchers: DayBookVoucher[] }[] {
  const groups: { date: string; vouchers: DayBookVoucher[] }[] = [];
  for (const voucher of vouchers) {
    const last = groups[groups.length - 1];
    if (last && last.date === voucher.date) last.vouchers.push(voucher);
    else groups.push({ date: voucher.date, vouchers: [voucher] });
  }
  return groups;
}

/**
 * `companyId` is a SELECTION HINT (TIR-002) and `from` / `to` are untrusted FILTER inputs (TIR-004): the module
 * validates both and verifies membership, `vouchers.view` and `accounts.view` in the database. Every refusal is the
 * same 404.
 */
export default async function DayBookPage({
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
  const book = period ? await getDayBook(user, companyId, period) : null;
  if (period && !book) notFound();

  return (
    <ReportFrame
      companyId={companyId}
      companyName={companyName}
      form={form}
      title="Day Book"
      description="Every posted voucher in the period, oldest first, with its lines."
      path="/day-book"
      from={period?.from ?? textParam(sp, "from")}
      to={period?.to ?? textParam(sp, "to")}
      periodError={requested.kind === "invalid" ? requested.message : null}
      exportHref={period ? reportHref(companyId, "/day-book/export", { from: period.from, to: period.to }) : null}
    >
      {!book || !period ? (
        <EmptyState title={requested.kind === "invalid" ? "Choose a valid period." : "No financial year yet."}>
          {requested.kind === "invalid"
            ? "Fix the dates above and press Show report."
            : "Pick a first and a last date above, or create a financial year first."}
        </EmptyState>
      ) : (
        <section aria-labelledby="day-book-heading" className="space-y-4">
          <div className="space-y-1">
            <h2 id="day-book-heading" className="text-[15px] font-semibold">
              {readableDate(period.from)} to {readableDate(period.to)}
            </h2>
            <p className="text-muted-foreground text-[13px]">
              {book.voucherCount} posted {book.voucherCount === 1 ? "voucher" : "vouchers"}.
            </p>
          </div>

          <SummaryStrip
            label="Day Book summary"
            items={[
              { label: "Vouchers", value: book.voucherCount, hint: "posted in this period" },
              { label: "Debit total", value: formatAmount(book.totalDebit) },
              { label: "Credit total", value: formatAmount(book.totalCredit) },
              {
                label: "Check",
                value: <AgreeChip agree={book.agree} />,
                hint: book.agree ? "Debits equal credits" : "Debits differ from credits",
              },
            ]}
          />

          {book.truncated ? (
            <Alert variant="warning" role="status">
              Showing the first {book.vouchers.length} of {book.voucherCount} vouchers. The totals below cover all of
              them. Choose a shorter period to see the rest, or export the CSV.
            </Alert>
          ) : null}

          {book.agree ? null : (
            <Alert variant="error" role="alert">
              <strong>Totals do not agree.</strong> Debits are {formatAmount(book.totalDebit)} and credits are{" "}
              {formatAmount(book.totalCredit)}. Every posted voucher must balance, so something is wrong with the books:
              do not rely on this report and contact support.
            </Alert>
          )}

          {book.vouchers.length === 0 ? (
            <EmptyState title="No posted vouchers in this period.">
              Drafts do not appear in reports until they are posted.
            </EmptyState>
          ) : (
            <TableWrap className="rounded-lg shadow-none sm:max-h-[min(72vh,54rem)] print:max-h-none print:overflow-visible print:rounded-none print:border-0">
              <Table className="min-w-0 table-fixed text-[13px]">
                <caption className="sr-only">
                  Day Book from {readableDate(period.from)} to {readableDate(period.to)}
                </caption>
                <colgroup>
                  <col />
                  <col className="w-24 sm:w-36" />
                  <col className="w-24 sm:w-36" />
                </colgroup>
                <THead className="bg-transparent">
                  <tr className="h-9">
                    <Th className={STICKY_HEAD}>Particulars</Th>
                    <Th className={cn(STICKY_HEAD, "text-right")}>Debit</Th>
                    <Th className={cn(STICKY_HEAD, "text-right")}>Credit</Th>
                  </tr>
                </THead>
                {groupByDate(book.vouchers).map((day) => (
                  <tbody key={day.date}>
                    <tr className="bg-muted/60 h-9 border-t">
                      <Th scope="rowgroup" colSpan={3} className="px-3 py-1 align-middle text-[13px] font-semibold">
                        {readableDate(day.date)}
                        <span className="text-muted-foreground ml-2 text-xs font-normal">
                          {day.vouchers.length} {day.vouchers.length === 1 ? "voucher" : "vouchers"}
                        </span>
                      </Th>
                    </tr>
                    {day.vouchers.map((voucher) => (
                      <Fragment key={voucher.id}>
                        <tr className="h-9 border-t">
                          <Td colSpan={3} className="px-3 py-1 align-middle">
                            <div className="flex min-w-0 items-baseline gap-x-2">
                              <Link
                                href={voucherHref(companyId, voucher.id)}
                                className={cn(
                                  LINK_CLASS,
                                  "shrink-0 font-medium whitespace-nowrap print:text-foreground",
                                )}
                              >
                                {voucherTypeLabel(voucher.type)} {voucher.number}
                              </Link>
                              {voucher.isYearEndClosing ? (
                                <Badge variant="info" className="shrink-0">
                                  Year-end closing
                                </Badge>
                              ) : null}
                              <span
                                className="text-muted-foreground min-w-0 flex-1 truncate"
                                title={voucher.narration ?? undefined}
                              >
                                {voucher.narration ?? <span className="italic">No narration</span>}
                              </span>
                              <span className="shrink-0 whitespace-nowrap">
                                <span className="text-muted-foreground mr-2 text-xs max-sm:sr-only">Voucher total</span>
                                <Amount value={formatAmount(voucher.debit)} className="font-medium" />
                              </span>
                            </div>
                          </Td>
                        </tr>
                        {voucher.lines.map((line) => (
                          <tr key={line.lineNo} className="hover:bg-muted/40 h-8">
                            <Th
                              scope="row"
                              className="py-1 pr-1 pl-2 align-middle font-normal whitespace-normal sm:pr-3 sm:pl-6"
                            >
                              <span className="flex items-baseline gap-x-1.5 sm:gap-x-2">
                                <span className="text-muted-foreground w-4 shrink-0 text-[11px] font-medium sm:w-5">
                                  {line.debit === "0.00" ? "Cr" : "Dr"}
                                </span>{" "}
                                <span className="min-w-0">
                                  <Link
                                    href={reportHref(companyId, "/ledger", {
                                      ledgerId: line.ledgerId,
                                      from: period.from,
                                      to: period.to,
                                    })}
                                    className={cn(LINK_CLASS, "print:text-foreground")}
                                  >
                                    {line.ledgerName}
                                  </Link>
                                  {line.narration ? (
                                    <span className="text-muted-foreground block text-xs">{line.narration}</span>
                                  ) : null}
                                </span>
                              </span>
                            </Th>
                            <Td className={cn(NUM, "py-1")}>
                              {line.debit === "0.00" ? null : <Amount value={formatAmount(line.debit)} />}
                            </Td>
                            <Td className={cn(NUM, "py-1")}>
                              {line.credit === "0.00" ? null : <Amount value={formatAmount(line.credit)} />}
                            </Td>
                          </tr>
                        ))}
                      </Fragment>
                    ))}
                  </tbody>
                ))}
                <tfoot className="font-semibold">
                  <tr className="h-11">
                    <Th scope="row" className={cn(FOOT, "text-sm")}>
                      Period total
                    </Th>
                    <Td className={cn(FOOT, NUM, "text-sm")}>
                      <Amount value={formatAmount(book.totalDebit)} />
                    </Td>
                    <Td className={cn(FOOT, NUM, "text-sm")}>
                      <Amount value={formatAmount(book.totalCredit)} />
                    </Td>
                  </tr>
                </tfoot>
              </Table>
            </TableWrap>
          )}
        </section>
      )}
    </ReportFrame>
  );
}
