import { COPILOTCLI_PLUGIN_MCP_FILE_NAME } from "../../constants/plugin-paths.js";
import { resolveCopilotcliPluginMcpSchemaUrl } from "../shared/copilotcli-plugin-manifest.js";
import { type AgentPluginsMcpDialect, AgentPluginsToolMcp } from "./agent-plugins-mcp.js";
import type { ToolMcpSettablePaths } from "./tool-mcp.js";

/**
 * MCP servers inside a Copilot CLI Agent Plugins 1.0 bundle
 * (`<plugin>/mcp.json`). Copilot CLI accepts the `stdio`, `streamable-http`
 * and `sse` transports there, provides `PLUGIN_ROOT` / `PLUGIN_DATA` to stdio
 * servers and expands `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` in their `args`,
 * `env` values and `cwd`. The `$schema` follows the Agent Plugins version of
 * the plugin's `plugin.json`, because Copilot CLI disables MCP for a plugin
 * whose two files name different versions.
 *
 * @see https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference
 */
export class CopilotcliPluginMcp extends AgentPluginsToolMcp {
  protected static override getDialect(): AgentPluginsMcpDialect {
    return { target: "copilotcli-plugin", tool: "Copilot CLI", supportsSse: true };
  }

  protected static override async resolveSchemaUrl({
    outputRoot,
  }: {
    outputRoot: string;
  }): Promise<string> {
    return resolveCopilotcliPluginMcpSchemaUrl(outputRoot);
  }

  static override getSettablePaths(): ToolMcpSettablePaths {
    return { relativeDirPath: ".", relativeFilePath: COPILOTCLI_PLUGIN_MCP_FILE_NAME };
  }
}
