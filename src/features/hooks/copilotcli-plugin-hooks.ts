import { join } from "node:path";

import {
  COPILOTCLI_PLUGIN_EXTENSION_DIR,
  COPILOTCLI_PLUGIN_HOOKS_DIR_NAME,
  COPILOTCLI_PLUGIN_HOOKS_FILE_NAME,
} from "../../constants/plugin-paths.js";
import type { Logger } from "../../utils/logger.js";
import { warnOnceWithFallback } from "../../utils/logger.js";
import { CopilotcliHooks } from "./copilotcli-hooks.js";
import type { ToolHooksFromRulesyncHooksParams, ToolHooksSettablePaths } from "./tool-hooks.js";

/**
 * Hooks inside a Copilot CLI Agent Plugins 1.0 bundle
 * (`<plugin>/com.github.copilot/hooks/hooks.json`), in the same
 * `{ version: 1, hooks }` format as `.github/hooks/*.json`, read from the
 * shared hooks and the `copilotcli` override block.
 *
 * Copilot CLI gives plugin hooks the plugin's installation directory in the
 * `PLUGIN_ROOT` / `COPILOT_PLUGIN_ROOT` / `CLAUDE_PLUGIN_ROOT` environment
 * variables and expands `${COPILOT_PLUGIN_ROOT}` in a hook's `cwd`, `env` and
 * executable path, so commands are written as authored; a script shipped in
 * the plugin is referenced through one of those variables.
 *
 * The `copilotcli.disableAllHooks` switch lives in the user's or repository's
 * settings file, which a plugin cannot carry, so it is not written here.
 *
 * @see https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference
 * @see https://github.com/github/copilot-cli/blob/main/changelog.md
 */
export class CopilotcliPluginHooks extends CopilotcliHooks {
  protected static override supportsSettingsFile(): boolean {
    return false;
  }

  static override getSettablePaths(): ToolHooksSettablePaths {
    return {
      relativeDirPath: join(COPILOTCLI_PLUGIN_EXTENSION_DIR, COPILOTCLI_PLUGIN_HOOKS_DIR_NAME),
      relativeFilePath: COPILOTCLI_PLUGIN_HOOKS_FILE_NAME,
    };
  }

  static override async fromRulesyncHooks(
    params: ToolHooksFromRulesyncHooksParams & { global?: boolean; logger?: Logger },
  ): Promise<CopilotcliHooks> {
    if (typeof params.rulesyncHooks.getJson().copilotcli?.disableAllHooks === "boolean") {
      // Without `copilotcli` among the targets the override has no effect at
      // all, while with it the plain target still patches the settings file;
      // the message stays true either way and is printed once per run.
      warnOnceWithFallback(
        params.logger,
        "copilotcli.disableAllHooks is not written into the copilotcli-plugin bundle: the " +
          "switch lives in a Copilot CLI settings file, which a plugin cannot carry. The " +
          "copilotcli target, when enabled, still applies it to that settings file.",
      );
    }
    return super.fromRulesyncHooks(params);
  }
}
