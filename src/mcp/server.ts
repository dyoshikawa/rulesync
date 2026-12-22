import { createMcpServer, type McpServer } from "./protocol.js";
import { rulesyncTool } from "./tools.js";

const RULESYNC_MCP_SERVER_INSTRUCTIONS =
  "This server handles Rulesync files including rules, commands, MCP, ignore files, subagents and skills for any AI agents. It should be used when you need those files.";

/**
 * Build the Rulesync MCP server with its single `rulesyncTool`.
 * The caller connects it to a transport.
 */
export function createRulesyncMcpServer({ version }: { version: string }): McpServer {
  return createMcpServer({
    name: "Rulesync MCP Server",
    version,
    instructions: RULESYNC_MCP_SERVER_INSTRUCTIONS,
    tool: rulesyncTool,
  });
}
