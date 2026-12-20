import { describe, expect, it } from "vite-plus/test";

import { PreservedSkillNames } from "./preserved-skill-names.js";

describe("PreservedSkillNames", () => {
  it("holds no names for an empty list", () => {
    const preserved = new PreservedSkillNames({ names: [] });

    expect(preserved.hasNames()).toBe(false);
    expect(preserved.isPreserved("anything")).toBe(false);
  });

  it("preserves exactly the listed names", () => {
    const preserved = new PreservedSkillNames({ names: ["lark-doc", "x"] });

    expect(preserved.isPreserved("lark-doc")).toBe(true);
    expect(preserved.isPreserved("x")).toBe(true);
    expect(preserved.isPreserved("removed")).toBe(false);
    expect(preserved.isPreserved("lark-doc-2")).toBe(false);
  });

  it("matches names case-insensitively", () => {
    const preserved = new PreservedSkillNames({ names: ["lark-doc"] });

    expect(preserved.isPreserved("Lark-Doc")).toBe(true);
  });

  it("reports no unmatched name before any skills directory was observed", () => {
    const preserved = new PreservedSkillNames({ names: ["lark-doc"] });

    expect(preserved.getUnmatchedNames()).toEqual([]);
  });

  it("reports, as written, each listed name no observed directory holds", () => {
    const preserved = new PreservedSkillNames({ names: ["Lark-Doc", "lark-wiki", "typo"] });

    preserved.observe(["lark-doc", "unrelated"]);
    preserved.observe(["lark-wiki"]);

    expect(preserved.getUnmatchedNames()).toEqual(["typo"]);
  });
});
