import { dirname, join } from "node:path";

import { RULESYNC_RELATIVE_DIR_PATH } from "../constants/rulesync-paths.js";
import type { DeletedPath } from "../lib/orphan-sweep.js";
import { ErrorCodes } from "../types/json-output.js";
import { caseFoldIdentity } from "../utils/case-fold-identity.js";
import { quoteForLog, stripControlCharacters } from "../utils/control-characters.js";
import { formatError } from "../utils/error.js";
import { isFileSystemError, toPosixPath } from "../utils/file.js";
import { type Logger, warnOnceWithFallback } from "../utils/logger.js";
import { isRulesyncSourceMissing } from "../utils/rulesync-source-path.js";

/**
 * Why a fetched source would not load, to follow the path the warning starts
 * with: without the `filePaths` the error names again, and without a full stop.
 */
export function formatFetchedSourceError({
  error,
  filePaths,
}: {
  error: unknown;
  filePaths: readonly string[];
}): string {
  return stripControlCharacters(
    filePaths.reduce(
      (text, filePath) => text.replaceAll(` in ${filePath}`, ""),
      formatError(error),
    ),
  ).replace(/\.$/, "");
}

/**
 * The bookkeeping shared by everything that loads a `.rulesync/` source tree.
 *
 * Both `FeatureProcessor` and `DirFeatureProcessor` need to record that a
 * source was there and could not be read, and `generate` reads the flag back
 * off either of them without caring which it holds. Keeping the state in one
 * place means the two hierarchies cannot drift apart on what "failed to load"
 * means. The roots, the dry-run flag, the logger and the orphan sweep's record
 * of removed paths are held here for the same reason.
 */
export abstract class RulesyncSourceConsumer {
  protected readonly outputRoot: string;
  /**
   * Ordered, non-empty list of rulesync source-tree directories. Each entry
   * is a source tree itself — the directory that directly contains feature
   * subdirectories (`rules/`, `commands/`, `skills/`, …) and single-file
   * features (`mcp.jsonc`, `hooks.jsonc`, …). Later entries take precedence
   * in per-feature merges and when two trees supply the same relative path.
   * Defaults to `[join(process.cwd(), ".rulesync")]`.
   *
   * The singular user-facing alias (`inputRoot` in `rulesync.jsonc` / the
   * `--input-root` CLI flag / `GenerateOptions.inputRoot`) is deprecated
   * and collapsed into `[join(inputRoot, ".rulesync")]` before it ever
   * reaches a processor — every internal consumer only ever sees the
   * plural form, with the source tree already resolved.
   */
  protected readonly inputRoots: readonly [string, ...string[]];
  protected readonly dryRun: boolean;
  /**
   * Held here so {@link reportRulesyncSourceLoadError} cannot be handed a
   * different logger than the one the processor reports everything else on.
   */
  protected readonly logger: Logger;
  /**
   * Paths the orphan sweeps deleted (or, under `--dry-run`, would delete),
   * relative to the output root like the paths the processor's writes report.
   */
  protected readonly removedPaths: DeletedPath[] = [];

  /**
   * Set when a `.rulesync/` source could not be read at all. The processor
   * still returns no files so the rest of the run continues, but generate must
   * not report success afterwards: "nothing was written" and "nothing needed
   * writing" are indistinguishable to a scripted caller otherwise, and the
   * orphan sweep would read the missing output as no longer wanted.
   */
  private rulesyncSourceLoadFailed = false;

  constructor({
    outputRoot = process.cwd(),
    inputRoots,
    dryRun = false,
    logger,
  }: {
    outputRoot?: string;
    inputRoots?: readonly [string, ...string[]] | readonly string[];
    dryRun?: boolean;
    logger: Logger;
  }) {
    this.outputRoot = outputRoot;

    this.inputRoots =
      inputRoots !== undefined && inputRoots.length > 0
        ? [inputRoots[0]!, ...inputRoots.slice(1)]
        : [join(process.cwd(), RULESYNC_RELATIVE_DIR_PATH)];

    this.dryRun = dryRun;
    this.logger = logger;
  }

  /**
   * Whether the orphan sweep may follow a symbolic link that stays inside the
   * output root. Only global scope answers true: its root is the operator's
   * own home directory, where a dotfiles checkout linked in (`~/.claude ->
   * ~/dotfiles/claude`) is a common shape. A project checkout may carry links
   * its author committed, so the default refuses them.
   */
  protected sweepsThroughInRootLinks(): boolean {
    return false;
  }

  protected recordRulesyncSourceLoadFailure(): void {
    this.rulesyncSourceLoadFailed = true;
  }

  /**
   * Report a `.rulesync/` source that would not load, and record it unless it
   * was simply not there.
   *
   * The two outcomes have to stay together: a source that is absent is an
   * ordinary state that belongs at `debug`, while one that exists and cannot be
   * read is an error that must also fail the run. Splitting the decision across
   * every loader is how they drift — this way a project with no `mcp.jsonc` does
   * not get an error line on every run, and a project with a broken one cannot
   * get a clean exit.
   */
  protected reportRulesyncSourceLoadError({
    message,
    error,
  }: {
    message: string;
    error: unknown;
  }): void {
    const detail = `${message}: ${formatError(error)}`;

    if (isRulesyncSourceMissing(error)) {
      this.logger.debug(detail);
      return;
    }

    // Tagged so a caller that has to relay the reason — the MCP server builds
    // its failure response out of these — can pick them out of the run's other
    // error lines instead of forwarding everything that was ever logged.
    this.logger.error(detail, ErrorCodes.SOURCE_LOAD_FAILED);
    this.recordRulesyncSourceLoadFailure();
  }

