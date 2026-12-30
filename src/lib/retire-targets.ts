import { basename, dirname, resolve } from "node:path";

import type { Config } from "../config/config.js";
import { SKILL_FILE_NAME } from "../constants/general.js";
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
import type { FeatureProcessor } from "../types/feature-processor.js";
import type { Feature } from "../types/features.js";
import type { ToolFile } from "../types/tool-file.js";
import type { ToolTarget } from "../types/tool-targets.js";
import { stripControlCharacters } from "../utils/control-characters.js";
import { formatError } from "../utils/error.js";
import {
  addTrailingNewline,
  listDirectoryEntryNames,
  readFileContentOrNull,
} from "../utils/file.js";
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
      create: (params: ProcessorParams, config: Config) => SkillsProcessor;
    };

const createCommandsProcessor = (params: ProcessorParams, config: Config): CommandsProcessor =>
  new CommandsProcessor({
    ...params,
    flattenedCommandNaming: config.getFlattenedCommandNaming(),
  });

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
    create: createCommandsProcessor,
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
    create: (params, config) =>
      new SkillsProcessor({
        ...params,
        flattenedCommandNaming: config.getFlattenedCommandNaming(),
        // Only when the tool's commands are retired too: otherwise the
        // directories its commands are written as are still in use.
        ...(config.getRetireFeatures().includes("commands") && {
          loadRetiredCommandDirPaths: () => loadCommandSkillDirPaths({ params, config }),
        }),
      }),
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
 * The skill directories the current commands are written as for the tool, for
 * one whose commands are skills (Warp, Zed, Antigravity, ...); empty for every
 * other. Exactly the paths generation writes, so a directory of a command that
 * only another tool gets is not among them.
 *
 * A hand-written skill can share a command's name, so a directory whose
 * `SKILL.md` is not what the command generates is left out when either form of
 * `preserveUnownedSkills` is set, and otherwise when it holds other files too.
 */
async function loadCommandSkillDirPaths({
  params,
  config,
}: {
  params: ProcessorParams;
  config: Config;
}): Promise<ReadonlySet<string>> {
  if (!RETIREMENT_SPECS.commands.supportedTargets(config).includes(params.toolTarget)) {
    return new Set();
  }
  // The conversion repeats every warning of a generate for a tool the run is
  // removing, so its logger is silent.
  const processor = createCommandsProcessor(
    { ...params, logger: new ConsoleLogger({ verbose: false, silent: true }) },
    config,
  );
  let commandFiles: ToolFile[];
  try {
    commandFiles = await processor.convertRulesyncFilesToToolFiles(
      await processor.loadRulesyncFiles(),
    );
  } catch (error) {
    // No configured target may load the commands, so this can be the first
    // step that meets a source it cannot read.
    params.logger.warn(
      `Skipping the skill directories written for commands while retiring ${params.toolTarget}: ` +
        stripControlCharacters(formatError(error)),
    );
    return new Set();
  }
  const keepsUnownedSkills =
    config.getPreserveUnownedSkills() || config.getPreservedSkillNames().length > 0;
  const dirPaths = new Set<string>();
  for (const file of commandFiles) {
    const filePath = file.getFilePath();
    if (basename(filePath) !== SKILL_FILE_NAME) continue;
    const existing = await readFileContentOrNull(filePath);
    if (existing === null) continue;
    const dirPath = resolve(dirname(filePath));
    const isGenerated = addTrailingNewline(existing) === addTrailingNewline(file.getFileContent());
    if (
      isGenerated ||
      // Converted only for a directory that carries the marker of a codexcli
      // command, so an out-of-date one is known to be Rulesync's as well.
      params.toolTarget === "codexcli" ||
      (!keepsUnownedSkills && (await listDirectoryEntryNames(dirPath)).length === 1)
    ) {
      dirPaths.add(dirPath);
    }
  }
  return dirPaths;
}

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
  // A single-file feature lists its settable path whether or not it exists;
  // the shared sweep skips a path with nothing at it.
  const removed = await processor.removeOrphanAiFiles(candidates, []);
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
  processor: SkillsProcessor;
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
  // sources own is Rulesync's output, exactly what `true` removes.
  //
  // Both decisions need the exact path: a third-party `Lark-Shared` beside a
  // generated `lark-shared` is a different directory on a case-sensitive file
  // system, and not Rulesync's to remove. A copy whose name on disk differs
  // from the source's only in case (on a case-insensitive file system) or in
  // Unicode normalization (NFD on disk, as HFS+ stores names, against an NFC
  // source) is therefore kept too: the safe side for an option whose purpose
  // is to keep other installers' skills.
  const owned = ownershipProcessor ? await loadSourceOwnedPaths(ownershipProcessor) : undefined;
  // A directory listed for a retired command is one the sources write as well.
  const isDirOwned = (d: AiDir): boolean =>
    (owned?.(d.getDirPath()) ?? false) || processor.isRetiredCommandDir(d.getDirPath());
  // A candidate that names no file is never deleted by this sweep anyway.
  const isFlatFileOwned = (d: AiDir): boolean => {
    const flatFilePath = d.getFlatFilePath();
    return flatFilePath !== undefined && (owned?.(flatFilePath) ?? false);
  };
  const dirs = await loadSkillSweepCandidates({
    processor,
    sweepPlan,
    kind: "directory",
    preserved: preservedSkills,
    isSourceOwned: isDirOwned,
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
    isSourceOwned: isFlatFileOwned,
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
 * directory, and the file a flattening tool writes in its place — as an exact
 * membership test, so it never reaches a sibling spelled differently, whether
 * in case or in Unicode normalization.
 */
async function loadSourceOwnedPaths(
  processor: DirFeatureProcessor,
): Promise<(path: string) => boolean> {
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
  return (path) => exact.has(resolve(path));
}
