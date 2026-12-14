import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { Icon } from "@/components/icons";
import { Alert } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { cn } from "@/lib/utils";
import {
  getExportPage,
  MAX_ROWS_PER_FILE,
  MAX_BUNDLE_BYTES,
  NOT_INCLUDED,
  SAFEKEEPING_SENTENCE,
} from "@/modules/company-export";

export const metadata: Metadata = { title: "Export the books" };

const rowCap = MAX_ROWS_PER_FILE.toLocaleString("en-IN");
const megabytes = String(MAX_BUNDLE_BYTES / (1024 * 1024));

/** The only messages the page can show for `?problem=`: one fixed sentence per code, nothing from the address is echoed. */
const PROBLEMS: Readonly<Record<string, string>> = {
  too_large: `This company is too large to be copied in one download (more than ${rowCap} rows in a file, or more than ${megabytes} MB in all). No copy was made and nothing was recorded. Please contact the administrator.`,
  busy: "A copy is already being made for you. Wait for it to finish, then try again.",
  failed:
    "The copy could not be made. Nothing was downloaded. Please try again; if it keeps failing, contact the administrator.",
};

const INCLUDED: readonly string[] = [
  "The company profile and its policies.",
  "Every financial year, with the date its audit report was issued and the date until which its records are to be kept, as recorded.",
  "The chart of accounts: groups, ledgers, and the customers and suppliers.",
  "Every voucher and every posting line, drafts included (marked as drafts), with who created and posted each one and when.",
  "Sales invoices and purchase bills with their lines, the items, and the stock ledger.",
  "The GST records the company has entered: its registration (type, GSTIN, state), the six GST ledgers, the tax rates, the GSTIN and state of customers and suppliers, and on every invoice and bill the place of supply, HSN/SAC codes, tax rates and the tax by rate. A company that never recorded GST gets these files with only their column headings.",
  "A trial balance for each financial year (posted vouchers only).",
  "The whole audit trail, in the layout of the audit log page.",
  "The people with access to the company: names and roles, no e-mail addresses.",
  "A manifest and a README that list every file with its row count and SHA-256 value, so you can check later that no file was changed.",
];

/**
 * A copy of the books for safekeeping (workstream G, D-063): one dated ZIP of CSV files that holds the whole company and can be
 * read without our software. It is not a backup the application can restore, it has not been verified by a Chartered
 * Accountant, and nothing here is a statement of legal compliance. `companyId` is a SELECTION HINT (TIR-070); the person must be
 * an active member holding `audit.view` (and the read permissions the copy needs): otherwise the same 404 as any missing page.
 */
export default async function ExportPage({
  params,
  searchParams,
}: {
  params: Promise<{ companyId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const view = await getExportPage(user, companyId);
  if (!view) notFound();

  const raw = (await searchParams).problem;
  const code = typeof raw === "string" ? raw : "";
  const problem = Object.hasOwn(PROBLEMS, code) ? PROBLEMS[code] : undefined;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Export the books"
        back={{ href: `/companies/${companyId}`, label: "Back to the company" }}
        description={`One dated file that holds all of ${view.companyName}, to keep or to hand to your Chartered Accountant. You can read it without our software.`}
      />

      {problem ? (
        <Alert variant="error" role="alert">
          {problem}
        </Alert>
      ) : null}

      <Alert variant="info" role="note">
        <p className="font-medium">{SAFEKEEPING_SENTENCE}</p>
        <p className="text-muted-foreground mt-1 text-[13px]">
          The file is not encrypted: anyone who holds it can read the books, so keep it on an encrypted disk.
        </p>
      </Alert>

      <section aria-labelledby="download-heading" className="bg-card space-y-3 rounded-lg border p-4">
        <h2 id="download-heading" className="text-[15px] font-semibold">
          Download
        </h2>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
          <a
            href={`/companies/${companyId}/export/download`}
            className={cn(buttonVariants({ variant: "default" }), "h-11 sm:h-9")}
          >
            <Icon name="download" className="size-4" />
            Download the books (ZIP)
          </a>
          <p className="text-muted-foreground text-[13px]">
            {view.last
              ? `Last downloaded ${view.last.display}${view.last.by === "" ? "" : ` by ${view.last.by}`}.`
              : "No copy has been downloaded yet."}
          </p>
        </div>
        <p className="text-muted-foreground text-[13px]">
          Making the copy reads the whole company, so it can take a few seconds. It is limited to {rowCap} rows in any
          one file and {megabytes} MB in all; a larger company is refused with a message and nothing is cut short. Each
          download is recorded in the audit log (that it happened, never the data).
        </p>
      </section>

      <div className="grid gap-6 lg:grid-cols-2">
        <section aria-labelledby="included-heading" className="space-y-2">
          <h2 id="included-heading" className="text-[15px] font-semibold">
            What is in the file
          </h2>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {INCLUDED.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </section>
        <section aria-labelledby="excluded-heading" className="space-y-2">
          <h2 id="excluded-heading" className="text-[15px] font-semibold">
            What is not in the file
          </h2>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {NOT_INCLUDED.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </section>
      </div>

      <section aria-labelledby="keeping-heading" className="space-y-2">
        <h2 id="keeping-heading" className="text-[15px] font-semibold">
          Keeping the copy
        </h2>
        <ul className="list-disc space-y-1 pl-5 text-sm">
          <li>
            The Chartered Accountant&apos;s answer, as relayed by the owner of this application and not checked here
            against the law: books, vouchers, invoices, the audit trail and GST records are kept for at least 7 years
            from the date the audit report is issued, longer if the company&apos;s own policy says so (this
            company&apos;s setting is {view.retentionYears} years). The date to keep each year&apos;s records until is
            in the file.
          </li>
          <li>
            The copy may be kept on a server in India, for example at the Chartered Accountant&apos;s office. The
            application stores it nowhere: the file is yours.
          </li>
          <li>
            Take a new copy once a year and after each audit report is issued, and keep copies in more than one place.
          </li>
          <li>
            This is not a way to restore the books into the application. Restoring is done from the platform&apos;s own
            backup, which is a separate matter.
          </li>
        </ul>
      </section>
    </div>
  );
}
