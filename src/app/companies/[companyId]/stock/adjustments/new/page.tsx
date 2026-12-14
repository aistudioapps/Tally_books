import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { PageHeader } from "@/components/ui/page-header";
import { getVerifiedUser } from "@/lib/auth/session.next.server";
import { getAdjustmentFormData } from "@/modules/stock";
import { todayInIndia } from "@/modules/vouchers";
import { CompanyNav } from "../../../../_components/company-nav";
import { AdjustmentForm } from "../adjustment-form";

export const metadata: Metadata = { title: "New stock adjustment" };

/**
 * A new stock adjustment. `companyId` is a SELECTION HINT (tenant-input review TIR-002); membership and `vouchers.create` are
 * verified in the database. Nothing is saved until "Save draft"; the items a line can use are the company's own active items,
 * which the database re-resolves inside the verified company (TIR-066).
 */
export default async function NewAdjustmentPage({ params }: { params: Promise<{ companyId: string }> }) {
  const user = await getVerifiedUser();
  if (!user) redirect("/login");
  const { companyId } = await params;
  const data = await getAdjustmentFormData(user, companyId);
  if (!data) notFound();
  const base = `/companies/${companyId}`;
  const canPost = data.permissions.includes("vouchers.post");

  return (
    <div className="space-y-6">
      <div className="space-y-5">
        <PageHeader
          title="New stock adjustment"
          back={{ href: `${base}/stock/adjustments`, label: "Back to stock adjustments" }}
          description="Enter opening stock or correct a count. A draft is not part of your books until it is posted."
        />
        <CompanyNav companyId={companyId} permissions={data.permissions} current="" />
      </div>
      {data.items.length === 0 ? (
        <Alert variant="warning" role="status">
          You have no active items yet.{" "}
          <Link className="font-medium underline underline-offset-4" href={`${base}/items`}>
            Add an item first
          </Link>
          .
        </Alert>
      ) : null}
      <AdjustmentForm
        companyId={companyId}
        voucherId={null}
        initial={{ date: todayInIndia(), narration: "", lines: [] }}
        items={data.items}
        years={data.years}
        stockLedgersChosen={data.stockLedgersChosen}
        canPost={canPost}
      />
    </div>
  );
}
