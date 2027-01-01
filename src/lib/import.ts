import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";

import { Config, getRulesFeatureOptions } from "../config/config.js";
import { RULESYNC_RELATIVE_DIR_PATH } from "../constants/rulesync-paths.js";
import { ChecksProcessor } from "../features/checks/checks-processor.js";
import { withCommandSourceCache } from "../features/commands/command-source-cache.js";
import { CommandsProcessor } from "../features/commands/commands-processor.js";
import { HooksProcessor } from "../features/hooks/hooks-processor.js";
import { RulesyncHooks } from "../features/hooks/rulesync-hooks.js";
import { IgnoreProcessor } from "../features/ignore/ignore-processor.js";
import { McpProcessor } from "../features/mcp/mcp-processor.js";
import { RulesyncMcp } from "../features/mcp/rulesync-mcp.js";
import { ModelsProcessor } from "../features/models/models-processor.js";
import { warnUnreadOpencodeJson } from "../features/opencode-config.js";
import { PermissionsProcessor } from "../features/permissions/permissions-processor.js";
import {
  type KeptBlock,
  type PermissionCategoryScope,
  type PermissionsImportBaseline,
  RulesyncPermissions,
} from "../features/permissions/rulesync-permissions.js";
import { ToolPermissions } from "../features/permissions/tool-permissions.js";
import { RulesProcessor } from "../features/rules/rules-processor.js";
import { serializeSharedConfig } from "../features/shared/shared-config-gateway.js";
import { SkillsProcessor } from "../features/skills/skills-processor.js";
import { SubagentsProcessor } from "../features/subagents/subagents-processor.js";
import { WorkflowsProcessor } from "../features/workflows/workflows-processor.js";
import type { FeatureProcessor } from "../types/feature-processor.js";
import type { Feature } from "../types/features.js";
import { ErrorCodes } from "../types/json-output.js";
import type { PermissionAction } from "../types/permissions.js";
import type { RulesyncFile, RulesyncFileParams } from "../types/rulesync-file.js";
import type { ToolFile } from "../types/tool-file.js";
import type { ToolTarget } from "../types/tool-targets.js";
import { checkCodexHomeForRun } from "../utils/codex-home.js";
import { stripControlCharacters } from "../utils/control-characters.js";
import { formatError } from "../utils/error.js";
import { fileExists, isSameOrAncestorIncludingLinks, readFileContent } from "../utils/file.js";
import type { Logger } from "../utils/logger.js";
import {
  assertPluginRootSafe,
  formatPackagingTargetGlobalMessage,
  isPackagingToolTarget,
} from "../utils/plugin-root.js";
import { withReadConfinement } from "../utils/read-confinement.js";
import type { FeatureCounts } from "../utils/result.js";
import {
  resolveRulesyncSourceWritePath,
  type RulesyncSourceSettablePaths,
} from "../utils/rulesync-source-path.js";
import {
  collectToolLoadFailures,
  hasToolLoadFailure,
  type ToolLoadFailure,
  withReportedLoadError,
} from "../utils/tool-load-failure.js";
import { resolveToolOutputRoot } from "../utils/tool-output-root.js";
import { isRecord } from "../utils/type-guards.js";
import { claimWarnOnce, recordRunFeatures, resetRunWarningState } from "../utils/warned-once.js";
import { loadInsideOutputRoot } from "./tool-file-containment.js";

async function applyRulesyncSourcePath<T extends RulesyncFile>({
  files,
  paths,
  sourceClass,
}: {
  files: T[];
  paths: RulesyncSourceSettablePaths;
  sourceClass: new (params: RulesyncFileParams) => T;
}): Promise<T[]> {
  const first = files[0];
  if (!first) {
    return files;
  }

  const destinationOutputRoot = first.getOutputRoot();
  const destination = await resolveRulesyncSourceWritePath({
    outputRoot: destinationOutputRoot,
    paths,
  });
  return files.map(
    (file) =>
      new sourceClass({
        outputRoot: destinationOutputRoot,
        relativeDirPath: destination.relativeDirPath,
        relativeFilePath: destination.relativeFilePath,
        fileContent: file.getFileContent(),
        validate: true,
      }),
  );
}

export type ImportResult = FeatureCounts & {
  /** The tool files that would not load; absent when every file loaded. */
  loadFailures?: ToolLoadFailure[];
};

function getConfiguredOutputRoot({ config, tool }: { config: Config; tool: ToolTarget }): string {
  return config.getOutputRoots(tool)[0] ?? ".";
}

