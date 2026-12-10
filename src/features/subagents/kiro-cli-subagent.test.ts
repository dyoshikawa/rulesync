import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { KiroCliSubagent } from "./kiro-cli-subagent.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";

function buildRulesyncSubagent(kiro?: Record<string, unknown>): RulesyncSubagent {
  return new RulesyncSubagent({
    outputRoot: ".",
    relativeDirPath: ".rulesync/subagents",
    relativeFilePath: "planner.md",
    frontmatter: {
      targets: ["kiro-cli"],
      name: "planner",
      description: "Plans",
      ...(kiro && { kiro }),
    },
    body: "Plan.",
  });
}

describe("KiroCliSubagent", () => {
  let testDir: string;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ testDir, cleanup } = await setupTestDirectory());
  });

  afterEach(async () => {
    await cleanup();
  });

  it("should import with the kiro-cli target and derive an omitted name", async () => {
    await writeFileContent(
      join(testDir, ".kiro", "agents", "planner.json"),
      JSON.stringify({
        description: "Plans tasks",
        prompt: "Break down tasks into steps.",
      }),
    );

    const subagent = await KiroCliSubagent.fromFile({
      outputRoot: testDir,
      relativeFilePath: "planner.json",
    });
    const rulesyncSubagent = subagent.toRulesyncSubagent();

    expect(subagent).toBeInstanceOf(KiroCliSubagent);
    expect(rulesyncSubagent.getFrontmatter()).toMatchObject({
      targets: ["kiro-cli"],
      name: "planner",
      description: "Plans tasks",
    });
  });

  it("warns when the kiro section sets CLI 2.x permission fields without a permissions block", () => {
    const logger = createMockLogger();
    KiroCliSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: ".kiro/agents",
      rulesyncSubagent: buildRulesyncSubagent({ allowedTools: ["read"], toolsSettings: {} }),
      logger,
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("sets allowedTools and toolsSettings without a 'permissions' block"),
    );
  });

  it("does not warn when the kiro section also has a permissions block, or no V2 fields", () => {
    const logger = createMockLogger();
    const subagent = KiroCliSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: ".kiro/agents",
      rulesyncSubagent: buildRulesyncSubagent({
        allowedTools: ["read"],
        permissions: { rules: [{ capability: "fs_read", effect: "allow" }] },
      }),
      logger,
    });
    KiroCliSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: ".kiro/agents",
      rulesyncSubagent: buildRulesyncSubagent(),
      logger,
    });
    expect(logger.warn).not.toHaveBeenCalled();
    expect(JSON.parse(subagent.getFileContent()).permissions).toEqual({
      rules: [{ capability: "fs_read", effect: "allow" }],
    });
  });

  it("warns when the kiro permissions block has no rules next to CLI 2.x fields", () => {
    const logger = createMockLogger();
    KiroCliSubagent.fromRulesyncSubagent({
      outputRoot: testDir,
      relativeDirPath: ".kiro/agents",
      rulesyncSubagent: buildRulesyncSubagent({ toolsSettings: {}, permissions: { rules: [] } }),
      logger,
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("its 'kiro.permissions' block has no rules"),
    );
  });
});
