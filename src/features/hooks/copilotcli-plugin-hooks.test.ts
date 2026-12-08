import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { createMockLogger } from "../../test-utils/mock-logger.js";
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
      expect.stringContaining("Ignoring copilotcli.disableAllHooks"),
    );
    expect(await CopilotcliPluginHooks.getAuxiliaryFiles({ toolHooks: hooks })).toEqual([]);
    expect(CopilotcliPluginHooks.getExtraSharedWritePaths()).toEqual([]);
  });
});
