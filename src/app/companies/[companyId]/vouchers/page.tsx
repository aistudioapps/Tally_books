import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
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
  DEFAULT_VOUCHER_PAGE_SIZE,
  DEFAULT_VOUCHER_SORT,
  DEFAULT_VOUCHER_SORT_DIRECTION,
  getNumberFormats,
  getVoucherList,
  numberLabel,
  parseVoucherListQuery,
  readableDate,
  VOUCHER_STATUS_LABELS,
  VOUCHER_STATUSES,
  VOUCHER_TYPE_LABELS,
  VOUCHER_TYPES,
  type VoucherSort,
  type VoucherSortDirection,
  type VoucherSummary,
} from "@/modules/vouchers";
import { CompanyNav } from "../../_components/company-nav";
import { one, showAmount } from "./format";
import { NumberingHeader, NumberingRow } from "./numbering-form";
import { VoucherBadges } from "./voucher-badges";

export const metadata: Metadata = { title: "Vouchers" };

const STATUS_FILTERS: Record<string, string> = { draft: "Drafts", posted: "Posted", discarded: "Discarded" };

/** The direction a column starts in the first time it is chosen: newest and largest first, numbers from the lowest. */
const FIRST_DIRECTION: Record<VoucherSort, VoucherSortDirection> = { date: "desc", amount: "desc", number: "asc" };

/** What the table is called, in words, so a screen reader knows the order (the default stays "newest first"). */
const ORDER_WORDS: Record<string, string> = {
  "date:desc": "newest first",
  "date:asc": "oldest first",
  "number:asc": "by number, lowest first",
  "number:desc": "by number, highest first",
  "amount:desc": "by amount, highest first",
  "amount:asc": "by amount, lowest first",
};

/**
 * The voucher list. `companyId` is a SELECTION HINT (tenant-input review TIR-002); membership and `vouchers.view` are
 * verified in the database. Everything the list can be asked for (filters, search, date range, sort, page) is in the
 * address bar as search parameters; each one is validated and a bad value is ignored (`parseVoucherListQuery`).
 */
