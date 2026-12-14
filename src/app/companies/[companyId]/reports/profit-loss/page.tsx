import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { Icon } from "@/components/icons";
import { EmptyState } from "@/components/ui/empty-state";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import {
  getProfitAndLoss,
  getReportFormData,
  readableDate,
  readPeriodParams,
  type Period,
  type StatementSection,
} from "@/modules/reports";
import { ReportFrame } from "../_components/report-frame";
import { StatementTable, type StatementSectionView } from "../_components/statement-table";
import { SummaryStrip } from "../_components/summary-strip";
import { getCompanyName } from "../_lib/company-name";
import { reportHref, textParam, type SearchParams } from "../_lib/links";
import { naturalView, sizeText, viewText } from "../_lib/view";

export const metadata: Metadata = { title: "Profit and Loss" };

/**
 * `companyId` is a SELECTION HINT (TIR-002); `from` / `to` are untrusted FILTER inputs (TIR-004). Membership,
 * `vouchers.view` and `accounts.view` are verified in the database; every refusal is the same 404.
 */
export default async function ProfitLossPage({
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
  const pl = period ? await getProfitAndLoss(user, companyId, period) : null;
  if (period && !pl) notFound();

  // Plain, already formatted data for the table: names, drill-down links and Indian-grouped natural amounts.
  const sectionView = (
    section: StatementSection,
    view: { title: string; totalLabel: string; emptyText: string },
  ): StatementSectionView => ({
    id: section.nature,
    ...view,
    rows: section.rows.map((row) => ({
      kind: row.kind,
      id: row.id,
      depth: row.depth,
      name: row.name,
      isActive: row.kind === "ledger" ? row.isActive : undefined,
      href:
        row.kind === "ledger" && period
          ? reportHref(companyId, "/ledger", { ledgerId: row.id, from: period.from, to: period.to })
          : null,
      value: naturalView(row.amount, section.nature),
    })),
    total: naturalView(section.total, section.nature),
  });

  const resultWord = pl?.result === "profit" ? "Net profit" : pl?.result === "loss" ? "Net loss" : "Net profit or loss";
  const resultIcon = pl?.result === "profit" ? "trending-up" : pl?.result === "loss" ? "trending-down" : null;

  return (
    <ReportFrame
      companyId={companyId}
      companyName={companyName}
      form={form}
      title="Profit and Loss"
      description="Income and expenses by account group for a period, with the net profit or loss."
      path="/profit-loss"
      from={period?.from ?? textParam(sp, "from")}
      to={period?.to ?? textParam(sp, "to")}
      periodError={requested.kind === "invalid" ? requested.message : null}
      exportHref={period ? reportHref(companyId, "/profit-loss/export", { from: period.from, to: period.to }) : null}
      provisional="A management view by account-group class, not a statutory Profit and Loss format. Stock appears only through the Inventory and Cost of Goods Sold ledgers that posted stock movements write to; no separate closing-stock figure is added. Groups are provisional until your Chartered Accountant confirms them."
    >
      {!pl || !period ? (
        <EmptyState title={requested.kind === "invalid" ? "Choose a valid period." : "No financial year yet."}>
          {requested.kind === "invalid"
            ? "Fix the dates above and press Show report."
            : "Pick a first and a last date above, or create a financial year first."}
        </EmptyState>
      ) : (
        <section aria-labelledby="pl-heading" className="space-y-4">
          <div className="space-y-1">
            <h2 id="pl-heading" className="text-[15px] font-semibold">
              {readableDate(period.from)} to {readableDate(period.to)}
            </h2>
            <p className="text-muted-foreground max-w-4xl text-[13px] leading-5">
              Ledgers of income and expense groups that have posted vouchers in this period. Income is credits minus
              debits and expenses are debits minus credits; a balance on the other side shows with Dr or Cr. Net profit
              is income minus expenses. This is a management view, not a statutory format, and it does not include
              stock.
            </p>
          </div>

          <SummaryStrip
            label="Profit and Loss summary"
            items={[
              { label: "Total income", value: viewText(naturalView(pl.income.total, "income")) },
              { label: "Total expenses", value: viewText(naturalView(pl.expenses.total, "expense")) },
              {
                label: resultWord,
                value: (
                  <span className="inline-flex items-center gap-1.5">
                    {resultIcon ? <Icon name={resultIcon} className="text-muted-foreground size-4 shrink-0" /> : null}
                    {sizeText(pl.net)}
                  </span>
                ),
                hint: "Income minus expenses",
              },
              { label: "Ledgers", value: pl.ledgerCount, hint: "with postings in the period" },
            ]}
          />

          {pl.ledgerCount === 0 ? (
            <EmptyState title="No posted income or expense in this period.">
              Drafts do not appear in reports until they are posted.
            </EmptyState>
          ) : (
            <StatementTable
              caption={`Profit and Loss from ${readableDate(period.from)} to ${readableDate(period.to)}`}
              sections={[
                sectionView(pl.income, {
                  title: "Income",
                  totalLabel: "Total income",
                  emptyText: "No income ledger has postings in this period.",
                }),
                sectionView(pl.expenses, {
                  title: "Expenses",
                  totalLabel: "Total expenses",
                  emptyText: "No expense ledger has postings in this period.",
                }),
              ]}
              closing={[
                {
                  label: (
                    <>
                      {resultWord} <span className="text-muted-foreground font-normal">(income minus expenses)</span>
                    </>
                  ),
                  value: { amount: sizeText(pl.net), side: "" },
                },
              ]}
            />
          )}

          <p className="text-muted-foreground text-[13px]">
            Total income {viewText(naturalView(pl.income.total, "income"))} less total expenses{" "}
            {viewText(naturalView(pl.expenses.total, "expense"))}:{" "}
            {pl.result === "nil"
              ? "no profit and no loss."
              : `${pl.result === "profit" ? "net profit" : "net loss"} of ${sizeText(pl.net)}.`}
          </p>
        </section>
      )}
    </ReportFrame>
  );
}
