/**
 * Where to go after sign-in: ONLY a known in-app path, never an arbitrary URL (open-redirect guard). Anything else
 * becomes the default. Pure, so every hostile shape can be tested.
 */
export const DEFAULT_AFTER_SIGN_IN = "/companies";

const COMPANY_PATH =
  /^\/companies\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\/(members|roles|financial-years|accounts|parties|vouchers|reports|settings|audit))?$/i;

export function safeNextPath(value: unknown): string {
  if (typeof value !== "string" || value.length > 120) return DEFAULT_AFTER_SIGN_IN;
  if (
    value === "/invitations/accept" ||
    value === "/companies" ||
    value === "/companies/new" ||
    value === "/admin" ||
    value === "/admin/users" ||
    value === "/account/password"
  ) {
    return value;
  }
  return COMPANY_PATH.test(value) ? value : DEFAULT_AFTER_SIGN_IN;
}
