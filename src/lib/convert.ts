import { resolve } from "node:path";

import { Config } from "../config/config.js";
import { ChecksProcessor } from "../features/checks/checks-processor.js";
import { withCommandSourceCache } from "../features/commands/command-source-cache.js";
import { CommandsProcessor } from "../features/commands/commands-processor.js";
import { HooksProcessor } from "../features/hooks/hooks-processor.js";
import { IgnoreProcessor } from "../features/ignore/ignore-processor.js";
import { McpProcessor } from "../features/mcp/mcp-processor.js";
import { RulesyncMcp } from "../features/mcp/rulesync-mcp.js";
import { ModelsProcessor } from "../features/models/models-processor.js";
import { warnUnreadOpencodeJson } from "../features/opencode-config.js";
import { PermissionsProcessor } from "../features/permissions/permissions-processor.js";
import { RulesProcessor } from "../features/rules/rules-processor.js";
import { SkillsProcessor } from "../features/skills/skills-processor.js";
import { SubagentsProcessor } from "../features/subagents/subagents-processor.js";
import { WorkflowsProcessor } from "../features/workflows/workflows-processor.js";
import type { AiDir } from "../types/ai-dir.js";
import type { Feature } from "../types/features.js";
import { ErrorCodes } from "../types/json-output.js";
import type { ToolTarget } from "../types/tool-targets.js";
import { assertClaudecodeConfigDirOutsideInputRoots } from "../utils/claudecode-config-dir.js";
import { assertCodexHomeOutsideInputRoots, checkCodexHomeForRun } from "../utils/codex-home.js";
import { quoteForLog } from "../utils/control-characters.js";
import { assertKiroHomeOutsideInputRoots } from "../utils/kiro.js";
import type { Logger } from "../utils/logger.js";
import { isPackagingToolTarget } from "../utils/plugin-root.js";
import { quoteValueForWarning } from "../utils/quote-value.js";
import { type FeatureCounts, featureCountsByFeature, type WriteResult } from "../utils/result.js";
import {
  collectToolLoadFailures,
  hasToolLoadFailure,
  type ToolLoadFailure,
  withReportedLoadError,
} from "../utils/tool-load-failure.js";
import { resolveToolOutputRoot } from "../utils/tool-output-root.js";
import { isRecord } from "../utils/type-guards.js";
import { recordRunFeatures, resetRunWarningState } from "../utils/warned-once.js";
import { type RefusedWrite, toRefusedWrites } from "./generate-plan.js";
import { loadInsideOutputRoot } from "./tool-file-containment.js";

export type ConvertResult = FeatureCounts & {
  /**
   * The files whose write was refused (see `WriteResult.refusedPaths`) per
   * feature: they are left as they are, and were warned about. A feature that
   * refused nothing is absent.
   */
  refusedPathsByFeature: Partial<Record<Feature, readonly string[]>>;
  /** The source tool's files that would not load; absent when every file loaded. */
  loadFailures?: ToolLoadFailure[];
};

/** The refused writes of a conversion, listed as `generate` lists its own. */
export function buildConvertRefusedWrites(result: ConvertResult): RefusedWrite[] {
  return toRefusedWrites({
    features: Object.keys(featureCountsByFeature(result)),
    refusedPathsByFeature: result.refusedPathsByFeature,
  });
}

type ConvertContext = {
  config: Config;
  fromTool: ToolTarget;
  toTools: ToolTarget[];
  logger: Logger;
  /** Collects the refused writes of every feature and destination. */
  refusedPaths: Map<Feature, Set<string>>;
  /** The skill directories the converted commands are written to, resolved. */
  commandSkillDirPaths: Set<string>;
};

/**
 * Generic strategy describing how to run a single-feature conversion.
 *
 * `loadSource` / `toRulesync` / `fromRulesync` / `write` are processor-specific
 * adapter callbacks so this helper can drive both file-based processors
 * (`FeatureProcessor`) and the directory-based `SkillsProcessor` uniformly.
 */
type ConvertStrategy<TProcessor, TSourceItem, TRulesyncItem> = {
  feature: Feature;
  itemLabel: string;
  allTargets: readonly ToolTarget[];
  importableTargets?: readonly ToolTarget[];
  createProcessor: (params: { toolTarget: ToolTarget; dryRun: boolean }) => TProcessor;
  loadSource: (processor: TProcessor) => Promise<TSourceItem[]>;
  toRulesync: (processor: TProcessor, items: TSourceItem[]) => Promise<TRulesyncItem[]>;
  fromRulesync: (processor: TProcessor, items: TRulesyncItem[]) => Promise<TSourceItem[]>;
  write: (processor: TProcessor, items: TSourceItem[]) => Promise<WriteResult>;
};

