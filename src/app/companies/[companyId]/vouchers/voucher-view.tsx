import Link from "next/link";
import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import {
  numberLabel,
  readableDate,
  readableDateTime,
  VOUCHER_STATUS_LABELS,
  VOUCHER_TYPE_LABELS,
  type VoucherDetail,
} from "@/modules/vouchers";
import { ReplacementButton, ReverseForm } from "./detail-actions";
import { showAmount, showSide } from "./format";
import { VoucherBadges } from "./voucher-badges";

/**
 * A voucher as a read-only document: a header block (type, number, date, status, posting time, narration), the lines
 * with Debit and Credit columns and the totals. Nothing here can change the voucher; corrections live in their own
 * card (reverse, then replace) and never touch the original.
 */
export function VoucherDocument({ voucher }: { voucher: VoucherDetail }) {
  const typeLabel = VOUCHER_TYPE_LABELS[voucher.type];
  return (
    <article aria-label={`${typeLabel} voucher ${numberLabel(voucher.number)}`} className="bg-card rounded-lg border">
      <dl className="grid gap-x-8 gap-y-3 border-b px-4 py-4 sm:grid-cols-2 sm:px-5 lg:grid-cols-4">
        <Item label="Type">{typeLabel}</Item>
        <Item label="Number">
          {voucher.number ?? (
            <span className="text-muted-foreground font-normal">
              Not numbered yet (numbers are given when a voucher is posted)
            </span>
          )}
        </Item>
        <Item label="Date">
          <time dateTime={voucher.date}>{readableDate(voucher.date)}</time>
        </Item>
        {voucher.postedAt ? (
          <Item label="Posted on">{readableDateTime(voucher.postedAt)}</Item>
        ) : (
          <Item label="Posted on">
            <span className="text-muted-foreground font-normal">Not posted</span>
          </Item>
        )}
        <Item label="Status">
          <VoucherBadges
            status={voucher.status}
            reversedBy={voucher.reversedBy}
            reverses={voucher.reverses}
            replaces={voucher.replaces}
            isYearEndClosing={voucher.isYearEndClosing}
          />
        </Item>
        <Item label="Narration" wide>
          {voucher.narration ?? <span className="text-muted-foreground font-normal">None</span>}
        </Item>
      </dl>
      <LinesTable voucher={voucher} />
    </article>
  );
}

function Item({ label, children, wide }: { label: string; children: ReactNode; wide?: boolean }) {
  return (
    <div className={cn("min-w-0", wide && "sm:col-span-2 lg:col-span-3")}>
      <dt className="text-muted-foreground text-xs font-medium">{label}</dt>
      <dd className="mt-1 text-sm font-medium break-words">{children}</dd>
    </div>
  );
}

