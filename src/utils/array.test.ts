import { describe, expect, it } from "vite-plus/test";

import { intersection, uniq } from "./array.js";

describe("uniq", () => {
  it("keeps the first occurrence of each value, in order", () => {
    expect(uniq(["b", "a", "b", "c", "a"])).toEqual(["b", "a", "c"]);
  });

  it("returns a new array", () => {
    const values = ["a"];
    expect(uniq(values)).not.toBe(values);
    expect(uniq([])).toEqual([]);
  });

  it("tells values of different types apart", () => {
    expect(uniq([1, "1", Number.NaN, Number.NaN])).toEqual([1, "1", Number.NaN]);
  });
});

describe("intersection", () => {
  it("keeps the order of the first list", () => {
    expect(intersection(["c", "a", "b"], ["a", "b", "c", "d"])).toEqual(["c", "a", "b"]);
  });

  it("drops what the second list does not hold and keeps repeats", () => {
    expect(intersection(["a", "x", "a"], ["a"])).toEqual(["a", "a"]);
    expect(intersection(["a"], [])).toEqual([]);
  });
});
