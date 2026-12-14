import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { Alert } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { cn } from "@/lib/utils";
import {
  getVoucher,
  getVoucherFormData,
  GUIDANCE_NOTE,
  isInvoiceVoucherType,
  isNoteVoucherType,
  isVoucherNotice,
  isVoucherType,
  numberLabel,
  todayInIndia,
  TYPE_GUIDANCE,
  VOUCHER_TYPE_LABELS,
  type VoucherDetail,
  type VoucherNotice,
} from "@/modules/vouchers";
import { CompanyNav } from "../../../_components/company-nav";
import { PostDraftButton } from "../detail-actions";
import { lineFromSaved } from "../entry-model";
import { one } from "../format";
import { VoucherForm } from "../voucher-form";
import { CorrectionsCard, RelatedVouchers, VoucherDocument } from "../voucher-view";

export const metadata: Metadata = { title: "Voucher" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const actionLink = cn(buttonVariants({ variant: "outline", size: "sm" }), "h-10 sm:h-8");

/**
 * What a page shows after an action sent the person here: fixed words and the facts of the voucher, never URL text,
 * with the next things a person usually wants to do (only what this person may do).
 */
function noticeContent(
  notice: VoucherNotice,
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
            {can.create && isVoucherType(voucher.type) ? (
              <Link className={actionLink} href={`${base}/new?type=${voucher.type}`}>
                <Icon name="plus" className="size-3.5" />
                New {VOUCHER_TYPE_LABELS[voucher.type].toLowerCase()}
              </Link>
            ) : null}
            <Link className={actionLink} href={base}>
              All vouchers
            </Link>
            {can.reverse && !voucher.reverses && !voucher.reversedBy && !voucher.isYearEndClosing ? (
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
            Voucher reversed.
            {voucher.reversedBy ? (
              <>
                {" "}
                The reversal is{" "}
                <Link className="font-medium underline underline-offset-4" href={`${base}/${voucher.reversedBy.id}`}>
                  voucher {numberLabel(voucher.reversedBy.number)}
                </Link>
                .
              </>
            ) : null}{" "}
            The original is kept unchanged.
          </>
        ),
        actions:
          can.create && voucher.reversedBy && !voucher.replacedBy && !voucher.isYearEndClosing ? (
            <Link className={actionLink} href="#corrections">
              Replace it
            </Link>
          ) : null,
      };
    case "replacement":
      return { text: "Replacement draft created from the reversed voucher. Fix what was wrong, then post it." };
    default:
      return null;
  }
}

/**
 * One voucher. `companyId` and `voucherId` are a SELECTION HINT and a TARGET (tenant-input reviews TIR-002 / TIR-004):
 * membership and `vouchers.view` are verified in the database, which resolves the voucher inside the verified company
 * (anything else is the same generic 404). A DRAFT opens in the entry form; a POSTED voucher is read-only and has no
 * edit control at all: the only way to correct it is to reverse it and post a replacement.
 */
