import { resolve } from "node:path";

import { ConfigResolver } from "../config/config-resolver.js";
import { Config } from "../config/config.js";
import {
  buildGeneratePlanFromResult,
  buildRefusedWrites,
  countRefusedFiles,
  type GeneratePlan,
  type RefusedWrite,
} from "../lib/generate-plan.js";
import {
  formatStrictFailure,
  formatSourceLoadFailure,
  generate,
  inspectInputRoots,
  type GenerateResult,
} from "../lib/generate.js";
import type { FileDiff } from "../lib/preview-diff.js";
import { type RulesyncFeatures } from "../types/features.js";
import { ErrorCodes } from "../types/json-output.js";
import { type RulesyncTargets, type ToolTarget } from "../types/tool-targets.js";
import { stripControlCharactersKeepingLineFeeds } from "../utils/control-characters.js";
import { WarningCollectingLogger } from "../utils/logger.js";
import { calculateTotalCount, pickFeatureCounts } from "../utils/result.js";
import { truncateText } from "../utils/truncate.js";
import * as v from "../utils/valibot.js";
import { runMcpOperation } from "./command-runner.js";
import {
  assertConfigRootsWithinCwd,
  assertOptionalPathOptionWithinCwd,
  assertPathOptionsWithinCwd,
  assertPathOptionWithinCwd,
} from "./path-options.js";
import { type McpResultCounts, type McpWarnings, warningsField } from "./types.js";

/**
 * Keeps the reasons a `.rulesync/` source would not load, so the failure this
 * tool reports can name them.
 *
 * Over stdio MCP the server's own stderr does not reach the calling agent, so
 * a failure that is only logged is a failure the agent cannot act on. Holding
 * the messages lets the tool answer with the specific reason a source could not
 * be read — which file, and what was wrong with it — rather than just the fact
 * that something was.
 *
 * Only the tagged lines are kept. Collecting every `error()` would fold in
 * whatever else the run happened to log — one line per target for an unrelated
 * tool config, say — and the agent reading the response would have to guess
 * which of them explains the failure. Warnings are the base class's job; this
 * one adds the error channel to it.
 */
class ErrorCollectingLogger extends WarningCollectingLogger {
  private readonly errors: string[] = [];
  private errorsLength = 0;
  private omittedErrors = 0;

  override error(message: string | Error, code?: string, ...args: unknown[]): void {
    if (code === ErrorCodes.SOURCE_LOAD_FAILED) {
      this.collect(message instanceof Error ? message.message : message);
    }
    super.error(message, code, ...args);
  }

  private collect(message: string): void {
    // Stripped here as well as in `formatError`, which is where most of these
    // messages have already been through: a raw `logger.error` call tagged with
    // the same code has not, and these lines are read by an agent rather than
    // printed.
    const kept = truncateText({
      text: stripControlCharactersKeepingLineFeeds(message),
      maxLength: MAX_COLLECTED_ERROR_LENGTH,
      suffix: "…(truncated)",
    });
    if (
      this.errors.length >= MAX_COLLECTED_ERRORS ||
      this.errorsLength + kept.length > MAX_COLLECTED_ERRORS_TOTAL_LENGTH
    ) {
      this.omittedErrors++;
      return;
    }
    this.errors.push(kept);
    this.errorsLength += kept.length;
  }

  getErrors(): readonly string[] {
    if (this.omittedErrors === 0) {
      return this.errors;
    }
    return [...this.errors, `… and ${this.omittedErrors} more source(s) that could not be read`];
  }
}

/**
 * How many unreadable sources the failure names, and how much of each reason.
 *
 * These lines become the `error` of an MCP result the calling agent reads as
 * context, and each one quotes a file rulesync did not write. A `.rulesync/`
 * tree with a thousand broken sources is a plausible accident; a failure
 * message sized to it is not something an agent can act on, and the first few
 * reasons are what says which file to open.
 */
const MAX_COLLECTED_ERRORS = 20;
const MAX_COLLECTED_ERROR_LENGTH = 1_000;
/**
 * The binding limit, as it is for the collected warnings: the joined lines
 * become one `Error` message, and `formatError` bounds that in turn. Keeping
 * the sum under its bound is what makes the trailing "and N more" line survive
 * the join rather than being the part that gets truncated away.
 */
const MAX_COLLECTED_ERRORS_TOTAL_LENGTH = 4_000;

/**
 * Schema for generate options, mirroring the CLI's `generate` flags.
 *
 * Path options (`outputRoots`, `inputRoots`, `inputRoot`, `configPath`) must
 * stay inside the project (`process.cwd()`); see `assertPathOptionWithinCwd`.
 *
 * Excluded parameters:
 * - watch: Long-running; an MCP call must return a single result
 * - verbose: Meaningless in MCP (no console output)
 * - silent: Meaningless in MCP
 */
