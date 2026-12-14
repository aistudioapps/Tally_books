/**
 * The GST state and union territory codes (D-065; docs/features/4-gst.md). NOT CA-verified.
 *
 * A fixed constant, not a table: the first two digits of a GSTIN, and the "state" of a company, a party and a place of supply.
 * The same list is the database function `app.is_gst_state_code` (migration 20261204000000_gst); a database test compares the
 * two over every two-digit code, so they cannot drift apart.
 *
 * SOURCE AND DATE. Compared on 2026-12-09 against the GSTN e-invoice portal's published master codes
 * (https://einvoice1.gst.gov.in/Others/MasterCodes) and a vendor knowledge-base page listing the same codes
 * (https://www.zoho.com/in/books/kb/gst/valid-state-codes-list.html). The brief for this feature named "01 to 38, 97 and 99".
 * DIFFERENCES, for the Chartered Accountant to settle:
 *  - code 28 (the former Andhra Pradesh code) is NOT in either published list, so it is not accepted here (Andhra Pradesh is 37);
 *  - the portal also lists 96 ("Other countries") next to 99 ("Other countries"); only 99 is accepted here, as the brief says;
 *  - the portal still lists 25 (Daman and Diu) and 26 (Dadra and Nagar Haveli) separately, the vendor page shows 26 as
 *    "Dadra & Nagar Haveli and Daman & Diu" (the 2020 merger) and omits 25 and 99; both codes are accepted here;
 *  - the names below are the portal's, written in ordinary capitals.
 */
export interface GstState {
  readonly code: string;
  readonly name: string;
}

export const GST_STATES: readonly GstState[] = [
  { code: "01", name: "Jammu and Kashmir" },
  { code: "02", name: "Himachal Pradesh" },
  { code: "03", name: "Punjab" },
  { code: "04", name: "Chandigarh" },
  { code: "05", name: "Uttarakhand" },
  { code: "06", name: "Haryana" },
  { code: "07", name: "Delhi" },
  { code: "08", name: "Rajasthan" },
  { code: "09", name: "Uttar Pradesh" },
  { code: "10", name: "Bihar" },
  { code: "11", name: "Sikkim" },
  { code: "12", name: "Arunachal Pradesh" },
  { code: "13", name: "Nagaland" },
  { code: "14", name: "Manipur" },
  { code: "15", name: "Mizoram" },
  { code: "16", name: "Tripura" },
  { code: "17", name: "Meghalaya" },
  { code: "18", name: "Assam" },
  { code: "19", name: "West Bengal" },
  { code: "20", name: "Jharkhand" },
  { code: "21", name: "Odisha" },
  { code: "22", name: "Chhattisgarh" },
  { code: "23", name: "Madhya Pradesh" },
  { code: "24", name: "Gujarat" },
  { code: "25", name: "Daman and Diu" },
  { code: "26", name: "Dadra and Nagar Haveli" },
  { code: "27", name: "Maharashtra" },
  { code: "29", name: "Karnataka" },
  { code: "30", name: "Goa" },
  { code: "31", name: "Lakshadweep" },
  { code: "32", name: "Kerala" },
  { code: "33", name: "Tamil Nadu" },
  { code: "34", name: "Puducherry" },
  { code: "35", name: "Andaman and Nicobar Islands" },
  { code: "36", name: "Telangana" },
  { code: "37", name: "Andhra Pradesh" },
  { code: "38", name: "Ladakh" },
  { code: "97", name: "Other Territory" },
  { code: "99", name: "Other countries" },
];

export const GST_STATE_CODES: readonly string[] = GST_STATES.map((s) => s.code);

const BY_CODE: ReadonlyMap<string, string> = new Map(GST_STATES.map((s) => [s.code, s.name]));

export function isGstStateCode(value: unknown): value is string {
  return typeof value === "string" && BY_CODE.has(value);
}

/** "27" -> "Maharashtra"; an unknown or empty code gives an empty string (never a guess). */
export function gstStateName(code: string | null | undefined): string {
  return (code != null && BY_CODE.get(code)) || "";
}

/** "27 Maharashtra" for a code in a table or a print-out. */
export function gstStateLabel(code: string | null | undefined): string {
  const name = gstStateName(code);
  return code && name ? `${code} ${name}` : (code ?? "");
}
