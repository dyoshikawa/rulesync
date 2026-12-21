import { describe, expect, it } from "vite-plus/test";

import { CopilotcliPluginSkill } from "./copilotcli-plugin-skill.js";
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

describe("CopilotcliPluginSkill", () => {
  it("writes into skills/ at the plugin root with the copilotcli section", () => {
    expect(CopilotcliPluginSkill.getSettablePaths()).toEqual({ relativeDirPath: "skills" });

    const skill = CopilotcliPluginSkill.fromRulesyncSkill({
      outputRoot: ".",
      rulesyncSkill: buildRulesyncSkill("review", {
        copilotcli: { "argument-hint": "<file>" },
      }),
    });

    expect(skill.getRelativeDirPath()).toBe("skills");
    expect(skill.getFrontmatter()).toEqual({
      name: "review",
      description: "A skill",
      "argument-hint": "<file>",
    });
  });

  it("is targeted by the wildcard and copilotcli-plugin, not by copilotcli", () => {
    const withTargets = (targets: string[]) => buildRulesyncSkill("a", { targets });
    expect(CopilotcliPluginSkill.isTargetedByRulesyncSkill(withTargets(["*"]))).toBe(true);
    expect(
      CopilotcliPluginSkill.isTargetedByRulesyncSkill(withTargets(["copilotcli-plugin"])),
    ).toBe(true);
    expect(CopilotcliPluginSkill.isTargetedByRulesyncSkill(withTargets(["copilotcli"]))).toBe(
      false,
    );
  });
});
