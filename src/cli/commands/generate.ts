import { randomUUID } from "node:crypto";

import { ConfigResolver, type ConfigResolverResolveParams } from "../../config/config-resolver.js";
import type { Config } from "../../config/config.js";
import {
  buildGenerateFeatureResults,
  buildGeneratePlanFromResult,
  buildRefusedWrites,
  countRefusedFiles,
  describeRefusedWrites,
  type GeneratePlan,
  type RefusedWrite,
} from "../../lib/generate-plan.js";
import {
  formatStrictFailure,
  formatSourceLoadFailure,
  generate,
  type GenerateResult,
  inspectInputRoots,
} from "../../lib/generate.js";
import { CLIError, ErrorCodes } from "../../types/json-output.js";
import { stripControlCharacters } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import type { Logger } from "../../utils/logger.js";
import { buildFeatureCountSummaryParts, calculateTotalCount } from "../../utils/result.js";

export type GenerateOptions = ConfigResolverResolveParams & {
  /** Keep running and regenerate whenever a rulesync source file changes. */
  watch?: boolean;
  /** Exit non-zero when a target the user named skips a feature the user named. */
  strict?: boolean;
  /** With `--check` or `--dry-run`, also show what would change in each file. */
  diff?: boolean;
};

/**
 * Raised when at least one `.rulesync/` source file exists but could not be
 * read. It is its own type so `--watch` can tell it apart from a configuration
 * error: a malformed source is an edit the user is about to correct, and the
 * watcher should stay up for that correction.
 */
class SourceLoadFailedError extends CLIError {
  constructor({
    message,
    features,
    plan,
    refused,
    diffs,
  }: {
    message: string;
    features: readonly string[];
    /** What the rest of the run wrote and deleted, which a failing JSON document would otherwise drop. */
    plan?: GeneratePlan;
    /** The files the rest of the run refused to write. */
    refused: readonly RefusedWrite[];
    diffs?: GenerateResult["diffs"];
  }) {
    super(message, ErrorCodes.GENERATION_FAILED, 1, {
      sourceLoadFailedFeatures: [...features],
      ...(plan === undefined ? {} : { plan }),
      refused,
      ...(diffs === undefined ? {} : { diffs }),
    });
    this.name = "SourceLoadFailedError";
  }
}

/**
 * Reports a run that finished but left files out of date because their write
 * was refused. Its own type because watch mode keeps running on it too: the
 * reason (a held lock, a rule being edited) can be gone by the next change.
 */
class RefusedWriteError extends CLIError {
  constructor({
    message,
    refused,
    plan,
  }: {
    message: string;
    refused: readonly RefusedWrite[];
    plan: GeneratePlan;
  }) {
    super(message, ErrorCodes.GENERATION_FAILED, 1, { plan, refused });
    this.name = "RefusedWriteError";
  }
}

/**
 * Log feature generation result with appropriate prefix based on dry run mode.
 */
function logFeatureResult(
  logger: Logger,
  params: {
    count: number;
    paths: string[];
    featureName: string;
    isPreview: boolean;
    modePrefix: string;
  },
): void {
  const { count, paths, featureName, isPreview, modePrefix } = params;
  if (count > 0) {
    if (isPreview) {
      logger.info(`${modePrefix} Would write ${count} ${featureName}`);
    } else {
      logger.success(`Written ${count} ${featureName}`);
    }
    for (const p of paths) {
      logger.info(`    ${p}`);
    }
  }
}

/**
 * Report the diffs, when `--diff` asked for them, and return them for the
 * details of a failure, which carry them wherever they carry the plan. GitHub
 * Actions runs a log line such as `::error::…` or `##[…]` as a command, and
 * these lines come from the checkout, so commands are switched off around them
 * there.
 */
function reportDiffs({
  logger,
  diffs,
}: {
  logger: Logger;
  diffs: GenerateResult["diffs"];
}): Pick<GenerateResult, "diffs"> {
  if (diffs === undefined) return {};
  if (logger.jsonMode) {
    logger.captureData("diffs", diffs);
  } else if (diffs.length > 0) {
    const text = diffs.map(({ diff }) => diff).join("\n");
    const token = randomUUID();
    const inActions = process.env.GITHUB_ACTIONS === "true";
    logger.info(inActions ? `\n::stop-commands::${token}\n${text}\n::${token}::\n` : `\n${text}\n`);
  }
  return { diffs };
}

