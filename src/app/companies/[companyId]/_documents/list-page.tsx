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
  DEFAULT_DOCUMENT_PAGE_SIZE,
  DOCUMENT_KIND_LABELS,
  DOCUMENT_KIND_PLURALS,
  DOCUMENT_PARTY_KIND,
  DOCUMENT_SLUGS,
  DOCUMENT_STATUS_LABELS,
  documentNumberLabel,
  listDocuments,
  notTaxInvoiceNote,
  parseDocumentListQuery,
  statusesForKind,
  type DocumentKind,
  type DocumentSort,
  type DocumentSortDirection,
  type DocumentSummary,
} from "@/modules/business-documents";
import { readableDate } from "@/modules/vouchers";
import { one, showAmount } from "../invoices/format";
import { DocumentStateBadges } from "./document-badges";

const DEFAULT_SORT: DocumentSort = "date";
const DEFAULT_DIRECTION: DocumentSortDirection = "desc";

/** The direction a column starts in the first time it is chosen: newest and largest first, numbers from the lowest. */
const FIRST_DIRECTION: Record<DocumentSort, DocumentSortDirection> = { date: "desc", total: "desc", number: "asc" };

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
 * The list of one kind of document: quotations, sales orders or purchase orders. `companyId` is a SELECTION HINT (tenant-input
 * reviews TIR-002 / TIR-076); membership and `vouchers.view` are verified in the database. Everything the list can be asked
 * for (status, party, search, date range, sort, page) is in the address bar as search parameters; each one is validated and a
 * bad value is ignored (`parseDocumentListQuery`); `party` only selects a customer or supplier inside the verified company.
 * Nothing on this screen is part of your books: the totals are shown for your reference.
 */
