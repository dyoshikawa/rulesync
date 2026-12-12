import type { Logger } from "../../utils/logger.js";
import type { FeatureGenerateResult } from "../../utils/result.js";
import {
  type AgentPluginsManifestDialect,
  ensureAgentPluginsManifests,
  resolveAgentPluginsMcpSchemaUrl,
} from "./agent-plugins-manifest.js";
import { AGENT_PLUGINS_PLUGIN_SCHEMA_URL } from "./agent-plugins-schemas.js";

/**
 * How Copilot CLI reads an Agent Plugins manifest. It recognizes Agent
 * Plugins 1.0.0 and 1.1.0 in a `plugin.json` `$schema`. A manifest without
 * the canonical URL of one of them loads as a legacy Copilot plugin, which
 * ignores `com.github.copilot/` and root `mcp.json`, except that a canonical
 * URL of any other Agent Plugins version gets the plugin rejected.
 *
 * @see https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference
 */
const COPILOTCLI_MANIFEST_DIALECT: AgentPluginsManifestDialect = {
  tool: "Copilot CLI",
  supportedVersions: new Set(["1.0.0", "1.1.0"]),
  missingSchemaConsequence:
    "Copilot CLI loads it as a legacy plugin and ignores the com.github.copilot/ components " +
    "and mcp.json that copilotcli-plugin writes",
};

/** The `$schema` written into a manifest Rulesync creates (the published 1.0.0). */
export const COPILOTCLI_PLUGIN_MANIFEST_SCHEMA_URL = AGENT_PLUGINS_PLUGIN_SCHEMA_URL;

/**
 * The `mcp.json` `$schema` matching the Agent Plugins version of the plugin's
 * `plugin.json`, since Copilot CLI disables MCP for a plugin whose two files
 * target different versions.
 */
export async function resolveCopilotcliPluginMcpSchemaUrl(outputRoot: string): Promise<string> {
  return resolveAgentPluginsMcpSchemaUrl({
    outputRoot,
    supportedVersions: COPILOTCLI_MANIFEST_DIALECT.supportedVersions,
  });
}

/**
 * Create the root `plugin.json` that makes a `copilotcli-plugin` output root an
 * Agent Plugins plugin for Copilot CLI. Without the Agent Plugins `$schema`,
 * Copilot CLI loads the directory as a legacy plugin and ignores the
 * `com.github.copilot/` components and the root `mcp.json` Rulesync writes.
 */
export async function ensureCopilotcliPluginManifests(params: {
  outputRoots: readonly string[];
  dryRun: boolean;
  logger: Logger;
}): Promise<FeatureGenerateResult> {
  return ensureAgentPluginsManifests({ ...params, dialect: COPILOTCLI_MANIFEST_DIALECT });
}
