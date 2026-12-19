import { describe, expect, it } from "vite-plus/test";

import { ClaudecodeSkill } from "./claudecode-skill.js";
import { rejectPreservedSkills } from "./preserved-skill-names.js";
import { TaktSkill } from "./takt-skill.js";

const claudecodeSkill = (dirName: string): ClaudecodeSkill =>
  ClaudecodeSkill.forDeletion({
    outputRoot: "/project",
    relativeDirPath: ".claude/skills",
    dirName,
    global: false,
  });

describe("rejectPreservedSkills", () => {
  it("returns every candidate when no name is preserved", () => {
    const items = [claudecodeSkill("a"), claudecodeSkill("b")];

    expect(rejectPreservedSkills({ items, preservedSkillNames: [] })).toBe(items);
  });

  it("drops the candidates whose skill name is listed, and keeps the rest", () => {
    const items = [claudecodeSkill("lark-doc"), claudecodeSkill("removed"), claudecodeSkill("x")];

    const result = rejectPreservedSkills({
      items,
      preservedSkillNames: ["lark-doc", "x"],
    });

    expect(result.map((d) => d.getDirName())).toEqual(["removed"]);
  });

  it("matches names case-insensitively, keeping the candidate on a mismatch in case", () => {
    const items = [claudecodeSkill("Lark-Doc"), claudecodeSkill("removed")];

    const result = rejectPreservedSkills({ items, preservedSkillNames: ["lark-doc"] });

    expect(result.map((d) => d.getDirName())).toEqual(["removed"]);
  });

  it("matches a flattening target's file stem rather than its path", () => {
    const takt = (dirName: string): TaktSkill =>
      TaktSkill.forDeletion({
        outputRoot: "/project",
        relativeDirPath: ".takt/facets/knowledge",
        dirName,
        global: false,
      });
    const items = [takt("lark-doc"), takt("removed")];

    const result = rejectPreservedSkills({ items, preservedSkillNames: ["lark-doc"] });

    expect(result.map((d) => d.getDirName())).toEqual(["removed"]);
  });
});
