import type { Logger } from "../../utils/logger.js";
import type { FeatureGenerateResult } from "../../utils/result.js";
import {
  type AgentPluginsManifestDialect,
  ensureAgentPluginsManifests,
} from "./agent-plugins-manifest.js";

/**
 * How Command Code reads an Agent Plugins manifest. `plugin.json` at the
 * plugin root requires `$schema` set to the Agent Plugins 1.0.0 plugin schema
 * and a `name`; a manifest without them is refused, and so is a Claude Code
 * `.claude-plugin/plugin.json` layout. Only 1.0.0 is accepted, so the plugin's
 * `mcp.json` always carries the 1.0.0 MCP `$schema`.
 *
 * @see https://commandcode.ai/docs/plugins
 */
const COMMANDCODE_MANIFEST_DIALECT: AgentPluginsManifestDialect = {
  tool: "Command Code",
  supportedVersions: new Set(["1.0.0"]),
  missingSchemaConsequence: "Command Code refuses the plugin and loads none of its components",
};

/**
 * Create the root `plugin.json` that makes a `commandcode-plugin` output root
 * an Agent Plugins plugin Command Code can install (`cmd plugins add <path>`)
 * or load (`--plugin-dir <path>`).
 */
export async function ensureCommandcodePluginManifests(params: {
  outputRoots: readonly string[];
  dryRun: boolean;
  logger: Logger;
}): Promise<FeatureGenerateResult> {
  return ensureAgentPluginsManifests({ ...params, dialect: COMMANDCODE_MANIFEST_DIALECT });
}
