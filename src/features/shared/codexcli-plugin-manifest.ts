import { join, posix, resolve } from "node:path";

import {
  CODEXCLI_PLUGIN_EXTENSION_NAMESPACE,
  CODEXCLI_PLUGIN_HOOKS_DIR,
  CODEXCLI_PLUGIN_HOOKS_FILE_NAME,
} from "../../constants/plugin-paths.js";
import { quoteForLog, stripControlCharacters } from "../../utils/control-characters.js";
import { fileExists } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { warnOnceWithFallback } from "../../utils/logger.js";
import type { FeatureGenerateResult } from "../../utils/result.js";
import { isRecord } from "../../utils/type-guards.js";
import {
  type AgentPluginsManifestDialect,
  ensureAgentPluginsManifests,
} from "./agent-plugins-manifest.js";

/** The plugin-root-relative path Codex resolves a declared hooks file from. */
const CODEXCLI_PLUGIN_HOOKS_MANIFEST_PATH = `./${posix.join(
  CODEXCLI_PLUGIN_HOOKS_DIR,
  CODEXCLI_PLUGIN_HOOKS_FILE_NAME,
)}`;

/** The `extensions` block that points Codex at the generated hooks file. */
const HOOKS_EXTENSION_SNIPPET =
  `"extensions": {"${CODEXCLI_PLUGIN_EXTENSION_NAMESPACE}": ` +
  `{"hooks": "${CODEXCLI_PLUGIN_HOOKS_MANIFEST_PATH}"}}`;

function hooksFilePath(outputRoot: string): string {
  return join(outputRoot, CODEXCLI_PLUGIN_HOOKS_DIR, CODEXCLI_PLUGIN_HOOKS_FILE_NAME);
}

/**
 * The `extensions["com.openai"].hooks` value of a manifest: `undefined` when
 * the manifest declares no hooks (no extension, or no `hooks` key in it).
 */
function declaredHooks(manifest: Record<string, unknown>): unknown {
  const extensions = manifest.extensions;
  const extension = isRecord(extensions)
    ? extensions[CODEXCLI_PLUGIN_EXTENSION_NAMESPACE]
    : undefined;
  return isRecord(extension) ? extension.hooks : undefined;
}

/**
 * Whether a declared `hooks` value points Codex at the generated
 * `./hooks/hooks.json`: the path itself, or an array of paths holding it.
 * Codex also accepts other paths and inline hook objects, but those do not
 * load the file Rulesync writes.
 */
function declaresGeneratedHooks(hooks: unknown): boolean {
  if (hooks === CODEXCLI_PLUGIN_HOOKS_MANIFEST_PATH) {
    return true;
  }
  return Array.isArray(hooks) && hooks.includes(CODEXCLI_PLUGIN_HOOKS_MANIFEST_PATH);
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
 * not count, and paths must start with `./`), so a manifest created for a
 * plugin with a `hooks/hooks.json` declares it, and an existing manifest
 * whose declaration does not match what the plugin holds is reported.
 *
 * `hasHooks` tells whether the output root holds (or, after this run, will
 * hold) the generated hooks file. `previewsDelete` is set under
 * `--dry-run`/`--check` with `--delete`, where a stale hooks file still on disk
 * is one the applied run would sweep away before this check.
 *
 * @see https://developers.openai.com/plugins/build/plugins
 * @see https://github.com/openai/codex/blob/640a5d9e2442628656617620ff45059c2c2aacc2/codex-rs/plugin-materialization/src/agent_plugin_manifest.rs
 * @see https://github.com/openai/codex/blob/640a5d9e2442628656617620ff45059c2c2aacc2/codex-rs/utils/plugins/src/plugin_namespace.rs
 */