/**
 * Refuse a `KIRO_HOME`, `CODEX_HOME` or `CLAUDE_CONFIG_DIR` that overlaps an
 * input root, for every tool of the conversion. Resolving the configuration
 * checks this only for its own targets, and the JS API resolves it for the
 * source tool alone.
 */
function assertHomesOutsideInputRoots({
  config,
  toolTargets,
}: {
  config: Config;
  toolTargets: readonly ToolTarget[];
}): void {
  if (!config.getGlobal()) return;
  if (toolTargets.includes("kiro-cli")) {
    assertKiroHomeOutsideInputRoots({ inputRoots: config.getInputRoots() });
  }
  if (toolTargets.includes("codexcli")) {
    assertCodexHomeOutsideInputRoots({ inputRoots: config.getInputRoots() });
  }
  if (toolTargets.includes("claudecode") || toolTargets.includes("claudecode-legacy")) {
    assertClaudecodeConfigDirOutsideInputRoots({ inputRoots: config.getInputRoots() });
  }
}

type ConvertParams = {
  config: Config;
  fromTool: ToolTarget;
  toTools: ToolTarget[];
  logger: Logger;
};

/**
 * Convert configuration files between AI tools without writing intermediate
 * `.rulesync/` files to disk. Rulesync file instances live in memory only.
 * A source file that would not load does not stop the rest: it is reported and
 * listed in `loadFailures`.
 */
export async function convertFromTool(params: ConvertParams): Promise<ConvertResult> {
  const { result, failures } = await collectToolLoadFailures({
    operation: () => convertFeatures(params),
    tool: params.fromTool,
    participle: "converted",
    errorCode: ErrorCodes.CONVERT_FAILED,
    logger: params.logger,
  });
  return failures.length > 0 ? { ...result, loadFailures: failures } : result;
}

async function convertFeatures(params: ConvertParams): Promise<ConvertResult> {
  // Diagnostics are reported once per run, so a run that follows another in the
  // same process starts from a clean slate.
  resetRunWarningState();
  // The source's only: a loader reads them to say what another feature would have
  // carried. A destination's writer would take them for the features of a `generate`.
  recordRunFeatures(params.fromTool, params.config.getFeatures(params.fromTool));

  const packagingTarget = [params.fromTool, ...params.toTools].find(isPackagingToolTarget);
  if (packagingTarget) {
    throw new Error(
      `Plugin packaging target '${packagingTarget}' is not supported by convert. ` +
        "Use import with the plugin directory as outputRoot (--output-root) and generate " +
        "with it in outputRoots (--output-roots).",
    );
  }

  const { config, fromTool, toTools, logger } = params;
  const toolTargets = [fromTool, ...toTools];
  assertHomesOutsideInputRoots({ config, toolTargets });
  checkCodexHomeForRun({
    global: config.getGlobal(),
    toolTargets,
    // The source tool's features decide what is converted.
    getFeatures: () => config.getFeatures(fromTool),
    logger,
  });

  await warnUnreadOpencodeJson({
    tool: fromTool,
    features: config.getFeatures(fromTool),
    outputRoot: resolveToolOutputRoot({
      outputRoot: getOutputRoot(config),
      toolTarget: fromTool,
      feature: "mcp",
      global: config.getGlobal(),
    }),
    global: config.getGlobal(),
    operation: "convert",
    logger,
  });

  const refusedPaths = new Map<Feature, Set<string>>();
  const ctx: ConvertContext = { ...params, refusedPaths, commandSkillDirPaths: new Set() };

  const [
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
  ] = [
    await runFeatureConvert(ctx, buildRulesStrategy(ctx)),
    await runFeatureConvert(ctx, buildIgnoreStrategy(ctx)),
    await runFeatureConvert(ctx, buildMcpStrategy(ctx)),
    await runFeatureConvert(ctx, buildModelsStrategy(ctx)),
    await runFeatureConvert(ctx, buildCommandsStrategy(ctx)),
    await runFeatureConvert(ctx, buildSubagentsStrategy(ctx)),
    await runFeatureConvert(ctx, buildSkillsStrategy(ctx)),
    await runFeatureConvert(ctx, buildHooksStrategy(ctx)),
    await runFeatureConvert(ctx, buildPermissionsStrategy(ctx)),
    await runFeatureConvert(ctx, buildChecksStrategy(ctx)),
    await runFeatureConvert(ctx, buildWorkflowsStrategy(ctx)),
  ];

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
    refusedPathsByFeature: Object.fromEntries(
      [...refusedPaths].map(([feature, paths]) => [feature, [...paths].toSorted()]),
    ),
  };
}

