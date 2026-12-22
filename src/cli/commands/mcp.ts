import { createRulesyncMcpServer } from "../../mcp/server.js";
import { serveStdio } from "../../mcp/stdio.js";
import type { Logger } from "../../utils/logger.js";

/**
 * MCP command that serves MCP over stdio until the client disconnects
 */
export async function mcpCommand(logger: Logger, { version }: { version: string }): Promise<void> {
  // `warn` because it writes to stderr: stdout carries protocol messages only.
  logger.warn("Rulesync MCP server started via stdio");

  await serveStdio({
    server: createRulesyncMcpServer({ version }),
    input: process.stdin,
    output: process.stdout,
  });
}
