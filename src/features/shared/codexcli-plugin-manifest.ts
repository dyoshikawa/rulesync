import { join } from "node:path";

import {
  CODEXCLI_PLUGIN_EXTENSION_NAMESPACE,
  CODEXCLI_PLUGIN_HOOKS_DIR,
  CODEXCLI_PLUGIN_HOOKS_FILE_NAME,
} from "../../constants/plugin-paths.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { fileExists, toPosixPath } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { warnOnceWithFallback } from "../../utils/logger.js";
import type { FeatureGenerateResult } from "../../utils/result.js";
import { isRecord } from "../../utils/type-guards.js";
import {
  type AgentPluginsManifestDialect,
  ensureAgentPluginsManifests,
} from "./agent-plugins-manifest.js";

/** The plugin-root-relative path Codex resolves a declared hooks file from. */
const CODEXCLI_PLUGIN_HOOKS_MANIFEST_PATH = `./${toPosixPath(
  join(CODEXCLI_PLUGIN_HOOKS_DIR, CODEXCLI_PLUGIN_HOOKS_FILE_NAME),
)}`;

async function hasHooksFile(outputRoot: string): Promise<boolean> {
  return fileExists(join(outputRoot, CODEXCLI_PLUGIN_HOOKS_DIR, CODEXCLI_PLUGIN_HOOKS_FILE_NAME));
}

/**
 * How Codex reads an Agent Plugins manifest. A root `plugin.json` counts only
 * with `$schema` set to the Agent Plugins 1.0.0 plugin schema; without it
 * Codex ignores the file and falls back to a `.codex-plugin/plugin.json`,
 * which does not read the root `mcp.json`. Only 1.0.0 is accepted, so the
 * plugin's `mcp.json` always carries the 1.0.0 MCP `$schema`.
 *
 * Codex loads the hooks of a root manifest only from the paths its
 * `extensions["com.openai"].hooks` declares (a `.codex-plugin/` overlay does
 * not count), so a manifest created next to a `hooks/hooks.json` declares it,
 * and an existing manifest that does not is reported.
 *
 * @see https://developers.openai.com/plugins/build/plugins
 * @see https://github.com/openai/codex/blob/640a5d9e2442628656617620ff45059c2c2aacc2/codex-rs/plugin-materialization/src/agent_plugin_manifest.rs
 * @see https://github.com/openai/codex/blob/640a5d9e2442628656617620ff45059c2c2aacc2/codex-rs/utils/plugins/src/plugin_namespace.rs
 */
const CODEXCLI_MANIFEST_DIALECT: AgentPluginsManifestDialect = {
  tool: "Codex",
  supportedVersions: new Set(["1.0.0"]),
  missingSchemaConsequence:
    "Codex ignores it and loads the plugin only from a .codex-plugin/plugin.json, " +
    "which does not read mcp.json",
  buildExtraFields: async ({ outputRoot }) =>
    (await hasHooksFile(outputRoot))
      ? {
          extensions: {
            [CODEXCLI_PLUGIN_EXTENSION_NAMESPACE]: {
              hooks: CODEXCLI_PLUGIN_HOOKS_MANIFEST_PATH,
            },
          },
        }
      : {},
  checkExistingManifest: async ({ outputRoot, manifestPath, manifest, logger }) => {
    if (!(await hasHooksFile(outputRoot))) {
      return;
    }
    const extensions = manifest.extensions;
    const extension = isRecord(extensions)
      ? extensions[CODEXCLI_PLUGIN_EXTENSION_NAMESPACE]
      : undefined;
    if (isRecord(extension) && extension.hooks !== undefined) {
      return;
    }
    warnOnceWithFallback(
      logger,
      `The Codex plugin manifest ${quoteForLog(manifestPath)} does not declare hooks under ` +
        `extensions["${CODEXCLI_PLUGIN_EXTENSION_NAMESPACE}"].hooks, so Codex does not run ` +
        `${quoteForLog(CODEXCLI_PLUGIN_HOOKS_MANIFEST_PATH)}. Rulesync leaves the manifest ` +
        `unchanged; add "extensions": {"${CODEXCLI_PLUGIN_EXTENSION_NAMESPACE}": {"hooks": ` +
        `"${CODEXCLI_PLUGIN_HOOKS_MANIFEST_PATH}"}} to it.`,
    );
  },
};

/**
 * Create the root `plugin.json` that makes a `codexcli-plugin` output root an
 * Agent Plugins plugin Codex can install from a marketplace or load locally.
 */
export async function ensureCodexcliPluginManifests(params: {
  outputRoots: readonly string[];
  dryRun: boolean;
  logger: Logger;
}): Promise<FeatureGenerateResult> {
  return ensureAgentPluginsManifests({ ...params, dialect: CODEXCLI_MANIFEST_DIALECT });
}
