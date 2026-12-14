import type { ReactNode } from "react";
import { DataTableView, type Column } from "@/components/ui/data-table";
import { describeEvent, formatAmountText, formatIst, type AuditRecord, type DescribedEvent } from "@/modules/audit";

/** One row ready to print: the record (for the technical facts) and its description (who, what, amount, details). */
interface Row {
  record: AuditRecord;
  event: DescribedEvent;
}

/** What the expanded details say, by kind of row: an update shows before and after, the others just the values. */
function ChangeList({ row }: { row: Row }) {
  const { record, event } = row;
  const update = record.source === "trigger" && record.action === "update";
  return (
    <details className="group py-1">
      <summary className="text-primary focus-visible:ring-ring cursor-pointer rounded-sm text-[13px] underline-offset-4 outline-none hover:underline focus-visible:ring-2">
        {event.summary}
      </summary>
      <dl className="mt-2 max-w-xl space-y-1.5 text-[13px]">
        {event.changes.map((c) => (
          <div key={c.key} className="grid gap-x-3 sm:grid-cols-[11rem_1fr]">
            <dt className="text-muted-foreground">{c.label}</dt>
            <dd className="min-w-0 break-words">
              {c.reference ? (
                <span className="text-muted-foreground">changed</span>
              ) : update ? (
                <>
                  <span className="text-muted-foreground">{c.before ?? "(empty)"}</span>{" "}
                  <span aria-hidden="true">→</span>
                  <span className="sr-only"> changed to </span>{" "}
                  <span className="font-medium">{c.after ?? "(empty)"}</span>
                </>
              ) : (
                <span className="font-medium">{c.after ?? c.before ?? "(empty)"}</span>
              )}
            </dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

const columns: Column<Row>[] = [
  {
    id: "when",
    header: "When",
    className: "whitespace-nowrap",
    cell: ({ record }) => {
      const when = formatIst(record.atUtc);
      return when ? (
        <time dateTime={when.utc} title={`${when.utc} (UTC)`}>
          {when.display}
        </time>
      ) : (
        <span>{record.atUtc}</span>
      );
    },
  },
  {
    id: "who",
    header: "Who",
    className: "whitespace-nowrap",
    cell: ({ event }) =>
      event.who.system ? (
        <span className="text-muted-foreground">{event.who.name}</span>
      ) : (
        <>
          <span className="font-medium">{event.who.name}</span>
          {event.who.note ? <span className="text-muted-foreground block text-xs">{event.who.note}</span> : null}
        </>
      ),
  },
  {
    id: "what",
    header: "What",
    className: "min-w-64",
    // The technical pair (`ledgers insert`) stays visible under the sentence: support and the E2E tests read it, and it
    // is the exact name of the kind of record in the exports.
    cell: ({ event, record }) => (
      <>
        <span className="font-medium">{event.sentence}</span>
        <span className="text-muted-foreground block font-mono text-[11px]">
          {record.entityType} {record.action}
        </span>
      </>
    ),
  },
  {
    id: "amount",
    header: "Amount (₹)",
    numeric: true,
    className: "whitespace-nowrap",
    cell: ({ event }) => {
      const shown = formatAmountText(event.amount);
      return (
        shown ?? (
          <span className="text-muted-foreground">
            <span aria-hidden="true">—</span>
            <span className="sr-only">No amount</span>
          </span>
        )
      );
    },
  },
  {
    id: "details",
    header: "Details",
    className: "min-w-48 max-w-72",
    cell: (row) =>
      row.event.changes.length > 0 ? (
        <ChangeList row={row} />
      ) : (
        <span className="text-muted-foreground">
          <span aria-hidden="true">—</span>
          <span className="sr-only">{row.event.summary}</span>
        </span>
      ),
  },
];

/**
 * The audit events as one table, newest first. Server-rendered: the descriptions are built on the server from the
 * rows the database returned for this company, and the expanded details are plain `<details>` elements (no script).
 */
export function AuditTable({ records, empty }: { records: readonly AuditRecord[]; empty: ReactNode }) {
  const rows: Row[] = records.map((record) => ({ record, event: describeEvent(record) }));
  return (
    <DataTableView
      columns={columns}
      rows={rows}
      rowKey={(r) => r.record.id}
      caption="Audit events, newest first"
      empty={empty}
    />
  );
}