function getToolOutputRoot({
  config,
  tool,
  feature,
}: {
  config: Config;
  tool: ToolTarget;
  feature: Feature;
}): string {
  return resolveToolOutputRoot({
    outputRoot: getConfiguredOutputRoot({ config, tool }),
    toolTarget: tool,
    feature,
    global: config.getGlobal(),
  });
}

/** The directory whose `.rulesync/` receives the sources of this import. */
function getImportDestinationRoot({ config, tool }: { config: Config; tool: ToolTarget }): string {
  return config.getGlobal() ? getConfiguredOutputRoot({ config, tool }) : process.cwd();
}

/**
 * The source tree an import writes to: `~/.rulesync` in global mode, else
 * `.rulesync` in the current working directory.
 */
export function getImportDestination(params: { config: Config; tool: ToolTarget }): string {
  return join(getImportDestinationRoot(params), RULESYNC_RELATIVE_DIR_PATH);
}

/** Whether one of `inputRoots` is `destination` on disk, links followed. */
async function inputRootsIncludeDestination(
  inputRoots: readonly string[],
  destination: string,
): Promise<boolean> {
  const [realDestination, ...realRoots] = await Promise.all(
    [destination, ...inputRoots].map((path) => realpath(path).catch(() => path)),
  );
  return realRoots.some((root) => root === realDestination);
}

/**
 * Warn, once per run, when a global import writes to a source tree that
 * `generate` would not read in the current directory. Generating there would
 * not see the imported sources, and with `delete` it would remove the tool
 * files they came from.
 *
 * It never suggests `--input-roots`: that replaces the sources read now, and
 * even with both listed, the imported hooks and permissions files would
 * replace the existing ones as a whole.
 */
function warnIfGenerateReadsElsewhere({
  config,
  tool,
  logger,
}: {
  config: Config;
  tool: ToolTarget;
  logger: Logger;
}): void {
  if (!config.getGlobal()) {
    return;
  }
  const destination = getImportDestination({ config, tool });
  const inputRoots = config.getInputRoots();
  const isRead = inputRoots.some(
    (root) =>
      isSameOrAncestorIncludingLinks({ ancestor: root, descendant: destination }) &&
      isSameOrAncestorIncludingLinks({ ancestor: destination, descendant: root }),
  );
  if (isRead) {
    return;
  }
  const readRoots = inputRoots.map((root) => stripControlCharacters(root)).join(", ");
  const home = getImportDestinationRoot({ config, tool });
  const isOrdinaryProject =
    !config.isConfigFileGlobal() && resolve(home) !== resolve(process.cwd());
  const message = isOrdinaryProject
    ? `The imported sources are in ${destination}, which \`rulesync generate\` does not read in the current directory. ` +
      `Run \`rulesync generate --global\` from ${home} to use them. ` +
      `With 'delete' enabled, a global generate in the current directory would remove the tool files just imported.`
    : `The imported sources are in ${destination}, but \`rulesync generate\` in the current directory reads ${readRoots}. ` +
      `Before running it, move the imported files there, merging the hooks, permissions, mcp and ignore files by hand. ` +
      `With 'delete' enabled, it would otherwise remove the tool files just imported. Check with \`rulesync generate --dry-run\` first.`;
  if (claimWarnOnce(message)) {
    logger.warn(message);
  }
}

/**
 * Send the converted rulesync sources to `.rulesync/` in the current working
 * directory. `--output-root` names where the tool files are read; the sources
 * always belong to the project, where `generate` reads them (packaging targets
 * included: their output root is the plugin directory).
 *
 * In global mode every source goes to the configured output root, the home
 * directory, whichever root the adapter chose. Some adapters name the current
 * directory, and a tool home override (such as `CLAUDE_CONFIG_DIR`) relocates
 * the tool's own files, not the `.rulesync/` sources imported out of them.
 */
function toImportDestination<T extends { withOutputRoot(outputRoot: string): T }>({
  items,
  config,
  tool,
  logger,
}: {
  items: T[];
  config: Config;
  tool: ToolTarget;
  logger: Logger;
}): T[] {
  // Here rather than from the counts, which are 0 when an earlier import
  // already wrote the same sources.
  if (items.length > 0) {
    warnIfGenerateReadsElsewhere({ config, tool, logger });
  }
  const destination = getImportDestinationRoot({ config, tool });
  return items.map((item) => item.withOutputRoot(destination));
}

type ImportParams = { config: Config; tool: ToolTarget; logger: Logger };

/**
 * Run {@link warnUnreadOpencodeJson} on what the import itself may read: at
 * project scope a link that leads out of the output root reads as missing, as
 * it does in {@link loadInsideOutputRoot}. Nothing is said about a refused
 * path here, because the feature loads report the ones they come across.
 */
