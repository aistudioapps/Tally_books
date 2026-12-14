import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { cn } from "@/lib/utils";
import {
  getAdjustmentFormData,
  getAdjustmentLines,
  isStockNotice,
  showQuantity,
  type AdjustmentLineView,
  type StockNotice,
} from "@/modules/stock";
import {
  getVoucher,
  numberLabel,
  readableDate,
  readableDateTime,
  todayInIndia,
  type VoucherDetail,
} from "@/modules/vouchers";
import { CompanyNav } from "../../../../_components/company-nav";
import { one, showAmount, showSide } from "../../../vouchers/format";
import { VoucherBadges } from "../../../vouchers/voucher-badges";
import { RelatedVouchers } from "../../../vouchers/voucher-view";
import { AdjustmentPostButton, AdjustmentReplacementButton, AdjustmentReverseForm } from "../adjustment-actions";
import { AdjustmentForm } from "../adjustment-form";
import { adjustmentLineFromSaved } from "../adjustment-model";

export const metadata: Metadata = { title: "Stock adjustment" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const actionLink = cn(buttonVariants({ variant: "outline", size: "sm" }), "h-10 sm:h-8");

/** What a page shows after an action sent the person here: fixed words and the facts of the adjustment, never URL text. */
function noticeContent(
  notice: StockNotice,
  voucher: VoucherDetail,
  base: string,
  can: { create: boolean; reverse: boolean },
): { text: ReactNode; actions?: ReactNode } | null {
  switch (notice) {
    case "saved":
      return { text: "Draft saved. Keep editing it, or post it when it is ready." };
    case "posted":
      return {
        text: (
          <>
            <p className="font-medium">Posted as {numberLabel(voucher.number)}. It is now part of your books.</p>
            <p className="text-muted-foreground text-xs">
              It can no longer be edited; a mistake is corrected by reversing it.
            </p>
          </>
        ),
        actions: (
          <>
            {can.create ? (
              <Link className={actionLink} href={`${base}/stock/adjustments/new`}>
                <Icon name="plus" className="size-3.5" />
                New adjustment
              </Link>
            ) : null}
            <Link className={actionLink} href={`${base}/stock`}>
              Stock summary
            </Link>
            {can.reverse && !voucher.reversedBy ? (
              <Link className={actionLink} href="#corrections">
                <Icon name="undo" className="size-3.5" />
                Reverse
              </Link>
            ) : null}
          </>
        ),
      };
    case "reversed":
      return {
        text: (
          <>
            Adjustment reversed.
            {voucher.reversedBy ? (
              <>
                {" "}
                The reversal is{" "}
                <Link
                  className="font-medium underline underline-offset-4"
                  href={`${base}/vouchers/${voucher.reversedBy.id}`}
                >
                  voucher {numberLabel(voucher.reversedBy.number)}
                </Link>
                . The stock went back at the cost it was recorded at.
              </>
            ) : null}{" "}
            The original is kept unchanged.
          </>
        ),
        actions:
          can.create && voucher.reversedBy && !voucher.replacedBy ? (
            <Link className={actionLink} href="#corrections">
              Replace it
            </Link>
          ) : null,
      };
    case "replacement":
      return { text: "Replacement draft created from the reversed adjustment. Fix what was wrong, then post it." };
    default:
      return null;
  }
}

function Item({ label, children, wide }: { label: string; children: ReactNode; wide?: boolean }) {
  return (
    <div className={cn("min-w-0", wide && "sm:col-span-2 lg:col-span-3")}>
      <dt className="text-muted-foreground text-xs font-medium">{label}</dt>
      <dd className="mt-1 text-sm font-medium break-words">{children}</dd>
    </div>
  );
}

/** A posted (or discarded, or read-only draft) adjustment: its header, its items and the entries it posted. */
function AdjustmentDocument({
  voucher,
  lines,
  companyId,
}: {
  voucher: VoucherDetail;
  lines: AdjustmentLineView[];
  companyId: string;
}) {
  return (
    <article aria-label={`Stock adjustment ${numberLabel(voucher.number)}`} className="bg-card rounded-lg border">
      <dl className="grid gap-x-8 gap-y-3 border-b px-4 py-4 sm:grid-cols-2 sm:px-5 lg:grid-cols-4">
        <Item label="Number">
          {voucher.number ?? (
            <span className="text-muted-foreground font-normal">
              Not numbered yet (numbers are given when it is posted)
            </span>
          )}
        </Item>
        <Item label="Date">
          <time dateTime={voucher.date}>{readableDate(voucher.date)}</time>
        </Item>
        <Item label="Posted on">
          {voucher.postedAt ? (
            readableDateTime(voucher.postedAt)
          ) : (
            <span className="text-muted-foreground font-normal">Not posted</span>
          )}
        </Item>
        <Item label="Status">
          <VoucherBadges
            status={voucher.status}
            reversedBy={voucher.reversedBy}
            reverses={voucher.reverses}
            replaces={voucher.replaces}
          />
        </Item>
        <Item label="Note" wide>
          {voucher.narration ?? <span className="text-muted-foreground font-normal">None</span>}
        </Item>
      </dl>

      <div
        tabIndex={0}
        role="region"
        aria-label="Adjustment lines"
        className="focus-visible:ring-ring relative overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset"
      >
        <table className="w-full min-w-[34rem] text-left text-[13px]">
          <caption className="sr-only">Items of this stock adjustment</caption>
          <thead className="bg-muted/50 text-muted-foreground text-xs font-medium">
            <tr className="h-9">
              <th scope="col" className="w-12 px-4 text-center font-medium">
                Line
              </th>
              <th scope="col" className="px-3 font-medium">
                Item
              </th>
              <th scope="col" className="px-3 font-medium">
                Direction
              </th>
              <th scope="col" className="px-3 text-right font-medium whitespace-nowrap">
                Quantity
              </th>
              <th scope="col" className="px-3 text-right font-medium whitespace-nowrap">
                Value (₹)
              </th>
              <th scope="col" className="px-4 font-medium">
                Reason
              </th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {lines.map((l) => (
              <tr key={l.lineNo} className="h-10">
                <td className="text-muted-foreground px-4 text-center tabular-nums">{l.lineNo}</td>
                <th scope="row" className="px-3 py-2 align-middle font-medium">
                  <Link
                    href={`/companies/${companyId}/items/${l.itemId}`}
                    className="text-primary underline-offset-4 hover:underline"
                  >
                    {l.itemName}
                  </Link>
                </th>
                <td className="px-3">{l.direction === "in" ? "In (added)" : "Out (taken out)"}</td>
                <td className="px-3 text-right whitespace-nowrap tabular-nums">
                  {showQuantity(l.quantity)} {l.itemUnit}
                </td>
                <td className="px-3 text-right whitespace-nowrap tabular-nums">
                  {l.value === null ? (
                    <span className="text-muted-foreground">Valued when posted</span>
                  ) : (
                    showAmount(l.value)
                  )}
                </td>
                <td className="px-4 py-2 break-words">
                  {l.reason ?? (
                    <span className="text-muted-foreground">
                      <span aria-hidden="true">—</span>
                      <span className="sr-only">None</span>
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {voucher.status === "posted" ? (
        <div
          tabIndex={0}
          role="region"
          aria-label="Postings in your books"
          className="focus-visible:ring-ring relative overflow-x-auto rounded-b-lg border-t outline-none focus-visible:ring-2 focus-visible:ring-inset"
        >
          <table className="w-full min-w-[26rem] text-left text-[13px]">
            <caption className="sr-only">Postings of this stock adjustment with debit and credit amounts</caption>
            <thead className="bg-muted/50 text-muted-foreground text-xs font-medium">
              <tr className="h-9">
                <th scope="col" className="px-4 font-medium">
                  Postings in your books
                </th>
                <th scope="col" className="px-3 text-right font-medium whitespace-nowrap">
                  Debit (₹)
                </th>
                <th scope="col" className="px-4 text-right font-medium whitespace-nowrap">
                  Credit (₹)
                </th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {voucher.lines.map((l) => (
                <tr key={l.lineNo} className="h-10">
                  <th scope="row" className="px-4 py-2 align-middle font-medium break-words">
                    {l.ledgerName}
                    {l.kind === "stock_cost" ? (
                      <>
                        {" "}
                        <Badge variant="neutral">System: stock cost</Badge>
                      </>
                    ) : null}
                  </th>
                  <td className="px-3 text-right whitespace-nowrap tabular-nums">{showSide(l.debit)}</td>
                  <td className="px-4 text-right whitespace-nowrap tabular-nums">{showSide(l.credit)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot className="bg-muted/40 border-t font-semibold">
              <tr className="h-10">
                <th scope="row" className="px-4 text-left font-semibold">
                  Total
                </th>
                <td className="px-3 text-right whitespace-nowrap tabular-nums">{showAmount(voucher.totalDebit)}</td>
                <td className="px-4 text-right whitespace-nowrap tabular-nums">{showAmount(voucher.totalCredit)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      ) : null}
    </article>
  );
}

/**
 * One stock adjustment. `companyId` and `voucherId` are a SELECTION HINT and a TARGET (tenant-input reviews TIR-002 /
 * TIR-066): membership and `vouchers.view` are verified in the database, which resolves the voucher inside the verified
 * company (anything else, including a voucher that is not a stock adjustment, is the same generic 404; a reversal voucher has
 * no adjustment lines and opens as a plain voucher). A DRAFT opens in the form; a POSTED adjustment is read-only and has no
 * edit control at all: the only way to correct it is to reverse it (the stock goes back at its recorded cost) and post a
 * replacement.
 */
export default async function AdjustmentPage({
  params,
  searchParams,
}: {
  params: Promise<{ companyId: string; voucherId: string }>;
  searchParams: Promise<{ notice?: string | string[] }>;
}) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId, voucherId } = await params;
  if (!UUID.test(voucherId)) notFound();
  const noticeParam = one((await searchParams).notice);
  const view = await getVoucher(user, companyId, voucherId);
  if (!view || view.voucher.type !== "stock_adjustment") notFound();
  const { voucher, permissions } = view;
  const base = `/companies/${companyId}`;
  // A reversal voucher has no adjustment lines of its own: it opens as a plain voucher.
  if (voucher.reverses) redirect(`${base}/vouchers/${voucher.id}`);
  const lines = (await getAdjustmentLines(user, companyId, voucherId)) ?? [];
  const canCreate = permissions.includes("vouchers.create");
  const canPost = permissions.includes("vouchers.post");
  const canReverse = permissions.includes("vouchers.reverse");
  const form = voucher.status === "draft" && canCreate ? await getAdjustmentFormData(user, companyId) : null;

  const title =
    voucher.status === "posted"
      ? `Stock adjustment ${numberLabel(voucher.number)}`
      : voucher.status === "discarded"
        ? "Stock adjustment (discarded draft)"
        : "Stock adjustment draft";
  const description =
    voucher.status === "posted"
      ? "A posted adjustment is never edited. To correct it, reverse it and post a replacement; the original and its history are kept."
      : voucher.status === "discarded"
        ? "This draft was discarded. It never reached your books."
        : "A draft is not part of your books until it is posted. You can change it freely until then.";
  const notice = isStockNotice(noticeParam)
    ? noticeContent(noticeParam, voucher, base, { create: canCreate, reverse: canReverse })
    : null;
  const reversed = voucher.reversedBy !== null;
  const replaced = voucher.replacedBy !== null;
  const canReverseNow = voucher.status === "posted" && !reversed && canReverse;
  const canReplaceNow = voucher.status === "posted" && reversed && !replaced && canCreate;

  return (
    <div className="space-y-5">
      <div className="space-y-5">
        <PageHeader
          title={title}
          back={{ href: `${base}/stock/adjustments`, label: "Back to stock adjustments" }}
          description={description}
        />
        <CompanyNav companyId={companyId} permissions={permissions} current="" />
      </div>

      {notice ? (
        <Alert variant="success" role="status" className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 items-start gap-2.5">
            <Icon name="check" className="text-success mt-0.5 size-4 shrink-0" />
            <div className="min-w-0">{notice.text}</div>
          </div>
          {notice.actions ? <div className="flex flex-wrap items-center gap-2">{notice.actions}</div> : null}
        </Alert>
      ) : null}

      {voucher.status === "draft" && voucher.replaces ? (
        <Alert variant="info">
          This draft replaces{" "}
          <Link
            className="font-medium underline underline-offset-4"
            href={`${base}/stock/adjustments/${voucher.replaces.id}`}
          >
            adjustment {numberLabel(voucher.replaces.number)}
          </Link>
          , which has been reversed. Posting it completes the correction.
        </Alert>
      ) : null}

      {form ? (
        <AdjustmentForm
          companyId={companyId}
          voucherId={voucher.id}
          initial={{
            date: voucher.date,
            narration: voucher.narration ?? "",
            lines: lines.map((l, i) => adjustmentLineFromSaved(`line-${i}`, l)),
          }}
          items={form.items}
          years={form.years}
          stockLedgersChosen={form.stockLedgersChosen}
          canPost={canPost}
        />
      ) : (
        <AdjustmentDocument voucher={voucher} lines={lines} companyId={companyId} />
      )}

      {voucher.status === "draft" && !form && canPost ? (
        <section aria-labelledby="post-heading" className="bg-card space-y-2 rounded-lg border p-4 sm:p-5">
          <h2 id="post-heading" className="text-[15px] font-semibold">
            Post this draft
          </h2>
          <p className="text-muted-foreground text-sm">
            Posting gives the adjustment its number, adds it to your books and moves the stock. It must fall in an open
            financial year.
          </p>
          <AdjustmentPostButton companyId={companyId} voucherId={voucher.id} />
        </section>
      ) : null}

      <div className="grid items-start gap-4 empty:hidden lg:grid-cols-2 lg:[&>*:only-child]:col-span-2 [&>*]:min-w-0">
        <RelatedVouchers voucher={voucher} base={`${base}/vouchers`} />
        {canReverseNow || canReplaceNow ? (
          <section
            id="corrections"
            aria-labelledby="corrections-heading"
            className="bg-card scroll-mt-20 rounded-lg border"
          >
            <div className="border-b px-4 py-3 sm:px-5">
              <h2 id="corrections-heading" className="text-[15px] font-semibold">
                Corrections
              </h2>
              <p className="text-muted-foreground mt-0.5 text-sm">
                A posted adjustment is never edited. Reverse it (the stock goes back at the cost it was recorded at,
                never re-valued), then create a replacement draft and post it.
              </p>
            </div>
            <div className="px-4 py-4 sm:px-5">
              {canReverseNow ? (
                <AdjustmentReverseForm companyId={companyId} voucherId={voucher.id} today={todayInIndia()} />
              ) : (
                <AdjustmentReplacementButton companyId={companyId} voucherId={voucher.id} />
              )}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}