export default async function VoucherPage({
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
  if (!view) notFound();
  const { voucher, permissions } = view;
  const canCreate = permissions.includes("vouchers.create");
  const canPost = permissions.includes("vouchers.post");
  const canReverse = permissions.includes("vouchers.reverse");
  const base = `/companies/${companyId}/vouchers`;
  const typeLabel = VOUCHER_TYPE_LABELS[voucher.type];
  // An invoice (sales or purchase) is edited on its own invoice page, never in the generic grid (Phase 3a, AC-1).
  const form =
    voucher.status === "draft" && canCreate && isVoucherType(voucher.type)
      ? await getVoucherFormData(user, companyId)
      : null;

  const title =
    voucher.status === "posted"
      ? `${typeLabel} voucher ${numberLabel(voucher.number)}`
      : voucher.status === "discarded"
        ? `${typeLabel} draft (discarded)`
        : `${typeLabel} draft`;
  const description =
    voucher.status === "posted"
      ? "Posted vouchers are never edited. To correct one, reverse it and post a replacement; the original and its history are kept."
      : voucher.status === "discarded"
        ? "This draft was discarded. It never reached your books."
        : "A draft is not part of your books until it is posted. You can change it freely until then.";
  const notice = isVoucherNotice(noticeParam)
    ? noticeContent(noticeParam, voucher, base, { create: canCreate, reverse: canReverse })
    : null;

  return (
    <div className="space-y-5">
      <div className="space-y-5">
        <PageHeader
          title={title}
          back={{ href: base, label: "Back to vouchers" }}
          description={description}
          actions={
            !notice && voucher.status === "posted" && canCreate && isVoucherType(voucher.type) ? (
              <Link className={actionLink} href={`${base}/new?type=${voucher.type}`}>
                <Icon name="plus" className="size-3.5" />
                New {typeLabel.toLowerCase()}
              </Link>
            ) : undefined
          }
        />
        <CompanyNav companyId={companyId} permissions={permissions} current="/vouchers" />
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
          <Link className="font-medium underline underline-offset-4" href={`${base}/${voucher.replaces.id}`}>
            voucher {numberLabel(voucher.replaces.number)}
          </Link>
          , which has been reversed. Posting it completes the correction.
        </Alert>
      ) : null}

      {isInvoiceVoucherType(voucher.type) && !voucher.reverses ? (
        <Alert variant="info">
          This is {voucher.type === "sales" ? "a sales invoice" : "a purchase bill"}.{" "}
          <Link
            className="font-medium underline underline-offset-4"
            href={`/companies/${companyId}/invoices/${voucher.id}`}
          >
            Open it as {voucher.type === "sales" ? "an invoice" : "a bill"}
          </Link>{" "}
          to see its lines and totals{voucher.status === "draft" ? ", or to edit it" : ""}.
        </Alert>
      ) : null}

      {voucher.type === "stock_adjustment" && !voucher.reverses ? (
        <Alert variant="info">
          This is a stock adjustment.{" "}
          <Link
            className="font-medium underline underline-offset-4"
            href={`/companies/${companyId}/stock/adjustments/${voucher.id}`}
          >
            Open it as a stock adjustment
          </Link>{" "}
          to see its items and quantities{voucher.status === "draft" ? ", or to edit it" : ""}.
        </Alert>
      ) : null}

      {isNoteVoucherType(voucher.type) && !voucher.reverses ? (
        <Alert variant="info">
          This is {voucher.type === "credit_note" ? "a credit note" : "a debit note"}.{" "}
          <Link
            className="font-medium underline underline-offset-4"
            href={`/companies/${companyId}/${voucher.type === "credit_note" ? "credit-notes" : "debit-notes"}/${voucher.id}`}
          >
            Open it as {voucher.type === "credit_note" ? "a credit note" : "a debit note"}
          </Link>{" "}
          to see its lines and the invoice it is against{voucher.status === "draft" ? ", or to edit it" : ""}.
        </Alert>
      ) : null}

      {form && isVoucherType(voucher.type) ? (
        <VoucherForm
          companyId={companyId}
          voucherId={voucher.id}
          type={voucher.type}
          typeLabel={typeLabel}
          guidance={{ ...TYPE_GUIDANCE[voucher.type], note: GUIDANCE_NOTE }}
          initial={{
            date: voucher.date,
            narration: voucher.narration ?? "",
            lines: voucher.lines.map((l, i) => lineFromSaved(`line-${i}`, l)),
          }}
          ledgers={form.ledgers}
          years={form.years}
          canPost={canPost}
        />
      ) : (
        <VoucherDocument voucher={voucher} />
      )}

      {voucher.status === "draft" && !form && canPost ? (
        <section aria-labelledby="post-heading" className="bg-card space-y-2 rounded-lg border p-4 sm:p-5">
          <h2 id="post-heading" className="text-[15px] font-semibold">
            Post this draft
          </h2>
          <p className="text-muted-foreground text-sm">
            Posting gives the voucher its number and adds it to your books. It must balance and fall in an open
            financial year.
          </p>
          <PostDraftButton companyId={companyId} voucherId={voucher.id} />
        </section>
      ) : null}

      <div className="grid items-start gap-4 empty:hidden lg:grid-cols-2 lg:[&>*:only-child]:col-span-2">
        <RelatedVouchers voucher={voucher} base={base} />
        <CorrectionsCard
          voucher={voucher}
          companyId={companyId}
          today={todayInIndia()}
          canReverse={canReverse}
          canCreate={canCreate}
        />
      </div>
    </div>
  );
}