async function warnUnreadOpencodeJsonInsideOutputRoot({
  config,
  tool,
  logger,
}: ImportParams): Promise<void> {
  const global = config.getGlobal();
  const outputRoot = getToolOutputRoot({ config, tool, feature: "mcp" });
  const check = (): Promise<void> =>
    warnUnreadOpencodeJson({
      tool,
      features: config.getFeatures(tool),
      outputRoot,
      global,
      logger,
    });
  if (global) {
    await check();
    return;
  }
  await withReadConfinement({ rootPath: outputRoot, onRefused: () => {}, operation: check });
}

/**
 * Import configuration files from AI tools. A file that would not load does not
 * stop the rest: it is reported and listed in `loadFailures`.
 */
export async function importFromTool(params: ImportParams): Promise<ImportResult> {
  const { result, failures } = await collectToolLoadFailures({
    operation: () => importFeatures(params),
    tool: params.tool,
    participle: "imported",
    errorCode: ErrorCodes.IMPORT_FAILED,
    logger: params.logger,
  });
  return failures.length > 0 ? { ...result, loadFailures: failures } : result;
}

async function importFeatures(params: ImportParams): Promise<FeatureCounts> {
  const { config, tool, logger } = params;

  // "Once per run" means once per import, not once per process: the MCP server
  // and `--watch` keep one process alive across many runs, and a warning that
  // still applies has to be said again.
  resetRunWarningState();
  recordRunFeatures(tool, config.getFeatures(tool));

  // Import takes exactly one tool, so a packaging target in global mode has
  // nothing left to import; reject it before the plugin root safety check
  // walks the home directory.
  if (config.getGlobal() && isPackagingToolTarget(tool)) {
    throw new Error(formatPackagingTargetGlobalMessage(tool));
  }

  checkCodexHomeForRun({
    global: config.getGlobal(),
    toolTargets: [tool],
    getFeatures: () => config.getFeatures(tool),
    logger,
  });

  await assertPluginRootSafe({
    toolTarget: tool,
    outputRoot: getConfiguredOutputRoot({ config, tool }),
  });

  await warnUnreadOpencodeJsonInsideOutputRoot({ config, tool, logger });

  const rulesCount = await importRulesCore({ config, tool, logger });
  const ignoreCount = await runFeatureImport({
    config,
    tool,
    logger,
    strategy: IGNORE_IMPORT_STRATEGY,
  });
  const mcpCount = await runFeatureImport({ config, tool, logger, strategy: MCP_IMPORT_STRATEGY });
  const modelsCount = await runFeatureImport({
    config,
    tool,
    logger,
    strategy: MODELS_IMPORT_STRATEGY,
  });
  const commandsCount = await runFeatureImport({
    config,
    tool,
    logger,
    strategy: COMMANDS_IMPORT_STRATEGY,
  });
  const subagentsCount = await runFeatureImport({
    config,
    tool,
    logger,
    strategy: SUBAGENTS_IMPORT_STRATEGY,
  });
  const skillsCount = await importSkillsCore({ config, tool, logger });
  const hooksCount = await runFeatureImport({
    config,
    tool,
    logger,
    strategy: HOOKS_IMPORT_STRATEGY,
  });
  const permissionsCount = await runFeatureImport({
    config,
    tool,
    logger,
    strategy: PERMISSIONS_IMPORT_STRATEGY,
  });
  const checksCount = await runFeatureImport({
    config,
    tool,
    logger,
    strategy: CHECKS_IMPORT_STRATEGY,
  });
  const workflowsCount = await runFeatureImport({
    config,
    tool,
    logger,
    strategy: WORKFLOWS_IMPORT_STRATEGY,
  });

  return {
    rulesCount,
    ignoreCount,
    mcpCount,
    modelsCount,
    commandsCount,
    subagentsCount,
    skillsCount,
    hooksCount,
    permissionsCount,
    checksCount,
    workflowsCount,
  };
}

