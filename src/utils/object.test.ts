import { describe, expect, it } from "vite-plus/test";

import { compact, withoutKeys } from "./object.js";

describe("compact", () => {
  it("drops undefined and null values", () => {
    expect(compact({ a: 1, b: undefined, c: null, d: "x" })).toEqual({ a: 1, d: "x" });
  });

  it("keeps falsy-but-defined values", () => {
    expect(compact({ a: 0, b: "", c: false })).toEqual({ a: 0, b: "", c: false });
  });

  it("returns an empty object when all values are nullish", () => {
    expect(compact({ a: undefined, b: null })).toEqual({});
  });
});

describe("withoutKeys", () => {
  it("drops the given keys and keeps the rest", () => {
    const value = { a: 1, b: 2, c: 3 };
    expect(withoutKeys(value, ["a", "c"])).toEqual({ b: 2 });
    expect(value).toEqual({ a: 1, b: 2, c: 3 });
  });
});
