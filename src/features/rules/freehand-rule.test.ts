import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { FreehandRule } from "./freehand-rule.js";
import { RulesProcessor } from "./rules-processor.js";
import { RulesyncRule } from "./rulesync-rule.js";

describe("FreehandRule", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;
  const originalFreehandHome = process.env.FREEHAND_HOME;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory({ home: true }));
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
    if (originalFreehandHome === undefined) delete process.env.FREEHAND_HOME;
    else process.env.FREEHAND_HOME = originalFreehandHome;
  });

  it("should write ~/.freehand/AGENTS.md as the only rule file", () => {
    const paths = FreehandRule.getSettablePaths({ global: true });
    expect(paths.root).toEqual({ relativeDirPath: ".freehand", relativeFilePath: "AGENTS.md" });
    expect(paths.nonRoot).toBeUndefined();
  });

  it("should write AGENTS.md at the root of FREEHAND_HOME when it is set", () => {
    process.env.FREEHAND_HOME = join(testDir, "custom-freehand");
    expect(FreehandRule.getSettablePaths({ global: true }).root).toEqual({
      relativeDirPath: ".",
      relativeFilePath: "AGENTS.md",
    });
  });

  it("should be a global-only rules target", () => {
    expect(RulesProcessor.getToolTargets({ global: true })).toContain("freehand");
    expect(RulesProcessor.getToolTargets()).not.toContain("freehand");
  });

  it("should convert a rulesync rule into the user AGENTS.md", () => {
    const rulesyncRule = new RulesyncRule({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: "overview.md",
      frontmatter: { root: true, targets: ["*"] },
      body: "# Personal rules",
    });

    const rule = FreehandRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule, global: true });

    expect(rule).toBeInstanceOf(FreehandRule);
    expect(rule.getRelativeDirPath()).toBe(".freehand");
    expect(rule.getRelativeFilePath()).toBe("AGENTS.md");
    expect(rule.getFileContent()).toBe("# Personal rules");
  });

  it("should read ~/.freehand/AGENTS.md back as the root rule", async () => {
    await writeFileContent(join(testDir, ".freehand", "AGENTS.md"), "# Personal rules");

    const rule = await FreehandRule.fromFile({
      outputRoot: testDir,
      relativeFilePath: "AGENTS.md",
      global: true,
    });

    expect(rule.isRoot()).toBe(true);
    expect(rule.toRulesyncRule().getBody()).toBe("# Personal rules");
  });
});
