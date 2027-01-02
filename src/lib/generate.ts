import { basename, dirname, extname, join, resolve } from "node:path";

import { Config, getRulesFeatureOptions } from "../config/config.js";
import { AGENTSMD_RULE_FILE_NAME } from "../constants/agentsmd-paths.js";
import {
  HERMESAGENT_CHECKS_PLUGIN_MANIFEST_PATH,
  HERMESAGENT_IGNORE_PLUGIN_MANIFEST_PATH,
  HERMESAGENT_RULESYNC_COMMANDS_PLUGIN_MANIFEST_PATH,
  HERMESAGENT_RULESYNC_SUBAGENTS_PLUGIN_MANIFEST_PATH,
} from "../constants/hermesagent-paths.js";
import { RULESYNC_RELATIVE_DIR_PATH } from "../constants/rulesync-paths.js";
import { ChecksProcessor } from "../features/checks/checks-processor.js";
import { withCommandSourceCache } from "../features/commands/command-source-cache.js";
import { CommandsProcessor } from "../features/commands/commands-processor.js";
import { HooksProcessor } from "../features/hooks/hooks-processor.js";
import { IgnoreProcessor } from "../features/ignore/ignore-processor.js";
import { McpProcessor } from "../features/mcp/mcp-processor.js";
import { ModelsProcessor } from "../features/models/models-processor.js";
import {
  ClaudecodePermissions,
  convertRulesyncToClaudePermissions,
} from "../features/permissions/claudecode-permissions.js";
import { PermissionsProcessor } from "../features/permissions/permissions-processor.js";
import {
  convertRulesyncToReasonixPermissions,
  ReasonixPermissions,
  reasonixToolNamesOf,
} from "../features/permissions/reasonix-permissions.js";
import { RulesyncPermissions } from "../features/permissions/rulesync-permissions.js";
import { type ClaudecodeRulesCoTarget, RulesProcessor } from "../features/rules/rules-processor.js";
import { ensureAntigravityPluginManifests } from "../features/shared/antigravity-plugin-manifest.js";
import { ensureCodexcliPluginManifests } from "../features/shared/codexcli-plugin-manifest.js";
import { ensureCommandcodePluginManifests } from "../features/shared/commandcode-plugin-manifest.js";
import { ensureCopilotcliPluginManifests } from "../features/shared/copilotcli-plugin-manifest.js";
import {
  activateHermesProjectPlugins,
  type HermesProjectPluginName,
} from "../features/shared/hermes-project-plugin-activation.js";
import { mergePluginManifestResults } from "../features/shared/plugin-manifest-writer.js";
import {
  REASONIX_LEGACY_READ_TOOL_NAME,
  REASONIX_READ_TOOL_NAME,
} from "../features/shared/reasonix-config-table.js";
import {
  isReadDenyEntry,
  isReadRuleEntry,
  normalizeReadEntry,
  permissionsReadAskEntriesKey,
  permissionsReadDenyEntriesKey,
  permissionsReadEntriesKey,
} from "../features/shared/shared-config-gateway.js";
import { PreservedSkillNames } from "../features/skills/preserved-skill-names.js";
import { withRulesyncSkillCache } from "../features/skills/rulesync-skill-cache.js";
import { RulesyncSkill } from "../features/skills/rulesync-skill.js";
import { SkillsProcessor } from "../features/skills/skills-processor.js";
import { RulesyncSubagent } from "../features/subagents/rulesync-subagent.js";
import { SubagentsProcessor } from "../features/subagents/subagents-processor.js";
import { WorkflowsProcessor } from "../features/workflows/workflows-processor.js";
import { AiDir } from "../types/ai-dir.js";
import { AiFile } from "../types/ai-file.js";
import { DirFeatureProcessor } from "../types/dir-feature-processor.js";
import {
  FeatureProcessor,
  pickLastRootWithFile,
  resetRootShadowingWarnings,
} from "../types/feature-processor.js";
import { ALL_FEATURES, type Feature, type FeatureOptions } from "../types/features.js";
import { CLIError, ErrorCodes } from "../types/json-output.js";
import { getProcessorRegistryEntry } from "../types/processor-registry.js";
import type { RulesyncFile } from "../types/rulesync-file.js";
import { ALL_TOOL_TARGETS, type ToolTarget } from "../types/tool-targets.js";
import { intersection, uniq } from "../utils/array.js";
import { checkCodexHomeForRun } from "../utils/codex-home.js";
import { quoteForLog, stripControlCharacters } from "../utils/control-characters.js";
import { formatError } from "../utils/error.js";
import {
  directoryExists,
  fileExists,
  isFileSystemError,
  isPresentButUnresolvable,
  pathEscapesRoot,
  relativeWriteLanding,
  toPosixPath,
} from "../utils/file.js";
import { DiscardingLogger, type Logger } from "../utils/logger.js";
import {
  assertPluginRootSafe,
  PACKAGING_TARGET_GLOBAL_REASON,
  isPackagingToolTarget,
} from "../utils/plugin-root.js";
import { withPreviewWriteOverlay } from "../utils/preview-write-overlay.js";
import { type FeatureGenerateResult, writeResultHasDiff } from "../utils/result.js";
import { getRulesyncSourceCandidates } from "../utils/rulesync-source-path.js";
import { resolveToolOutputRoot } from "../utils/tool-output-root.js";
import { toStringArray } from "../utils/type-guards.js";
import {
  recordRunFeatures,
  recordRunSharedEntries,
  resetRunWarningState,
} from "../utils/warned-once.js";
import { withWriteLandingCache } from "../utils/write-landing-cache.js";
import { warnCopilotcliMcpShadowing } from "./copilotcli-mcp-shadowing.js";
import { createFoldRootOverwriteWatch } from "./fold-root-overwrite-watch.js";
import {
  createOrphanSweepPlan,
  type DeletedPath,
  type KeyOperation,
  type OrphanSweepPlan,
} from "./orphan-sweep.js";
import { buildPreviewDiffs, type FileDiff } from "./preview-diff.js";
import { runPreviewFindingLinkedSources } from "./preview-source-links.js";
import { scheduleRetiredTargetSweeps } from "./retire-targets.js";
import { deriveSharedWriteSteps } from "./shared-file-derive.js";
import { createSharedRootSelectionWatch } from "./shared-root-selection-watch.js";
import { loadSkillSweepCandidates } from "./skill-sweep-candidates.js";

/**
 * A target the user named, left out of a feature the user named, because it
 * cannot render it in this run, or left out of the whole run. A target or feature that only came from a `*`
 * wildcard is warned about but not recorded here. Each one is also warned
 * about as "... Skipping.".
 */
export type SkippedTarget = {
  /** Without control characters: the command line's names reach here unchecked. */
  target: ToolTarget;
  /**
   * Absent when the target renders nothing in this run whatever its features
   * are (an unknown target, one without an output root, a plugin packaging
   * target in global mode), which is recorded once, also when its features
   * came from `*` or from the default.
   */
  feature?: Feature;
  /**
   * Why, as the rest of a sentence that starts with the target, followed by
   * what would make it render the feature when something would.
   */
  reason: string;
};

export type GenerateResult = {
  rulesCount: number;
  rulesPaths: string[];
  ignoreCount: number;
  ignorePaths: string[];
  mcpCount: number;
  mcpPaths: string[];
  modelsCount: number;
  modelsPaths: string[];
  commandsCount: number;
  commandsPaths: string[];
  subagentsCount: number;
  subagentsPaths: string[];
  skillsCount: number;
  skillsPaths: string[];
  hooksCount: number;
  hooksPaths: string[];
  permissionsCount: number;
  permissionsPaths: string[];
  checksCount: number;
  checksPaths: string[];
  workflowsCount: number;
  workflowsPaths: string[];
  activationCount: number;
  activationPaths: string[];
  pluginManifestCount: number;
  pluginManifestPaths: string[];
  skills: RulesyncSkill[];
  hasDiff: boolean;
  /**
   * True when at least one `.rulesync/` source file could not be read. The
   * counts above cannot express it: a feature whose source failed to load
   * reports zero written files, exactly like a feature that had nothing to do.
   */
  sourceLoadFailed: boolean;
  /**
   * The features whose source could not be read, in run order. Empty exactly
   * when `sourceLoadFailed` is false.
   */
  sourceLoadFailedFeatures: GenerationStepId[];
  /**
   * The named targets a named feature was skipped for because the target
   * cannot render it (unsupported, simulated only, or the other scope only),
   * and the named targets skipped as a whole (without a `feature`), in run
   * order. Skips that came from a `*` wildcard or from the default targets and
   * features are left out. Empty when every such pair was rendered. `generate
   * --strict` fails on a non-empty list.
   */
  skippedTargets: SkippedTarget[];
  /**
   * The selected features that do not exist, such as a misspelled one, without
   * control characters. Each is warned about and generates nothing. `generate
   * --strict` fails on a non-empty list.
   */
  unknownFeatures: string[];
  /**
   * True when the `--delete` orphan sweep (or `--retire-targets`) could not
   * delete a file or directory it decided on. Each one was warned about, and
   * none is in `deletedPathsByFeature`; `hasDiff` is set, since the outputs
   * are not up to date. Never set under `--dry-run` or `--check`, which delete
   * nothing.
   */
  hasFailedRemoval: boolean;
  /**
   * The paths the `--delete` orphan sweep removed — or, under `--dry-run` and
   * `--check`, would remove — per feature, relative to the output root like
   * the `*Paths` lists above and sorted, together with the files a write
   * removed instead of writing them (with or without `--delete`): a shared
   * config file Rulesync took its last content out of, or a file whose
   * presence alone changes the tool's behavior left with an empty payload.
   * A feature that deleted nothing is absent.
   */
  deletedPathsByFeature: Partial<Record<GenerationStepId, readonly DeletedPath[]>>;
  /**
   * The keys of shared config files (see `diffSharedConfigOwnedKeys`) that
   * this run's writes added, changed or removed — or, under `--dry-run` and
   * `--check`, would — per feature, sorted by path and then key path: a key
   * Rulesync owns outright as `[key]`, a key it merges into at the deepest key
   * the write touched. A feature that touched no key is absent.
   */
  keyOperationsByFeature: Partial<Record<GenerationStepId, readonly KeyOperation[]>>;
  /**
   * The files whose write was refused (see `AiFile.describeWriteRefusal`) per
   * feature, sorted: left as they are, with a warning, although they are not
   * what this run would make them, so `hasDiff` is set and `--check` fails on
   * them. A feature that refused nothing is absent. Unlike the `*Paths` lists
   * above, each path is named the way its warning names it: relative to the
   * working directory when the file is inside it, absolute otherwise, so the
   * same file under two output roots is listed for each.
   */
  refusedPathsByFeature: Partial<
    Record<GenerationStepId | "activation" | "pluginManifest", readonly string[]>
  >;
  /**
   * Set only when `diff` was asked for: what this preview would change in each
   * file, sorted by path. The text is file content, secrets included.
   */
  diffs?: FileDiff[];
};

/**
 * The message to report when a run left some `.rulesync/` source unread, or
 * `undefined` when every source loaded.
 *
 * Both entry points need to fail on this and neither should word it its own
 * way, so the check and the sentence live together: callers branch on the
 * return value rather than on the flag, which is also why there is no "no
 * features" case to phrase — the list is non-empty whenever this returns.
 */
export function formatSourceLoadFailure(
  result: Pick<GenerateResult, "sourceLoadFailed" | "sourceLoadFailedFeatures">,
): string | undefined {
  if (!result.sourceLoadFailed || result.sourceLoadFailedFeatures.length === 0) {
    return undefined;
  }

  return `Some .rulesync source files could not be loaded, so ${result.sourceLoadFailedFeatures.join(", ")} could not be fully generated.`;
}

/**
 * The message `generate --strict` fails with when a requested target was
 * skipped for a requested feature or a requested feature does not exist, or
 * `undefined` when neither happened. The CLI and the MCP server share it so
 * both name each target and feature.
 */
export function formatStrictFailure({
  skippedTargets,
  unknownFeatures,
}: Pick<GenerateResult, "skippedTargets" | "unknownFeatures">): string | undefined {
  const sections: string[] = [];
  if (skippedTargets.length > 0) {
    const lines = skippedTargets.map(({ target, feature, reason }) =>
      feature === undefined
        ? `  - target '${target}': ${reason}`
        : `  - target '${target}', feature '${feature}': ${reason}`,
    );
    sections.push(
      `Strict mode: ${skippedTargets.length} target(s) or target/feature pair(s) you named were skipped, so their files were not generated:\n${lines.join("\n")}`,
    );
  }
  if (unknownFeatures.length > 0) {
    const names = unknownFeatures.map((feature) => `'${feature}'`);
    sections.push(
      `Strict mode: unknown feature(s) ${names.join(", ")}, for which nothing was generated.`,
    );
  }
  return sections.length > 0 ? sections.join("\n") : undefined;
}

