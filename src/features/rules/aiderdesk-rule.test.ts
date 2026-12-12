import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { AiderdeskRule } from "./aiderdesk-rule.js";
import { RulesyncRule } from "./rulesync-rule.js";

describe("AiderdeskRule", () => {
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

  const makeRule = ({
    relativeFilePath = "style.md",
    targets = ["*"],
    root = false,
  }: { relativeFilePath?: string; targets?: string[]; root?: boolean } = {}) =>
    new RulesyncRule({
      outputRoot: testDir,
      relativeDirPath: ".rulesync/rules",
      relativeFilePath,
      frontmatter: { root, targets, globs: ["src/**"], description: "Style" } as never,
      body: "Use tabs.",
    });

  it("should resolve only the .aider-desk/rules non-root directory in a project", () => {
    const paths = AiderdeskRule.getSettablePaths();
    expect(paths.nonRoot.relativeDirPath).toBe(join(".aider-desk", "rules"));
    expect("root" in paths).toBe(false);
  });

  it("should put the global root rule beside the non-root rules", () => {
    expect(AiderdeskRule.getSettablePaths({ global: true })).toEqual({
      root: { relativeDirPath: join(".aider-desk", "rules"), relativeFilePath: "AGENTS.md" },
      nonRoot: { relativeDirPath: join(".aider-desk", "rules") },
    });
  });

  it("should write the global root rule as ~/.aider-desk/rules/AGENTS.md", () => {
    const rule = AiderdeskRule.fromRulesyncRule({
      outputRoot: testDir,
      rulesyncRule: makeRule({ relativeFilePath: "overview.md", root: true }),
      global: true,
    });

    expect(rule.getRelativeDirPath()).toBe(join(".aider-desk", "rules"));
    expect(rule.getRelativeFilePath()).toBe("AGENTS.md");
    expect(rule.getFileContent()).toBe("Use tabs.");
    expect(rule.isRoot()).toBe(true);
  });

  it("should write global non-root rules under their own names", () => {
    const rule = AiderdeskRule.fromRulesyncRule({
      outputRoot: testDir,
      rulesyncRule: makeRule(),
      global: true,
    });
    expect(rule.getRelativeFilePath()).toBe("style.md");
    expect(rule.isRoot()).toBe(false);
  });

  it("should import the global AGENTS.md as the root rule", async () => {
    await writeFileContent(join(testDir, ".aider-desk", "rules", "AGENTS.md"), "# Root\n");

    const rule = await AiderdeskRule.fromFile({
      outputRoot: testDir,
      relativeFilePath: "AGENTS.md",
      global: true,
    });
    const rulesyncRule = rule.toRulesyncRule();

    expect(rule.isRoot()).toBe(true);
    expect(rulesyncRule.getRelativeFilePath()).toBe("overview.md");
    expect(rulesyncRule.getFrontmatter().root).toBe(true);
    expect(rulesyncRule.getBody()).toBe("# Root");
  });

  it("should import a project AGENTS.md in the rules directory as a non-root rule", async () => {
    await writeFileContent(join(testDir, ".aider-desk", "rules", "AGENTS.md"), "Notes\n");

    const rule = await AiderdeskRule.fromFile({
      outputRoot: testDir,
      relativeFilePath: "AGENTS.md",
    });
    expect(rule.isRoot()).toBe(false);
  });

  it("should write a non-root rule as plain Markdown without frontmatter", () => {
    const rule = AiderdeskRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule: makeRule() });

    expect(rule.getRelativeDirPath()).toBe(join(".aider-desk", "rules"));
    expect(rule.getRelativeFilePath()).toBe("style.md");
    expect(rule.getFileContent()).toBe("Use tabs.");
    expect(rule.isRoot()).toBe(false);
  });

  it("should import a rule file as an always-loaded non-root rule", async () => {
    await writeFileContent(join(testDir, ".aider-desk", "rules", "style.md"), "Use tabs.\n");

    const rule = await AiderdeskRule.fromFile({
      outputRoot: testDir,
      relativeFilePath: "style.md",
    });
    const rulesyncRule = rule.toRulesyncRule();

    expect(rulesyncRule.getRelativeFilePath()).toBe("style.md");
    expect(rulesyncRule.getFrontmatter()).toMatchObject({
      root: false,
      targets: ["*"],
      globs: ["**/*"],
    });
    expect(rulesyncRule.getBody()).toBe("Use tabs.");
  });

  it("should build a non-root instance for deletion", () => {
    const rule = AiderdeskRule.forDeletion({
      outputRoot: testDir,
      relativeDirPath: join(".aider-desk", "rules"),
      relativeFilePath: "style.md",
    });
    expect(rule.isRoot()).toBe(false);
    expect(rule.isDeletable()).toBe(true);
  });

  it("should skip targeted rules in a subdirectory with a warning", () => {
    const flat = makeRule();
    const nested = makeRule({ relativeFilePath: join("frontend", "react.md") });
    const nestedOther = makeRule({ relativeFilePath: join("x", "y.md"), targets: ["cursor"] });
    const root = makeRule({ relativeFilePath: join("a", "overview.md"), root: true });

    const { rules, warnings } = AiderdeskRule.alignRulesyncRules([flat, nested, nestedOther, root]);

    expect(rules).toEqual([flat, nestedOther, root]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(join("frontend", "react.md"));
  });

  it("should only target rules that list aiderdesk or the wildcard", () => {
    expect(AiderdeskRule.isTargetedByRulesyncRule(makeRule({ targets: ["*"] }))).toBe(true);
    expect(AiderdeskRule.isTargetedByRulesyncRule(makeRule({ targets: ["aiderdesk"] }))).toBe(true);
    expect(AiderdeskRule.isTargetedByRulesyncRule(makeRule({ targets: ["cursor"] }))).toBe(false);
  });
});
