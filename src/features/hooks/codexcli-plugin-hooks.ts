import {
  CODEXCLI_PLUGIN_HOOKS_DIR,
  CODEXCLI_PLUGIN_HOOKS_FILE_NAME,
} from "../../constants/plugin-paths.js";
import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import type { ToolFile } from "../../types/tool-file.js";
import type { Logger } from "../../utils/logger.js";
import {
  CODEXCLI_CONVERTER_CONFIG,
  CodexcliHooks,
  buildCodexStyleHooksFile,
} from "./codexcli-hooks.js";
import {
  ToolHooks,
  type ToolHooksFromFileParams,
  type ToolHooksFromRulesyncHooksParams,
  type ToolHooksSettablePaths,
} from "./tool-hooks.js";

/**
 * Hooks inside a Codex Agent Plugins 1.0 bundle (`<plugin>/hooks/hooks.json`),
 * in the same `{ hooks: { <Event>: [matcher groups] } }` format as
 * `.codex/hooks.json`, read from the shared hooks and the `codexcli` override
 * block.
 *
 * Codex reads the hooks of a root `plugin.json` only from the paths its
 * `extensions["com.openai"].hooks` declares, so the manifest Rulesync creates
 * points there (see `codexcli-plugin-manifest.ts`). Codex sets `PLUGIN_ROOT`
 * and `PLUGIN_DATA` for plugin hook commands, so commands are written as
 * authored; a script shipped in the plugin is referenced through
 * `${PLUGIN_ROOT}`.
 *
 * Unlike the `codexcli` target, nothing is written to `.codex/config.toml`:
 * a plugin cannot carry it, and no inline `[hooks]` table is read on import.
 *
 * @see https://developers.openai.com/plugins/build/plugins
 * @see https://github.com/openai/codex/blob/640a5d9e2442628656617620ff45059c2c2aacc2/codex-rs/core-plugins/src/loader.rs
 */
export class CodexcliPluginHooks extends CodexcliHooks {
  static override getSettablePaths(): ToolHooksSettablePaths {
    return {
      relativeDirPath: CODEXCLI_PLUGIN_HOOKS_DIR,
      relativeFilePath: CODEXCLI_PLUGIN_HOOKS_FILE_NAME,
    };
  }

  static override getExtraSharedWritePaths(): SharedWritePath[] {
    return [];
  }

  /**
   * The plugin bundle is generated in full by rulesync — nothing else writes
   * into it — so preserving there would buy nothing and cost the ability to
   * remove a hook.
   */
  static override supportsPreserveUnowned(): boolean {
    return false;
  }

  static override async fromRulesyncHooks({
    outputRoot = process.cwd(),
    rulesyncHooks,
    validate = true,
    logger,
  }: ToolHooksFromRulesyncHooksParams & {
    global?: boolean;
    logger?: Logger;
  }): Promise<CodexcliPluginHooks> {
    const paths = this.getSettablePaths();
    const { fileContent } = await buildCodexStyleHooksFile({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      rulesyncHooks,
      toolOverrideHooks: rulesyncHooks.getJson().codexcli?.hooks,
      converterConfig: CODEXCLI_CONVERTER_CONFIG,
      toolLabel: "Codex CLI plugin",
      toolName: "Codex",
      preserveUnowned: false,
      logger,
    });
    return new CodexcliPluginHooks({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
    });
  }

  /** Reads only `hooks/hooks.json`; a plugin has no `config.toml`. */
  static override async fromFile(params: ToolHooksFromFileParams): Promise<ToolHooks> {
    return ToolHooks.fromFile.call(this, params);
  }

  static override async getAuxiliaryFiles(): Promise<ToolFile[]> {
    return [];
  }
}
