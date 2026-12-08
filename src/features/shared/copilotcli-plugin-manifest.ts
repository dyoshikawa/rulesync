import { basename, join, resolve } from "node:path";

import { COPILOTCLI_PLUGIN_MANIFEST_FILE_NAME } from "../../constants/plugin-paths.js";
import { refusesWriteOutsideRoot, warnIfWriteFollowsLink } from "../../types/feature-processor.js";
import { quoteForLog, stripControlCharacters } from "../../utils/control-characters.js";
import { addTrailingNewline, readFileContentOrNull, writeFileContent } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { warnOnceWithFallback } from "../../utils/logger.js";
import type { FeatureGenerateResult } from "../../utils/result.js";
import { isRecord } from "../../utils/type-guards.js";

/**
 * The Agent Plugins versions Copilot CLI recognizes, keyed by the canonical
 * `plugin.json` `$schema` value, with the `mcp.json` `$schema` of the same
 * version. A manifest without one of these exact values loads as a legacy
 * Copilot plugin, which ignores `com.github.copilot/` and root `mcp.json`.
 *
 * @see https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference
 */
const AGENT_PLUGINS_SCHEMAS: ReadonlyMap<string, string> = new Map([
  [
    "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
    "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  ],
  [
    "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
    "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json",
  ],
]);

/** The `$schema` written into a manifest Rulesync creates (the published 1.0.0). */
export const COPILOTCLI_PLUGIN_MANIFEST_SCHEMA_URL =
  "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";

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

/**
 * Lower-case a directory name and turn `_` into `-` (collapsing repeated and
 * trimming edge hyphens), so `My_Plugin` becomes `my-plugin`.
 */
function toAgentPluginsName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[-_]+/g, "-")
    .replace(/^-+|-+$/g, "");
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
  const fallback = AGENT_PLUGINS_SCHEMAS.get(COPILOTCLI_PLUGIN_MANIFEST_SCHEMA_URL);
  if (fallback === undefined) {
    throw new Error("The default Agent Plugins schema is not registered.");
  }
  return (typeof schema === "string" ? AGENT_PLUGINS_SCHEMAS.get(schema) : undefined) ?? fallback;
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
 * warns when it is unreadable or lacks a recognized Agent Plugins `$schema`,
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
  const seenNames = new Map<string, string>();
  const noteName = (name: string, manifestPath: string): void => {
    const previousPath = seenNames.get(name);
    if (previousPath === undefined) {
      seenNames.set(name, manifestPath);
      return;
    }
    warnOnceWithFallback(
      logger,
      `The Copilot CLI plugin manifests ${quoteForLog(manifestPath)} and ` +
        `${quoteForLog(previousPath)} both name the plugin ${quoteForLog(name)}, so the plugins ` +
        `collide in Copilot CLI. Rename one of the directories or set a distinct "name" by hand.`,
    );
  };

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
      if (typeof schema !== "string" || !AGENT_PLUGINS_SCHEMAS.has(schema)) {
        warnOnceWithFallback(
          logger,
          `The Copilot CLI plugin manifest ${quoteForLog(filePath)} has no Agent Plugins ` +
            `"$schema", so Copilot CLI loads it as a legacy plugin and ignores the ` +
            `com.github.copilot/ components and mcp.json that copilotcli-plugin writes. Set ` +
            `"$schema" to ${quoteForLog(COPILOTCLI_PLUGIN_MANIFEST_SCHEMA_URL)}.`,
        );
      }
      if (typeof existing.name === "string") {
        noteName(existing.name, filePath);
      }
      continue;
    }
    if (await refusesWriteOutsideRoot({ logger, rootPath: outputRoot, targetPath: filePath })) {
      continue;
    }

    const dirName = basename(resolve(outputRoot));
    const name = toAgentPluginsName(dirName);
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

    noteName(name, filePath);

    const content = addTrailingNewline(
      JSON.stringify({ $schema: COPILOTCLI_PLUGIN_MANIFEST_SCHEMA_URL, name }, null, 2),
    );
    await warnIfWriteFollowsLink({ logger, rootPath: outputRoot, targetPath: filePath });
    if (dryRun) {
      logger.info(`[DRY RUN] Would write: ${stripControlCharacters(filePath)}`);
    } else {
      await writeFileContent(filePath, content);
    }
    paths.push(COPILOTCLI_PLUGIN_MANIFEST_FILE_NAME);
  }

  // The manifest is derived from the output root, not from a `.rulesync/`
  // source, so it has no source that could fail to load.
  return { count: paths.length, paths, hasDiff: paths.length > 0, sourceLoadFailed: false };
}
