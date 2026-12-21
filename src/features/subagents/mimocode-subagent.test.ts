import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { parseFrontmatter } from "../../utils/frontmatter.js";
import { MimocodeSubagent } from "./mimocode-subagent.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";

describe("MimocodeSubagent", () => {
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

  describe("permission order", () => {
    const build = (
      permission: Readonly<Record<string, unknown>>,
      tools?: Readonly<Record<string, boolean>>,
    ) => {
      const logger = createMockLogger();
      const subagent = MimocodeSubagent.fromRulesyncSubagent({
        outputRoot: testDir,
        rulesyncSubagent: new RulesyncSubagent({
          outputRoot: testDir,
          relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
          relativeFilePath: "reviewer.md",
          frontmatter: {
            targets: ["*"],
            name: "reviewer",
            description: "Reviews changes",
            mimocode: { permission, ...(tools !== undefined && { tools }) },
          },
          body: "You review changes.",
          validate: false,
        }),
        relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
        logger,
      });
      return { subagent, logger };
    };

    it("compares the key order of its permission and tools maps when checking for changes", () => {
      expect(build({ bash: "ask" }).subagent.getOrderedKeyPaths()).toEqual([
        ["permission"],
        ["tools"],
      ]);
    });

    // Like a tool-native override block in the config file, the agent's block
    // is written as authored: reordering it could also move a rule past one
    // the tool maps differently (a toggle, a renamed or single-action key).
    it("writes its permission and tools maps as authored, in their authored order", () => {
      const permission = {
        bash: { "rm *": "deny", "*": "allow" },
        read: { "**/.ssh/**": "deny" },
        "read*": "allow",
      };
      const tools = { task: false };
      const { subagent, logger } = build(permission, tools);
      const { frontmatter } = parseFrontmatter(subagent.getFileContent());

      expect(JSON.stringify(frontmatter.permission)).toBe(JSON.stringify(permission));
      expect(frontmatter.tools).toEqual(tools);
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  it("should resolve project and global settable paths under the mimocode dirs", () => {
    expect(MimocodeSubagent.getSettablePaths().relativeDirPath).toBe(join(".mimocode", "agents"));
    expect(MimocodeSubagent.getSettablePaths({ global: true }).relativeDirPath).toBe(
      join(".config", "mimocode", "agents"),
    );
  });

  it("should read the mimocode section and round-trip it on import", () => {
    const rulesyncSubagent = new RulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: "docs-writer.md",
      frontmatter: {
        targets: ["mimocode"],
        name: "docs-writer",
        description: "Writes documentation",
        mimocode: { model: "model-x" },
        opencode: { model: "ignored" },
      },
      body: "Document the APIs",
      validate: false,
    });

    const subagent = MimocodeSubagent.fromRulesyncSubagent({
      rulesyncSubagent,
      outputRoot: testDir,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
    }) as MimocodeSubagent;

    expect(subagent).toBeInstanceOf(MimocodeSubagent);
    expect(subagent.getFrontmatter()).toMatchObject({ model: "model-x", mode: "subagent" });
    expect(subagent.toRulesyncSubagent().getFrontmatter()).toMatchObject({
      mimocode: { model: "model-x", mode: "subagent" },
    });
  });
});