export const generateOptionsSchema = v.object({
  targets: v.optional(v.array(v.string())),
  features: v.optional(v.array(v.string())),
  delete: v.optional(v.boolean()),
  global: v.optional(v.boolean()),
  simulateCommands: v.optional(v.boolean()),
  simulateSubagents: v.optional(v.boolean()),
  simulateSkills: v.optional(v.boolean()),
  /** Preview the run without writing or deleting anything (CLI: `--dry-run`). */
  dryRun: v.optional(v.boolean()),
  /**
   * Report whether the outputs are up to date without writing anything
   * (CLI: `--check`). The result's `upToDate` carries the answer; the call
   * itself still succeeds either way.
   */
  check: v.optional(v.boolean()),
  /**
   * With `check` or `dryRun`, also return what would change in each file (CLI:
   * `--diff`).
   */
  diff: v.optional(v.boolean()),
  /**
   * Fail when a target you named skips a feature you named, naming both, when
   * a target you named renders nothing at all (misspelled, no output root), or
   * when a feature you named does not exist (CLI: `--strict`). Targets or
   * features that came only from `*` or a default do not count. The other
   * targets' files are still written, and the result still describes them.
   */
  strict: v.optional(v.boolean()),
  /**
   * Tools the project no longer uses; deletes the outputs rulesync manages for
   * them (CLI: `--retire-targets`). Requires `features` and cannot be combined
   * with `targets`.
   */
  retireTargets: v.optional(v.array(v.string())),
  /** Output root directories, inside the project (CLI: `--output-roots`). */
  outputRoots: v.optional(v.array(v.string())),
  /** Ordered rulesync source trees, inside the project (CLI: `--input-roots`). */
  inputRoots: v.optional(v.array(v.string())),
  /**
   * Deprecated: parent directory of a `.rulesync/` source tree (CLI:
   * `--input-root`). Prefer `inputRoots`. Cannot be combined with `inputRoots`.
   */
  inputRoot: v.optional(v.string()),
  /** Path to the configuration file, inside the project (CLI: `--config`). */
  configPath: v.optional(v.string()),
});

export type GenerateOptions = v.InferOutput<typeof generateOptionsSchema>;

export type McpGenerateResult = {
  success: boolean;
  /**
   * Human-readable summary of the outcome. Clarifies that a `totalCount` of 0
   * means "already up to date" (success with nothing to write) rather than a
   * failure, since `generate` is idempotent and only writes changed files.
   */
  message?: string;
  result?: McpResultCounts & {
    /**
     * Whether the `delete` orphan sweep (or `retireTargets`) could not delete a
     * file or directory it decided on; `warnings` names each one. Never set by
     * a `check` or `dryRun` run, which deletes nothing.
     */
    hasFailedRemoval: boolean;
  };
  config?: {
    targets: string[];
    features: string[];
    global: boolean;
    delete: boolean;
    simulateCommands: boolean;
    simulateSubagents: boolean;
    simulateSkills: boolean;
    dryRun: boolean;
    check: boolean;
    retireTargets: string[];
    outputRoots: string[];
    inputRoots: string[];
  };
  /**
   * Present only for a `check` or `dryRun` run: whether the outputs already
   * match the sources, i.e. whether a real run would change nothing. Deletions
   * count as changes, so this can be `false` while `totalCount` is 0.
   */
  upToDate?: boolean;
  /**
   * Present only for a `check` or `dryRun` run: the writes and deletions a real
   * run would perform, in the same shape as `rulesync generate --json`'s plan.
   */
  plan?: GeneratePlan;
  /**
   * Present only with `diff`: what a real run would change in each file. The
   * content of a file outside the working directory (a global configuration) is
   * never shown, since this caller may have no other way to read it, and neither
   * is what may come from a source behind a symbolic link, which the `get`
   * operations refuse to return.
   */
  diffs?: FileDiff[];
  /**
   * Present only when some write was refused: the files left as they are,
   * with a warning, although they are not what this run would make them (so a
   * `check` run reports them as not up to date). Not in `plan`, since nothing
   * is written or deleted for them.
   */
  refused?: RefusedWrite[];
  error?: string;
} & McpWarnings;

/**
 * Execute the rulesync generate command via MCP
 * Configuration priority: MCP Parameters > rulesync.local.jsonc > rulesync.jsonc > Default values
 */
