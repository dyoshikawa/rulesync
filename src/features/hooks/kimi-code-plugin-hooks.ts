import { join } from "node:path";

import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import { readFileContent } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import {
  buildKimiCodePluginManifestContent,
  KIMI_CODE_PLUGIN_MANIFEST_PATHS,
  KIMI_CODE_PLUGIN_PRIMARY_MANIFEST_PATH,
  mergeKimiCodePluginManifestKey,
  resolveKimiCodePluginManifestPath,
} from "../shared/kimi-code-plugin-manifest.js";
import { parseSharedConfig } from "../shared/shared-config-gateway.js";
import { canonicalToKimiCodeHooks, kimiCodeHooksToCanonical } from "./kimi-code-hooks.js";
import type { RulesyncHooks } from "./rulesync-hooks.js";
import { buildImportedHooksConfig } from "./tool-hooks-converter.js";
import {
  ToolHooks,
  type ToolHooksFromFileParams,
  type ToolHooksFromRulesyncHooksParams,
  type ToolHooksSettablePaths,
} from "./tool-hooks.js";

/**
 * Hooks of a Kimi Code plugin, declared inline as the `hooks` list of the
 * plugin manifest (`kimi.plugin.json`, or `.kimi-plugin/plugin.json` when only
 * that one exists). Each entry has the same fields as a `[[hooks]]` rule of
 * Kimi's `config.toml` (`event`, `matcher`, `command`, `timeout`), so the
 * `kimi-code` conversion and the `kimi-code.hooks` override are reused.
 *
 * Kimi runs a plugin hook with the plugin root as its working directory, so
 * commands are written verbatim (a `./` path names a file shipped in the
 * plugin) instead of being wrapped to run from the source project, as the
 * `kimi-code` target does. Rulesync owns only the `hooks` key; the rest of
 * the manifest is the plugin author's, so the file is merged in place and
 * never deleted.
 *
 * @see https://moonshotai.github.io/kimi-code/en/customization/plugins.html#hooks-in-plugins
 */
export class KimiCodePluginHooks extends ToolHooks {
  static override getSettablePaths(): ToolHooksSettablePaths {
    return { ...KIMI_CODE_PLUGIN_PRIMARY_MANIFEST_PATH };
  }

  /** The manifest under both names Kimi reads it from. */
  static getExtraSharedWritePaths(): SharedWritePath[] {
    return [...KIMI_CODE_PLUGIN_MANIFEST_PATHS];
  }

  override isDeletable(): boolean {
    return false;
  }

  override shouldMergeExistingFileContent(): boolean {
    return true;
  }

  /**
   * Never create a manifest only to hold nothing. Matched here rather than via
   * the shared-path list, which compares paths from the working directory and
   * so misses a manifest under an `--output-roots` plugin directory.
   */
  override shouldSkipCreationWhenPayloadEmpty(): boolean {
    return true;
  }

  /**
   * The manifest is the plugin author's: even when Rulesync takes its last key
   * out of it, the file is left in place.
   */
  override shouldRemoveWhenLeftEmpty(): boolean {
    return false;
  }

  override setFileContent(fileContent: string): void {
    this.fileContent = mergeKimiCodePluginManifestKey({
      existingContent: fileContent,
      generatedContent: this.fileContent,
      key: "hooks",
      feature: "hooks",
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  static override async fromFile({
    outputRoot = process.cwd(),
    validate = true,
  }: ToolHooksFromFileParams): Promise<KimiCodePluginHooks> {
    const manifestPath = await resolveKimiCodePluginManifestPath(outputRoot);
    // A plugin without a manifest has nothing to import; reading the missing
    // file fails with ENOENT, which the processor treats as "no file".
    const fileContent = await readFileContent(
      join(outputRoot, manifestPath.relativeDirPath, manifestPath.relativeFilePath),
    );
    return new KimiCodePluginHooks({
      outputRoot,
      relativeDirPath: manifestPath.relativeDirPath,
      relativeFilePath: manifestPath.relativeFilePath,
      fileContent,
      validate,
    });
  }

  static async fromRulesyncHooks({
    outputRoot = process.cwd(),
    rulesyncHooks,
    logger,
  }: ToolHooksFromRulesyncHooksParams): Promise<KimiCodePluginHooks> {
    const config = rulesyncHooks.getJson();
    const manifestPath = await resolveKimiCodePluginManifestPath(outputRoot);
    const hooks = canonicalToKimiCodeHooks({
      config,
      toolOverrideHooks: config["kimi-code"]?.hooks,
      trustedDirectory: undefined,
      logger,
    });
    return new KimiCodePluginHooks({
      outputRoot,
      relativeDirPath: manifestPath.relativeDirPath,
      relativeFilePath: manifestPath.relativeFilePath,
      fileContent: buildKimiCodePluginManifestContent({
        outputRoot,
        manifestPath,
        key: "hooks",
        value: hooks,
        logger,
      }),
    });
  }

  toRulesyncHooks({ logger }: { logger?: Logger } = {}): RulesyncHooks {
    const manifest = parseSharedConfig({
      format: "json",
      fileContent: this.getFileContent(),
      filePath: join(this.getRelativeDirPath(), this.getRelativeFilePath()),
      invalidRootPolicy: "error",
    });
    return this.toRulesyncHooksDefault({
      fileContent: JSON.stringify(
        buildImportedHooksConfig({
          logger,
          hooks: kimiCodeHooksToCanonical(manifest.hooks),
          overrideKey: "kimi-code",
        }),
        null,
        2,
      ),
    });
  }
}