async function importRulesCore(params: {
  config: Config;
  tool: ToolTarget;
  logger: Logger;
}): Promise<number> {
  const { config, tool, logger } = params;

  if (!config.getFeatures(tool).includes("rules")) {
    return 0;
  }

  const global = config.getGlobal();

  const supportedTargets = RulesProcessor.getToolTargets({ global });

  if (!supportedTargets.includes(tool)) {
    return 0;
  }

  const outputRoot = getToolOutputRoot({ config, tool, feature: "rules" });
  const baseParams = {
    outputRoot,
    toolTarget: tool,
    global,
    logger,
    // Under `preserveUnmanagedRuleContent`, only the fenced part of a root
    // rule file is imported; the hand-written rest stays in the file.
    preserveUnmanagedContent: config.getPreserveUnmanagedRuleContent(),
  };
  const rulesProcessor = new RulesProcessor(baseParams);

  const loadedToolFiles = await loadInsideOutputRoot({
    outputRoot,
    global,
    feature: "rules",
    operation: "import",
    logger,
    load: () => rulesProcessor.loadToolFiles(),
  });
  if (loadedToolFiles.length === 0) {
    if (!hasToolLoadFailure("rules")) {
      logger.warn(`No rule files found for ${tool}. Skipping import.`);
    }
    return 0;
  }

  // The duplication checks predict where generate writes the existing
  // rulesync rules, so they need generate's configuration; the import itself
  // keeps the plain processor above. In global mode the existing rules are
  // the ones in the import destination, whatever the current directory is. A
  // failure (e.g. a malformed rule in another input root) must not abort the
  // import.
  let duplicationCheckProcessor: RulesProcessor | undefined;
  try {
    duplicationCheckProcessor = new RulesProcessor({
      ...baseParams,
      inputRoots: global ? [getImportDestination({ config, tool })] : config.getInputRoots(),
      deriveSubprojectPathFromGlobs: config.getDeriveSubprojectPathFromGlobs(),
      featureOptions: getRulesFeatureOptions(config, tool),
    });
    await duplicationCheckProcessor.warnForFoldImportDuplicationRisk();
  } catch (error) {
    logger.warn(`Skipped the ${tool} import duplication check: ${formatError(error)}`);
  }
  // Drops a file whose import would duplicate existing rules (Claude Code's
  // `loop.md`). On failure every loaded file is imported unchecked.
  let toolFiles = loadedToolFiles;
  try {
    if (duplicationCheckProcessor === undefined) {
      throw new Error("the rules configuration could not be read");
    }
    toolFiles = await duplicationCheckProcessor.dropImportsDuplicatingSourceRules(toolFiles);
  } catch (error) {
    logger.warn(
      `Skipped the ${tool} check for imported files that duplicate existing rules: ${formatError(error)}. Every file was imported unchecked, so a file generate writes from several rules (such as Claude Code's .claude/loop.md) may now duplicate their content on the next generate; review the imported rules before generating again.`,
    );
  }

  const rulesyncFiles = toImportDestination({
    items: await withReportedLoadError({
      feature: "rules",
      message: "Failed to import rules",
      logger,
      operation: () => rulesProcessor.convertToolFilesToRulesyncFiles(toolFiles),
    }),
    config,
    tool,
    logger,
  });
  const { count: writtenCount } = await rulesProcessor.writeAiFiles(rulesyncFiles);

  if (config.getVerbose() && writtenCount > 0) {
    logger.success(`Created ${writtenCount} rule files`);
  }

  return writtenCount;
}

async function importSkillsCore(params: {
  config: Config;
  tool: ToolTarget;
  logger: Logger;
}): Promise<number> {
  const { config, tool, logger } = params;

  if (!config.getFeatures(tool).includes("skills")) {
    return 0;
  }

  const global = config.getGlobal();

  const supportedTargets = SkillsProcessor.getToolTargets({ global });

  if (!supportedTargets.includes(tool)) {
    return 0;
  }

  const outputRoot = getToolOutputRoot({ config, tool, feature: "skills" });
  const inputRoots = config.getInputRoots();
  const destination = getImportDestination({ config, tool });
  // Read to tell a skill directory a command generated from a skill: the
  // sources generate reads and, as commands may just have been imported there,
  // the tree this import writes to (`~/.rulesync` in global mode).
  const ownershipRoots = (await inputRootsIncludeDestination(inputRoots, destination))
    ? [inputRoots]
    : [inputRoots, [destination]];
  const skillsProcessor = new SkillsProcessor({
    outputRoot,
    inputRoots,
    toolTarget: tool,
    global,
    flattenedCommandNaming: config.getFlattenedCommandNaming(),
    logger,
  });

  const toolDirs = await loadInsideOutputRoot({
    outputRoot,
    global,
    feature: "skills",
    operation: "import",
    logger,
    // Loading writes nothing, so the commands stay as read. The commands import
    // of this run is done by now.
    load: () => withCommandSourceCache(() => skillsProcessor.loadToolDirs({ ownershipRoots })),
  });
  if (toolDirs.length === 0) {
    if (hasToolLoadFailure("skills")) {
      return 0;
    }
    const skippedCount = skillsProcessor.getSkippedDirCount();
    logger.warn(
      skippedCount > 0
        ? `No skills to import for ${tool}: every skill directory found (${skippedCount}) was ` +
            "generated from a command or belongs to another feature. Skipping import."
        : `No skill directories found for ${tool}. Skipping import.`,
    );
    return 0;
  }

  const rulesyncDirs = toImportDestination({
    items: await withReportedLoadError({
      feature: "skills",
      message: "Failed to import skills",
      logger,
      operation: () => skillsProcessor.convertToolDirsToRulesyncDirs(toolDirs),
    }),
    config,
    tool,
    logger,
  });
  const { count: writtenCount } = await skillsProcessor.writeAiDirs(rulesyncDirs);

  if (config.getVerbose() && writtenCount > 0) {
    logger.success(`Created ${writtenCount} skill directories`);
  }

  return writtenCount;
}