async function runFeatureConvert<TProcessor, TSourceItem, TRulesyncItem>(
  ctx: ConvertContext,
  strategy: ConvertStrategy<TProcessor, TSourceItem, TRulesyncItem>,
): Promise<number> {
  const { config, fromTool, toTools, logger } = ctx;
  const {
    feature,
    itemLabel,
    allTargets,
    importableTargets = allTargets,
    createProcessor,
    loadSource,
    toRulesync,
    fromRulesync,
    write,
  } = strategy;

  if (!config.getFeatures(fromTool).includes(feature)) {
    return 0;
  }

  if (!allTargets.includes(fromTool)) {
    logger.warn(`Source tool '${fromTool}' does not support feature '${feature}'. Skipping.`);
    return 0;
  }

  if (!importableTargets.includes(fromTool)) {
    logger.warn(`Conversion from ${fromTool} ${feature} is not supported. Skipping.`);
    return 0;
  }

  const sourceProcessor = createProcessor({ toolTarget: fromTool, dryRun: false });
  const global = config.getGlobal();
  // Nothing linked out of the source tool's output root is read, so nothing
  // from outside the project reaches the destination tools' files.
  const sourceItems = await loadInsideOutputRoot({
    outputRoot: resolveToolOutputRoot({
      outputRoot: getOutputRoot(config),
      toolTarget: fromTool,
      feature,
      global,
    }),
    global,
    feature,
    operation: "convert",
    logger,
    load: () => loadSource(sourceProcessor),
  });
  if (sourceItems.length === 0) {
    if (!hasToolLoadFailure(feature)) {
      logger.warn(`No ${feature} files found for ${fromTool}. Skipping ${feature} conversion.`);
    }
    return 0;
  }

  const rulesyncItems = await withReportedLoadError({
    feature,
    message: `Failed to convert ${feature}`,
    logger,
    operation: () => toRulesync(sourceProcessor, sourceItems),
  });
  if (rulesyncItems.length === 0 && hasToolLoadFailure(feature)) {
    return 0;
  }

  let totalCount = 0;
  for (const toTool of toTools) {
    if (!allTargets.includes(toTool)) {
      logger.warn(`Destination tool '${toTool}' does not support feature '${feature}'. Skipping.`);
      continue;
    }

    const destProcessor = createProcessor({
      toolTarget: toTool,
      dryRun: config.isPreviewMode(),
    });

    const destItems = await fromRulesync(destProcessor, rulesyncItems);
    const { count, refusedPaths = [] } = await write(destProcessor, destItems);
    if (refusedPaths.length > 0) {
      ctx.refusedPaths.set(
        feature,
        new Set([...(ctx.refusedPaths.get(feature) ?? []), ...refusedPaths]),
      );
    }
    totalCount += count;

    if (config.getVerbose() && count > 0) {
      const verb = config.isPreviewMode() ? "Would convert" : "Converted";
      logger.success(`${verb} ${count} ${itemLabel} for ${toTool}`);
    }
  }

  return totalCount;
}

function getOutputRoot(config: Config): string {
  return config.getOutputRoots()[0] ?? ".";
}

