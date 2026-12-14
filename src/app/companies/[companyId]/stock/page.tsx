import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Icon } from "@/components/icons";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/page-header";
import { Table, TableWrap, TBody, Td, Th, THead } from "@/components/ui/table";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import {
  getStockSummary,
  NEGATIVE_STOCK_LABELS,
  showQuantity,
  VALUATION_LABELS,
  type StockSummary,
} from "@/modules/stock";
import { readableDate } from "@/modules/vouchers";
import { CompanyNav } from "../../_components/company-nav";
import { one, showAmount } from "../vouchers/format";

export const metadata: Metadata = { title: "Stock" };

function valuationWords(summary: StockSummary): string {
  const v = summary.valuation;
  return v !== null && Object.hasOwn(VALUATION_LABELS, v)
    ? VALUATION_LABELS[v as keyof typeof VALUATION_LABELS]
    : "Not shown";
}

function negativeWords(summary: StockSummary): string {
  const v = summary.negativeStock;
  return v !== null && Object.hasOwn(NEGATIVE_STOCK_LABELS, v)
    ? NEGATIVE_STOCK_LABELS[v as keyof typeof NEGATIVE_STOCK_LABELS]
    : "Not shown";
}

/**
 * The stock summary: every item with stock movements, its quantity on hand, average cost and value as on a date, the total
 * and whether the total agrees with the Inventory ledger (Phase 3b, D-064). `companyId` is a SELECTION HINT (tenant-input
 * review TIR-002); membership, `vouchers.view` and `accounts.view` are verified in the database. `asOn` is an untrusted FILTER
 * input (TIR-066): it must be a real calendar date, otherwise the page is the same 404. Quantities and values are exact decimal
 * strings summed in the database; nothing is rounded here. The valuation rules are PROVISIONAL (not CA-verified).
 */