function createCodexcliManifestDialect({
  hasHooks,
  previewsDelete,
}: {
  hasHooks: (outputRoot: string) => Promise<boolean>;
  previewsDelete: boolean;
}): AgentPluginsManifestDialect {
  return {
    tool: "Codex",
    supportedVersions: new Set(["1.0.0"]),
    missingSchemaConsequence:
      "Codex ignores it and loads the plugin only from a .codex-plugin/plugin.json, " +
      "which does not read mcp.json",
    buildExtraFields: async ({ outputRoot }) =>
      (await hasHooks(outputRoot))
        ? {
            extensions: {
              [CODEXCLI_PLUGIN_EXTENSION_NAMESPACE]: {
                hooks: CODEXCLI_PLUGIN_HOOKS_MANIFEST_PATH,
              },
            },
          }
        : {},
    checkExistingManifest: async ({ outputRoot, manifestPath, manifest, logger }) => {
      const hooks = declaredHooks(manifest);
      const declared = declaresGeneratedHooks(hooks);
      if (await hasHooks(outputRoot)) {
        if (declared) {
          return;
        }
        const current =
          hooks === undefined
            ? "does not declare hooks under"
            : `declares ${stripControlCharacters(JSON.stringify(hooks) ?? String(hooks))} as`;
        warnOnceWithFallback(
          logger,
          `The Codex plugin manifest ${quoteForLog(manifestPath)} ${current} ` +
            `extensions["${CODEXCLI_PLUGIN_EXTENSION_NAMESPACE}"].hooks, so Codex does not run ` +
            `the generated ${quoteForLog(CODEXCLI_PLUGIN_HOOKS_MANIFEST_PATH)}. Rulesync leaves ` +
            `the manifest unchanged; set ${HOOKS_EXTENSION_SNIPPET} in it, or list ` +
            `${quoteForLog(CODEXCLI_PLUGIN_HOOKS_MANIFEST_PATH)} among the hooks paths.`,
        );
        return;
      }
      if (!declared) {
        return;
      }
      const declaration =
        `The Codex plugin manifest ${quoteForLog(manifestPath)} declares ` +
        `${quoteForLog(CODEXCLI_PLUGIN_HOOKS_MANIFEST_PATH)} under ` +
        `extensions["${CODEXCLI_PLUGIN_EXTENSION_NAMESPACE}"].hooks`;
      // `hasHooks` follows this run's output when the run generates hooks, so a
      // file an earlier run (or a person) left there is not counted, yet Codex
      // still loads it through the declaration. A real `--delete` run usually
      // sweeps that file before this check, and then the missing-file case
      // below applies; a preview leaves it on disk, so it says what the run
      // would most likely do.
      if (await fileExists(hooksFilePath(outputRoot))) {
        warnOnceWithFallback(
          logger,
          previewsDelete
            ? `${declaration}, and this run generates no hooks file there. The ` +
                `${quoteForLog(CODEXCLI_PLUGIN_HOOKS_MANIFEST_PATH)} left by an earlier run or ` +
                `written by hand is still in the plugin; --delete removes it unless another ` +
                `target writes the same path or the hooks source fails to load, and Codex then ` +
                `reports the missing hooks file, while a file that stays keeps its hooks ` +
                `running. Rulesync leaves the manifest unchanged; regenerate hooks, or remove ` +
                `the declaration (and any remaining file) if the plugin should have no hooks.`
            : `${declaration}, and this run generates no hooks file there, but a ` +
                `${quoteForLog(CODEXCLI_PLUGIN_HOOKS_MANIFEST_PATH)} left by an earlier run or ` +
                `written by hand is still in the plugin, so Codex keeps running the hooks in ` +
                `it. Rulesync leaves the manifest and that file unchanged; regenerate hooks, ` +
                `or delete the file and remove the declaration if the plugin should have no ` +
                `hooks.`,
        );
        return;
      }
      warnOnceWithFallback(
        logger,
        `${declaration}, but the plugin has no hooks file there, so Codex reports the ` +
          `missing hooks file. Rulesync leaves the manifest unchanged; remove the ` +
          `declaration if the plugin has no hooks.`,
      );
    },
  };
}

/**
 * Create the root `plugin.json` that makes a `codexcli-plugin` output root an
 * Agent Plugins plugin Codex can install from a marketplace or load locally.
 *
 * `generatedHooksFilePaths` lists the hooks files this run generated (written,
 * unchanged, or under `--dry-run`/`--check` would-be written), so the manifest
 * matches the run even before anything lands on disk. Leave it `undefined`
 * when the run does not generate hooks for the target; the hooks file already
 * on disk is used then. `deleteOrphans` is the run's `--delete`.
 */
export async function ensureCodexcliPluginManifests({
  generatedHooksFilePaths,
  deleteOrphans = false,
  ...params
}: {
  outputRoots: readonly string[];
  generatedHooksFilePaths?: readonly string[];
  deleteOrphans?: boolean;
  dryRun: boolean;
  logger: Logger;
}): Promise<FeatureGenerateResult> {
  const generated =
    generatedHooksFilePaths === undefined
      ? undefined
      : new Set(generatedHooksFilePaths.map((path) => resolve(path)));
  const hasHooks = async (outputRoot: string): Promise<boolean> =>
    generated === undefined
      ? fileExists(hooksFilePath(outputRoot))
      : generated.has(resolve(hooksFilePath(outputRoot)));
  return ensureAgentPluginsManifests({
    ...params,
    dialect: createCodexcliManifestDialect({
      hasHooks,
      previewsDelete: params.dryRun && deleteOrphans,
    }),
  });
}
