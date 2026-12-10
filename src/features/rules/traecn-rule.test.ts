import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { RulesyncRule } from "./rulesync-rule.js";
import { TraeRule } from "./trae-rule.js";
import { TraecnRule } from "./traecn-rule.js";

describe("TraecnRule", () => {
  const makeRule = (targets: Array<"trae" | "traecn">) =>
    new RulesyncRule({
      outputRoot: "unused",
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: "overview.md",
      frontmatter: { root: true, targets },
      body: "Use the CN profile.",
    });

  it("should keep Trae's project rules directory and move user rules to ~/.trae-cn/user_rules/", () => {
    expect(TraecnRule.getSettablePaths()).toEqual(TraeRule.getSettablePaths());
    expect(TraecnRule.getSettablePaths({ global: true }).nonRoot.relativeDirPath).toBe(
      join(".trae-cn", "user_rules"),
    );
    expect(TraeRule.getSettablePaths({ global: true }).nonRoot.relativeDirPath).toBe(
      join(".trae", "user_rules"),
    );
  });

  it("should emit a global rule under ~/.trae-cn/user_rules/ and keep the project path shared", () => {
    const rulesyncRule = makeRule(["traecn"]);
    const globalRule = TraecnRule.fromRulesyncRule({
      outputRoot: "unused",
      rulesyncRule,
      global: true,
    });
    const projectRule = TraecnRule.fromRulesyncRule({
      outputRoot: "unused",
      rulesyncRule,
      global: false,
    });
    const traeProjectRule = TraeRule.fromRulesyncRule({
      outputRoot: "unused",
      rulesyncRule,
      global: false,
    });

    expect(globalRule).toBeInstanceOf(TraecnRule);
    expect(globalRule.getRelativeDirPath()).toBe(join(".trae-cn", "user_rules"));
    expect(globalRule.getRelativeFilePath()).toBe("overview.md");
    expect(globalRule.getFileContent()).toContain("Use the CN profile.");
    expect(projectRule.getRelativeDirPath()).toBe(traeProjectRule.getRelativeDirPath());
  });

  it("should be targeted by traecn, not by trae", () => {
    const traecnRule = makeRule(["traecn"]);
    const traeRule = makeRule(["trae"]);

    expect(TraecnRule.isTargetedByRulesyncRule(traecnRule)).toBe(true);
    expect(TraeRule.isTargetedByRulesyncRule(traecnRule)).toBe(false);
    expect(TraecnRule.isTargetedByRulesyncRule(traeRule)).toBe(false);
    expect(TraeRule.isTargetedByRulesyncRule(traeRule)).toBe(true);
  });
});