export async function executeGenerate(options: GenerateOptions = {}): Promise<McpGenerateResult> {
  // Declared before the run so a run that warns and then fails still reports
  // what it warned about.
  const logger = new ErrorCollectingLogger({ verbose: false, silent: true });

  return await runMcpOperation({
    logger,
    operation: async () => {
      // Resolve config with MCP parameters taking precedence
      // ConfigResolver handles: CLI options > rulesync.local.jsonc > rulesync.jsonc > defaults
      // In MCP context, options act as CLI options (highest priority)
      await assertGeneratePathOptionsWithinCwd(options);

      // The resolver enforces the same rules the CLI does: `inputRoot` and
      // `inputRoots` are mutually exclusive, and `retireTargets` requires an
      // explicit `features` list and cannot be combined with `targets`.
      const config = await ConfigResolver.resolve({
        targets: options.targets as RulesyncTargets | undefined,
        features: options.features as RulesyncFeatures | undefined,
        delete: options.delete,
        global: options.global,
        simulateCommands: options.simulateCommands,
        simulateSubagents: options.simulateSubagents,
        simulateSkills: options.simulateSkills,
        dryRun: options.dryRun,
        check: options.check,
        retireTargets: options.retireTargets as ToolTarget[] | undefined,
        outputRoots: options.outputRoots,
        inputRoots: options.inputRoots,
        inputRoot: options.inputRoot,
        configPath: options.configPath,
        // verbose and silent are meaningless in MCP context
        verbose: false,
        silent: true,
      });

      await assertResolvedRootsWithinCwd({ options, config });

      const inputRoots = config.getInputRoots();
      const inputRootInspection = await inspectInputRoots(inputRoots);

      if (inputRootInspection.message !== undefined) {
        throw new Error(inputRootInspection.message);
      }

      const generateResult = await generate({
        config,
        logger,
        diff: options.diff ? {} : undefined,
      });

      // A source that could not be read writes nothing, and every count in
      // the result reads zero for it — the same shape as a run that had
      // nothing to do. Reporting that as success would tell the agent its
      // edit was applied.
      const sourceLoadFailureMessage = formatSourceLoadFailure(generateResult);
      if (sourceLoadFailureMessage !== undefined) {
        throw new Error([sourceLoadFailureMessage, ...logger.getErrors()].join("\n"));
      }

      const response = buildSuccessResponse({ generateResult, config, logger });
      const strictFailureMessage = options.strict ? formatStrictFailure(generateResult) : undefined;
      // The rest of the run did what the response says (and a `check` or
      // `dryRun` answers with its `upToDate` and `plan`), so it is kept.
      return strictFailureMessage === undefined
        ? response
        : { ...response, success: false, error: strictFailureMessage };
    },
  });
}

/**
 * Path options an MCP caller passes must stay inside the project. The resolver
 * only rejects traversal patterns and accepts any normalized absolute path,
 * which is right for a person at a shell but would let an agent write into
 * (or read sources from) any directory on the machine.
 */
async function assertGeneratePathOptionsWithinCwd(options: GenerateOptions): Promise<void> {
  await assertPathOptionsWithinCwd({ paths: options.outputRoots, label: "outputRoots" });
  await assertPathOptionsWithinCwd({ paths: options.inputRoots, label: "inputRoots" });
  await assertOptionalPathOptionWithinCwd({ path: options.inputRoot, label: "inputRoot" });
  if (options.configPath !== undefined) {
    // The resolver reads `configPath` relative to `inputRoot` when one is
    // given, so judge the path it will actually read.
    await assertPathOptionWithinCwd({
      path:
        options.inputRoot !== undefined
          ? resolve(options.inputRoot, options.configPath)
          : options.configPath,
      label: "configPath",
    });
  }
}

/**
 * When the caller chose which configuration file is loaded (`configPath`, or
 * `inputRoot`, which anchors the configuration lookup), the roots that file
 * declares are effectively caller-supplied too, so they are confined the same
 * way as the arguments (see `assertConfigRootsWithinCwd`). The project's own
 * default configuration is the user's, and keeps working as it does on the CLI.
 */
async function assertResolvedRootsWithinCwd({
  options,
  config,
}: {
  options: GenerateOptions;
  config: Config;
}): Promise<void> {
  if (options.configPath === undefined && options.inputRoot === undefined) {
    return;
  }
  await assertConfigRootsWithinCwd({ config });
}

/**
 * Build a human-readable summary of a successful generation.
 *
 * `generate` is idempotent: `totalCount` reflects only files whose content
 * actually changed on disk, so a count of 0 is a normal "nothing to update"
 * outcome — not a failure. The message makes that explicit so MCP callers do
 * not misread a zero count as a broken generate.
 */
