import { basename, join, resolve } from "node:path";

import { COPILOTCLI_PLUGIN_MANIFEST_FILE_NAME } from "../../constants/plugin-paths.js";
import { refusesWriteOutsideRoot } from "../../types/feature-processor.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { addTrailingNewline, readFileContentOrNull } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { warnOnceWithFallback } from "../../utils/logger.js";
import type { FeatureGenerateResult } from "../../utils/result.js";
import { isRecord } from "../../utils/type-guards.js";
import {
  AGENT_PLUGINS_MCP_SCHEMA_URL,
  AGENT_PLUGINS_PLUGIN_SCHEMA_URL,
  agentPluginsSchemaUrl,
  parseAgentPluginsSchemaVersion,
} from "./agent-plugins-schemas.js";
import {
  createPluginNameCollisionTracker,
  toKebabCasePluginName,
  toPluginManifestResult,
  writePluginManifest,
} from "./plugin-manifest-writer.js";

/**
 * The Agent Plugins versions Copilot CLI recognizes in a `plugin.json`
 * `$schema`. A manifest without the canonical URL of one of them loads as a
 * legacy Copilot plugin, which ignores `com.github.copilot/` and root
 * `mcp.json`, except that a canonical URL of any other Agent Plugins version
 * gets the plugin rejected.
 *
 * @see https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference
 */
const COPILOTCLI_AGENT_PLUGINS_VERSIONS: ReadonlySet<string> = new Set(["1.0.0", "1.1.0"]);

/** The `$schema` written into a manifest Rulesync creates (the published 1.0.0). */
export const COPILOTCLI_PLUGIN_MANIFEST_SCHEMA_URL = AGENT_PLUGINS_PLUGIN_SCHEMA_URL;

/** Longest Agent Plugins plugin name. */
const MAX_PLUGIN_NAME_LENGTH = 64;

/**
 * Agent Plugins 1.0 plugin names: lowercase ASCII letters, digits, hyphens and
 * periods, starting and ending with a letter or digit, with no `--` or `..`.
 */
function isValidAgentPluginsName(name: string): boolean {
  return (
    name.length >= 1 &&
    name.length <= MAX_PLUGIN_NAME_LENGTH &&
    /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(name) &&
    !name.includes("--") &&
    !name.includes("..")
  );
}

