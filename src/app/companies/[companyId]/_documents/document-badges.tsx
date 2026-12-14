import {
  DOCUMENT_STATUS_LABELS,
  DOCUMENT_STATUS_TONES,
  type DocumentStatus,
} from "@/components/documents/document-pure";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

/** The state of a document and how it is tied to a revision. Always words, never colour alone. */
export function DocumentStateBadges({
  status,
  revises,
  className,
}: {
  status: DocumentStatus;
  /** Set when this document is a revision of an earlier one. */
  revises?: boolean;
  /** Layout hook: a table row keeps the badges on one line (`flex-nowrap`); elsewhere they wrap. */
  className?: string;
}) {
  return (
    <div className={cn("flex flex-wrap items-center gap-1", className)}>
      <Badge variant={DOCUMENT_STATUS_TONES[status]}>{DOCUMENT_STATUS_LABELS[status]}</Badge>
      {revises ? <Badge variant="info">Revision</Badge> : null}
    </div>
  );
}
