import { AsyncLocalStorage } from "node:async_hooks";

import type { Feature } from "../types/features.js";
import { CLIError, type ErrorCode } from "../types/json-output.js";
import { uniq } from "./array.js";
import { displayPath, toPosixPath } from "./file.js";
import type { Logger } from "./logger.js";
import { formatParseErrorSafely } from "./parse-error.js";
import { getRecordedReads, holdsOnlyBlankConfigs, type RecordedReads } from "./read-recorder.js";
import { isRecord } from "./type-guards.js";

/** Why a tool's file could not be loaded, with every feature that reads it. */
export type ToolLoadFailure = { reason: string; features: Feature[] };

type CollectingRun = { failures: ToolLoadFailure[]; feature?: Feature };

const collectingRuns = new AsyncLocalStorage<CollectingRun>();

type RunDescription = {
  tool: string;
  participle: "imported" | "converted";
};

/**
 * Run an import or a conversion and return the tool files that would not load
 * in it, so that its caller can fail once everything else is written. When a
 * later step throws, the error carries them instead (see
 * {@link withLoadFailureDetails}).
 */
export async function collectToolLoadFailures<T>({
  operation,
  errorCode,
  logger,
  ...run
}: RunDescription & {
  operation: () => Promise<T>;
  /** The code of an error that has none of its own. */
  errorCode: ErrorCode;
  logger: Logger;
}): Promise<{ result: T; failures: ToolLoadFailure[] }> {
  const failures: ToolLoadFailure[] = [];
  try {
    const result = await collectingRuns.run({ failures }, operation);
    return { result, failures };
  } catch (error) {
    throw failures.length > 0
      ? withLoadFailureDetails({ error, errorCode, failures, logger, ...run })
      : error;
  }
}

/**
 * `error` as a `CLIError` whose details list `failures`. Where the reasons have
 * not been printed (`--json`, an MCP result), the message holds them too.
 */
function withLoadFailureDetails({
  error,
  errorCode,
  failures,
  logger,
  ...run
}: RunDescription & {
  error: unknown;
  errorCode: ErrorCode;
  failures: ToolLoadFailure[];
  logger: Logger;
}): CLIError {
  // The safe text, as the original message may quote a file holding a credential.
  const parseErrorText = formatParseErrorSafely(error);
  const message = parseErrorText ?? (error instanceof Error ? error.message : String(error));
  const base = error instanceof CLIError ? error : undefined;
  const wrapped = new CLIError(
    logger.jsonMode || logger.reportsWhileSilent
      ? `${message}\n${describeToolLoadFailures({ ...run, failures, withReasons: true })}`
      : message,
    base?.code ?? errorCode,
    base?.exitCode,
    { ...(isRecord(base?.details) ? base.details : {}), loadFailures: failures },
  );
  if (error instanceof Error && parseErrorText === undefined) {
    wrapped.name = error.name;
    wrapped.stack = error.stack;
  }
  wrapped.cause = error;
  return wrapped;
}

/** Attribute the failures `load` reports to `feature`. */
export async function withLoadedFeature<T>({
  feature,
  load,
}: {
  feature: Feature;
  load: () => Promise<T>;
}): Promise<T> {
  const run = collectingRuns.getStore();
  return run ? await collectingRuns.run({ ...run, feature }, load) : await load();
}

/** Whether a file of `feature` would not load in this run, so that "none found" is not said of it. */
export function hasToolLoadFailure(feature: Feature): boolean {
  return (
    collectingRuns.getStore()?.failures.some(({ features }) => features.includes(feature)) ?? false
  );
}

/**
 * `reason` with the file it is about in front, unless it names one itself. A loader
 * may read several files before it parses the first, so then all are candidates.
 */
function withReadFile({ reason, reads }: { reason: string; reads: RecordedReads }): string {
  const text = toPosixPath(reason);
  const files = [...reads].map(([filePath, { isBlank }]) => {
    const path = toPosixPath(displayPath({ filePath }));
    // An adapter names its file relative to the output root, which `path` need not be.
    const isNamed = text.includes(path) || text.includes(path.split("/").slice(-2).join("/"));
    return { isNamed, label: isBlank ? `${path} (blank)` : path };
  });
  if (files.length === 0 || files.some(({ isNamed }) => isNamed)) return reason;
  const labels = files.map(({ label }) => label).join(", ");
  return `${files.length === 1 ? labels : `one of ${labels}`}: ${reason}`;
}

/**
 * Report a tool file that is there but would not load. A load that read only
 * blank config files is no failure: there was nothing to load. Several features read
 * one config file, so inside {@link collectToolLoadFailures} each reason, which
 * names the file, is logged once. With `--json` it is not logged at all: the
 * logger prints its one document at the first error, before the rest of the run,
 * so the command puts the reasons in the error it ends with (see
 * {@link describeToolLoadFailures}).
 */
export function reportToolLoadError({
  logger,
  message,
  reason,
}: {
  logger: Logger;
  message: string;
  reason: string;
}): void {
  const run = collectingRuns.getStore();
  if (!run?.feature) {
    logger.error(`${message}: ${reason}`);
    return;
  }
  const reads = getRecordedReads();
  if (holdsOnlyBlankConfigs(reads)) {
    logger.debug(`${message}: ${reason}`);
    return;
  }
  const namedReason = withReadFile({ reason, reads });
  const known = run.failures.find((failure) => failure.reason === namedReason);
  if (known) {
    known.features = uniq([...known.features, run.feature]);
    return;
  }
  run.failures.push({ reason: namedReason, features: [run.feature] });
  if (!logger.jsonMode) logger.error(`${message}: ${namedReason}`);
}

/** The message a run with load failures ends with. */
export function describeToolLoadFailures({
  tool,
  participle,
  failures,
  withReasons,
}: RunDescription & {
  failures: readonly ToolLoadFailure[];
  /** Whether to add the reasons, for a caller that has not been given them yet. */
  withReasons: boolean;
}): string {
  const features = uniq(failures.flatMap((failure) => failure.features)).join(", ");
  return [
    `Some ${tool} files could not be loaded, so ${features} could not be fully ${participle}.`,
    ...(withReasons ? failures.map(({ reason }) => reason) : []),
  ].join("\n");
}
