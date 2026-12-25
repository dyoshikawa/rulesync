import { join } from "node:path";

import {
  HERMESAGENT_CONFIG_FILE_PATH,
  HERMESAGENT_PROJECT_PLUGINS_ENV_VAR,
} from "../../constants/hermesagent-paths.js";
import { refusesWriteOutsideRoot, warnIfWriteFollowsLink } from "../../types/feature-processor.js";
import { fileContentsEquivalent } from "../../utils/content-equivalence.js";
import {
  displayPath,
  addTrailingNewline,
  getHomeDirectory,
  readFileContentOrNull,
  writeFileContent,
} from "../../utils/file.js";
import { getHermesagentHome, getHermesagentRelativeFilePath } from "../../utils/hermesagent.js";
import type { Logger } from "../../utils/logger.js";
import { recordPreviewWrite } from "../../utils/preview-write-overlay.js";
import type { FeatureGenerateResult } from "../../utils/result.js";
import { isPlainObject } from "../../utils/type-guards.js";
import { parseSharedConfig, stringifySharedConfig } from "./shared-config-gateway.js";

const HERMES_PROJECT_PLUGIN_NAMES = [
  "rulesync-ignore",
  "rulesync-subagents",
  "rulesync-commands",
  "rulesync-checks",
] as const;

export type HermesProjectPluginName = (typeof HERMES_PROJECT_PLUGIN_NAMES)[number];

function mergeEnabledPlugins({
  existingContent,
  filePath,
  pluginNames,
}: {
  existingContent: string;
  filePath: string;
  pluginNames: readonly HermesProjectPluginName[];
}): string {
  const config = parseSharedConfig({
    format: "yaml",
    fileContent: existingContent,
    filePath,
    invalidRootPolicy: "error",
  });
  const plugins = isPlainObject(config.plugins) ? config.plugins : {};
  const disabled = Array.isArray(plugins.disabled)
    ? plugins.disabled.filter((value): value is string => typeof value === "string")
    : [];
  const conflicts = pluginNames.filter((pluginName) => disabled.includes(pluginName));

  if (conflicts.length > 0) {
    throw new Error(
      `Cannot activate Hermes project plugin(s) ${conflicts.join(", ")} because ` +
        `${filePath} explicitly lists them in plugins.disabled. Remove the conflicting ` +
        "entries or exclude those RuleSync features.",
    );
  }

  const enabled = Array.isArray(plugins.enabled) ? plugins.enabled : [];
  return stringifySharedConfig({
    format: "yaml",
    document: {
      ...config,
      plugins: {
        ...plugins,
        enabled: Array.from(new Set([...enabled, ...pluginNames])),
      },
    },
  });
}

async function writeActivationFile({
  rootPath,
  filePath,
  relativePath,
  expectedContent,
  dryRun,
  logger,
}: {
  rootPath: string;
  filePath: string;
  relativePath: string;
  expectedContent: string;
  dryRun: boolean;
  logger: Logger;
}): Promise<boolean> {
  const existingContent = await readFileContentOrNull(filePath);
  const normalizedExpected = addTrailingNewline(expectedContent);
  if (
    fileContentsEquivalent({
      filePath,
      expected: normalizedExpected,
      existing: existingContent,
    })
  ) {
    return false;
  }

  await warnIfWriteFollowsLink({ logger, rootPath, targetPath: filePath });
  if (dryRun) {
    logger.info(`[DRY RUN] Would write: ${filePath}`);
    recordPreviewWrite({ filePath, content: normalizedExpected });
  } else {
    await writeFileContent(filePath, normalizedExpected);
  }
  logger.debug(`Hermes project-plugin activation requires ${relativePath}`);
  return true;
}

export async function activateHermesProjectPlugins({
  pluginNames,
  dryRun,
  logger,
}: {
  pluginNames: readonly HermesProjectPluginName[];
  dryRun: boolean;
  logger: Logger;
}): Promise<FeatureGenerateResult> {
  if (pluginNames.length === 0) {
    return { count: 0, paths: [], hasDiff: false, sourceLoadFailed: false };
  }

  const configRoot = getHermesagentHome() ?? getHomeDirectory();
  const relativeConfigPath = getHermesagentRelativeFilePath({
    global: true,
    relativeFilePath: HERMESAGENT_CONFIG_FILE_PATH,
  });
  const configPath = join(configRoot, relativeConfigPath);
  // The same file the commands processor rewrites, guarded the same way: a
  // link planted at the config path must not send the rewrite elsewhere.
  if (await refusesWriteOutsideRoot({ logger, rootPath: configRoot, targetPath: configPath })) {
    return {
      count: 0,
      paths: [],
      refusedPaths: [displayPath({ filePath: configPath })],
      hasDiff: true,
      sourceLoadFailed: false,
    };
  }
  const existingConfig = (await readFileContentOrNull(configPath)) ?? "";
  const expectedConfig = mergeEnabledPlugins({
    existingContent: existingConfig,
    filePath: configPath,
    pluginNames,
  });
  const paths: string[] = [];

  logger.warn(
    "Hermes project plugins require explicit trust. Run Hermes from this trusted repository " +
      `with ${HERMESAGENT_PROJECT_PLUGINS_ENV_VAR}=true. RuleSync does not persist this ` +
      "global setting.",
  );

  if (
    await writeActivationFile({
      rootPath: configRoot,
      filePath: configPath,
      relativePath: relativeConfigPath,
      expectedContent: expectedConfig,
      dryRun,
      logger,
    })
  ) {
    paths.push(relativeConfigPath);
  }

  // The activation file is derived from the plugin names the caller already
  // resolved, not from a `.rulesync/` source of its own, so it has no way to
  // fail this way.
  return { count: paths.length, paths, hasDiff: paths.length > 0, sourceLoadFailed: false };
}
