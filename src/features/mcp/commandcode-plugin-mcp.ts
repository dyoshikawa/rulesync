import { COMMANDCODE_PLUGIN_MCP_FILE_NAME } from "../../constants/plugin-paths.js";
import { type AgentPluginsMcpDialect, AgentPluginsToolMcp } from "./agent-plugins-mcp.js";
import type { ToolMcpSettablePaths } from "./tool-mcp.js";

/**
 * MCP servers inside a Command Code Agent Plugins 1.0 bundle
 * (`<plugin>/mcp.json`). Command Code accepts the `stdio`, `streamable-http`
 * and `sse` transports there. A stdio `command` must be a bare program name or
 * a `./` path inside the plugin, and `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` expand
 * only in `args`, `env` values and `cwd`, so a `${PLUGIN_ROOT}/<path>` command
 * is rewritten to `./<path>`. Command Code accepts only Agent Plugins 1.0.0,
 * so the file always carries the 1.0.0 MCP `$schema`.
 *
 * @see https://commandcode.ai/docs/plugins
 */
export class CommandcodePluginMcp extends AgentPluginsToolMcp {
  protected static override getDialect(): AgentPluginsMcpDialect {
    return {
      target: "commandcode-plugin",
      tool: "Command Code",
      supportsSse: true,
      rewritesPluginRootCommand: true,
    };
  }

  static override getSettablePaths(): ToolMcpSettablePaths {
    return { relativeDirPath: ".", relativeFilePath: COMMANDCODE_PLUGIN_MCP_FILE_NAME };
  }
}
