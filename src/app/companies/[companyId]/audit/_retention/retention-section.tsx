import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { getYearRetention, loadYearRetentions, readableDay } from "@/modules/audit";
import { ReportDateForm } from "./report-date-form";

/**
 * "Keep the records of this year until ..." for the year-end page (D-063). Self-contained: it loads its own data for ONE
 * year of the verified company (`yearId` is a TARGET resolved inside the company, TIR-004: another company's year or a bad id
 * simply renders nothing) and the form is offered only for a LOCKED year to someone who may manage financial years.
 * Information only: nothing is deleted by this and no purge exists.
 */
export async function RetentionSection({ companyId, yearId }: { companyId: string; yearId: string }) {
  const user = await getVerifiedUser();
  if (!user) return null;
  const data = await getYearRetention(user, companyId, yearId);
  if (!data) return null;
  const { year, retention, canSet } = data;
  return (
    <section aria-labelledby="retention-heading" className="space-y-3">
      <h2 id="retention-heading" className="text-[15px] font-semibold">
        Keeping the records
      </h2>
      <p className="text-muted-foreground max-w-3xl text-[13px] leading-5">
        Vouchers, invoices, the audit trail and GST records are kept at least {retention.years} years from the date the
        audit report is issued
        {retention.fromPolicy ? " (your company's period)" : " (the minimum; a company may choose longer)"}. Record that
        date here once the audit report of this year has been issued. This is information only: nothing is deleted
        automatically.
      </p>
      {year.auditReportIssuedOn && year.keepUntil ? (
        <p className="text-[13px]">
          Audit report issued on <strong>{readableDay(year.auditReportIssuedOn)}</strong>. Keep the records of this year
          until <strong>{readableDay(year.keepUntil)}</strong>.
        </p>
      ) : (
        <p className="text-muted-foreground text-[13px]">No audit report date has been recorded for this year yet.</p>
      )}
      {year.status === "locked" ? (
        canSet ? (
          <ReportDateForm companyId={companyId} yearId={year.yearId} current={year.auditReportIssuedOn} />
        ) : null
      ) : (
        <p className="text-muted-foreground text-[13px]">The date can be recorded once this year is locked.</p>
      )}
    </section>
  );
}

/** One quiet line for the Financial years list: only for a locked year, and only once there is something to say. */
export async function RetentionLine({ companyId, yearId }: { companyId: string; yearId: string }) {
  const user = await getVerifiedUser();
  if (!user) return null;
  const all = await loadYearRetentions(user, companyId);
  const year = all?.years.find((y) => y.yearId === yearId);
  if (!year || year.status !== "locked") return null;
  return year.auditReportIssuedOn && year.keepUntil ? (
    <p className="text-muted-foreground text-[13px]">
      Audit report issued on {readableDay(year.auditReportIssuedOn)}. Keep the records until{" "}
      {readableDay(year.keepUntil)}.
    </p>
  ) : (
    <p className="text-muted-foreground text-[13px]">Audit report date not recorded yet.</p>
  );
}
