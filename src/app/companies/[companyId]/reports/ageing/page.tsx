import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { FilterChips } from "@/components/ui/data-table";
import { EmptyState } from "@/components/ui/empty-state";
import { Table, TableWrap, TBody, Td, Th, THead } from "@/components/ui/table";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { cn } from "@/lib/utils";
import { getAgeing } from "@/modules/invoices";
import { getReportFormData, readableDate, readAsOnParam, todayInIndia } from "@/modules/reports";
import { ReportFrame } from "../_components/report-frame";
import { getCompanyName } from "../_lib/company-name";
import { LINK_CLASS, reportHref, textParam, type SearchParams } from "../_lib/links";
import { AGEING_KIND_PARAMS, AGEING_WORDS, buildAgeingView, readAgeingKind, type BucketCell } from "./_lib/ageing-view";

export const metadata: Metadata = { title: "Receivables and payables ageing" };

const NUM = "px-3 py-1.5 text-right align-middle whitespace-nowrap tabular-nums";

const Amount = ({ text, zero }: { text: string; zero?: boolean }) => (
  <span className={cn(zero && "text-muted-foreground")}>{text}</span>
);

function BucketCells({ cells, strong }: { cells: BucketCell[]; strong?: boolean }) {
  return (
    <>
      {cells.map((c) => (
        <Td key={c.bucket} className={cn(NUM, strong && "font-semibold")}>
          <Amount text={c.amount} zero={c.zero} />
        </Td>
      ))}
    </>
  );
}

/**
 * Receivables (customers, sales invoices) or payables (suppliers, purchase bills) as at a date, per party, in age buckets
 * from the due date. `companyId` is a SELECTION HINT (TIR-002); `kind` and `asOn` are untrusted FILTER inputs (TIR-004),
 * validated here and again in the module. Membership, `vouchers.view` and `accounts.view` are verified in the database and
 * every refusal is the same 404. The matching of payments to the OLDEST invoices first is a presentation convention, said
 * on the screen; the buckets are default presentation choices (AC-12).
 */
