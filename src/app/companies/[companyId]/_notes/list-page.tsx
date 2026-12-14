import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import {
  ApplyButton,
  buildHref,
  DataTableView,
  DateField,
  FilterChips,
  FilterForm,
  PaginationBar,
  pageRange,
  RowLink,
  SearchField,
  TableEmpty,
  Toolbar,
  type Column,
} from "@/components/ui/data-table";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import {
  DEFAULT_NOTE_PAGE_SIZE,
  listNotes,
  NOTE_SLUGS,
  NOTE_STRUCTURE_NOTE,
  NOTE_WORDS,
  parseNoteListQuery,
  type NoteKind,
  type NoteSort,
  type NoteSortDirection,
  type NoteSummary,
} from "@/modules/credit-debit-notes";
import { readableDate, VOUCHER_STATUS_LABELS } from "@/modules/vouchers";
import { one, showAmount } from "../invoices/format";
import { InvoiceStateBadges } from "../invoices/invoice-badges";

const DEFAULT_SORT: NoteSort = "date";
const DEFAULT_DIRECTION: NoteSortDirection = "desc";

/** The direction a column starts in the first time it is chosen: newest and largest first, numbers from the lowest. */
const FIRST_DIRECTION: Record<NoteSort, NoteSortDirection> = { date: "desc", total: "desc", number: "asc" };

/** What the table is called, in words, so a screen reader knows the order (the default stays "newest first"). */
const ORDER_WORDS: Record<string, string> = {
  "date:desc": "newest first",
  "date:asc": "oldest first",
  "number:asc": "by number, lowest first",
  "number:desc": "by number, highest first",
  "total:desc": "by total, highest first",
  "total:asc": "by total, lowest first",
};

/**
 * The list of credit notes or debit notes. `companyId` is a SELECTION HINT (tenant-input review TIR-078); membership and
 * `vouchers.view` are verified in the database. Everything the list can be asked for (status, search, date range, sort, page)
 * is in the address bar as search parameters; each one is validated and a bad value is ignored (`parseNoteListQuery`). A note is
 * raised from the page of the invoice or bill it is against, so this list has no "new" button of its own.
 */