/**
 * What the import reads back from a generate of the existing document, as it
 * is (`full`) and without the tool's own `permission` block (`shared`), for
 * `RulesyncPermissions.mergeImportedJson`; `undefined` when either cannot be
 * worked out, which leaves the merge to compare with the shared block itself.
 */
async function readBackPermissionsBaseline({
  processor,
  existing,
  withContent,
  tool,
}: {
  processor: PermissionsProcessor | undefined;
  existing: Record<string, unknown>;
  withContent: (fileContent: string) => RulesyncPermissions;
  tool: ToolTarget;
}): Promise<PermissionsImportBaseline | undefined> {
  if (processor === undefined) {
    return undefined;
  }
  let fullScope: PermissionsImportBaseline["fullScope"];
  const readBack = (
    json: Record<string, unknown>,
    onCategoryScope?: (categoryScope: (category: string) => PermissionCategoryScope) => void,
  ) =>
    processor.readBackGenerated({
      rulesyncPermissions: withContent(JSON.stringify(json)),
      ...(onCategoryScope && { onCategoryScope }),
    });
  const generated = await readBack(existing, (categoryScope) => {
    fullScope = categoryScope;
  });
  const sharedOnly = await readBack(
    RulesyncPermissions.withoutToolScopedPermission({ json: existing, toolTarget: tool }),
  );
  const full = generated?.permission;
  const shared = sharedOnly?.permission;
  if (full === undefined || shared === undefined) return undefined;
  const block: unknown = generated?.[tool];
  return { full, fullBlock: isRecord(block) ? block.permission : undefined, fullScope, shared };
}

/**
 * Check the merged document against what a generate of it reads back: the
 * keys the import wrote into the tool's block that only read back the merged
 * shared rules are left out (`RulesyncPermissions.withoutReadBackBlockKeys`),
 * and a restriction the tool's files have that the merged document would no
 * longer give the tool is put back (`RulesyncPermissions.keepToolRestrictions`).
 * Both read back the document after the import, so a rule derived from one
 * the import changed is judged against what the change gives. Without a
 * read-back the merged document is returned as it is.
 */
async function settleAgainstReadBack({
  merged,
  existing,
  imported,
  processor,
  withContent,
  categoryScope,
  tool,
  logger,
}: {
  merged: Record<string, unknown>;
  existing: Record<string, unknown>;
  imported: unknown;
  processor: PermissionsProcessor | undefined;
  withContent: (fileContent: string) => RulesyncPermissions;
  categoryScope: ((category: string) => PermissionCategoryScope) | undefined;
  tool: ToolTarget;
  logger: Logger;
}): Promise<Record<string, unknown>> {
  if (processor === undefined) {
    return merged;
  }
  let readBackScope: ((category: string) => PermissionCategoryScope) | undefined;
  const readBack = (json: Record<string, unknown>, withCategories = false) =>
    processor.readBackGenerated({
      rulesyncPermissions: withContent(JSON.stringify(json)),
      withCategories,
      onCategoryScope: (scope) => {
        readBackScope = scope;
      },
    });
  const sharedReadBack = await readBack(
    RulesyncPermissions.withoutToolScopedPermission({ json: merged, toolTarget: tool }),
    true,
  );
  const pruned =
    sharedReadBack === undefined
      ? merged
      : RulesyncPermissions.withoutReadBackBlockKeys({
          document: merged,
          existing,
          readBack: sharedReadBack,
          toolTarget: tool,
        });
  const fullReadBack = await readBack(pruned);
  return fullReadBack === undefined
    ? pruned
    : RulesyncPermissions.keepToolRestrictions({
        document: pruned,
        imported,
        readBack: fullReadBack,
        readBackScope,
        toolTarget: tool,
        categoryScope,
        logger,
      });
}

