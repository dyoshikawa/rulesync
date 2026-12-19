import { resolve } from "node:path";

import type { Config } from "../config/config.js";
import { ChecksProcessor } from "../features/checks/checks-processor.js";
import { CommandsProcessor } from "../features/commands/commands-processor.js";
import { HooksProcessor } from "../features/hooks/hooks-processor.js";
import { IgnoreProcessor } from "../features/ignore/ignore-processor.js";
import { McpProcessor } from "../features/mcp/mcp-processor.js";
import { ModelsProcessor } from "../features/models/models-processor.js";
import { PermissionsProcessor } from "../features/permissions/permissions-processor.js";
import { RulesProcessor } from "../features/rules/rules-processor.js";
import { toolRuleFactories } from "../features/rules/tool-rule-factories.js";
import { PreservedSkillNames } from "../features/skills/preserved-skill-names.js";
import { SkillsProcessor } from "../features/skills/skills-processor.js";
import { SubagentsProcessor } from "../features/subagents/subagents-processor.js";
import { WorkflowsProcessor } from "../features/workflows/workflows-processor.js";
import type { AiDir } from "../types/ai-dir.js";
import type { DirFeatureProcessor } from "../types/dir-feature-processor.js";
import { caseFoldIdentity, type FeatureProcessor } from "../types/feature-processor.js";
import type { Feature } from "../types/features.js";
import type { ToolTarget } from "../types/tool-targets.js";
import { fileExists } from "../utils/file.js";
import { ConsoleLogger, type Logger } from "../utils/logger.js";
import type { OrphanSweepPlan } from "./orphan-sweep.js";
import { loadSkillSweepCandidates } from "./skill-sweep-candidates.js";

type ProcessorParams = {
  outputRoot: string;
  inputRoots: readonly [string, ...string[]];
  toolTarget: ToolTarget;
  global: false;
  dryRun: boolean;
  logger: Logger;
};

type RetirementSpec =
  | {
      kind: "file";
      supportedTargets: (config: Config) => ToolTarget[];
      create: (params: ProcessorParams, config: Config) => FeatureProcessor;
      /** Paths the deletion listing may contain that Rulesync never writes. */
      unownedPaths?: (params: ProcessorParams) => string[];
    }
  | {
      kind: "dir";
      supportedTargets: (config: Config) => ToolTarget[];
      create: (params: ProcessorParams, config: Config) => DirFeatureProcessor;
    };

