import "server-only";
import { z } from "zod";
import type { VerifiedUser } from "@/lib/auth/verified-user.server";
import { refused, type ActionResult } from "@/lib/kg-errors";
import type { Permission } from "@/lib/permissions";
import { readInCompany, writeInCompany } from "@/lib/tenant.server";
import { loadCompanyPolicies, type YearEndTreatment } from "@/modules/policies";
import { suggestFinancialYear, type FinancialYearSuggestion } from "./suggest";

export interface FinancialYear {
  id: string;
  label: string;
  startDate: string;
  endDate: string;
  status: "open" | "locked";
  statusReason: string | null;
  statusChangedAt: string | null;
}

export interface FinancialYearsView {
  years: FinancialYear[];
  suggestion: FinancialYearSuggestion;
  permissions: readonly Permission[];
  /**
   * The company's year-end treatment (D-061). With `close_to_reserves` a year is locked ONLY by posting the closing
   * journal (the year-end page); the plain lock button is not offered and the database refuses it.
   */
  yearEndTreatment: YearEndTreatment;
}

/** Financial years of a company (needs `fy.view`); `null` = not found / not allowed (SD-12). */
export async function getFinancialYearsView(
  user: VerifiedUser,
  companyIdHint: string,
  today: Date = new Date(),
): Promise<FinancialYearsView | null> {
  return readInCompany(user, companyIdHint, "fy.view", async ({ tx, permissions }) => {
    const rows = await tx.$queryRaw<
      {
        id: string;
        label: string;
        start_date: string;
        end_date: string;
        status: "open" | "locked";
        status_reason: string | null;
        status_changed_at: string | null;
      }[]
    >`
      SELECT id::text AS id, label, start_date::text AS start_date, end_date::text AS end_date, status, status_reason,
             to_char(status_changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS status_changed_at
        FROM app.financial_years ORDER BY start_date DESC`;
    const [company] = await tx.$queryRaw<{ fy_start_month: number }[]>`
      SELECT fy_start_month::int AS fy_start_month FROM app.companies WHERE id = app.current_company_id()`;
    const { yearEndTreatment } = await loadCompanyPolicies(tx);
    return {
      years: rows.map((r) => ({
        id: r.id,
        label: r.label,
        startDate: r.start_date,
        endDate: r.end_date,
        status: r.status,
        statusReason: r.status_reason,
        statusChangedAt: r.status_changed_at,
      })),
      suggestion: suggestFinancialYear(company?.fy_start_month ?? 4, today),
      permissions: [...permissions].sort(),
      yearEndTreatment,
    };
  });
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const createYearSchema = z.object({
  label: z.string().trim().min(1).max(30),
  startDate: isoDate,
  endDate: isoDate,
});

export async function createFinancialYear(
  user: VerifiedUser,
  companyIdHint: string,
  input: z.infer<typeof createYearSchema>,
): Promise<ActionResult<string>> {
  return writeInCompany(user, companyIdHint, "fy.manage", async ({ tx }) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT app.create_financial_year(${input.label}, ${input.startDate}::date, ${input.endDate}::date)::text AS id`;
    return rows[0]!.id;
  });
}

/** Lock needs `fy.manage`; re-opening needs `fy.unlock` and a reason: the database decides (the early check below
 *  only gives a friendly refusal for the common case). */
export async function setFinancialYearStatus(
  user: VerifiedUser,
  companyIdHint: string,
  yearId: string,
  status: string,
  reason: string,
): Promise<ActionResult> {
  const input = z
    .object({ yearId: z.string().uuid(), status: z.enum(["open", "locked"]), reason: z.string().max(500) })
    .safeParse({ yearId, status, reason });
  if (!input.success) return { ok: false, token: "kg_invalid_status", error: "That status is not allowed here." };
  const needs: Permission = input.data.status === "locked" ? "fy.manage" : "fy.unlock";
  return writeInCompany(user, companyIdHint, needs, async ({ tx }) => {
    await tx.$executeRaw`
      SELECT app.set_financial_year_status(${input.data.yearId}::uuid, ${input.data.status}, ${input.data.reason})`;
    return undefined;
  });
}

export const closeYearSchema = z.object({
  yearId: z.string().uuid(),
  reservesLedgerId: z.string().uuid(),
  /** One key per page load: a double click or a retry returns the voucher the first call posted, never a second one. */
  key: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
});

/**
 * Year-end `close_to_reserves` (D-061): post the closing journal dated the last day of the year and lock the year, in ONE
 * database transaction. Needs `fy.manage` here and `vouchers.post` inside the database function (which also re-checks the
 * treatment, the checklist, the reserves ledger and that the year is still open). `yearId` and `reservesLedgerId` are
 * TARGETS resolved inside the verified company, never proof of access. Returns the closing voucher's id.
 */
export async function closeYearToReserves(
  user: VerifiedUser,
  companyIdHint: string,
  input: unknown,
): Promise<ActionResult<string>> {
  const parsed = closeYearSchema.safeParse(input);
  if (!parsed.success) return refused("kg_invalid_argument");
  const { yearId, reservesLedgerId, key } = parsed.data;
  return writeInCompany(user, companyIdHint, "fy.manage", async ({ tx, companyId }) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT app.close_year_to_reserves(${companyId}::uuid, ${yearId}::uuid, ${reservesLedgerId}::uuid, ${key})::text AS id`;
    return rows[0]!.id;
  });
}
