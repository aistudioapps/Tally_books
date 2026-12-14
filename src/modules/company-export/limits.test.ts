import { describe, expect, it } from "vitest";
import { beginExport, resetExportGuardForTests } from "./guard";
import {
  exportFileName,
  MAX_BUNDLE_BYTES,
  MAX_ROWS_PER_FILE,
  SAFE_ZIP_NAME,
  slugify,
  trialBalanceFileName,
  withinRowCap,
} from "./limits";

describe("the caps", () => {
  it("are the documented numbers", () => {
    expect(MAX_ROWS_PER_FILE).toBe(200_000);
    expect(MAX_BUNDLE_BYTES).toBe(100 * 1024 * 1024);
  });

  it("accept up to the row cap and refuse above it, a negative count and a non-integer", () => {
    expect(withinRowCap(0)).toBe(true);
    expect(withinRowCap(MAX_ROWS_PER_FILE)).toBe(true);
    expect(withinRowCap(MAX_ROWS_PER_FILE + 1)).toBe(false);
    expect(withinRowCap(-1)).toBe(false);
    expect(withinRowCap(1.5)).toBe(false);
    expect(withinRowCap(Number.NaN)).toBe(false);
  });
});

describe("slugify", () => {
  it("gives lower-case ASCII words joined by single hyphens", () => {
    expect(slugify("Sharma Traders", 40, "x")).toBe("sharma-traders");
    expect(slugify("  A & B  (Pvt.) Ltd. ", 40, "x")).toBe("a-b-pvt-ltd");
    expect(slugify("Caf\u00e9 \u00c9clair", 40, "x")).toBe("cafe-eclair");
    expect(slugify("2026-27", 40, "x")).toBe("2026-27");
  });

  it("falls back when nothing Latin is left, and cuts at the limit without a trailing hyphen", () => {
    expect(
      slugify("\u0936\u0930\u094d\u092e\u093e \u091f\u094d\u0930\u0947\u0921\u0930\u094d\u0938", 40, "company"),
    ).toBe("company");
    expect(slugify("", 40, "company")).toBe("company");
    expect(slugify("---", 40, "company")).toBe("company");
    expect(slugify("abc def ghi", 7, "x")).toBe("abc-def");
    expect(slugify("a".repeat(100), 40, "x")).toHaveLength(40);
  });

  it("can never produce a path separator, a dot, a quote or a control character", () => {
    for (const nasty of ["../../etc/passwd", 'a"b', "a\r\nb: c", "a\b", "a/b.zip", "\u0000x", "<script>"]) {
      expect(slugify(nasty, 40, "x")).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    }
  });
});

describe("exportFileName", () => {
  it("is khata-grid-<company-slug>-<date>.zip", () => {
    expect(exportFileName("Sharma Traders", "2026-12-09")).toBe("khata-grid-sharma-traders-2026-12-09.zip");
  });

  it("is always safe for a header, whatever the company is called", () => {
    for (const name of [
      "",
      "../../x",
      'Evil"; filename="x.exe',
      "a\r\nSet-Cookie: x=y",
      "\u0936\u0930\u094d\u092e\u093e",
      "x".repeat(500),
      "Hello World \u20b9",
    ]) {
      expect(exportFileName(name, "2026-12-09"), name).toMatch(SAFE_ZIP_NAME);
    }
    expect(exportFileName("x".repeat(500), "2026-12-09").length).toBeLessThan(80);
  });

  it("uses the fixed word when the date is not a date", () => {
    expect(exportFileName("Co", "tomorrow")).toBe("khata-grid-co-export.zip");
    expect(exportFileName("Co", '2026-12-09"; x')).toBe("khata-grid-co-export.zip");
  });
});

describe("trialBalanceFileName", () => {
  it("names the file after the year and never repeats a name", () => {
    const taken = new Set<string>(["company.csv"]);
    const first = trialBalanceFileName("2026-27", taken);
    expect(first).toBe("trial_balance_2026-27.csv");
    taken.add(first);
    expect(trialBalanceFileName("2026-27", taken)).toBe("trial_balance_2026-27_2.csv");
    expect(trialBalanceFileName("FY 26/27", taken)).toBe("trial_balance_fy-26-27.csv");
    expect(trialBalanceFileName("\u0938\u093e\u0932", taken)).toBe("trial_balance_year.csv");
  });
});

describe("the one-export-at-a-time guard", () => {
  it("lets a person start one export, refuses a second until the first ends, and never blocks someone else", () => {
    resetExportGuardForTests();
    const a = beginExport("user-a");
    expect(a).not.toBeNull();
    expect(beginExport("user-a")).toBeNull();
    const b = beginExport("user-b");
    expect(b).not.toBeNull();
    a!();
    const again = beginExport("user-a");
    expect(again).not.toBeNull();
    again!();
    b!();
  });

  it("releasing twice does not release someone else's later export", () => {
    resetExportGuardForTests();
    const first = beginExport("user-a")!;
    first();
    const second = beginExport("user-a")!;
    first(); // a stale release
    expect(beginExport("user-a")).toBeNull(); // the second export is still running
    second();
    expect(beginExport("user-a")).not.toBeNull();
    resetExportGuardForTests();
  });
});
