import { dirname, relative, resolve } from "node:path";

import {
  displayPath,
  firstLinkBelowRoot,
  pathEscapesRoot,
  realpathOfNearestExisting,
} from "../utils/file.js";
import { DiscardingLogger, type Logger, withFallbackLoggerTarget } from "../utils/logger.js";
import { getPreviewChanges, withPreviewWriteOverlay } from "../utils/preview-write-overlay.js";
import { type LinkedRead, withLinkedReadsRefused } from "../utils/read-confinement.js";
import type { LinkedSources } from "./preview-diff.js";

const MAX_NAMED_SOURCES = 3;

/** Names what led to the sources: the link, or the input root as a whole. */
async function describeLinkedReads(linkedReads: readonly LinkedRead[]): Promise<string> {
  const names = new Set<string>();
  for (const { filePath, rootPath, reason } of linkedReads) {
    if (reason === "root") {
      names.add(`${displayPath({ filePath: rootPath })} (outside the working directory)`);
      continue;
    }
    const link = await firstLinkBelowRoot({ rootPath, targetPath: filePath });
    names.add(`${displayPath({ filePath: link ?? filePath })} (symbolic link)`);
  }
  const sorted = [...names].toSorted();
  const rest = sorted.length - MAX_NAMED_SOURCES;
  return `${sorted.slice(0, MAX_NAMED_SOURCES).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}

function isBelow({ path, rootPath }: { path: string; rootPath: string }): boolean {
  return !pathEscapesRoot(relative(rootPath, path));
}

/**
 * The directories whose links count, and which of them may be read from at all.
 *
 * An input root inside another one is judged as a part of it: a checkout could
 * otherwise list the link `.rulesync/skills/a/data` as one more input root, and
 * so have what it leads to taken for the root's own files.
 */
function sourceRoots({
  inputRoots,
  namedInputRoots,
}: {
  inputRoots: readonly string[];
  namedInputRoots: readonly string[];
}): Pick<Parameters<typeof withLinkedReadsRefused>[0], "rootPaths" | "isRootAllowed"> {
  const cwd = resolve(process.cwd());
  const resolvedRoots = [...new Set(inputRoots.map((inputRoot) => resolve(inputRoot)))];
  const outerRoots = resolvedRoots.filter(
    (path) => !resolvedRoots.some((rootPath) => rootPath !== path && isBelow({ path, rootPath })),
  );
  // The directory beside a source tree can hold a legacy `.rulesyncignore`.
  // One in the working directory is judged with everything else in there.
  const parentDirs = outerRoots
    .map((outerRoot) => dirname(outerRoot))
    .filter((path) => !isBelow({ path, rootPath: cwd }));
  const namedRoots = namedInputRoots.map((inputRoot) => resolve(inputRoot));
  const namedParentDirs = new Set(namedRoots.map((namedRoot) => dirname(namedRoot)));
  const allowedRealPaths = [cwd, ...namedRoots].map((path) => realpathOfNearestExisting(path));
  return {
    rootPaths: [cwd, ...outerRoots, ...parentDirs],
    isRootAllowed: ({ rootPath, realRootPath }) =>
      allowedRealPaths.some((allowed) => isBelow({ path: realRootPath, rootPath: allowed })) ||
      (parentDirs.includes(rootPath) &&
        !outerRoots.includes(rootPath) &&
        namedParentDirs.has(rootPath)),
  };
}

/**
 * Run a preview and tell which of its changes may hold content that a checkout
 * linked into its sources: a committed `.rulesync/rules/a.md -> ../../.env`
 * would otherwise print `.env` into the log, or hand it to an agent whose
 * `get` operations refuse that link.
 *
 * Sources are merged, folded into root files and listed by other features, so
 * no list of "the outputs of this source" can be trusted to be complete.
 * Instead, a run that did read such a source is repeated without it, and only
 * what comes out the same both times is known to hold nothing of it.
 *
 * Reads count when a link below the working directory or an input root leads
 * to them, or when the input root itself is outside the working directory and
 * the caller did not name it, or a directory it is in: a checkout chooses the
 * links, the configured input roots, and what `.rulesync` leads to.
 */
export async function runPreviewFindingLinkedSources<T>({
  inputRoots,
  namedInputRoots,
  run,
  logger,
}: {
  inputRoots: readonly string[];
  /** The input roots, or the parent of one, as the caller spelled them. */
  namedInputRoots: readonly string[];
  run: (logger: Logger) => Promise<T>;
  logger: Logger;
}): Promise<{ result: T; linkedSources: LinkedSources | undefined }> {
  const confinement = sourceRoots({ inputRoots, namedInputRoots });
  const { result, linkedReads } = await withLinkedReadsRefused({
    ...confinement,
    observeOnly: true,
    operation: () => run(logger),
  });
  if (linkedReads.length === 0) return { result, linkedSources: undefined };

  let changesWithout: LinkedSources["changesWithout"];
  try {
    // Everything it warns about was already reported by the run above, or is
    // only true without the linked sources.
    const discarding = new DiscardingLogger();
    changesWithout = await withFallbackLoggerTarget({
      logger: discarding,
      operation: () =>
        withPreviewWriteOverlay(async () => {
          await withLinkedReadsRefused({ ...confinement, operation: () => run(discarding) });
          return getPreviewChanges();
        }),
    });
  } catch {
    // Nothing to compare with, so nothing is shown.
    changesWithout = new Map();
  }
  return {
    result,
    linkedSources: {
      changesWithout,
      reason: `it may hold content read through ${await describeLinkedReads(linkedReads)}`,
    },
  };
}
