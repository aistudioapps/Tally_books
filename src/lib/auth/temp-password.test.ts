import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TEMP_PASSWORD_ALPHABET, TEMP_PASSWORD_LENGTH, generateTemporaryPassword } from "./temp-password";

const { UPPER, LOWER, DIGITS, SYMBOLS } = TEMP_PASSWORD_ALPHABET;
const ALL = UPPER + LOWER + DIGITS + SYMBOLS;

describe("generateTemporaryPassword (D-062)", () => {
  it("is 16 characters, all from the alphabet, with no look-alike characters", () => {
    expect(TEMP_PASSWORD_LENGTH).toBe(16);
    for (let i = 0; i < 2000; i++) {
      const p = generateTemporaryPassword();
      expect(p).toHaveLength(16);
      for (const ch of p) expect(ALL).toContain(ch);
      expect(p).not.toMatch(/[0O1lI]/);
    }
  });

  it("the alphabet itself contains none of the look-alikes 0 O 1 l I", () => {
    expect(ALL).not.toMatch(/[0O1lI]/);
    expect(new Set(ALL).size).toBe(ALL.length); // no duplicates
  });

  it("always has at least one upper-case letter, one lower-case letter, one digit and one symbol", () => {
    for (let i = 0; i < 2000; i++) {
      const p = generateTemporaryPassword();
      expect(p).toMatch(/[A-Z]/);
      expect(p).toMatch(/[a-z]/);
      expect(p).toMatch(/[0-9]/);
      expect(p).toMatch(/[^A-Za-z0-9]/);
    }
  });

  it("is different every time (no repeats in 5000 draws)", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 5000; i++) seen.add(generateTemporaryPassword());
    expect(seen.size).toBe(5000);
  });

  it("selection is uniform over the alphabet: every character appears and none is wildly off (chi-square bound)", () => {
    const counts = new Map<string, number>();
    const draws = 20_000;
    for (let i = 0; i < draws; i++)
      for (const ch of generateTemporaryPassword()) counts.set(ch, (counts.get(ch) ?? 0) + 1);
    expect(counts.size).toBe(ALL.length);
    // The four guaranteed characters make their classes slightly more likely; compare only against a generous bound.
    const mean = (draws * TEMP_PASSWORD_LENGTH) / ALL.length;
    for (const [ch, n] of counts) expect(Math.abs(n - mean) / mean, ch).toBeLessThan(0.45);
  });

  it("the guaranteed characters are shuffled, not fixed at the front (position of the first symbol varies)", () => {
    const positions = new Set<number>();
    for (let i = 0; i < 400; i++) {
      const p = generateTemporaryPassword();
      positions.add([...p].findIndex((ch) => SYMBOLS.includes(ch)));
    }
    expect(positions.size).toBeGreaterThan(5);
  });

  it("draws only through the injected integer source (randomInt in production) and asks for in-range values", () => {
    const requested: number[] = [];
    let n = 0;
    const p = generateTemporaryPassword((max) => {
      requested.push(max);
      return n++ % max;
    });
    expect(p).toHaveLength(16);
    expect(requested.every((max) => Number.isInteger(max) && max >= 2)).toBe(true);
  });

  it("source: uses node:crypto randomInt and never Math.random", () => {
    const text = readFileSync(path.resolve(__dirname, "temp-password.ts"), "utf8");
    const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    expect(code).toMatch(/from "node:crypto"/);
    expect(code).toMatch(/randomInt/);
    expect(code).not.toMatch(/Math\.random/);
  });
});
