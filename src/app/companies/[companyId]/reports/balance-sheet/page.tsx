import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { EmptyState } from "@/components/ui/empty-state";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import {
  getBalanceSheet,
  getReportFormData,
  MIN_REPORT_DATE,
  PROFIT_LOSS_BROUGHT_FORWARD_LABEL,
  PROFIT_LOSS_CURRENT_LABEL,
  readableDate,
  readAsOnParam,
  todayInIndia,
  type StatementSection,
} from "@/modules/reports";
import { ReportFrame } from "../_components/report-frame";
import { StatementTable, type StatementRowView, type StatementSectionView } from "../_components/statement-table";
import { AgreeChip, SummaryStrip } from "../_components/summary-strip";
import { getCompanyName } from "../_lib/company-name";
import { reportHref, textParam, type SearchParams } from "../_lib/links";
import { naturalView, sizeText, viewText } from "../_lib/view";

export const metadata: Metadata = { title: "Balance Sheet" };

/**
 * `companyId` is a SELECTION HINT (TIR-002); `asOn` is an untrusted FILTER input (TIR-004). Membership,
 * `vouchers.view` and `accounts.view` are verified in the database; every refusal is the same 404.
 */
export default async function BalanceSheetPage({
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
  const requested = readAsOnParam(sp);
  const asOn: string | null =
    requested.kind === "ok" ? requested.asOn : requested.kind === "none" ? todayInIndia(new Date()) : null;
  const bs = asOn ? await getBalanceSheet(user, companyId, { asOn }) : null;
  if (asOn && !bs) notFound();

  // Plain, already formatted data for the table. Links go to the ledger statement over the whole life of the books, so
  // its closing balance is the balance shown here.
  const since = bs?.firstPostingDate ?? MIN_REPORT_DATE;
  const sectionView = (
    section: StatementSection,
    view: { title: string; totalLabel: string; emptyText: string },
    total: string,
    extra: StatementRowView[] = [],
  ): StatementSectionView => ({
    id: section.nature,
    ...view,
    rows: [
      ...section.rows.map((row): StatementRowView => ({
        kind: row.kind,
        id: row.id,
        depth: row.depth,
        name: row.name,
        isActive: row.kind === "ledger" ? row.isActive : undefined,
        href:
          row.kind === "ledger" && asOn
            ? reportHref(companyId, "/ledger", { ledgerId: row.id, from: since, to: asOn })
            : null,
        value: naturalView(row.amount, section.nature),
      })),
      ...extra,
    ],
    total: naturalView(total, section.nature),
  });

  // The two result lines (balance forward, owner rule Q-005): earlier financial years, then this one up to the date.
  const previousProfitHref =
    bs?.firstPostingDate && bs.previousYearsEnd && bs.firstPostingDate <= bs.previousYearsEnd
      ? reportHref(companyId, "/profit-loss", { from: bs.firstPostingDate, to: bs.previousYearsEnd })
      : null;
  const currentFrom = bs ? (bs.yearStart ?? bs.firstPostingDate) : null;
  const currentProfitHref =
    bs && asOn && currentFrom && currentFrom <= asOn
      ? reportHref(companyId, "/profit-loss", { from: currentFrom, to: asOn })
      : null;

  const resultWord =
    bs?.profitAndLossCurrentResult === "profit"
      ? "Profit to date"
      : bs?.profitAndLossCurrentResult === "loss"
        ? "Loss to date"
        : "Profit or loss to date";

  return (
    <ReportFrame
      companyId={companyId}
      companyName={companyName}
      form={form}
      title="Balance Sheet"
      description="Assets, liabilities and capital as at a date, with a check that they agree."
      path="/balance-sheet"
      asOn={asOn ?? textParam(sp, "asOn")}
      periodError={requested.kind === "invalid" ? requested.message : null}
      exportHref={asOn ? reportHref(companyId, "/balance-sheet/export", { asOn }) : null}
      provisional="A management view by account-group class, not a statutory Balance Sheet format. Stock appears only through the Inventory and Cost of Goods Sold ledgers that posted stock movements write to; no separate closing-stock figure is added. Year-end is balance forward and no closing entry is posted: the profit or loss of earlier years and of the current year are two explicit lines under Liabilities and capital. Groups are provisional until your Chartered Accountant confirms them."
    >
      {!bs || !asOn ? (
        <EmptyState title="Choose a valid date.">Fix the date above and press Show report.</EmptyState>
      ) : (
        <section aria-labelledby="bs-heading" className="space-y-4">
          <div className="space-y-1">
            <h2 id="bs-heading" className="text-[15px] font-semibold">
              As at {readableDate(asOn)}
            </h2>
            <p className="text-muted-foreground max-w-4xl text-[13px] leading-5">
              Every posted voucher dated up to and including this date, from all financial years (opening balances are
              ordinary posted journals). Assets are debits minus credits; liabilities and capital are credits minus
              debits; a balance on the other side shows with Dr or Cr. No closing entry is posted at year-end: what
              income minus expenses came to before this financial year is the line {PROFIT_LOSS_BROUGHT_FORWARD_LABEL},
              and the result since the year began is the line {PROFIT_LOSS_CURRENT_LABEL}. This is a management view,
              not a statutory format, and it does not include stock.
            </p>
          </div>

          <SummaryStrip
            label="Balance Sheet summary"
            items={[
              { label: "Total assets", value: viewText(naturalView(bs.assetsTotal, "asset")) },
              {
                label: "Liabilities and capital",
                value: viewText(naturalView(bs.liabilitiesAndCapitalTotal, "liability")),
                hint: "including both profit and loss lines",
              },
              {
                label: resultWord,
                value: sizeText(bs.profitAndLossCurrent),
                hint: "Income minus expenses in this financial year",
              },
              {
                label: "Check",
                value: <AgreeChip agree={bs.agree} />,
                hint: bs.agree ? "Assets equal liabilities and capital" : "Assets and liabilities and capital differ",
              },
            ]}
          />

          {bs.agree ? null : (
            <Alert variant="error" role="alert" className="space-y-1">
              <p>
                <strong>Totals do NOT agree.</strong> Every posted voucher must balance, so something is wrong with the
                books: do not rely on this report and contact support.
              </p>
              <p>
                Total assets {viewText(naturalView(bs.assetsTotal, "asset"))}, total liabilities and capital{" "}
                {viewText(naturalView(bs.liabilitiesAndCapitalTotal, "liability"))}. Difference{" "}
                {viewText(naturalView(bs.difference, "asset"))}.
              </p>
            </Alert>
          )}

          {bs.ledgerCount === 0 ? (
            <EmptyState title="No posted vouchers up to this date.">
              Drafts do not appear in reports until they are posted.
            </EmptyState>
          ) : (
            <StatementTable
              caption={`Balance Sheet as at ${readableDate(asOn)}`}
              sections={[
                sectionView(
                  bs.assets,
                  {
                    title: "Assets",
                    totalLabel: "Total assets",
                    emptyText: "No asset ledger has postings up to this date.",
                  },
                  bs.assetsTotal,
                ),
                sectionView(
                  bs.liabilities,
                  {
                    title: "Liabilities and capital",
                    totalLabel: "Total liabilities and capital",
                    emptyText: "No liability or capital ledger has postings up to this date.",
                  },
                  bs.liabilitiesAndCapitalTotal,
                  [
                    {
                      kind: "line",
                      id: "profit-and-loss-brought-forward",
                      depth: 0,
                      name: PROFIT_LOSS_BROUGHT_FORWARD_LABEL,
                      href: previousProfitHref,
                      hrefLabel: "Earlier years’ profit and loss",
                      value: naturalView(bs.profitAndLossBroughtForward, "liability"),
                    },
                    {
                      kind: "line",
                      id: "profit-and-loss-current",
                      depth: 0,
                      name: PROFIT_LOSS_CURRENT_LABEL,
                      href: currentProfitHref,
                      hrefLabel: "See profit and loss",
                      value: naturalView(bs.profitAndLossCurrent, "liability"),
                    },
                  ],
                ),
              ]}
            />
          )}

          {bs.agree ? (
            <p className="text-muted-foreground text-[13px]">
              Total assets {viewText(naturalView(bs.assetsTotal, "asset"))} equal total liabilities and capital{" "}
              {viewText(naturalView(bs.liabilitiesAndCapitalTotal, "liability"))}.
            </p>
          ) : null}
        </section>
      )}
    </ReportFrame>
  );
}