function buildRulesStrategy(ctx: ConvertContext) {
  const { config, logger, fromTool, toTools } = ctx;
  const global = config.getGlobal();
  const outputRoot = getOutputRoot(config);
  const allTargets = RulesProcessor.getToolTargets({ global });
  // Every tool shares the one output root here, so `.claude/rules/` is there
  // when claudecode is the source or one of the destinations, and a
  // destination that also reads it (Amp) can leave those rules to it. The
  // same conditions as `getClaudecodeRulesCoTarget` in generate.ts keep its
  // own copy otherwise: the root must be the project root (Amp reads
  // `.claude/rules/` there only), and no other tool of the conversion may
  // share its root file or non-root directory. Convert has no `include`.
  const claudecodeRulesCoTarget = (toolTarget: ToolTarget) =>
    !global &&
    resolve(outputRoot) === resolve(process.cwd()) &&
    (fromTool === "claudecode" || toTools.includes("claudecode")) &&
    ![fromTool, ...toTools].some(
      (otherTarget) =>
        otherTarget !== toolTarget &&
        otherTarget !== "claudecode" &&
        RulesProcessor.sharesProjectRulePaths({ toolTarget, otherTarget }),
    )
      ? {}
      : undefined;
  return {
    feature: "rules" as const,
    itemLabel: "rule file(s)",
    allTargets,
    createProcessor: ({ toolTarget, dryRun }) =>
      new RulesProcessor({
        outputRoot: resolveToolOutputRoot({ outputRoot, toolTarget, feature: "rules", global }),
        toolTarget,
        global,
        dryRun,
        logger,
        // The source's language block is stripped on the way in, so the
        // destination's root file only carries one when the key is passed on.
        language: config.getLanguage(),
        // Read only the fenced part of a source root file, and fence the
        // destination's root file, as `import` and `generate` do.
        preserveUnmanagedContent: config.getPreserveUnmanagedRuleContent(),
        claudecodeRulesCoTarget: claudecodeRulesCoTarget(toolTarget),
        sharesOutputRootWithAmp: [fromTool, ...toTools].includes("amp") && toolTarget !== "amp",
      }),
    loadSource: (p) => p.loadToolFiles(),
    toRulesync: (p, files) => p.convertToolFilesToRulesyncFiles(files),
    fromRulesync: (p, files) => p.convertRulesyncFilesToToolFiles(files),
    write: (p, files) => p.writeAiFiles(files),
  } satisfies ConvertStrategy<
    RulesProcessor,
    Awaited<ReturnType<RulesProcessor["loadToolFiles"]>>[number],
    Awaited<ReturnType<RulesProcessor["convertToolFilesToRulesyncFiles"]>>[number]
  >;
}

function buildIgnoreStrategy(ctx: ConvertContext) {
  const { config, logger } = ctx;
  const global = config.getGlobal();
  const outputRoot = getOutputRoot(config);
  const allTargets = IgnoreProcessor.getToolTargets({ global });

  return {
    feature: "ignore" as const,
    itemLabel: "ignore file(s)",
    allTargets,
    createProcessor: ({ toolTarget, dryRun }) =>
      new IgnoreProcessor({
        outputRoot: resolveToolOutputRoot({ outputRoot, toolTarget, feature: "ignore", global }),
        toolTarget,
        global,
        dryRun,
        logger,
        featureOptions: config.getFeatureOptions(toolTarget, "ignore"),
      }),
    loadSource: (p) => p.loadToolFiles(),
    toRulesync: (p, files) => p.convertToolFilesToRulesyncFiles(files),
    fromRulesync: (p, files) => p.convertRulesyncFilesToToolFiles(files),
    write: (p, files) => p.writeAiFiles(files),
  } satisfies ConvertStrategy<
    IgnoreProcessor,
    Awaited<ReturnType<IgnoreProcessor["loadToolFiles"]>>[number],
    Awaited<ReturnType<IgnoreProcessor["convertToolFilesToRulesyncFiles"]>>[number]
  >;
}

