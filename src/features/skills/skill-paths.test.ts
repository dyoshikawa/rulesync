import { describe, expect, it } from "vite-plus/test";

import { RULESYNC_SKILLS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { ClaudecodePluginSkill } from "./claudecode-plugin-skill.js";
import { ClaudecodeSkill } from "./claudecode-skill.js";
import { ClineSkill } from "./cline-skill.js";
import { CursorSkill } from "./cursor-skill.js";
import { GrokbuildSkill } from "./grokbuild-skill.js";
import { QwencodeSkill } from "./qwencode-skill.js";
import { RulesyncSkill, type RulesyncSkillFrontmatterInput } from "./rulesync-skill.js";
import { XumSkill } from "./xum-skill.js";

const rulesyncSkill = (frontmatter: Partial<RulesyncSkillFrontmatterInput>): RulesyncSkill =>
  new RulesyncSkill({
    relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
    dirName: "ui",
    frontmatter: { name: "ui", description: "UI.", ...frontmatter },
    body: "Body",
  });

describe("root-level skill paths", () => {
  it.each([
    ["claudecode", ClaudecodeSkill],
    ["claudecode", ClaudecodePluginSkill],
    ["cursor", CursorSkill],
    ["qwencode", QwencodeSkill],
    ["grokbuild", GrokbuildSkill],
    ["xum", XumSkill],
  ] as const)("is the default that the %s section replaces", (section, skillClass) => {
    const pathsOf = (frontmatter: Partial<RulesyncSkillFrontmatterInput>): unknown =>
      skillClass.fromRulesyncSkill({ rulesyncSkill: rulesyncSkill(frontmatter) }).getFrontmatter()
        .paths;

    expect(pathsOf({ paths: ["**/*.tsx"] })).toEqual(["**/*.tsx"]);
    expect(pathsOf({ paths: ["**/*.tsx"], [section]: { paths: ["**/*.css"] } })).toEqual([
      "**/*.css",
    ]);
    expect(pathsOf({ paths: ["**/*.tsx"], [section]: { paths: [] } })).toEqual([]);
    expect(pathsOf({})).toBeUndefined();
  });

  it("is not written for a tool without the field", () => {
    const skill = ClineSkill.fromRulesyncSkill({
      rulesyncSkill: rulesyncSkill({ paths: ["**/*.tsx"] }),
    });
    expect(skill.getFrontmatter()).not.toHaveProperty("paths");
  });
});
