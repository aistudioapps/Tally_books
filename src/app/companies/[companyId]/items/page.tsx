import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/page-header";
import { Table, TableWrap, TBody, Td, Th, THead } from "@/components/ui/table";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { cleanSearch, filterItems, listItems, showQuantity } from "@/modules/stock";
import { CompanyNav } from "../../_components/company-nav";
import { one, showAmount } from "../vouchers/format";
import { AddItemPanel } from "./item-forms";

export const metadata: Metadata = { title: "Items" };

/** The most items one page lists (the rest are reached by searching). */
const PAGE_LIMIT = 200;

/**
 * Items: the goods you buy and sell (Phase 3b, D-064). `companyId` is a SELECTION HINT (tenant-input review TIR-002);
 * membership and `accounts.view` are verified in the database. `q` and `inactive` are untrusted FILTER inputs (TIR-066):
 * `q` is cleaned and only compared in memory (it never reaches the database), `inactive` is read as "1" or nothing. An item
 * is never deleted, only deactivated. The quantity and value on hand are shown only to people who may view vouchers.
 */
export default async function ItemsPage({
  params,
  searchParams,
}: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<{ q?: string | string[]; inactive?: string | string[] }>;
}) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const sp = await searchParams;
  const q = cleanSearch(sp.q);
  const showInactive = one(sp.inactive) === "1";
  const view = await listItems(user, companyId);
  if (!view) notFound();
  const canManage = view.permissions.includes("accounts.manage");
  const canSeeStock = view.permissions.includes("vouchers.view");
  const matches = filterItems(view.items, { q, showInactive });
  const shown = matches.slice(0, PAGE_LIMIT);
  const base = `/companies/${companyId}`;
  const inactiveCount = view.items.filter((i) => !i.isActive).length;

  return (
    <div className="space-y-4">
      <div className="space-y-4">
        <PageHeader
          title="Items"
          back={{ href: base, label: "Back to the company" }}
          description="The goods you buy and sell. Stock is counted and valued from your purchases, sales and stock adjustments; an item is never deleted, only deactivated."
          actions={
            <>
              {canSeeStock ? (
                <Link href={`${base}/stock`} className={buttonVariants({ variant: "outline" })}>
                  Stock summary
                </Link>
              ) : null}
              <a href={`${base}/items/export`} className={buttonVariants({ variant: "outline" })} download>
                Export CSV
              </a>
            </>
          }
        />
        <CompanyNav companyId={companyId} permissions={view.permissions} current="" />
      </div>

      {canSeeStock && !view.stockLedgersChosen ? (
        <Alert variant="info" role="status">
          Items cannot be bought or sold until your stock ledgers are chosen.{" "}
          <Link className="font-medium underline underline-offset-4" href={`${base}/stock/settings`}>
            Open Stock settings
          </Link>
          .
        </Alert>
      ) : null}

      {canManage ? <AddItemPanel companyId={companyId} /> : null}

      <form method="get" role="search" aria-label="Search items" className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <label htmlFor="item-search" className="block text-sm font-medium">
            Search
          </label>
          <Input
            id="item-search"
            name="q"
            type="search"
            defaultValue={q}
            maxLength={100}
            autoComplete="off"
            placeholder="Name, code or unit"
            className="h-11 w-64 sm:h-9"
          />
        </div>
        <label className="inline-flex min-h-11 items-center gap-2 text-sm sm:min-h-9">
          <input
            type="checkbox"
            name="inactive"
            value="1"
            defaultChecked={showInactive}
            className="accent-primary size-4"
          />
          Show inactive items{inactiveCount > 0 ? ` (${inactiveCount})` : ""}
        </label>
        <button type="submit" className={buttonVariants({ variant: "outline" })}>
          Apply
        </button>
        {q !== "" || showInactive ? (
          <Link href={`${base}/items`} className={buttonVariants({ variant: "ghost" })}>
            Clear
          </Link>
        ) : null}
      </form>

      {view.items.length === 0 ? (
        <EmptyState title="No items yet" action={null}>
          Add the goods you buy and sell. Each item has a unit (for example pcs or kg) and, if you like, default rates.
        </EmptyState>
      ) : shown.length === 0 ? (
        <EmptyState title="No item matches">Change the search, or show the inactive items.</EmptyState>
      ) : (
        <>
          <TableWrap aria-label="Items">
            <Table>
              <THead>
                <tr>
                  <Th>Item</Th>
                  <Th>Code</Th>
                  <Th>Unit</Th>
                  <Th className="text-right">Sale rate (₹)</Th>
                  <Th className="text-right">Purchase rate (₹)</Th>
                  {canSeeStock ? <Th className="text-right">On hand</Th> : null}
                  {canSeeStock ? <Th className="text-right">Stock value (₹)</Th> : null}
                  <Th>Status</Th>
                </tr>
              </THead>
              <TBody>
                {shown.map((item) => (
                  <tr key={item.id}>
                    <Td className="font-medium">
                      <Link
                        href={`${base}/items/${item.id}`}
                        className="text-primary underline-offset-4 hover:underline"
                      >
                        {item.name}
                      </Link>
                    </Td>
                    <Td className="text-muted-foreground">{item.code ?? ""}</Td>
                    <Td>{item.unit}</Td>
                    <Td className="text-right tabular-nums">
                      {item.saleRate === null ? "" : showAmount(item.saleRate)}
                    </Td>
                    <Td className="text-right tabular-nums">
                      {item.purchaseRate === null ? "" : showAmount(item.purchaseRate)}
                    </Td>
                    {canSeeStock ? (
                      <Td className="text-right tabular-nums">
                        {item.onHand === null ? "" : showQuantity(item.onHand)}
                      </Td>
                    ) : null}
                    {canSeeStock ? (
                      <Td className="text-right tabular-nums">
                        {item.stockValue === null ? "" : showAmount(item.stockValue)}
                      </Td>
                    ) : null}
                    <Td>
                      {item.isActive ? (
                        <Badge variant="success">Active</Badge>
                      ) : (
                        <Badge variant="neutral">Inactive</Badge>
                      )}
                    </Td>
                  </tr>
                ))}
              </TBody>
            </Table>
          </TableWrap>
          {matches.length > shown.length ? (
            <p className="text-muted-foreground text-sm">
              Showing the first {shown.length} of {matches.length} items. Search to narrow the list.
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
