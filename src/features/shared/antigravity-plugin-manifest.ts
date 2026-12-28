import { basename, join, resolve } from "node:path";

import {
  ANTIGRAVITY_PLUGIN_MANIFEST_FILE_NAME,
  ANTIGRAVITY_PLUGIN_MANIFEST_FOLDERS,
} from "../../constants/plugin-paths.js";
import { refusesWriteOutsideRoot } from "../../types/feature-processor.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { addTrailingNewline, displayPath, fileExists, readFileContent } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { warnOnceWithFallback } from "../../utils/logger.js";
import type { FeatureGenerateResult } from "../../utils/result.js";
import { isRecord } from "../../utils/type-guards.js";
import {
  createPluginNameCollisionTracker,
  toKebabCasePluginName,
  toPluginManifestResult,
  writePluginManifest,
} from "./plugin-manifest-writer.js";

// The `name` pattern from Antigravity's hosted plugin manifest schema, which the
// loader still applies.
// @see https://antigravity.google/schemas/v1/plugin.json
const ANTIGRAVITY_PLUGIN_NAME_PATTERN = /^[a-zA-Z0-9-_]+$/;

// The stricter lowercase kebab-case form the Marketplace requires. Since CLI
// 1.4.9 `agy plugin validate` warns on any other `name` and fails under
// `--strict`.
// @see https://antigravity.google/docs/build-plugins
// @see https://github.com/google-antigravity/antigravity-cli/releases/tag/1.4.9
const ANTIGRAVITY_PLUGIN_STRICT_NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * Create the `plugin.json` manifest Antigravity requires before it treats a
 * directory as a plugin, so a tree generated from scratch actually loads.
 *
 * Only the required `name` is written, derived from the plugin directory's
 * name and normalized to the lowercase kebab-case form `agy plugin validate
 * --strict` and the Marketplace require; the other manifest fields (such as
 * `description`, `version` or `author`) have no rulesync source. An existing
 * manifest is never rewritten: it may carry hand-authored fields. Its `name` is
 * read only to report a collision with another output root's name. A
 * manifest kept in one of the manifest folders counts as present too, so no
 * root stub is written next to it.
 */
export async function ensureAntigravityPluginManifests({
  outputRoots,
  dryRun,
  logger,
}: {
  outputRoots: readonly string[];
  dryRun: boolean;
  logger: Logger;
}): Promise<FeatureGenerateResult> {
  const paths: string[] = [];
  const refusedPaths: string[] = [];
  const noteName = createPluginNameCollisionTracker({ logger, toolName: "Antigravity" });

  for (const outputRoot of outputRoots) {
    const filePath = join(outputRoot, ANTIGRAVITY_PLUGIN_MANIFEST_FILE_NAME);
    const existingManifestPath = await findAntigravityPluginManifest(outputRoot);
    if (existingManifestPath !== undefined) {
      const existingName = await readManifestName(existingManifestPath);
      if (existingName !== undefined) {
        noteName({ name: existingName, manifestPath: existingManifestPath });
      }
      continue;
    }
    if (await refusesWriteOutsideRoot({ logger, rootPath: outputRoot, targetPath: filePath })) {
      refusedPaths.push(displayPath({ filePath }));
      continue;
    }

    const dirName = basename(resolve(outputRoot));
    const name = toKebabCasePluginName(dirName);
    if (
      !ANTIGRAVITY_PLUGIN_NAME_PATTERN.test(dirName) ||
      !ANTIGRAVITY_PLUGIN_STRICT_NAME_PATTERN.test(name)
    ) {
      warnOnceWithFallback(
        logger,
        `Cannot derive an Antigravity plugin name from the directory ${quoteForLog(dirName)}: it must ` +
          `contain only letters, digits, "-" and "_", and at least one letter or digit, so that it ` +
          `normalizes to ${ANTIGRAVITY_PLUGIN_STRICT_NAME_PATTERN.source}. Create ` +
          `${quoteForLog(filePath)} by hand with a valid "name".`,
      );
      continue;
    }
    if (name !== dirName) {
      warnOnceWithFallback(
        logger,
        `The Antigravity plugin directory ${quoteForLog(dirName)} is not lowercase kebab-case, ` +
          `which \`agy plugin validate --strict\` and the Marketplace reject, so ` +
          `${quoteForLog(filePath)} names the plugin ${quoteForLog(name)}.`,
      );
    }

    noteName({ name, manifestPath: filePath });

    const content = addTrailingNewline(JSON.stringify({ name }, null, 2));
    await writePluginManifest({ logger, outputRoot, filePath, content, dryRun });
    paths.push(ANTIGRAVITY_PLUGIN_MANIFEST_FILE_NAME);
  }

  return toPluginManifestResult(paths, refusedPaths);
}

async function findAntigravityPluginManifest(outputRoot: string): Promise<string | undefined> {
  const candidates = [
    join(outputRoot, ANTIGRAVITY_PLUGIN_MANIFEST_FILE_NAME),
    ...ANTIGRAVITY_PLUGIN_MANIFEST_FOLDERS.map((folder) =>
      join(outputRoot, folder, ANTIGRAVITY_PLUGIN_MANIFEST_FILE_NAME),
    ),
  ];
  for (const candidate of candidates) {
    if (await fileExists(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/** The manifest's string `name`, or `undefined` when it is unreadable or absent. */
async function readManifestName(manifestPath: string): Promise<string | undefined> {
  try {
    const parsed: unknown = JSON.parse(blankBom(await readFileContent(manifestPath)));
    return isRecord(parsed) && typeof parsed.name === "string" ? parsed.name : undefined;
  } catch {
    return undefined;
  }
}
