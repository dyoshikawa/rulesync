import { describe, expect, it } from "vite-plus/test";

import { CodexcliPluginSkill } from "./codexcli-plugin-skill.js";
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

describe("CodexcliPluginSkill", () => {
  it("writes into skills/ at the plugin root with the codexcli section", () => {
    expect(CodexcliPluginSkill.getSettablePaths()).toEqual({ relativeDirPath: "skills" });

    const skill = CodexcliPluginSkill.fromRulesyncSkill({
      outputRoot: ".",
      rulesyncSkill: buildRulesyncSkill("review", {
        codexcli: { "short-description": "Review code" },
      }),
    });

    expect(skill.getRelativeDirPath()).toBe("skills");
    expect(skill.getFrontmatter()).toEqual({
      name: "review",
      description: "A skill",
      metadata: { "short-description": "Review code" },
    });
  });

  it("is targeted by the wildcard and codexcli-plugin, not by codexcli", () => {
    const withTargets = (targets: string[]) => buildRulesyncSkill("a", { targets });
    expect(CodexcliPluginSkill.isTargetedByRulesyncSkill(withTargets(["*"]))).toBe(true);
    expect(CodexcliPluginSkill.isTargetedByRulesyncSkill(withTargets(["codexcli-plugin"]))).toBe(
      true,
    );
    expect(CodexcliPluginSkill.isTargetedByRulesyncSkill(withTargets(["codexcli"]))).toBe(false);
  });
});
