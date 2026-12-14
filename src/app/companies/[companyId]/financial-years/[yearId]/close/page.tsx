import { randomUUID } from "node:crypto";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { Table, TableWrap, TBody, Td, Th, THead } from "@/components/ui/table";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { cn } from "@/lib/utils";
import {
  BALANCE_FORWARD_STATEMENT,
  formatAmount,
  getYearEndView,
  MAX_CLOSING_LEDGERS,
  PROFIT_LOSS_BROUGHT_FORWARD_LABEL,
  readableDate,
  type YearEndCheck,
} from "@/modules/reports";
import { RetentionSection } from "../../../audit/_retention/retention-section";
import { Amount, Balance } from "../../../reports/_components/amount";
import { LINK_CLASS, reportHref, voucherHref } from "../../../reports/_lib/links";
import { balanceView } from "../../../reports/_lib/view";
import { CloseYearForm } from "./close-year-form";
import { LockYearForm } from "./lock-year-form";

export const metadata: Metadata = { title: "Year-end" };

/**
 * Year-end for ONE financial year: a read-only checklist, a preview of what carries forward and the lock button.
 * `companyId` and `yearId` are SELECTION HINTS / a TARGET (TIR-002, TIR-004): membership, `fy.manage`, `vouchers.view`
 * and `accounts.view` are verified in the database and every refusal (also a year of another company) is the same 404.
 * Year-end is "balance forward" (owner rule, Q-005) by default: nothing is posted here. A company that chose
 * `close_to_reserves` in Settings (D-061) sees the closing journal preview instead, and the one button posts that journal
 * and locks the year together.
 */
