import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Icon } from "@/components/icons";
import { Alert } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { Table, TableWrap, TBody, Td, Th, THead } from "@/components/ui/table";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { getVoucherList, numberLabel, readableDate, VOUCHER_STATUSES } from "@/modules/vouchers";
import { CompanyNav } from "../../../_components/company-nav";
import { one, showAmount } from "../../vouchers/format";
import { VoucherBadges } from "../../vouchers/voucher-badges";

export const metadata: Metadata = { title: "Stock adjustments" };

/**
 * Stock adjustments: opening stock and count differences (Phase 3b, D-064). `companyId` is a SELECTION HINT (tenant-input
 * review TIR-002); membership and `vouchers.view` are verified in the database. `status` and `page` are untrusted FILTER inputs
 * (TIR-066): an unknown status is ignored and a bad page falls back to the first, never an error page. The list is the voucher
 * list of the `stock_adjustment` type, so it shows exactly what the Vouchers page shows for it.
 */
export default async function AdjustmentsPage({
  params,
  searchParams,
}: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<{ status?: string | string[]; page?: string | string[]; notice?: string | string[] }>;
}) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const sp = await searchParams;
  const statusParam = one(sp.status);
  const status = (VOUCHER_STATUSES as readonly string[]).includes(statusParam ?? "") ? (statusParam ?? null) : null;
  const view = await getVoucherList(user, companyId, {
    type: "stock_adjustment",
    status,
    page: one(sp.page) ?? null,
    limit: 50,
  });
  if (!view) notFound();
  const base = `/companies/${companyId}`;
  const canCreate = view.permissions.includes("vouchers.create");
  const discarded = one(sp.notice) === "discarded";
  const pageHref = (page: number) => `${base}/stock/adjustments?${status ? `status=${status}&` : ""}page=${page}`;

  return (
    <div className="space-y-4">
      <div className="space-y-4">
        <PageHeader
          title="Stock adjustments"
          back={{ href: `${base}/stock`, label: "Back to stock" }}
          description="Opening stock and count differences. Stock brought in is added at the value you enter; stock taken out is valued by your valuation method."
          actions={
            canCreate ? (
              <Link href={`${base}/stock/adjustments/new`} className={buttonVariants()}>
                <Icon name="plus" className="size-3.5" />
                New adjustment
              </Link>
            ) : null
          }
        />
        <CompanyNav companyId={companyId} permissions={view.permissions} current="" />
      </div>

      {discarded ? (
        <Alert variant="success" role="status">
          The draft was discarded. It never reached your books.
        </Alert>
      ) : null}

      <nav aria-label="Filter by status" className="flex flex-wrap gap-2 text-sm">
        <Link
          href={`${base}/stock/adjustments`}
          aria-current={status === null ? "true" : undefined}
          className={buttonVariants({ variant: status === null ? "secondary" : "ghost", size: "sm" })}
        >
          All
        </Link>
        {VOUCHER_STATUSES.map((s) => (
          <Link
            key={s}
            href={`${base}/stock/adjustments?status=${s}`}
            aria-current={status === s ? "true" : undefined}
            className={buttonVariants({ variant: status === s ? "secondary" : "ghost", size: "sm" })}
          >
            {s === "draft" ? "Drafts" : s === "posted" ? "Posted" : "Discarded"}
          </Link>
        ))}
      </nav>

      {view.vouchers.length === 0 ? (
        <EmptyState title="No stock adjustments yet">
          {canCreate
            ? "Enter your opening stock, or correct a count difference, with a stock adjustment."
            : "Nothing has been entered yet."}
        </EmptyState>
      ) : (
        <TableWrap aria-label="Stock adjustments">
          <Table>
            <THead>
              <tr>
                <Th>Number</Th>
                <Th>Date</Th>
                <Th>Status</Th>
                <Th>Note</Th>
                <Th className="text-right">Value (₹)</Th>
              </tr>
            </THead>
            <TBody>
              {view.vouchers.map((v) => (
                <tr key={v.id}>
                  <Td className="font-medium">
                    <Link
                      href={v.reverses ? `${base}/vouchers/${v.id}` : `${base}/stock/adjustments/${v.id}`}
                      className="text-primary underline-offset-4 hover:underline"
                    >
                      {v.number ? numberLabel(v.number) : "Draft"}
                    </Link>
                  </Td>
                  <Td className="whitespace-nowrap">{readableDate(v.date)}</Td>
                  <Td>
                    <VoucherBadges
                      status={v.status}
                      reversedBy={v.reversedBy}
                      reverses={v.reverses}
                      replaces={v.replaces}
                      className="flex-nowrap"
                    />
                  </Td>
                  <Td className="text-muted-foreground max-w-md truncate">{v.narration ?? ""}</Td>
                  <Td className="text-right tabular-nums">{showAmount(v.total)}</Td>
                </tr>
              ))}
            </TBody>
          </Table>
        </TableWrap>
      )}

      {view.pageCount > 1 ? (
        <nav aria-label="Pages" className="flex items-center gap-3 text-sm">
          {view.page > 1 ? (
            <Link href={pageHref(view.page - 1)} className={buttonVariants({ variant: "outline", size: "sm" })}>
              Newer
            </Link>
          ) : null}
          <span className="text-muted-foreground">
            Page {view.page} of {view.pageCount}
          </span>
          {view.page < view.pageCount ? (
            <Link href={pageHref(view.page + 1)} className={buttonVariants({ variant: "outline", size: "sm" })}>
              Older
            </Link>
          ) : null}
        </nav>
      ) : null}
    </div>
  );
}
