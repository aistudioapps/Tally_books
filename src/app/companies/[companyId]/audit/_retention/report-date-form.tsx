"use client";

import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import { DateField } from "@/components/ui/data-table";
import { FormMessages, INITIAL_FORM } from "../../../_components/form-ui";
import { setAuditReportDateAction } from "./actions";

/**
 * "Audit report issued on": one date for a LOCKED year. The page decides whether to show this at all (a locked year and
 * `fy.manage`); the database decides again on save. Changing an existing date is allowed and is kept in the audit log.
 */
export function ReportDateForm({
  companyId,
  yearId,
  current,
}: {
  companyId: string;
  yearId: string;
  current: string | null;
}) {
  const [state, action, pending] = useActionState(setAuditReportDateAction.bind(null, companyId, yearId), INITIAL_FORM);
  return (
    <form action={action} className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <DateField name="auditReportDate" label="Audit report issued on" defaultValue={current} className="sm:w-48" />
        <Button type="submit" variant="outline" disabled={pending} className="h-11 sm:h-9">
          {pending ? "Saving…" : current ? "Change the date" : "Save the date"}
        </Button>
      </div>
      <FormMessages state={state} />
    </form>
  );
}
