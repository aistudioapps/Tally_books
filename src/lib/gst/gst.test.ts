/**
 * The fixed state list, the GSTIN shape and the place-of-supply decision (D-065; docs/features/4-gst.md). NOT CA-verified.
 * The database counterpart (tests/db/gst.test.ts) compares `app.is_gst_state_code` with this list over every two-digit code.
 */
import { describe, expect, it } from "vitest";
import { checkGstin, GSTIN_PATTERN, normaliseGstin } from "./gstin";
import { decidePlace } from "./place-of-supply";
import { GST_STATE_CODES, GST_STATES, gstStateLabel, gstStateName, isGstStateCode } from "./states";

describe("the state and union territory codes", () => {
  it("are 01 to 27, 29 to 38, 97 and 99: 39 codes, each once, in order, with a name", () => {
    const expected = [
      ...Array.from({ length: 27 }, (_, i) => String(i + 1).padStart(2, "0")),
      ...Array.from({ length: 10 }, (_, i) => String(i + 29)),
      "97",
      "99",
    ];
    expect([...GST_STATE_CODES]).toEqual(expected);
    expect(GST_STATE_CODES).toHaveLength(39);
    expect(new Set(GST_STATE_CODES).size).toBe(39);
    for (const s of GST_STATES) expect(s.name.trim().length, s.code).toBeGreaterThan(0);
    expect(new Set(GST_STATES.map((s) => s.name)).size).toBe(39);
  });

  it("do not include 28 (not in the published lists), 00, 96, 98 or anything that is not two digits", () => {
    for (const bad of ["00", "28", "39", "40", "96", "98", "1", "7", "027", "", " 27", "AB", "2.7"]) {
      expect(isGstStateCode(bad), bad).toBe(false);
    }
    for (const good of ["01", "07", "27", "29", "37", "38", "97", "99"]) expect(isGstStateCode(good), good).toBe(true);
    expect(isGstStateCode(27)).toBe(false);
    expect(isGstStateCode(null)).toBe(false);
  });

  it("know some names for certain (the ones every GSTIN reader checks)", () => {
    expect(gstStateName("27")).toBe("Maharashtra");
    expect(gstStateName("29")).toBe("Karnataka");
    expect(gstStateName("07")).toBe("Delhi");
    expect(gstStateName("37")).toBe("Andhra Pradesh");
    expect(gstStateName("36")).toBe("Telangana");
    expect(gstStateName("28")).toBe("");
    expect(gstStateName(null)).toBe("");
    expect(gstStateLabel("27")).toBe("27 Maharashtra");
    expect(gstStateLabel(undefined)).toBe("");
  });
});

describe("the GSTIN shape (format only, no check digit)", () => {
  it("accepts the 15-character shape whose first two digits are the chosen state", () => {
    expect(checkGstin("27AAAAA0000A1Z5", "27")).toEqual({ ok: true, gstin: "27AAAAA0000A1Z5" });
    expect(checkGstin(" 29abcde1234f1z9 ", "29")).toEqual({ ok: true, gstin: "29ABCDE1234F1Z9" });
    // the check digit is NOT validated: any alphanumeric last character has the right shape
    expect(checkGstin("27AAAAA0000A1ZZ", "27").ok).toBe(true);
    expect(checkGstin("27AAAAA0000A1Z0", "27").ok).toBe(true);
  });

  it("treats an empty GSTIN as 'none'", () => {
    expect(checkGstin("", null)).toEqual({ ok: true, gstin: null });
    expect(checkGstin("   ", "27")).toEqual({ ok: true, gstin: null });
    expect(checkGstin(null, "27")).toEqual({ ok: true, gstin: null });
    expect(normaliseGstin(" ab ")).toBe("AB");
    expect(normaliseGstin("")).toBeNull();
  });

  it.each([
    ["27AAAAA0000A1Z", "too short"],
    ["27AAAAA0000A1Z55", "too long"],
    ["AAAAAAA0000A1Z5", "no state digits"],
    ["27AAAA10000A1Z5", "a digit where a letter belongs"],
    ["27AAAAA000AA1Z5", "a letter where a digit belongs"],
    ["27AAAAA0000A0Z5", "entity number 0 is not allowed"],
    ["27AAAAA0000A1X5", "the 14th character must be Z"],
    ["27AAAAA0000A1Z-", "a symbol"],
    ["27 AAAAA0000A1Z5", "a space inside"],
  ])("refuses %s (%s) as a wrong format", (text) => {
    expect(checkGstin(text, "27")).toEqual({ ok: false, problem: "format" });
    expect(GSTIN_PATTERN.test(text)).toBe(false);
  });

  it("needs a state, and the state must equal the first two digits", () => {
    expect(checkGstin("27AAAAA0000A1Z5", null)).toEqual({ ok: false, problem: "state_required" });
    expect(checkGstin("27AAAAA0000A1Z5", "")).toEqual({ ok: false, problem: "state_required" });
    expect(checkGstin("27AAAAA0000A1Z5", "28")).toEqual({ ok: false, problem: "state_required" }); // not a known code
    expect(checkGstin("27AAAAA0000A1Z5", "29")).toEqual({ ok: false, problem: "state_mismatch" });
  });
});

describe("place of supply", () => {
  it("defaults to the party's state, else the company's", () => {
    expect(decidePlace({ companyState: "27" })).toEqual({ place: "27", interstate: false });
    expect(decidePlace({ companyState: "27", partyState: null })).toEqual({ place: "27", interstate: false });
    expect(decidePlace({ companyState: "27", partyState: "27" })).toEqual({ place: "27", interstate: false });
    expect(decidePlace({ companyState: "27", partyState: "29" })).toEqual({ place: "29", interstate: true });
  });

  it("a state chosen on the invoice wins over the party's", () => {
    expect(decidePlace({ chosen: "27", companyState: "27", partyState: "29" })).toEqual({
      place: "27",
      interstate: false,
    });
    expect(decidePlace({ chosen: "07", companyState: "27", partyState: "27" })).toEqual({
      place: "07",
      interstate: true,
    });
    expect(decidePlace({ chosen: "", companyState: "27", partyState: "07" })).toEqual({
      place: "07",
      interstate: true,
    });
  });
});
