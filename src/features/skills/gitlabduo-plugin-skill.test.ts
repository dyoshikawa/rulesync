import { describe, expect, it } from "vite-plus/test";

import { GitlabduoPluginSkill } from "./gitlabduo-plugin-skill.js";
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

describe("GitlabduoPluginSkill", () => {
  it("writes into skills/ at the plugin root with no import-only fallback root", () => {
    expect(GitlabduoPluginSkill.getSettablePaths()).toEqual({ relativeDirPath: "skills" });

    const skill = GitlabduoPluginSkill.fromRulesyncSkill({
      outputRoot: ".",
      rulesyncSkill: buildRulesyncSkill("review"),
    });

    expect(skill.getRelativeDirPath()).toBe("skills");
    expect(skill.getFrontmatter()).toEqual({ name: "review", description: "A skill" });
    expect(skill.toRulesyncSkill().getFrontmatter()).toMatchObject({
      name: "review",
      description: "A skill",
      targets: ["*"],
    });
  });

  it("is targeted by the wildcard and gitlabduo-plugin, not by gitlabduo", () => {
    const withTargets = (targets: string[]) => buildRulesyncSkill("a", { targets });
    expect(GitlabduoPluginSkill.isTargetedByRulesyncSkill(withTargets(["*"]))).toBe(true);
    expect(GitlabduoPluginSkill.isTargetedByRulesyncSkill(withTargets(["gitlabduo-plugin"]))).toBe(
      true,
    );
    expect(GitlabduoPluginSkill.isTargetedByRulesyncSkill(withTargets(["gitlabduo"]))).toBe(false);
  });
});
