import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { RovoRule } from "./rovo-rule.js";
import { RovodevRule } from "./rovodev-rule.js";
import { RulesyncRule } from "./rulesync-rule.js";

describe("RovoRule", () => {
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

  it("should use ~/.rovo/AGENTS.md as the user memory file, leaving rovodev on ~/.rovodev", () => {
    expect(RovoRule.getSettablePaths({ global: true })).toEqual({
      root: { relativeDirPath: ".rovo", relativeFilePath: "AGENTS.md" },
    });
    expect(RovodevRule.getSettablePaths({ global: true })).toEqual({
      root: { relativeDirPath: ".rovodev", relativeFilePath: "AGENTS.md" },
    });
  });

  it("should write the root rule into ~/.rovo/AGENTS.md as a RovoRule", () => {
    const rulesyncRule = new RulesyncRule({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: "overview.md",
      frontmatter: { root: true, targets: ["*"], description: "Overview", globs: ["**/*"] },
      body: "# Overview\n\nUse pnpm.",
    });

    const rule = RovoRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule, global: true });

    expect(rule).toBeInstanceOf(RovoRule);
    expect(rule.getRelativeDirPath()).toBe(".rovo");
    expect(rule.getRelativeFilePath()).toBe("AGENTS.md");
    expect(rule.getFileContent()).toBe("# Overview\n\nUse pnpm.");
  });

  it("should import ~/.rovo/AGENTS.md as the root rule", async () => {
    await writeFileContent(join(testDir, ".rovo", "AGENTS.md"), "# Memory\n\nPrefer zod.");

    const rule = await RovoRule.fromFile({
      outputRoot: testDir,
      relativeFilePath: "AGENTS.md",
      global: true,
    });

    expect(rule).toBeInstanceOf(RovoRule);
    expect(rule.getRelativeDirPath()).toBe(".rovo");
    const rulesyncRule = rule.toRulesyncRule();
    expect(rulesyncRule.getFrontmatter().root).toBe(true);
    expect(rulesyncRule.getBody()).toBe("# Memory\n\nPrefer zod.");
  });

  it("should not import Rovo Dev's ~/.rovodev/AGENTS.md as Rovo CLI memory", async () => {
    await writeFileContent(join(testDir, ".rovodev", "AGENTS.md"), "# Old memory");

    await expect(
      RovoRule.fromFile({
        outputRoot: testDir,
        relativeDirPath: ".rovodev",
        relativeFilePath: "AGENTS.md",
        global: true,
      }),
    ).rejects.toThrow(`Rovo CLI AGENTS.md must be at ${join(".rovo", "AGENTS.md")}`);
  });

  it("should build a RovoRule for deletion", () => {
    const rule = RovoRule.forDeletion({
      outputRoot: testDir,
      relativeDirPath: ".rovo",
      relativeFilePath: "AGENTS.md",
      global: true,
    });

    expect(rule).toBeInstanceOf(RovoRule);
    expect(rule.getRelativeDirPath()).toBe(".rovo");
  });

  it("should name Rovo CLI in its errors instead of Rovodev", () => {
    const rulesyncRule = new RulesyncRule({
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: "nested.md",
      frontmatter: { root: false, targets: ["rovo"] },
      body: "# Memory",
    });

    expect(() =>
      RovoRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule, global: true }),
    ).toThrow(/Rovo CLI non-root \(modular\) rules are only supported/);
    expect(
      RovoRule.getNonRootImportSkipWarning({
        relativeFilePath: "AGENTS.md",
        nonRootRelativeDirPath: ".rovo",
      }),
    ).toBe(
      `Skipping reserved Rovo CLI path under modular-rules (import): ${join(".rovo", "AGENTS.md")}`,
    );
  });
});