export default async function AgeingPage({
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
  const kindParam = readAgeingKind(sp.kind);
  const kind = AGEING_KIND_PARAMS[kindParam];
  const words = AGEING_WORDS[kind];
  const requested = readAsOnParam(sp);
  const asOn: string | null =
    requested.kind === "ok" ? requested.asOn : requested.kind === "none" ? todayInIndia(new Date()) : null;
  const report = asOn ? await getAgeing(user, companyId, { kind, asOf: asOn }) : null;
  if (asOn && !report) notFound();
  const view = report ? buildAgeingView(report) : null;
  const base = `/companies/${companyId}`;
  const here = (param: string) => reportHref(companyId, "/ageing", { kind: param, asOn: asOn ?? undefined });

  return (
    <ReportFrame
      companyId={companyId}
      companyName={companyName}
      form={form}
      title={`${words.title} ageing`}
      description="Open customer invoices and supplier bills as at a date, grouped by how long they are past their due date."
      path="/ageing"
      asOn={asOn ?? textParam(sp, "asOn")}
      extraParams={{ kind: kindParam }}
      periodError={requested.kind === "invalid" ? requested.message : null}
      exportHref={asOn ? reportHref(companyId, "/ageing/export", { kind: kindParam, asOn }) : null}
    >
      <div className="print:hidden">
        <FilterChips
          label="Choose receivables or payables"
          heading="Show"
          current={kindParam}
          options={[
            { label: "Receivables (customers)", value: "receivables", href: here("receivables") },
            { label: "Payables (suppliers)", value: "payables", href: here("payables") },
          ]}
        />
      </div>

      {!view || !asOn ? (
        <EmptyState title="Choose a valid date.">Fix the date above and press Show report.</EmptyState>
      ) : (
        <section aria-labelledby="ageing-heading" className="space-y-4">
          <div className="space-y-1">
            <h2 id="ageing-heading" className="text-[15px] font-semibold">
              {words.title} as at {readableDate(asOn)}
            </h2>
            <p className="text-muted-foreground max-w-4xl text-[13px] leading-5" data-testid="ageing-rule">
              Payments are matched to the oldest invoices first. Age is counted from the due date (the invoice date when
              there is none). Buckets are default presentation choices. This is a presentation convention, not an
              allocation recorded in your books.
            </p>
            {report?.notesApplied ? (
              <p className="text-muted-foreground max-w-4xl text-[13px] leading-5" data-testid="ageing-notes">
                {kind === "sales" ? "Credit notes" : "Debit notes"} reduce the invoice they are against: an invoice is
                shown at its total less its notes, and one that its notes bring to nothing is not listed.
              </p>
            ) : null}
          </div>

          {view.empty ? (
            <EmptyState title={`Nothing is outstanding as at ${readableDate(asOn)}.`}>
              No posted, unreversed {words.documents} are open on this date, and no {words.party.toLowerCase()} has a
              balance that invoices do not explain.
            </EmptyState>
          ) : (
            <>
              <TableWrap className="rounded-lg shadow-none print:overflow-visible print:rounded-none print:border-0">
                <Table className="min-w-[44rem] text-[13px] print:min-w-0">
                  <caption className="sr-only">
                    {words.title} ageing as at {readableDate(asOn)}, by {words.party.toLowerCase()} and days past due
                  </caption>
                  <THead className="bg-muted">
                    <tr className="h-9">
                      <Th className="px-3">{words.party}</Th>
                      <Th className="px-3 text-right">Outstanding</Th>
                      {view.totals.buckets.map((b) => (
                        <Th key={b.bucket} className="px-3 text-right">
                          {b.label}
                        </Th>
                      ))}
                    </tr>
                  </THead>
                  <TBody>
                    {view.rows.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="text-muted-foreground px-3 py-6 text-center">
                          No {words.documents} are outstanding on this date.
                        </td>
                      </tr>
                    ) : null}
                    {view.rows.map((row) => (
                      <tr key={row.partyId} className="hover:bg-muted/40 h-11">
                        <Th scope="row" className="px-3 py-1.5 align-middle font-normal whitespace-normal">
                          <Link
                            href={`${base}/parties/${row.partyId}`}
                            className={cn(LINK_CLASS, "font-medium print:text-foreground")}
                          >
                            {row.name}
                          </Link>
                          <span className="text-muted-foreground block text-xs print:hidden">
                            <Link href={`${base}/invoices?party=${row.partyId}`} className={LINK_CLASS}>
                              {row.invoiceCount} open {row.invoiceCount === 1 ? "document" : "documents"}: see invoices
                            </Link>
                          </span>
                        </Th>
                        <Td className={cn(NUM, "font-medium")}>{row.outstanding}</Td>
                        <BucketCells cells={row.buckets} />
                      </tr>
                    ))}
                  </TBody>
                  <tfoot className="font-semibold">
                    <tr className="bg-muted h-11 border-t-2">
                      <Th scope="row" className="px-3 text-sm font-semibold whitespace-normal">
                        Total outstanding on invoices
                      </Th>
                      <Td className={cn(NUM, "text-sm")} data-testid="ageing-total-outstanding">
                        {view.totals.outstanding}
                      </Td>
                      <BucketCells cells={view.totals.buckets} strong />
                    </tr>
                    <tr className="bg-muted/60 h-10">
                      <Th scope="row" className="px-3 text-[13px] font-medium whitespace-normal">
                        {view.totals.earlierLabel}
                      </Th>
                      <Td className={NUM} data-testid="ageing-earlier">
                        <Amount text={view.totals.earlier} zero={!view.totals.hasEarlier} />
                      </Td>
                      <td colSpan={5} className="text-muted-foreground px-3 text-xs font-normal">
                        Not explained by invoices: an opening balance, a journal or a payment in advance.
                      </td>
                    </tr>
                    <tr className="bg-muted h-11 border-t">
                      <Th scope="row" className="px-3 text-sm font-semibold whitespace-normal">
                        {words.total}
                      </Th>
                      <Td className={cn(NUM, "text-sm")} data-testid="ageing-balance">
                        {view.totals.balance}
                      </Td>
                      <td colSpan={5} className="text-muted-foreground px-3 text-xs font-normal">
                        The sum of the two lines above: it agrees with your {words.party.toLowerCase()} balances.
                      </td>
                    </tr>
                  </tfoot>
                </Table>
              </TableWrap>

              {view.earlierRows.length > 0 ? (
                <section aria-labelledby="earlier-heading" className="space-y-2">
                  <div className="space-y-0.5">
                    <h3 id="earlier-heading" className="text-sm font-semibold">
                      {view.totals.earlierLabel}, by {words.party.toLowerCase()}
                    </h3>
                    <p className="text-muted-foreground text-[13px]">
                      A minus sign means the {words.party.toLowerCase()} holds a credit.
                    </p>
                  </div>
                  <TableWrap className="rounded-lg shadow-none print:overflow-visible print:rounded-none print:border-0">
                    <Table className="min-w-[22rem] text-[13px] print:min-w-0">
                      <caption className="sr-only">
                        Balances that invoices do not explain, by {words.party.toLowerCase()}
                      </caption>
                      <THead className="bg-muted">
                        <tr className="h-9">
                          <Th className="px-3">{words.party}</Th>
                          <Th className="px-3 text-right">Amount</Th>
                        </tr>
                      </THead>
                      <TBody>
                        {view.earlierRows.map((row) => (
                          <tr key={row.partyId} className="hover:bg-muted/40 h-10">
                            <Th scope="row" className="px-3 py-1.5 align-middle font-normal whitespace-normal">
                              <Link
                                href={`${base}/parties/${row.partyId}`}
                                className={cn(LINK_CLASS, "font-medium print:text-foreground")}
                              >
                                {row.name}
                              </Link>
                            </Th>
                            <Td className={NUM}>{row.amount}</Td>
                          </tr>
                        ))}
                      </TBody>
                    </Table>
                  </TableWrap>
                </section>
              ) : null}
            </>
          )}
        </section>
      )}
    </ReportFrame>
  );
}