function buildMcpStrategy(ctx: ConvertContext) {
  const { config, logger } = ctx;
  const global = config.getGlobal();
  const outputRoot = getOutputRoot(config);
  const allTargets = McpProcessor.getToolTargets({ global });

  return {
    feature: "mcp" as const,
    itemLabel: "MCP file(s)",
    allTargets,
    createProcessor: ({ toolTarget, dryRun }) =>
      new McpProcessor({
        outputRoot: resolveToolOutputRoot({ outputRoot, toolTarget, feature: "mcp", global }),
        toolTarget,
        global,
        dryRun,
        logger,
        featureOptions: config.getFeatureOptions(toolTarget, "mcp"),
        // Converting into an existing tool config keeps the servers it did
        // not write when the option is on, as `generate` does.
        preserveUnownedMcpServers: config.getPreserveUnownedMcpServers(),
      }),
    loadSource: (p) => p.loadToolFiles(),
    toRulesync: async (p, files) => {
      const rulesyncFiles = await p.convertToolFilesToRulesyncFiles(files);
      for (const file of rulesyncFiles) {
        if (!(file instanceof RulesyncMcp)) continue;
        // Only the shape: `import` checks the servers too, and would refuse
        // values that the destinations accept, such as a number in `env`.
        const json: unknown = file.getJson();
        if (!isRecord(json) || !isRecord(json.mcpServers)) {
          throw new Error("Expected an object with an object of MCP servers");
        }
        for (const [serverName, serverConfig] of Object.entries(json.mcpServers)) {
          if (!isRecord(serverConfig)) {
            throw new Error(
              `Expected MCP server ${quoteValueForWarning(serverName)} to be an object`,
            );
          }
        }
      }
      return rulesyncFiles;
    },
    fromRulesync: (p, files) => p.convertRulesyncFilesToToolFiles(files),
    write: (p, files) => p.writeAiFiles(files),
  } satisfies ConvertStrategy<
    McpProcessor,
    Awaited<ReturnType<McpProcessor["loadToolFiles"]>>[number],
    Awaited<ReturnType<McpProcessor["convertToolFilesToRulesyncFiles"]>>[number]
  >;
}

function buildModelsStrategy(ctx: ConvertContext) {
  const { config, logger } = ctx;
  const global = config.getGlobal();
  const outputRoot = getOutputRoot(config);
  const allTargets = ModelsProcessor.getToolTargets({ global });

  return {
    feature: "models" as const,
    itemLabel: "models file(s)",
    allTargets,
    createProcessor: ({ toolTarget, dryRun }) =>
      new ModelsProcessor({
        outputRoot: resolveToolOutputRoot({ outputRoot, toolTarget, feature: "models", global }),
        toolTarget,
        global,
        dryRun,
        logger,
      }),
    loadSource: (p) => p.loadToolFiles(),
    toRulesync: (p, files) => p.convertToolFilesToRulesyncFiles(files),
    fromRulesync: (p, files) => p.convertRulesyncFilesToToolFiles(files),
    write: (p, files) => p.writeAiFiles(files),
  } satisfies ConvertStrategy<
    ModelsProcessor,
    Awaited<ReturnType<ModelsProcessor["loadToolFiles"]>>[number],
    Awaited<ReturnType<ModelsProcessor["convertToolFilesToRulesyncFiles"]>>[number]
  >;
}

function buildCommandsStrategy(ctx: ConvertContext) {
  const { config, logger, toTools } = ctx;
  const global = config.getGlobal();
  const outputRoot = getOutputRoot(config);
  const allTargets = CommandsProcessor.getToolTargets({ global, includeSimulated: false });
  const resolvedRoot = (toolTarget: ToolTarget) =>
    resolveToolOutputRoot({ outputRoot, toolTarget, feature: "commands", global });

  return {
    feature: "commands" as const,
    itemLabel: "command file(s)",
    allTargets,
    createProcessor: ({ toolTarget, dryRun }) =>
      new CommandsProcessor({
        outputRoot: resolvedRoot(toolTarget),
        toolTarget,
        global,
        dryRun,
        logger,
        flattenedCommandNaming: config.getFlattenedCommandNaming(),
        // The destination targets writing into the same root, so a target
        // whose output collides with another's defers to it (mirrors
        // `getCommandsRunToolTargets` in generate.ts).
        runToolTargets: toTools.filter(
          (target) =>
            allTargets.includes(target) && resolvedRoot(target) === resolvedRoot(toolTarget),
        ),
      }),
    loadSource: (p) => p.loadToolFiles(),
    toRulesync: (p, files) => p.convertToolFilesToRulesyncFiles(files),
    fromRulesync: async (p, files) => {
      const toolFiles = await p.convertRulesyncFilesToToolFiles(files);
      for (const dirPath of toolFiles.flatMap((file) => file.getClaimedDirPaths())) {
        ctx.commandSkillDirPaths.add(resolve(dirPath));
      }
      return toolFiles;
    },
    write: (p, files) => p.writeAiFiles(files),
  } satisfies ConvertStrategy<
    CommandsProcessor,
    Awaited<ReturnType<CommandsProcessor["loadToolFiles"]>>[number],
    Awaited<ReturnType<CommandsProcessor["convertToolFilesToRulesyncFiles"]>>[number]
  >;
}

