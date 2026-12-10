import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { makiGlobalConfigDir } from "../../constants/maki-paths.js";
import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { MakiRule } from "./maki-rule.js";
import { RulesyncRule } from "./rulesync-rule.js";

describe("MakiRule", () => {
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

  it("should write the project-root AGENTS.md and the user AGENTS.md", () => {
    expect(MakiRule.getSettablePaths()).toEqual({
      root: { relativeDirPath: ".", relativeFilePath: "AGENTS.md" },
    });
    expect(MakiRule.getSettablePaths({ global: true })).toEqual({
      root: { relativeDirPath: makiGlobalConfigDir(), relativeFilePath: "AGENTS.md" },
    });
  });

  it("should resolve the user config directory per platform", () => {
    const platform = vi.spyOn(process, "platform", "get");
    platform.mockReturnValue("linux");
    expect(makiGlobalConfigDir()).toBe(join(".config", "maki"));
    platform.mockReturnValue("win32");
    expect(makiGlobalConfigDir()).toBe(join("AppData", "Roaming", "maki"));
  });

  it("should write a rule body as plain markdown", () => {
    const rule = MakiRule.fromRulesyncRule({
      outputRoot: testDir,
      global: true,
      rulesyncRule: new RulesyncRule({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "overview.md",
        frontmatter: { root: true, targets: ["maki"] },
        body: "# Project\n\nUse pnpm.",
      }),
    });
    expect(rule.getRelativeDirPath()).toBe(makiGlobalConfigDir());
    expect(rule.getRelativeFilePath()).toBe("AGENTS.md");
    expect(rule.getFileContent()).toBe("# Project\n\nUse pnpm.");
    expect(rule.isRoot()).toBe(true);
  });

  it("should import AGENTS.md as the root rule", async () => {
    await writeFileContent(join(testDir, "AGENTS.md"), "Be terse.");
    const rule = await MakiRule.fromFile({ outputRoot: testDir, relativeFilePath: "AGENTS.md" });
    const rulesyncRule = rule.toRulesyncRule();
    expect(rulesyncRule.getFrontmatter().root).toBe(true);
    expect(rulesyncRule.getBody()).toBe("Be terse.");
  });

  it("should only target maki or wildcard rules", () => {
    const make = (targets: string[]) =>
      new RulesyncRule({
        relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
        relativeFilePath: "a.md",
        frontmatter: { root: false, targets } as never,
        body: "x",
      });
    expect(MakiRule.isTargetedByRulesyncRule(make(["*"]))).toBe(true);
    expect(MakiRule.isTargetedByRulesyncRule(make(["maki"]))).toBe(true);
    expect(MakiRule.isTargetedByRulesyncRule(make(["cursor"]))).toBe(false);
  });
});