/**
 * Fold each imported permissions document into the canonical file already on
 * disk (see `RulesyncPermissions.mergeImportedJson`), so importing from one
 * tool keeps the categories an earlier import from another tool produced. The
 * existing file is validated first: one that cannot be read is an error rather
 * than something to overwrite. Comments in a JSONC source are kept wherever
 * the edit allows.
 */
async function mergeIntoExistingPermissions({
  files,
  keptBlock,
  addedRestrictions,
  lastMatchKeyOrder,
  categoryScope,
  processor,
  tool,
  logger,
}: {
  files: RulesyncFile[];
  keptBlock: KeptBlock;
  addedRestrictions: Record<string, Record<string, PermissionAction>>;
  lastMatchKeyOrder: readonly string[] | undefined;
  categoryScope: ((category: string) => PermissionCategoryScope) | undefined;
  processor: PermissionsProcessor | undefined;
  tool: ToolTarget;
  logger: Logger;
}): Promise<RulesyncFile[]> {
  const first = files[0];
  if (!first || !(await fileExists(first.getFilePath()))) {
    return files;
  }

  const withContent = (fileContent: string): RulesyncPermissions =>
    new RulesyncPermissions({
      outputRoot: first.getOutputRoot(),
      relativeDirPath: first.getRelativeDirPath(),
      relativeFilePath: first.getRelativeFilePath(),
      fileContent,
      validate: true,
    });

  const existingContent = await readFileContent(first.getFilePath());
  let existing: Record<string, unknown>;
  try {
    existing = withContent(existingContent).getJson();
  } catch (error) {
    throw new Error(
      `Cannot merge imported permissions into ${first.getRelativePathFromCwd()}: the existing file is invalid (${formatError(error)}). Fix or remove it, then import again.`,
      { cause: error },
    );
  }

  const baseline = await readBackPermissionsBaseline({
    processor,
    existing,
    withContent,
    tool,
  });
  const merged = files.reduce(
    (document, file) =>
      file instanceof RulesyncPermissions
        ? RulesyncPermissions.mergeImportedJson({
            existing: document,
            imported: file.getJson(),
            toolTarget: tool,
            categoryScope,
            keptBlock,
            baseline,
            addedRestrictions,
            lastMatchKeyOrder,
            logger,
          })
        : document,
    existing,
  );
  const settled = await settleAgainstReadBack({
    merged,
    existing,
    imported: files.find((file) => file instanceof RulesyncPermissions)?.getJson(),
    processor,
    withContent,
    categoryScope,
    tool,
    logger,
  });
  const fileContent = serializeSharedConfig({
    format: "jsonc",
    document: settled,
    existingContent,
    // The merge decided the order of these for a tool that reads its rules in
    // order; for any other tool the file's own order (and comments) stays.
    orderedKeys: lastMatchKeyOrder === undefined ? [] : ["permission", tool],
    filePath: first.getRelativePathFromCwd(),
    logger,
  });
  return [withContent(fileContent)];
}

type ImportStrategy = {
  feature: Feature;
  getToolTargets: (global: boolean) => readonly ToolTarget[];
  /**
   * Targets whose files can be read back. A target outside this list but
   * inside `getToolTargets` gets `Import is not supported for <tool>
   * <label>. Skipping.`
   */
  importable?: { getToolTargets: (global: boolean) => readonly ToolTarget[]; label: string };
  createProcessor: (params: {
    config: Config;
    tool: ToolTarget;
    global: boolean;
    logger: Logger;
  }) => FeatureProcessor;
  /**
   * The output root `createProcessor` reads the tool files under, which the
   * load is confined to. Defaults to the tool's own output root.
   */
  getOutputRoot?: (params: { config: Config; tool: ToolTarget }) => string;
  /** Used in `No <missingLabel> found for <tool>. Skipping import.` */
  missingLabel: string;
  /** Rewrites the converted rulesync files before they are written. */
  postConvert?: (params: {
    files: RulesyncFile[];
    toolFiles: ToolFile[];
    processor: FeatureProcessor;
    tool: ToolTarget;
    logger: Logger;
  }) => Promise<RulesyncFile[]>;
  /** Logged in verbose mode, before the count, whether or not anything was written. */
  verboseSummary?: (toolFileCount: number) => string;
  /** Used in `Created <count> <createdLabel>`. */
  createdLabel: string;
};

/**
 * Import one file-based feature from `tool`: check the feature is enabled and
 * the tool supports it, load the tool files, convert them to rulesync files
 * and write them.
 */
