import { ANTIGRAVITY_PLUGIN_HOOKS_FILE_NAME } from "../../constants/plugin-paths.js";
import { AntigravityIdeHooks } from "./antigravity-hooks.js";
import type { ToolHooksSettablePaths } from "./tool-hooks.js";

/**
 * Appended to the "not supported" warning for a skipped `beforeSubmitPrompt`.
 *
 * Antigravity runs a prompt-submit hook (`UserPromptSubmit`) only from the
 * portable `hooks.json` of an Agent Plugins 1.1.0 plugin (App 2.39.0+, CLI
 * 1.6.1+); the native `hooks.json` this target writes has no such event. The
 * format is chosen per plugin from the `$schema` in `plugin.json`, so a plugin
 * is native or portable as a whole, and Rulesync writes only the native one.
 *
 * @see https://antigravity.google/docs/build-plugins#portable-hooks-hooksjson-110
 * @see https://antigravity.google/docs/hooks
 * @see https://github.com/google-antigravity/antigravity-cli/releases/tag/1.6.1
 */
export const ANTIGRAVITY_PLUGIN_PORTABLE_HOOKS_NOTE =
  "Antigravity runs a prompt-submit hook (UserPromptSubmit) only from the portable hooks.json of an Agent Plugins 1.1.0 plugin (App 2.39.0+, CLI 1.6.1+), a plugin-wide format Rulesync does not write; antigravity-plugin writes the native hooks.json, which has no such event.";

export class AntigravityPluginHooks extends AntigravityIdeHooks {
  /** A plugin's hooks.json is its own, so only the block generate reads is filled. */
  protected static override getImportOverrideKeys(): readonly ["antigravity-ide"] {
    return ["antigravity-ide"];
  }

  static override getSettablePaths(): ToolHooksSettablePaths {
    return {
      relativeDirPath: ".",
      relativeFilePath: ANTIGRAVITY_PLUGIN_HOOKS_FILE_NAME,
    };
  }
}
