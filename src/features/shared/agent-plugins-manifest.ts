import { basename, join, resolve } from "node:path";

import { refusesWriteOutsideRoot } from "../../types/feature-processor.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { addTrailingNewline, displayPath, readFileContentOrNull } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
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

/** The file name of an Agent Plugins manifest, at the plugin root. */
export const AGENT_PLUGINS_MANIFEST_FILE_NAME = "plugin.json";

/** Longest Agent Plugins plugin name. */
const MAX_PLUGIN_NAME_LENGTH = 64;

/**
 * Agent Plugins 1.0 plugin names: lowercase ASCII letters, digits, hyphens and
 * periods, starting and ending with a letter or digit, with no `--` or `..`.
 *
 * @see https://github.com/agentplugins/agent-plugins-spec/blob/main/spec/1.0.0.md
 */
export function isValidAgentPluginsName(name: string): boolean {
  return (
    name.length >= 1 &&
    name.length <= MAX_PLUGIN_NAME_LENGTH &&
    /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(name) &&
    !name.includes("--") &&
    !name.includes("..")
  );
}

/**
 * The parsed manifest at the plugin root, `null` when absent, `undefined` when
 * unreadable. `onBom` is called for one that is readable after its byte order
 * mark.
 */
async function readManifest({
  manifestPath,
  onBom,
}: {
  manifestPath: string;
  onBom?: () => void;
}): Promise<Record<string, unknown> | null | undefined> {
  const content = await readFileContentOrNull(manifestPath);
  if (content === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(blankBom(content));
    if (!isRecord(parsed)) return undefined;
    if (content.startsWith("\uFEFF")) onBom?.();
    return parsed;
  } catch {
    return undefined;
  }
}

/**
 * How one client treats the Agent Plugins manifest: its display name, the
 * Agent Plugins versions it loads, and what happens to a manifest without a
 * recognized `$schema` (completing "so ...").
 */
export type AgentPluginsManifestDialect = {
  tool: string;
  supportedVersions: ReadonlySet<string>;
  missingSchemaConsequence: string;
  /**
   * Extra top-level fields for a manifest Rulesync creates at `outputRoot`,
   * written after `$schema` and `name`.
   */
  buildExtraFields?: (params: { outputRoot: string }) => Promise<Record<string, unknown>>;
  /** Warn about what an existing manifest lacks for the client. */
  checkExistingManifest?: (params: {
    outputRoot: string;
    manifestPath: string;
    manifest: Record<string, unknown>;
    logger: Logger;
  }) => Promise<void>;
};

/**
 * The `mcp.json` `$schema` matching the Agent Plugins version of the plugin's
 * `plugin.json`, since clients refuse a plugin whose two files name different
 * versions. Falls back to 1.0.0 when the manifest is absent (Rulesync then
 * creates a 1.0.0 one) or names a version the client does not support.
 */
export async function resolveAgentPluginsMcpSchemaUrl({
  outputRoot,
  supportedVersions,
}: {
  outputRoot: string;
  supportedVersions: ReadonlySet<string>;
}): Promise<string> {
  const manifest = await readManifest({
    manifestPath: join(outputRoot, AGENT_PLUGINS_MANIFEST_FILE_NAME),
  });
  const schema = manifest?.$schema;
  const version =
    typeof schema === "string"
      ? parseAgentPluginsSchemaVersion({ schema, kind: "plugin" })
      : undefined;
  return version !== undefined && supportedVersions.has(version)
    ? agentPluginsSchemaUrl({ version, kind: "mcp" })
    : AGENT_PLUGINS_MCP_SCHEMA_URL;
}

/**
 * Create the root `plugin.json` that makes each output root an Agent Plugins
 * plugin. Only `$schema` (the published 1.0.0) and the required `name` are
 * written, the name derived from the plugin directory's name, plus whatever
 * the dialect's `buildExtraFields` adds for the client; the other
 * manifest fields (`description`, `version`, `author`, ...) have no Rulesync
 * source. An existing manifest is never rewritten, since it may carry
 * hand-authored fields: Rulesync only warns when it is unreadable, starts with
 * a byte order mark, lacks an Agent Plugins `$schema` or names an Agent Plugins
 * version the client does not support, and reports a `name` that collides with
 * another output root's.
 */
