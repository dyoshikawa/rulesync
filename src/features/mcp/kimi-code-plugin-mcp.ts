import { join, posix } from "node:path";

import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import type { ValidationResult } from "../../types/ai-file.js";
import { isMcpServers, type McpServers } from "../../types/mcp.js";
import { readFileContent } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { isRecord } from "../../utils/type-guards.js";
import {
  buildKimiCodePluginManifestContent,
  KIMI_CODE_PLUGIN_MANIFEST_PATHS,
  KIMI_CODE_PLUGIN_PRIMARY_MANIFEST_PATH,
  mergeKimiCodePluginManifestKey,
  resolveKimiCodePluginManifestPath,
} from "../shared/kimi-code-plugin-manifest.js";
import { fromKimiCodeServers, toKimiCodeServers } from "./kimi-code-mcp.js";
import { parseMcpJsonOrThrow } from "./mcp-json-config.js";
import type { RulesyncMcp } from "./rulesync-mcp.js";
import {
  ToolMcp,
  type ToolMcpForDeletionParams,
  type ToolMcpFromFileParams,
  type ToolMcpFromRulesyncMcpParams,
  type ToolMcpSettablePaths,
} from "./tool-mcp.js";

/**
 * Kimi Code ignores a plugin stdio server whose `cwd` does not start with `./`
 * (a path inside the plugin root), so say so instead of writing a server that
 * never starts. The server is still written: the value may be what the author
 * wants for another tool, and Kimi reports it in `/plugins info`.
 *
 * @see https://moonshotai.github.io/kimi-code/en/customization/plugins.html#mcp-servers-in-plugins
 */
function warnAboutPluginCwd({
  servers,
  logger,
}: {
  servers: Record<string, Record<string, unknown>>;
  logger?: Logger;
}): void {
  for (const [name, server] of Object.entries(servers)) {
    if (
      typeof server.cwd === "string" &&
      (!server.cwd.startsWith("./") || posix.normalize(server.cwd).startsWith(".."))
    ) {
      warnWithFallback(
        logger,
        `Kimi Code plugin MCP: Kimi ignores "${name}" because its cwd "${server.cwd}" is not a "./" path inside the plugin root.`,
      );
    }
  }
}

/**
 * MCP servers of a Kimi Code plugin, declared inline under `mcpServers` in the
 * plugin manifest (`kimi.plugin.json`, or `.kimi-plugin/plugin.json` when only
 * that one exists). Servers use the same schema as `.kimi-code/mcp.json`.
 * Rulesync owns only the `mcpServers` key; the rest of the manifest is the
 * plugin author's, so the file is merged in place and never deleted.
 *
 * @see https://moonshotai.github.io/kimi-code/en/customization/plugins.html#mcp-servers-in-plugins
 */
export class KimiCodePluginMcp extends ToolMcp {
  static override getSettablePaths(): ToolMcpSettablePaths {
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
      key: "mcpServers",
      feature: "mcp",
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  override validate(): ValidationResult {
    return { success: true, error: null };
  }

  static override async fromFile({
    outputRoot = process.cwd(),
    validate = true,
  }: ToolMcpFromFileParams): Promise<KimiCodePluginMcp> {
    const manifestPath = await resolveKimiCodePluginManifestPath(outputRoot);
    const filePath = join(outputRoot, manifestPath.relativeDirPath, manifestPath.relativeFilePath);
    // A plugin without a manifest has nothing to import; reading the missing
    // file fails with ENOENT, which the processor treats as "no file".
    const fileContent = await readFileContent(filePath);
    const json = parseMcpJsonOrThrow({
      fileContent,
      relativePath: filePath,
      label: "Kimi Code plugin",
    });
    const mcpServers = isRecord(json) && isRecord(json.mcpServers) ? json.mcpServers : {};
    return new KimiCodePluginMcp({
      outputRoot,
      relativeDirPath: manifestPath.relativeDirPath,
      relativeFilePath: manifestPath.relativeFilePath,
      fileContent: JSON.stringify({ mcpServers }, null, 2),
      validate,
    });
  }

  static override async fromRulesyncMcp({
    outputRoot = process.cwd(),
    rulesyncMcp,
    validate = true,
    logger,
  }: ToolMcpFromRulesyncMcpParams): Promise<KimiCodePluginMcp> {
    const manifestPath = await resolveKimiCodePluginManifestPath(outputRoot);
    const mcpServers = toKimiCodeServers({ servers: rulesyncMcp.getMcpServers(), logger });
    warnAboutPluginCwd({ servers: mcpServers, logger });
    return new KimiCodePluginMcp({
      outputRoot,
      relativeDirPath: manifestPath.relativeDirPath,
      relativeFilePath: manifestPath.relativeFilePath,
      fileContent: buildKimiCodePluginManifestContent({
        outputRoot,
        manifestPath,
        key: "mcpServers",
        value: mcpServers,
        logger,
      }),
      validate,
    });
  }

  toRulesyncMcp(): RulesyncMcp {
    const json = JSON.parse(blankBom(this.getFileContent() || "{}")) as Record<string, unknown>;
    const servers: McpServers = isMcpServers(json.mcpServers) ? json.mcpServers : {};
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify({ mcpServers: fromKimiCodeServers({ servers }) }, null, 2),
    });
  }

  static override forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolMcpForDeletionParams): KimiCodePluginMcp {
    return new KimiCodePluginMcp({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
    });
  }
}
