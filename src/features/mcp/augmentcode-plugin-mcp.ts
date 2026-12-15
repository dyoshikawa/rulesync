import { isMcpServers } from "../../types/mcp.js";
import { toAugmentcodeMcpServers } from "./augmentcode-mcp.js";
import { ClaudecodeMcp } from "./claudecode-mcp.js";
import type {
  ToolMcpForDeletionParams,
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
} from "./tool-mcp.js";

/**
 * MCP servers bundled in an Auggie plugin (`.mcp.json` at the plugin root,
 * Claude-style `mcpServers`).
 *
 * The file shape is Claude Code's, but Auggie's loader reads a stdio server's
 * `command` as one string and, from 1.3.0 on, launches it directly, so the
 * servers go through the same conversion as `.augment/settings.json`
 * (`toAugmentcodeMcpServers`): an array `command` is split into `command` and
 * `args`, and a command line or combined argument that 1.3.0 cannot start is
 * warned about.
 *
 * @see https://docs.augmentcode.com/cli/plugins
 * @see https://docs.augmentcode.com/cli/integrations
 */
export class AugmentcodePluginMcp extends ClaudecodeMcp {
  protected static override readonly splitsArrayCommand = false;

  static override async fromRulesyncMcp(
    params: ToolMcpFromRulesyncMcpParams,
  ): Promise<AugmentcodePluginMcp> {
    const base = await super.fromRulesyncMcp(params);
    const json = base.getJson();
    const mcpServers = isMcpServers(json.mcpServers)
      ? toAugmentcodeMcpServers({
          mcpServers: json.mcpServers,
          logger: params.logger,
          toolName: "AugmentCode plugin",
        })
      : json.mcpServers;
    return new AugmentcodePluginMcp({
      outputRoot: params.outputRoot ?? process.cwd(),
      relativeDirPath: base.getRelativeDirPath(),
      relativeFilePath: base.getRelativeFilePath(),
      fileContent: JSON.stringify({ ...json, mcpServers }, null, 2),
      validate: params.validate ?? true,
      global: params.global ?? false,
    });
  }

  static override async fromFile(params: ToolMcpFromFileParams): Promise<AugmentcodePluginMcp> {
    const base = await super.fromFile(params);
    return new AugmentcodePluginMcp({
      outputRoot: params.outputRoot ?? process.cwd(),
      relativeDirPath: base.getRelativeDirPath(),
      relativeFilePath: base.getRelativeFilePath(),
      fileContent: base.getFileContent(),
      validate: params.validate ?? true,
      global: params.global ?? false,
    });
  }

  static override forDeletion(params: ToolMcpForDeletionParams): AugmentcodePluginMcp {
    return new AugmentcodePluginMcp({
      outputRoot: params.outputRoot ?? process.cwd(),
      relativeDirPath: params.relativeDirPath,
      relativeFilePath: params.relativeFilePath,
      fileContent: "{}",
      validate: false,
      global: params.global ?? false,
    });
  }
}
