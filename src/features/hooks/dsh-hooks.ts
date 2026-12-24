import { join } from "node:path";

import {
  DSH_CORDIS_PATCH_FILE_NAME,
  DSH_HOOKS_FILE_NAME,
  DSH_PLUGINS_DIR_PATH,
} from "../../constants/dsh-paths.js";
import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import type { RemovalOutcome, ValidationResult } from "../../types/ai-file.js";
import { writeRefusalReason } from "../../types/feature-processor.js";
import { DSH_HOOK_EVENTS, DSH_MATCHER_HOOK_EVENTS } from "../../types/hooks.js";
import { ToolFile } from "../../types/tool-file.js";
import { getDshCordisPatchWritePaths, getDshRelativeDirPath } from "../../utils/dsh.js";
import { readFileContent, readFileContentOrNull } from "../../utils/file.js";
import {
  hasDshHooksRow,
  parseCordisPatchList,
  withDshHooksRow,
} from "../shared/dsh-cordis-patch.js";
import { generateDshPluginCode } from "./dsh-plugin-generator.js";
import { warnIgnoredFailClosed } from "./opencode-style-generator.js";
import type { RulesyncHooks } from "./rulesync-hooks.js";
import {
  ToolHooks,
  type ToolHooksForDeletionParams,
  type ToolHooksFromFileParams,
  type ToolHooksFromRulesyncHooksParams,
  type ToolHooksParams,
  type ToolHooksSettablePaths,
} from "./tool-hooks.js";

const DSH_GLOBAL_ONLY_MESSAGE =
  "DeepSeek Harness hooks are global-only; use --global to sync the plugin in ~/.dsh/plugins";

/**
 * The home `cordis.patch.yml` as the hooks feature writes it: the user's file
 * with, or without, the one row that mounts the generated plugin. The rest of
 * the file belongs to the user and to the mcp feature.
 */
class DshHooksPatchFile extends ToolFile {
  static async load({ outputRoot }: { outputRoot: string }): Promise<{
    file: (fileContent: string) => DshHooksPatchFile;
    existingContent: string;
  }> {
    const paths = {
      relativeDirPath: getDshRelativeDirPath({ global: true }),
      relativeFilePath: DSH_CORDIS_PATCH_FILE_NAME,
    };
    return {
      file: (fileContent) =>
        new DshHooksPatchFile({ outputRoot, ...paths, fileContent, global: true }),
      existingContent:
        (await readFileContentOrNull(
          join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
        )) ?? "",
    };
  }

  /**
   * The row is this feature's alone, so another writer's claim on the file (the
   * mcp feature's in the same run) does not make the row any less an orphan.
   */
  override removesOnlyOwnPart(): boolean {
    return true;
  }

  override keepsContentOnRemoval(): boolean {
    return true;
  }

  override composeContentAfterRemoval({
    existingContent,
  }: {
    existingContent: string;
  }): RemovalOutcome {
    return hasDshHooksRow(existingContent)
      ? {
          action: "rewrite",
          content: withDshHooksRow({ fileContent: existingContent, mounted: false }),
        }
      : { action: "keep" };
  }

  validate(): ValidationResult {
    try {
      parseCordisPatchList(this.fileContent);
      return { success: true, error: null };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error : new Error(String(error)) };
    }
  }
}

/**
 * DeepSeek Harness (`dsh`) hooks.
 *
 * dsh has no hooks file: a native hook is a Cordis plugin listening on typed
 * events. Rulesync generates one, `$DSH_HOME/plugins/rulesync-hooks.mjs`, and
 * mounts it with a row in the home patch layer `$DSH_HOME/cordis.patch.yml`,
 * which applies to every profile. Global only: a project has no patch layer dsh
 * reads. dsh's own Claude Code and Codex hook bridges are experimental packages
 * outside the shipped profiles, so the plugin does not use them.
 *
 * Rulesync owns the plugin file and that row, and nothing else in the patch file.
 *
 * @see https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/docs/cookbook/extension-cookbook.md
 * @see https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/apps/cli/reference/README.md
 */
