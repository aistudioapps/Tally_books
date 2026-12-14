import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { VOUCHER_STATUS_LABELS, type VoucherRef, type VoucherStatus } from "@/modules/vouchers";

const STATUS_VARIANT = { draft: "warning", posted: "success", discarded: "neutral" } as const;

/** The status of a voucher and how it is tied to the others. Always words, never colour alone. */
export function VoucherBadges({
  status,
  reversedBy,
  reverses,
  replaces,
  isYearEndClosing = false,
  className,
}: {
  status: VoucherStatus;
  reversedBy: VoucherRef | null;
  reverses: VoucherRef | null;
  replaces: VoucherRef | null;
  /** The year-end closing journal (or its reversal) of a company that closes years to reserves (D-061). */
  isYearEndClosing?: boolean;
  /** Layout hook: a table row keeps the badges on one line (`flex-nowrap`); elsewhere they wrap. */
  className?: string;
}) {
  return (
    <div className={cn("flex flex-wrap items-center gap-1", className)}>
      <Badge variant={STATUS_VARIANT[status]}>{VOUCHER_STATUS_LABELS[status]}</Badge>
      {reversedBy ? <Badge variant="warning">Reversed</Badge> : null}
      {reverses ? <Badge variant="info">Reversal of {reverses.number ?? "a voucher"}</Badge> : null}
      {replaces ? <Badge variant="info">Replacement</Badge> : null}
      {isYearEndClosing ? <Badge variant="info">Year-end closing</Badge> : null}
    </div>
  );
}
