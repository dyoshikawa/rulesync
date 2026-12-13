import { describe, expect, it } from "vite-plus/test";

import { CommandcodePluginSkill } from "./commandcode-plugin-skill.js";
import { RulesyncSkill } from "./rulesync-skill.js";

const buildRulesyncSkill = (name: string, extra: Record<string, unknown> = {}) =>
  new RulesyncSkill({
    outputRoot: ".",
    relativeDirPath: ".rulesync/skills",
    dirName: name,
    frontmatter: { name, description: "A skill", targets: ["*"], ...extra } as never,
    body: "Do the thing.",
    validate: false,
  });

describe("CommandcodePluginSkill", () => {
  it("writes into skills/ at the plugin root with the commandcode section", () => {
    expect(CommandcodePluginSkill.getSettablePaths()).toEqual({ relativeDirPath: "skills" });

    const skill = CommandcodePluginSkill.fromRulesyncSkill({
      outputRoot: ".",
      rulesyncSkill: buildRulesyncSkill("review", {
        commandcode: { "argument-hint": "<file>" },
      }),
    });

    expect(skill.getRelativeDirPath()).toBe("skills");
    expect(skill.getFrontmatter()).toEqual({
      name: "review",
      description: "A skill",
      "argument-hint": "<file>",
    });
  });

  it("is targeted by the wildcard and commandcode-plugin, not by commandcode", () => {
    const withTargets = (targets: string[]) => buildRulesyncSkill("a", { targets });
    expect(CommandcodePluginSkill.isTargetedByRulesyncSkill(withTargets(["*"]))).toBe(true);
    expect(
      CommandcodePluginSkill.isTargetedByRulesyncSkill(withTargets(["commandcode-plugin"])),
    ).toBe(true);
    expect(CommandcodePluginSkill.isTargetedByRulesyncSkill(withTargets(["commandcode"]))).toBe(
      false,
    );
  });
});