const FEATURE_DEBUG_MESSAGES: Record<string, string> = {
  ignore: "Generating ignore files...",
  mcp: "Generating MCP files...",
  models: "Generating models files...",
  commands: "Generating command files...",
  subagents: "Generating subagent files...",
  skills: "Generating skill files...",
  hooks: "Generating hooks...",
  checks: "Generating check files...",
  workflows: "Generating workflow files...",
  rules: "Generating rule files...",
};

// Order in which per-feature debug messages are emitted; matches the original
// sequential `if (features.includes(...))` ladder.
const FEATURE_DEBUG_ORDER = [
  "ignore",
  "mcp",
  "models",
  "commands",
  "subagents",
  "skills",
  "hooks",
  "checks",
  "workflows",
  "rules",
] as const;

function logFeatureDebugMessages(logger: Logger, features: readonly string[]): void {
  for (const feature of FEATURE_DEBUG_ORDER) {
    if (features.includes(feature)) {
      logger.debug(FEATURE_DEBUG_MESSAGES[feature] ?? "");
    }
  }
}

export async function generateCommand(logger: Logger, options: GenerateOptions): Promise<void> {
  if (options.watch) {
    await generateWatchCommand(logger, options);
    return;
  }
  await generateOnce(logger, options);
}

/**
 * Runs one generation. `resolvedConfig` lets a caller that already resolved
 * the configuration (watch mode's startup validation) reuse it instead of
 * paying for a second resolution — and, more importantly, instead of emitting
 * the resolver's warnings twice.
 */
async function generateOnce(
  logger: Logger,
  options: GenerateOptions,
  { resolvedConfig }: { resolvedConfig?: Config } = {},
): Promise<void> {
  const config = resolvedConfig ?? (await ConfigResolver.resolve(options, { logger }));

  const check = config.getCheck();

  const isPreview = config.isPreviewMode();
  const modePrefix = isPreview ? "[DRY RUN]" : "";

  logger.debug("Generating files...");

  const inputRoots = config.getInputRoots();

  const inputRootInspection = await inspectInputRoots(inputRoots);

  if (inputRootInspection.message !== undefined) {
    throw new CLIError(inputRootInspection.message, ErrorCodes.RULESYNC_DIR_NOT_FOUND);
  }

  logger.debug(`Output roots: ${config.getOutputRoots().join(", ")}`);

  const features = config.getFeatures();

  logFeatureDebugMessages(logger, features);

  const result = await generate({ config, logger, diff: options.diff ? options : undefined });

  const totalGenerated = calculateTotalCount(result);

  // Log feature results and capture data for JSON mode
  const featureResults = buildGenerateFeatureResults(result);

  // Map feature keys to human-readable labels with pluralization
  const featureLabels: Record<string, (count: number) => string> = {
    rules: (count) => `${count === 1 ? "rule" : "rules"}`,
    ignore: (count) => `${count === 1 ? "ignore file" : "ignore files"}`,
    mcp: (count) => `${count === 1 ? "MCP file" : "MCP files"}`,
    models: (count) => `${count === 1 ? "models file" : "models files"}`,
    commands: (count) => `${count === 1 ? "command" : "commands"}`,
    subagents: (count) => `${count === 1 ? "subagent" : "subagents"}`,
    skills: (count) => `${count === 1 ? "skill" : "skills"}`,
    hooks: (count) => `${count === 1 ? "hooks file" : "hooks files"}`,
    permissions: (count) => `${count === 1 ? "permissions file" : "permissions files"}`,
    checks: (count) => `${count === 1 ? "check" : "checks"}`,
    workflows: (count) => `${count === 1 ? "workflow" : "workflows"}`,
    activation: (count) => `${count === 1 ? "Hermes activation file" : "Hermes activation files"}`,
    pluginManifest: (count) => `${count === 1 ? "plugin manifest" : "plugin manifests"}`,
  };

  for (const [feature, data] of Object.entries(featureResults)) {
    logFeatureResult(logger, {
      count: data.count,
      paths: data.paths,
      featureName: featureLabels[feature]?.(data.count) ?? feature,
      isPreview,
      modePrefix,
    });
  }

  const plan = buildGeneratePlanFromResult(result);
  // Files left as they are because their write was refused: not in the plan,
  // since nothing is written or deleted for them, but not up to date either.
  const refused = buildRefusedWrites(result);

  // Capture JSON data if in JSON mode
  if (logger.jsonMode) {
    logger.captureData("features", featureResults);
    logger.captureData("totalFiles", totalGenerated);
    logger.captureData("hasDiff", result.hasDiff);
    logger.captureData("hasFailedRemoval", result.hasFailedRemoval);
    logger.captureData("skills", result.skills ?? []);
    logger.captureData("plan", plan);
    logger.captureData("refused", refused);
  }
  const diffDetails = reportDiffs({ logger, diffs: result.diffs });

  // A source file that failed to load was already reported as an error, but
  // every counter above reads zero for it — the same as "nothing to do". Fail
  // here so a caller that only sees the exit code is not told the generated
  // configs are current when they were never written.
  const sourceLoadFailureMessage = formatSourceLoadFailure(result);
  if (sourceLoadFailureMessage !== undefined) {
    throw new SourceLoadFailedError({
      message: [
        sourceLoadFailureMessage,
        ...(refused.length > 0 ? [describeRefusedWrites({ refused, silent: logger.silent })] : []),
      ].join("\n"),
      features: result.sourceLoadFailedFeatures,
      plan,
      refused,
      ...diffDetails,
    });
  }

  // A target that cannot render a requested feature was only warned about, and
  // the run still exits 0 with that target's files missing. `--strict` turns
  // that into a failure; the targets that could render it were written above,
  // so the run's own result is reported first.
  const strictFailureMessage = options.strict ? formatStrictFailure(result) : undefined;
  const strictFailureDetails = {
    skippedTargets: result.skippedTargets,
    unknownFeatures: result.unknownFeatures,
    hasDiff: result.hasDiff,
    plan,
    refused,
    ...diffDetails,
  };

  // Check mode must fail even when the change is delete-only and no files are written.
  if (check) {
    if (result.hasDiff) {
      // A failing command's JSON document carries no `data`, so the plan rides
      // on `error.details` — exactly the run a consumer most needs it for.
      const notUpToDateMessage = describeOutdatedFiles({ plan, refused, silent: logger.silent });
      throw strictFailureMessage === undefined
        ? new CLIError(notUpToDateMessage, ErrorCodes.GENERATION_FAILED, 1, {
            plan,
            refused,
            ...diffDetails,
          })
        : new CLIError(
            `${strictFailureMessage}\n${notUpToDateMessage}`,
            ErrorCodes.GENERATION_FAILED,
            1,
            strictFailureDetails,
          );
    }
    if (strictFailureMessage !== undefined) {
      throw new CLIError(
        `${strictFailureMessage}\nAll other files are up to date.`,
        ErrorCodes.GENERATION_FAILED,
        1,
        strictFailureDetails,
      );
    }

    logger.success("✓ All files are up to date.");
    return;
  }

  logGenerateSummary({
    logger,
    result,
    plan,
    refused,
    totalGenerated,
    features: features.map(stripControlCharacters),
    isPreview,
    modePrefix,
  });

  failOnIncompleteRun({
    strictFailureMessage,
    strictFailureDetails,
    refused: isPreview ? [] : refused,
    plan,
    silent: logger.silent,
  });
}