/**
 * The deletion candidates no writer of this run claims, plus the files whose
 * removal takes out only their own feature's part
 * ({@link AiFile.removesOnlyOwnPart}): another writer of the same file has no
 * say in that part.
 */
async function rejectClaimedFiles({
  sweepPlan,
  files,
}: {
  sweepPlan: OrphanSweepPlan;
  files: AiFile[];
}): Promise<AiFile[]> {
  const unclaimed = new Set(
    await sweepPlan.rejectClaimed({ items: files, getPath: (f) => f.getFilePath() }),
  );
  return files.filter((f) => unclaimed.has(f) || f.removesOnlyOwnPart?.() === true);
}

async function processFeatureGeneration<T extends AiFile>(params: {
  config: Config;
  processor: FeatureProcessor;
  toolFiles: T[];
  sweepPlan: OrphanSweepPlan;
  skipFilePaths?: Set<string>;
}): Promise<FeatureGenerateResult> {
  const { config, processor, toolFiles, sweepPlan, skipFilePaths } = params;

  const filesToCheck =
    skipFilePaths && skipFilePaths.size > 0
      ? toolFiles.filter((f) => !skipFilePaths.has(f.getRelativePathFromCwd()))
      : toolFiles;

  let totalCount = 0;
  const allPaths: string[] = [];
  let hasDiff = false;

  const writeResult = await processor.writeAiFiles(filesToCheck);
  totalCount += writeResult.count;
  allPaths.push(...writeResult.paths);
  // A refused write counts too: the file is not what this run would make it.
  if (writeResultHasDiff(writeResult)) hasDiff = true;
  sweepPlan.recordKeyOperations(writeResult.keyOperations ?? []);
  sweepPlan.recordDeletedPaths(writeResult.deletedPaths ?? []);
  sweepPlan.recordRefusedPaths(writeResult.refusedPaths ?? []);

  // Registered even when the write was a no-op (unchanged content), a dry run, or
  // skipped for root-file ownership: what protects a path from a sibling target's
  // sweep is that this run owns it, not that these particular bytes were flushed.
  // `toolFiles` rather than `filesToCheck` for exactly that reason.
  sweepPlan.registerGenerated({
    paths: toolFiles.flatMap((f) => [f.getFilePath(), ...f.getClaimedDirPaths()]),
  });

  // A processor whose source failed to load has an incomplete picture of what
  // the run should produce, so the sweep cannot tell an orphan from a file
  // whose source it simply could not read. Leave the tree alone.
  if (config.getDelete() && processor.mayRemoveOrphans()) {
    sweepPlan.defer({
      sweep: async () => {
        const existingToolFiles = await processor.loadToolFiles({ forDeletion: true });
        // Claimed paths are dropped before the processor sees them. A processor
        // that reads `existingFiles` for something other than the orphan
        // comparison (`CommandsProcessor` checks it for the hermesagent
        // ownership marker) therefore sees the unclaimed remainder — which is
        // equivalent today, because a path this run claims is a path that
        // processor also lists in `generatedFiles`.
        const orphanCount = await processor.removeOrphanAiFiles(
          await rejectClaimedFiles({ sweepPlan, files: existingToolFiles }),
          toolFiles,
        );
        // A file that could not be deleted is not in the count, and is still
        // a change this run owes.
        return orphanCount > 0 || processor.hasFailedRemoval();
      },
      reportDeleted: () => processor.getRemovedPaths(),
      reportWritten: () => processor.getSweepWrites(),
      reportFailedRemoval: () => processor.hasFailedRemoval(),
    });
  } else {
    await claimKeptOutputs({ config, processor, sweepPlan });
  }

  return {
    count: totalCount,
    paths: allPaths,
    hasDiff,
    sourceLoadFailed: processor.hasRulesyncSourceLoadFailure(),
    generatedFilePaths: toolFiles.map((f) => f.getFilePath()),
  };
}

/**
 * Whether `aiDir` may claim everything below its directory as its own tree:
 * true only when, once every link on the way is followed, the directory lands
 * directly below its feature's output directory (`.claude/skills` for
 * `.claude/skills/foo`), and that output directory lands inside the output
 * root. A link to anything broader — the root itself, or an ancestor such as
 * `.claude` that is still inside it — would otherwise exempt every sibling
 * under that ancestor from the sweep.
 *
 * A cycle answers false, and so does a path whose links cannot be read (an
 * `EACCES` on the way): the run goes on without the tree claim, the same way the
 * sweep keeps a path it cannot follow, and the files this run wrote there stay
 * claimed by name. Today `writeAiDirs` walks the same paths first and stops the
 * run on such an error before this is reached, so the catch is defensive: it
 * keeps a claim from being the one place a link walk aborts the run. Any other
 * error is a bug and propagates.
 */
async function claimsOwnDirTree(aiDir: AiDir): Promise<boolean> {
  const outputRoot = aiDir.getOutputRoot();
  const featureDirPath = join(outputRoot, aiDir.getRelativeDirPath());
  try {
    const [featureDirFromRoot, dirFromFeatureDir] = await Promise.all([
      relativeWriteLanding({ rootPath: outputRoot, targetPath: featureDirPath }),
      relativeWriteLanding({ rootPath: featureDirPath, targetPath: aiDir.getDirPath() }),
    ]);
    if (featureDirFromRoot === null || dirFromFeatureDir === null) return false;
    return (
      !pathEscapesRoot(featureDirFromRoot) &&
      dirFromFeatureDir !== "" &&
      !pathEscapesRoot(dirFromFeatureDir) &&
      dirname(dirFromFeatureDir) === "."
    );
  } catch (error) {
    if (!isFileSystemError(error)) throw error;
    return false;
  }
}

async function processDirFeatureGeneration(params: {
  config: Config;
  processor: DirFeatureProcessor;
  toolDirs: AiDir[];
  sweepPlan: OrphanSweepPlan;
  /** The list form of `preserveUnownedSkills`, shared by every target of the run. */
  preservedSkills: PreservedSkillNames;
}): Promise<FeatureGenerateResult> {
  const { config, processor, toolDirs, sweepPlan, preservedSkills } = params;

  let totalCount = 0;
  const allPaths: string[] = [];
  let hasDiff = false;

  const writeResult = await processor.writeAiDirs(toolDirs);
  totalCount += writeResult.count;
  allPaths.push(...writeResult.paths);
  if (writeResultHasDiff(writeResult)) hasDiff = true;
  sweepPlan.recordRefusedPaths(writeResult.refusedPaths ?? []);

  // As whole trees: a directory feature owns everything it writes underneath the
  // directory, and a *file* feature's sweep can now enumerate that directory
  // (deferring the sweeps means every sweep runs after the skills step has
  // written), so claiming the directory path alone would leave `SKILL.md` and
  // its companions looking like orphans.
  //
  // Only a directory that really nests under its own name owns a whole tree.
  // `TaktSkill` overrides `getDirPath()` to drop `dirName` and return the shared
  // root every takt skill flattens into; claiming *that* as a tree would exempt
  // every sibling under the root from the sweep.
  //
  // Nor does a directory linked anywhere but directly below its feature's own
  // output directory (see `claimsOwnDirTree`): a `.claude/skills/foo -> $HOME`
  // link would otherwise claim the whole home directory, and `-> ..` all of
  // `.claude`, silencing the sweeps of everything underneath.
  //
  // The output of a source that could not be read is claimed the same way, so
  // that no feature's sweep takes it for one whose source is gone.
  const unreadableDirs = await processor.listUnreadableSourceDirs();
  const ownedTrees = [...toolDirs, ...unreadableDirs].filter((d) => d.ownsDirTree());
  const claimedTrees = await Promise.all(ownedTrees.map((d) => claimsOwnDirTree(d)));
  sweepPlan.registerGeneratedTree({
    paths: ownedTrees.filter((_, index) => claimedTrees[index]).map((d) => d.getDirPath()),
  });

  // Claim the directory and the files inside it by name as well, so a feature
  // that flattens into a shared root — and therefore gets no tree claim — still
  // has the files this run wrote protected individually.
  sweepPlan.registerGenerated({
    paths: unreadableDirs.map((d) => d.getFlatFilePath() ?? d.getDirPath()),
  });
  sweepPlan.registerGenerated({
    paths: toolDirs.flatMap((d) => {
      const dirPath = d.getDirPath();
      const mainFile = d.getMainFile();
      return [
        dirPath,
        ...(mainFile ? [join(dirPath, mainFile.name)] : []),
        ...d.getOtherFiles().map((f) => join(dirPath, f.relativeFilePathToDirPath)),
      ];
    }),
  });

  // A processor whose source failed to load has an incomplete picture of what
  // the run should produce, so the sweep cannot tell an orphan from a file
  // whose source it simply could not read. Leave the tree alone.
  if (config.getDelete() && processor.mayRemoveOrphans()) {
    // `preserveUnownedSkills` keeps every whole skill this run did not
    // generate — a directory, or a flattening tool's file — because nothing
    // records which of them an earlier run wrote: a skill another installer put
    // in a shared root and a stale one Rulesync generated look the same. The
    // in-directory sweep below still runs, since a directory this run
    // generates owns its whole tree either way. The list form keeps only the
    // skills it names, so a skill removed from `.rulesync/skills/` is still
    // swept while the named third-party ones stay.
    const preserveUnownedSkills = config.getPreserveUnownedSkills();
    sweepPlan.defer({
      sweep: async () => {
        // Every name on disk under the swept skills directories counts as
        // found, swept or not — a linked skill, a hidden one, a command's skill
        // — and so does every name this run generated, even when a preview
        // (`--dry-run`, `--check`) has not written it. A `<name>.md` counts
        // under its stem only for a tool whose skills can be flat files (see
        // `listSweepRootEntryNames`).
        if (preservedSkills.hasNames()) {
          preservedSkills.observe([
            ...toolDirs.map((d) => d.getDirName()),
            ...(await processor.listSweepRootEntryNames()),
          ]);
        }
        const orphanDirCount = preserveUnownedSkills
          ? 0
          : await processor.removeOrphanAiDirs(
              await loadSkillSweepCandidates({
                processor,
                sweepPlan,
                kind: "directory",
                preserved: preservedSkills,
              }),
              toolDirs,
            );

        // The other half of the sweep, for a tool that flattens into a shared
        // root: it contributes no directory of its own for the pass above to
        // remove, so the file it writes is what stands for it. Claims are
        // keyed on that same file path, registered by name just above.
        const orphanFileCount = preserveUnownedSkills
          ? 0
          : await processor.removeOrphanFlatFiles({
              existingFlatFiles: await loadSkillSweepCandidates({
                processor,
                sweepPlan,
                kind: "flatFile",
                preserved: preservedSkills,
              }),
              generatedDirs: toolDirs,
            });

        // The last of the three sweeps: the files left inside a directory this
        // run still generates. Neither sweep above looks there — one removes
        // whole directories that no longer correspond to an entry, the other
        // only the files a flattening tool can name — so a companion file
        // deleted from a source directory that is otherwise kept survived every
        // generate.
        //
        // Run on `toolDirs` rather than on a re-enumeration, and last, so it
        // sees the tree as this run left it: the directories the sweep above
        // deleted are gone, and nothing here has to decide again whether one of
        // them should have been. That costs one walk per generated directory
        // per target, which is why it walks only the directories this run wrote
        // rather than the whole output root.
        //
        // Files only: a directory left empty by the files it removes stays,
        // since an empty directory is not something a previous run's output can
        // be told apart from one a user made.
        const orphanInDirCount = await processor.removeOrphanFilesInAiDirs({
          generatedDirs: toolDirs,
          // Claims are consulted per file, not per tree: this sweep looks
          // inside a directory the run has claimed as a whole, so the tree
          // claim covers every candidate it could ever consider. What has to
          // survive is a file another target wrote into a root they share.
          isClaimed: (path) => sweepPlan.isGeneratedExactly({ path }),
        });

        // A directory that could not be deleted is in none of the counts, and
        // is still a change this run owes: the outputs are not up to date.
        return (
          orphanDirCount + orphanFileCount + orphanInDirCount > 0 || processor.hasFailedRemoval()
        );
      },
      reportDeleted: () => processor.getRemovedPaths(),
      reportFailedRemoval: () => processor.hasFailedRemoval(),
    });
  }

  return {
    count: totalCount,
    paths: allPaths,
    hasDiff,
    sourceLoadFailed: processor.hasRulesyncSourceLoadFailure(),
  };
}

/**
 * Claim what a processor whose sweep is held back has on disk. Another
 * processor's sweep can reach into a shared output directory and delete those files.
 */
