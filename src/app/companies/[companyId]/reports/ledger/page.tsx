import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { Table, TableWrap, TBody, Td, Th, THead } from "@/components/ui/table";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { cn } from "@/lib/utils";
import {
  formatAmount,
  getLedgerStatement,
  getReportFormData,
  PROFIT_LOSS_BROUGHT_FORWARD_LABEL,
  readableDate,
  readLedgerParam,
  readPeriodParams,
  voucherTypeLabel,
  type Period,
} from "@/modules/reports";
import { Amount, Balance } from "../_components/amount";
import { ReportFrame } from "../_components/report-frame";
import { SummaryStrip } from "../_components/summary-strip";
import { getCompanyName } from "../_lib/company-name";
import { LINK_CLASS, reportHref, textParam, voucherHref, type SearchParams } from "../_lib/links";
import { balanceView } from "../_lib/view";

export const metadata: Metadata = { title: "Ledger statement" };

const NUM = "px-3 py-1.5 text-right align-middle";
const STICKY_HEAD = "sticky top-0 z-20 bg-muted px-3 shadow-[inset_0_-1px_0_var(--border)] print:static";
const FOOT = "bg-muted text-foreground sticky z-[1] align-middle px-3 print:static";

/**
 * `companyId` is a SELECTION HINT (TIR-002); `ledgerId`, `from` and `to` are untrusted TARGET / FILTER inputs
 * (TIR-004): validated here and in the module, and the ledger is looked up INSIDE the verified company, so another
 * company's ledger id is the same 404 as a missing one.
 */
