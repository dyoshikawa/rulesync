import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RULESYNC_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { HooksProcessor } from "./hooks-processor.js";
import { KimchiHooks } from "./kimchi-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

describe("KimchiHooks", () => {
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

  const generate = async (config: Record<string, unknown>) => {
    const logger = createMockLogger();
    const hooks = await KimchiHooks.fromRulesyncHooks({
      outputRoot: testDir,
      rulesyncHooks: new RulesyncHooks({
        outputRoot: testDir,
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: "hooks.json",
        fileContent: JSON.stringify({ version: 1, ...config }),
        validate: false,
      }),
      logger,
    });
    return {
      parsed: JSON.parse(hooks.getFileContent()),
      warnings: logger.warn.mock.calls.map(([message]) => String(message)).join("\n"),
    };
  };

  it("should be a project-only hooks target", () => {
    expect(KimchiHooks.getSettablePaths()).toEqual({
      relativeDirPath: ".kimchi",
      relativeFilePath: "hooks.json",
    });
    expect(HooksProcessor.getToolTargets()).toContain("kimchi");
    expect(HooksProcessor.getToolTargets({ global: true })).not.toContain("kimchi");
  });

  it("should write command hooks in Kimchi's shape", async () => {
    const { parsed } = await generate({
      hooks: {
        preToolUse: [{ command: "./guard.sh", matcher: "Bash", timeout: 10, async: false }],
        stopFailure: [{ command: "failed.sh" }],
        // Kimchi's TaskCompleted fires on every turn, so this one is left out.
        taskCompleted: [{ command: "done.sh" }],
      },
      kimchi: { hooks: { TurnStart: [{ command: "turn.sh" }] } },
    });
    expect(parsed).toEqual({
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: "./guard.sh", timeout: 10, async: false }],
          },
        ],
        StopFail: [{ hooks: [{ type: "command", command: "failed.sh" }] }],
        TurnStart: [{ hooks: [{ type: "command", command: "turn.sh" }] }],
      },
    });
  });

  it("should translate the tool names Kimchi spells differently", async () => {
    const { parsed, warnings } = await generate({
      hooks: { preToolUse: [{ command: "g.sh", matcher: "Glob|WebFetch|WebSearch|Task|Edit" }] },
    });
    expect(parsed.hooks.PreToolUse[0].matcher).toBe("Find|Web_fetch|Web_search|Agent|Edit");
    expect(warnings).toBe("");
  });

  it("should say that an MCP tool matcher does not match in Kimchi", async () => {
    const { warnings } = await generate({
      hooks: { preToolUse: [{ command: "g.sh", matcher: "mcp__github__.*" }] },
    });
    expect(warnings).toContain("mcp__github__.*");

    const gateway = await generate({
      hooks: {},
      kimchi: { hooks: { preToolUse: [{ command: "g.sh", matcher: "mcp" }] } },
    });
    expect(gateway.parsed.hooks.PreToolUse[0].matcher).toBe("mcp");
    expect(gateway.warnings).toBe("");
  });

  it("should warn about what never fires or fails quietly in Kimchi", async () => {
    const clear = await generate({
      hooks: { sessionStart: [{ command: "s.sh", matcher: "startup|clear" }] },
    });
    expect(clear.parsed.hooks.SessionStart[0].matcher).toBe("startup|clear");
    expect(clear.warnings).toContain('"clear"');

    const variable = await generate({
      hooks: { preToolUse: [{ command: "$CLAUDE_PROJECT_DIR/guard.sh" }] },
    });
    expect(variable.warnings).toContain("CLAUDE_PROJECT_DIR");
  });

  it("should keep disableAllHooks and import hooks back", async () => {
    await writeFileContent(
      join(testDir, ".kimchi", "hooks.json"),
      JSON.stringify({
        disableAllHooks: true,
        hooks: {
          PreToolUse: [{ matcher: "find|bash", hooks: [{ type: "command", command: "g.sh" }] }],
        },
      }),
    );
    const { parsed } = await generate({ hooks: { stop: [{ command: "stop.sh" }] } });
    expect(parsed.disableAllHooks).toBe(true);
    expect(Object.keys(parsed.hooks)).toEqual(["Stop"]);

    const imported = (await KimchiHooks.fromFile({ outputRoot: testDir })).toRulesyncHooks();
    expect(JSON.parse(imported.getFileContent()).hooks).toEqual({
      preToolUse: [{ type: "command", command: "g.sh", matcher: "Glob|Bash" }],
    });
  });
});