async function claimKeptOutputs({
  config,
  processor,
  sweepPlan,
}: {
  config: Config;
  processor: FeatureProcessor;
  sweepPlan: OrphanSweepPlan;
}): Promise<void> {
  if (!config.getDelete()) return;
  const keptFiles = await processor.loadToolFiles({ forDeletion: true });
  sweepPlan.registerGenerated({ paths: keptFiles.map((file) => file.getFilePath()) });
}

// Handle special case for empty rulesync files
async function processEmptyFeatureGeneration(params: {
  config: Config;
  processor: FeatureProcessor;
  sweepPlan: OrphanSweepPlan;
  skipFilePaths?: Set<string>;
}): Promise<FeatureGenerateResult> {
  const { config, processor, sweepPlan, skipFilePaths } = params;

  const totalCount = 0;

  // A processor whose source failed to load claims no files, so the sweep would
  // read every generated file as an orphan and delete configuration the run was
  // never able to regenerate. "Could not be read" is not "no longer wanted".
  if (config.getDelete() && processor.mayRemoveOrphans()) {
    sweepPlan.defer({
      sweep: async () => {
        const existingToolFiles = await processor.loadToolFiles({ forDeletion: true });

        const filesToDelete = (
          await rejectClaimedFiles({ sweepPlan, files: existingToolFiles })
        ).filter((f) => !skipFilePaths?.has(f.getRelativePathFromCwd()));

        const orphanCount = await processor.removeOrphanAiFiles(filesToDelete, []);
        return orphanCount > 0 || processor.hasFailedRemoval();
      },
      reportDeleted: () => processor.getRemovedPaths(),
      reportWritten: () => processor.getSweepWrites(),
      reportFailedRemoval: () => processor.hasFailedRemoval(),
    });
  } else {
    await claimKeptOutputs({ config, processor, sweepPlan });
  }

  return {
    count: totalCount,
    paths: [],
    hasDiff: false,
    sourceLoadFailed: processor.hasRulesyncSourceLoadFailure(),
  };
}

/**
 * Dispatch to processEmptyFeatureGeneration or processFeatureGeneration
 * based on whether rulesync files exist.
 */
async function processFeatureWithRulesyncFiles(params: {
  config: Config;
  processor: FeatureProcessor;
  rulesyncFiles: RulesyncFile[];
  sweepPlan: OrphanSweepPlan;
  skipFilePaths?: Set<string>;
  /** Sees the converted tool files before anything is written. */
  onToolFiles?: (toolFiles: AiFile[]) => void;
}): Promise<FeatureGenerateResult> {
  const { config, processor, rulesyncFiles, sweepPlan, skipFilePaths, onToolFiles } = params;
  // A skipped rule may be the only source the processor found.
  sweepPlan.registerGenerated({ paths: processor.listUnreadableSourceFilePaths() });
  // A source that failed to load also arrives empty, and "could not be read"
  // is not "no longer wanted", so it never retracts anything.
  const retractsForEmptySource =
    processor.emitsToolFilesForEmptySource() && processor.mayRemoveOrphans();
  if (rulesyncFiles.length === 0 && !retractsForEmptySource) {
    return processEmptyFeatureGeneration({ config, processor, sweepPlan, skipFilePaths });
  }
  const toolFiles = await processor.convertRulesyncFilesToToolFiles(rulesyncFiles);
  onToolFiles?.(toolFiles);
  return processFeatureGeneration({ config, processor, toolFiles, sweepPlan, skipFilePaths });
}

const SIMULATE_OPTION_MAP: Partial<Record<Feature, string>> = {
  commands: "--simulate-commands",
  subagents: "--simulate-subagents",
  skills: "--simulate-skills",
};

/**
 * Why `target` renders nothing in this run whatever its features are, or
 * `undefined` when it can. Such a target is reported once per run instead of
 * once per feature.
 */
function findRunWideSkipReason({
  config,
  target,
}: {
  config: Config;
  target: ToolTarget;
}): string | undefined {
  if (!ALL_TOOL_TARGETS.includes(target)) {
    return "is not a known target, so nothing is generated for it.";
  }
  // No feature supports a packaging target in global mode.
  if (config.getGlobal() && isPackagingToolTarget(target)) {
    return PACKAGING_TARGET_GLOBAL_REASON;
  }
  // The object form of `outputRoots` may list only some targets. Not worth a
  // word for the targets a `*` wildcard brought in, nor for one listed without
  // any feature, which is switched off and has nothing to skip.
  if (
    config.getOutputRoots(target).length === 0 &&
    config.isNamedTarget(target) &&
    config.getFeatures(target).length > 0
  ) {
    return "has no output root in 'outputRoots', so nothing is generated for it.";
  }
  return undefined;
}

function warnUnsupportedTargets(params: {
  config: Config;
  supportedTargets: ToolTarget[];
  simulatedTargets?: ToolTarget[];
  featureName: Feature;
  logger: Logger;
  skippedTargets: SkippedTarget[];
}): void {
  const {
    config,
    supportedTargets,
    simulatedTargets = [],
    featureName,
    logger,
    skippedTargets,
  } = params;
  const skip = (target: ToolTarget, reason: string): void => {
    if (config.isNamedRequest({ target, feature: featureName })) {
      skippedTargets.push({ target, feature: featureName, reason });
    }
    logger.warn(`Target '${target}' ${reason} Skipping.`);
  };
  let oppositeScopeTargets: ToolTarget[] = [];
  try {
    oppositeScopeTargets = getProcessorRegistryEntry(featureName).processor.getToolTargets({
      global: !config.getGlobal(),
    });
  } catch {
    oppositeScopeTargets = [];
  }
  for (const target of config.getTargets()) {
    // Already reported once per run by `generate`.
    if (findRunWideSkipReason({ config, target }) !== undefined) {
      continue;
    }
    if (!supportedTargets.includes(target) && config.getFeatures(target).includes(featureName)) {
      const simulateOption = SIMULATE_OPTION_MAP[featureName];
      if (simulateOption && simulatedTargets.includes(target)) {
        skip(
          target,
          `only supports simulated '${featureName}'. Use '${simulateOption}' to enable it.`,
        );
      } else if (oppositeScopeTargets.includes(target)) {
        const supportedScope = config.getGlobal() ? "project" : "global";
        const retry = config.getGlobal() ? "without '--global'" : "with '--global'";
        skip(
          target,
          `supports the feature '${featureName}' only in ${supportedScope} scope. Re-run ${retry}.`,
        );
      } else {
        skip(target, `does not support the feature '${featureName}'.`);
      }
    }
  }
}

/**
 * Inspect every configured input-root path. The first entry is the required
 * base source tree; later entries are optional overlays and may be absent.
 * Each existing entry is a rulesync source tree itself (the directory that
 * directly holds `rules/`, `skills/`, `mcp.jsonc`, etc.). Existing empty
 * directories are valid because delete and check workflows still need to
 * inspect generated outputs.
 */
export async function inspectInputRoots(inputRoots: readonly string[]): Promise<{
  existing: string[];
  missing: string[];
  message: string | undefined;
}> {
  const existing: string[] = [];
  const missing: string[] = [];
  const invalidOverlays: string[] = [];
  const nonDirectories = new Set<string>();
  const unresolvable: string[] = [];

  for (const [index, root] of inputRoots.entries()) {
    if (await directoryExists(root)) {
      existing.push(root);
      continue;
    }

    missing.push(root);

    // A path that exists but is not a directory is a different mistake than
    // a path that is simply absent, so it gets its own wording below.
    if (await fileExists(root)) {
      nonDirectories.add(root);

      if (index > 0) {
        invalidOverlays.push(root);
      }

      continue;
    }

    // An overlay root is allowed to be absent, so one that leads nowhere used
    // to pass as "not configured here". Every source under it then loaded as
    // nothing, and `--delete` swept away what that root had generated while the
    // run still exited 0.
    if (await isPresentButUnresolvable(root)) {
      unresolvable.push(root);
    }
  }

  const unresolvableRoot = unresolvable[0];

  if (unresolvableRoot !== undefined) {
    return {
      existing,
      missing,
      message: `Configured input root '${stripControlCharacters(unresolvableRoot)}' exists but could not be resolved. A symbolic link whose target is missing is the usual cause.`,
    };
  }

  const primaryRoot = inputRoots[0];
  // Input roots come from a config file that can be checked into a repository,
  // so every one of them is sanitized before it reaches the terminal. These
  // messages are the easiest of the lot to reach: a root only has to be
  // configured, not to exist.
  const displayPrimaryRoot = stripControlCharacters(primaryRoot ?? "");

  if (primaryRoot === undefined || existing.includes(primaryRoot)) {
    const invalidOverlay = invalidOverlays[0];

    return {
      existing,
      missing,
      message:
        invalidOverlay === undefined
          ? undefined
          : `Configured optional input root '${stripControlCharacters(invalidOverlay)}' exists but is not a directory.`,
    };
  }

  const defaultRoot = join(process.cwd(), RULESYNC_RELATIVE_DIR_PATH);

  if (primaryRoot === defaultRoot && !nonDirectories.has(primaryRoot)) {
    return {
      existing,
      missing,
      message: `Rulesync source directory '${defaultRoot}' does not exist. Run 'rulesync init' first.`,
    };
  }

  // The primary root can come from either the plural `inputRoots` or the
  // deprecated singular `inputRoot`, and this function does not know which one
  // the user actually wrote, so the hint names both instead of asserting a
  // setting the user may not have.
  const settingHint = `your input root setting ('inputRoots', or the deprecated 'inputRoot')`;

  if (nonDirectories.has(primaryRoot)) {
    return {
      existing,
      missing,
      message: `Configured primary input root '${displayPrimaryRoot}' exists but is not a directory. Point ${settingHint} at a directory.`,
    };
  }

  return {
    existing,
    missing,
    message: `Configured primary input root '${displayPrimaryRoot}' does not exist. Create the directory or update ${settingHint}.`,
  };
}

type GenerationStepId =
  | "ignore"
  | "mcp"
  | "models"
  | "commands"
  | "subagents"
  | "skills"
  | "hooks"
  | "permissions"
  | "checks"
  | "workflows"
  | "rules";

type GenerationStep = {
  id: GenerationStepId;
  /** `dir/file` keys for on-disk files this step read-modify-writes and shares with other steps. */
  writesSharedFile?: readonly string[];
  /** Step ids that must run before this one (they write a shared file this step then reads). */
  dependsOn?: readonly GenerationStepId[];
  run: () => Promise<FeatureGenerateResult>;
};

function dependsOnReachable(
  byId: Map<GenerationStepId, GenerationStep>,
  from: GenerationStepId,
  target: GenerationStepId,
): boolean {
  const seen = new Set<GenerationStepId>();
  const stack = [from];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined || seen.has(current)) continue;
    seen.add(current);
    if (current === target) return true;
    for (const dep of byId.get(current)?.dependsOn ?? []) {
      stack.push(dep);
    }
  }
  return false;
}

function assertSharedFilesOrdered(
  steps: GenerationStep[],
  byId: Map<GenerationStepId, GenerationStep>,
): void {
  const writersByFile = new Map<string, GenerationStepId[]>();
  for (const step of steps) {
    for (const file of step.writesSharedFile ?? []) {
      writersByFile.set(file, [...(writersByFile.get(file) ?? []), step.id]);
    }
  }
  for (const [file, writers] of writersByFile) {
    for (let i = 0; i < writers.length; i++) {
      for (let j = i + 1; j < writers.length; j++) {
        const a = writers[i]!;
        const b = writers[j]!;
        if (!dependsOnReachable(byId, a, b) && !dependsOnReachable(byId, b, a)) {
          throw new Error(
            `Generation steps '${a}' and '${b}' both write the shared file '${file}' ` +
              `but neither declares a 'dependsOn' the other. Add a 'dependsOn' so the ` +
              `read-modify-write order is fixed; otherwise one step silently drops the ` +
              `other's keys.`,
          );
        }
      }
    }
  }
}

/**
 * Topologically sort generation steps and reject ordering hazards: a shared file
 * with two writers not ordered by `dependsOn` (a silent data-loss trap), an
 * unknown dependency, or a cycle. Reordering `steps` stays safe as a result.
 *
 * @throws Error if a shared file has unordered writers, a dependency is unknown,
 *   or the dependency graph contains a cycle.
 */
