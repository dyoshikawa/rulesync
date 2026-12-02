import { join } from "node:path";

import {
  GAJAECODE_GLOBAL_EXTENSIONS_DIR_PATH,
  GAJAECODE_HOOKS_FILE_NAME,
} from "../../constants/gajaecode-paths.js";
import { CANONICAL_TO_GAJAECODE_EVENT_NAMES, GAJAECODE_HOOK_EVENTS } from "../../types/hooks.js";
import { readFileContent } from "../../utils/file.js";
import { GAJAECODE_EXTENSION_DIALECT, generatePiExtensionCode } from "./pi-extension-generator.js";
import type { RulesyncHooks } from "./rulesync-hooks.js";
import {
  ToolHooks,
  type ToolHooksForDeletionParams,
  type ToolHooksFromFileParams,
  type ToolHooksFromRulesyncHooksParams,
  type ToolHooksSettablePaths,
} from "./tool-hooks.js";

/**
 * Gajae-Code (`gjc`) hooks are TypeScript extension modules subscribing to
 * lifecycle events with `pi.on(...)`, like oh-my-pi's. rulesync bridges
 * canonical hooks by generating a rulesync-owned extension in Gajae-Code's
 * user extension directory, `~/.gjc/agent/extensions/rulesync-hooks.ts`.
 *
 * Only the global scope is supported: an ordinary Gajae-Code session never
 * loads a repository `.gjc/extensions/` or `.gjc/hooks/` module. The native
 * `~/.gjc/agent/hooks/{pre,post}/` directories are not used either, because
 * Gajae-Code scopes a module's tool events to the tool named by its file name
 * (only a file literally named `*` sees every tool), while one extension can
 * subscribe to every event with the full extension API.
 *
 * @see https://github.com/Yeachan-Heo/gajae-code/blob/main/docs/hooks.md
 * @see https://github.com/Yeachan-Heo/gajae-code/blob/main/packages/coding-agent/src/extensibility/extensions/loader.ts
 * @see https://github.com/Yeachan-Heo/gajae-code/blob/main/packages/coding-agent/src/extensibility/hooks/loader.ts
 */
export class GajaecodeHooks extends ToolHooks {
  static getSettablePaths(_options?: { global?: boolean }): ToolHooksSettablePaths {
    return {
      relativeDirPath: GAJAECODE_GLOBAL_EXTENSIONS_DIR_PATH,
      relativeFilePath: GAJAECODE_HOOKS_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolHooksFromFileParams): Promise<GajaecodeHooks> {
    const paths = GajaecodeHooks.getSettablePaths({ global });
    const fileContent = await readFileContent(
      join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
    );
    return new GajaecodeHooks({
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
  }: ToolHooksFromRulesyncHooksParams & { global?: boolean }): GajaecodeHooks {
    const fileContent = generatePiExtensionCode({
      config: rulesyncHooks.getJson(),
      supportedEvents: GAJAECODE_HOOK_EVENTS,
      eventMap: CANONICAL_TO_GAJAECODE_EVENT_NAMES,
      dialect: GAJAECODE_EXTENSION_DIALECT,
    });
    const paths = GajaecodeHooks.getSettablePaths({ global });
    return new GajaecodeHooks({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
    });
  }

  toRulesyncHooks(): RulesyncHooks {
    throw new Error(
      "Not implemented because Gajae-Code hooks are generated as a TypeScript extension file.",
    );
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolHooksForDeletionParams): GajaecodeHooks {
    return new GajaecodeHooks({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
    });
  }
}