function buildSubagentsStrategy(ctx: ConvertContext) {
  const { config, logger } = ctx;
  const global = config.getGlobal();
  const outputRoot = getOutputRoot(config);
  const allTargets = SubagentsProcessor.getToolTargets({ global, includeSimulated: false });
  const importableTargets = SubagentsProcessor.getToolTargets({
    global,
    includeSimulated: false,
    importOnly: true,
  });

  return {
    feature: "subagents" as const,
    itemLabel: "subagent file(s)",
    allTargets,
    importableTargets,
    createProcessor: ({ toolTarget, dryRun }) =>
      new SubagentsProcessor({
        outputRoot: resolveToolOutputRoot({ outputRoot, toolTarget, feature: "subagents", global }),
        toolTarget,
        global,
        dryRun,
        logger,
      }),
    loadSource: (p) => p.loadToolFiles(),
    toRulesync: (p, files) => p.convertToolFilesToRulesyncFiles(files),
    fromRulesync: (p, files) => p.convertRulesyncFilesToToolFiles(files),
    write: (p, files) => p.writeAiFiles(files),
  } satisfies ConvertStrategy<
    SubagentsProcessor,
    Awaited<ReturnType<SubagentsProcessor["loadToolFiles"]>>[number],
    Awaited<ReturnType<SubagentsProcessor["convertToolFilesToRulesyncFiles"]>>[number]
  >;
}

/**
 * Warn about a skill written to the directory a command of this conversion was
 * just written to. Unlike `generate`, a conversion has no sources to look the
 * skill up in before it writes the command.
 */
function warnCommandSkillCollisions({
  ctx,
  toolDirs,
}: {
  ctx: ConvertContext;
  toolDirs: readonly AiDir[];
}): void {
  for (const dirPath of new Set(toolDirs.map((dir) => dir.getDirPath()))) {
    // Deleted, so targets sharing the directory report it once.
    if (ctx.commandSkillDirPaths.delete(resolve(dirPath))) {
      ctx.logger.warn(
        `A command and a skill are both written to ${quoteForLog(dirPath)}: the skill replaces ` +
          "the command's SKILL.md, but other files of the command stay beside it. Rename one of " +
          "them and convert again to keep both.",
      );
    }
  }
}

function buildSkillsStrategy(ctx: ConvertContext) {
  const { config, logger } = ctx;
  const global = config.getGlobal();
  const outputRoot = getOutputRoot(config);
  const allTargets = SkillsProcessor.getToolTargets({ global });

  return {
    feature: "skills" as const,
    itemLabel: "skill(s)",
    allTargets,
    createProcessor: ({ toolTarget, dryRun }) =>
      new SkillsProcessor({
        outputRoot: resolveToolOutputRoot({ outputRoot, toolTarget, feature: "skills", global }),
        toolTarget,
        global,
        dryRun,
        flattenedCommandNaming: config.getFlattenedCommandNaming(),
        logger,
      }),
    loadSource: (p) => withCommandSourceCache(() => p.loadToolDirs()),
    toRulesync: (p, dirs) => p.convertToolDirsToRulesyncDirs(dirs),
    fromRulesync: async (p, dirs) => {
      const toolDirs = await p.convertRulesyncDirsToToolDirs(dirs);
      warnCommandSkillCollisions({ ctx, toolDirs });
      return toolDirs;
    },
    write: (p, dirs) => p.writeAiDirs(dirs),
  } satisfies ConvertStrategy<
    SkillsProcessor,
    Awaited<ReturnType<SkillsProcessor["loadToolDirs"]>>[number],
    Awaited<ReturnType<SkillsProcessor["convertToolDirsToRulesyncDirs"]>>[number]
  >;
}

function buildHooksStrategy(ctx: ConvertContext) {
  const { config, logger } = ctx;
  const global = config.getGlobal();
  const outputRoot = getOutputRoot(config);
  const allTargets = HooksProcessor.getToolTargets({ global });
  const importableTargets = HooksProcessor.getToolTargets({ global, importOnly: true });

  return {
    feature: "hooks" as const,
    itemLabel: "hooks file(s)",
    allTargets,
    importableTargets,
    createProcessor: ({ toolTarget, dryRun }) =>
      new HooksProcessor({
        outputRoot: resolveToolOutputRoot({ outputRoot, toolTarget, feature: "hooks", global }),
        toolTarget,
        global,
        dryRun,
        logger,
        preserveUnownedHooks: config.getPreserveUnownedHooks(),
        refuseNonBooleanFailClosed: true,
        forConversion: true,
      }),
    loadSource: (p) => p.loadToolFiles(),
    toRulesync: (p, files) => p.convertToolFilesToRulesyncFiles(files),
    fromRulesync: (p, files) => p.convertRulesyncFilesToToolFiles(files),
    write: (p, files) => p.writeAiFiles(files),
  } satisfies ConvertStrategy<
    HooksProcessor,
    Awaited<ReturnType<HooksProcessor["loadToolFiles"]>>[number],
    Awaited<ReturnType<HooksProcessor["convertToolFilesToRulesyncFiles"]>>[number]
  >;
}

