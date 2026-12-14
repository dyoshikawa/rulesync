import { CODEXCLI_PLUGIN_MCP_FILE_NAME } from "../../constants/plugin-paths.js";
import { type AgentPluginsMcpDialect, AgentPluginsToolMcp } from "./agent-plugins-mcp.js";
import type { ToolMcpSettablePaths } from "./tool-mcp.js";

/**
 * MCP servers inside a Codex Agent Plugins 1.0 bundle (`<plugin>/mcp.json`).
 * Codex accepts the `stdio` and `streamable-http` transports there and refuses
 * the legacy `sse` one. A stdio `command` must be a bare program name or a
 * `./` path inside the plugin, and `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` expand
 * only in `args`, `env` values and `cwd`, so a `${PLUGIN_ROOT}/<path>` command
 * is rewritten to `./<path>`. A remote server whose `url` Codex refuses (not
 * absolute HTTP(S), user information, a fragment, or plain HTTP to a
 * non-loopback host) is skipped, and the headers Codex sets itself
 * (`authorization`, `content-type`, ...) are dropped. So is, with a warning, a
 * header Codex would refuse the whole server over: a name that is not a valid
 * HTTP header name, a value holding a control character other than tab, or a
 * name that repeats another in a different letter case. Codex accepts only the
 * Agent Plugins 1.0.0 MCP `$schema`, so the file always carries it.
 *
 * @see https://developers.openai.com/plugins/build/plugins
 * @see https://github.com/openai/codex/blob/640a5d9e2442628656617620ff45059c2c2aacc2/codex-rs/codex-mcp/src/agent_plugin_config.rs
 * @see https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/codex-mcp/src/agent_plugin_config.rs
 */
export class CodexcliPluginMcp extends AgentPluginsToolMcp {
  protected static override getDialect(): AgentPluginsMcpDialect {
    return {
      target: "codexcli-plugin",
      tool: "Codex",
      supportsSse: false,
      rewritesPluginRootCommand: true,
      enforcesRemoteEndpointRules: true,
    };
  }

  static override getSettablePaths(): ToolMcpSettablePaths {
    return { relativeDirPath: ".", relativeFilePath: CODEXCLI_PLUGIN_MCP_FILE_NAME };
  }
}
