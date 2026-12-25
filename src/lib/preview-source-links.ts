import { dirname, relative } from "node:path";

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
 * the caller did not name it (`areInputRootsNamed`): a checkout chooses both.
 */
export async function runPreviewFindingLinkedSources<T>({
  inputRoots,
  areInputRootsNamed,
  run,
  logger,
}: {
  inputRoots: readonly string[];
  areInputRootsNamed: boolean;
  run: (logger: Logger) => Promise<T>;
  logger: Logger;
}): Promise<{ result: T; linkedSources: LinkedSources | undefined }> {
  const cwd = process.cwd();
  const realCwd = realpathOfNearestExisting(cwd);
  const confinement = {
    // The directory beside a source tree can hold a legacy `.rulesyncignore`.
    rootPaths: [cwd, ...inputRoots, ...inputRoots.map((inputRoot) => dirname(inputRoot))],
    isRootAllowed: (realRootPath: string): boolean =>
      areInputRootsNamed || !pathEscapesRoot(relative(realCwd, realRootPath)),
  };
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