function buildPermissionsStrategy(ctx: ConvertContext) {
  const { config, logger } = ctx;
  const global = config.getGlobal();
  const outputRoot = getOutputRoot(config);
  const allTargets = PermissionsProcessor.getToolTargets({ global });
  const importableTargets = PermissionsProcessor.getToolTargets({ global, importOnly: true });

  return {
    feature: "permissions" as const,
    itemLabel: "permissions file(s)",
    allTargets,
    importableTargets,
    createProcessor: ({ toolTarget, dryRun }) =>
      new PermissionsProcessor({
        outputRoot: resolveToolOutputRoot({
          outputRoot,
          toolTarget,
          feature: "permissions",
          global,
        }),
        toolTarget,
        global,
        dryRun,
        logger,
      }),
    loadSource: (p) => p.loadToolFiles(),
    toRulesync: (p, files) => p.convertToolFilesToRulesyncFiles(files),
    fromRulesync: (p, files) => p.convertRulesyncFilesToToolFiles(files),
    write: (p, files) => p.writeAiFiles(files),
  } satisfies ConvertStrategy<
    PermissionsProcessor,
    Awaited<ReturnType<PermissionsProcessor["loadToolFiles"]>>[number],
    Awaited<ReturnType<PermissionsProcessor["convertToolFilesToRulesyncFiles"]>>[number]
  >;
}

function buildChecksStrategy(ctx: ConvertContext) {
  const { config, logger } = ctx;
  const global = config.getGlobal();
  const outputRoot = getOutputRoot(config);
  const allTargets = ChecksProcessor.getToolTargets({ global });

  return {
    feature: "checks" as const,
    itemLabel: "check file(s)",
    allTargets,
    createProcessor: ({ toolTarget, dryRun }) =>
      new ChecksProcessor({
        outputRoot: resolveToolOutputRoot({ outputRoot, toolTarget, feature: "checks", global }),
        toolTarget,
        global,
        dryRun,
        logger,
      }),
    loadSource: (p) => p.loadToolFiles(),
    toRulesync: (p, files) => p.convertToolFilesToRulesyncFiles(files),
    fromRulesync: (p, files) => p.convertRulesyncFilesToToolFiles(files),
    write: (p, files) => p.writeAiFiles(files),
  } satisfies ConvertStrategy<
    ChecksProcessor,
    Awaited<ReturnType<ChecksProcessor["loadToolFiles"]>>[number],
    Awaited<ReturnType<ChecksProcessor["convertToolFilesToRulesyncFiles"]>>[number]
  >;
}

function buildWorkflowsStrategy(ctx: ConvertContext) {
  const { config, logger } = ctx;
  const global = config.getGlobal();
  const outputRoot = getOutputRoot(config);
  const allTargets = WorkflowsProcessor.getToolTargets({ global });

  return {
    feature: "workflows" as const,
    itemLabel: "workflow file(s)",
    allTargets,
    createProcessor: ({ toolTarget, dryRun }) =>
      new WorkflowsProcessor({
        outputRoot: resolveToolOutputRoot({ outputRoot, toolTarget, feature: "workflows", global }),
        toolTarget,
        global,
        dryRun,
        logger,
      }),
    loadSource: (p) => p.loadToolFiles(),
    toRulesync: (p, files) => p.convertToolFilesToRulesyncFiles(files),
    fromRulesync: (p, files) => p.convertRulesyncFilesToToolFiles(files),
    write: (p, files) => p.writeAiFiles(files),
  } satisfies ConvertStrategy<
    WorkflowsProcessor,
    Awaited<ReturnType<WorkflowsProcessor["loadToolFiles"]>>[number],
    Awaited<ReturnType<WorkflowsProcessor["convertToolFilesToRulesyncFiles"]>>[number]
  >;
}
