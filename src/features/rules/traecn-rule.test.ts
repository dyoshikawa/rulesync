import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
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

  describe("with files on disk", () => {
    let testDir: string;
    let cleanup: () => Promise<void>;

    beforeEach(async () => {
      ({ testDir, cleanup } = await setupTestDirectory());
      vi.spyOn(process, "cwd").mockReturnValue(testDir);
    });

    afterEach(async () => {
      await cleanup();
      vi.restoreAllMocks();
    });

    it("should import a global rule from ~/.trae-cn/user_rules/ as a TraecnRule", async () => {
      await writeFileContent(
        join(testDir, ".trae-cn", "user_rules", "sub", "rule-1.md"),
        "---\nalwaysApply: false\nglobs: *.py\n---\nPython rule",
      );
      const rule = await TraecnRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join(".trae-cn", "user_rules"),
        relativeFilePath: join("sub", "rule-1.md"),
        global: true,
      });
      expect(rule).toBeInstanceOf(TraecnRule);
      expect(rule.getFilePath()).toBe(join(testDir, ".trae-cn", "user_rules", "sub", "rule-1.md"));
      const rulesyncRule = rule.toRulesyncRule();
      expect(rulesyncRule.getFrontmatter()).toMatchObject({ targets: ["*"], globs: ["*.py"] });
      expect(rulesyncRule.getBody()).toBe("Python rule");
    });

    it("should import a nested project rule with targets: [traecn]", async () => {
      await writeFileContent(
        join(testDir, "packages", "api", ".trae", "rules", "api.md"),
        "---\nalwaysApply: true\n---\nBody\n",
      );
      const rule = await TraecnRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: join("packages", "api", ".trae", "rules"),
        relativeFilePath: "api.md",
      });
      expect(rule).toBeInstanceOf(TraecnRule);
      expect(rule.toRulesyncRule().getFrontmatter()).toMatchObject({
        targets: ["traecn"],
        agentsmd: { subprojectPath: "packages/api" },
      });
    });

    it("should build TraecnRule deletion placeholders and never delete global rules", () => {
      const globalRule = TraecnRule.forDeletion({
        outputRoot: testDir,
        relativeDirPath: join(".trae-cn", "user_rules"),
        relativeFilePath: "rule-1700000000000.md",
        global: true,
      });
      expect(globalRule).toBeInstanceOf(TraecnRule);
      expect(globalRule.isDeletable()).toBe(false);
      const projectRule = TraecnRule.forDeletion({
        outputRoot: testDir,
        relativeDirPath: join(".trae", "rules"),
        relativeFilePath: "a.md",
      });
      expect(projectRule).toBeInstanceOf(TraecnRule);
      expect(projectRule.isDeletable()).toBe(true);
    });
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