/** The parsed manifest at the plugin root, `null` when absent, `undefined` when unreadable. */
async function readManifest(
  manifestPath: string,
): Promise<Record<string, unknown> | null | undefined> {
  const content = await readFileContentOrNull(manifestPath);
  if (content === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(content);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The `mcp.json` `$schema` matching the Agent Plugins version of the plugin's
 * `plugin.json`, since Copilot CLI disables MCP for a plugin whose two files
 * target different versions. Falls back to 1.0.0 when the manifest is absent
 * (Rulesync then creates a 1.0.0 one) or names no recognized version.
 */
export async function resolveCopilotcliPluginMcpSchemaUrl(outputRoot: string): Promise<string> {
  const manifest = await readManifest(join(outputRoot, COPILOTCLI_PLUGIN_MANIFEST_FILE_NAME));
  const schema = manifest?.$schema;
  const version =
    typeof schema === "string"
      ? parseAgentPluginsSchemaVersion({ schema, kind: "plugin" })
      : undefined;
  return version !== undefined && COPILOTCLI_AGENT_PLUGINS_VERSIONS.has(version)
    ? agentPluginsSchemaUrl({ version, kind: "mcp" })
    : AGENT_PLUGINS_MCP_SCHEMA_URL;
}

/**
 * Create the root `plugin.json` that makes a `copilotcli-plugin` output root an
 * Agent Plugins 1.0 plugin for Copilot CLI. Without the Agent Plugins
 * `$schema`, Copilot CLI loads the directory as a legacy plugin and ignores
 * the `com.github.copilot/` components and the root `mcp.json` Rulesync
 * writes.
 *
 * Only `$schema` and the required `name` are written, the name derived from
 * the plugin directory's name; the other manifest fields (`description`,
 * `version`, `author`, ...) have no Rulesync source. An existing manifest is
 * never rewritten, since it may carry hand-authored fields: Rulesync only
 * warns when it is unreadable, lacks an Agent Plugins `$schema` or names an
 * Agent Plugins version Copilot CLI does not support,
 * and reports a `name` that collides with another output root's.
 */
export async function ensureCopilotcliPluginManifests({
  outputRoots,
  dryRun,
  logger,
}: {
  outputRoots: readonly string[];
  dryRun: boolean;
  logger: Logger;
}): Promise<FeatureGenerateResult> {
  const paths: string[] = [];
  const noteName = createPluginNameCollisionTracker({ logger, toolName: "Copilot CLI" });

  for (const outputRoot of outputRoots) {
    const filePath = join(outputRoot, COPILOTCLI_PLUGIN_MANIFEST_FILE_NAME);
    const existing = await readManifest(filePath);
    if (existing === undefined) {
      warnOnceWithFallback(
        logger,
        `The Copilot CLI plugin manifest ${quoteForLog(filePath)} is not a JSON object, so ` +
          `Copilot CLI cannot load the plugin. Rulesync leaves it unchanged; fix it by hand.`,
      );
      continue;
    }
    if (existing !== null) {
      const schema = existing.$schema;
      const version =
        typeof schema === "string"
          ? parseAgentPluginsSchemaVersion({ schema, kind: "plugin" })
          : undefined;
      if (version !== undefined && !COPILOTCLI_AGENT_PLUGINS_VERSIONS.has(version)) {
        warnOnceWithFallback(
          logger,
          `The Copilot CLI plugin manifest ${quoteForLog(filePath)} declares Agent Plugins ` +
            `version ${quoteForLog(version)}, which Copilot CLI does not support, so Copilot CLI ` +
            `rejects the plugin and loads none of its components. Set "$schema" to ` +
            `${quoteForLog(COPILOTCLI_PLUGIN_MANIFEST_SCHEMA_URL)}.`,
        );
      } else if (version === undefined) {
        warnOnceWithFallback(
          logger,
          `The Copilot CLI plugin manifest ${quoteForLog(filePath)} has no recognized ` +
            `Agent Plugins plugin "$schema", so Copilot CLI loads it as a legacy plugin and ignores the ` +
            `com.github.copilot/ components and mcp.json that copilotcli-plugin writes. Set ` +
            `"$schema" to ${quoteForLog(COPILOTCLI_PLUGIN_MANIFEST_SCHEMA_URL)}.`,
        );
      }
      if (typeof existing.name === "string") {
        noteName({ name: existing.name, manifestPath: filePath });
      }
      continue;
    }
    if (await refusesWriteOutsideRoot({ logger, rootPath: outputRoot, targetPath: filePath })) {
      continue;
    }

    const dirName = basename(resolve(outputRoot));
    const name = toKebabCasePluginName(dirName);
    if (!isValidAgentPluginsName(name)) {
      warnOnceWithFallback(
        logger,
        `Cannot derive a Copilot CLI plugin name from the directory ${quoteForLog(dirName)}: an ` +
          `Agent Plugins name has 1 to ${MAX_PLUGIN_NAME_LENGTH} lowercase letters, digits, "-" ` +
          `and ".", starts and ends with a letter or digit, and has no "--" or "..". Create ` +
          `${quoteForLog(filePath)} by hand with a valid "name" and "$schema".`,
      );
      continue;
    }
    if (name !== dirName) {
      warnOnceWithFallback(
        logger,
        `The Copilot CLI plugin directory ${quoteForLog(dirName)} is not a valid Agent Plugins ` +
          `name, so ${quoteForLog(filePath)} names the plugin ${quoteForLog(name)}.`,
      );
    }

    noteName({ name, manifestPath: filePath });

    const content = addTrailingNewline(
      JSON.stringify({ $schema: COPILOTCLI_PLUGIN_MANIFEST_SCHEMA_URL, name }, null, 2),
    );
    await writePluginManifest({ logger, outputRoot, filePath, content, dryRun });
    paths.push(COPILOTCLI_PLUGIN_MANIFEST_FILE_NAME);
  }

  return toPluginManifestResult(paths);
}
