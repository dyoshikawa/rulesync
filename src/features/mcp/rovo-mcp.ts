import { ROVO_DIR } from "../../constants/rovodev-paths.js";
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
    toolTarget: "rovo",
    dir: ROVO_DIR,
    configSharedFileKey: ROVO_CONFIG_SHARED_FILE_KEY,
    productName: "Rovo CLI",
    alternateMcpFileName: undefined,
    globalMcpFileIsDefault: true,
    disablesServersByName: false,
  };
}