export default async function StockPage({
  params,
  searchParams,
}: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<{ asOn?: string | string[] }>;
}) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const asOnParam = one((await searchParams).asOn);
  const summary = await getStockSummary(user, companyId, asOnParam === "" ? null : asOnParam);
  if (!summary) notFound();
  const base = `/companies/${companyId}`;
  const canCreate = summary.permissions.includes("vouchers.create");
  const exportHref = `${base}/stock/export?asOn=${summary.asOn}`;

  return (
    <div className="space-y-5">
      <div className="space-y-5">
        <PageHeader
          title="Stock"
          back={{ href: base, label: "Back to the company" }}
          description="What you have on hand, what it cost and what it is worth. It is counted and valued from your posted purchases, sales and stock adjustments."
          actions={
            <>
              <Link href={`${base}/items`} className={buttonVariants({ variant: "outline" })}>
                Items
              </Link>
              <Link href={`${base}/stock/adjustments`} className={buttonVariants({ variant: "outline" })}>
                Stock adjustments
              </Link>
              {canCreate ? (
                <Link href={`${base}/stock/adjustments/new`} className={buttonVariants()}>
                  <Icon name="plus" className="size-3.5" />
                  New adjustment
                </Link>
              ) : null}
            </>
          }
        />
        <CompanyNav companyId={companyId} permissions={summary.permissions} current="" />
      </div>

      {summary.inventoryLedger === null ? (
        <Alert variant="info" role="status">
          Your stock ledgers are not chosen yet, so nothing can be bought or sold as stock.{" "}
          <Link className="font-medium underline underline-offset-4" href={`${base}/stock/settings`}>
            Open Stock settings
          </Link>
          .
        </Alert>
      ) : null}

      <form method="get" role="search" aria-label="Choose the date" className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <label htmlFor="stock-as-on" className="block text-sm font-medium">
            As on
          </label>
          <Input
            id="stock-as-on"
            name="asOn"
            type="date"
            defaultValue={summary.asOn}
            min="2000-01-01"
            max="2100-12-31"
            className="h-11 w-44 sm:h-9"
          />
        </div>
        <button type="submit" className={buttonVariants({ variant: "outline" })}>
          Show
        </button>
        <a href={exportHref} className={buttonVariants({ variant: "outline" })} download>
          Export CSV
        </a>
      </form>

      <section
        aria-label="Reconciliation with the Inventory ledger"
        className="bg-card grid divide-y rounded-lg border sm:grid-cols-3 sm:divide-x sm:divide-y-0"
      >
        <dl className="px-4 py-3 sm:px-5">
          <dt className="text-muted-foreground text-[13px]">Total stock value on {readableDate(summary.asOn)}</dt>
          <dd className="text-xl font-semibold tabular-nums" data-testid="stock-total-value">
            ₹{showAmount(summary.totalValue)}
          </dd>
        </dl>
        <dl className="px-4 py-3 sm:px-5">
          <dt className="text-muted-foreground text-[13px]">
            {summary.inventoryLedger ? `Inventory ledger (${summary.inventoryLedger.name})` : "Inventory ledger"}
          </dt>
          <dd className="text-xl font-semibold tabular-nums" data-testid="stock-ledger-balance">
            {summary.ledgerBalance === null ? "Not chosen" : `₹${showAmount(summary.ledgerBalance)}`}
          </dd>
        </dl>
        <dl className="px-4 py-3 sm:px-5" data-testid="stock-reconciliation">
          <dt className="text-muted-foreground text-[13px]">Agrees to the Inventory ledger balance</dt>
          <dd className="flex flex-wrap items-center gap-2 text-xl font-semibold">
            {summary.reconciliation === null ? (
              <Badge variant="warning">Not checked: no Inventory ledger</Badge>
            ) : summary.reconciliation.agrees ? (
              <Badge variant="success">Yes</Badge>
            ) : (
              <Badge variant="danger">No</Badge>
            )}
            {summary.reconciliation ? (
              <span className="text-muted-foreground text-sm font-normal tabular-nums" data-testid="stock-difference">
                Difference ₹{showAmount(summary.reconciliation.difference)}
              </span>
            ) : null}
          </dd>
        </dl>
      </section>

      {summary.rows.length === 0 ? (
        <EmptyState title="No stock yet">
          Stock appears here once a purchase bill with items, or a stock adjustment, is posted.{" "}
          {canCreate ? (
            <Link
              className="text-primary font-medium underline underline-offset-4"
              href={`${base}/stock/adjustments/new`}
            >
              Enter your opening stock
            </Link>
          ) : null}
        </EmptyState>
      ) : (
        <TableWrap aria-label="Stock summary">
          <Table>
            <THead>
              <tr>
                <Th>Item</Th>
                <Th>Code</Th>
                <Th>Unit</Th>
                <Th className="text-right">On hand</Th>
                <Th className="text-right">Average cost (₹)</Th>
                <Th className="text-right">Value (₹)</Th>
              </tr>
            </THead>
            <TBody>
              {summary.rows.map((r) => (
                <tr key={r.itemId}>
                  <Td className="font-medium">
                    <Link
                      href={`${base}/items/${r.itemId}`}
                      className="text-primary underline-offset-4 hover:underline"
                    >
                      {r.name}
                    </Link>
                    {r.isActive ? null : (
                      <>
                        {" "}
                        <Badge variant="neutral">Inactive</Badge>
                      </>
                    )}
                  </Td>
                  <Td className="text-muted-foreground">{r.code ?? ""}</Td>
                  <Td>{r.unit}</Td>
                  <Td className="text-right tabular-nums">{showQuantity(r.qty)}</Td>
                  <Td className="text-right tabular-nums">
                    {r.averageCost === null ? "—" : showAmount(r.averageCost)}
                  </Td>
                  <Td className="text-right font-medium tabular-nums">{showAmount(r.value)}</Td>
                </tr>
              ))}
            </TBody>
          </Table>
        </TableWrap>
      )}

      <section aria-labelledby="stock-rules-heading" className="bg-card space-y-2 rounded-lg border p-4 sm:p-5">
        <h2 id="stock-rules-heading" className="flex flex-wrap items-center gap-2 text-[15px] font-semibold">
          How stock is valued <Badge variant="warning">Provisional</Badge>
        </h2>
        <dl className="grid gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-muted-foreground text-xs font-medium">Valuation method</dt>
            <dd className="font-medium">{valuationWords(summary)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground text-xs font-medium">Selling more than you have</dt>
            <dd className="font-medium">{negativeWords(summary)}</dd>
          </div>
        </dl>
        <p className="text-muted-foreground max-w-3xl text-[13px]">
          The cost of goods you sell is fixed when the document is posted, in the order documents are posted: a document
          dated earlier but posted later never changes the cost of an earlier sale. The two choices above are set in the
          company policies and cannot change once any stock has moved. These rules are provisional until your Chartered
          Accountant confirms them.{" "}
          <Link className="text-primary font-medium underline underline-offset-4" href={`${base}/stock/settings`}>
            Stock settings
          </Link>
        </p>
      </section>
    </div>
  );
}
