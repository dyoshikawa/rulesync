import { GITLABDUO_PLUGIN_MCP_FILE_NAME } from "../../constants/plugin-paths.js";
import { type AgentPluginsMcpDialect, AgentPluginsToolMcp } from "./agent-plugins-mcp.js";
import type { ToolMcpSettablePaths } from "./tool-mcp.js";

/**
 * MCP servers inside a GitLab Duo CLI plugin (`<plugin>/mcp.json`), in the
 * Agent Plugins 1.0 shape. Duo requires the Agent Plugins `$schema` verbatim,
 * accepts the `stdio`, `streamable-http` and `sse` transports as closed
 * objects, and expands `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` for stdio servers.
 * Duo prefers `mcp.json` over the legacy `.mcp.json` when a plugin has both,
 * so rulesync writes only the former.
 *
 * @see https://docs.gitlab.com/user/gitlab_duo_cli/customize/#create-a-plugin
 * @see https://gitlab.com/gitlab-org/editor-extensions/gitlab-lsp/-/blob/main/packages/core/duo_plugin_marketplace/src/node/plugin/mcp_formats/agent_plugins_format.ts
 */
export class GitlabduoPluginMcp extends AgentPluginsToolMcp {
  protected static override getDialect(): AgentPluginsMcpDialect {
    return { target: "gitlabduo-plugin", tool: "GitLab Duo CLI", supportsSse: true };
  }

  static override getSettablePaths(): ToolMcpSettablePaths {
    return { relativeDirPath: ".", relativeFilePath: GITLABDUO_PLUGIN_MCP_FILE_NAME };
  }
}
