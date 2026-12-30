import { AsyncLocalStorage } from "node:async_hooks";

import type { Feature } from "../types/features.js";
import { CLIError, type ErrorCode } from "../types/json-output.js";
import { uniq } from "./array.js";
import { displayPath, toPosixPath } from "./file.js";
import type { Logger } from "./logger.js";
import { formatParseErrorSafely } from "./parse-error.js";
import { getRecordedReads } from "./read-recorder.js";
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

type FailedRead = { isBlank: true } | { isBlank: false; label: string; isNamed: boolean };

/**
 * What a failed load is blamed on. A loader may read several files before it parses
 * the first one, so when `reason` names none of them, every file with content is a
 * candidate, and the failure is only taken for that of a blank file when all are blank.
 */
function findFailedRead(reason: string): FailedRead | undefined {
  const reads = [...getRecordedReads()].map(([filePath, { isBlank }]) => ({
    filePath,
    isBlank,
    namedLength: longestNamedSuffix({ text: toPosixPath(reason), path: toPosixPath(filePath) }),
  }));
  if (reads.length === 0) return undefined;
  const longest = Math.max(...reads.map(({ namedLength }) => namedLength));
  // Two files of one name are not told apart by it.
  const candidates = reads.filter(({ namedLength }) => namedLength === longest);
  const withContent = candidates.filter(({ isBlank }) => !isBlank);
  if (withContent.length === 0) return { isBlank: true };
  const paths = withContent.map(({ filePath }) => displayPath({ filePath }));
  return {
    isBlank: false,
    label: paths.length === 1 ? paths.join() : `one of ${paths.join(", ")}`,
    isNamed: longest > 0 && candidates.length === 1,
  };
}

/** The length of the longest `b/c.json` of a path `a/b/c.json` that stands on its own in `text`. */
function longestNamedSuffix({ text, path }: { text: string; path: string }): number {
  for (let start = 0; start !== -1; start = path.indexOf("/", start + 1)) {
    const suffix = start > 0 ? path.slice(start + 1) : path;
    if (suffix !== "" && standsAloneIn({ text, name: suffix })) return suffix.length;
  }
  return 0;
}

/** Whether `text` holds `name` other than as a part of a longer path or file name. */
function standsAloneIn({ text, name }: { text: string; name: string }): boolean {
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
    if (
      !/[\w./-]$/.test(text.slice(0, at)) &&
      !/^(?:[\w/-]|\.\w)/.test(text.slice(at + name.length))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Report a tool file that is there but would not load. A blank file has nothing
 * to load, so it is no failure. Several features read one config file, so inside
 * {@link collectToolLoadFailures} each reason, which names the file, is logged
 * once. With `--json` it is not logged at all: the logger prints its one
 * document at the first error, before the rest of the run, so the command puts
 * the reasons in the error it ends with (see {@link describeToolLoadFailures}).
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
  const failed = findFailedRead(reason);
  if (failed?.isBlank) {
    logger.debug(`${message}: the file is blank`);
    return;
  }
  const namedReason =
    failed === undefined || failed.isNamed ? reason : `${failed.label}: ${reason}`;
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