// Each processor only has to locate the target's managed outputs, so it gets
// the arguments that decide *where* those are and nothing about content.
const RETIREMENT_SPECS: Record<Feature, RetirementSpec> = {
  rules: {
    kind: "file",
    supportedTargets: () => RulesProcessor.getToolTargets(),
    create: (params, config) =>
      new RulesProcessor({
        ...params,
        simulateCommands: config.getSimulateCommands(),
        simulateSubagents: config.getSimulateSubagents(),
        simulateSkills: config.getSimulateSkills(),
        // A root rule file with hand-written content outside the fence loses
        // only the fenced block when the tool is retired.
        preserveUnmanagedContent: config.getPreserveUnmanagedRuleContent(),
      }),
    // A legacy root such as `.claude/CLAUDE.md` is listed for deletion when the
    // primary root is absent, but it is hand-authored: Rulesync reads it and
    // never writes it, so retiring the tool must leave it alone.
    unownedPaths: ({ toolTarget, outputRoot }) =>
      (
        toolRuleFactories
          .get(toolTarget as Parameters<typeof toolRuleFactories.get>[0])
          ?.class.getSettablePaths().alternativeRoots ?? []
      ).map((alt) => resolve(outputRoot, alt.relativeDirPath, alt.relativeFilePath)),
  },
  ignore: {
    kind: "file",
    supportedTargets: () => IgnoreProcessor.getToolTargets(),
    create: (params) => new IgnoreProcessor(params),
  },
  mcp: {
    kind: "file",
    supportedTargets: () => McpProcessor.getToolTargets(),
    create: (params) => new McpProcessor(params),
  },
  models: {
    kind: "file",
    supportedTargets: () => ModelsProcessor.getToolTargets(),
    create: (params) => new ModelsProcessor(params),
  },
  commands: {
    kind: "file",
    supportedTargets: (config) =>
      CommandsProcessor.getToolTargets({ includeSimulated: config.getSimulateCommands() }),
    create: (params, config) =>
      new CommandsProcessor({
        ...params,
        flattenedCommandNaming: config.getFlattenedCommandNaming(),
      }),
  },
  subagents: {
    kind: "file",
    supportedTargets: (config) =>
      SubagentsProcessor.getToolTargets({ includeSimulated: config.getSimulateSubagents() }),
    create: (params) => new SubagentsProcessor(params),
  },
  skills: {
    kind: "dir",
    supportedTargets: (config) =>
      SkillsProcessor.getToolTargets({ includeSimulated: config.getSimulateSkills() }),
    create: (params) => new SkillsProcessor(params),
  },
  hooks: {
    kind: "file",
    supportedTargets: () => HooksProcessor.getToolTargets(),
    create: (params, config) =>
      new HooksProcessor({ ...params, preserveUnownedHooks: config.getPreserveUnownedHooks() }),
  },
  permissions: {
    kind: "file",
    supportedTargets: () => PermissionsProcessor.getToolTargets(),
    create: (params) => new PermissionsProcessor(params),
  },
  checks: {
    kind: "file",
    supportedTargets: () => ChecksProcessor.getToolTargets(),
    create: (params) => new ChecksProcessor(params),
  },
  workflows: {
    kind: "file",
    supportedTargets: () => WorkflowsProcessor.getToolTargets(),
    create: (params) => new WorkflowsProcessor(params),
  },
};

/**
 * Whether this run may retire anything. Retirement is the one place where
 * leaving a target out means "delete it", so it only runs when the run covers
 * every target the configuration file declares: a target the run skips does
 * not register its outputs, and a file it shares with a retired one
 * (`AGENTS.md`, `.agents/skills/`) would otherwise look unclaimed. The resolver
 * already rejects `--retire-targets` with `--targets`; this check is what
 * protects a `Config` built directly.
 */
function canRetire({
  config,
  logger,
  sourceLoadFailed,
}: {
  config: Config;
  logger: Logger;
  sourceLoadFailed: boolean;
}): boolean {
  const retireTargets = config.getRetireTargets();
  if (retireTargets.length === 0) return false;

  const skipping = `Skipping retirement of ${retireTargets.join(", ")}`;
  // A step that could not read its source claims nothing, so a file it shares
  // with a retired target would look unclaimed. "Could not be read" is not "no
  // longer wanted", exactly as for the `--delete` sweeps.
  if (sourceLoadFailed) {
    logger.warn(`${skipping}: some .rulesync source files could not be read.`);
    return false;
  }
  if (config.getGlobal()) {
    logger.warn(`${skipping}: retireTargets is not supported in global mode.`);
    return false;
  }
  const runTargets = new Set(config.getTargets());
  const skippedTargets = config.getConfigFileTargets().filter((target) => !runTargets.has(target));
  if (skippedTargets.length > 0) {
    logger.warn(
      `${skipping}: this run does not include configured target(s) ${skippedTargets.join(", ")}.`,
    );
    return false;
  }
  return true;
}

/**
 * Schedule the deletion of every output a retired target would own, for each
 * feature of this run. "Owns" is exactly what `--delete` already removes when
 * a feature's source becomes empty — each processor's `forDeletion` listing —
 * so a shared settings file the tool merges into is never removed, and a file
 * beside the managed paths is never listed.
 *
 * The sweeps are deferred into the run's own plan, so a path that a still
 * configured target writes in this run is claimed and survives.
 */