export async function ensureAgentPluginsManifests({
  outputRoots,
  dryRun,
  logger,
  dialect,
}: {
  outputRoots: readonly string[];
  dryRun: boolean;
  logger: Logger;
  dialect: AgentPluginsManifestDialect;
}): Promise<FeatureGenerateResult> {
  const {
    tool,
    supportedVersions,
    missingSchemaConsequence,
    buildExtraFields,
    checkExistingManifest,
  } = dialect;
  const paths: string[] = [];
  const refusedPaths: string[] = [];
  const noteName = createPluginNameCollisionTracker({ logger, toolName: tool });

  for (const outputRoot of outputRoots) {
    const filePath = join(outputRoot, AGENT_PLUGINS_MANIFEST_FILE_NAME);
    const existing = await readManifest({
      manifestPath: filePath,
      onBom: () =>
        warnOnceWithFallback(
          logger,
          `The ${tool} plugin manifest ${quoteForLog(filePath)} starts with a byte order mark, ` +
            `which a strict JSON parser refuses, so ${tool} may not load the plugin. Rulesync ` +
            `leaves it unchanged; save it as UTF-8 without a byte order mark.`,
        ),
    });
    if (existing === undefined) {
      warnOnceWithFallback(
        logger,
        `The ${tool} plugin manifest ${quoteForLog(filePath)} is not a JSON object, so ` +
          `${tool} cannot load the plugin. Rulesync leaves it unchanged; fix it by hand.`,
      );
      continue;
    }
    if (existing !== null) {
      const schema = existing.$schema;
      const version =
        typeof schema === "string"
          ? parseAgentPluginsSchemaVersion({ schema, kind: "plugin" })
          : undefined;
      if (version !== undefined && !supportedVersions.has(version)) {
        warnOnceWithFallback(
          logger,
          `The ${tool} plugin manifest ${quoteForLog(filePath)} declares Agent Plugins ` +
            `version ${quoteForLog(version)}, which ${tool} does not support, so ${tool} ` +
            `rejects the plugin and loads none of its components. Set "$schema" to ` +
            `${quoteForLog(AGENT_PLUGINS_PLUGIN_SCHEMA_URL)}.`,
        );
      } else if (version === undefined) {
        warnOnceWithFallback(
          logger,
          `The ${tool} plugin manifest ${quoteForLog(filePath)} has no recognized ` +
            `Agent Plugins plugin "$schema", so ${missingSchemaConsequence}. Set ` +
            `"$schema" to ${quoteForLog(AGENT_PLUGINS_PLUGIN_SCHEMA_URL)}.`,
        );
      }
      if (typeof existing.name === "string") {
        noteName({ name: existing.name, manifestPath: filePath });
      }
      await checkExistingManifest?.({
        outputRoot,
        manifestPath: filePath,
        manifest: existing,
        logger,
      });
      continue;
    }
    if (await refusesWriteOutsideRoot({ logger, rootPath: outputRoot, targetPath: filePath })) {
      refusedPaths.push(displayPath({ filePath }));
      continue;
    }

    const dirName = basename(resolve(outputRoot));
    const name = toKebabCasePluginName(dirName);
    if (!isValidAgentPluginsName(name)) {
      warnOnceWithFallback(
        logger,
        `Cannot derive a ${tool} plugin name from the directory ${quoteForLog(dirName)}: an ` +
          `Agent Plugins name has 1 to ${MAX_PLUGIN_NAME_LENGTH} lowercase letters, digits, "-" ` +
          `and ".", starts and ends with a letter or digit, and has no "--" or "..". Create ` +
          `${quoteForLog(filePath)} by hand with a valid "name" and "$schema".`,
      );
      continue;
    }
    if (name !== dirName) {
      warnOnceWithFallback(
        logger,
        `The ${tool} plugin directory ${quoteForLog(dirName)} is not a valid Agent Plugins ` +
          `name, so ${quoteForLog(filePath)} names the plugin ${quoteForLog(name)}.`,
      );
    }

    noteName({ name, manifestPath: filePath });

    const content = addTrailingNewline(
      JSON.stringify(
        {
          $schema: AGENT_PLUGINS_PLUGIN_SCHEMA_URL,
          name,
          ...(await buildExtraFields?.({ outputRoot })),
        },
        null,
        2,
      ),
    );
    await writePluginManifest({ logger, outputRoot, filePath, content, dryRun });
    paths.push(AGENT_PLUGINS_MANIFEST_FILE_NAME);
  }

  return toPluginManifestResult(paths, refusedPaths);
}