export function resolveExecutionOrder(steps: GenerationStep[]): GenerationStep[] {
  const byId = new Map(steps.map((step) => [step.id, step]));

  assertSharedFilesOrdered(steps, byId);

  const unresolvedDeps = new Map<GenerationStepId, number>(steps.map((step) => [step.id, 0]));
  const dependents = new Map<GenerationStepId, GenerationStepId[]>();
  for (const step of steps) {
    for (const dep of step.dependsOn ?? []) {
      if (!byId.has(dep)) {
        throw new Error(`Generation step '${step.id}' depends on unknown step '${dep}'.`);
      }
      unresolvedDeps.set(step.id, (unresolvedDeps.get(step.id) ?? 0) + 1);
      dependents.set(dep, [...(dependents.get(dep) ?? []), step.id]);
    }
  }

  const ready = steps
    .filter((step) => (unresolvedDeps.get(step.id) ?? 0) === 0)
    .map((step) => step.id);
  const ordered: GenerationStep[] = [];
  while (ready.length > 0) {
    const id = ready.shift()!;
    ordered.push(byId.get(id)!);
    for (const dependent of dependents.get(id) ?? []) {
      const next = (unresolvedDeps.get(dependent) ?? 0) - 1;
      unresolvedDeps.set(dependent, next);
      if (next === 0) ready.push(dependent);
    }
  }

  if (ordered.length !== steps.length) {
    throw new Error("Generation steps contain a cyclic 'dependsOn' dependency.");
  }

  return ordered;
}

