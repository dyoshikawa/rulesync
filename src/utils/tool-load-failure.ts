import { AsyncLocalStorage } from "node:async_hooks";

import type { Feature } from "../types/features.js";
import { uniq } from "./array.js";
import { displayPath, toPosixPath } from "./file.js";
import type { Logger } from "./logger.js";
import { getRecordedReads } from "./read-recorder.js";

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
 * in it, so that its caller can fail once everything else is written.
 */
export async function collectToolLoadFailures<T>(
  operation: () => Promise<T>,
): Promise<{ result: T; failures: ToolLoadFailure[] }> {
  const failures: ToolLoadFailure[] = [];
  const result = await collectingRuns.run({ failures }, operation);
  return { result, failures };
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

/**
 * The file a failed load was reading: the one `reason` names, or else the last
 * one read, since the loaders parse a file before they read the next.
 */
function findFailedRead(
  reason: string,
): { filePath: string; isNamed: boolean; isBlank: boolean } | undefined {
  const reads = [...getRecordedReads()].map(([filePath, { isBlank }]) => ({ filePath, isBlank }));
  const named = reads
    .filter(
      ({ filePath }) =>
        reason.includes(filePath) || toPosixPath(reason).includes(displayPath({ filePath })),
    )
    // `.mcp.json` is also a part of `sub/.mcp.json`.
    .toSorted((a, b) => b.filePath.length - a.filePath.length)[0];
  const failed = named ?? reads.at(-1);
  return failed && { ...failed, isNamed: named !== undefined };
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
    logger.debug(`${message}: ${displayPath(failed)} is blank`);
    return;
  }
  const namedReason =
    failed === undefined || failed.isNamed ? reason : `${displayPath(failed)}: ${reason}`;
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
