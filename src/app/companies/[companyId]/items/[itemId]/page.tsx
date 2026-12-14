import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { Table, TableWrap, TBody, Td, Th, THead } from "@/components/ui/table";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { Money, displayRate } from "@/lib/money";
import { getItemTax } from "@/modules/gst";
import {
  getItem,
  getItemLedger,
  ITEM_LEDGER_PAGE_ROWS,
  MOVEMENT_LABELS,
  movementPath,
  showQuantity,
} from "@/modules/stock";
import { CompanyNav } from "../../../_components/company-nav";
import { ItemTaxForm } from "../../settings/gst/gst-forms";
import { showAmount } from "../../vouchers/format";
import { EditItemForm, ItemActiveForm } from "../item-forms";

export const metadata: Metadata = { title: "Item" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A side of a movement is left blank when it is zero (a movement goes either in or out). */
const quantitySide = (text: string): string => (/^-?0(\.0+)?$/.test(text) ? "" : showQuantity(text));
const valueSide = (text: string): string => {
  const parsed = Money.tryParse(text);
  return parsed.ok && parsed.value.isZero() ? "" : showAmount(text);
};

/**
 * One item: its details, its position and its stock ledger. `companyId` is a SELECTION HINT and `itemId` a TARGET (tenant-input
 * reviews TIR-002 / TIR-066): membership and `accounts.view` are verified in the database, which resolves the item inside the
 * verified company (another company's item is the same 404). The stock ledger lists every movement in POSTING ORDER with the
 * quantity and value on hand after each: the costs were fixed when each document was posted and are never re-computed here.
 * Editing and deactivating need `accounts.manage`, re-checked by the database; the quantity, value and ledger need
 * `vouchers.view`.
 */
export default async function ItemPage({ params }: { params: Promise<{ companyId: string; itemId: string }> }) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId, itemId } = await params;
  if (!UUID.test(itemId)) notFound();
  const detail = await getItem(user, companyId, itemId);
  if (!detail) notFound();
  const { item } = detail;
  const canManage = detail.permissions.includes("accounts.manage");
  const canSeeStock = detail.permissions.includes("vouchers.view");
  const ledger = canSeeStock ? await getItemLedger(user, companyId, itemId) : null;
  // GST details (Phase 4): shown when the company charges tax, or when the item already has some.
  const tax = await getItemTax(user, companyId, itemId);
  const showTax = tax !== null && (tax.companyCharges || tax.hsnSac !== null || tax.defaultTaxRateId !== null);
  const defaultRate = tax?.rates.find((r) => r.id === tax.defaultTaxRateId) ?? null;
  const base = `/companies/${companyId}`;

  return (
    <div className="space-y-5">
      <div className="space-y-5">
        <PageHeader
          title={item.name}
          back={{ href: `${base}/items`, label: "Back to items" }}
          description={`Unit: ${item.unit}${item.code ? `. Code: ${item.code}` : ""}.`}
          meta={item.isActive ? <Badge variant="success">Active</Badge> : <Badge variant="neutral">Inactive</Badge>}
          actions={
            canSeeStock ? (
              <a href={`${base}/items/${item.id}/export`} className={buttonVariants({ variant: "outline" })} download>
                Export stock ledger CSV
              </a>
            ) : null
          }
        />
        <CompanyNav companyId={companyId} permissions={detail.permissions} current="" />
      </div>

      {canSeeStock && item.onHand !== null && item.stockValue !== null ? (
        <section
          aria-label="Stock position"
          className="bg-card grid divide-y rounded-lg border sm:grid-cols-3 sm:divide-x sm:divide-y-0"
        >
          <dl className="px-4 py-3 sm:px-5">
            <dt className="text-muted-foreground text-[13px]">On hand</dt>
            <dd className="text-xl font-semibold tabular-nums" data-testid="item-on-hand">
              {showQuantity(item.onHand)} {item.unit}
            </dd>
          </dl>
          <dl className="px-4 py-3 sm:px-5">
            <dt className="text-muted-foreground text-[13px]">Average cost</dt>
            <dd className="text-xl font-semibold tabular-nums" data-testid="item-average-cost">
              {detail.averageCost === null ? "—" : `₹${showAmount(detail.averageCost)}`}
            </dd>
          </dl>
          <dl className="px-4 py-3 sm:px-5">
            <dt className="text-muted-foreground text-[13px]">Stock value</dt>
            <dd className="text-xl font-semibold tabular-nums" data-testid="item-stock-value">
              ₹{showAmount(item.stockValue)}
            </dd>
          </dl>
        </section>
      ) : null}

      {canManage ? (
        <>
          <section aria-labelledby="edit-item-heading" className="bg-card space-y-3 rounded-lg border p-4 sm:p-5">
            <h2 id="edit-item-heading" className="text-[15px] font-semibold">
              Details
            </h2>
            <EditItemForm
              companyId={companyId}
              itemId={item.id}
              initial={{
                name: item.name,
                code: item.code ?? "",
                unit: item.unit,
                saleRate: item.saleRate ?? "",
                purchaseRate: item.purchaseRate ?? "",
              }}
              unitLocked={detail.hasMovements}
            />
          </section>
          {tax && showTax ? (
            <section aria-labelledby="item-gst-heading" className="bg-card space-y-3 rounded-lg border p-4 sm:p-5">
              <div className="space-y-0.5">
                <h2 id="item-gst-heading" className="text-[15px] font-semibold">
                  GST details
                </h2>
                <p className="text-muted-foreground max-w-3xl text-[13px]">
                  Optional. The HSN or SAC code (4, 6 or 8 digits) is copied onto an invoice line when it is saved. The
                  default rate is only a suggestion on a new line: you can change or clear it there. Not verified by a
                  Chartered Accountant.
                </p>
              </div>
              <ItemTaxForm
                companyId={companyId}
                itemId={item.id}
                current={{ hsn: tax.hsnSac ?? "", rateId: tax.defaultTaxRateId ?? "" }}
                rates={tax.rates}
              />
            </section>
          ) : null}
          <section className="bg-card rounded-lg border p-4 sm:p-5">
            <ItemActiveForm companyId={companyId} itemId={item.id} active={item.isActive} />
          </section>
        </>
      ) : tax && showTax ? (
        <section aria-labelledby="item-gst-heading" className="bg-card space-y-2 rounded-lg border p-4 sm:p-5">
          <h2 id="item-gst-heading" className="text-[15px] font-semibold">
            GST details
          </h2>
          <dl className="grid gap-x-8 gap-y-2 text-sm sm:grid-cols-2" data-testid="item-gst-current">
            <div>
              <dt className="text-muted-foreground text-xs font-medium">HSN or SAC</dt>
              <dd className="font-medium tabular-nums">{tax.hsnSac ?? "None"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground text-xs font-medium">Default rate</dt>
              <dd className="font-medium">
                {defaultRate ? `${defaultRate.name} (${displayRate(defaultRate.ratePercent)}%)` : "None"}
              </dd>
            </div>
          </dl>
        </section>
      ) : null}

      {ledger ? (
        <section aria-labelledby="item-ledger-heading" className="space-y-2">
          <div className="space-y-0.5">
            <h2 id="item-ledger-heading" className="text-[15px] font-semibold">
              Stock ledger
            </h2>
            <p className="text-muted-foreground max-w-3xl text-[13px]">
              Every movement in the order it was posted. The cost of each movement was fixed when its document was
              posted and is never changed afterwards. The valuation rules are provisional until your Chartered
              Accountant confirms them.
            </p>
          </div>
          <TableWrap aria-label="Stock ledger">
            <Table>
              <THead>
                <tr>
                  <Th className="text-right">#</Th>
                  <Th>Date</Th>
                  <Th>Movement</Th>
                  <Th>Document</Th>
                  <Th className="text-right">In</Th>
                  <Th className="text-right">Out</Th>
                  <Th className="text-right">Value in (₹)</Th>
                  <Th className="text-right">Value out (₹)</Th>
                  <Th className="text-right">On hand</Th>
                  <Th className="text-right">Value on hand (₹)</Th>
                </tr>
              </THead>
              <TBody>
                <tr className="bg-muted/30">
                  <Td colSpan={8} className="text-muted-foreground">
                    {ledger.truncated
                      ? `Before the last ${ITEM_LEDGER_PAGE_ROWS} movements`
                      : "Opening (nothing before the first movement)"}
                  </Td>
                  <Td className="text-right tabular-nums">{showQuantity(ledger.opening.qty)}</Td>
                  <Td className="text-right tabular-nums">{showAmount(ledger.opening.value)}</Td>
                </tr>
                {ledger.movements.map((m) => (
                  <tr key={m.seq}>
                    <Td className="text-muted-foreground text-right tabular-nums">{m.seq}</Td>
                    <Td className="whitespace-nowrap">{m.date}</Td>
                    <Td>{MOVEMENT_LABELS[m.type]}</Td>
                    <Td>
                      <Link
                        href={movementPath(companyId, m)}
                        className="text-primary underline-offset-4 hover:underline"
                      >
                        {m.voucherNumber ?? "Open"}
                      </Link>
                    </Td>
                    <Td className="text-right tabular-nums">{quantitySide(m.qtyIn)}</Td>
                    <Td className="text-right tabular-nums">{quantitySide(m.qtyOut)}</Td>
                    <Td className="text-right tabular-nums">{valueSide(m.valueIn)}</Td>
                    <Td className="text-right tabular-nums">{valueSide(m.valueOut)}</Td>
                    <Td className="text-right font-medium tabular-nums">{showQuantity(m.runningQty)}</Td>
                    <Td className="text-right font-medium tabular-nums">{showAmount(m.runningValue)}</Td>
                  </tr>
                ))}
              </TBody>
            </Table>
          </TableWrap>
          {ledger.movements.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              No stock movement yet. A purchase bill, a sales invoice or a stock adjustment that uses this item, once
              posted, appears here.
            </p>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
