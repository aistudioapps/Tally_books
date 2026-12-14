import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import { ApplyButton, buildHref, DateField, FilterForm, TableEmpty } from "@/components/ui/data-table";
import { EmptyState } from "@/components/ui/empty-state";
import { Select } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/page-header";
import { Icon } from "@/components/icons";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { cn } from "@/lib/utils";
import {
  ACTION_FILTERS,
  AUDIT_PAGE_SIZE,
  ENTITY_FILTERS,
  entityLabel,
  filterParams,
  getAuditPage,
  hasFilters,
  parseAuditQuery,
} from "@/modules/audit";
import { CompanyNav } from "../../_components/company-nav";
import { AuditTable } from "./audit-table";

export const metadata: Metadata = { title: "Audit log" };

const SELECT_CLASS = "h-11 sm:h-9";

/**
 * The audit trail (D-063): who made a change, what it was and when, newest first, with filters, paging and a CSV export.
 * Built to the Chartered Accountant's description; not a compliance claim. `companyId` is a SELECTION HINT (tenant-input
 * review TIR-002) and the filters in the address are untrusted FILTER inputs (TIR-063): they are validated, and the
 * database decides what may be seen (`audit.view`, the current company's rows only). A missing company, a non-member
 * and a missing permission are the same 404.
 */
export default async function AuditPage({
  params,
  searchParams,
}: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const query = parseAuditQuery(await searchParams);
  const view = await getAuditPage(user, companyId, query);
  if (!view) notFound();

  const base = `/companies/${companyId}/audit`;
  const filtered = hasFilters(query);
  const filterQuery = filterParams(query);
  // An entity outside the usual list (for example reached by an address) still shows as the chosen filter.
  const entities =
    query.entity && !ENTITY_FILTERS.includes(query.entity) ? [...ENTITY_FILTERS, query.entity] : ENTITY_FILTERS;
  const exportHref = buildHref(`${base}/export`, filterQuery);
  const olderHref = view.nextCursor ? buildHref(base, { ...filterQuery, cursor: view.nextCursor }) : null;
  const years = view.retention.years;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Audit log"
        back={{ href: `/companies/${companyId}`, label: "Back to the company" }}
        description="A chronological record of who made a change, what the change was and when. Times are India time (IST)."
        actions={
          <a href={exportHref} className={cn(buttonVariants({ variant: "outline" }), "h-11 sm:h-9")}>
            <Icon name="download" className="size-4" />
            Export CSV
          </a>
        }
      />
      <CompanyNav companyId={companyId} permissions={view.permissions} current="/audit" />

      <Alert variant="info" role="note">
        <p>
          This log is append-only and cannot be changed or switched off from the application. Records are kept at least{" "}
          {years} years from the date the audit report is issued.
        </p>
        <p className="text-muted-foreground mt-1 text-[13px]">
          {view.retention.fromPolicy
            ? "Your company's own period, set in Settings."
            : "That is the minimum; a company may keep records longer."}{" "}
          Nothing is deleted automatically. Built to the Chartered Accountant&apos;s description; this is not a
          statement of legal compliance.
        </p>
      </Alert>

      <section aria-labelledby="events-heading" className="space-y-3">
        <h2 id="events-heading" className="sr-only">
          Audit events
        </h2>
        {/* Keyed by the filters in the address: after "Clear filters" (a client-side navigation) the uncontrolled fields must
            be rebuilt, or they would keep showing the old choice while the list is unfiltered. */}
        <FilterForm key={buildHref(base, filterQuery)} action={base} label="Filter the audit log">
          <div className="flex w-full gap-3 sm:w-auto">
            <DateField name="from" label="From date" defaultValue={query.from} />
            <DateField name="to" label="To date" defaultValue={query.to} />
          </div>
          <div className="w-full min-w-0 space-y-1 sm:w-48">
            <label htmlFor="audit-actor" className="text-muted-foreground block text-xs font-medium">
              Who
            </label>
            <Select id="audit-actor" name="actor" defaultValue={query.actor ?? ""} className={SELECT_CLASS}>
              <option value="">Everyone</option>
              {view.actors.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.current ? `${a.name} (current name)` : a.name}
                </option>
              ))}
            </Select>
          </div>
          <div className="w-full min-w-0 space-y-1 sm:w-48">
            <label htmlFor="audit-entity" className="text-muted-foreground block text-xs font-medium">
              Kind of record
            </label>
            <Select id="audit-entity" name="entity" defaultValue={query.entity ?? ""} className={SELECT_CLASS}>
              <option value="">Everything</option>
              {entities.map((e) => (
                <option key={e} value={e}>
                  {entityLabel(e)}
                </option>
              ))}
            </Select>
          </div>
          <div className="w-full min-w-0 space-y-1 sm:w-44">
            <label htmlFor="audit-action" className="text-muted-foreground block text-xs font-medium">
              Action
            </label>
            <Select id="audit-action" name="action" defaultValue={query.action ?? ""} className={SELECT_CLASS}>
              <option value="">Any action</option>
              {ACTION_FILTERS.map((a) => (
                <option key={a.value} value={a.value}>
                  {a.label}
                </option>
              ))}
            </Select>
          </div>
          <ApplyButton>Apply filters</ApplyButton>
          {filtered ? (
            <Link
              href={base}
              className="text-primary focus-visible:ring-ring -mx-1 inline-flex h-11 items-center rounded-md px-1 text-[13px] font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-2 sm:h-9"
            >
              Clear filters
            </Link>
          ) : null}
        </FilterForm>

        {view.rows.length === 0 && !filtered && !query.cursor ? (
          <EmptyState title="No events.">Changes made in this company will be listed here.</EmptyState>
        ) : (
          <>
            <AuditTable
              records={view.rows}
              empty={
                <TableEmpty title="No events match these filters.">
                  Nothing of this kind was recorded in this period.
                </TableEmpty>
              }
            />
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              <p aria-live="polite" className="text-muted-foreground text-[13px]">
                Showing {view.rows.length} {view.rows.length === 1 ? "event" : "events"}, newest first
                {query.cursor ? " (older than the previous page)" : ""}.
              </p>
              <nav aria-label="Audit log pages" className="flex flex-wrap items-center gap-2">
                {query.cursor ? (
                  <Link
                    href={buildHref(base, filterQuery)}
                    className={cn(buttonVariants({ variant: "outline" }), "h-11 sm:h-9")}
                  >
                    Back to the newest
                  </Link>
                ) : null}
                {olderHref ? (
                  <Link
                    href={olderHref}
                    className={cn(buttonVariants({ variant: "outline" }), "h-11 sm:h-9")}
                    rel="next"
                  >
                    Older events (next {AUDIT_PAGE_SIZE})
                  </Link>
                ) : null}
              </nav>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
