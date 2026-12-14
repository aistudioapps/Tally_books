import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CHOICE_KEYS,
  CHOICE_POLICIES,
  choiceDefinition,
  choiceValue,
  DEFAULT_POLICIES,
  isPolicyKey,
  MIN_RETENTION_YEARS,
  optionLabel,
  POLICY_KEYS,
} from "./catalogue";

describe("the policy catalogue (D-061)", () => {
  it("describes exactly the five two-option settings, each with exactly one default", () => {
    expect(CHOICE_POLICIES.map((p) => p.key)).toEqual([...CHOICE_KEYS]);
    for (const policy of CHOICE_POLICIES) {
      expect(policy.options, policy.key).toHaveLength(2);
      expect(
        policy.options.filter((o) => o.isDefault),
        policy.key,
      ).toHaveLength(1);
      expect(policy.options[0].isDefault, `${policy.key}: the default is listed first`).toBe(true);
      for (const option of policy.options) {
        expect(option.summary.length, `${policy.key}/${option.value}`).toBeGreaterThan(20);
      }
    }
  });

  it("all five choices are active: the year-end treatment, the two stock settings and (Phase 4) the two GST settings", () => {
    expect(CHOICE_POLICIES.filter((p) => p.active).map((p) => p.key)).toEqual([
      "year_end_treatment",
      "tax_rounding",
      "stock_valuation",
      "negative_stock",
      "gst_scope",
    ]);
    for (const policy of CHOICE_POLICIES) {
      expect(policy.inactiveNote, policy.key).toBeNull();
    }
  });

  it("no option promises a feature that is not built (returns, e-invoice, e-way bill, reverse charge)", () => {
    const words = choiceDefinition("gst_scope")
      .options.map((o) => o.summary)
      .join(" ");
    expect(words).not.toMatch(/compliant|filing-ready|GST-ready/i);
    expect(words).toMatch(/not the GSTN upload format/);
    expect(words).toMatch(/not built/);
  });

  it("the defaults are the owner's answers: balance forward, round the invoice total only, weighted average, no negative stock, tax invoices only, 7 years", () => {
    expect(DEFAULT_POLICIES).toEqual({
      yearEndTreatment: "balance_forward",
      taxRounding: "invoice_total_only",
      stockValuation: "weighted_average",
      negativeStock: "not_allowed",
      gstScope: "tax_invoice_only",
      retentionYears: 7,
    });
    for (const key of CHOICE_KEYS) {
      const def = choiceDefinition(key).options.find((o) => o.isDefault)!;
      expect(choiceValue(DEFAULT_POLICIES, key), key).toBe(def.value);
    }
    expect(MIN_RETENTION_YEARS).toBe(7);
  });

  it("every allowed value appears in the database CHECK constraints of the migration (the two lists cannot drift apart)", () => {
    const sql = readFileSync(
      path.resolve(__dirname, "../../../prisma/migrations/20261202000000_company_policies/migration.sql"),
      "utf8",
    );
    for (const policy of CHOICE_POLICIES) {
      for (const option of policy.options) expect(sql, `${policy.key}/${option.value}`).toContain(`'${option.value}'`);
    }
    expect(sql).toContain('"retention_years" BETWEEN 7 AND 100');
  });

  it("labels and keys", () => {
    expect(optionLabel("year_end_treatment", "close_to_reserves")).toBe("Close to reserves");
    expect(optionLabel("gst_scope", "something_else")).toBe("something_else");
    expect(POLICY_KEYS).toHaveLength(6);
    expect(isPolicyKey("retention_years")).toBe(true);
    expect(isPolicyKey("company_id")).toBe(false);
    expect(isPolicyKey(7)).toBe(false);
  });
});
