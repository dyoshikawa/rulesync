import { ConfigResolver } from "../config/config-resolver.js";
import { Config } from "../config/config.js";
import { getImportDestination, importFromTool, type ImportResult } from "../lib/import.js";
import { type RulesyncFeatures } from "../types/features.js";
import { type RulesyncTargets, type ToolTarget } from "../types/tool-targets.js";
import { WarningCollectingLogger } from "../utils/logger.js";
import { calculateTotalCount, pickFeatureCounts } from "../utils/result.js";
import { describeToolLoadFailures } from "../utils/tool-load-failure.js";
import * as v from "../utils/valibot.js";
import { runMcpOperation } from "./command-runner.js";
import {
  assertOptionalPathOptionWithinCwd,
  assertOutputRootsOutsideRulesyncDir,
} from "./path-options.js";
import { type McpResultCounts, type McpWarnings, warningsField } from "./types.js";

/**
 * Schema for import options, mirroring the CLI's `import` flags.
 *
 * Import reads from exactly one tool. `targets` mirrors the CLI's `--targets`
 * (a list that must hold exactly one tool); `target` is the older single-value
 * form and keeps working. Pass one of them, not both.
 *
 * Excluded parameters:
 * - verbose: Meaningless in MCP (no console output)
 * - silent: Meaningless in MCP
 */
export const importOptionsSchema = v.object({
  target: v.optional(v.string()),
  targets: v.optional(v.array(v.string())),
  features: v.optional(v.array(v.string())),
  global: v.optional(v.boolean()),
  /**
   * Root directory containing the tool configuration to import, inside the
   * project (CLI: `--output-root`). Defaults to the project directory.
   */
  outputRoot: v.optional(v.string()),
});

export type ImportOptions = v.InferOutput<typeof importOptionsSchema>;

export type McpImportResult = {
  success: boolean;
  result?: McpResultCounts;
  config?: {
    target: string;
    features: string[];
    global: boolean;
    outputRoots: string[];
  };
  /** The source tree the files were written to; absent when nothing was imported. */
  destination?: string;
  error?: string;
} & McpWarnings;

/**
 * Execute the rulesync import command via MCP
 * Configuration priority: MCP Parameters > rulesync.local.jsonc > rulesync.jsonc > Default values
 */
export async function executeImport(options: ImportOptions): Promise<McpImportResult> {
  // Declared before the run so a run that warns and then fails still reports
  // what it warned about.
  const logger = new WarningCollectingLogger({ verbose: false, silent: true });

  return await runMcpOperation({
    logger,
    operation: async () => {
      const targetResult = resolveImportTarget(options);
      if ("error" in targetResult) {
        return { success: false, error: targetResult.error };
      }

      await assertOptionalPathOptionWithinCwd({ path: options.outputRoot, label: "outputRoot" });
      if (options.outputRoot !== undefined) {
        await assertOutputRootsOutsideRulesyncDir({
          paths: [options.outputRoot],
          label: "outputRoot",
        });
      }

      // Resolve config with MCP parameters taking precedence
      // ConfigResolver handles: CLI options > rulesync.local.jsonc > rulesync.jsonc > defaults
      // In MCP context, options act as CLI options (highest priority)
      const config = await ConfigResolver.resolve({
        targets: [targetResult.target] as RulesyncTargets,
        features: options.features as RulesyncFeatures | undefined,
        global: options.global,
        outputRoots: options.outputRoot !== undefined ? [options.outputRoot] : undefined,
        // verbose and silent are meaningless in MCP context
        verbose: false,
        silent: true,
      });

      const tool = config.getTargets()[0] as ToolTarget;
      // Under `global` the resolver replaces the output roots with the home
      // directory, which is not the caller's choice.
      if (!config.getGlobal()) {
        await assertOutputRootsOutsideRulesyncDir({
          paths: config.getOutputRoots(),
          label: "outputRoots (as resolved)",
        });
      }

      const importResult = await importFromTool({ config, tool, logger });

      return buildResponse({ importResult, config, tool, logger });
    },
  });
}

/**
 * Picks the single tool to import from out of `target` (legacy) or `targets`
 * (CLI parity), applying the CLI's rule that only one tool is imported at a time.
 */
function resolveImportTarget(options: ImportOptions): { target: string } | { error: string } {
  if (options.target !== undefined && options.targets !== undefined) {
    return { error: "Specify either target or targets, not both." };
  }

  if (options.targets !== undefined) {
    if (options.targets.length > 1) {
      return { error: "Only one tool can be imported at a time; targets must hold exactly one." };
    }
    const [target] = options.targets;
    if (target) {
      return { target };
    }
  } else if (options.target) {
    return { target: options.target };
  }

  return { error: "target is required. Please specify a tool to import from." };
}

function buildResponse(params: {
  importResult: ImportResult;
  config: Config;
  tool: ToolTarget;
  logger: WarningCollectingLogger;
}): McpImportResult {
  const { importResult, config, tool, logger } = params;

  const totalCount = calculateTotalCount(importResult);

  const { loadFailures = [] } = importResult;

  return {
    // The files that did load are written, so the counts are reported either way.
    ...(loadFailures.length === 0
      ? { success: true }
      : {
          success: false,
          error: describeToolLoadFailures({
            tool: tool,
            participle: "imported",
            failures: loadFailures,
            withReasons: true,
          }),
        }),
    result: {
      ...pickFeatureCounts(importResult),
      totalCount,
    },
    config: {
      target: tool,
      features: config.getFeatures(),
      global: config.getGlobal(),
      outputRoots: config.getOutputRoots(),
    },
    ...(totalCount > 0 ? { destination: getImportDestination({ config, tool }) } : {}),
    ...warningsField(logger),
  };
}

export const importTools = {
  executeImport: {
    execute: async (options: ImportOptions): Promise<string> => {
      const result = await executeImport(options);
      return JSON.stringify(result, null, 2);
    },
  },
};