export default async function VouchersPage({
  params,
  searchParams,
}: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const rawQuery = await searchParams;
  const notice = one(rawQuery.notice);
  const query = parseVoucherListQuery(rawQuery);

  const view = await getVoucherList(user, companyId, { ...query, limit: query.size });
  if (!view) notFound();
  const canCreate = view.permissions.includes("vouchers.create");
  const canUpdate = view.permissions.includes("company.update");
  const numbering = canUpdate ? await getNumberFormats(user, companyId) : null;

  const base = `/companies/${companyId}/vouchers`;
  const current = { ...query, page: view.page };
  /** The list's own address with some parts changed. A default is left out; a filter change goes back to page 1. */
  const href = (change: Partial<typeof current> = {}) => {
    const next = { ...current, ...change };
    const defaultOrder = next.sort === DEFAULT_VOUCHER_SORT && next.dir === DEFAULT_VOUCHER_SORT_DIRECTION;
    return buildHref(base, {
      status: next.status,
      type: next.type,
      q: next.q,
      from: next.from,
      to: next.to,
      sort: defaultOrder ? null : next.sort,
      dir: defaultOrder ? null : next.dir,
      page: next.page > 1 ? next.page : null,
      size: next.size === DEFAULT_VOUCHER_PAGE_SIZE ? null : next.size,
    });
  };
  const filtered = Boolean(query.status || query.type || query.q || query.from || query.to);
  const clearFilters = href({ status: null, type: null, q: null, from: null, to: null, page: 1 });
  // Only people who can enter vouchers are told to add ledgers first; others just see that nothing was entered.
  const noLedgers = view.activeLedgerCount === 0 && canCreate;
  const neverAny = view.matchCount === 0 && !filtered;

  const columns: Column<VoucherSummary>[] = [
    {
      id: "date",
      header: "Date",
      sortable: true,
      className: "whitespace-nowrap",
      cell: (v) => <time dateTime={v.date}>{readableDate(v.date)}</time>,
    },
    {
      id: "type",
      header: "Type",
      // Below `lg` the type shows under the number instead, which keeps the table inside a tablet's width.
      hideBelow: "lg",
      className: "whitespace-nowrap",
      cell: (v) => VOUCHER_TYPE_LABELS[v.type],
    },
    {
      id: "number",
      header: "Number",
      sortable: true,
      className: "whitespace-nowrap",
      cell: (v) => (
        <>
          <RowLink href={`${base}/${v.id}`}>
            {numberLabel(v.number)}
            <span className="sr-only">
              {" "}
              ({VOUCHER_TYPE_LABELS[v.type]}, {readableDate(v.date)})
            </span>
          </RowLink>
          <span aria-hidden="true" className="text-muted-foreground block text-xs lg:hidden">
            {VOUCHER_TYPE_LABELS[v.type]}
          </span>
        </>
      ),
    },
    {
      id: "narration",
      header: "Narration",
      // On a phone the amount and status matter more than the narration; the voucher itself has it in full.
      hideBelow: "md",
      cell: (v) =>
        v.narration ? (
          <div className="max-w-[13rem] truncate lg:max-w-[18rem] xl:max-w-[26rem]" title={v.narration}>
            {v.narration}
          </div>
        ) : (
          <span className="text-muted-foreground">
            <span aria-hidden="true">—</span>
            <span className="sr-only">No narration</span>
          </span>
        ),
    },
    {
      id: "amount",
      header: "Amount (₹)",
      numeric: true,
      sortable: true,
      className: "whitespace-nowrap",
      cell: (v) => showAmount(v.total),
    },
    {
      id: "status",
      header: "Status",
      cell: (v) => (
        <VoucherBadges
          status={v.status}
          reversedBy={v.reversedBy}
          reverses={v.reverses}
          replaces={v.replaces}
          isYearEndClosing={v.isYearEndClosing}
          className="flex-nowrap"
        />
      ),
    },
  ];

  return (
    <div className="space-y-6">
      <div className="space-y-5">
        <PageHeader
          title="Vouchers"
          back={{ href: `/companies/${companyId}`, label: "Back to the company" }}
          description="Payments, receipts, contra entries and journals. A draft can be edited; a posted voucher never changes: a mistake is corrected by reversing it and posting a replacement."
          actions={
            <>
              {canCreate ? (
                <nav aria-label="Create a voucher" className="flex flex-wrap items-center gap-2">
                  {VOUCHER_TYPES.map((t) => (
                    <Link
                      key={t}
                      href={`${base}/new?type=${t}`}
                      className={buttonVariants({ variant: t === "payment" ? "default" : "outline" })}
                    >
                      New {t}
                    </Link>
                  ))}
                </nav>
              ) : null}
              {view.permissions.includes("accounts.view") ? (
                <Link href={`${base}/opening`} className={buttonVariants({ variant: "ghost" })}>
                  Opening balances
                </Link>
              ) : null}
            </>
          }
        />
        <CompanyNav companyId={companyId} permissions={view.permissions} current="/vouchers" />
      </div>

      {notice === "discarded" ? (
        <Alert variant="success" role="status">
          Draft discarded. It never reached your books; it stays in the audit history.
        </Alert>
      ) : null}

      {noLedgers ? (
        <Alert variant="warning" role="status">
          You have no active ledgers yet, so there is nothing to enter a voucher against.{" "}
          <Link className="font-medium underline underline-offset-4" href={`/companies/${companyId}/accounts`}>
            Add ledgers in Accounts first
          </Link>
          .
        </Alert>
      ) : null}

      <section aria-labelledby="vouchers-heading" className="space-y-3">
        <h2 id="vouchers-heading" className="sr-only">
          All vouchers
        </h2>

        {neverAny ? null : (
          <div className="space-y-3">
            <FilterForm
              action={base}
              label="Filter vouchers"
              hidden={{
                status: query.status,
                type: query.type,
                sort:
                  query.sort === DEFAULT_VOUCHER_SORT && query.dir === DEFAULT_VOUCHER_SORT_DIRECTION
                    ? null
                    : query.sort,
                dir:
                  query.sort === DEFAULT_VOUCHER_SORT && query.dir === DEFAULT_VOUCHER_SORT_DIRECTION
                    ? null
                    : query.dir,
                size: query.size === DEFAULT_VOUCHER_PAGE_SIZE ? null : String(query.size),
              }}
            >
              <SearchField label="Search vouchers" defaultValue={query.q} placeholder="Search narration or number" />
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
                <>
                  <FilterChips
                    label="Filter by status"
                    heading="Status"
                    current={query.status}
                    options={[
                      { label: "All", value: null, href: href({ status: null, page: 1 }) },
                      ...VOUCHER_STATUSES.map((s) => ({
                        label: STATUS_FILTERS[s] ?? VOUCHER_STATUS_LABELS[s],
                        value: s as string | null,
                        href: href({ status: s, page: 1 }),
                      })),
                    ]}
                  />
                  <FilterChips
                    label="Filter by type"
                    heading="Type"
                    current={query.type}
                    options={[
                      { label: "All types", value: null, href: href({ type: null, page: 1 }) },
                      ...VOUCHER_TYPES.map((t) => ({
                        label: VOUCHER_TYPE_LABELS[t],
                        value: t as string | null,
                        href: href({ type: t, page: 1 }),
                      })),
                    ]}
                  />
                </>
              }
            />
          </div>
        )}

        {view.vouchers.length === 0 ? (
          filtered ? (
            <EmptyState
              title="No vouchers match these filters."
              action={
                <Link className={buttonVariants({ variant: "outline" })} href={clearFilters}>
                  Show all vouchers
                </Link>
              }
            />
          ) : noLedgers ? (
            <EmptyState
              title="No vouchers yet."
              action={
                <Link className={buttonVariants({ variant: "outline" })} href={`/companies/${companyId}/accounts`}>
                  Add ledgers in Accounts first
                </Link>
              }
            >
              Vouchers are entered against ledgers. Add the ledgers you use, then come back to enter your first voucher.
            </EmptyState>
          ) : (
            <EmptyState title="No vouchers yet.">
              {canCreate
                ? "Choose New payment, New receipt, New contra or New journal above to enter the first one."
                : "Someone with permission to create vouchers needs to enter the first one."}
            </EmptyState>
          )
        ) : (
          <>
            <DataTableView
              columns={columns}
              rows={view.vouchers}
              rowKey={(v) => v.id}
              caption={`Vouchers, ${ORDER_WORDS[`${query.sort}:${query.dir}`] ?? "newest first"}`}
              sort={{ key: query.sort, dir: query.dir }}
              sortHref={(id) =>
                href({
                  sort: id as VoucherSort,
                  dir: query.sort === id ? (query.dir === "asc" ? "desc" : "asc") : FIRST_DIRECTION[id as VoucherSort],
                  page: 1,
                })
              }
              interactiveRows
              empty={<TableEmpty title="No vouchers." />}
            />
            <PaginationBar
              range={pageRange(view.matchCount, view.page, view.limit)}
              noun="vouchers"
              hrefFor={(page) => href({ page })}
            />
          </>
        )}
      </section>

      {numbering ? (
        <section aria-labelledby="numbering-heading" className="bg-card rounded-lg border">
          <div className="space-y-1 border-b px-4 py-3">
            <h2 id="numbering-heading" className="flex flex-wrap items-center gap-2 text-[15px] font-semibold">
              Numbering <Badge variant="warning">Provisional</Badge>
            </h2>
            <p className="text-muted-foreground max-w-3xl text-[13px]">
              Numbering is provisional until your Chartered Accountant confirms it; it applies to numbers given from now
              on. A number is given when a voucher is posted, one unbroken series for each voucher type in each
              financial year.
            </p>
          </div>
          <div className="divide-y px-4">
            <NumberingHeader />
            {numbering.formats.map((f) => (
              <NumberingRow
                key={f.type}
                companyId={companyId}
                type={f.type}
                label={VOUCHER_TYPE_LABELS[f.type]}
                prefix={f.prefix}
                minDigits={f.minDigits}
              />
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