function buildGenerateMessage(params: {
  totalCount: number;
  deletedCount: number;
  refusedCount: number;
  hasDiff: boolean;
  hasFailedRemoval: boolean;
  config: Config;
}): string {
  const { totalCount, deletedCount, refusedCount, hasDiff, hasFailedRemoval, config } = params;
  const targets = config.getTargets().join(", ");
  const features = config.getFeatures().join(", ");
  const scope = `for targets [${targets}] and features [${features}]`;
  // A refused write leaves a file (or a feature's part of it) as it is
  // although it is not what the run would make it: not up to date, yet not
  // something a run would change.
  const refusedNote =
    refusedCount > 0
      ? ` ${refusedCount} file(s) are not up to date because their write was refused; ` +
        `'refused' lists them and 'warnings' says why.`
      : "";
  // A path the orphan sweep could not delete: the counts alone would read as
  // if the run had done everything it decided on. Never set by a preview.
  const failedRemovalNote = hasFailedRemoval
    ? ` Some files or directories could not be deleted, so the outputs are not up to date; ` +
      `'warnings' says why.`
    : "";
  const changes = totalCount > 0 || deletedCount > 0;

  if (config.getCheck()) {
    if (!hasDiff) {
      return `All files are up to date ${scope}.`;
    }
    return (
      `Files are not up to date ${scope}.` +
      (changes
        ? ` Run generate without 'check' to update them; 'plan' lists the pending changes.`
        : "") +
      refusedNote
    );
  }

  if (config.getDryRun()) {
    if (!hasDiff) {
      return `[DRY RUN] No changes needed ${scope}; the outputs are already up to date.`;
    }
    if (!changes) {
      return `[DRY RUN] Nothing would be written or deleted ${scope}.${refusedNote}`;
    }
    return (
      `[DRY RUN] Would ${totalCount > 0 ? `write ${totalCount} file(s)` : "delete files"} ` +
      `${scope}. Nothing was written; 'plan' lists the pending changes.${refusedNote}`
    );
  }

  if (totalCount > 0) {
    return `Generated ${totalCount} file(s) ${scope}.${refusedNote}${failedRemovalNote}`;
  }

  if (deletedCount > 0) {
    return `Wrote no files but deleted files ${scope}; 'plan' lists them.${refusedNote}${failedRemovalNote}`;
  }

  if (refusedCount > 0) {
    return `Wrote no files ${scope}.${refusedNote}${failedRemovalNote}`;
  }

  if (hasFailedRemoval) {
    return `Wrote no files ${scope}.${failedRemovalNote}`;
  }

  // The run reports a difference and neither wrote, deleted nor refused
  // anything: a change it decided on could not be applied. Not a no-op, and
  // not up to date. Defensive: no known path reaches it, since failed
  // removals are handled above.
  if (hasDiff) {
    return (
      `Wrote no files ${scope}, but some changes could not be applied, so the outputs ` +
      `are not up to date; 'warnings' says why.`
    );
  }

  return (
    `No files needed updating ${scope}. ` +
    `'generate' only writes files whose content changed, so a totalCount of 0 means the ` +
    `outputs are already up to date — this is a successful no-op, not a failure.`
  );
}

function buildSuccessResponse(params: {
  generateResult: GenerateResult;
  config: Config;
  logger: ErrorCollectingLogger;
}): McpGenerateResult {
  const { generateResult, config, logger } = params;

  const totalCount = calculateTotalCount(generateResult);
  const isPreview = config.isPreviewMode();
  const refused = buildRefusedWrites(generateResult);
  const deletedCount = Object.values(generateResult.deletedPathsByFeature).reduce(
    (sum, deleted) => sum + (deleted?.length ?? 0),
    0,
  );

  return {
    success: true,
    message: buildGenerateMessage({
      totalCount,
      deletedCount,
      refusedCount: countRefusedFiles(refused),
      hasDiff: generateResult.hasDiff,
      hasFailedRemoval: generateResult.hasFailedRemoval,
      config,
    }),
    result: {
      ...pickFeatureCounts(generateResult),
      activationCount: generateResult.activationCount,
      pluginManifestCount: generateResult.pluginManifestCount,
      totalCount,
      hasFailedRemoval: generateResult.hasFailedRemoval,
    },
    config: {
      targets: config.getTargets(),
      features: config.getFeatures(),
      global: config.getGlobal(),
      delete: config.getDelete(),
      simulateCommands: config.getSimulateCommands(),
      simulateSubagents: config.getSimulateSubagents(),
      simulateSkills: config.getSimulateSkills(),
      dryRun: config.getDryRun(),
      check: config.getCheck(),
      retireTargets: config.getRetireTargets(),
      outputRoots: config.getOutputRoots(),
      inputRoots: [...config.getInputRoots()],
    },
    ...(isPreview
      ? {
          upToDate: !generateResult.hasDiff,
          plan: buildGeneratePlanFromResult(generateResult),
        }
      : {}),
    ...(generateResult.diffs !== undefined && { diffs: generateResult.diffs }),
    ...(refused.length > 0 && { refused }),
    ...warningsField(logger),
  };
}

export const generateTools = {
  executeGenerate: {
    execute: async (options: GenerateOptions = {}): Promise<string> => {
      const result = await executeGenerate(options);
      return JSON.stringify(result, null, 2);
    },
  },
};