/**
 * What `--check` fails with. A refused write is named, since a run cannot
 * update that file; the advice to run `generate` is for everything else.
 */
function describeOutdatedFiles({
  plan,
  refused,
  silent,
}: {
  plan: GeneratePlan;
  refused: readonly RefusedWrite[];
  silent: boolean;
}): string {
  const outdated = "Files are not up to date. Run 'rulesync generate' to update.";
  if (refused.length === 0) return outdated;
  const refusedMessage = describeRefusedWrites({ refused, silent });
  return plan.operations.length > 0
    ? `${outdated}\n${refusedMessage}`
    : `${refusedMessage}\nAll other files are up to date.`;
}

/**
 * Fail a run that wrote what it could but left something out: a target skipped
 * under `--strict`, or a file whose write was refused. As with a source that
 * failed to load, a caller that only sees the exit code must not take a file
 * that was left out of date for a current one.
 */
function failOnIncompleteRun({
  strictFailureMessage,
  strictFailureDetails,
  refused,
  plan,
  silent,
}: {
  strictFailureMessage: string | undefined;
  strictFailureDetails: Record<string, unknown>;
  refused: readonly RefusedWrite[];
  plan: GeneratePlan;
  silent: boolean;
}): void {
  const refusedMessage =
    refused.length > 0 ? describeRefusedWrites({ refused, silent }) : undefined;
  if (strictFailureMessage !== undefined) {
    throw new CLIError(
      [strictFailureMessage, refusedMessage].filter((message) => message !== undefined).join("\n"),
      ErrorCodes.GENERATION_FAILED,
      1,
      strictFailureDetails,
    );
  }
  if (refusedMessage !== undefined) {
    throw new RefusedWriteError({ message: refusedMessage, refused, plan });
  }
}

