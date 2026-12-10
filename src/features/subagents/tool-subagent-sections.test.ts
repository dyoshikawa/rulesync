import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { parseFrontmatter } from "../../utils/frontmatter.js";
import { ClineSubagent } from "./cline-subagent.js";
import { CopilotSubagent } from "./copilot-subagent.js";
import { CursorSubagent } from "./cursor-subagent.js";
import { KiloSubagent } from "./kilo-subagent.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";

describe.each([
  { target: "cline", adapter: ClineSubagent },
  { target: "copilot", adapter: CopilotSubagent },
  { target: "cursor", adapter: CursorSubagent },
  { target: "kilo", adapter: KiloSubagent },
])("$target subagent sections", ({ target, adapter }) => {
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

  const convert = (section: unknown) => {
    const logger = createMockLogger();
    const rulesyncSubagent = new RulesyncSubagent({
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "reviewer.md",
      frontmatter: {
        targets: ["*"],
        name: "reviewer",
        description: "Reviews code",
        [target]: section,
      },
      body: "Review the changes.",
    });
    const result = adapter.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      rulesyncSubagent,
      logger,
    });
    return { logger, ...parseFrontmatter(result.getFileContent()) };
  };

  it.each(["fast", ["fast"], [], 42, true].map((section) => ({ section })))(
    "ignores a non-mapping section $section and reports the source and target",
    ({ section }) => {
      const { logger, frontmatter, body } = convert(section);
      expect(frontmatter).toMatchObject({ name: "reviewer", description: "Reviews code" });
      expect(Object.keys(frontmatter).some((key) => /^\d+$/.test(key))).toBe(false);
      expect(body.trim()).toBe("Review the changes.");
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        `Subagent reviewer.md has a "${target}" section that is not a mapping; ignoring it for ${target}.`,
      );
    },
  );

  it.each([undefined, null, {}])("accepts an empty section %j without warning", (section) => {
    expect(convert(section).logger.warn).not.toHaveBeenCalled();
  });

  it("preserves mapping overrides and unknown tool fields", () => {
    const { logger, frontmatter } = convert({ name: "tool-reviewer", custom: "kept" });
    expect(frontmatter.custom).toBe("kept");
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