export async function DocumentListPage({
  kind,
  params,
  searchParams,
}: {
  kind: DocumentKind;
  params: Promise<{ companyId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const rawQuery = await searchParams;
  const notice = one(rawQuery.notice);
  const query = parseDocumentListQuery(rawQuery);

  const view = await listDocuments(user, companyId, kind, query);
  if (!view) notFound();
  const canCreate = view.permissions.includes("vouchers.create");
  const label = DOCUMENT_KIND_LABELS[kind];
  const plural = DOCUMENT_KIND_PLURALS[kind];
  const party = DOCUMENT_PARTY_KIND[kind];
  const quote = kind === "quotation";

  const base = `/companies/${companyId}/${DOCUMENT_SLUGS[kind]}`;
  const current = { ...query, page: view.page };
  /** The list's own address with some parts changed. A default is left out; a filter change goes back to page 1. */
  const href = (change: Partial<typeof current> = {}) => {
    const next = { ...current, ...change };
    const defaultOrder = next.sort === DEFAULT_SORT && next.dir === DEFAULT_DIRECTION;
    return buildHref(base, {
      status: next.status,
      party: next.party,
      q: next.q,
      from: next.from,
      to: next.to,
      sort: defaultOrder ? null : next.sort,
      dir: defaultOrder ? null : next.dir,
      page: next.page > 1 ? next.page : null,
      size: next.size === DEFAULT_DOCUMENT_PAGE_SIZE ? null : next.size,
    });
  };
  const filtered = Boolean(query.status || query.party || query.q || query.from || query.to);
  const clearFilters = href({ status: null, party: null, q: null, from: null, to: null, page: 1 });
  const neverAny = view.matchCount === 0 && !filtered;
  const partyName = query.party ? (view.documents[0]?.partyName ?? null) : null;

  const columns: Column<DocumentSummary>[] = [
    {
      id: "number",
      header: "Number",
      sortable: true,
      className: "whitespace-nowrap",
      cell: (d) => (
        <>
          <RowLink href={`${base}/${d.id}`}>
            {documentNumberLabel(d.number)}
            <span className="sr-only">
              {" "}
              ({label}, {readableDate(d.date)}, {d.partyName})
            </span>
          </RowLink>
          {d.revisesNumber ? (
            <span aria-hidden="true" className="text-muted-foreground block text-xs">
              Revises {d.revisesNumber}
            </span>
          ) : null}
          {/* Below `sm` the date, and below `md` the state, show under the number instead of in their own columns, which
              keeps the table inside a phone's width with the total in view. */}
          <time dateTime={d.date} aria-hidden="true" className="text-muted-foreground block text-xs sm:hidden">
            {readableDate(d.date)}
          </time>
          <span className="mt-1 flex flex-wrap items-center gap-1 md:hidden">
            <DocumentStateBadges status={d.status} />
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
      cell: (d) => <time dateTime={d.date}>{readableDate(d.date)}</time>,
    },
    {
      id: "party",
      header: party === "customer" ? "Customer" : "Supplier",
      cell: (d) => (
        <div className="max-w-[12rem] truncate sm:max-w-[16rem] xl:max-w-[24rem]" title={d.partyName}>
          {d.partyName}
        </div>
      ),
    },
    {
      id: "when",
      header: quote ? "Valid until" : "Delivery date",
      hideBelow: "md",
      className: "whitespace-nowrap",
      cell: (d) => {
        const when = quote ? d.validUntil : d.deliveryDate;
        return when ? (
          <time dateTime={when}>{readableDate(when)}</time>
        ) : (
          <span className="text-muted-foreground">
            <span aria-hidden="true">—</span>
            <span className="sr-only">None</span>
          </span>
        );
      },
    },
    {
      id: "total",
      header: "Total (₹)",
      numeric: true,
      sortable: true,
      className: "whitespace-nowrap",
      cell: (d) => showAmount(d.total),
    },
    {
      id: "status",
      header: "Status",
      hideBelow: "md",
      cell: (d) => <DocumentStateBadges status={d.status} revises={d.revisesNumber !== null} className="flex-nowrap" />,
    },
  ];

  return (
    <div className="space-y-6">
      <div className="space-y-5">
        <PageHeader
          title={plural}
          back={{ href: `/companies/${companyId}`, label: "Back to the company" }}
          description={`${notTaxInvoiceNote(kind)} It is a record of what you offered or agreed, kept apart from your books and your stock. An issued ${label.toLowerCase()} never changes: you revise it instead.`}
          actions={
            canCreate ? (
              <Link href={`${base}/new`} className={buttonVariants({ variant: "default" })}>
                New {label.toLowerCase()}
              </Link>
            ) : null
          }
        />
      </div>

      {notice === "discarded" ? (
        <Alert variant="success" role="status">
          Draft discarded. It was never numbered; it stays in the audit history.
        </Alert>
      ) : null}

      {query.party ? (
        <Alert variant="info" className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2">
          <span>
            Showing the {plural.toLowerCase()} of {partyName ? partyName : "one party"}.
          </span>
          <Link className="text-primary font-medium underline underline-offset-4" href={href({ party: null, page: 1 })}>
            Show all {plural.toLowerCase()}
          </Link>
        </Alert>
      ) : null}

      <section aria-labelledby="documents-heading" className="space-y-3">
        <h2 id="documents-heading" className="sr-only">
          All {plural.toLowerCase()}
        </h2>

        {neverAny ? null : (
          <div className="space-y-3">
            <FilterForm
              action={base}
              label={`Filter ${plural.toLowerCase()}`}
              hidden={{
                status: query.status,
                party: query.party,
                sort: query.sort === DEFAULT_SORT && query.dir === DEFAULT_DIRECTION ? null : query.sort,
                dir: query.sort === DEFAULT_SORT && query.dir === DEFAULT_DIRECTION ? null : query.dir,
                size: query.size === DEFAULT_DOCUMENT_PAGE_SIZE ? null : String(query.size),
              }}
            >
              <SearchField
                label={`Search ${plural.toLowerCase()}`}
                defaultValue={query.q}
                placeholder={`Search number or ${party}`}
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
                    ...statusesForKind(kind).map((s) => ({
                      label: DOCUMENT_STATUS_LABELS[s],
                      value: s as string | null,
                      href: href({ status: s, page: 1 }),
                    })),
                  ]}
                />
              }
            />
          </div>
        )}

        {view.documents.length === 0 ? (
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
              {canCreate ? (
                <>
                  Choose New {label.toLowerCase()} to prepare one for a {party}. Each one needs a {party}: add them
                  under{" "}
                  <Link
                    className="text-primary font-medium underline underline-offset-4"
                    href={`/companies/${companyId}/parties`}
                  >
                    Parties
                  </Link>{" "}
                  first if you have not yet.
                </>
              ) : (
                "Someone with permission to create vouchers needs to enter the first one."
              )}
            </EmptyState>
          )
        ) : (
          <>
            <DataTableView
              columns={columns}
              rows={view.documents}
              rowKey={(d) => d.id}
              caption={`${plural}, ${ORDER_WORDS[`${query.sort}:${query.dir}`] ?? "newest first"}`}
              sort={{ key: query.sort, dir: query.dir }}
              sortHref={(id) =>
                href({
                  sort: id as DocumentSort,
                  dir: query.sort === id ? (query.dir === "asc" ? "desc" : "asc") : FIRST_DIRECTION[id as DocumentSort],
                  page: 1,
                })
              }
              interactiveRows
              empty={<TableEmpty title={`No ${plural.toLowerCase()}.`} />}
            />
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