export function scheduleRetiredTargetSweeps({
  config,
  logger,
  sweepPlan,
  sourceLoadFailed,
}: {
  config: Config;
  logger: Logger;
  sweepPlan: OrphanSweepPlan;
  sourceLoadFailed: boolean;
}): void {
  if (!canRetire({ config, logger, sourceLoadFailed })) return;

  for (const toolTarget of config.getRetireTargets()) {
    const outputRoots = config.getOutputRoots(toolTarget);
    if (outputRoots.length === 0) {
      logger.warn(
        `Cannot retire ${toolTarget}: 'outputRoots' has no entry for it, so its outputs cannot be located.`,
      );
      continue;
    }

    for (const feature of config.getRetireFeatures()) {
      const spec = RETIREMENT_SPECS[feature];
      if (!spec.supportedTargets(config).includes(toolTarget)) continue;

      for (const outputRoot of outputRoots) {
        const params: ProcessorParams = {
          outputRoot,
          inputRoots: config.getInputRoots(),
          toolTarget,
          global: false,
          dryRun: config.isPreviewMode(),
          logger,
        };
        // Reported under the feature like any other sweep, so a `--json` plan
        // lists what retirement deletes.
        const featurePlan = sweepPlan.forFeature(feature);
        if (spec.kind === "file") {
          const processor = spec.create(params, config);
          const unownedPaths = new Set(spec.unownedPaths?.(params));
          featurePlan.defer({
            sweep: () => sweepFiles({ processor, sweepPlan, unownedPaths }),
            reportDeleted: () => processor.getRemovedPaths(),
            // A root rule file kept for its hand-written content is rewritten.
            reportWritten: () => processor.getSweepWrites(),
            reportFailedRemoval: () => processor.hasFailedRemoval(),
          });
        } else {
          const processor = spec.create(params, config);
          // Only skills are a directory feature, so the skills option is the
          // one that applies here. The ownership listing converts the sources
          // for the retired tool, which would repeat every conversion warning
          // (a skipped skill, say) for a tool the run is removing, so it runs
          // on a processor of its own with a silent logger.
          const preservedSkills = new PreservedSkillNames({
            names: config.getPreservedSkillNames(),
          });
          const ownershipProcessor =
            config.getPreserveUnownedSkills() || preservedSkills.hasNames()
              ? spec.create(
                  { ...params, logger: new ConsoleLogger({ verbose: false, silent: true }) },
                  config,
                )
              : undefined;
          featurePlan.defer({
            sweep: () =>
              sweepDirs({
                processor,
                sweepPlan,
                ownershipProcessor,
                preserveAll: config.getPreserveUnownedSkills(),
                preservedSkills,
              }),
            reportDeleted: () => processor.getRemovedPaths(),
            reportFailedRemoval: () => processor.hasFailedRemoval(),
          });
        }
      }
    }
  }
}

async function sweepFiles({
  processor,
  sweepPlan,
  unownedPaths,
}: {
  processor: FeatureProcessor;
  sweepPlan: OrphanSweepPlan;
  unownedPaths: Set<string>;
}): Promise<boolean> {
  const candidates = (
    await sweepPlan.rejectClaimed({
      items: await processor.loadToolFiles({ forDeletion: true }),
      getPath: (f) => f.getFilePath(),
    })
  ).filter((f) => !unownedPaths.has(resolve(f.getFilePath())));
  // Single-file features list their settable path whether or not it exists,
  // so a target that left nothing behind would otherwise report a deletion
  // on every run and keep `--check` failing.
  const present = await Promise.all(candidates.map((f) => fileExists(f.getFilePath())));
  const removed = await processor.removeOrphanAiFiles(
    candidates.filter((_, index) => present[index]),
    [],
  );
  // A file that could not be deleted is not in the count, and is still a
  // change this run owes.
  return removed > 0 || processor.hasFailedRemoval();
}

