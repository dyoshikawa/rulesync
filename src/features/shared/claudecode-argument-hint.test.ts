import { describe, expect, it } from "vite-plus/test";

import * as v from "../../utils/valibot.js";
import { ClaudecodeArgumentHintSchema, joinArgumentHint } from "./claudecode-argument-hint.js";

describe("joinArgumentHint", () => {
  it("returns a string unchanged", () => {
    expect(joinArgumentHint("[filename] [format]")).toBe("[filename] [format]");
  });

  it("brackets each list entry and joins them with a space", () => {
    expect(joinArgumentHint(["issue-number"])).toBe("[issue-number]");
    expect(joinArgumentHint(["filename", "format"])).toBe("[filename] [format]");
    expect(joinArgumentHint(["pr", 1])).toBe("[pr] [1]");
    expect(joinArgumentHint([true, null])).toBe("[true] [null]");
  });

  it("drops an empty list", () => {
    expect(joinArgumentHint([])).toBeUndefined();
  });
});

describe("ClaudecodeArgumentHintSchema", () => {
  it("normalizes a YAML list to the bracketed string", () => {
    expect(v.parse(ClaudecodeArgumentHintSchema, ["issue-number"])).toBe("[issue-number]");
  });

  it("rejects values that are neither a string nor a list of scalars", () => {
    expect(v.safeParse(ClaudecodeArgumentHintSchema, { a: 1 }).success).toBe(false);
    expect(v.safeParse(ClaudecodeArgumentHintSchema, [{ a: 1 }]).success).toBe(false);
    expect(v.safeParse(ClaudecodeArgumentHintSchema, true).success).toBe(false);
    expect(v.safeParse(ClaudecodeArgumentHintSchema, [["nested"]]).success).toBe(false);
  });
});
