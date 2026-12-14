import { describe, expect, it } from "vitest";

import { changedKeys } from "./describe";

describe("changedKeys (the audit viewer shows column NAMES, never values)", () => {
  it("lists the columns whose value changed, sorted", () => {
    expect(changedKeys({ a: 1, b: "x", c: null }, { a: 1, b: "y", c: 3 })).toEqual(["b", "c"]);
  });
  it("compares nested values structurally", () => {
    expect(changedKeys({ p: ["a", "b"] }, { p: ["a", "b"] })).toEqual([]);
    expect(changedKeys({ p: ["a"] }, { p: ["a", "b"] })).toEqual(["p"]);
  });
  it("is empty for inserts, deletes and non-objects", () => {
    expect(changedKeys(null, { a: 1 })).toEqual([]);
    expect(changedKeys({ a: 1 }, null)).toEqual([]);
    expect(changedKeys("x", "y")).toEqual([]);
    expect(changedKeys(undefined, undefined)).toEqual([]);
  });
  it("never returns a value, only keys", () => {
    const keys = changedKeys({ email: "a@example.test" }, { email: "b@example.test" });
    expect(JSON.stringify(keys)).not.toContain("example.test");
  });
});