const FAILED_REMOVAL_SENTENCE =
  "Some files or directories could not be deleted, so the outputs are not up to date";

/**
 * The closing line of a `generate` run that is not `--check`: what was (or
 * would be) written or deleted, or that everything is up to date, and in a
 * preview the files whose write would be refused. A real run fails on those,
 * and the error names them.
 */
function logGenerateSummary({
  logger,
  result,
  plan,
  refused,
  totalGenerated,
  features,
  isPreview,
  modePrefix,
}: {
  logger: Logger;
  result: GenerateResult;
  plan: GeneratePlan;
  refused: readonly RefusedWrite[];
  totalGenerated: number;
  features: readonly string[];
  isPreview: boolean;
  modePrefix: string;
}): void {
  // A refused write leaves a file (or a feature's part of it) as it is,
  // although it is not what this run would make it, so "up to date" would be
  // wrong for it. Counted once per file, though several features (rules and
  // checks for AGENTS.md) refuse it, and not called "unchanged": another
  // feature may still write its own part of the same file.
  const refusedCount = countRefusedFiles(refused);
  const refusedMessage = `${modePrefix} Would refuse to write ${refusedCount} file(s), which would stay out of date (see the warnings above)`;
  const logRefused = (): void => {
    if (refusedCount === 0 || !isPreview) return;
    // Under `--json`, `data.refused` already lists the files, and each one's
    // own warning is in `warnings`: a summary there would read as one more.
    if (logger.jsonMode) {
      logger.info(refusedMessage);
    } else {
      logger.warn(refusedMessage);
    }
  };

  // A path the orphan sweep could not delete was warned about on its own, but
  // a closing line that only counts what was written or deleted would read as
  // if the run had done everything it decided on, so a line of its own follows
  // it. Never set by a preview, which deletes nothing.
  const logFailedRemoval = (): void => {
    if (!result.hasFailedRemoval) return;
    const failedRemovalMessage = `${FAILED_REMOVAL_SENTENCE} (see the warnings above)`;
    // Under `--json`, `data.hasFailedRemoval` already says so, and each path's
    // own warning is in `warnings`: a summary there would read as one more.
    if (logger.jsonMode) {
      logger.info(failedRemovalMessage);
    } else {
      logger.warn(failedRemovalMessage);
    }
  };

  if (totalGenerated > 0) {
    const parts = buildFeatureCountSummaryParts(result);
    if (isPreview) {
      logger.info(
        `${modePrefix} Would write ${totalGenerated} file(s) total (${parts.join(" + ")})`,
      );
    } else {
      logger.success(`🎉 All done! Written ${totalGenerated} file(s) total (${parts.join(" + ")})`);
    }
    logFailedRemoval();
    logRefused();
    return;
  }

  // A write that removed a file instead (a shared config file emptied of
  // Rulesync's last content) writes nothing, but the tree did change.
  const writeRemovedCount = plan.operations.filter(
    (operation) => operation.action === "delete" && operation.kind === "file",
  ).length;
  if (writeRemovedCount > 0 && result.hasDiff) {
    logger.info(
      isPreview
        ? `${modePrefix} Would delete ${writeRemovedCount} file(s) and write none`
        : `✓ Deleted ${writeRemovedCount} file(s); nothing else needed writing`,
    );
    logFailedRemoval();
    logRefused();
    return;
  }
  // Nothing written, nor a file deleted, and a path the sweep could not
  // delete: even when it deleted a directory, the outputs are not up to date.
  if (result.hasFailedRemoval) {
    logFailedRemoval();
    logRefused();
    return;
  }
  if (refusedCount > 0) {
    logRefused();
    return;
  }
  // The run reports a difference and has nothing to show for it: a change it
  // decided on could not be applied, which its own warning has already named.
  // "Up to date" would be wrong, and a `--check` right after would say so.
  // Defensive: no known path reaches it, since failed removals are handled above.
  if (!isPreview && result.hasDiff && plan.operations.length === 0) {
    const pendingMessage =
      "Some changes could not be applied, so the outputs are not up to date (see the warnings above)";
    if (logger.jsonMode) {
      logger.info(pendingMessage);
    } else {
      logger.warn(pendingMessage);
    }
    return;
  }
  logger.info(`✓ All files are up to date (${features.join(", ")})`);
}

