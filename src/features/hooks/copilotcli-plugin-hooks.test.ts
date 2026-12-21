import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
import { setupTestDirectory } from "../../test-utils/test-directories.js";
import { writeFileContent } from "../../utils/file.js";
import { CopilotcliPluginHooks } from "./copilotcli-plugin-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

const buildRulesyncHooks = (config: Record<string, unknown>) =>
  new RulesyncHooks({
    outputRoot: ".",
    relativeDirPath: ".rulesync",
    relativeFilePath: "hooks.json",
    fileContent: JSON.stringify({ version: 1, ...config }),
  });

describe("CopilotcliPluginHooks", () => {
  it("writes com.github.copilot/hooks/hooks.json with commands as authored", async () => {
    const hooks = await CopilotcliPluginHooks.fromRulesyncHooks({
      outputRoot: ".",
      rulesyncHooks: buildRulesyncHooks({
        hooks: {
          preToolUse: [{ matcher: "bash", command: '"$COPILOT_PLUGIN_ROOT"/scripts/check.sh' }],
        },
      }),
    });

    expect(hooks).toBeInstanceOf(CopilotcliPluginHooks);
    expect(hooks.getRelativeDirPath()).toBe(join("com.github.copilot", "hooks"));
    expect(hooks.getRelativeFilePath()).toBe("hooks.json");
    expect(JSON.parse(hooks.getFileContent())).toEqual({
      version: 1,
      hooks: {
        preToolUse: [
          expect.objectContaining({
            type: "command",
            matcher: "bash",
            command: '"$COPILOT_PLUGIN_ROOT"/scripts/check.sh',
          }),
        ],
      },
    });

    const imported = hooks.toRulesyncHooks().getJson();
    expect(imported.hooks.preToolUse).toEqual([
      expect.objectContaining({ command: '"$COPILOT_PLUGIN_ROOT"/scripts/check.sh' }),
    ]);
  });

  it("ignores disableAllHooks with a warning and patches no settings file", async () => {
    const logger = createMockLogger();
    const hooks = await CopilotcliPluginHooks.fromRulesyncHooks({
      outputRoot: ".",
      rulesyncHooks: buildRulesyncHooks({
        hooks: { sessionStart: [{ command: "echo hi" }] },
        copilotcli: { disableAllHooks: true },
      }),
      logger,
    });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "copilotcli.disableAllHooks is not written into the copilotcli-plugin bundle",
      ),
    );
    expect(await CopilotcliPluginHooks.getAuxiliaryFiles({ toolHooks: hooks })).toEqual([]);
    expect(CopilotcliPluginHooks.getExtraSharedWritePaths()).toEqual([]);
  });

  it("prints the disableAllHooks warning once per run", async () => {
    const logger = createMockLogger();
    const rulesyncHooks = buildRulesyncHooks({
      hooks: {},
      copilotcli: { disableAllHooks: false },
    });

    await CopilotcliPluginHooks.fromRulesyncHooks({ outputRoot: ".", rulesyncHooks, logger });
    await CopilotcliPluginHooks.fromRulesyncHooks({ outputRoot: ".", rulesyncHooks, logger });

    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("does not import disableAllHooks from the repository settings file", async () => {
    const { testDir, cleanup } = await setupTestDirectory();
    try {
      await writeFileContent(
        join(testDir, ".github", "copilot", "settings.json"),
        JSON.stringify({ disableAllHooks: true }),
      );
      await writeFileContent(
        join(testDir, "com.github.copilot", "hooks", "hooks.json"),
        JSON.stringify({
          version: 1,
          hooks: { sessionStart: [{ type: "command", command: "echo hi" }] },
        }),
      );

      const hooks = await CopilotcliPluginHooks.fromFile({ outputRoot: testDir, validate: false });
      const imported = hooks.toRulesyncHooks().getJson();

      expect(imported.copilotcli).toBeUndefined();
      expect(imported.hooks.sessionStart).toEqual([
        expect.objectContaining({ command: "echo hi" }),
      ]);
    } finally {
      await cleanup();
    }
  });
});