/** The lines of a voucher with Debit and Credit columns and the totals. The ledger is the row header. */
export function LinesTable({ voucher }: { voucher: VoucherDetail }) {
  return (
    <div
      // A scrollable region must be keyboard focusable (WCAG 2.1.1); on a phone the table scrolls inside this box.
      // `relative` keeps the visually hidden caption and labels inside it from widening the page.
      tabIndex={0}
      role="region"
      aria-label="Voucher lines"
      className="focus-visible:ring-ring relative overflow-x-auto rounded-b-lg outline-none focus-visible:ring-2 focus-visible:ring-inset"
    >
      <table className="w-full min-w-[34rem] text-left text-[13px]">
        <caption className="sr-only">Lines of this voucher with debit and credit amounts</caption>
        <thead className="bg-muted/50 text-muted-foreground text-xs font-medium">
          <tr className="h-9">
            <th scope="col" className="w-12 px-4 text-center font-medium">
              Line
            </th>
            <th scope="col" className="px-3 font-medium">
              Ledger
            </th>
            <th scope="col" className="px-3 text-right font-medium whitespace-nowrap">
              Debit (₹)
            </th>
            <th scope="col" className="px-3 text-right font-medium whitespace-nowrap">
              Credit (₹)
            </th>
            <th scope="col" className="px-4 font-medium">
              Narration
            </th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {voucher.lines.map((l) => (
            <tr key={l.lineNo} className="h-10">
              <td className="text-muted-foreground px-4 text-center tabular-nums">{l.lineNo}</td>
              <th scope="row" className="px-3 py-2 align-middle font-medium">
                {l.ledgerName}
                {!l.ledgerActive ? (
                  <>
                    {" "}
                    <Badge variant="neutral">Inactive ledger</Badge>
                  </>
                ) : null}
              </th>
              <td className="px-3 text-right whitespace-nowrap tabular-nums">{showSide(l.debit)}</td>
              <td className="px-3 text-right whitespace-nowrap tabular-nums">{showSide(l.credit)}</td>
              <td className="px-4 py-2 break-words">
                {l.narration ?? (
                  <span className="text-muted-foreground">
                    <span aria-hidden="true">—</span>
                    <span className="sr-only">None</span>
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot className="bg-muted/40 border-t font-semibold">
          <tr className="h-10">
            <th scope="row" colSpan={2} className="px-4 text-left font-semibold">
              Total
            </th>
            <td className="px-3 text-right whitespace-nowrap tabular-nums">{showAmount(voucher.totalDebit)}</td>
            <td className="px-3 text-right whitespace-nowrap tabular-nums">{showAmount(voucher.totalCredit)}</td>
            <td className="text-muted-foreground px-4 text-xs font-normal">
              {voucher.totalDebit === voucher.totalCredit ? (
                <span className="inline-flex items-center gap-1">
                  <Icon name="check" className="text-success size-3.5" /> Debits equal credits
                </span>
              ) : null}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

const linkClass =
  "text-primary focus-visible:ring-ring rounded-sm font-medium underline underline-offset-4 outline-none focus-visible:ring-2";

interface Step {
  key: string;
  /** What the voucher is to this one, as the link says it: "Reversed by 14". */
  link?: ReactNode;
  /** Words for the voucher shown on this page itself. */
  current?: ReactNode;
  note?: string;
}

/**
 * The correction chain of a voucher as a small vertical timeline, oldest first:
 * "Reverses 12" / "Replaces 12" (earlier), this voucher, "Reversed by 14" / "Replaced by 15" (later).
 * Each entry is a link to that voucher. Nothing is shown for a voucher that is not tied to any other.
 */
export function RelatedVouchers({ voucher, base }: { voucher: VoucherDetail; base: string }) {
  const before: Step[] = [];
  const after: Step[] = [];
  if (voucher.reverses) {
    before.push({
      key: "reverses",
      link: (
        <Link className={linkClass} href={`${base}/${voucher.reverses.id}`}>
          Reverses {numberLabel(voucher.reverses.number)}
        </Link>
      ),
      note: voucher.reverses.reason ? `Reason: ${voucher.reverses.reason}` : undefined,
    });
  }
  if (voucher.replaces) {
    before.push({
      key: "replaces",
      link: (
        <Link className={linkClass} href={`${base}/${voucher.replaces.id}`}>
          Replaces {numberLabel(voucher.replaces.number)}
        </Link>
      ),
    });
  }
  if (voucher.reversedBy) {
    after.push({
      key: "reversedBy",
      link: (
        <Link className={linkClass} href={`${base}/${voucher.reversedBy.id}`}>
          Reversed by {numberLabel(voucher.reversedBy.number)}
        </Link>
      ),
      note: voucher.reversedBy.reason ? `Reason: ${voucher.reversedBy.reason}` : undefined,
    });
  }
  if (voucher.replacedBy) {
    after.push({
      key: "replacedBy",
      link: (
        <Link className={linkClass} href={`${base}/${voucher.replacedBy.id}`}>
          Replaced by {voucher.replacedBy.number ?? "a draft"}
        </Link>
      ),
      note: voucher.replacedBy.status === "draft" ? `${VOUCHER_STATUS_LABELS.draft}: not yet posted` : undefined,
    });
  }
  if (before.length + after.length === 0) return null;

  const steps: Step[] = [
    ...before,
    {
      key: "current",
      current: (
        <>
          This voucher{" "}
          {voucher.number ? <span className="text-muted-foreground font-normal">({voucher.number})</span> : null}
        </>
      ),
      note:
        voucher.status === "draft"
          ? `${VOUCHER_STATUS_LABELS.draft}: not yet posted`
          : VOUCHER_STATUS_LABELS[voucher.status],
    },
    ...after,
  ];
  return (
    <section aria-labelledby="chain-heading" className="bg-card rounded-lg border p-4 sm:p-5">
      <h2 id="chain-heading" className="text-[15px] font-semibold">
        Related vouchers
      </h2>
      <p className="text-muted-foreground mt-0.5 text-xs">
        How this voucher is tied to the others, oldest first. Each one is kept as it was posted.
      </p>
      <ol className="mt-4">
        {steps.map((step, index) => {
          const isCurrent = step.key === "current";
          const last = index === steps.length - 1;
          return (
            <li
              key={step.key}
              aria-current={isCurrent ? "step" : undefined}
              className={cn(
                "relative pb-4 pl-7 text-sm last:pb-0",
                !last && "before:bg-border before:absolute before:top-4 before:bottom-0 before:left-[7px] before:w-px",
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "absolute top-1 left-0 size-[15px] rounded-full border-2",
                  isCurrent ? "border-primary bg-primary" : "border-muted-foreground/50 bg-card",
                )}
              />
              <div className={cn("flex flex-wrap items-baseline gap-x-2 gap-y-0.5", isCurrent && "font-semibold")}>
                {step.current ?? step.link}
              </div>
              {step.note ? <p className="text-muted-foreground mt-0.5 text-xs break-words">{step.note}</p> : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/**
 * The corrections of a POSTED voucher, in a card of their own: the original is never edited, so a mistake is corrected
 * in two steps (a reversal, then a replacement). Only what this person may do and what is still open is offered; the
 * database re-checks every action. Renders nothing when there is nothing to explain or do.
 */
export function CorrectionsCard({
  voucher,
  companyId,
  today,
  canReverse,
  canCreate,
}: {
  voucher: VoucherDetail;
  companyId: string;
  /** Today's date for the reversal, "YYYY-MM-DD" (decided on the server so the first render matches). */
  today: string;
  canReverse: boolean;
  canCreate: boolean;
}) {
  if (voucher.status !== "posted") return null;
  if (voucher.isYearEndClosing) {
    // The closing journal (and its reversal) is only ever undone by re-opening the year; the database refuses the rest.
    return (
      <section
        id="corrections"
        aria-labelledby="corrections-heading"
        className="bg-card scroll-mt-20 rounded-lg border"
      >
        <div className="border-b px-4 py-3 sm:px-5">
          <h2 id="corrections-heading" className="text-[15px] font-semibold">
            Corrections
          </h2>
        </div>
        <p className="flex items-start gap-2 px-4 py-4 text-sm sm:px-5">
          <Icon name="info" className="text-info mt-0.5 size-4 shrink-0" />
          <span>
            This is a year-end closing journal. It is never edited, reversed or replaced on its own: to undo it, re-open
            its financial year on the{" "}
            <Link className="font-medium underline underline-offset-4" href={`/companies/${companyId}/financial-years`}>
              Financial years
            </Link>{" "}
            page, which posts a reversal of it and keeps the original.
          </span>
        </p>
      </section>
    );
  }
  const isReversal = voucher.reverses !== null;
  const reversed = voucher.reversedBy !== null;
  const replaced = voucher.replacedBy !== null;
  const canReverseNow = !isReversal && !reversed && canReverse;
  const canReplaceNow = reversed && !replaced && canCreate;
  if (!isReversal && !canReverseNow && !canReplaceNow) return null;

  const steps = [
    {
      key: "reverse",
      title: "Reverse it",
      text: "A mirror voucher with every debit and credit swapped cancels this one in your books. This voucher is kept unchanged.",
      done: reversed,
    },
    {
      key: "replace",
      title: "Create a replacement draft",
      text: "A new draft, pre-filled with the original lines. Fix what was wrong.",
      done: replaced,
    },
    {
      key: "post",
      title: "Post the replacement",
      text: "It gets its own number and links back to the original.",
      done: voucher.replacedBy?.status === "posted",
    },
  ];
  const next = steps.find((s) => !s.done)?.key;

  return (
    <section id="corrections" aria-labelledby="corrections-heading" className="bg-card scroll-mt-20 rounded-lg border">
      <div className="border-b px-4 py-3 sm:px-5">
        <h2 id="corrections-heading" className="text-[15px] font-semibold">
          Corrections
        </h2>
        <p className="text-muted-foreground mt-0.5 text-sm">
          A posted voucher is never edited or deleted: the original and its history are always kept. A mistake is
          corrected with a reversal and a replacement.
        </p>
      </div>
      <div className="space-y-5 px-4 py-4 sm:px-5">
        {!isReversal ? (
          <ol aria-label="How a correction works" className="grid gap-2 sm:grid-cols-3">
            {steps.map((step, index) => (
              <li
                key={step.key}
                className={cn(
                  "rounded-md border px-3 py-2 text-xs",
                  step.key === next ? "border-primary/40 bg-accent/50" : "bg-muted/30",
                )}
              >
                <p className="flex items-center gap-1.5 text-[13px] font-semibold">
                  <span aria-hidden="true" className="text-muted-foreground tabular-nums">
                    {index + 1}.
                  </span>
                  {step.title}
                  {step.done ? (
                    <Badge variant="success" className="ml-auto">
                      <Icon name="check" className="size-3" /> Done
                    </Badge>
                  ) : step.key === next ? (
                    <Badge variant="info" className="ml-auto">
                      Next
                    </Badge>
                  ) : null}
                </p>
                <p className="text-muted-foreground mt-1">{step.text}</p>
              </li>
            ))}
          </ol>
        ) : null}

        {isReversal ? (
          <p className="flex items-start gap-2 text-sm">
            <Icon name="info" className="text-info mt-0.5 size-4 shrink-0" />
            <span>
              This voucher is itself a reversal, so it cannot be reversed or edited. To correct the original, use its
              page.
            </span>
          </p>
        ) : null}

        {canReverseNow ? (
          <div className="space-y-3">
            <div>
              <h3 className="text-sm font-semibold">Reverse this voucher</h3>
              <p className="text-muted-foreground mt-0.5 text-sm">
                Reversing posts a new voucher on the date below. A reversal cannot itself be reversed; correct a mistake
                with a replacement.
              </p>
            </div>
            <ReverseForm companyId={companyId} voucherId={voucher.id} today={today} />
          </div>
        ) : null}

        {canReplaceNow ? (
          <div className="space-y-3">
            <div>
              <h3 className="text-sm font-semibold">Correct it with a replacement</h3>
              <p className="text-muted-foreground mt-0.5 text-sm">
                This voucher has been reversed. Create a draft pre-filled with its lines, fix what was wrong, then post
                it.
              </p>
            </div>
            <ReplacementButton companyId={companyId} voucherId={voucher.id} />
          </div>
        ) : null}
      </div>
    </section>
  );
}