async function runFeatureImport({
  config,
  tool,
  logger,
  strategy,
}: {
  config: Config;
  tool: ToolTarget;
  logger: Logger;
  strategy: ImportStrategy;
}): Promise<number> {
  if (!config.getFeatures(tool).includes(strategy.feature)) {
    return 0;
  }

  const global = config.getGlobal();
  if (!strategy.getToolTargets(global).includes(tool)) {
    return 0;
  }

  if (strategy.importable && !strategy.importable.getToolTargets(global).includes(tool)) {
    logger.warn(`Import is not supported for ${tool} ${strategy.importable.label}. Skipping.`);
    return 0;
  }

  const processor = strategy.createProcessor({ config, tool, global, logger });

  const toolFiles = await loadInsideOutputRoot({
    outputRoot: strategy.getOutputRoot
      ? strategy.getOutputRoot({ config, tool })
      : getToolOutputRoot({ config, tool, feature: strategy.feature }),
    global,
    feature: strategy.feature,
    operation: "import",
    logger,
    load: () => processor.loadToolFiles(),
  });
  if (toolFiles.length === 0) {
    if (!hasToolLoadFailure(strategy.feature)) {
      logger.warn(`No ${strategy.missingLabel} found for ${tool}. Skipping import.`);
    }
    return 0;
  }

  // Rebased before `postConvert`, which resolves the source path and reads the
  // existing file under the files' own output root.
  const convertedFiles = toImportDestination({
    items: await withReportedLoadError({
      feature: strategy.feature,
      message: `Failed to import ${strategy.feature}`,
      logger,
      operation: () => processor.convertToolFilesToRulesyncFiles(toolFiles),
    }),
    config,
    tool,
    logger,
  });
  const rulesyncFiles = strategy.postConvert
    ? await strategy.postConvert({ files: convertedFiles, toolFiles, processor, tool, logger })
    : convertedFiles;
  const { count: writtenCount } = await processor.writeAiFiles(rulesyncFiles);

  if (config.getVerbose() && strategy.verboseSummary) {
    logger.success(strategy.verboseSummary(toolFiles.length));
  }

  if (config.getVerbose() && writtenCount > 0) {
    logger.success(`Created ${writtenCount} ${strategy.createdLabel}`);
  }

  return writtenCount;
}

const IGNORE_IMPORT_STRATEGY: ImportStrategy = {
  feature: "ignore",
  getToolTargets: (global) => IgnoreProcessor.getToolTargets({ global }),
  createProcessor: ({ config, tool, global, logger }) =>
    new IgnoreProcessor({
      outputRoot: getToolOutputRoot({ config, tool, feature: "ignore" }),
      toolTarget: tool,
      global,
      logger,
      featureOptions: config.getFeatureOptions(tool, "ignore"),
    }),
  missingLabel: "ignore files",
  verboseSummary: (toolFileCount) =>
    `Created ignore files from ${toolFileCount} tool ignore configurations`,
  createdLabel: "ignore files",
};

const MCP_IMPORT_STRATEGY: ImportStrategy = {
  feature: "mcp",
  getToolTargets: (global) => McpProcessor.getToolTargets({ global }),
  createProcessor: ({ config, tool, global, logger }) =>
    new McpProcessor({
      outputRoot: getToolOutputRoot({ config, tool, feature: "mcp" }),
      toolTarget: tool,
      global,
      logger,
    }),
  missingLabel: "MCP files",
  postConvert: ({ files }) =>
    applyRulesyncSourcePath({
      files,
      paths: RulesyncMcp.getSettablePaths(),
      sourceClass: RulesyncMcp,
    }),
  createdLabel: "MCP files",
};

const MODELS_IMPORT_STRATEGY: ImportStrategy = {
  feature: "models",
  getToolTargets: (global) => ModelsProcessor.getToolTargets({ global }),
  createProcessor: ({ config, tool, global, logger }) =>
    new ModelsProcessor({
      outputRoot: getToolOutputRoot({ config, tool, feature: "models" }),
      toolTarget: tool,
      global,
      logger,
    }),
  missingLabel: "models files",
  createdLabel: "models file(s)",
};

const COMMANDS_IMPORT_STRATEGY: ImportStrategy = {
  feature: "commands",
  getToolTargets: (global) => CommandsProcessor.getToolTargets({ global, includeSimulated: false }),
  createProcessor: ({ config, tool, global, logger }) =>
    new CommandsProcessor({
      outputRoot: getToolOutputRoot({ config, tool, feature: "commands" }),
      toolTarget: tool,
      global,
      logger,
    }),
  missingLabel: "command files",
  createdLabel: "command files",
};