/**
 * Rejects flag combinations that contradict a long-running watch: `--check`
 * and `--dry-run` are one-shot verification modes (the former is meant to exit
 * non-zero), `--diff` only goes with one of them, and `--json` buffers a single result document until the command
 * returns, which never happens while watching. `--retire-targets` is a one-off
 * migration step: repeated on every change, it would keep deleting whatever
 * reappears at the retired tool's paths.
 */
export function assertWatchModeCompatible({
  isCheck,
  isDryRun,
  isDiff = false,
  isJsonMode,
  isRetiring = false,
}: {
  isCheck: boolean;
  isDryRun: boolean;
  isDiff?: boolean;
  isJsonMode: boolean;
  isRetiring?: boolean;
}): void {
  const conflicts = [
    isCheck ? "--check" : undefined,
    isDryRun ? "--dry-run" : undefined,
    isDiff ? "--diff" : undefined,
    isJsonMode ? "--json" : undefined,
    isRetiring ? "--retire-targets" : undefined,
  ].filter((flag): flag is string => flag !== undefined);

  if (conflicts.length > 0) {
    throw new CLIError(
      `--watch cannot be combined with ${conflicts.join(", ")}.`,
      ErrorCodes.VALIDATION_FAILED,
    );
  }
}

async function generateWatchCommand(logger: Logger, options: GenerateOptions): Promise<void> {
  // Resolve once up front so the incompatible-mode check also covers values
  // coming from the config file, not just CLI flags.
  const config = await ConfigResolver.resolve(options, { logger });
  assertWatchModeCompatible({
    isCheck: config.getCheck(),
    isDryRun: config.getDryRun(),
    isDiff: options.diff,
    isJsonMode: logger.jsonMode,
    isRetiring: config.getRetireTargets().length > 0,
  });

  // Loaded here: no other run needs the file watcher.
  const {
    buildConfigFilePaths,
    buildWatchTargets,
    closeWatch,
    formatTriggerPaths,
    WatchScheduler,
    watchTargets,
  } = await import("../../lib/watch.js");

  const inputRoots = config.getInputRoots();
  // Take the path the resolver actually loaded rather than re-deriving it:
  // the two differ when input roots come from the configuration file itself.
  const configFilePath = config.getConfigFilePath();
  const configFilePaths = buildConfigFilePaths({ configFilePath });

  // Run once before watching so a missing primary source tree (or any other
  // configuration error) fails fast. Missing optional overlays remain watch
  // targets and attach if they are created later.
  try {
    await generateOnce(logger, options, { resolvedConfig: config });
  } catch (error) {
    // A source file that cannot be read is a bad edit, not a broken setup, and
    // saving the fix is exactly what the watcher is here for. A refused write
    // leaves everything else written. Report either and
    // keep going, the same way the scheduler's `onError` does for every later
    // run. Anything else still fails fast.
    if (!(error instanceof SourceLoadFailedError || error instanceof RefusedWriteError)) {
      throw error;
    }
    logger.error(`Generation failed: ${formatError(error)}`);
    logger.info("Still watching for changes...");
  }

  const targets = buildWatchTargets({ inputRoots, configFilePath });

  const scheduler = new WatchScheduler({
    run: async ({ triggers }) => {
      logger.info(`\nChange detected: ${formatTriggerPaths({ triggers, inputRoots })}`);

      if (triggers.some((trigger) => configFilePaths.has(trigger))) {
        logger.warn(
          "Configuration file changed. The set of watched paths is fixed at startup — restart 'rulesync generate --watch' if you changed 'inputRoot'/'inputRoots' or the configuration file location.",
        );
      }

      await generateOnce(logger, options);
    },
    onError: ({ error }) => {
      logger.error(`Generation failed: ${formatError(error)}`);
      logger.info("Still watching for changes...");
    },
  });

  const handle = watchTargets({
    targets,
    onChange: ({ path }) => {
      scheduler.notify({ path });
    },
    onError: ({ error, directory }) => {
      logger.error(`Watch error on ${directory}: ${formatError(error)}`);
    },
  });
  await handle.ready;

  logger.info(
    `\nWatching for changes in:\n${targets.map((target) => `    ${target.directory}`).join("\n")}`,
  );
  logger.info("Press Ctrl+C to stop.");

  await new Promise<void>((resolveShutdown) => {
    const shutdown = (): void => {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      void closeWatch({ watcher: handle, scheduler })
        .catch((error: unknown) => {
          logger.error(`Failed to stop the watcher cleanly: ${formatError(error)}`);
        })
        .finally(() => {
          logger.info("\nStopped watching.");
          resolveShutdown();
        });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}