export default async function YearEndPage({ params }: { params: Promise<{ companyId: string; yearId: string }> }) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId, yearId } = await params;
  const view = await getYearEndView(user, companyId, yearId);
  if (!view) notFound();

  const { year, nextYear, suggestion, checks, carryForward, trialBalance, closing } = view;
  const base = `/companies/${companyId}`;
  const range = { from: year.startDate, to: year.endDate };
  const query = (extra: Record<string, string>) => new URLSearchParams({ ...extra, ...range }).toString();

  /** Where to go to fix a failed check (only offered while the check fails). */
  const fixFor = (check: YearEndCheck): { href: string; label: string } | null => {
    if (check.passed) return null;
    switch (check.key) {
      case "drafts":
        return { href: `${base}/vouchers?${query({ status: "draft" })}`, label: "Review the drafts" };
      case "invoice-drafts":
        return { href: `${base}/invoices?${query({ status: "draft" })}`, label: "Review the invoice drafts" };
      case "trial-balance":
        return { href: reportHref(companyId, "/trial-balance", range), label: "Open the Trial Balance" };
      case "next-year": {
        if (!suggestion) return { href: `${base}/financial-years`, label: "Open Financial years" };
        const prefill = new URLSearchParams({
          label: suggestion.label,
          startDate: suggestion.startDate,
          endDate: suggestion.endDate,
        });
        return { href: `${base}/financial-years?${prefill.toString()}`, label: "Create the next financial year" };
      }
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title={`Year-end for ${year.label}`}
        back={{ href: `${base}/financial-years`, label: "Back to financial years" }}
        description={`${readableDate(year.startDate)} to ${readableDate(year.endDate)}`}
        meta={
          <Badge variant={year.status === "open" ? "success" : "warning"} className="capitalize">
            {year.status}
          </Badge>
        }
      />

      {closing ? (
        <Alert variant="info">
          <p className="font-medium">This company closes each year to reserves.</p>
          <p className="text-muted-foreground mt-1 text-[13px]">
            A closing journal dated {readableDate(year.endDate)} brings every income and expense ledger of the year to
            zero and moves the result to a reserves ledger. It is posted together with the lock, and re-opening the year
            reverses it. The balances of assets, liabilities and capital (the reserves ledger included) become the
            opening balances of the next year. The treatment is chosen in{" "}
            <Link href={`${base}/settings`} className={LINK_CLASS}>
              Settings
            </Link>
            ; it is not verified by a Chartered Accountant yet.
          </p>
        </Alert>
      ) : (
        <Alert variant="info">
          <p className="font-medium">{BALANCE_FORWARD_STATEMENT}</p>
          <p className="text-muted-foreground mt-1 text-[13px]">
            The closing balances of assets, liabilities and capital become the opening balances of the next year. Income
            and expenses start the next year at zero, and the profit or loss so far is carried forward as one visible
            line. This page only reads the books: it posts nothing and changes no ledger.
          </p>
        </Alert>
      )}

      <section aria-labelledby="checks-heading" className="space-y-3">
        <h2 id="checks-heading" className="text-[15px] font-semibold">
          Checklist
        </h2>
        <ul aria-label="Year-end checklist" className="bg-card divide-y rounded-lg border">
          {checks.map((check) => {
            const fix = fixFor(check);
            return (
              <li key={check.key} className="flex flex-wrap items-start gap-x-4 gap-y-2 px-4 py-3">
                <Badge variant={check.passed ? "success" : "warning"} className="mt-0.5 shrink-0">
                  {check.passed ? "Done" : "Needs attention"}
                </Badge>
                <div className="min-w-0 flex-1 basis-60 space-y-0.5">
                  <p className="text-[13px] leading-5 font-semibold">{check.label}</p>
                  <p className="text-muted-foreground text-[13px]">{check.detail}</p>
                </div>
                {fix ? (
                  <Link href={fix.href} className={cn(buttonVariants({ variant: "outline" }), "h-11 sm:h-9")}>
                    {fix.label}
                  </Link>
                ) : null}
              </li>
            );
          })}
        </ul>
      </section>

      {closing ? (
        <section aria-labelledby="closing-heading" className="space-y-3">
          <div className="space-y-1">
            <h2 id="closing-heading" className="text-[15px] font-semibold">
              Closing journal preview
            </h2>
            <p className="text-muted-foreground max-w-3xl text-[13px] leading-5">
              {closing.closingVoucher
                ? "The closing journal of this year is already posted."
                : `What the journal dated ${readableDate(year.endDate)} would post: one line per income or expense ledger that brings it to zero, and one line moving the result to the reserves ledger. Drafts, discarded vouchers and earlier closing journals are never counted.`}
            </p>
          </div>

          {closing.closingVoucher ? (
            <p className="text-[13px]">
              <Link href={voucherHref(companyId, closing.closingVoucher.id)} className={LINK_CLASS}>
                Closing journal {closing.closingVoucher.number ?? ""}
              </Link>{" "}
              <Badge variant="info">Year-end closing</Badge>
            </p>
          ) : closing.nothingToClose ? (
            <EmptyState title="Nothing to close.">
              No income or expense ledger has a posted amount in this year, so there is no closing journal to post.
            </EmptyState>
          ) : (
            <TableWrap className="rounded-lg shadow-none">
              <Table className="text-[13px]">
                <caption className="sr-only">Closing journal preview for {year.label}</caption>
                <THead>
                  <tr className="h-9">
                    <Th className="px-3">Ledger</Th>
                    <Th className="px-3">Group</Th>
                    <Th className="px-3 text-right">Net for the year</Th>
                    <Th className="px-3 text-right">Closing debit</Th>
                    <Th className="px-3 text-right">Closing credit</Th>
                  </tr>
                </THead>
                <TBody>
                  {closing.rows.map((row) => (
                    <tr key={row.ledgerId} className="hover:bg-muted h-10">
                      <Th scope="row" className="px-3 py-1.5 align-middle text-[13px] font-normal whitespace-normal">
                        <Link
                          href={reportHref(companyId, "/ledger", { ledgerId: row.ledgerId, ...range })}
                          className={LINK_CLASS}
                        >
                          {row.name}
                        </Link>
                      </Th>
                      <Td className="text-muted-foreground px-3 py-1.5 align-middle">{row.groupPath}</Td>
                      <Td className="px-3 py-1.5 text-right align-middle">
                        <Balance value={balanceView(row.net)} />
                      </Td>
                      <Td className="px-3 py-1.5 text-right align-middle">
                        <Amount value={formatAmount(row.debit)} />
                      </Td>
                      <Td className="px-3 py-1.5 text-right align-middle">
                        <Amount value={formatAmount(row.credit)} />
                      </Td>
                    </tr>
                  ))}
                  <tr className="h-10">
                    <Th scope="row" colSpan={3} className="px-3 py-1.5 align-middle text-[13px] font-normal">
                      Reserves ledger (chosen below): {closing.isLoss ? "loss" : "profit"} of the year
                    </Th>
                    <Td className="px-3 py-1.5 text-right align-middle">
                      <Amount value={formatAmount(closing.reservesDebit)} />
                    </Td>
                    <Td className="px-3 py-1.5 text-right align-middle">
                      <Amount value={formatAmount(closing.reservesCredit)} />
                    </Td>
                  </tr>
                </TBody>
              </Table>
            </TableWrap>
          )}
          {closing.tooMany ? (
            <Alert variant="error" role="alert">
              <strong>Too many ledgers for one journal.</strong> More than {MAX_CLOSING_LEDGERS} income and expense
              ledgers have a balance in this year: contact support before closing it.
            </Alert>
          ) : null}
        </section>
      ) : null}

      <section aria-labelledby="carry-heading" className="space-y-3">
        <div className="space-y-1">
          <h2 id="carry-heading" className="text-[15px] font-semibold">
            Balances that carry forward
          </h2>
          <p className="text-muted-foreground max-w-3xl text-[13px] leading-5">
            Closing balances at {readableDate(year.endDate)}
            {nextYear ? `, the opening balances of ${nextYear.label}` : ""}. Income and expense ledgers are not listed:
            they start the new year at zero.{" "}
            {closing
              ? "The result of the year is moved to the reserves ledger by the closing journal, so no profit or loss line is carried forward once the year is closed."
              : `Their result so far, including earlier years, is the line ${PROFIT_LOSS_BROUGHT_FORWARD_LABEL} of the next year.`}
          </p>
        </div>

        {carryForward.rows.length === 0 ? (
          <EmptyState title="Nothing carries forward.">
            No asset, liability or capital ledger has a balance at the end of this year.
          </EmptyState>
        ) : (
          <TableWrap className="rounded-lg shadow-none">
            <Table className="text-[13px]">
              <caption className="sr-only">Balances that carry forward from {year.label}</caption>
              <THead>
                <tr className="h-9">
                  <Th className="px-3">Ledger</Th>
                  <Th className="px-3">Group</Th>
                  <Th className="px-3 text-right">Closing balance</Th>
                </tr>
              </THead>
              <TBody>
                {carryForward.rows.map((row) => (
                  <tr key={row.ledgerId ?? "profit-and-loss"} className="hover:bg-muted h-10">
                    <Th scope="row" className="px-3 py-1.5 align-middle text-[13px] font-normal whitespace-normal">
                      {row.ledgerId ? (
                        <Link
                          href={reportHref(companyId, "/ledger", { ledgerId: row.ledgerId, ...range })}
                          className={LINK_CLASS}
                        >
                          {row.name}
                        </Link>
                      ) : (
                        <span className="font-semibold">{row.name}</span>
                      )}
                    </Th>
                    <Td className="text-muted-foreground px-3 py-1.5 align-middle">{row.groupPath}</Td>
                    <Td className="px-3 py-1.5 text-right align-middle">
                      <Balance value={balanceView(row.balance)} />
                    </Td>
                  </tr>
                ))}
              </TBody>
              <tfoot className="font-semibold">
                <tr className="bg-muted h-10">
                  <Th scope="row" colSpan={2} className="px-3 text-[13px] font-semibold">
                    Debit balances
                  </Th>
                  <Td className="px-3 py-1.5 text-right align-middle">
                    <Amount value={formatAmount(carryForward.debitTotal)} />
                  </Td>
                </tr>
                <tr className="bg-muted h-10">
                  <Th scope="row" colSpan={2} className="px-3 text-[13px] font-semibold">
                    Credit balances
                  </Th>
                  <Td className="px-3 py-1.5 text-right align-middle">
                    <Amount value={formatAmount(carryForward.creditTotal)} />
                  </Td>
                </tr>
              </tfoot>
            </Table>
          </TableWrap>
        )}

        {carryForward.agree ? null : (
          <Alert variant="error" role="alert">
            <strong>The debit and credit balances do not agree.</strong> Every posted voucher must balance, so something
            is wrong with the books: do not lock this year and contact support.
          </Alert>
        )}
        <p className="text-muted-foreground text-[13px]">
          Trial Balance for the year: debit total {formatAmount(trialBalance.debit)}, credit total{" "}
          {formatAmount(trialBalance.credit)}.
        </p>
      </section>

      {closing ? (
        <section aria-labelledby="lock-heading" className="space-y-3">
          <h2 id="lock-heading" className="text-[15px] font-semibold">
            Post the closing journal and lock this year
          </h2>
          <p className="text-muted-foreground max-w-3xl text-[13px] leading-5">
            The journal and the lock happen together: either both are done or neither is. The journal takes the next
            journal number. A locked year can be re-opened only by someone who may unlock years, with a written reason
            of at least 30 characters; re-opening posts a reversal of the closing journal and keeps the original.
            {year.status === "locked" && year.statusReason ? ` Reason on record: ${year.statusReason}` : ""}
          </p>
          <CloseYearForm
            companyId={companyId}
            yearId={year.id}
            canClose={view.canClose}
            locked={year.status === "locked"}
            reserves={closing.reserves}
            defaultReservesLedgerId={closing.defaultReservesLedgerId}
            idempotencyKey={randomUUID()}
            blockedReason={
              closing.nothingToClose
                ? "There is nothing to close in this year."
                : closing.tooMany
                  ? "There are too many ledgers to close in one journal."
                  : null
            }
          />
        </section>
      ) : (
        <section aria-labelledby="lock-heading" className="space-y-3">
          <h2 id="lock-heading" className="text-[15px] font-semibold">
            Lock this year
          </h2>
          <p className="text-muted-foreground max-w-3xl text-[13px] leading-5">
            Locking uses the same lock as the Financial years page. A locked year can be re-opened only by someone who
            may unlock years, with a written reason of at least 30 characters.
            {year.status === "locked" && year.statusReason ? ` Reason on record: ${year.statusReason}` : ""}
          </p>
          <LockYearForm
            companyId={companyId}
            yearId={year.id}
            canLock={view.canLock}
            locked={year.status === "locked"}
          />
        </section>
      )}

      <RetentionSection companyId={companyId} yearId={year.id} />
    </div>
  );
}
