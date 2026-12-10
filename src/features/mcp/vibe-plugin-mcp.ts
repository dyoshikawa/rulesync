import { VIBE_PLUGIN_MCP_FILE_NAME } from "../../constants/plugin-paths.js";
import { AGENT_PLUGINS_MCP_SCHEMA_URL } from "../shared/agent-plugins-schemas.js";
import { type AgentPluginsMcpDialect, AgentPluginsToolMcp } from "./agent-plugins-mcp.js";
import type { ToolMcpSettablePaths } from "./tool-mcp.js";

/** The `$schema` Vibe requires verbatim on a plugin's `mcp.json`. */
export const VIBE_PLUGIN_MCP_SCHEMA_URL = AGENT_PLUGINS_MCP_SCHEMA_URL;

/**
 * MCP servers inside a Vibe plugin bundle (`<plugin>/mcp.json`), in the
 * Agent Plugins 1.0 shape. Vibe runs only stdio and streamable-http servers
 * from a plugin: it parses SSE and WebSocket servers but never starts them, so
 * such servers are skipped with a warning.
 *
 * @see https://github.com/mistralai/mistral-vibe/blob/v2.25.8/vibe/core/plugins/_native.py
 */
export class VibePluginMcp extends AgentPluginsToolMcp {
  protected static override getDialect(): AgentPluginsMcpDialect {
    return { target: "vibe-plugin", tool: "Vibe", supportsSse: false };
  }

  static override getSettablePaths(): ToolMcpSettablePaths {
    return { relativeDirPath: ".", relativeFilePath: VIBE_PLUGIN_MCP_FILE_NAME };
  }
}