async function sweepDirs({
  processor,
  sweepPlan,
  ownershipProcessor,
  preserveAll,
  preservedSkills,
}: {
  processor: DirFeatureProcessor;
  sweepPlan: OrphanSweepPlan;
  /** Set only with `preserveUnownedSkills`, in either form; lists what the sources own. */
  ownershipProcessor: DirFeatureProcessor | undefined;
  /** `"preserveUnownedSkills": true`. */
  preserveAll: boolean;
  /** The list form of `preserveUnownedSkills`; holds no names for the boolean form. */
  preservedSkills: PreservedSkillNames;
}): Promise<boolean> {
  // With `"preserveUnownedSkills": true`, retirement removes only the skills
  // the current sources would generate for the retired target: those are the
  // only ones known to be Rulesync's. Anything else in its skills directory may
  // belong to another installer and is left in place.
  //
  // The list form removes every skill except the named ones, as `--delete`
  // does — but a named skill the sources generate is still removed: the list
  // is for third-party skills, and the retired tool's copy of a skill the
  // sources own is Rulesync's output, exactly what `true` removes. That
  // override needs the exact path: a listed `Lark-Shared` beside a generated
  // `lark-shared` is a different directory on a case-sensitive file system,
  // and the third-party one the list protects.
  const owned = ownershipProcessor ? await loadSourceOwnedPaths(ownershipProcessor) : undefined;
  const isDirOwned = (d: AiDir): boolean => owned?.isOwned(d.getDirPath()) ?? false;
  const isDirOwnedExactly = (d: AiDir): boolean => owned?.isOwnedExactly(d.getDirPath()) ?? false;
  // A candidate that names no file is never deleted by this sweep anyway.
  const isFlatFileOwned = (d: AiDir): boolean => {
    const flatFilePath = d.getFlatFilePath();
    return flatFilePath !== undefined && (owned?.isOwned(flatFilePath) ?? false);
  };
  const isFlatFileOwnedExactly = (d: AiDir): boolean => {
    const flatFilePath = d.getFlatFilePath();
    return flatFilePath !== undefined && (owned?.isOwnedExactly(flatFilePath) ?? false);
  };
  const dirs = await loadSkillSweepCandidates({
    processor,
    sweepPlan,
    kind: "directory",
    preserved: preservedSkills,
    isSourceOwned: isDirOwnedExactly,
  });
  const removedDirs = await processor.removeOrphanAiDirs(
    preserveAll ? dirs.filter(isDirOwned) : dirs,
    [],
  );
  const flatFiles = await loadSkillSweepCandidates({
    processor,
    sweepPlan,
    kind: "flatFile",
    preserved: preservedSkills,
    isSourceOwned: isFlatFileOwnedExactly,
  });
  const removedFlatFiles = await processor.removeOrphanFlatFiles({
    existingFlatFiles: preserveAll ? flatFiles.filter(isFlatFileOwned) : flatFiles,
    generatedDirs: [],
  });
  // A directory that could not be deleted is in neither count, and is still a
  // change this run owes.
  return removedDirs + removedFlatFiles > 0 || processor.hasFailedRemoval();
}

/**
 * The paths the current sources would write for the processor's target — each
 * directory, and the file a flattening tool writes in its place — as a
 * case-folded membership test, matching how the sweeps compare paths, and as an
 * exact one, for the decisions that must not reach a differently cased sibling.
 */
async function loadSourceOwnedPaths(processor: DirFeatureProcessor): Promise<{
  isOwned: (path: string) => boolean;
  isOwnedExactly: (path: string) => boolean;
}> {
  const sourceDirs = await processor.convertRulesyncDirsToToolDirs(
    await processor.loadRulesyncDirs(),
  );
  const exact = new Set(
    sourceDirs.flatMap((d) => {
      const flatFilePath = d.getFlatFilePath();
      return [d.getDirPath(), ...(flatFilePath === undefined ? [] : [flatFilePath])].map((path) =>
        resolve(path),
      );
    }),
  );
  const folded = new Set([...exact].map((path) => caseFoldIdentity(path)));
  return {
    isOwned: (path) => folded.has(caseFoldIdentity(resolve(path))),
    isOwnedExactly: (path) => exact.has(resolve(path)),
  };
}
