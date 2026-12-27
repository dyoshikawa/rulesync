import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { KimchiRule } from "./kimchi-rule.js";
import { RulesyncRule } from "./rulesync-rule.js";

const GLOBAL_DIR = join(".config", "kimchi", "harness");

describe("KimchiRule", () => {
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

  it("should use the project AGENTS.md and the harness AGENTS.md", () => {
    expect(KimchiRule.getSettablePaths()).toEqual({
      root: { relativeDirPath: ".", relativeFilePath: "AGENTS.md" },
    });
    expect(KimchiRule.getSettablePaths({ global: true })).toEqual({
      root: { relativeDirPath: GLOBAL_DIR, relativeFilePath: "AGENTS.md" },
    });
  });

  it.each([
    { global: false, dir: "." },
    { global: true, dir: GLOBAL_DIR },
  ])("should write and read the root file (global: $global)", async ({ global, dir }) => {
    const rulesyncRule = new RulesyncRule({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: "overview.md",
      frontmatter: { root: true, targets: ["*"] },
      body: "# Rules",
    });
    const rule = KimchiRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule, global });
    expect(rule.getRelativeDirPath()).toBe(dir);
    expect(rule.getFileContent()).toBe("# Rules");

    await writeFileContent(join(testDir, dir, "AGENTS.md"), "# Read back");
    const read = await KimchiRule.fromFile({
      outputRoot: testDir,
      relativeFilePath: "AGENTS.md",
      global,
    });
    expect(read.isRoot()).toBe(true);
    expect(read.toRulesyncRule().getBody()).toBe("# Read back");
  });
});
