import "server-only";
import type { VerifiedUser } from "@/lib/auth/verified-user.server";
import { refused, type ActionResult } from "@/lib/kg-errors";
import { readInCompany, writeInCompany } from "@/lib/tenant.server";
import type { CompanyPolicies } from "./catalogue";
import { loadCompanyPolicies } from "./read";
import { setPolicySchema, tokenForInvalidPolicy } from "./schemas";

/** Public API of the policies module (D-001). Other code imports only from here. */
export {
  CHOICE_KEYS,
  CHOICE_POLICIES,
  choiceDefinition,
  choiceValue,
  DEFAULT_POLICIES,
  isPolicyKey,
  MAX_RETENTION_YEARS,
  MIN_RETENTION_YEARS,
  NOT_VERIFIED_NOTE,
  optionLabel,
  POLICY_KEYS,
  RETENTION_KEY,
  RETENTION_SENTENCE,
  type ChoiceKey,
  type ChoicePolicyDefinition,
  type CompanyPolicies,
  type PolicyKey,
  type PolicyOption,
  type YearEndTreatment,
} from "./catalogue";
export { loadCompanyPolicies } from "./read";
export { setPolicySchema, type SetPolicyInput } from "./schemas";

/**
 * Company policies (D-061). `companyIdHint` is only a SELECTION HINT (TIR-002 / TIR-003): membership is verified in the
 * database before anything runs, the permission is re-checked inside `app.set_company_policy`, and the company the
 * database function receives is the one of the verified session, never the hint. The key and the value are validated
 * here and again in the database.
 */

export interface PoliciesView {
  policies: CompanyPolicies;
  /** The person holds `company.update`: may change a setting. Hiding the controls is convenience, never security. */
  canEdit: boolean;
  /**
   * Why the year-end treatment cannot be changed now, or `null` when it can. It is refused (by the database) once any
   * financial year is locked or any year-end closing journal exists, so two treatments are never mixed.
   */
  yearEndLock: "year_locked" | "closing_exists" | null;
  /**
   * `true` once a posted stock movement exists: the stock valuation method and the negative-stock choice are then refused by
   * the database (`kg_policy_locked`, D-064), so one item's cost is never worked out two ways. Read under the caller's row
   * access, so a person who cannot see stock sees `false` here; the database refusal does not depend on this flag.
   */
  stockLock: boolean;
}

/** The company's policies (needs `company.view`); `null` = not found / not allowed (SD-12). */
export async function getCompanyPolicies(user: VerifiedUser, companyIdHint: string): Promise<PoliciesView | null> {
  return readInCompany(user, companyIdHint, "company.view", async ({ tx, permissions }) => {
    const policies = await loadCompanyPolicies(tx);
    const [state] = await tx.$queryRaw<{ closingExists: boolean; yearLocked: boolean; stockMoved: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM app.vouchers WHERE company_id = app.current_company_id() AND is_year_end_closing) AS "closingExists",
             EXISTS (SELECT 1 FROM app.financial_years WHERE company_id = app.current_company_id() AND status = 'locked') AS "yearLocked",
             EXISTS (SELECT 1 FROM app.stock_movements WHERE company_id = app.current_company_id()) AS "stockMoved"`;
    const yearEndLock = state?.closingExists ? "closing_exists" : state?.yearLocked ? "year_locked" : null;
    return { policies, canEdit: permissions.has("company.update"), yearEndLock, stockLock: state?.stockMoved === true };
  });
}

/**
 * Choose one policy (needs `company.update`). `input` is untrusted `{ key, value }`; anything that is not an allowed key
 * with an allowed value is refused before the database is asked.
 */
export async function setCompanyPolicy(
  user: VerifiedUser,
  companyIdHint: string,
  input: unknown,
): Promise<ActionResult> {
  const parsed = setPolicySchema.safeParse(input);
  if (!parsed.success) return refused(tokenForInvalidPolicy(input));
  const { key, value } = parsed.data;
  return writeInCompany(user, companyIdHint, "company.update", async ({ tx, companyId }) => {
    await tx.$executeRaw`SELECT app.set_company_policy(${companyId}::uuid, ${key}, ${value})`;
    return undefined;
  });
}
