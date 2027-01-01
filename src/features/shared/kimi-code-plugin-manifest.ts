import { basename, join, resolve } from "node:path";

import {
  KIMI_CODE_PLUGIN_ALT_MANIFEST_DIR,
  KIMI_CODE_PLUGIN_ALT_MANIFEST_FILE_NAME,
  KIMI_CODE_PLUGIN_MANIFEST_FILE_NAME,
} from "../../constants/plugin-paths.js";
import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import type { Feature } from "../../types/features.js";
import { fileExists } from "../../utils/file.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { recordPassedOver } from "../../utils/read-recorder.js";
import { isRecord } from "../../utils/type-guards.js";
import {
  applySharedConfigPatch,
  parseSharedConfig,
  sharedConfigFileKey,
} from "./shared-config-gateway.js";

/**
 * Both places Kimi Code reads a plugin manifest from. `kimi.plugin.json` takes
 * precedence when both exist.
 *
 * @see https://moonshotai.github.io/kimi-code/en/customization/plugins.html#plugin-manifest
 */
export const KIMI_CODE_PLUGIN_PRIMARY_MANIFEST_PATH: SharedWritePath = {
  relativeDirPath: ".",
  relativeFilePath: KIMI_CODE_PLUGIN_MANIFEST_FILE_NAME,
};

export const KIMI_CODE_PLUGIN_MANIFEST_PATHS: readonly SharedWritePath[] = [
  KIMI_CODE_PLUGIN_PRIMARY_MANIFEST_PATH,
  {
    relativeDirPath: KIMI_CODE_PLUGIN_ALT_MANIFEST_DIR,
    relativeFilePath: KIMI_CODE_PLUGIN_ALT_MANIFEST_FILE_NAME,
  },
];

/**
 * The plugin id pattern Kimi Code validates the manifest `name` against.
 *
 * @see https://moonshotai.github.io/kimi-code/en/customization/plugins.html#plugin-manifest
 */
const KIMI_CODE_PLUGIN_NAME_PATTERN = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*(@[A-Za-z0-9_-]+)?$/;

export type KimiCodePluginManifestPath = SharedWritePath & { exists: boolean };

/**
 * The manifest Kimi Code would read for the plugin at `outputRoot`: the root
 * `kimi.plugin.json` when it exists, otherwise an existing
 * `.kimi-plugin/plugin.json`, otherwise a new `kimi.plugin.json`. Writing into
 * the manifest Kimi actually reads keeps a hand-written `.kimi-plugin/plugin.json`
 * from being shadowed by a new root file.
 */
export async function resolveKimiCodePluginManifestPath(
  outputRoot: string,
): Promise<KimiCodePluginManifestPath> {
  for (const [index, path] of KIMI_CODE_PLUGIN_MANIFEST_PATHS.entries()) {
    if (await fileExists(join(outputRoot, path.relativeDirPath, path.relativeFilePath))) {
      for (const other of KIMI_CODE_PLUGIN_MANIFEST_PATHS.slice(index + 1)) {
        recordPassedOver(join(outputRoot, other.relativeDirPath, other.relativeFilePath));
      }
      return { ...path, exists: true };
    }
  }
  return { ...KIMI_CODE_PLUGIN_PRIMARY_MANIFEST_PATH, exists: false };
}

/**
 * The generated content for one manifest key. When the plugin has no manifest
 * yet, the file Rulesync creates also needs the required `name`, so the plugin
 * directory's name is used when it is a valid plugin id; otherwise Rulesync
 * warns, and the user adds the `name` by hand. An existing manifest only ever
 * has the owned key merged into it (see {@link mergeKimiCodePluginManifestKey}).
 */
export function buildKimiCodePluginManifestContent({
  outputRoot,
  manifestPath,
  key,
  value,
  logger,
}: {
  outputRoot: string;
  manifestPath: KimiCodePluginManifestPath;
  key: "mcpServers" | "hooks";
  value: unknown;
  logger?: Logger;
}): string {
  if (manifestPath.exists) {
    return JSON.stringify({ [key]: value }, null, 2);
  }
  // Nothing to contribute: an empty payload, so no manifest is created for it.
  if (isEmptyManifestValue(value)) {
    return "{}";
  }
  const name = basename(resolve(outputRoot));
  const validName = KIMI_CODE_PLUGIN_NAME_PATTERN.test(name);
  if (!validName) {
    warnWithFallback(
      logger,
      `Kimi Code plugin: ${KIMI_CODE_PLUGIN_MANIFEST_FILE_NAME} is created without a "name", because the plugin directory name "${name}" is not a valid Kimi plugin id. Add a "name" to it by hand; Kimi requires one.`,
    );
  }
  return JSON.stringify({ ...(validName && { name }), [key]: value }, null, 2);
}

/**
 * Merge the one manifest key a feature owns into the existing manifest,
 * keeping every other key (`name`, `skills`, `systemPromptPath`, ...) as
 * written. An empty value removes the key, so a source with no servers or
 * hooks leaves no empty `mcpServers` / `hooks` behind.
 */
export function mergeKimiCodePluginManifestKey({
  existingContent,
  generatedContent,
  key,
  feature,
  relativeDirPath,
  relativeFilePath,
}: {
  existingContent: string;
  generatedContent: string;
  key: "mcpServers" | "hooks";
  feature: Feature;
  relativeDirPath: string;
  relativeFilePath: string;
}): string {
  const generated = parseSharedConfig({ format: "json", fileContent: generatedContent })[key];
  return applySharedConfigPatch({
    fileKey: sharedConfigFileKey({ relativeDirPath, relativeFilePath }),
    feature,
    existingContent,
    patch: { [key]: isEmptyManifestValue(generated) ? undefined : generated },
    filePath: join(relativeDirPath, relativeFilePath),
  });
}

function isEmptyManifestValue(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) && value.length === 0) ||
    (isRecord(value) && Object.keys(value).length === 0)
  );
}
