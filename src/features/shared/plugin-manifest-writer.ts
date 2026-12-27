import { warnIfWriteFollowsLink } from "../../types/feature-processor.js";
import { quoteForLog, stripControlCharacters } from "../../utils/control-characters.js";
import { writeFileContent } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { warnOnceWithFallback } from "../../utils/logger.js";
import { recordPreviewWrite } from "../../utils/preview-write-overlay.js";
import type { FeatureGenerateResult } from "../../utils/result.js";

/**
 * Lower-case a directory name and turn `_` into `-` (collapsing repeated and
 * trimming edge hyphens), so `My_Plugin` becomes `my-plugin`.
 */
export function toKebabCasePluginName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[-_]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * A recorder of the plugin name each manifest of one run carries (written or
 * already on disk), warning once when two manifests name the same plugin
 * (`My_Plugin` and `my-plugin`, or a hand-written `name` matching a derived
 * one), since the plugins then collide in the tool.
 */
export function createPluginNameCollisionTracker({
  logger,
  toolName,
}: {
  logger: Logger;
  toolName: string;
}): (params: { name: string; manifestPath: string }) => void {
  const seenNames = new Map<string, string>();
  return ({ name, manifestPath }) => {
    const previousPath = seenNames.get(name);
    if (previousPath === undefined) {
      seenNames.set(name, manifestPath);
      return;
    }
    warnOnceWithFallback(
      logger,
      `The ${toolName} plugin manifests ${quoteForLog(manifestPath)} and ` +
        `${quoteForLog(previousPath)} both name the plugin ${quoteForLog(name)}, so the plugins ` +
        `collide in ${toolName}. Rename one of the directories or set a distinct "name" by hand.`,
    );
  };
}

/**
 * Write a generated plugin manifest, warning when the path goes through a
 * link, or only log the write under `--dry-run`/`--check`. The caller has
 * already refused a target outside the output root.
 */
export async function writePluginManifest({
  logger,
  outputRoot,
  filePath,
  content,
  dryRun,
}: {
  logger: Logger;
  outputRoot: string;
  filePath: string;
  content: string;
  dryRun: boolean;
}): Promise<void> {
  await warnIfWriteFollowsLink({ logger, rootPath: outputRoot, targetPath: filePath });
  if (dryRun) {
    logger.info(`[DRY RUN] Would write: ${stripControlCharacters(filePath)}`);
    recordPreviewWrite({ filePath, content });
    return;
  }
  await writeFileContent(filePath, content);
}

/**
 * The generate result of the plugin manifests written, and refused, in a run. A
 * refused one is not up to date, so it counts as a difference. A manifest is
 * derived from the output root, not from a `.rulesync/` source, so it has no
 * source that could fail to load.
 */
export function toPluginManifestResult(
  paths: string[],
  refusedPaths: string[] = [],
): FeatureGenerateResult {
  return {
    count: paths.length,
    paths,
    ...(refusedPaths.length > 0 && { refusedPaths }),
    hasDiff: paths.length + refusedPaths.length > 0,
    sourceLoadFailed: false,
  };
}

/** The plugin manifest results of several targets, summed into one. */
export function mergePluginManifestResults(
  results: readonly FeatureGenerateResult[],
): FeatureGenerateResult {
  const refusedPaths = results.flatMap((result) => result.refusedPaths ?? []);
  return {
    count: results.reduce((sum, result) => sum + result.count, 0),
    paths: results.flatMap((result) => result.paths),
    ...(refusedPaths.length > 0 && { refusedPaths }),
    hasDiff: results.some((result) => result.hasDiff),
    sourceLoadFailed: results.some((result) => result.sourceLoadFailed),
  };
}
