import { ConfigResolver } from "../config/config-resolver.js";
import { Config } from "../config/config.js";
import { buildConvertRefusedWrites, convertFromTool, type ConvertResult } from "../lib/convert.js";
import type { RefusedWrite } from "../lib/generate-plan.js";
import { type RulesyncFeatures } from "../types/features.js";
import { resolveToolTargetAlias } from "../types/tool-target-aliases.js";
import { ALL_TOOL_TARGETS, type ToolTarget, ToolTargetSchema } from "../types/tool-targets.js";
import { WarningCollectingLogger } from "../utils/logger.js";
import { calculateTotalCount, pickFeatureCounts } from "../utils/result.js";
import { describeToolLoadFailures } from "../utils/tool-load-failure.js";
import * as v from "../utils/valibot.js";
import { runMcpOperation } from "./command-runner.js";
import { assertOutputRootsOutsideRulesyncDir } from "./path-options.js";
import { type McpResultCounts, type McpWarnings, warningsField } from "./types.js";

/**
 * Schema for convert options, mirroring every CLI `convert` flag (`--from`,
 * `--to`, `--features`, `--global`, `--dry-run`).
 * Excluded parameters:
 * - verbose: Meaningless in MCP (no console output)
 * - silent: Meaningless in MCP
 * The CLI has no output-root or config-path flag for convert, so neither does
 * this schema: conversion always reads and writes under process.cwd() (or the
 * home directory with `global`).
 */
export const convertOptionsSchema = v.object({
  from: v.string(),
  to: v.array(v.string()),
  features: v.optional(v.array(v.string())),
  global: v.optional(v.boolean()),
  dryRun: v.optional(v.boolean()),
});

export type ConvertOptions = v.InferOutput<typeof convertOptionsSchema>;

export type McpConvertResult = {
  success: boolean;
  result?: McpResultCounts;
  config?: {
    from: string;
    to: string[];
    features: string[];
    global: boolean;
    dryRun: boolean;
  };
  /** Files left as they are because their write was refused. */
  refused?: RefusedWrite[];
  error?: string;
} & McpWarnings;

function parseToolTarget(value: string, label: string): ToolTarget {
  const result = v.safeParse(ToolTargetSchema, resolveToolTargetAlias({ name: value }));
  if (!result.success) {
    throw new Error(
      `Invalid ${label} tool '${value}'. Must be one of: ${ALL_TOOL_TARGETS.join(", ")}`,
    );
  }
  return result.data;
}

/**
 * Execute the rulesync convert command via MCP
 * Configuration priority: MCP Parameters > rulesync.local.jsonc > rulesync.jsonc > Default values
 */
export async function executeConvert(options: ConvertOptions): Promise<McpConvertResult> {
  // Declared before the run so a run that warns and then fails still reports
  // what it warned about.
  const logger = new WarningCollectingLogger({ verbose: false, silent: true });

  return await runMcpOperation({
    logger,
    operation: async () => {
      // Validate from
      if (!options.from) {
        return {
          success: false,
          error: "from is required. Please specify a source tool to convert from.",
        };
      }

      // Validate to
      if (!options.to || options.to.length === 0) {
        return {
          success: false,
          error: "to is required and must not be empty. Please specify destination tools.",
        };
      }

      const fromTool = parseToolTarget(options.from, "source");
      const toToolsRaw = options.to.map((t) => parseToolTarget(t, "destination"));
      const toTools = Array.from(new Set(toToolsRaw));

      if (toTools.includes(fromTool)) {
        return {
          success: false,
          error:
            `Destination tools must not include the source tool '${fromTool}'. ` +
            `Converting a tool onto itself is likely a mistake and may cause lossy round-trips.`,
        };
      }

      // Resolve config with MCP parameters taking precedence
      // ConfigResolver handles: CLI options > rulesync.local.jsonc > rulesync.jsonc > defaults
      // In MCP context, options act as CLI options (highest priority)
      // Pass both source and destinations as `targets` so per-target feature maps
      // in `rulesync.jsonc` are honored for every tool involved. Default features
      // to `*` so every feature that both tools support is attempted.
      const config = await ConfigResolver.resolve({
        targets: [fromTool, ...toTools],
        features: (options.features ?? ["*"]) as RulesyncFeatures,
        global: options.global,
        dryRun: options.dryRun,
        // Always use default outputRoots (process.cwd()) and configPath
        // verbose and silent are meaningless in MCP context
        verbose: false,
        silent: true,
      });

      // Under `global` the resolver replaces the output roots with the home
      // directory, which is not the caller's choice.
      if (!config.getGlobal()) {
        await assertOutputRootsOutsideRulesyncDir({
          paths: config.getOutputRoots(),
          label: "outputRoots (as resolved)",
        });
      }

      const convertResult = await convertFromTool({ config, fromTool, toTools, logger });

      return buildResponse({ convertResult, config, fromTool, toTools, logger });
    },
  });
}

function buildResponse(params: {
  convertResult: ConvertResult;
  config: Config;
  fromTool: ToolTarget;
  toTools: ToolTarget[];
  logger: WarningCollectingLogger;
}): McpConvertResult {
  const { convertResult, config, fromTool, toTools, logger } = params;

  const totalCount = calculateTotalCount(convertResult);
  const refused = buildConvertRefusedWrites(convertResult);

  const { loadFailures = [] } = convertResult;

  return {
    // The files that did load are written, so the counts are reported either way.
    ...(loadFailures.length === 0
      ? { success: true }
      : {
          success: false,
          error: describeToolLoadFailures({
            tool: fromTool,
            participle: "converted",
            failures: loadFailures,
            withReasons: true,
          }),
        }),
    result: {
      ...pickFeatureCounts(convertResult),
      totalCount,
    },
    config: {
      from: fromTool,
      to: toTools,
      features: config.getFeatures(),
      global: config.getGlobal(),
      dryRun: config.isPreviewMode(),
    },
    ...(refused.length > 0 && { refused }),
    ...warningsField(logger),
  };
}

export const convertTools = {
  executeConvert: {
    execute: async (options: ConvertOptions): Promise<string> => {
      const result = await executeConvert(options);
      return JSON.stringify(result, null, 2);
    },
  },
};
