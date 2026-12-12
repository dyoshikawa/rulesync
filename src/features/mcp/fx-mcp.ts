import { FX_DIR, FX_MCP_FILE_NAME } from "../../constants/fx-paths.js";
import { AiassistantMcp } from "./aiassistant-mcp.js";
import { ToolMcpSettablePaths } from "./tool-mcp.js";

/**
 * fx reads user MCP servers from `~/.fx/mcp.json`, in the same
 * `{ "mcpServers": { ... } }` shape as JetBrains AI Assistant's `mcp.json`, so
 * only the path differs. Global scope only: in a project fx reads the shared
 * `.mcp.json`, which other targets (claudecode) already write.
 *
 * @see https://fx.sh/docs/capabilities/mcp.md
 */
export class FxMcp extends AiassistantMcp {
  static override getSettablePaths(_options: { global?: boolean } = {}): ToolMcpSettablePaths {
    return { relativeDirPath: FX_DIR, relativeFilePath: FX_MCP_FILE_NAME };
  }
}
