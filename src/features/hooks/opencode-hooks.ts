import { join } from "node:path";

import {
  OPENCODE_HOOKS_FILE_NAME,
  OPENCODE_LAYOUT,
  type OpencodeLayout,
} from "../../constants/opencode-paths.js";
import {
  CANONICAL_TO_OPENCODE_EVENT_NAMES,
  CANONICAL_TO_OPENCODE_V2_EVENT_NAMES,
  OPENCODE_HOOK_EVENTS,
  OPENCODE_V2_HOOK_EVENTS,
} from "../../types/hooks.js";
import { readFileContent } from "../../utils/file.js";
import {
  generateOpencodeStylePluginCode,
  warnIgnoredFailClosed,
  warnUnquotedWindowsPaths,
} from "./opencode-style-generator.js";
import { generateOpencodeV2PluginCode } from "./opencode-v2-plugin-generator.js";
import type { RulesyncHooks } from "./rulesync-hooks.js";
import {
  ToolHooks,
  type ToolHooksForDeletionParams,
  type ToolHooksFromFileParams,
  type ToolHooksFromRulesyncHooksParams,
  type ToolHooksSettablePaths,
} from "./tool-hooks.js";

export class OpencodeHooks extends ToolHooks {
  /** Directory layout; OpenCode forks (MiMo Code) override it. */
  protected static readonly layout: OpencodeLayout = OPENCODE_LAYOUT;

  static getSettablePaths(options?: { global?: boolean }): ToolHooksSettablePaths {
    return {
      relativeDirPath: join(options?.global ? this.layout.globalDir : this.layout.dir, "plugins"),
      relativeFilePath: OPENCODE_HOOKS_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolHooksFromFileParams): Promise<OpencodeHooks> {
    const paths = this.getSettablePaths({ global });
    const fileContent = await readFileContent(
      join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
    );
    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
    });
  }

  static fromRulesyncHooks({
    outputRoot = process.cwd(),
    rulesyncHooks,
    validate = true,
    global = false,
    logger,
  }: ToolHooksFromRulesyncHooksParams & { global?: boolean }): OpencodeHooks {
    const config = rulesyncHooks.getJson();
    const warningParams = {
      config,
      supportedEvents:
        this.layout.configVersion === "v2" ? OPENCODE_V2_HOOK_EVENTS : OPENCODE_HOOK_EVENTS,
      toolConfigKey: this.layout.toolTarget,
      logger,
    };
    warnIgnoredFailClosed(warningParams);
    warnUnquotedWindowsPaths(warningParams);
    // OpenCode 2.x only runs `{ id, setup }` plugins, while OpenCode 1.x and
    // its forks keep the V1 `RulesyncHooksPlugin` module.
    const fileContent =
      this.layout.configVersion === "v2"
        ? generateOpencodeV2PluginCode({
            config,
            supportedEvents: OPENCODE_V2_HOOK_EVENTS,
            toolConfigKey: this.layout.toolTarget,
            eventMap: CANONICAL_TO_OPENCODE_V2_EVENT_NAMES,
            logger,
          })
        : generateOpencodeStylePluginCode(
            config,
            OPENCODE_HOOK_EVENTS,
            this.layout.toolTarget,
            CANONICAL_TO_OPENCODE_EVENT_NAMES,
            "named",
            logger,
          );
    const paths = this.getSettablePaths({ global });
    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
    });
  }

  toRulesyncHooks(): RulesyncHooks {
    throw new Error("Not implemented because OpenCode hooks are generated as a plugin file.");
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolHooksForDeletionParams): OpencodeHooks {
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
    });
  }
}