/** Whether any input root holds a permissions source the permissions step can load. */
async function hasRulesyncPermissionsSource(config: Config): Promise<boolean> {
  const relativePaths = getRulesyncSourceCandidates({
    paths: RulesyncPermissions.getSettablePaths(),
  }).map((candidate) => candidate.relativeFilePath);
  for (const root of config.getInputRoots()) {
    for (const relativePath of relativePaths) {
      if (await fileExists(join(root, relativePath))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Record the `Read(...)` / `read_file(...)` entries that a same-run
 * `permissions` step will emit for targets whose `ignore` and `permissions`
 * adapters share a file (`claudecode` in project scope, `reasonix` in both
 * scopes). The `ignore` step runs first: it adds no deny for a pattern that
 * `permissions` allows, and leaves the read denies already on disk for named
 * patterns in place until `permissions` replaces them, while `permissions` keeps ignore entries it does not name, so
 * both steps converge on the same file and `--check` settles.
 */
async function recordSharedPermissionsReadEntries({
  config,
  permissionsSourceExists,
}: {
  config: Config;
  permissionsSourceExists: boolean;
}): Promise<void> {
  if (!permissionsSourceExists) return;
  const global = config.getGlobal();
  const matchingTargets = config.getTargets().filter((toolTarget) => {
    if (toolTarget !== "reasonix" && (toolTarget !== "claudecode" || global)) {
      return false;
    }
    const features = config.getFeatures(toolTarget);
    return (
      features.includes("ignore") &&
      features.includes("permissions") &&
      findRunWideSkipReason({ config, target: toolTarget }) === undefined
    );
  });
  if (matchingTargets.length === 0) return;

  const paths = RulesyncPermissions.getSettablePaths();
  const relativePaths = getRulesyncSourceCandidates({ paths }).map(
    (candidate) => candidate.relativeFilePath,
  );
  const inputRoots = config.getInputRoots();
  const discardingLogger = new DiscardingLogger();
  const winningRoot = await pickLastRootWithFile({
    inputRoots,
    relativePaths,
    logger: discardingLogger,
    artifactName: "The permissions file",
  });
  const sourceTree = winningRoot ?? inputRoots[0];
  let rulesyncPermissions: RulesyncPermissions;
  try {
    rulesyncPermissions = await RulesyncPermissions.fromFile({
      outputRoot: dirname(sourceTree),
      relativeDirPath: basename(sourceTree),
      validate: true,
    });
  } catch {
    // Let generatePermissionsCore report and handle malformed source files.
    return;
  }

  for (const toolTarget of matchingTargets) {
    const isReasonix = toolTarget === "reasonix";
    const readToolName = isReasonix ? REASONIX_READ_TOOL_NAME : "Read";
    // Apply tool-scoped `{target}.permission` blocks the same way
    // PermissionsProcessor does, and discard conversion warnings so they are
    // emitted only once by the permissions step itself.
    const permissionsConfig = rulesyncPermissions
      .forTarget({ toolTarget, logger: discardingLogger })
      .getJson();
    const converted = isReasonix
      ? convertRulesyncToReasonixPermissions({
          config: permissionsConfig,
          logger: discardingLogger,
        })
      : convertRulesyncToClaudePermissions({
          config: permissionsConfig,
          logger: discardingLogger,
        });
    const rawAllow = isReasonix ? toStringArray(permissionsConfig.reasonix?.rawAllow) : [];
    const rawAsk = isReasonix ? toStringArray(permissionsConfig.reasonix?.rawAsk) : [];
    const rawDeny = isReasonix ? toStringArray(permissionsConfig.reasonix?.rawDeny) : [];
    // Reasonix rawAllow/rawAsk override ignore denies only when the read
    // category is managed; without it, permissions preserves existing denies.
    const managesRead =
      !isReasonix ||
      Object.keys(permissionsConfig.permission).some((category) =>
        reasonixToolNamesOf(category).includes(REASONIX_READ_TOOL_NAME),
      );
    const effectiveRawAllow = managesRead ? rawAllow : [];
    const effectiveRawAsk = managesRead ? rawAsk : [];
    const isReasonixLegacyRawDeny = (entry: string): boolean =>
      isReasonix && isReadDenyEntry(entry, REASONIX_LEGACY_READ_TOOL_NAME);
    const askReadEntries = uniq(
      [...converted.ask, ...effectiveRawAsk]
        .filter((entry) => isReadRuleEntry(entry, readToolName))
        .map((entry) => normalizeReadEntry(entry, readToolName)),
    );
    const denyReadEntries = uniq(
      [
        ...converted.deny.filter((entry) => isReadRuleEntry(entry, readToolName)),
        ...rawDeny.filter(
          (entry) => isReadRuleEntry(entry, readToolName) || isReasonixLegacyRawDeny(entry),
        ),
      ].map((entry) => normalizeReadEntry(entry, readToolName)),
    );
    const allReadEntries = uniq([
      ...[...converted.allow, ...converted.ask, ...effectiveRawAllow, ...effectiveRawAsk]
        .filter((entry) => isReadRuleEntry(entry, readToolName))
        .map((entry) => normalizeReadEntry(entry, readToolName)),
      ...denyReadEntries,
    ]);
    const targetPaths = isReasonix
      ? ReasonixPermissions.getSettablePaths({ global })
      : ClaudecodePermissions.getSettablePaths({ global });

    for (const outputRoot of config.getOutputRoots(toolTarget)) {
      const resolvedRoot = resolveToolOutputRoot({
        outputRoot,
        toolTarget,
        feature: "permissions",
        global,
      });
      const filePath = join(
        resolvedRoot,
        targetPaths.relativeDirPath,
        targetPaths.relativeFilePath,
      );
      recordRunSharedEntries(permissionsReadEntriesKey(filePath), allReadEntries);
      recordRunSharedEntries(permissionsReadAskEntriesKey(filePath), askReadEntries);
      recordRunSharedEntries(permissionsReadDenyEntriesKey(filePath), denyReadEntries);
    }
  }
}

type GenerationStepMeta = Readonly<Omit<GenerationStep, "run">>;

const SHARED_WRITE_STEPS = deriveSharedWriteSteps();

const sharedWriteMeta = (
  id: GenerationStepId,
): Pick<GenerationStepMeta, "writesSharedFile" | "dependsOn"> => {
  const step = SHARED_WRITE_STEPS.get(id);
  return step ? { writesSharedFile: step.writesSharedFile, dependsOn: step.dependsOn } : {};
};

/**
 * The static shape of the generation step graph: which steps write which shared
 * (read-modify-write) config files, and the `dependsOn` edges that fix a safe order
 * for those writers. Both are derived from the processor registry's settable
 * paths and `SHARED_WRITE_FEATURE_ORDER` (see `shared-file-derive.ts`), so a new
 * tool or shared path never requires editing this graph. Exported (separately
 * from the `run` closures, which need a live `config`/`logger`) so
 * `resolveExecutionOrder`'s ordering guarantee can be tested directly against
 * the real graph rather than a hand-copied one. Readonly so a consumer can't
 * mutate this module-level singleton and affect every subsequent `generate()`
 * call in the process.
 */
export const GENERATION_STEP_GRAPH: readonly GenerationStepMeta[] = [
  { id: "ignore", ...sharedWriteMeta("ignore") },
  { id: "mcp", ...sharedWriteMeta("mcp") },
  { id: "models", ...sharedWriteMeta("models") },
  { id: "commands", ...sharedWriteMeta("commands") },
  { id: "subagents", ...sharedWriteMeta("subagents") },
  { id: "skills" },
  { id: "hooks", ...sharedWriteMeta("hooks") },
  // Checks reach a shared file only for Takt (`workflow_overrides` in
  // `.takt/config.yaml`), so this step carries shared-write metadata like the
  // rest and must run before the features that write the same file.
  {
    id: "checks",
    ...sharedWriteMeta("checks"),
    // Factory Droid's checks output is a file inside the skills tree
    // (`.factory/skills/review-guidelines/SKILL.md`), which the derived
    // shared-file edges cannot see: the skills step's settable path is a
    // directory, not that file. Checks owns the path, so it writes last.
    dependsOn: [...(sharedWriteMeta("checks").dependsOn ?? []), "skills"],
  },
  { id: "permissions", ...sharedWriteMeta("permissions") },
  { id: "workflows" },
  {
    id: "rules",
    ...sharedWriteMeta("rules"),
    // On top of the derived shared-file edges, rules reads the skills list the
    // skills step produces (a value dependency, not a shared-file one).
    dependsOn: [...(sharedWriteMeta("rules").dependsOn ?? []), "skills"],
  },
];

/**
 * Warn when a rulesync skill and a rulesync subagent share a name for a tool
 * that emits both features into the same directory (e.g. Reasonix, where both
 * write `<name>/SKILL.md` under `.reasonix/skills/`). The colliding outputs
 * target the same on-disk file, so whichever generation step runs later
 * silently overwrites the other's file.
 */
async function warnSkillSubagentNameCollisions(params: {
  config: Config;
  logger: Logger;
}): Promise<void> {
  const { config, logger } = params;
  const global = config.getGlobal();

  for (const toolTarget of config.getTargets()) {
    const features = config.getFeatures(toolTarget);
    if (!features.includes("skills") || !features.includes("subagents")) {
      continue;
    }
    // Mirror the generation steps' target filtering: getSettablePaths may
    // throw for a scope the tool does not support (e.g. agentsmd skills in
    // global mode), so only consult tools both features actually run for.
    if (
      !SubagentsProcessor.getToolTargets({ global }).includes(toolTarget) ||
      !SkillsProcessor.getToolTargets({ global }).includes(toolTarget)
    ) {
      continue;
    }
    const subagentFactory = SubagentsProcessor.getFactory(toolTarget);
    const skillFactory = SkillsProcessor.getFactory(toolTarget);
    if (!subagentFactory || !skillFactory) {
      continue;
    }
    const subagentsDirPath = subagentFactory.class.getSettablePaths({ global }).relativeDirPath;
    const skillsDirPath = skillFactory.class.getSettablePaths({ global }).relativeDirPath;
    if (subagentsDirPath !== skillsDirPath) {
      continue;
    }

    const subagentsProcessor = new SubagentsProcessor({
      inputRoots: config.getInputRoots(),
      toolTarget,
      global,
      logger,
    });
    const subagentNames = new Set(
      (await subagentsProcessor.loadRulesyncFiles())
        .filter((file): file is RulesyncSubagent => file instanceof RulesyncSubagent)
        .filter((file) => subagentFactory.class.isTargetedByRulesyncSubagent(file))
        .map((file) => basename(file.getRelativeFilePath(), extname(file.getRelativeFilePath()))),
    );
    if (subagentNames.size === 0) {
      continue;
    }

    const skillsProcessor = new SkillsProcessor({
      inputRoots: config.getInputRoots(),
      toolTarget,
      global,
      logger,
    });
    const skillNames = (await skillsProcessor.loadRulesyncDirs())
      .filter((dir): dir is RulesyncSkill => dir instanceof RulesyncSkill)
      .filter((skill) => skillFactory.class.isTargetedByRulesyncSkill(skill))
      .map((skill) => skill.getDirName());

    for (const name of skillNames) {
      if (subagentNames.has(name)) {
        logger.warn(
          `Skill "${name}" and subagent "${name}" both target '${toolTarget}' and write the ` +
            `same path '${join(subagentsDirPath, name)}'; the later generation step ` +
            `overwrites the other's output. Rename one of them or narrow their targets.`,
        );
      }
    }
  }
}

/**
 * Create the root manifests the Agent Plugins packaging targets need in each
 * of their output roots (project mode only), after the features were written.
 */
async function ensurePackagingPluginManifests({
  config,
  logger,
  resultsById,
}: {
  config: Config;
  logger: Logger;
  resultsById: ReadonlyMap<GenerationStepId, FeatureGenerateResult>;
}): Promise<FeatureGenerateResult> {
  const antigravityPluginManifestResult = await ensureAntigravityPluginManifests({
    outputRoots:
      !config.getGlobal() && config.getTargets().includes("antigravity-plugin")
        ? config.getOutputRoots("antigravity-plugin")
        : [],
    dryRun: config.isPreviewMode(),
    logger,
  });
  const copilotcliPluginManifestResult = await ensureCopilotcliPluginManifests({
    outputRoots:
      !config.getGlobal() && config.getTargets().includes("copilotcli-plugin")
        ? config.getOutputRoots("copilotcli-plugin")
        : [],
    dryRun: config.isPreviewMode(),
    logger,
  });
  const commandcodePluginManifestResult = await ensureCommandcodePluginManifests({
    outputRoots:
      !config.getGlobal() && config.getTargets().includes("commandcode-plugin")
        ? config.getOutputRoots("commandcode-plugin")
        : [],
    dryRun: config.isPreviewMode(),
    logger,
  });
  const codexcliPluginManifestResult = await ensureCodexcliPluginManifests({
    outputRoots:
      !config.getGlobal() && config.getTargets().includes("codexcli-plugin")
        ? config.getOutputRoots("codexcli-plugin")
        : [],
    // Only when this run generates hooks for the target; otherwise the
    // manifest step falls back to the hooks file already on disk.
    generatedHooksFilePaths: config.getFeatures("codexcli-plugin").includes("hooks")
      ? (resultsById.get("hooks")?.generatedFilePaths ?? [])
      : undefined,
    deleteOrphans: config.getDelete(),
    dryRun: config.isPreviewMode(),
    logger,
  });
  return mergePluginManifestResults([
    antigravityPluginManifestResult,
    copilotcliPluginManifestResult,
    commandcodePluginManifestResult,
    codexcliPluginManifestResult,
  ]);
}

async function collectHermesProjectPluginNames({
  config,
  resultsById,
}: {
  config: Config;
  resultsById: ReadonlyMap<GenerationStepId, FeatureGenerateResult>;
}): Promise<HermesProjectPluginName[]> {
  if (config.getGlobal() || !config.getTargets().includes("hermesagent")) {
    return [];
  }

  const outputRoots = config.getOutputRoots("hermesagent");
  const enabledFeatures = config.getFeatures("hermesagent");
  const descriptors: ReadonlyArray<{
    feature: "ignore" | "subagents" | "commands" | "checks";
    pluginName: HermesProjectPluginName;
    manifestPath: string;
  }> = [
    {
      feature: "ignore",
      pluginName: "rulesync-ignore",
      manifestPath: HERMESAGENT_IGNORE_PLUGIN_MANIFEST_PATH,
    },
    {
      feature: "subagents",
      pluginName: "rulesync-subagents",
      manifestPath: HERMESAGENT_RULESYNC_SUBAGENTS_PLUGIN_MANIFEST_PATH,
    },
    {
      feature: "commands",
      pluginName: "rulesync-commands",
      manifestPath: HERMESAGENT_RULESYNC_COMMANDS_PLUGIN_MANIFEST_PATH,
    },
    {
      feature: "checks",
      pluginName: "rulesync-checks",
      manifestPath: HERMESAGENT_CHECKS_PLUGIN_MANIFEST_PATH,
    },
  ];
  const pluginNames: HermesProjectPluginName[] = [];

  for (const descriptor of descriptors) {
    if (!enabledFeatures.includes(descriptor.feature)) {
      continue;
    }
    const relativeManifestPath = toPosixPath(descriptor.manifestPath);
    const generationResult = resultsById.get(descriptor.feature);
    const willWriteManifest =
      generationResult?.paths.some(
        (generatedPath) => toPosixPath(generatedPath) === relativeManifestPath,
      ) ?? false;
    let manifestExists = false;
    for (const outputRoot of outputRoots) {
      if (await fileExists(join(outputRoot, descriptor.manifestPath))) {
        manifestExists = true;
        break;
      }
    }
    if (willWriteManifest || manifestExists) {
      pluginNames.push(descriptor.pluginName);
    }
  }

  return pluginNames;
}

/**
 * A sweep can also rewrite shared config to follow the files it removed
 * (Hermes Agent's commands plugin switch, Goose's `slash_commands`). Those
 * writes belong to the feature that swept, so they are counted and listed
 * with its other writes — and therefore reach the mutation plan. A path the
 * step already wrote is not counted twice, and a feature with no step result
 * is ignored. Updates `resultsById` in place.
 */
export function mergeSweepWrittenPaths({
  resultsById,
  sweepWrittenPathsByFeature,
}: {
  resultsById: Map<GenerationStepId, FeatureGenerateResult>;
  sweepWrittenPathsByFeature: ReadonlyMap<string, readonly string[]>;
}): void {
  for (const [feature, sweptPaths] of sweepWrittenPathsByFeature) {
    const result = resultsById.get(feature as GenerationStepId);
    if (!result) continue;
    const newPaths = [...new Set(sweptPaths)].filter((path) => !result.paths.includes(path));
    resultsById.set(feature as GenerationStepId, {
      ...result,
      count: result.count + newPaths.length,
      paths: [...result.paths, ...newPaths],
      hasDiff: result.hasDiff || newPaths.length > 0,
    });
  }
}

/**
 * Generate configuration files for AI tools.
 * @throws Error if generation fails
 */
export async function generate({
  diff,
  ...params
}: {
  config: Config;
  logger: Logger;
  /**
   * Also return {@link GenerateResult.diffs}. Takes the options the caller named
   * itself, which decide whether files outside the working directory are shown,
   * and whether content from input roots outside it is.
   */
  diff?: {
    global?: boolean;
    outputRoots?: unknown;
    inputRoots?: readonly string[];
    inputRoot?: string;
  };
}): Promise<GenerateResult> {
  if (diff !== undefined && !params.config.isPreviewMode()) {
    throw new CLIError(
      "A diff shows a preview, so it needs a check or a dry run (CLI: --check or --dry-run).",
      ErrorCodes.VALIDATION_FAILED,
    );
  }
  const { config } = params;
  checkCodexHomeForRun({
    global: config.getGlobal(),
    toolTargets: config.getTargets(),
    getFeatures: () => config.getFeatures("codexcli"),
    logger: params.logger,
  });
  // Every write is checked against links on its way, and those checks look up
  // the same ancestor directories over and over; one run shares what it found.
  // Every target loads the same source skills too, so the run loads each once.
  // A preview remembers what each write would have left, so a later write of
  // the same file decides the way it would after the real write.
  const run = (logger: Logger): Promise<GenerateResult> =>
    withWriteLandingCache(() =>
      withRulesyncSkillCache(() =>
        withCommandSourceCache(() => generateInWriteLandingScope({ ...params, logger })),
      ),
    );
  return await withPreviewWriteOverlay(async () => {
    if (diff === undefined) return await run(params.logger);
    const { logger } = params;
    const { result, linkedSources } = await runPreviewFindingLinkedSources({
      inputRoots: config.getInputRoots(),
      namedInputRoots: diff.inputRoots ?? (diff.inputRoot === undefined ? [] : [diff.inputRoot]),
      run,
      logger,
    });
    // In the global scope the output root is the home directory, whatever
    // output roots the caller named.
    const shownRoots = diff.outputRoots && !config.getGlobal() ? config.getOutputRoots() : [];
    return {
      ...result,
      diffs: await buildPreviewDiffs({
        shownRoots: diff.global ? "all" : shownRoots,
        linkedSources,
      }),
    };
  });
}

async function generateInWriteLandingScope(params: {
  config: Config;
  logger: Logger;
}): Promise<GenerateResult> {
  const { config, logger } = params;

  // Single-file features suppress a repeated shadowing warning per logger, and
  // `--watch` reuses one logger across every regeneration, so each run starts
  // from a clean slate.
  resetRootShadowingWarnings({ logger });
  // "Once per run" means once per generate, not once per process: `--watch` and
  // the MCP server keep one process alive across many runs, and a warning that
  // still applies has to be said again.
  resetRunWarningState();
  // Filled by every place that warns about a target it skips.
  const skippedTargets: SkippedTarget[] = [];
  // A feature without a source runs nothing, so it is left out of what an
  // adapter sharing a file with it sees as taking part (Takt ignore keeps the
  // `Read(...)` entries a running permissions step will reconcile).
  const permissionsSourceExists = await hasRulesyncPermissionsSource(config);
  for (const toolTarget of config.getTargets()) {
    recordRunFeatures(
      toolTarget,
      config
        .getFeatures(toolTarget)
        .filter((feature) => feature !== "permissions" || permissionsSourceExists),
    );
  }
  await recordSharedPermissionsReadEntries({ config, permissionsSourceExists });

  const unknownFeatures = config.getUnknownFeatures().map((name) => stripControlCharacters(name));
  for (const feature of unknownFeatures) {
    logger.warn(
      `Unknown feature '${feature}'. Valid features: ${ALL_FEATURES.join(", ")}. Skipping.`,
    );
  }

  for (const toolTarget of config.getTargets()) {
    // Reported once here; `warnUnsupportedTargets` stays quiet about it. This
    // also skips the plugin root safety check below in global mode, where the
    // output root is the home directory and the check would walk all of $HOME.
    const reason = findRunWideSkipReason({ config, target: toolTarget });
    if (reason !== undefined) {
      const target = stripControlCharacters(toolTarget) as ToolTarget;
      logger.warn(`Target '${target}' ${reason} Skipping.`);
      // A target listed without any feature is switched off, not skipped.
      if (config.isNamedTarget(toolTarget) && config.getFeatures(toolTarget).length > 0) {
        skippedTargets.push({ target, reason });
      }
      continue;
    }
    for (const outputRoot of config.getOutputRoots(toolTarget)) {
      await assertPluginRootSafe({ toolTarget, outputRoot });
    }
  }

  await warnSkillSubagentNameCollisions({ config, logger });

  // Captured by the skills step so the rules step can read the generated skills.
  let skillsResult: Awaited<ReturnType<typeof generateSkillsCore>> | undefined;

  // One plan for the whole run: every step registers what it writes into it, and
  // every `--delete` sweep is held back until the last step has written, so no
  // target sweeps a directory it shares with a target that has not run yet.
  const sweepPlan = createOrphanSweepPlan({ logger });

  const stepParams = (id: GenerationStepId) => ({
    config,
    logger,
    sweepPlan: sweepPlan.forFeature(id),
    skippedTargets,
  });

  const runners: Record<GenerationStepId, () => Promise<FeatureGenerateResult>> = {
    ignore: () => generateIgnoreCore(stepParams("ignore")),
    mcp: () => generateMcpCore(stepParams("mcp")),
    models: () => generateModelsCore(stepParams("models")),
    commands: () => generateCommandsCore(stepParams("commands")),
    subagents: () => generateSubagentsCore(stepParams("subagents")),
    skills: async () => {
      skillsResult = await generateSkillsCore(stepParams("skills"));
      return skillsResult;
    },
    hooks: () => generateHooksCore(stepParams("hooks")),
    permissions: () => generatePermissionsCore(stepParams("permissions")),
    checks: () => generateChecksCore(stepParams("checks")),
    workflows: () => generateWorkflowsCore(stepParams("workflows")),
    rules: () => generateRulesCore({ ...stepParams("rules"), skills: skillsResult?.skills }),
  };

  const steps: GenerationStep[] = GENERATION_STEP_GRAPH.map((meta) => ({
    ...meta,
    run: runners[meta.id],
  }));

  const orderedSteps = resolveExecutionOrder(steps);

  const resultsById = new Map<GenerationStepId, FeatureGenerateResult>();
  for (const step of orderedSteps) {
    resultsById.set(step.id, await step.run());
  }

  // Queued last so every claim of this run is registered before a retired
  // target's outputs are compared against them.
  scheduleRetiredTargetSweeps({
    config,
    logger,
    sweepPlan,
    sourceLoadFailed: [...resultsById.values()].some((result) => result.sourceLoadFailed),
  });

  // Deletion runs only now, once every step has written: a sweep that ran inline
  // would remove files a later step is about to write, which is both destructive
  // for shared output directories and a permanent `--check` diff. A step that
  // throws therefore skips every sweep rather than leaving a half-swept tree,
  // which is the safer of the two failure modes for a destructive operation.
  const sweepHasDiff = await sweepPlan.run();

  // Checked only now, after every target has written and every sweep has
  // removed what it removes, so the MCP files compared are the ones this run
  // leaves on disk.
  await warnCopilotcliMcpShadowing({ config, logger, mcpResult: resultsById.get("mcp") });

  mergeSweepWrittenPaths({
    resultsById,
    sweepWrittenPathsByFeature: sweepPlan.getSweepWrittenPathsByFeature(),
  });

  const activationResult = await activateHermesProjectPlugins({
    pluginNames: await collectHermesProjectPluginNames({ config, resultsById }),
    dryRun: config.isPreviewMode(),
    logger,
  });

  // Written after the sweep, which never claims the manifest, so `--delete`
  // cannot remove one this run just created.
  const pluginManifestResult = await ensurePackagingPluginManifests({
    config,
    logger,
    resultsById,
  });

  if (!skillsResult) {
    throw new Error("Skills generation step did not run.");
  }

  const get = (id: GenerationStepId): FeatureGenerateResult => {
    const result = resultsById.get(id);
    if (!result) {
      throw new Error(`Missing generation result for step '${id}'.`);
    }
    return result;
  };

  const hasDiff =
    sweepHasDiff ||
    activationResult.hasDiff ||
    pluginManifestResult.hasDiff ||
    orderedSteps.some((step) => get(step.id).hasDiff);

  // A step that could not read its source wrote nothing, which is counted the
  // same as "there was nothing to write". Carry the distinction out so the
  // caller can refuse to report success, and name the features so the caller
  // does not have to re-read the log to find out which ones.
  const sourceLoadFailedFeatures = orderedSteps
    .filter((step) => get(step.id).sourceLoadFailed)
    .map((step) => step.id);

  return {
    rulesCount: get("rules").count,
    rulesPaths: get("rules").paths,
    ignoreCount: get("ignore").count,
    ignorePaths: get("ignore").paths,
    mcpCount: get("mcp").count,
    mcpPaths: get("mcp").paths,
    modelsCount: get("models").count,
    modelsPaths: get("models").paths,
    commandsCount: get("commands").count,
    commandsPaths: get("commands").paths,
    subagentsCount: get("subagents").count,
    subagentsPaths: get("subagents").paths,
    // From the merged step result, not `skillsResult`, so a sweep's config
    // rewrite under the skills feature is counted and listed as well.
    skillsCount: get("skills").count,
    skillsPaths: get("skills").paths,
    hooksCount: get("hooks").count,
    hooksPaths: get("hooks").paths,
    permissionsCount: get("permissions").count,
    permissionsPaths: get("permissions").paths,
    checksCount: get("checks").count,
    checksPaths: get("checks").paths,
    workflowsCount: get("workflows").count,
    workflowsPaths: get("workflows").paths,
    activationCount: activationResult.count,
    activationPaths: activationResult.paths,
    pluginManifestCount: pluginManifestResult.count,
    pluginManifestPaths: pluginManifestResult.paths,
    skills: skillsResult.skills,
    hasDiff,
    sourceLoadFailed: sourceLoadFailedFeatures.length > 0,
    sourceLoadFailedFeatures,
    skippedTargets,
    unknownFeatures,
    hasFailedRemoval: sweepPlan.hasFailedRemoval(),
    deletedPathsByFeature: Object.fromEntries(sweepPlan.getDeletedPathsByFeature()),
    keyOperationsByFeature: Object.fromEntries(sweepPlan.getKeyOperationsByFeature()),
    refusedPathsByFeature: {
      ...Object.fromEntries(sweepPlan.getRefusedPathsByFeature()),
      ...(activationResult.refusedPaths && { activation: activationResult.refusedPaths }),
      ...(pluginManifestResult.refusedPaths && {
        pluginManifest: pluginManifestResult.refusedPaths,
      }),
    },
  };
}

// Maps every root-rule file path a target actually emits to that target, so
// `generate --check` can compare root files a (CLI-selected) target does not
// own against the owner's output instead (see `createSkippedRootFileCheck`).
//
// Ownership is "last target in config order wins": the loop iterates the config
// file's rules-generating targets and `Map.set` overwrites, so the final writer
// in config order owns a shared path — consistent with generation write order,
// where the last target's content is what ends up on disk.
//
// Note: the ownership decision itself is applied uniformly across all output
// roots (paths are output-root-relative); the skipped-file comparison is keyed
// per output root and falls back when the owner does not write to that root.
function computeRootFileOwnership(params: {
  targets: ToolTarget[];
  global: boolean;
}): Map<string, ToolTarget> {
  const ownerByPath = new Map<string, ToolTarget>();
  const register = (
    relativeDirPath: string,
    relativeFilePath: string,
    target: ToolTarget,
  ): void => {
    ownerByPath.set(toPosixPath(join(relativeDirPath, relativeFilePath)), target);
  };
  for (const target of params.targets) {
    const factory = RulesProcessor.getFactory(target);
    if (!factory) continue;
    const paths = factory.class.getSettablePaths({ global: params.global });
    if ("root" in paths && paths.root) {
      register(paths.root.relativeDirPath, paths.root.relativeFilePath, target);
    }
    // Secondary/fallback root locations a target recognizes are attributed to
    // it as well, so a shared collision at one of those paths is skipped for
    // non-owning targets.
    if ("alternativeRoots" in paths && paths.alternativeRoots) {
      for (const alt of paths.alternativeRoots) {
        register(alt.relativeDirPath, alt.relativeFilePath, target);
      }
    }
    // Some targets (e.g. rovodev) mirror their primary root — which lives in a
    // subdirectory — to a project-root `./AGENTS.md` at generation time (project
    // scope only). That mirror is exactly the shared-collision path, so it must
    // be attributed to the target too, otherwise ownership/skip decisions invert.
    // (For rovodev this overlaps its `alternativeRoots` today; the explicit
    // block keeps ownership correct even if that alt root is ever removed.)
    if (!params.global && factory.class.getRootMirror) {
      register(".", AGENTSMD_RULE_FILE_NAME, target);
    }
  }
  return ownerByPath;
}

type SkippedRootFile = { processor: RulesProcessor; toolFile: AiFile };

// `generate --check` skips a shared root file for every target that does not
// own it, but skipping alone would leave the file unchecked whenever its owner
// is not part of the run (e.g. `--check -t codexcli` while `opencode` owns
// `AGENTS.md`), so an edit to it went unnoticed (#3198). This records what was
// skipped and then compares each such file against the owner's expected
// content instead. When the owner already checked it in this run there is
// nothing left to do; when the owner does not emit it at all, the last
// non-owning writer's content is what a full `generate` leaves on disk, so that
// is what gets compared. Everything is keyed per output root.
function createSkippedRootFileCheck({
  rootFileOwner,
}: {
  rootFileOwner: Map<string, ToolTarget>;
}): {
  observe: (params: {
    toolTarget: ToolTarget;
    outputRoot: string;
    processor: RulesProcessor;
    toolFiles: AiFile[];
    skipFilePaths: Set<string>;
  }) => void;
  verify: (params: {
    isOwnerProcessed: (owner: ToolTarget) => boolean;
    createOwnerProcessor: (params: {
      toolTarget: ToolTarget;
      outputRoot: string;
    }) => Promise<RulesProcessor | undefined>;
  }) => Promise<FeatureGenerateResult>;
} {
  // outputRoot -> relative path -> last non-owning target's file.
  const skippedByRoot = new Map<string, Map<string, SkippedRootFile>>();
  // outputRoot -> "target\0relative path" for every shared root file emitted.
  const emittedByRoot = new Map<string, Set<string>>();
  const emittedKey = (toolTarget: ToolTarget, relativePath: string) =>
    `${toolTarget}\0${relativePath}`;

  const loadOwnerToolFiles = async (
    processor: RulesProcessor,
  ): Promise<{ toolFiles: AiFile[]; sourceLoadFailed: boolean }> => {
    const rulesyncFiles = await processor.loadRulesyncFiles();
    const toolFiles =
      rulesyncFiles.length > 0
        ? await processor.convertRulesyncFilesToToolFiles(rulesyncFiles)
        : [];
    return { toolFiles, sourceLoadFailed: processor.hasRulesyncSourceLoadFailure() };
  };

  return {
    observe: ({ toolTarget, outputRoot, processor, toolFiles, skipFilePaths }) => {
      // Outside check mode nothing is owned, so nothing is ever skipped.
      if (rootFileOwner.size === 0) return;
      for (const toolFile of toolFiles) {
        const relativePath = toolFile.getRelativePathFromCwd();
        if (!rootFileOwner.has(relativePath)) continue;
        const emitted = emittedByRoot.get(outputRoot) ?? new Set<string>();
        emittedByRoot.set(outputRoot, emitted);
        emitted.add(emittedKey(toolTarget, relativePath));
        if (!skipFilePaths.has(relativePath)) continue;
        const skipped = skippedByRoot.get(outputRoot) ?? new Map<string, SkippedRootFile>();
        skippedByRoot.set(outputRoot, skipped);
        skipped.set(relativePath, { processor, toolFile });
      }
    },

    verify: async ({ isOwnerProcessed, createOwnerProcessor }) => {
      let count = 0;
      const paths: string[] = [];
      const refusedPaths: string[] = [];
      let hasDiff = false;
      let sourceLoadFailed = false;

      for (const [outputRoot, skipped] of skippedByRoot) {
        const ownerOutputs = new Map<
          ToolTarget,
          { processor: RulesProcessor; toolFiles: AiFile[] } | undefined
        >();
        for (const [relativePath, fallback] of skipped) {
          const owner = rootFileOwner.get(relativePath);
          if (owner === undefined) continue;
          if (emittedByRoot.get(outputRoot)?.has(emittedKey(owner, relativePath))) continue;

          let expected = fallback;
          if (!isOwnerProcessed(owner)) {
            if (!ownerOutputs.has(owner)) {
              const processor = await createOwnerProcessor({ toolTarget: owner, outputRoot });
              if (processor === undefined) {
                ownerOutputs.set(owner, undefined);
              } else {
                const loaded = await loadOwnerToolFiles(processor);
                if (loaded.sourceLoadFailed) sourceLoadFailed = true;
                ownerOutputs.set(owner, { processor, toolFiles: loaded.toolFiles });
              }
            }
            const ownerOutput = ownerOutputs.get(owner);
            // Matched on the resolved path too: a tool home override can put
            // the owner's file elsewhere, and then it is not the skipped file.
            const ownerFile = ownerOutput?.toolFiles.find(
              (file) =>
                file.getRelativePathFromCwd() === relativePath &&
                file.getFilePath() === fallback.toolFile.getFilePath(),
            );
            if (ownerOutput !== undefined && ownerFile !== undefined) {
              expected = { processor: ownerOutput.processor, toolFile: ownerFile };
            }
          }

          const result = await expected.processor.writeAiFiles([expected.toolFile]);
          count += result.count;
          paths.push(...result.paths);
          refusedPaths.push(...(result.refusedPaths ?? []));
          if (writeResultHasDiff(result)) hasDiff = true;
        }
      }

      return { count, paths, refusedPaths, hasDiff, sourceLoadFailed };
    },
  };
}

/**
 * The skills a full `rulesync generate` hands to the rules step: what the
 * skills step collects for every config-file target that generates skills, in
 * the same order. Simulated skill sections in a root file list these, so a
 * narrowed check needs them to rebuild another target's root file.
 */
async function loadConfigFileSkills({
  config,
  logger,
}: {
  config: Config;
  logger: Logger;
}): Promise<RulesyncSkill[]> {
  const supportedSkillsTargets = SkillsProcessor.getToolTargets({
    global: config.getGlobal(),
    includeSimulated: config.getSimulateSkills(),
  });
  const skills: RulesyncSkill[] = [];
  for (const toolTarget of intersection(config.getConfigFileTargets(), supportedSkillsTargets)) {
    if (!config.getConfigFileFeatures(toolTarget).includes("skills")) continue;
    for (const outputRoot of config.getOutputRoots(toolTarget)) {
      const processor = new SkillsProcessor({
        outputRoot: resolveToolOutputRoot({
          outputRoot,
          toolTarget,
          feature: "skills",
          global: config.getGlobal(),
        }),
        inputRoots: config.getInputRoots(),
        toolTarget,
        global: config.getGlobal(),
        dryRun: true,
        logger,
      });
      for (const rulesyncDir of await processor.loadRulesyncDirs()) {
        if (rulesyncDir instanceof RulesyncSkill) skills.push(rulesyncDir);
      }
    }
  }
  return skills;
}

/**
 * Whether the `claudecode` target writes rules into the output root of
 * `toolTarget`, for a target whose tool also reads `.claude/rules/` (Amp):
 * that target then leaves the non-root rules claudecode writes there out of
 * its own output. Every condition leans toward keeping that target's own
 * copy, since a dropped copy loses the rule for it:
 *
 * - claudecode generates rules in this run, so the files are written now. When
 *   only the configuration file has it (`--targets amp`), `.claude/rules/` may
 *   not exist, e.g. in a fresh clone that ignores it, so a rule counts only
 *   when its file is there and up to date (`onlyFilesOnDisk`).
 * - The output root is the project root: Amp reads `.claude/rules/` at the
 *   workspace root only.
 * - No other target that writes the same root file or non-root directory
 *   (`agentsmd` writes `AGENTS.md` and `.agents/memories/` too) generates
 *   rules into that root, in this run or in a run over the configuration
 *   file's targets: its files would otherwise lose their references, or be
 *   swept as this target's orphans.
 *
 * Project scope only.
 */
function getClaudecodeRulesCoTarget({
  config,
  toolTarget,
  outputRoot,
}: {
  config: Config;
  toolTarget: ToolTarget;
  outputRoot: string;
}): ClaudecodeRulesCoTarget | undefined {
  if (config.getGlobal() || !RulesProcessor.getFactory(toolTarget)?.meta.readsClaudecodeRulesDir) {
    return undefined;
  }
  const resolvedOutputRoot = resolve(outputRoot);
  if (resolvedOutputRoot !== resolve(process.cwd())) {
    return undefined;
  }
  const writesIntoOutputRoot = (target: ToolTarget): boolean =>
    config.getOutputRoots(target).some((root) => resolve(root) === resolvedOutputRoot);
  const claudecode: ToolTarget = "claudecode";
  const runsWithClaudecode =
    config.getTargets().includes(claudecode) && config.getFeatures(claudecode).includes("rules");
  const isConfiguredWithClaudecode =
    !config.getTargets().includes(claudecode) &&
    config.getConfigFileTargets().includes(claudecode) &&
    config.getConfigFileFeatures(claudecode).includes("rules");
  if (!(runsWithClaudecode || isConfiguredWithClaudecode) || !writesIntoOutputRoot(claudecode)) {
    return undefined;
  }
  const otherRuleTargets = new Set<ToolTarget>([
    ...config.getTargets().filter((target) => config.getFeatures(target).includes("rules")),
    ...config
      .getConfigFileTargets()
      .filter((target) => config.getConfigFileFeatures(target).includes("rules")),
  ]);
  for (const otherTarget of otherRuleTargets) {
    if (otherTarget === toolTarget || otherTarget === claudecode) continue;
    if (
      writesIntoOutputRoot(otherTarget) &&
      RulesProcessor.sharesProjectRulePaths({ toolTarget, otherTarget })
    ) {
      return undefined;
    }
  }
  return runsWithClaudecode
    ? { featureOptions: getRulesFeatureOptions(config, claudecode) }
    : {
        featureOptions: config.getConfigFileFeatureOptions(claudecode, "rules"),
        onlyFilesOnDisk: true,
      };
}

/**
 * Whether `amp` generates project rules into `outputRoot` as well, in this run
 * or in a run over the configuration file's targets, so a narrowed run writes
 * the same content as a full one.
 */
function sharesOutputRootWithAmp({
  config,
  toolTarget,
  outputRoot,
}: {
  config: Config;
  toolTarget: ToolTarget;
  outputRoot: string;
}): boolean {
  const amp: ToolTarget = "amp";
  if (config.getGlobal() || toolTarget === amp) return false;
  const generatesRules =
    (config.getTargets().includes(amp) && config.getFeatures(amp).includes("rules")) ||
    (config.getConfigFileTargets().includes(amp) &&
      config.getConfigFileFeatures(amp).includes("rules"));
  return (
    generatesRules &&
    config.getOutputRoots(amp).some((root) => resolve(root) === resolve(outputRoot))
  );
}

async function generateRulesCore(params: {
  config: Config;
  logger: Logger;
  sweepPlan: OrphanSweepPlan;
  skippedTargets: SkippedTarget[];
  skills?: RulesyncSkill[];
}): Promise<FeatureGenerateResult> {
  const { config, logger, sweepPlan, skills, skippedTargets } = params;

  let totalCount = 0;
  const allPaths: string[] = [];
  let hasDiff = false;
  let sourceLoadFailed = false;

  const supportedTargets = RulesProcessor.getToolTargets({ global: config.getGlobal() });
  const toolTargets = intersection(config.getTargets(), supportedTargets);
  warnUnsupportedTargets({
    config,
    supportedTargets,
    featureName: "rules",
    logger,
    skippedTargets,
  });

  const foldRootOverwriteWatch = createFoldRootOverwriteWatch({ logger });
  const sharedRootSelectionWatch = createSharedRootSelectionWatch({ logger });

  let fullRunSkills: Promise<RulesyncSkill[]> | undefined;
  const loadFullRunSkills = (): Promise<RulesyncSkill[]> => {
    fullRunSkills ??= loadConfigFileSkills({ config, logger });
    return fullRunSkills;
  };

  const createProcessor = ({
    toolTarget,
    outputRoot,
    featureOptions,
    skills: processorSkills,
  }: {
    toolTarget: ToolTarget;
    outputRoot: string;
    featureOptions: FeatureOptions | undefined;
    skills: RulesyncSkill[] | undefined;
  }): RulesProcessor =>
    new RulesProcessor({
      outputRoot: resolveToolOutputRoot({
        outputRoot,
        toolTarget,
        feature: "rules",
        global: config.getGlobal(),
      }),
      inputRoots: config.getInputRoots(),
      toolTarget: toolTarget,
      global: config.getGlobal(),
      simulateCommands: config.getSimulateCommands(),
      simulateSubagents: config.getSimulateSubagents(),
      simulateSkills: config.getSimulateSkills(),
      language: config.getLanguage(),
      deriveSubprojectPathFromGlobs: config.getDeriveSubprojectPathFromGlobs(),
      skills: processorSkills,
      featureOptions,
      delete: config.getDelete(),
      preserveUnmanagedContent: config.getPreserveUnmanagedRuleContent(),
      claudecodeRulesCoTarget: getClaudecodeRulesCoTarget({ config, toolTarget, outputRoot }),
      sharesOutputRootWithAmp: sharesOutputRootWithAmp({ config, toolTarget, outputRoot }),
      dryRun: config.isPreviewMode(),
      logger,
    });

  const isCheck = config.getCheck();
  const rootFileOwner = isCheck
    ? computeRootFileOwnership({
        // Only a target that generates rules can own a root file; one
        // configured for other features never writes it. A target in this run
        // is judged by this run's features (#1894), any other target as a run
        // without --targets would generate it (#3198).
        targets: config
          .getConfigFileTargets()
          .filter((target) =>
            (toolTargets.includes(target)
              ? config.getFeatures(target)
              : config.getConfigFileFeatures(target)
            ).includes("rules"),
          ),
        global: config.getGlobal(),
      })
    : new Map<string, ToolTarget>();

  const skippedRootFileCheck = createSkippedRootFileCheck({ rootFileOwner });
  const generateWarningScans = new Map<unknown, Map<string, Promise<string[]>>>();

  for (const toolTarget of toolTargets) {
    for (const outputRoot of config.getOutputRoots(toolTarget)) {
      // Check if rules feature is enabled for this specific target
      if (!config.getFeatures(toolTarget).includes("rules")) {
        continue;
      }

      const processor = createProcessor({
        toolTarget,
        outputRoot,
        featureOptions: getRulesFeatureOptions(config, toolTarget),
        skills,
      });

      const rulesyncFiles = await processor.loadRulesyncFiles({
        recordSkippedOutputs: config.getDelete() || config.getRetireTargets().length > 0,
      });
      await processor.warnForGenerate(generateWarningScans);

      const skipFilePaths = new Set<string>();
      if (isCheck) {
        for (const [rootPath, owner] of rootFileOwner) {
          if (owner !== toolTarget) {
            skipFilePaths.add(rootPath);
          }
        }
      }

      const result = await processFeatureWithRulesyncFiles({
        config,
        processor,
        rulesyncFiles,
        sweepPlan,
        skipFilePaths: skipFilePaths.size > 0 ? skipFilePaths : undefined,
        onToolFiles: (toolFiles) => {
          foldRootOverwriteWatch.observe({ toolTarget, toolFiles });
          sharedRootSelectionWatch.observe({
            toolTarget,
            includeNarrowed: () => processor.didIncludeNarrowSelection(),
            rulesyncFiles,
            toolFiles,
            appendedLocalRootBody: () => processor.getAppendedLocalRootBody(),
          });
          skippedRootFileCheck.observe({
            toolTarget,
            outputRoot,
            processor,
            toolFiles,
            skipFilePaths,
          });
        },
      });

      totalCount += result.count;
      allPaths.push(...result.paths);
      if (result.hasDiff) hasDiff = true;
      if (result.sourceLoadFailed) sourceLoadFailed = true;
    }
  }

  if (isCheck) {
    const skippedResult = await skippedRootFileCheck.verify({
      isOwnerProcessed: (owner) =>
        toolTargets.includes(owner) && config.getFeatures(owner).includes("rules"),
      // The owner only writes into an output root it is configured for, and
      // only in a scope it supports; otherwise the fallback is compared.
      createOwnerProcessor: async (ownerParams) =>
        supportedTargets.includes(ownerParams.toolTarget) &&
        config.getOutputRoots(ownerParams.toolTarget).includes(ownerParams.outputRoot)
          ? createProcessor({
              ...ownerParams,
              // CLI -t replaces the per-target options and narrows the skills
              // step, so build the owner's output from the config file, as a
              // run without --targets would.
              featureOptions: config.getConfigFileFeatureOptions(ownerParams.toolTarget, "rules"),
              // Only a simulated skills section lists skills in a root file.
              skills:
                config.getSimulateSkills() &&
                SkillsProcessor.getToolTargetsSimulated().includes(ownerParams.toolTarget)
                  ? await loadFullRunSkills()
                  : undefined,
            })
          : undefined,
    });
    totalCount += skippedResult.count;
    allPaths.push(...skippedResult.paths);
    sweepPlan.recordRefusedPaths(skippedResult.refusedPaths ?? []);
    if (skippedResult.hasDiff) hasDiff = true;
    if (skippedResult.sourceLoadFailed) sourceLoadFailed = true;
  }

  // One warning per shared root file. A fold target that folded non-root
  // rules into the file loses them because of the target order, so the fold
  // warning's reorder advice is the fix and the selection warning skips that
  // file. Only a fold target that folded nothing (its `include` left it the
  // root rule alone, and any `localRoot` body it appended survives in the
  // final file) is left to the selection warning.
  const foldWarnedPaths = foldRootOverwriteWatch.report({
    skip: ({ path, foldTarget }) =>
      sharedRootSelectionWatch.foldedNothing({ path, target: foldTarget }),
  });
  sharedRootSelectionWatch.report({ skipPaths: foldWarnedPaths });

  return { count: totalCount, paths: allPaths, hasDiff, sourceLoadFailed };
}

async function generateIgnoreCore(params: {
  config: Config;
  logger: Logger;
  sweepPlan: OrphanSweepPlan;
  skippedTargets: SkippedTarget[];
}): Promise<FeatureGenerateResult> {
  const { config, logger, sweepPlan, skippedTargets } = params;

  const global = config.getGlobal();
  const supportedIgnoreTargets = IgnoreProcessor.getToolTargets({ global });
  warnUnsupportedTargets({
    config,
    supportedTargets: supportedIgnoreTargets,
    featureName: "ignore",
    logger,
    skippedTargets,
  });

  let totalCount = 0;
  const allPaths: string[] = [];
  let hasDiff = false;
  let sourceLoadFailed = false;

  for (const toolTarget of intersection(config.getTargets(), supportedIgnoreTargets)) {
    // Check if ignore feature is enabled for this specific target
    if (!config.getFeatures(toolTarget).includes("ignore")) {
      continue;
    }

    for (const outputRoot of config.getOutputRoots(toolTarget)) {
      try {
        const processor = new IgnoreProcessor({
          // Pass `outputRoot` as the other processors receive it. The legacy
          // `outputRoot === process.cwd() ? "." : outputRoot` heuristic was a
          // leftover from before `outputRoots` was always resolved to absolute
          // paths in `ConfigResolver`; with that change it is now consistent
          // to pass the same `outputRoot` value the other processors receive.
          // `resolveToolOutputRoot` redirects a global ignore target with a home
          // override — today only `kiro-cli` through `KIRO_HOME`.
          outputRoot: resolveToolOutputRoot({ outputRoot, toolTarget, feature: "ignore", global }),
          inputRoots: config.getInputRoots(),
          toolTarget,
          global,
          dryRun: config.isPreviewMode(),
          logger,
          featureOptions: config.getFeatureOptions(toolTarget, "ignore"),
        });

        const rulesyncFiles = await processor.loadRulesyncFiles();
        const result = await processFeatureWithRulesyncFiles({
          config,
          processor,
          rulesyncFiles,
          sweepPlan,
        });

        totalCount += result.count;
        allPaths.push(...result.paths);
        if (result.hasDiff) hasDiff = true;
        if (result.sourceLoadFailed) sourceLoadFailed = true;
      } catch (error) {
        // Ignore files are what keep secrets out of AI tools' reach — a
        // silently-skipped ignore generation is the same fail-open bug the
        // permissions feature had (#2486), so it fails the run the same way.
        logger.error(
          `Failed to generate ${toolTarget} ignore files for ${outputRoot}: ${formatError(error)}`,
        );
        throw error;
      }
    }
  }

  return { count: totalCount, paths: allPaths, hasDiff, sourceLoadFailed };
}

type FileFeatureProcessorOptions = {
  outputRoot: string;
  inputRoots: ReturnType<Config["getInputRoots"]>;
  toolTarget: ToolTarget;
  global: boolean;
  dryRun: boolean;
  logger: Logger;
};

/**
 * The generation loop of a single-file feature that has no step of its own:
 * warn about the targets it cannot serve, then for every supported target that
 * enables it, and every output root of that target, load the rulesync source,
 * convert, write and queue the `--delete` sweep. The features differ only in
 * which processor they build and the options it takes beyond the shared ones.
 */
async function generateFileFeatureCore(params: {
  config: Config;
  logger: Logger;
  sweepPlan: OrphanSweepPlan;
  skippedTargets: SkippedTarget[];
  featureName: Feature;
  supportedTargets: ToolTarget[];
  simulatedTargets?: ToolTarget[];
  createProcessor: (options: FileFeatureProcessorOptions) => FeatureProcessor;
}): Promise<FeatureGenerateResult> {
  const {
    config,
    logger,
    sweepPlan,
    featureName,
    supportedTargets,
    simulatedTargets,
    createProcessor,
    skippedTargets,
  } = params;

  let totalCount = 0;
  const allPaths: string[] = [];
  const generatedFilePaths: string[] = [];
  let hasDiff = false;
  let sourceLoadFailed = false;

  const toolTargets = intersection(config.getTargets(), supportedTargets);
  warnUnsupportedTargets({
    config,
    supportedTargets,
    simulatedTargets,
    featureName,
    logger,
    skippedTargets,
  });

  for (const toolTarget of toolTargets) {
    for (const outputRoot of config.getOutputRoots(toolTarget)) {
      // Check if the feature is enabled for this specific target
      if (!config.getFeatures(toolTarget).includes(featureName)) {
        continue;
      }

      const processor = createProcessor({
        outputRoot: resolveToolOutputRoot({
          outputRoot,
          toolTarget,
          feature: featureName,
          global: config.getGlobal(),
        }),
        inputRoots: config.getInputRoots(),
        toolTarget,
        global: config.getGlobal(),
        dryRun: config.isPreviewMode(),
        logger,
      });

      const rulesyncFiles = await processor.loadRulesyncFiles();
      const result = await processFeatureWithRulesyncFiles({
        config,
        processor,
        rulesyncFiles,
        sweepPlan,
      });

      totalCount += result.count;
      allPaths.push(...result.paths);
      generatedFilePaths.push(...(result.generatedFilePaths ?? []));
      if (result.hasDiff) hasDiff = true;
      if (result.sourceLoadFailed) sourceLoadFailed = true;
    }
  }

  return { count: totalCount, paths: allPaths, hasDiff, sourceLoadFailed, generatedFilePaths };
}

type FeatureCoreParams = {
  config: Config;
  logger: Logger;
  sweepPlan: OrphanSweepPlan;
  skippedTargets: SkippedTarget[];
};

function generateMcpCore(params: FeatureCoreParams): Promise<FeatureGenerateResult> {
  const { config } = params;
  return generateFileFeatureCore({
    ...params,
    featureName: "mcp",
    supportedTargets: McpProcessor.getToolTargets({ global: config.getGlobal() }),
    createProcessor: (options) =>
      new McpProcessor({
        ...options,
        featureOptions: config.getFeatureOptions(options.toolTarget, "mcp"),
        preserveUnownedMcpServers: config.getPreserveUnownedMcpServers(),
      }),
  });
}

function generateModelsCore(params: FeatureCoreParams): Promise<FeatureGenerateResult> {
  const { config } = params;
  return generateFileFeatureCore({
    ...params,
    featureName: "models",
    supportedTargets: ModelsProcessor.getToolTargets({ global: config.getGlobal() }),
    createProcessor: (options) => new ModelsProcessor(options),
  });
}

function generateCommandsCore(params: FeatureCoreParams): Promise<FeatureGenerateResult> {
  const { config } = params;
  const supportedTargets = CommandsProcessor.getToolTargets({
    global: config.getGlobal(),
    includeSimulated: config.getSimulateCommands(),
  });
  return generateFileFeatureCore({
    ...params,
    featureName: "commands",
    supportedTargets,
    simulatedTargets: CommandsProcessor.getToolTargetsSimulated(),
    createProcessor: (options) =>
      new CommandsProcessor({
        ...options,
        flattenedCommandNaming: config.getFlattenedCommandNaming(),
        runToolTargets: getCommandsRunToolTargets({
          config,
          supportedTargets,
          outputRoot: options.outputRoot,
        }),
      }),
  });
}

/**
 * The targets that generate commands into `outputRoot` in this run, so a
 * target whose output collides with another's (Zed, Codex CLI and
 * Antigravity emit commands into `.agents/skills/`) can defer to it regardless
 * of target order.
 */
function getCommandsRunToolTargets({
  config,
  supportedTargets,
  outputRoot,
}: {
  config: Config;
  supportedTargets: ToolTarget[];
  outputRoot: string;
}): ToolTarget[] {
  return intersection(config.getTargets(), supportedTargets).filter(
    (toolTarget) =>
      config.getFeatures(toolTarget).includes("commands") &&
      config.getOutputRoots(toolTarget).some(
        (root) =>
          resolveToolOutputRoot({
            outputRoot: root,
            toolTarget,
            feature: "commands",
            global: config.getGlobal(),
          }) === outputRoot,
      ),
  );
}

function generateSubagentsCore(params: FeatureCoreParams): Promise<FeatureGenerateResult> {
  const { config } = params;
  return generateFileFeatureCore({
    ...params,
    featureName: "subagents",
    supportedTargets: SubagentsProcessor.getToolTargets({
      global: config.getGlobal(),
      includeSimulated: config.getSimulateSubagents(),
    }),
    simulatedTargets: SubagentsProcessor.getToolTargetsSimulated(),
    createProcessor: (options) => new SubagentsProcessor(options),
  });
}

function generateHooksCore(params: FeatureCoreParams): Promise<FeatureGenerateResult> {
  const { config } = params;
  return generateFileFeatureCore({
    ...params,
    featureName: "hooks",
    supportedTargets: HooksProcessor.getToolTargets({ global: config.getGlobal() }),
    createProcessor: (options) =>
      new HooksProcessor({ ...options, preserveUnownedHooks: config.getPreserveUnownedHooks() }),
  });
}

function generateChecksCore(params: FeatureCoreParams): Promise<FeatureGenerateResult> {
  const { config } = params;
  return generateFileFeatureCore({
    ...params,
    featureName: "checks",
    supportedTargets: ChecksProcessor.getToolTargets({ global: config.getGlobal() }),
    createProcessor: (options) => new ChecksProcessor(options),
  });
}

function generateWorkflowsCore(params: FeatureCoreParams): Promise<FeatureGenerateResult> {
  const { config } = params;
  return generateFileFeatureCore({
    ...params,
    featureName: "workflows",
    supportedTargets: WorkflowsProcessor.getToolTargets({ global: config.getGlobal() }),
    createProcessor: (options) => new WorkflowsProcessor(options),
  });
}

async function generateSkillsCore(params: {
  config: Config;
  logger: Logger;
  sweepPlan: OrphanSweepPlan;
  skippedTargets: SkippedTarget[];
}): Promise<FeatureGenerateResult & { skills: RulesyncSkill[] }> {
  const { config, logger, sweepPlan, skippedTargets } = params;

  let totalCount = 0;
  const allPaths: string[] = [];
  let hasDiff = false;
  let sourceLoadFailed = false;
  const allSkills: RulesyncSkill[] = [];

  const supportedSkillsTargets = SkillsProcessor.getToolTargets({
    global: config.getGlobal(),
    includeSimulated: config.getSimulateSkills(),
  });
  const toolTargets = intersection(config.getTargets(), supportedSkillsTargets);
  warnUnsupportedTargets({
    config,
    supportedTargets: supportedSkillsTargets,
    simulatedTargets: SkillsProcessor.getToolTargetsSimulated(),
    featureName: "skills",
    logger,
    skippedTargets,
  });
  const preservedSkills = new PreservedSkillNames({ names: config.getPreservedSkillNames() });

  for (const toolTarget of toolTargets) {
    for (const outputRoot of config.getOutputRoots(toolTarget)) {
      // Check if skills feature is enabled for this specific target
      if (!config.getFeatures(toolTarget).includes("skills")) {
        continue;
      }

      const processor = new SkillsProcessor({
        outputRoot: resolveToolOutputRoot({
          outputRoot,
          toolTarget,
          feature: "skills",
          global: config.getGlobal(),
        }),
        inputRoots: config.getInputRoots(),
        toolTarget: toolTarget,
        global: config.getGlobal(),
        dryRun: config.isPreviewMode(),
        flattenedCommandNaming: config.getFlattenedCommandNaming(),
        logger,
      });

      const rulesyncDirs = await processor.loadRulesyncDirs();

      for (const rulesyncDir of rulesyncDirs) {
        if (rulesyncDir instanceof RulesyncSkill) {
          allSkills.push(rulesyncDir);
        }
      }

      const toolDirs = await processor.convertRulesyncDirsToToolDirs(rulesyncDirs);

      const result = await processDirFeatureGeneration({
        config,
        processor,
        toolDirs,
        sweepPlan,
        preservedSkills,
      });

      totalCount += result.count;
      allPaths.push(...result.paths);
      if (result.hasDiff) hasDiff = true;
      if (result.sourceLoadFailed) sourceLoadFailed = true;
    }
  }

  // Queued after every target's sweep, so it sees what all of them found: a
  // listed name no swept skills directory holds is most likely a typo, and
  // would otherwise silently protect nothing.
  if (config.getDelete() && preservedSkills.hasNames()) {
    sweepPlan.defer({
      sweep: async () => {
        for (const name of preservedSkills.getUnmatchedNames()) {
          logger.warn(
            `"preserveUnownedSkills" lists ${quoteForLog(name)}, but no skill of that name was ` +
              "found in the skills directories swept by this run; check the name for a typo.",
          );
        }
        return false;
      },
    });
  }

  return { count: totalCount, paths: allPaths, skills: allSkills, hasDiff, sourceLoadFailed };
}

async function generatePermissionsCore(params: {
  config: Config;
  logger: Logger;
  sweepPlan: OrphanSweepPlan;
  skippedTargets: SkippedTarget[];
}): Promise<FeatureGenerateResult> {
  const { config, logger, sweepPlan, skippedTargets } = params;

  const supportedPermissionsTargets = PermissionsProcessor.getToolTargets({
    global: config.getGlobal(),
  });
  warnUnsupportedTargets({
    config,
    supportedTargets: supportedPermissionsTargets,
    featureName: "permissions",
    logger,
    skippedTargets,
  });

  let totalCount = 0;
  const allPaths: string[] = [];
  let hasDiff = false;
  let sourceLoadFailed = false;

  for (const toolTarget of intersection(config.getTargets(), supportedPermissionsTargets)) {
    for (const outputRoot of config.getOutputRoots(toolTarget)) {
      if (!config.getFeatures(toolTarget).includes("permissions")) {
        continue;
      }

      try {
        const processor = new PermissionsProcessor({
          outputRoot: resolveToolOutputRoot({
            outputRoot,
            toolTarget,
            feature: "permissions",
            global: config.getGlobal(),
          }),
          inputRoots: config.getInputRoots(),
          toolTarget,
          global: config.getGlobal(),
          dryRun: config.isPreviewMode(),
          logger,
        });

        const rulesyncFiles = await processor.loadRulesyncFiles();
        const result = await processFeatureWithRulesyncFiles({
          config,
          processor,
          rulesyncFiles,
          sweepPlan,
        });

        totalCount += result.count;
        allPaths.push(...result.paths);
        if (result.hasDiff) hasDiff = true;
        if (result.sourceLoadFailed) sourceLoadFailed = true;
      } catch (error) {
        // A malformed shared config (e.g. .vibe/config.toml) must fail the run
        // the same way the MCP feature does — swallowing it reported
        // "All files are up to date" while the user's permission changes were
        // silently not applied.
        logger.error(
          `Failed to generate ${toolTarget} permissions files for ${outputRoot}: ${formatError(error)}`,
        );
        throw error;
      }
    }
  }

  return { count: totalCount, paths: allPaths, hasDiff, sourceLoadFailed };
}
