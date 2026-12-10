import type { ToolTarget } from "../../types/tool-targets.js";
import { KiroMcp } from "./kiro-mcp.js";

/**
 * MCP generator for the **Kiro CLI**: the same `.kiro/settings/mcp.json` as
 * {@link KiroMcp}, except that the global file follows `KIRO_HOME`, which only
 * the Kiro CLI documents.
 */
export class KiroCliMcp extends KiroMcp {
  protected static override getToolTarget(): ToolTarget {
    return "kiro-cli";
  }
}