export async function NoteListPage({
  kind,
  params,
  searchParams,
}: {
  kind: NoteKind;
  params: Promise<{ companyId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const rawQuery = await searchParams;
  const notice = one(rawQuery.notice);
  const query = parseNoteListQuery(rawQuery);

  const view = await listNotes(user, companyId, kind, query);
  if (!view) notFound();
  const words = NOTE_WORDS[kind];
  const plural = words.plural;

  const base = `/companies/${companyId}/${NOTE_SLUGS[kind]}`;
  const current = { ...query, page: view.page };
  /** The list's own address with some parts changed. A default is left out; a filter change goes back to page 1. */
  const href = (change: Partial<typeof current> = {}) => {
    const next = { ...current, ...change };
    const defaultOrder = next.sort === DEFAULT_SORT && next.dir === DEFAULT_DIRECTION;
    return buildHref(base, {
      status: next.status,
      q: next.q,
      from: next.from,
      to: next.to,
      sort: defaultOrder ? null : next.sort,
      dir: defaultOrder ? null : next.dir,
      page: next.page > 1 ? next.page : null,
      size: next.size === DEFAULT_NOTE_PAGE_SIZE ? null : next.size,
    });
  };
  const filtered = Boolean(query.status || query.q || query.from || query.to);
  const clearFilters = href({ status: null, q: null, from: null, to: null, page: 1 });
  const neverAny = view.matchCount === 0 && !filtered;

  const columns: Column<NoteSummary>[] = [
    {
      id: "number",
      header: "Number",
      sortable: true,
      className: "whitespace-nowrap",
      cell: (n) => (
        <>
          <RowLink href={`${base}/${n.id}`}>
            {n.number ?? `${words.title} draft`}
            <span className="sr-only">
              {" "}
              ({words.title}, {readableDate(n.date)}, {n.partyName})
            </span>
          </RowLink>
          <time dateTime={n.date} aria-hidden="true" className="text-muted-foreground block text-xs sm:hidden">
            {readableDate(n.date)}
          </time>
          <span className="mt-1 flex flex-wrap items-center gap-1 md:hidden">
            <InvoiceStateBadges status={n.status} reversedBy={n.reversedBy} replaces={n.replaces} />
          </span>
        </>
      ),
    },
    {
      id: "date",
      header: "Date",
      sortable: true,
      hideBelow: "sm",
      className: "whitespace-nowrap",
      cell: (n) => <time dateTime={n.date}>{readableDate(n.date)}</time>,
    },
    {
      id: "party",
      header: words.party,
      cell: (n) => (
        <div className="max-w-[12rem] truncate sm:max-w-[16rem] xl:max-w-[24rem]" title={n.partyName}>
          {n.partyName}
        </div>
      ),
    },
    {
      id: "against",
      header: `Against ${words.originalShort}`,
      hideBelow: "md",
      className: "whitespace-nowrap",
      cell: (n) => (
        <Link
          className="text-primary rounded-sm underline underline-offset-4"
          href={`/companies/${companyId}/${words.originalSlug}/${n.originalId}`}
        >
          {n.originalNumber ?? "Draft"}
        </Link>
      ),
    },
    {
      id: "reason",
      header: "Reason",
      hideBelow: "lg",
      cell: (n) => (
        <div className="max-w-[16rem] truncate xl:max-w-[24rem]" title={n.reason}>
          {n.reason}
        </div>
      ),
    },
    {
      id: "total",
      header: "Total (₹)",
      numeric: true,
      sortable: true,
      className: "whitespace-nowrap",
      cell: (n) => showAmount(n.total),
    },
    {
      id: "status",
      header: "Status",
      hideBelow: "md",
      cell: (n) => (
        <InvoiceStateBadges status={n.status} reversedBy={n.reversedBy} replaces={n.replaces} className="flex-nowrap" />
      ),
    },
  ];

  return (
    <div className="space-y-6">
      <div className="space-y-5">
        <PageHeader
          title={plural}
          back={{ href: `/companies/${companyId}`, label: "Back to the company" }}
          description={`A ${words.noun} reduces one posted ${words.original}: goods ${kind === "credit_note" ? "returned" : "sent back"} or an allowance. Raise one from the page of the ${words.originalShort} it is against. A posted ${words.noun} is never edited: reverse it and post a replacement. ${NOTE_STRUCTURE_NOTE}`}
          actions={
            <Link href={`/companies/${companyId}/invoices`} className={buttonVariants({ variant: "outline" })}>
              Open the invoices
            </Link>
          }
        />
      </div>

      {notice === "discarded" ? (
        <Alert variant="success" role="status">
          Draft discarded. It was never numbered; it stays in the audit history.
        </Alert>
      ) : null}

      <section aria-labelledby="notes-heading" className="space-y-3">
        <h2 id="notes-heading" className="sr-only">
          All {plural.toLowerCase()}
        </h2>

        {neverAny ? null : (
          <div className="space-y-3">
            <FilterForm
              action={base}
              label={`Filter ${plural.toLowerCase()}`}
              hidden={{
                status: query.status,
                sort: query.sort === DEFAULT_SORT && query.dir === DEFAULT_DIRECTION ? null : query.sort,
                dir: query.sort === DEFAULT_SORT && query.dir === DEFAULT_DIRECTION ? null : query.dir,
                size: query.size === DEFAULT_NOTE_PAGE_SIZE ? null : String(query.size),
              }}
            >
              <SearchField
                label={`Search ${plural.toLowerCase()}`}
                defaultValue={query.q}
                placeholder={`Search number, ${words.party.toLowerCase()} or reason`}
              />
              <div className="flex w-full gap-3 sm:w-auto">
                <DateField name="from" label="From date" defaultValue={query.from} />
                <DateField name="to" label="To date" defaultValue={query.to} />
              </div>
              <ApplyButton />
              {filtered ? (
                <Link
                  href={clearFilters}
                  className="text-primary focus-visible:ring-ring -mx-1 inline-flex h-11 items-center rounded-md px-1 text-[13px] font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-2 sm:h-9"
                >
                  Clear filters
                </Link>
              ) : null}
            </FilterForm>
            <Toolbar
              filters={
                <FilterChips
                  label="Filter by status"
                  heading="Status"
                  current={query.status}
                  options={[
                    { label: "All statuses", value: null, href: href({ status: null, page: 1 }) },
                    ...(["draft", "posted", "discarded"] as const).map((s) => ({
                      label: VOUCHER_STATUS_LABELS[s],
                      value: s as string | null,
                      href: href({ status: s, page: 1 }),
                    })),
                  ]}
                />
              }
            />
          </div>
        )}

        {view.notes.length === 0 ? (
          filtered ? (
            <EmptyState
              title={`No ${plural.toLowerCase()} match these filters.`}
              action={
                <Link className={buttonVariants({ variant: "outline" })} href={clearFilters}>
                  Show all {plural.toLowerCase()}
                </Link>
              }
            />
          ) : (
            <EmptyState title={`No ${plural.toLowerCase()} yet.`}>
              Open a posted {words.original} and choose Create {words.noun}. A {words.noun} needs the{" "}
              {words.originalShort} it is against; without one it cannot be raised.
            </EmptyState>
          )
        ) : (
          <>
            <DataTableView
              columns={columns}
              rows={view.notes}
              rowKey={(n) => n.id}
              caption={`${plural}, ${ORDER_WORDS[`${query.sort}:${query.dir}`] ?? "newest first"}`}
              sort={{ key: query.sort, dir: query.dir }}
              sortHref={(id) =>
                href({
                  sort: id as NoteSort,
                  dir: query.sort === id ? (query.dir === "asc" ? "desc" : "asc") : FIRST_DIRECTION[id as NoteSort],
                  page: 1,
                })
              }
              interactiveRows
              empty={<TableEmpty title={`No ${plural.toLowerCase()}.`} />}
            />
            <p className="text-muted-foreground text-xs" data-testid="notes-matched-total">
              Total of the {view.matchCount} {plural.toLowerCase()} shown by these filters (discarded drafts left out):{" "}
              <span className="text-foreground font-medium tabular-nums">{showAmount(view.matchedTotal, true)}</span>
            </p>
            <PaginationBar
              range={pageRange(view.matchCount, view.page, view.limit)}
              noun={plural.toLowerCase()}
              hrefFor={(page) => href({ page })}
            />
          </>
        )}
      </section>
    </div>
  );
}
