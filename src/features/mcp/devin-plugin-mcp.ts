import { join } from "node:path";

import { DEVIN_PLUGIN_MCP_FILE_NAME } from "../../constants/plugin-paths.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { isRecord } from "../../utils/type-guards.js";
import { convertToDevinServers, DevinMcp } from "./devin-mcp.js";
import { parseMcpJsonOrThrow } from "./mcp-json-config.js";
import type {
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
  ToolMcpSettablePaths,
} from "./tool-mcp.js";

/**
 * MCP servers inside a Devin plugin bundle (`<plugin>/.mcp.json`, under
 * `mcpServers`). Servers keep the same shape as `.devin/mcp_config.json`, minus
 * the OAuth client secret, which Devin does not accept from a plugin.
 * Unlike the project file, there is no legacy `config.json` fallback and no
 * personal `*.local.json` overlay: the bundle is generated in full by
 * rulesync, so the file is written whole and may be deleted.
 *
 * @see https://docs.devin.ai/cli/extensibility/plugins/overview
 * @see https://docs.devin.ai/product-guides/plugin-mcp-setups
 */
export class DevinPluginMcp extends DevinMcp {
  static override getSettablePaths(): ToolMcpSettablePaths {
    return { relativeDirPath: ".", relativeFilePath: DEVIN_PLUGIN_MCP_FILE_NAME };
  }

  static override async fromFile({
    outputRoot = process.cwd(),
    validate = true,
  }: ToolMcpFromFileParams): Promise<DevinPluginMcp> {
    const paths = this.getSettablePaths();
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? '{"mcpServers":{}}';
    const json = parseMcpJsonOrThrow({
      fileContent,
      relativePath: filePath,
      label: "Devin plugin",
    });
    const mcpServers = isRecord(json) && isRecord(json.mcpServers) ? json.mcpServers : {};
    return new DevinPluginMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: JSON.stringify({ mcpServers }, null, 2),
      validate,
    });
  }

  static override async fromRulesyncMcp({
    outputRoot = process.cwd(),
    rulesyncMcp,
    validate = true,
    logger,
  }: ToolMcpFromRulesyncMcpParams): Promise<DevinPluginMcp> {
    const paths = this.getSettablePaths();
    return new DevinPluginMcp({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: JSON.stringify(
        { mcpServers: convertToDevinServers({ rulesyncMcp, plugin: true, logger }) },
        null,
        2,
      ),
      validate,
    });
  }
}
