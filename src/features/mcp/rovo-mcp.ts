import { ROVO_DIR, ROVO_PRODUCT_NAME, ROVO_TOOL_TARGET } from "../../constants/rovodev-paths.js";
import { ROVO_CONFIG_SHARED_FILE_KEY } from "../shared/shared-config-gateway.js";
import { RovodevMcp, type RovodevMcpLayout } from "./rovodev-mcp.js";

/**
 * MCP configuration for **Rovo CLI** (`rovo`), the successor to Rovo Dev CLI.
 * The files keep Rovo Dev's shape (and the `rovodev` block), but move to
 * `~/.rovo/`: `rovo mcp` opens `~/.rovo/mcp.json` and `rovo config` opens
 * `~/.rovo/config.yml`, where `mcp.mcpConfigPath` and `mcp.disabledMcpServers`
 * live. That `mcp.json` is also the only default Rovo CLI has, so the second
 * spelling Rovo Dev's settings reference documents does not apply.
 *
 * @see https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta
 */
export class RovoMcp extends RovodevMcp {
  protected static override readonly layout: RovodevMcpLayout = {
    toolTarget: ROVO_TOOL_TARGET,
    dir: ROVO_DIR,
    configSharedFileKey: ROVO_CONFIG_SHARED_FILE_KEY,
    productName: ROVO_PRODUCT_NAME,
    configErrorName: ROVO_PRODUCT_NAME,
    alternateMcpFileName: undefined,
    globalMcpFileIsDefault: true,
    disablesServersByName: false,
  };
}