  hasRulesyncSourceLoadFailure(): boolean {
    return this.rulesyncSourceLoadFailed;
  }

  private holdsBackSweep = false;
  /** The identities of the fetched sources left out, by the source tree they are in. */
  private readonly leftOutIdentities = new Map<string, Set<string>>();

  /**
   * Leave the fetched source `identity` of `sourceTree` out of the run. It still
   * overrides the one of the same identity in an earlier input root (see
   * {@link withoutOverriddenByLeftOut}).
   */
  protected recordLeftOut({
    sourceTree,
    identity,
  }: {
    sourceTree: string;
    identity: string;
  }): void {
    const identities = this.leftOutIdentities.get(sourceTree) ?? new Set();
    this.leftOutIdentities.set(sourceTree, identities.add(caseFoldIdentity(identity)));
  }

  /**
   * `perRoot`, the sources of each input root, without those a left-out source of
   * a later root overrides: falling back to one would replace the kept output,
   * and may loosen what the later one states.
   */
  protected withoutOverriddenByLeftOut<T>({
    perRoot,
    identity,
  }: {
    perRoot: readonly T[][];
    identity: (item: T) => string;
  }): T[][] {
    return perRoot.map((items, index) => {
      const later = this.inputRoots.slice(index + 1);
      return items.filter(
        (item) =>
          !later.some((root) =>
            this.leftOutIdentities.get(root)?.has(caseFoldIdentity(identity(item))),
          ),
      );
    });
  }

  /**
   * `load()` of a file fetched from a declared source (`.curated/`), or
   * `undefined` with a warning when its content is invalid: nobody here can fix
   * a remote file, so one of them does not stop the run. Which output it had
   * cannot be told from a file that does not parse, so the whole orphan sweep of
   * this processor is held back (see {@link mayRemoveOrphans}). A file that cannot
   * be read at all stays an error.
   */
  protected async loadFetchedSource<T>({
    kind,
    sourceTree,
    relativeDirPath,
    relativeFilePath,
    load,
    isOtherFile = () => false,
    isSelected = true,
    outputRetentionNote,
  }: {
    kind: "rule" | "command" | "subagent";
    sourceTree: string;
    /** The `.curated/` directory, from the parent of `sourceTree`. */
    relativeDirPath: string;
    relativeFilePath: string;
    load: () => Promise<T>;
    /** Whether an error shows that the file is no `kind` at all; it is thrown on. */
    isOtherFile?: (error: unknown) => boolean;
    /** `false` when this tool would not use the source anyway, so nothing is lost. */
    isSelected?: boolean;
    outputRetentionNote?: string;
  }): Promise<T | undefined> {
    try {
      return await load();
    } catch (error) {
      if (isFileSystemError(error) || isOtherFile(error)) throw error;
      this.recordLeftOut({ sourceTree, identity: relativeFilePath });
      if (!isSelected) return undefined;
      this.holdsBackSweep = true;
      const sourcePath = join(relativeDirPath, relativeFilePath);
      const reason = formatFetchedSourceError({
        error,
        filePaths: [join(dirname(sourceTree), sourcePath), relativeFilePath],
      });
      warnOnceWithFallback(
        this.logger,
        `Skipped source-installed ${kind} ${quoteForLog(toPosixPath(sourcePath))}: ${reason}. ` +
          (outputRetentionNote ??
            `A file generated from it alone is kept, as 'delete' removes no generated ${kind}s while it is left out; a file that combines several sources is written without it.`) +
          ` Fix it in the source, or copy it into .rulesync/${kind}s/ and fix it there.`,
      );
      return undefined;
    }
  }

  /**
   * Whether the orphan sweep may run: not when a source could not be loaded,
   * which does not make what was generated from it unwanted.
   */
  mayRemoveOrphans(): boolean {
    return !this.rulesyncSourceLoadFailed && !this.holdsBackSweep;
  }

  /**
   * The paths the orphan sweeps deleted, or would have deleted under
   * `--dry-run`, so a preview and the run it previews report the same list.
   * A deleted directory is listed once, by its own path.
   */
  getRemovedPaths(): readonly DeletedPath[] {
    return this.removedPaths;
  }

  /**
   * True once a sweep of this processor could not delete a file or directory
   * it decided on. That path is not among {@link getRemovedPaths} and not in
   * any count a sweep returns, so those alone would read as "nothing to do":
   * the caller that reports the run asks here before saying the outputs are up
   * to date.
   */
  hasFailedRemoval(): boolean {
    return this.failedRemoval;
  }

  private failedRemoval = false;

  /** Note that a sweep could not delete a path it decided on (see {@link hasFailedRemoval}). */
  protected recordFailedRemoval(): void {
    this.failedRemoval = true;
  }
}
