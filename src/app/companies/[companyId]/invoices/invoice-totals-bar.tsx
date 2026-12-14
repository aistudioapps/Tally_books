"use client";

import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { amountInWords } from "@/components/invoices/invoice-pure";
import { Badge } from "@/components/ui/badge";
import { formatInr } from "@/lib/money";
import { blockerText, signedRoundOff, type InvoiceTotals } from "./invoice-model";

/**
 * The live totals of the invoice, kept in view at the bottom of the screen while the lines are typed: Subtotal (the exact
 * sum of the line amounts), Tax (only when a line carries a GST rate; Phase 4), Round off (signed, "+0.50" or "-0.49"), the whole-rupee Total (CA-12: only the total is rounded)
 * and the total in words, plus a chip that says in words whether the document can be saved, and the form's buttons.
 * Exact `Money` arithmetic only; nothing here is ever a JavaScript number.
 *
 * The chip is a polite live region: its words change only when the state flips, never with every keystroke.
 */
export function InvoiceTotalsBar({
  totals,
  actions,
  noun = "Invoice",
}: {
  totals: InvoiceTotals;
  actions?: ReactNode;
  /** What the totals belong to, for the group's name ("Invoice totals"); a quotation or order passes its own kind (Phase 3c). */
  noun?: string;
}) {
  const { preview } = totals;
  const ready = preview.blocker === null;
  const empty = totals.filledLines === 0;
  const explanation = blockerText(totals);
  const showTotal = !empty && preview.blocker !== "out_of_range";
  const words = showTotal && !preview.total.isZero() ? amountInWords(preview.total.toString()) : null;
  return (
    <div className="bg-card space-y-2 rounded-lg border px-3 py-2.5 shadow-xs sm:px-4">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2.5">
        <div role="group" aria-label={`${noun} totals`} className="flex min-w-0 flex-wrap items-center gap-x-6 gap-y-2">
          <dl className="flex flex-wrap gap-x-6 gap-y-1">
            <Figure label="Subtotal" testId="invoice-subtotal" value={formatInr(preview.subtotal, { symbol: true })} />
            {totals.tax ? (
              <Figure label="Tax" testId="invoice-tax" value={formatInr(totals.tax.tax, { symbol: true })} />
            ) : null}
            <Figure label="Round off" testId="invoice-round-off" value={signedRoundOff(preview.roundOff)} />
            <Figure label="Total" testId="invoice-total" value={formatInr(preview.total, { symbol: true })} strong />
          </dl>
          <p role="status" className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-sm">
            {ready ? (
              <Badge variant="success">
                <Icon name="check" className="size-3" /> Ready to save
              </Badge>
            ) : empty ? (
              <Badge variant="neutral">
                <Icon name="info" className="size-3" /> Nothing entered yet
              </Badge>
            ) : (
              <Badge variant="warning">
                <Icon name="alert" className="size-3" /> Not ready to save
              </Badge>
            )}
            {!ready && explanation ? <span className="text-muted-foreground text-xs">{explanation}</span> : null}
          </p>
        </div>
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
      <p className="text-muted-foreground text-xs" data-testid="invoice-total-words">
        <span className="font-medium">In words:</span> {words ?? "—"}
      </p>
    </div>
  );
}

function Figure({ label, value, testId, strong }: { label: string; value: string; testId: string; strong?: boolean }) {
  return (
    <div>
      <dt className="text-muted-foreground text-[11px] leading-4 font-medium">{label}</dt>
      <dd
        className={`leading-5 font-semibold tabular-nums ${strong ? "text-base sm:text-[17px]" : "text-sm sm:text-[15px]"}`}
        data-testid={testId}
      >
        {value}
      </dd>
    </div>
  );
}
