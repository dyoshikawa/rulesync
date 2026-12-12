import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { FxRule } from "./fx-rule.js";
import { RulesProcessor } from "./rules-processor.js";
import { RulesyncRule } from "./rulesync-rule.js";

describe("FxRule", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory({ home: true }));
    vi.spyOn(process, "cwd").mockReturnValue(testDir);
  });

  afterEach(async () => {
    await cleanup();
    vi.restoreAllMocks();
  });

  it("should write ~/.fx/AGENTS.md as the only rule file", () => {
    const paths = FxRule.getSettablePaths({ global: true });
    expect(paths.root).toEqual({ relativeDirPath: ".fx", relativeFilePath: "AGENTS.md" });
    expect(paths.nonRoot).toBeUndefined();
  });

  it("should be a global-only rules target", () => {
    expect(RulesProcessor.getToolTargets({ global: true })).toContain("fx");
    expect(RulesProcessor.getToolTargets()).not.toContain("fx");
  });

  it("should convert a rulesync rule into the user AGENTS.md", () => {
    const rulesyncRule = new RulesyncRule({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: "overview.md",
      frontmatter: { root: true, targets: ["*"] },
      body: "# Personal rules",
    });

    const rule = FxRule.fromRulesyncRule({ outputRoot: testDir, rulesyncRule, global: true });

    expect(rule).toBeInstanceOf(FxRule);
    expect(rule.getRelativeDirPath()).toBe(".fx");
    expect(rule.getRelativeFilePath()).toBe("AGENTS.md");
    expect(rule.getFileContent()).toBe("# Personal rules");
  });

  it("should read ~/.fx/AGENTS.md back as the root rule", async () => {
    await writeFileContent(join(testDir, ".fx", "AGENTS.md"), "# Personal rules");

    const rule = await FxRule.fromFile({
      outputRoot: testDir,
      relativeFilePath: "AGENTS.md",
      global: true,
    });

    expect(rule.isRoot()).toBe(true);
    expect(rule.toRulesyncRule().getBody()).toBe("# Personal rules");
  });
});