export default async function LedgerStatementPage({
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
  const ledgerParam = readLedgerParam(sp);
  const period: Period | null =
    requested.kind === "ok" ? requested.period : requested.kind === "none" ? form.defaultPeriod : null;
  const statement =
    period && ledgerParam.kind === "ok"
      ? await getLedgerStatement(user, companyId, { ledgerId: ledgerParam.ledgerId, from: period.from, to: period.to })
      : null;
  if (period && ledgerParam.kind === "ok" && !statement) notFound();

  return (
    <ReportFrame
      companyId={companyId}
      companyName={companyName}
      form={form}
      title="Ledger statement"
      description="One ledger over a period: its posted lines in order with a running balance."
      path="/ledger"
      from={period?.from ?? textParam(sp, "from")}
      to={period?.to ?? textParam(sp, "to")}
      periodError={requested.kind === "invalid" ? requested.message : null}
      exportHref={
        period && statement
          ? reportHref(companyId, "/ledger/export", { ledgerId: statement.ledger.id, from: period.from, to: period.to })
          : null
      }
      ledger={{ id: ledgerParam.kind === "ok" ? ledgerParam.ledgerId : "" }}
    >
      {ledgerParam.kind === "invalid" ? (
        <Alert variant="error" role="alert">
          Choose a ledger from the list.
        </Alert>
      ) : null}
      {!statement || !period ? (
        <EmptyState title="Choose a ledger and a period.">
          {form.ledgers.length === 0
            ? "This company has no ledgers yet. Create some under Accounts first."
            : "Pick a ledger above and press Show report."}
        </EmptyState>
      ) : (
        <section aria-labelledby="statement-heading" className="space-y-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <h2 id="statement-heading" className="text-[15px] font-semibold">
                {statement.ledger.name}
              </h2>
              {statement.ledger.isActive ? null : <Badge variant="neutral">Inactive</Badge>}
            </div>
            <p className="text-muted-foreground text-[13px]">
              {statement.ledger.groupName}
              {statement.ledger.code ? ` · ${statement.ledger.code}` : ""} · {readableDate(period.from)} to{" "}
              {readableDate(period.to)} · {statement.lineCount} posted {statement.lineCount === 1 ? "line" : "lines"}
            </p>
          </div>

          <SummaryStrip
            label="Ledger statement summary"
            items={[
              {
                label: "Opening",
                value: <Balance value={balanceView(statement.opening)} />,
                hint: "before this period",
              },
              { label: "Debit total", value: formatAmount(statement.periodDebit) },
              { label: "Credit total", value: formatAmount(statement.periodCredit) },
              {
                label: "Closing",
                value: <Balance value={balanceView(statement.closing)} />,
                hint: "end of this period",
              },
            ]}
          />

          {statement.openingStartsAt ? (
            <p className="text-muted-foreground max-w-4xl text-[13px] leading-5">
              Income and expense ledgers start each financial year at zero, so this opening counts only postings from{" "}
              {readableDate(statement.openingStartsAt)}. What earlier years posted here is part of the Trial
              Balance&apos;s line {PROFIT_LOSS_BROUGHT_FORWARD_LABEL}.
            </p>
          ) : null}

          {statement.truncated ? (
            <Alert variant="warning" role="status">
              Showing the first {statement.lines.length} of {statement.lineCount} lines. The totals and the closing
              balance cover all of them. Choose a shorter period to see the rest, or export the CSV.
            </Alert>
          ) : null}
          {statement.consistent ? null : (
            <Alert variant="error" role="alert">
              <strong>The running balances do not agree with the totals.</strong> Do not rely on this statement and
              contact support.
            </Alert>
          )}

          <TableWrap className="rounded-lg shadow-none sm:max-h-[min(72vh,54rem)] print:max-h-none print:overflow-visible print:rounded-none print:border-0">
            <Table className="text-[13px]">
              <caption className="sr-only">
                Statement of {statement.ledger.name} from {readableDate(period.from)} to {readableDate(period.to)}
              </caption>
              <THead className="bg-transparent">
                <tr className="h-9">
                  <Th className={STICKY_HEAD}>Date</Th>
                  <Th className={STICKY_HEAD}>Voucher</Th>
                  <Th className={STICKY_HEAD}>Narration</Th>
                  <Th className={cn(STICKY_HEAD, "text-right")}>Debit</Th>
                  <Th className={cn(STICKY_HEAD, "text-right")}>Credit</Th>
                  <Th className={cn(STICKY_HEAD, "text-right")}>Balance</Th>
                </tr>
              </THead>
              <TBody>
                <tr className="bg-muted/50 h-10">
                  <Th scope="row" colSpan={5} className="px-3 py-1.5 align-middle font-medium whitespace-normal">
                    Opening balance{" "}
                    <span className="text-muted-foreground font-normal">
                      from earlier postings; entered opening balances are not available yet
                    </span>
                  </Th>
                  <Td className={cn(NUM, "font-medium")}>
                    <Balance value={balanceView(statement.opening)} />
                  </Td>
                </tr>
                {statement.lines.map((line, index) => {
                  const narration = [line.narration, line.lineNarration].filter(Boolean).join(" - ");
                  return (
                    <tr key={`${line.voucherId}-${index}`} className="hover:bg-muted/50 h-10">
                      <Th scope="row" className="px-3 py-1.5 align-middle font-normal">
                        {readableDate(line.date)}
                      </Th>
                      <Td className="px-3 py-1.5 align-middle whitespace-nowrap">
                        <Link
                          href={voucherHref(companyId, line.voucherId)}
                          className={cn(LINK_CLASS, "print:text-foreground")}
                        >
                          {voucherTypeLabel(line.voucherType)} {line.voucherNumber}
                        </Link>
                        {line.isYearEndClosing ? (
                          <Badge variant="info" className="ml-2">
                            Year-end closing
                          </Badge>
                        ) : null}
                      </Td>
                      <Td className="max-w-[13rem] px-3 py-1.5 align-middle xl:max-w-[26rem]">
                        <span className="block truncate" title={narration || undefined}>
                          {line.narration ?? <span className="text-muted-foreground italic">No narration</span>}
                        </span>
                        {line.lineNarration ? (
                          <span className="text-muted-foreground block truncate text-xs" title={narration}>
                            {line.lineNarration}
                          </span>
                        ) : null}
                      </Td>
                      <Td className={NUM}>
                        {line.debit === "0.00" ? null : <Amount value={formatAmount(line.debit)} />}
                      </Td>
                      <Td className={NUM}>
                        {line.credit === "0.00" ? null : <Amount value={formatAmount(line.credit)} />}
                      </Td>
                      <Td className={NUM}>
                        <Balance value={balanceView(line.balance)} />
                      </Td>
                    </tr>
                  );
                })}
              </TBody>
              <tfoot className="font-semibold">
                <tr className="h-11">
                  <Th
                    scope="row"
                    colSpan={3}
                    className={cn(FOOT, "bottom-11 text-sm shadow-[inset_0_2px_0_var(--input)]")}
                  >
                    Period total
                  </Th>
                  <Td className={cn(FOOT, NUM, "bottom-11 text-sm shadow-[inset_0_2px_0_var(--input)]")}>
                    <Amount value={formatAmount(statement.periodDebit)} />
                  </Td>
                  <Td className={cn(FOOT, NUM, "bottom-11 text-sm shadow-[inset_0_2px_0_var(--input)]")}>
                    <Amount value={formatAmount(statement.periodCredit)} />
                  </Td>
                  <Td className={cn(FOOT, "bottom-11 shadow-[inset_0_2px_0_var(--input)]")} />
                </tr>
                <tr className="h-11">
                  <Th scope="row" colSpan={5} className={cn(FOOT, "bottom-0 text-sm")}>
                    Closing balance
                  </Th>
                  <Td className={cn(FOOT, NUM, "bottom-0 text-sm")}>
                    <Balance value={balanceView(statement.closing)} />
                  </Td>
                </tr>
              </tfoot>
            </Table>
          </TableWrap>
          <p className="text-muted-foreground text-xs">
            Dr is a debit balance and Cr is a credit balance. The opening balance is the net of every posted voucher
            before {readableDate(period.from)}; an entered opening balance is not available yet.
          </p>
        </section>
      )}
    </ReportFrame>
  );
}