const SUBAGENTS_IMPORT_STRATEGY: ImportStrategy = {
  feature: "subagents",
  // Simulated subagents have no tool files to read back.
  getToolTargets: (global) =>
    SubagentsProcessor.getToolTargets({ global, includeSimulated: false }),
  importable: {
    getToolTargets: (global) =>
      SubagentsProcessor.getToolTargets({ global, includeSimulated: false, importOnly: true }),
    label: "subagents",
  },
  createProcessor: ({ config, tool, global, logger }) =>
    new SubagentsProcessor({
      outputRoot: getToolOutputRoot({ config, tool, feature: "subagents" }),
      toolTarget: tool,
      global,
      logger,
    }),
  missingLabel: "subagent files",
  createdLabel: "subagent files",
};

const HOOKS_IMPORT_STRATEGY: ImportStrategy = {
  feature: "hooks",
  getToolTargets: (global) => HooksProcessor.getToolTargets({ global }),
  importable: {
    getToolTargets: (global) => HooksProcessor.getToolTargets({ global, importOnly: true }),
    label: "hooks",
  },
  createProcessor: ({ config, tool, global, logger }) =>
    new HooksProcessor({
      outputRoot: getToolOutputRoot({ config, tool, feature: "hooks" }),
      toolTarget: tool,
      global,
      logger,
      refuseNonBooleanFailClosed: true,
    }),
  missingLabel: "hooks files",
  postConvert: ({ files }) =>
    applyRulesyncSourcePath({
      files,
      paths: RulesyncHooks.getSettablePaths(),
      sourceClass: RulesyncHooks,
    }),
  createdLabel: "hooks file(s)",
};

const PERMISSIONS_IMPORT_STRATEGY: ImportStrategy = {
  feature: "permissions",
  getToolTargets: (global) => PermissionsProcessor.getToolTargets({ global }),
  importable: {
    getToolTargets: (global) => PermissionsProcessor.getToolTargets({ global, importOnly: true }),
    label: "permissions",
  },
  createProcessor: ({ config, tool, global, logger }) =>
    new PermissionsProcessor({
      outputRoot: getToolOutputRoot({ config, tool, feature: "permissions" }),
      toolTarget: tool,
      global,
      logger,
    }),
  missingLabel: "permissions files",
  postConvert: async ({ files, toolFiles, processor, tool, logger }) =>
    mergeIntoExistingPermissions({
      files: await applyRulesyncSourcePath({
        files,
        paths: RulesyncPermissions.getSettablePaths(),
        sourceClass: RulesyncPermissions,
      }),
      keptBlock: (blocks) =>
        Object.assign(
          {},
          ...toolFiles.map((file) =>
            file instanceof ToolPermissions ? file.getOverrideValuesNotRead(blocks) : {},
          ),
        ),
      addedRestrictions: Object.assign(
        {},
        ...toolFiles.map((file) =>
          file instanceof ToolPermissions ? file.getAddedRestrictions() : {},
        ),
      ),
      categoryScope: (() => {
        const file = toolFiles.find((candidate) => candidate instanceof ToolPermissions);
        return file === undefined
          ? undefined
          : (category: string) => file.getImportedCategoryScope(category);
      })(),
      lastMatchKeyOrder: toolFiles
        .map((file) => (file instanceof ToolPermissions ? file.getLastMatchKeyOrder() : undefined))
        .find((order) => order !== undefined),
      processor: processor instanceof PermissionsProcessor ? processor : undefined,
      tool,
      logger,
    }),
  createdLabel: "permissions file(s)",
};

const getChecksOutputRoot = ({ config }: { config: Config }): string =>
  config.getOutputRoots()[0] ?? ".";

const CHECKS_IMPORT_STRATEGY: ImportStrategy = {
  feature: "checks",
  getToolTargets: (global) => ChecksProcessor.getToolTargets({ global }),
  getOutputRoot: getChecksOutputRoot,
  createProcessor: ({ config, tool, global, logger }) =>
    new ChecksProcessor({
      outputRoot: getChecksOutputRoot({ config }),
      toolTarget: tool,
      global,
      logger,
    }),
  missingLabel: "check files",
  createdLabel: "check files",
};

const WORKFLOWS_IMPORT_STRATEGY: ImportStrategy = {
  feature: "workflows",
  getToolTargets: (global) => WorkflowsProcessor.getToolTargets({ global }),
  createProcessor: ({ config, tool, global, logger }) =>
    new WorkflowsProcessor({
      outputRoot: getToolOutputRoot({ config, tool, feature: "workflows" }),
      toolTarget: tool,
      global,
      logger,
    }),
  missingLabel: "workflow files",
  createdLabel: "workflow file(s)",
};