export class DshHooks extends ToolHooks {
  private readonly mounted: boolean;

  constructor({ mounted = false, ...params }: ToolHooksParams & { mounted?: boolean }) {
    super(params);
    this.mounted = mounted;
  }

  /** Whether the plugin runs any hook, and so has to be mounted. */
  isMounted(): boolean {
    return this.mounted;
  }

  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolHooksSettablePaths {
    return {
      relativeDirPath: getDshRelativeDirPath({ global, relativeDirPath: DSH_PLUGINS_DIR_PATH }),
      relativeFilePath: DSH_HOOKS_FILE_NAME,
    };
  }

  /** The patch file, written beside the plugin, under both spellings of the harness home. */
  static getExtraSharedWritePaths(): SharedWritePath[] {
    return getDshCordisPatchWritePaths();
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolHooksFromFileParams): Promise<DshHooks> {
    if (!global) throw new Error(DSH_GLOBAL_ONLY_MESSAGE);
    const paths = DshHooks.getSettablePaths({ global });
    const fileContent = await readFileContent(
      join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
    );
    return new DshHooks({ outputRoot, ...paths, fileContent, validate, global });
  }

  static fromRulesyncHooks({
    outputRoot = process.cwd(),
    rulesyncHooks,
    validate = true,
    global = false,
    logger,
  }: ToolHooksFromRulesyncHooksParams & { global?: boolean }): DshHooks {
    if (!global) throw new Error(DSH_GLOBAL_ONLY_MESSAGE);
    const config = rulesyncHooks.getJson();
    warnIgnoredFailClosed({
      config,
      supportedEvents: DSH_HOOK_EVENTS,
      toolConfigKey: "dsh",
      logger,
    });
    const { code, hasHandlers } = generateDshPluginCode({
      config,
      supportedEvents: DSH_HOOK_EVENTS,
      matcherEvents: DSH_MATCHER_HOOK_EVENTS,
      logger,
    });
    return new DshHooks({
      outputRoot,
      ...DshHooks.getSettablePaths({ global }),
      fileContent: code,
      validate,
      global,
      mounted: hasHandlers,
    });
  }

  /**
   * The patch file with the row that mounts the plugin, or without it when no
   * hook is left. Nothing is written when there is neither a hook nor a row.
   */
  static override async getAuxiliaryFiles({
    outputRoot = process.cwd(),
    toolHooks,
  }: {
    outputRoot?: string;
    toolHooks?: ToolHooks;
  } = {}): Promise<ToolFile[]> {
    if (!(toolHooks instanceof DshHooks)) return [];
    const { file, existingContent } = await DshHooksPatchFile.load({ outputRoot });
    const mounted = toolHooks.isMounted();
    // A plugin that is not written, because its path leads out of the harness
    // home through a link, is not mounted either; a row that is there stays.
    const refused = await writeRefusalReason({
      rootPath: toolHooks.getOutputRoot(),
      targetPath: toolHooks.getFilePath(),
    });
    if (mounted && refused !== null) {
      return hasDshHooksRow(existingContent) ? [file(existingContent)] : [];
    }
    if (!mounted && !hasDshHooksRow(existingContent)) return [];
    return [file(withDshHooksRow({ fileContent: existingContent, mounted }))];
  }

  /** The patch file, while it holds the row: the sweep takes the row out and leaves the rest. */
  static override async getDeletableAuxiliaryFiles({
    outputRoot = process.cwd(),
  }: {
    outputRoot?: string;
  }): Promise<ToolFile[]> {
    const { file, existingContent } = await DshHooksPatchFile.load({ outputRoot });
    return hasDshHooksRow(existingContent) ? [file(existingContent)] : [];
  }

  toRulesyncHooks(): RulesyncHooks {
    throw new Error(
      "Not implemented because DeepSeek Harness hooks are generated as a Cordis plugin.",
    );
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolHooksForDeletionParams): DshHooks {
    return new DshHooks({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
      global,
    });
  }
}
