import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Icon, type IconName } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { getReportFormData } from "@/modules/reports";
import { CompanyNav } from "../../_components/company-nav";

export const metadata: Metadata = { title: "Reports" };

const REPORTS: readonly { path: string; title: string; description: string; icon: IconName }[] = [
  {
    path: "/day-book",
    title: "Day Book",
    description: "Every posted voucher in a period, oldest first, with its lines.",
    icon: "book",
  },
  {
    path: "/ledger",
    title: "Ledger statement",
    description: "One ledger over a period: its postings in order with a running balance.",
    icon: "file-text",
  },
  {
    path: "/trial-balance",
    title: "Trial Balance",
    description:
      "Debit and credit totals and the closing balance of every ledger, grouped, with a check that they agree.",
    icon: "chart",
  },
  {
    path: "/profit-loss",
    title: "Profit and Loss",
    description:
      "Income and expenses by account group for a period, with the net profit or loss. A management view, not a statutory format.",
    icon: "trending-up",
  },
  {
    path: "/balance-sheet",
    title: "Balance Sheet",
    description:
      "Assets, liabilities and capital as at a date, with a check that they agree. A management view, not a statutory format.",
    icon: "landmark",
  },
  {
    path: "/ageing",
    title: "Receivables and payables ageing",
    description: "Open customer invoices and supplier bills, grouped by how long they have been outstanding.",
    icon: "calendar",
  },
  {
    path: "/gst",
    title: "GST working paper",
    description:
      "Output and input tax by rate for a period, from posted invoices and bills. A working paper, not a return.",
    icon: "file-text",
  },
];

/** `companyId` is a SELECTION HINT (TIR-002); membership, `vouchers.view` and `accounts.view` are verified in the database. */
export default async function ReportsPage({ params }: { params: Promise<{ companyId: string }> }) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const form = await getReportFormData(user, companyId);
  if (!form) notFound();

  return (
    <div className="space-y-5">
      <div className="space-y-5">
        <PageHeader
          title="Reports"
          description="Read-only views of your books. Each one can be exported as a CSV file or printed."
        />
        <CompanyNav companyId={companyId} permissions={form.permissions} current="/reports" />
      </div>

      <p className="text-muted-foreground flex items-start gap-2 text-[13px] leading-5">
        <Icon name="info" className="text-info mt-0.5 size-4 shrink-0" />
        <span>
          <Badge variant="info" className="mr-1.5">
            Posted vouchers only
          </Badge>
          Reports read posted vouchers only. Drafts and discarded vouchers never appear.
        </span>
      </p>

      <section aria-labelledby="reports-heading" className="space-y-3">
        <h2 id="reports-heading" className="text-[15px] font-semibold">
          Choose a report
        </h2>
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {REPORTS.map((report) => (
            <li key={report.path} className="flex">
              <div className="bg-card hover:bg-muted/40 focus-within:ring-ring relative flex flex-1 gap-3 rounded-lg border p-4 transition-colors focus-within:ring-2">
                <span
                  aria-hidden="true"
                  className="bg-accent text-accent-foreground grid size-9 shrink-0 place-items-center rounded-md"
                >
                  <Icon name={report.icon} className="size-[18px]" />
                </span>
                <div className="min-w-0 flex-1 space-y-1">
                  <h3 className="text-sm font-semibold">
                    <Link
                      href={`/companies/${companyId}/reports${report.path}`}
                      className="underline-offset-4 outline-none after:absolute after:inset-0 after:rounded-lg hover:underline"
                    >
                      {report.title}
                    </Link>
                  </h3>
                  <p className="text-muted-foreground text-[13px] leading-5">{report.description}</p>
                </div>
                <Icon name="chevron-right" className="text-muted-foreground mt-2 size-4 shrink-0" />
              </div>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
