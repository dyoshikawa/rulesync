import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { RulesyncRule } from "./rulesync-rule.js";
import { WorkbuddyAiRule } from "./workbuddy-ai-rule.js";
import { WorkbuddyRule } from "./workbuddy-rule.js";

describe("WorkbuddyRule", () => {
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

  it("should write CODEBUDDY.md under the Chinese and English profile directories", () => {
    expect(WorkbuddyRule.getSettablePaths({ global: true }).root).toEqual({
      relativeDirPath: ".workbuddy",
      relativeFilePath: "CODEBUDDY.md",
    });
    expect(WorkbuddyAiRule.getSettablePaths({ global: true }).root).toEqual({
      relativeDirPath: ".workbuddy-ai",
      relativeFilePath: "CODEBUDDY.md",
    });
  });

  it("should keep the two profiles from sharing a global path", () => {
    expect(WorkbuddyRule.getSettablePaths({ global: true }).root.relativeDirPath).not.toBe(
      WorkbuddyAiRule.getSettablePaths({ global: true }).root.relativeDirPath,
    );
  });

  it("should fold a rulesync rule into the profile CODEBUDDY.md", () => {
    const rulesyncRule = new RulesyncRule({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: "overview.md",
      frontmatter: { root: true, targets: ["workbuddy"] },
      body: "Use the project loader.",
    });

    const rule = WorkbuddyRule.fromRulesyncRule({
      outputRoot: testDir,
      rulesyncRule,
      global: true,
    });

    expect(rule.getRelativeDirPath()).toBe(".workbuddy");
    expect(rule.getRelativeFilePath()).toBe("CODEBUDDY.md");
    expect(rule.getFileContent()).toContain("Use the project loader.");
    expect(WorkbuddyRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(true);
    expect(WorkbuddyAiRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(false);
  });

  it("should fold the English profile into ~/.workbuddy-ai/CODEBUDDY.md only", () => {
    const rulesyncRule = new RulesyncRule({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: "overview.md",
      frontmatter: { root: true, targets: ["workbuddy-ai"] },
      body: "English profile.",
    });

    const rule = WorkbuddyAiRule.fromRulesyncRule({
      outputRoot: testDir,
      rulesyncRule,
      global: true,
    });

    expect(rule).toBeInstanceOf(WorkbuddyAiRule);
    expect(rule.getRelativeDirPath()).toBe(".workbuddy-ai");
    expect(rule.getRelativeFilePath()).toBe("CODEBUDDY.md");
    expect(WorkbuddyAiRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(true);
    expect(WorkbuddyRule.isTargetedByRulesyncRule(rulesyncRule)).toBe(false);
  });

  it("should read an existing global CODEBUDDY.md", async () => {
    const content = "# WorkBuddy\n\nStay in scope.";
    await writeFileContent(join(testDir, ".workbuddy-ai", "CODEBUDDY.md"), content);

    const rule = await WorkbuddyAiRule.fromFile({
      outputRoot: testDir,
      relativeFilePath: "CODEBUDDY.md",
      global: true,
    });

    expect(rule.getFileContent()).toBe(content);
    expect(rule.getRelativeDirPath()).toBe(".workbuddy-ai");
  });
});
