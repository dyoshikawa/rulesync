import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { CodexcliPluginHooks } from "./codexcli-plugin-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

const buildRulesyncHooks = (config: Record<string, unknown>) =>
  new RulesyncHooks({
    outputRoot: ".",
    relativeDirPath: ".rulesync",
    relativeFilePath: "hooks.json",
    fileContent: JSON.stringify({ version: 1, ...config }),
  });

describe("CodexcliPluginHooks", () => {
  it("writes hooks/hooks.json in the Codex shape with commands as authored", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const hooks = await CodexcliPluginHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({
          hooks: {
            sessionStart: [{ command: "python3 ${PLUGIN_ROOT}/hooks/session_start.py" }],
          },
          codexcli: {
            hooks: { preToolUse: [{ matcher: "Bash", command: "./check.sh" }] },
          },
        }),
      });

      expect(hooks).toBeInstanceOf(CodexcliPluginHooks);
      expect(hooks.getRelativeDirPath()).toBe("hooks");
      expect(hooks.getRelativeFilePath()).toBe("hooks.json");
      expect(JSON.parse(hooks.getFileContent())).toEqual({
        hooks: {
          SessionStart: [
            {
              hooks: [
                { type: "command", command: "python3 ${PLUGIN_ROOT}/hooks/session_start.py" },
              ],
            },
          ],
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./check.sh" }] }],
        },
      });
    } finally {
      await cleanup();
    }
  });

  it("names the plugin target when it explains an mcp_tool additionalContextLimit clamp", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      const logger = createMockLogger();
      await CodexcliPluginHooks.fromRulesyncHooks({
        outputRoot: testDir,
        rulesyncHooks: buildRulesyncHooks({
          hooks: {
            sessionStart: [
              { type: "mcp_tool", server: "memory", tool: "big", additionalContextLimit: 10001 },
            ],
          },
        }),
        logger,
      });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0]?.[0]).toContain(
        'range Codex CLI plugin accepts on "mcp_tool" hooks, so Codex CLI plugin warns',
      );
    } finally {
      await cleanup();
    }
  });

  it("writes no Codex config.toml and shares no file with the codexcli target", async () => {
    expect(CodexcliPluginHooks.getExtraSharedWritePaths()).toEqual([]);
    expect(await CodexcliPluginHooks.getAuxiliaryFiles()).toEqual([]);
    expect(CodexcliPluginHooks.supportsPreserveUnowned()).toBe(false);
  });

  it("imports hooks/hooks.json only, ignoring a .codex/config.toml", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      await writeFileContent(
        join(testDir, "hooks", "hooks.json"),
        JSON.stringify({
          hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] },
        }),
      );
      await writeFileContent(
        join(testDir, ".codex", "config.toml"),
        '[[hooks.SessionStart]]\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = "echo inline"\n',
      );

      const hooks = await CodexcliPluginHooks.fromFile({ outputRoot: testDir });
      const imported = hooks.toRulesyncHooks().getJson();

      expect(imported.hooks.stop).toEqual([expect.objectContaining({ command: "echo done" })]);
      expect(imported.hooks.sessionStart).toBeUndefined();
    } finally {
      await cleanup();
    }
  });
});
