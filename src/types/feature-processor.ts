import { dirname, join, relative, resolve } from "node:path";

import { diffSharedConfigOwnedKeys } from "../features/shared/shared-config-gateway.js";
import type { DeletedPath, KeyOperation, SweepWrites } from "../lib/orphan-sweep.js";
import {
  type AdvisoryLockHandle,
  AdvisoryLockUnavailableError,
  isAdvisoryLockError,
  withAdvisoryLock,
} from "../utils/advisory-lock.js";
import {
  fileContentIsBlankDocument,
  fileContentIsEmptyPayload,
  fileContentIsNonEmptyDocument,
  fileContentsEquivalent,
  type OrderedKeyPaths,
} from "../utils/content-equivalence.js";
import { quoteForLog, stripControlCharacters } from "../utils/control-characters.js";
import { formatError } from "../utils/error.js";
import {
  addTrailingNewline,
  applyFileMode,
  createFileContent,
  displayPath,
  fileExists,
  fileExistsStrict,
  firstLinkBelowRoot,
  getHomeDirectory,
  isFileNotFoundError,
  isPathAbsent,
  isSameFileOnDisk,
  isSymlink,
  landingEntersVcsMetadata,
  pathEscapesRoot,
  restoreMissingExecutableBit,
  readFileContentOrNull,
  relativeWriteLanding,
  removeFileWithoutFollowingSymlinks,
  tryRemoveFile,
  writeFileContent,
  writeFileContentAtomic,
  writeLandingPath,
} from "../utils/file.js";
import { type Logger, warnOnceWithFallback } from "../utils/logger.js";
import {
  getPreviewWrite,
  isRemovedInPreview,
  recordPreviewChange,
  recordPreviewWrite,
} from "../utils/preview-write-overlay.js";
import type { WriteResult } from "../utils/result.js";
import { AiFile } from "./ai-file.js";
import { RulesyncFile } from "./rulesync-file.js";
import { RulesyncSourceConsumer } from "./rulesync-source-consumer.js";
import { ToolFile } from "./tool-file.js";
import { ToolTarget } from "./tool-targets.js";

/**
 * The key paths whose order `aiFile` says carries meaning (see
 * `AiFile.getOrderedKeyPaths`); none for a test double that leaves it out.
 */
function orderedKeyPathsOf(aiFile: AiFile): OrderedKeyPaths {
  return aiFile.getOrderedKeyPaths?.() ?? [];
}

/**
 * The mode of a file created under an advisory lock (or without one, see
 * `createWithoutLock`): the tool's own user settings, which can hold a secret
 * in the `env` or `headers` of an MCP server.
 */
const LOCKED_NEW_FILE_MODE = 0o600;

/** `createOnly`: no lock is held, and the write must not replace a file. */
type WriteLock = AdvisoryLockHandle & { readonly createOnly?: boolean };

export abstract class FeatureProcessor extends RulesyncSourceConsumer {
  /**
   * Files the `--delete` sweep rewrote rather than deleted (or would rewrite
   * under `--dry-run`/`--check`) — shared config that has to follow the
   * removed files — relative to the output root like the paths
   * `writeAiFiles` reports, with the keys those rewrites touched. Recorded so
   * the run's mutation plan lists every write. `refusedPaths` names the ones it
   * had to leave as they are (see {@link WriteResult.refusedPaths}).
   */
  protected readonly sweepWrites: {
    paths: string[];
    keyOperations: KeyOperation[];
    refusedPaths: string[];
  } = {
    paths: [],
    keyOperations: [],
    refusedPaths: [],
  };

  /** See {@link FeatureProcessor.sweepWrites}. */
  getSweepWrites(): SweepWrites {
    const { paths, keyOperations, refusedPaths } = this.sweepWrites;
    return { paths, keyOperations, ...(refusedPaths.length > 0 && { refusedPaths }) };
  }

  /**
   * Whether this processor writes the global (user) scope. A write never
   * removes a file it leaves empty there (see {@link isSharedFileLeftEmpty}),
   * whatever the file itself says. Every concrete processor answers from its
   * own `global` option; abstract so a new processor cannot default to the
   * unsafe answer.
   */
  protected abstract isGlobalScope(): boolean;

  abstract loadRulesyncFiles(): Promise<RulesyncFile[]>;

  /** Output paths to keep when their sources were left out of generation. */
  listUnreadableSourceFilePaths(): string[] {
    return [];
  }

  abstract loadToolFiles(params?: { forDeletion?: boolean }): Promise<ToolFile[]>;

  abstract convertRulesyncFilesToToolFiles(rulesyncFiles: RulesyncFile[]): Promise<ToolFile[]>;

  abstract convertToolFilesToRulesyncFiles(toolFiles: ToolFile[]): Promise<RulesyncFile[]>;

  /**
   * Whether `convertRulesyncFilesToToolFiles` still yields tool files for an
   * empty source list. A processor that aggregates into a shared file it may
   * never delete (Pool's `settings.yaml` subagents) answers true so a run
   * whose last source file is gone retracts what an earlier run generated;
   * the default keeps a run with no source from writing anything. Consulted
   * after `loadRulesyncFiles`, so the answer may depend on what that load saw.
   */
  emitsToolFilesForEmptySource(): boolean {
    return false;
  }

  /**
   * Return tool targets that this feature supports.
   */
  static getToolTargets(
    _params: { global?: boolean; includeSimulated?: boolean } = {},
  ): ToolTarget[] {
    throw new Error("Not implemented");
  }

  /**
   * Once converted to rulesync/tool files, write them to the filesystem.
   * Returns the count and paths of files written, and apart from them the
   * files removed instead of written (see {@link WriteResult.deletedPaths}).
   */
  async writeAiFiles(aiFiles: AiFile[]): Promise<WriteResult> {
    return this.writeAiFilesBatch({ aiFiles });
  }

  /**
   * The advisory lock path of `aiFile` when its write is coordinated through
   * one (and the batch is not already under it), `undefined` when no lock
   * applies, or `null` when the write is refused: the lock path gets the same
   * link check as the file itself.
   */
  private async resolveAdvisoryLockPath({
    aiFile,
    lockHandle,
  }: {
    aiFile: AiFile;
    lockHandle: WriteLock | undefined;
  }): Promise<string | undefined | null> {
    if (lockHandle !== undefined) return undefined;
    const lockPath = await aiFile.getAdvisoryLockPath?.();
    if (lockPath === undefined) return undefined;
    const refused = await refusesAnyWriteOutsideRoot({
      logger: this.logger,
      rootPath: aiFile.getOutputRoot(),
      targetPaths: [aiFile.getFilePath(), lockPath],
    });
    return refused ? null : lockPath;
  }

  /**
   * The lock to take before writing, if any. It is taken only for a file that
   * is about to change, so an up-to-date file (or a dry run) never needs it,
   * and a host that cannot lock is not stopped when there is nothing to write.
   */
  private lockNeededForWrite({
    advisoryLockPath,
    filePath,
    content,
    existingContent,
    orderedKeyPaths,
  }: {
    advisoryLockPath: string | undefined;
    filePath: string;
    content: string;
    existingContent: string | null;
    orderedKeyPaths: OrderedKeyPaths;
  }): string | undefined {
    if (advisoryLockPath === undefined || this.dryRun) return undefined;
    const upToDate = fileContentsEquivalent({
      filePath,
      expected: content,
      existing: existingContent,
      orderedKeyPaths,
    });
    return upToDate ? undefined : advisoryLockPath;
  }

  /**
   * Write `aiFile` while holding its advisory lock: the lock is taken only
   * once the unlocked pass has found that the file would change, and the
   * file is read, composed and compared again under it, so an update another
   * process committed in between is never overwritten with a stale snapshot.
   *
   * A lock that cannot be held (no `flock(2)` helper, Windows without the
   * unlocked opt-out, a timeout, or a helper that died before the rename)
   * leaves the file as it is: the failure is reported for this file alone and
   * it is listed in `refusedPaths`, so the rest of the run still finishes
   * before it fails.
   *
   * On a host that has no way to lock, a file that does not exist yet is
   * created all the same: there is nothing in it to lose, and a file that
   * appears in the meantime is not overwritten.
   */
  private async writeUnderAdvisoryLock({
    aiFile,
    lockPath,
    isNewFile,
  }: {
    aiFile: AiFile;
    lockPath: string;
    isNewFile: boolean;
  }): Promise<WriteResult> {
    // Only a write about to happen is worth a warning about where it lands.
    await warnIfWriteFollowsLink({
      logger: this.logger,
      rootPath: aiFile.getOutputRoot(),
      targetPath: lockPath,
    });
    try {
      return await withAdvisoryLock({
        lockPath,
        logger: this.logger,
        action: (handle) => this.writeAiFilesBatch({ aiFiles: [aiFile], lockHandle: handle }),
      });
    } catch (error) {
      if (!isAdvisoryLockError(error)) throw error;
      const shownPath = displayPath({ filePath: aiFile.getFilePath() });
      if (isNewFile && error instanceof AdvisoryLockUnavailableError) {
        const created = await this.createWithoutLock({ aiFile });
        if (created !== undefined) {
          if (created.count > 0) {
            this.logger.info(
              `Created ${stripControlCharacters(shownPath)} without its advisory lock, which this system cannot take: there was no file to overwrite.`,
            );
          }
          return created;
        }
      }
      // A warning like that of any other refused write: the command fails on
      // them once everything else is written, and `--json` and MCP results
      // carry warnings while a second error would be lost there.
      this.logger.warn(`Did not write ${stripControlCharacters(shownPath)}: ${formatError(error)}`);
      return { count: 0, paths: [], refusedPaths: [shownPath] };
    }
  }

  /** Write a file that does not exist yet, or `undefined` when it does by now. */
  private async createWithoutLock({
    aiFile,
  }: {
    aiFile: AiFile;
  }): Promise<WriteResult | undefined> {
    try {
      return await this.writeAiFilesBatch({
        aiFiles: [aiFile],
        lockHandle: { locked: false, assertHeld: () => {}, createOnly: true },
      });
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") return undefined;
      throw error;
    }
  }

  private async commitAiFileContent(params: {
    filePath: string;
    content: string;
    fileMode: number | undefined;
    isNewFile: boolean;
    lockHandle?: WriteLock;
  }): Promise<void> {
    if (this.dryRun) {
      this.logger.info(`[DRY RUN] Would write: ${stripControlCharacters(params.filePath)}`);
      recordPreviewWrite({ filePath: params.filePath, content: params.content });
      return;
    }
    // Atomic temp-file + rename only while an advisory lock is actually held;
    // under the unlocked opt-out a plain write avoids antivirus rename
    // EPERM/EBUSY failures on Windows.
    if (params.lockHandle?.locked === true) {
      await writeFileContentAtomic(params.filePath, params.content, {
        beforeRename: params.lockHandle.assertHeld,
        // The lock keeps every other run from writing the file, so a temp file
        // beside it is one that a killed run left there.
        removeStaleTempFiles: true,
        newFileMode: LOCKED_NEW_FILE_MODE,
        logger: this.logger,
      });
    } else if (params.lockHandle?.createOnly === true) {
      await createFileContent({
        filePath: params.filePath,
        content: params.content,
        mode: LOCKED_NEW_FILE_MODE,
      });
    } else {
      await writeFileContent(params.filePath, params.content);
      if (params.lockHandle !== undefined && params.isNewFile) {
        await applyFileMode(params.filePath, LOCKED_NEW_FILE_MODE);
      }
    }
    if (params.fileMode !== undefined) await applyFileMode(params.filePath, params.fileMode);
  }

  private async writeAiFilesBatch({
    aiFiles,
    lockHandle,
  }: {
    aiFiles: AiFile[];
    lockHandle?: WriteLock;
  }): Promise<WriteResult> {
    let changedCount = 0;
    const changedPaths: string[] = [];
    const deletedPaths: DeletedPath[] = [];
    const refusedPaths: string[] = [];
    const keyOperations: KeyOperation[] = [];
    const recordKeyOperations = ({
      relativePath,
      existingContent,
      newContent,
    }: {
      relativePath: string;
      existingContent: string;
      newContent: string;
    }): void => {
      // Computed from the same two contents in a dry run and a real one, so a
      // preview reports exactly the key operations the run it previews makes.
      for (const { action, key, keyPath } of diffSharedConfigOwnedKeys({
        fileKey: relativePath,
        existingContent,
        newContent,
      })) {
        keyOperations.push({ action, path: relativePath, key, keyPath });
      }
    };
    for (const aiFile of aiFiles) {
      const filePath = aiFile.getFilePath();

      const advisoryLockPath = await this.resolveAdvisoryLockPath({ aiFile, lockHandle });
      if (advisoryLockPath === null) {
        refusedPaths.push(displayPath({ filePath }));
        continue;
      }

      const prepared = await this.prepareWrite({ aiFile, refusedPaths });
      if (prepared === undefined) {
        continue;
      }
      const { existingContent, generatedContent } = prepared;
      const contentWithNewline = aiFile.composeWrittenContent({
        existingContent,
        generatedContent,
      });

      // Never bring a shared, user-managed config file into existence just to
      // hold an empty payload — that is pure `git status` noise for paths
      // rulesync merges into but does not own. An existing file is still
      // rewritten, so user-authored content is never dropped.
      if (
        existingContent === null &&
        aiFile.shouldSkipCreationWhenPayloadEmpty() &&
        fileContentIsEmptyPayload({ filePath, content: contentWithNewline })
      ) {
        continue;
      }

      // The lock is taken only for a file that is about to change, so an
      // up-to-date file (or a dry run) never needs it: a host that cannot
      // lock is not stopped from running when there is nothing to write.
      const orderedKeyPaths = orderedKeyPathsOf(aiFile);
      const lockPath = this.lockNeededForWrite({
        advisoryLockPath,
        filePath,
        content: contentWithNewline,
        existingContent,
        orderedKeyPaths,
      });
      if (lockPath !== undefined) {
        const locked = await this.writeUnderAdvisoryLock({
          aiFile,
          lockPath,
          isNewFile: existingContent === null,
        });
        changedCount += absorbWriteResult({
          result: locked,
          into: { changedPaths, deletedPaths, refusedPaths, keyOperations },
        });
        continue;
      }

      // A file whose presence alone changes the tool's behavior is removed
      // rather than left behind holding an empty payload (and never created
      // empty); so is a shared config file Rulesync just took its last
      // content out of.
      const removal = await this.removeIfPayloadEmpty({
        aiFile,
        content: contentWithNewline,
        existingContent,
      });
      if (removal !== "kept") {
        if (removal === "removed") {
          const relativePath = aiFile.getRelativePathFromCwd();
          deletedPaths.push({ path: relativePath, kind: "file" });
          recordKeyOperations({
            relativePath,
            existingContent: existingContent ?? "",
            newContent: contentWithNewline,
          });
        }
        continue;
      }

      const fileMode = aiFile.getFileMode?.();

      if (
        fileContentsEquivalent({
          filePath,
          expected: contentWithNewline,
          existing: existingContent,
          orderedKeyPaths,
        })
      ) {
        if (fileMode !== undefined && !this.dryRun) {
          await this.repairUnchangedFileMode({ aiFile, filePath, fileMode });
        }
        continue;
      }

      await warnIfWriteFollowsLink({
        logger: this.logger,
        rootPath: aiFile.getOutputRoot(),
        targetPath: filePath,
      });
      await this.commitAiFileContent({
        filePath,
        content: contentWithNewline,
        fileMode,
        isNewFile: existingContent === null,
        lockHandle,
      });
      changedCount++;
      const relativePath = aiFile.getRelativePathFromCwd();
      changedPaths.push(relativePath);
      recordKeyOperations({
        relativePath,
        existingContent: existingContent ?? "",
        newContent: contentWithNewline,
      });
    }

    return {
      count: changedCount,
      paths: changedPaths,
      ...(deletedPaths.length > 0 && { deletedPaths }),
      ...(refusedPaths.length > 0 && { refusedPaths }),
      ...(keyOperations.length > 0 && { keyOperations }),
    };
  }

  /**
   * The two contents a write of `aiFile` is composed from, or `undefined` when
   * the write is refused: its path leads out of the output root through a
   * link, or the file declines it (see `AiFile.describeWriteRefusal`). Such a
   * path is warned about and added to `refusedPaths`, unless it is only about
   * a new file that would not be created anyway.
   */
  private async prepareWrite({
    aiFile,
    refusedPaths,
  }: {
    aiFile: AiFile;
    refusedPaths: string[];
  }): Promise<{ existingContent: string | null; generatedContent: string } | undefined> {
    const filePath = aiFile.getFilePath();

    // `getFilePath` judges the path as spelled; the link check happens
    // before anything is read or written.
    if (
      await refusesWriteOutsideRoot({
        logger: this.logger,
        rootPath: aiFile.getOutputRoot(),
        targetPath: filePath,
      })
    ) {
      if (!(await leavesMissingFileUncreated(aiFile))) {
        refusedPaths.push(displayPath({ filePath }));
      }
      return undefined;
    }

    const existingContent = await this.readExistingContent(filePath);

    if (existingContent !== null && aiFile.shouldMergeExistingFileContent()) {
      aiFile.setFileContent(existingContent);
    }

    const generatedContent = addTrailingNewline(aiFile.getFileContent());
    // Named from the working directory, so the file of each output root
    // (`--output-roots a,b`) is warned about, and reported, on its own.
    const shownPath = displayPath({ filePath });
    const writeRefusal = aiFile.describeWriteRefusal({ existingContent, generatedContent });
    if (writeRefusal !== undefined) {
      // Warned once per run: every target that writes a shared file refuses
      // it for the same reason. A subject that does not exist yet is reported
      // as not written: there is nothing to leave as it is.
      const subject = stripControlCharacters(aiFile.describeRefusedWriteSubject(shownPath));
      warnOnceWithFallback(
        this.logger,
        aiFile.hasRefusedWriteSubject(existingContent)
          ? `Left ${subject} as it is: ${writeRefusal}`
          : `Did not write ${subject}: ${writeRefusal}`,
      );
      refusedPaths.push(shownPath);
      return undefined;
    }
    const writeWarning = aiFile.describeWriteWarning({
      existingContent,
      generatedContent,
      preview: this.dryRun,
    });
    if (writeWarning !== undefined) {
      warnOnceWithFallback(this.logger, `${stripControlCharacters(shownPath)}: ${writeWarning}`);
    }
    return { existingContent, generatedContent };
  }

  /**
   * The content of an unchanged file is already right, but its mode may not
   * be: an interrupted run (or a file the user copied in) can leave an
   * executable output without its executable bit, and the write that would
   * have fixed it is the one being skipped. Only a *missing* executable bit is
   * restored, so a user who tightened the mode (0700) keeps it, unless the
   * file enforces its mode (a tool that refuses the file when the group or
   * others can write it), which is then applied as on a write.
   */
  private async repairUnchangedFileMode({
    aiFile,
    filePath,
    fileMode,
  }: {
    aiFile: AiFile;
    filePath: string;
    fileMode: number;
  }): Promise<void> {
    if (aiFile.enforcesFileMode?.() !== true) {
      await restoreMissingExecutableBit(filePath, fileMode);
      return;
    }
    try {
      await applyFileMode(filePath, fileMode);
    } catch (error) {
      // The file can vanish between the read above and here, which leaves
      // nothing to tighten (`restoreMissingExecutableBit` treats it the same).
      if (!isFileNotFoundError(error)) throw error;
    }
  }

  /**
   * The content a write of `filePath` starts from: what is on disk, or under
   * `--dry-run`/`--check` what an earlier write of this run would have left
   * there (see `preview-write-overlay.ts`), so a preview decides each write
   * the way the run it previews does.
   */
  private async readExistingContent(filePath: string): Promise<string | null> {
    if (this.dryRun) {
      const previewed = getPreviewWrite(filePath);
      if (previewed !== undefined) return previewed;
    }
    return await readFileContentOrNull(filePath);
  }

  /**
   * Whether `aiFile`, about to be rewritten from `existingContent` to
   * `content`, is a file that opts into {@link AiFile.shouldRemoveWhenLeftEmpty}
   * and this write takes the last content out of: it held a document with
   * something in it, and is left with nothing at all — not even a comment.
   * Never in global scope, nor for an output root that is the home directory
   * (a project run from `~` writes the user's own settings), nor for a file
   * that is itself a symbolic link: the write goes through the link, and
   * removing it would drop the user's link and leave the target untouched.
   */
  private async isSharedFileLeftEmpty({
    aiFile,
    content,
    existingContent,
  }: {
    aiFile: AiFile;
    content: string;
    existingContent: string | null;
  }): Promise<boolean> {
    const filePath = aiFile.getFilePath();
    if (
      existingContent === null ||
      this.isGlobalScope() ||
      !fileContentIsBlankDocument(content) ||
      !aiFile.shouldRemoveWhenLeftEmpty() ||
      !fileContentIsNonEmptyDocument({ filePath, content: existingContent }) ||
      resolve(aiFile.getOutputRoot()) === resolve(getHomeDirectory())
    ) {
      return false;
    }
    return !(await isSymlink(filePath));
  }

  /**
   * For a file that opts into {@link AiFile.shouldRemoveWhenPayloadEmpty},
   * or a shared config file left with nothing in it (see
   * {@link isSharedFileLeftEmpty}): remove it (`"removed"`) or skip creating
   * it (`"skipped"`) when the generated payload is empty; `"kept"` lets the
   * normal write go ahead. A removal the file refuses
   * ({@link AiFile.describeRemovalRefusal}) or that fails is reported as a
   * warning and leaves the file untouched (`"skipped"`). The removal never
   * follows a symbolic link below the output root.
   */
  private async removeIfPayloadEmpty({
    aiFile,
    content,
    existingContent,
  }: {
    aiFile: AiFile;
    content: string;
    existingContent: string | null;
  }): Promise<"kept" | "removed" | "skipped"> {
    const filePath = aiFile.getFilePath();
    const optedIn =
      aiFile.shouldRemoveWhenPayloadEmpty() && fileContentIsEmptyPayload({ filePath, content });
    if (!optedIn && !(await this.isSharedFileLeftEmpty({ aiFile, content, existingContent }))) {
      return "kept";
    }
    if (existingContent === null) {
      return "skipped";
    }
    const refusal = aiFile.describeRemovalRefusal();
    if (refusal !== undefined) {
      this.logger.warn(`Not removing ${quoteForLog(filePath)}: ${refusal}`);
      return "skipped";
    }
    if (this.dryRun) {
      this.logger.info(`[DRY RUN] Would remove: ${stripControlCharacters(filePath)}`);
      recordPreviewWrite({ filePath, content: null });
      return "removed";
    }
    try {
      await removeFileWithoutFollowingSymlinks({
        rootPath: aiFile.getOutputRoot(),
        targetPath: filePath,
      });
    } catch (error) {
      this.logger.warn(`Failed to remove ${quoteForLog(filePath)}: ${formatError(error)}`);
      return "skipped";
    }
    this.logger.info(`Removed: ${stripControlCharacters(filePath)}`);
    return "removed";
  }

  /**
   * Remove orphan files that exist in the tool directory but not in the generated files.
   * This only deletes files that are no longer in the rulesync source, not files that will be overwritten.
   */
  async removeOrphanAiFiles(existingFiles: AiFile[], generatedFiles: AiFile[]): Promise<number> {
    // Case-folded so a rename that only changes case (e.g. `my-skill.md` ->
    // `My-Skill.md`) is not treated as deleting one file and creating another:
    // on a case-insensitive filesystem the write already landed on the
    // existing path, and comparing exactly would classify it as an orphan and
    // delete the file that was just (re)written.
    const generatedPaths = new Set(generatedFiles.map((f) => f.getFilePath()));
    const generatedByIdentity = new Map(
      generatedFiles.map((f) => [caseFoldIdentity(f.getFilePath()), f.getFilePath()]),
    );
    const orphanFiles: AiFile[] = [];
    for (const existingFile of existingFiles) {
      const existingPath = existingFile.getFilePath();
      const generatedPath = generatedByIdentity.get(caseFoldIdentity(existingPath));
      if (generatedPath === undefined) {
        orphanFiles.push(existingFile);
        continue;
      }
      // Kept either way, since deleting it could delete the file just written.
      // On a case-sensitive (or normalization-sensitive) filesystem it is a
      // second file, though, which the tool may read beside the generated one
      // (Codewhale refuses two agent profiles whose ids differ only in case),
      // so it is reported.
      if (
        !generatedPaths.has(existingPath) &&
        (await isSameFileOnDisk({ existingPath, otherPath: generatedPath })) === false
      ) {
        this.logger.warn(
          `Kept ${quoteForLog(existingPath)}: its name differs only in case or Unicode normalization from ${quoteForLog(generatedPath)}, which this run generates, so it is not deleted as an orphan. On this file system the two are separate files; remove the old one by hand if it is a stale copy.`,
        );
      }
    }

    // Keyed on the output root and the directory holding each orphan: every
    // file in one linked directory gets the same answer, so a large directory
    // reached through a link out of the root costs one walk and one warning
    // instead of one of each per file.
    const refusedDirs = new Map<string, boolean>();
    let removedCount = 0;
    for (const aiFile of orphanFiles) {
      const filePath = aiFile.getFilePath();
      // A feature with one fixed output path (a hooks plugin, `.mcp.json`)
      // lists it without looking, so it may never have been generated.
      // Or an earlier sweep removed it: in a preview it is still on disk then.
      // Checked before `refusesDeleteOutsideRoot` so a linked directory that
      // holds none of rulesync's outputs does not warn about absent paths.
      if (isRemovedInPreview(filePath) || (await isPathAbsent(filePath))) {
        continue;
      }
      const rootPath = aiFile.getOutputRoot();
      const dirPath = dirname(filePath);
      const cacheKey = JSON.stringify([rootPath, dirPath]);
      let refused = refusedDirs.get(cacheKey);
      if (refused === undefined) {
        // Asked before the dry-run branch so `--check` and a real run agree.
        refused = await refusesDeleteOutsideRoot({
          logger: this.logger,
          rootPath,
          dirPath,
          allowInRootLinks: this.sweepsThroughInRootLinks(),
        });
        refusedDirs.set(cacheKey, refused);
      }
      if (refused) {
        continue;
      }
      // The path is an on-disk name rulesync did not choose, so it is stripped
      // like every other untrusted string this file logs: a name carrying
      // `\x1b[2K\r` would otherwise rewrite the line and hide what was deleted.
      const loggedPath = stripControlCharacters(filePath);
      if (aiFile.keepsContentOnRemoval()) {
        // Unlike `rm`, the rewrite below reads and writes through a link at
        // the file itself, so the file is judged the way a write is: not
        // through a link out of the root or into version-control metadata.
        // Asked before the read and the dry-run branch so `--check` and a
        // real run agree.
        if (
          await refusesWriteOutsideRoot({ logger: this.logger, rootPath, targetPath: filePath })
        ) {
          continue;
        }
        const existingContent = await readFileContentOrNull(filePath);
        const outcome =
          existingContent === null
            ? { action: "delete" as const }
            : aiFile.composeContentAfterRemoval({ existingContent });
        if (outcome.action === "keep") {
          // Nothing in it is rulesync's: not a deletion, in a dry run either.
          continue;
        }
        if (outcome.action === "rewrite") {
          // Only rulesync's part goes; the file stays with the rest. An
          // in-root link is written through as generate writes through it,
          // with the same warning naming the file that really changes.
          await warnIfWriteFollowsLink({ logger: this.logger, rootPath, targetPath: filePath });
          if (this.dryRun) {
            this.logger.info(`[DRY RUN] Would rewrite: ${loggedPath}`);
            recordPreviewWrite({ filePath, content: outcome.content });
          } else {
            await writeFileContent(filePath, outcome.content);
            this.logger.info(`Removed the generated block from: ${loggedPath}`);
          }
          this.sweepWrites.paths.push(aiFile.getRelativePathFromCwd());
          removedCount++;
          continue;
        }
      }
      if (this.dryRun) {
        this.logger.info(`[DRY RUN] Would delete: ${loggedPath}`);
        recordPreviewChange({ filePath, content: null });
      } else {
        // A file `rm` could not unlink (a directory this run may not write) is
        // neither logged nor counted as deleted, and the run goes on.
        const error = await tryRemoveFile(filePath);
        if (error !== undefined) {
          this.logger.warn(
            `Could not delete file ${quoteForLog(filePath)}: ${stripControlCharacters(formatError(error))}`,
          );
          this.recordFailedRemoval();
          continue;
        }
        // Symmetric with the dry-run line above: a real `--delete` run reported
        // nothing at all, so a file swept from a directory rulesync shares with
        // another vendor disappeared without a trace.
        this.logger.info(`Deleted: ${loggedPath}`);
      }
      this.removedPaths.push({ path: aiFile.getRelativePathFromCwd(), kind: "file" });
      removedCount++;
    }

    return removedCount;
  }
}

/**
 * Messages already reported for a given logger.
 *
 * One `generate` run constructs a single-file processor per tool target and
 * per output root — more than twenty times for `--targets "*"` — and each one
 * re-resolves the same roots. Keying on the logger — created once per run, and
 * once per test — keeps the shadowing warning to a single line instead of
 * repeating it for every target. `--watch` reuses one logger across runs, so
 * {@link resetRootShadowingWarnings} clears the set at the start of each one.
 */
const warnedRootShadowingByLogger = new WeakMap<Logger, Set<string>>();

/**
 * Whether there is nothing to write for `aiFile`: its payload is empty, and the
 * file, which is never created just to hold an empty payload, does not exist.
 */
async function leavesMissingFileUncreated(aiFile: AiFile): Promise<boolean> {
  const filePath = aiFile.getFilePath();
  return (
    (aiFile.shouldSkipCreationWhenPayloadEmpty() || aiFile.shouldRemoveWhenPayloadEmpty()) &&
    fileContentIsEmptyPayload({ filePath, content: aiFile.getFileContent() }) &&
    !(await fileExists(filePath))
  );
}

/**
 * Add the paths of `result` to the lists a batch reports, returning its count.
 */
function absorbWriteResult({
  result,
  into,
}: {
  result: WriteResult;
  into: {
    changedPaths: string[];
    deletedPaths: DeletedPath[];
    refusedPaths: string[];
    keyOperations: KeyOperation[];
  };
}): number {
  into.changedPaths.push(...result.paths);
  into.deletedPaths.push(...(result.deletedPaths ?? []));
  into.refusedPaths.push(...(result.refusedPaths ?? []));
  into.keyOperations.push(...(result.keyOperations ?? []));
  return result.count;
}

/**
 * Forget which shadowing warnings have already been reported.
 *
 * `generate` calls this once per run. Without it, `--watch` reuses one logger
 * for the whole session, so the warning would be printed on the first
 * generation and never again — the opposite of why it is a warning, since
 * `--watch` is exactly when an overlay is most likely to be added or edited.
 */
export function resetRootShadowingWarnings({ logger }: { logger: Logger }): void {
  warnedRootShadowingByLogger.delete(logger);
}

/**
 * Return the last input root that contains any of the given `relativePaths`,
 * or `undefined` when none of the roots has any of them. Used by single-file
 * features (hooks, permissions, ignore) to implement the "later root wins
 * the whole file" merge policy without materializing the file contents.
 *
 * `relativePaths` accepts a small list so features that historically read
 * either a recommended path or a legacy alias (e.g. `.rulesync/mcp.jsonc`
 * plus `.rulesync/mcp.json`) can preserve that resolution order per root.
 * A root counts as "having" the file as long as at least one candidate path
 * is present.
 */
export async function pickLastRootWithFile({
  inputRoots,
  relativePaths,
  logger,
  artifactName,
}: {
  inputRoots: readonly string[];
  relativePaths: readonly string[];
  logger: Logger;
  // Named so the log line below points at the artifact the user recognizes
  // (e.g. "The permissions file") instead of an anonymous "This file".
  artifactName: string;
}): Promise<string | undefined> {
  let winner: string | undefined;
  const rootsWithFile: string[] = [];

  for (const root of inputRoots) {
    for (const relativePath of relativePaths) {
      if (await fileExistsStrict(join(root, relativePath))) {
        winner = root;
        rootsWithFile.push(root);
        break;
      }
    }
  }

  // Replacing the whole file is the documented policy for single-file
  // features, but doing it silently makes an overlay look like it merged with
  // the base file. Name the roots that lost so the dropped content is
  // traceable. This is a warning rather than progress output because the
  // affected files (ignore, permissions, hooks) gate what an agent may read
  // and run, so a whole-file replacement is worth noticing.
  if (rootsWithFile.length > 1 && winner !== undefined) {
    const shadowed = rootsWithFile.slice(0, -1);

    // Input roots come from a config file that can be checked into a
    // repository, so they are sanitized before reaching the terminal.
    const message = `${artifactName} is provided by more than one input root; '${stripControlCharacters(winner)}' replaces the whole file from ${shadowed.map((root) => `'${stripControlCharacters(root)}'`).join(", ")}.`;
    let warnedMessages = warnedRootShadowingByLogger.get(logger);

    if (warnedMessages === undefined) {
      warnedMessages = new Set<string>();
      warnedRootShadowingByLogger.set(logger, warnedMessages);
    }

    if (!warnedMessages.has(message)) {
      warnedMessages.add(message);
      logger.warn(message);
    }
  }

  return winner;
}

/**
 * Merge per-root result lists into a single ordered list, keeping the
 * later root's entry when two roots produced an item with the same
 * identity. Identity is intentionally provided by the caller so
 * per-feature nuances (case-insensitive filesystems, directory names for
 * skills, server names for MCP) live next to the feature that owns them.
 *
 * The returned list preserves the FIRST appearance order of each identity —
 * items in the earliest root keep their position, but their content is
 * replaced by the last root that provided the same identity. This matches
 * the "overlay" mental model: an overlay changes content, not order.
 */
export function mergeByIdentity<T>({
  perRoot,
  identity,
}: {
  perRoot: readonly T[][];
  identity: (item: T) => string;
}): T[] {
  const order: string[] = [];
  const winnerByKey = new Map<string, T>();

  for (const rootItems of perRoot) {
    for (const item of rootItems) {
      const key = identity(item);

      if (!winnerByKey.has(key)) {
        order.push(key);
      }

      winnerByKey.set(key, item);
    }
  }

  return order.map((key) => winnerByKey.get(key)!);
}

/**
 * Why a write to `targetPath` has to be refused, and what to do about it, or
 * `null` when it may go ahead: a link on the way there leads out of `rootPath`, or into
 * version-control metadata that the path as spelled does not name.
 *
 * A checked-out repository can carry a symbolic link at an output path
 * (`AGENTS.md -> ~/.bashrc`, a tool directory linked to `/etc`, `CLAUDE.md ->
 * .git/config`), and a write through it would land wherever the link points.
 */
export async function writeRefusalReason({
  rootPath,
  targetPath,
}: {
  rootPath: string;
  targetPath: string;
}): Promise<string | null> {
  const relativeLanding = await relativeWriteLanding({ rootPath, targetPath });
  if (relativeLanding === null || pathEscapesRoot(relativeLanding)) {
    return (
      `it resolves outside ${quoteForLog(rootPath)} through a symbolic link` +
      "; replace the link, or point it inside that directory"
    );
  }
  if (landingEntersVcsMetadata({ rootPath, targetPath, relativeLanding })) {
    return "it resolves into version-control metadata through a symbolic link; replace the link";
  }
  return null;
}

/**
 * Whether a write to `targetPath` has to be refused (see
 * {@link writeRefusalReason}), warning about the refusal. Every writer that
 * lets the OS follow links — file, directory, and config-rewrite alike — asks
 * this first so that one warning describes the one behavior.
 */
export async function refusesWriteOutsideRoot({
  logger,
  rootPath,
  targetPath,
}: {
  logger: Logger;
  rootPath: string;
  targetPath: string;
}): Promise<boolean> {
  const reason = await writeRefusalReason({ rootPath, targetPath });
  if (reason === null) {
    return false;
  }
  logger.warn(`Refusing to write ${quoteForLog(targetPath)}: ${reason}`);
  return true;
}

/**
 * Warn, once per run and link, that a write to `targetPath` goes through a
 * symbolic link below `rootPath`: the warning names the link and the real path
 * it leads to, so the file the write really changes is visible.
 *
 * Links that lead out of the root (or into version-control metadata) are
 * refused by {@link refusesWriteOutsideRoot} before this is asked; an in-root
 * link is written through on purpose (dotfiles setups rely on it), but a
 * committed `AGENTS.md -> .claude/CLAUDE.md` would otherwise have one target
 * silently replace another target's file. Writers call this only for a file
 * they are about to change (or, in a dry run, would change), so an unchanged
 * file reached through a link stays quiet. The warning is keyed on the first
 * link on the path rather than on the file, so a linked directory such as
 * `~/.claude -> ~/dotfiles/.claude` is reported once however many files below
 * it a run writes.
 */
export async function warnIfWriteFollowsLink({
  logger,
  rootPath,
  targetPath,
}: {
  logger: Logger;
  rootPath: string;
  targetPath: string;
}): Promise<void> {
  const linkPath = await firstLinkBelowRoot({ rootPath, targetPath });
  if (linkPath === null) {
    return;
  }
  const linkLanding = await writeLandingPath(linkPath);
  if (linkLanding === null) {
    return;
  }
  warnOnceWithFallback(
    logger,
    `${quoteForLog(linkPath)} is a symbolic link to ${quoteForLog(linkLanding)}; ` +
      "files rulesync writes through it land there",
  );
  // A further link below the first one (`~/.codex -> ~/dotfiles/.codex` with
  // `~/dotfiles/.codex/AGENTS.md -> ../.claude/CLAUDE.md`) sends this file
  // somewhere the warning above does not name, so the file gets its own.
  const restOfPath = relative(linkPath, resolve(targetPath));
  if (restOfPath === "") {
    return;
  }
  const targetLanding = await writeLandingPath(targetPath);
  if (targetLanding === null || targetLanding === join(linkLanding, restOfPath)) {
    return;
  }
  warnOnceWithFallback(
    logger,
    `${quoteForLog(targetPath)} is reached through further symbolic links; ` +
      `rulesync writes it to ${quoteForLog(targetLanding)}`,
  );
}

/**
 * Why the orphan sweep has to leave the files in `dirPath` alone, or `null`
 * when it may delete them.
 *
 * Deletion candidates are enumerated without following links *inside* the
 * scanned directory, but the scanned directory itself is reached through
 * whatever links its path contains: a checked-out repository can carry
 * `.cursor/commands -> ~/notes`, and every file in `~/notes` would then read as
 * an orphan. Only the directory is judged here, never the file in it, because
 * removing a file that is itself a link unlinks the link where it is spelled
 * and never touches its target. An orphan whose removal rewrites it instead,
 * keeping the content that is not rulesync's (`keepsContentOnRemoval`), is
 * read and written through a link at the file itself, so the sweep judges that
 * file the way a write is judged before it touches it.
 *
 * Beyond the write rules, a project checkout is content another party may
 * control: a committed `.claude/rules -> ..` would make every untracked `*.md`
 * in the project read as an orphan. Unless `allowInRootLinks` (global scope,
 * where the root is the operator's own home directory) the swept directory
 * must therefore be the one its path spells, with no link on the way.
 */
export async function sweepRefusalReason({
  rootPath,
  dirPath,
  allowInRootLinks,
}: {
  rootPath: string;
  dirPath: string;
  allowInRootLinks: boolean;
}): Promise<string | null> {
  const relativeLanding = await relativeWriteLanding({ rootPath, targetPath: dirPath });
  if (relativeLanding === null || pathEscapesRoot(relativeLanding)) {
    return `it resolves outside ${quoteForLog(rootPath)} through a symbolic link`;
  }
  if (landingEntersVcsMetadata({ rootPath, targetPath: dirPath, relativeLanding })) {
    return "it resolves into version-control metadata through a symbolic link";
  }
  if (!allowInRootLinks && relativeLanding !== relative(resolve(rootPath), resolve(dirPath))) {
    return "it is reached through a symbolic link";
  }
  return null;
}

/**
 * Whether deleting the files in `dirPath` has to be refused (see
 * {@link sweepRefusalReason}), warning about the refusal once for the whole
 * directory.
 */
async function refusesDeleteOutsideRoot({
  logger,
  rootPath,
  dirPath,
  allowInRootLinks,
}: {
  logger: Logger;
  rootPath: string;
  dirPath: string;
  allowInRootLinks: boolean;
}): Promise<boolean> {
  const reason = await sweepRefusalReason({ rootPath, dirPath, allowInRootLinks });
  if (reason === null) {
    return false;
  }
  logger.warn(`Refusing to delete files in ${quoteForLog(dirPath)}: ${reason}`);
  return true;
}

/**
 * {@link refusesWriteOutsideRoot} over every path a single unit of output
 * writes, stopping at the first refusal: a directory written as one unit is
 * held back whole when any one file in it would land outside the root.
 */
export async function refusesAnyWriteOutsideRoot({
  logger,
  rootPath,
  targetPaths,
}: {
  logger: Logger;
  rootPath: string;
  targetPaths: readonly string[];
}): Promise<boolean> {
  for (const targetPath of targetPaths) {
    if (await refusesWriteOutsideRoot({ logger, rootPath, targetPath })) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a directory write to `dirPath` has to be refused because a link on
 * the way there lands it on `rootPath` itself, warning about the refusal.
 *
 * A directory written as one unit owns what it writes: a `.claude/skills/foo ->
 * ..` chain that lands on the project root (or on `$HOME` in global mode) would
 * otherwise drop `SKILL.md` and its companions straight into the root,
 * overwriting a hand-written file of the same name there. Refusing it is the
 * same fail-safe answer {@link refusesWriteOutsideRoot} gives a link that leads
 * out of the root.
 *
 * A link cycle answers false here: it is {@link refusesWriteOutsideRoot}'s to
 * refuse, and callers ask that first.
 */
export async function refusesDirWriteOntoRoot({
  logger,
  rootPath,
  dirPath,
}: {
  logger: Logger;
  rootPath: string;
  dirPath: string;
}): Promise<boolean> {
  if ((await relativeWriteLanding({ rootPath, targetPath: dirPath })) !== "") {
    return false;
  }
  logger.warn(
    `Refusing to write ${quoteForLog(dirPath)}: it resolves to ` +
      `${quoteForLog(rootPath)} itself through a symbolic link` +
      "; replace the link, or point it at a directory of its own",
  );
  return true;
}

/**
 * The key two spellings share when a case-insensitive filesystem would give
 * them one file. `toLowerCase()` is locale-independent (unlike
 * `toLocaleLowerCase`, it does not turn `I` into the Turkish `ı` under a Turkish
 * locale), and the NFC pass folds the composed and decomposed spellings of an
 * accented name — which macOS also resolves to a single directory —
 * onto each other.
 *
 * This is simple lowercasing rather than full Unicode case folding, so it is
 * deliberately narrower than what a filesystem considers one file: a Greek
 * final sigma, a Turkish `ı` under NTFS's upcasing, and a Win32 name whose
 * trailing dot is stripped all still produce distinct keys. Those pairs keep
 * the pre-existing behavior (both are imported, and the later one wins on the
 * filesystem); folding them here would instead drop names that a
 * case-sensitive filesystem keeps genuinely apart.
 */
export function caseFoldIdentity(identity: string): string {
  return identity.normalize("NFC").toLowerCase();
}

/**
 * Group spellings by their case-folded identity, keeping every original
 * spelling. On a case-sensitive filesystem one identity can cover several
 * spellings at once, and the caller needs them all to describe a collision
 * accurately.
 */
export function groupSpellingsByCaseFoldedIdentity(
  spellings: readonly string[],
): Map<string, string[]> {
  const grouped = new Map<string, string[]>();

  for (const spelling of spellings) {
    const identity = caseFoldIdentity(spelling);
    const existing = grouped.get(identity);

    if (existing === undefined) {
      grouped.set(identity, [spelling]);
    } else {
      existing.push(spelling);
    }
  }

  return grouped;
}

/**
 * Build the warning emitted when a `.curated/` entry and a local entry in the
 * same tree differ only in case.
 *
 * `.curated/` is expanded from a declarative source (an external Git repository
 * or npm package), so its names are untrusted input; both sides are stripped of
 * control characters before they reach the terminal.
 *
 * The winning local spelling is the LAST one, matching the precedence
 * {@link mergeByCaseInsensitiveIdentity} applies afterwards; any other spelling
 * that folds onto the same identity is listed too, so the message never names a
 * spelling that loses.
 */
export function formatCuratedCaseCollisionWarning({
  artifactKind,
  entryNoun,
  treeDirPath,
  curatedSpelling,
  localSpellings,
}: {
  artifactKind: string;
  entryNoun: string;
  treeDirPath: string;
  curatedSpelling: string;
  localSpellings: readonly string[];
}): string {
  const winner = localSpellings[localSpellings.length - 1] ?? "";
  const shadowed = localSpellings.slice(0, -1);
  const shadowedSuffix =
    shadowed.length === 0
      ? ""
      : ` Other local spellings that fold onto the same identity: ${shadowed
          .map((spelling) => `'${stripControlCharacters(spelling)}'`)
          .join(", ")}.`;

  return (
    `Case-insensitive ${artifactKind} collision under ${stripControlCharacters(treeDirPath)}: ` +
    `curated '${stripControlCharacters(curatedSpelling)}' and local '${stripControlCharacters(winner)}' ` +
    `resolve to the same identity. The local ${entryNoun} wins and the curated ${entryNoun} is skipped.` +
    shadowedSuffix
  );
}

/**
 * The curated entries of a source tree that no local entry of the same tree
 * overrides, in their given order. A curated entry whose path matches a local
 * one exactly is the documented local-wins-over-curated flow and is dropped
 * silently; one that matches only in case is dropped with
 * {@link formatCuratedCaseCollisionWarning}, since both would land on one file
 * on a case-insensitive filesystem.
 *
 * Paths are relative to the feature directory (local) and to its `.curated/`
 * subdirectory (curated), so the same name compares equal on both sides.
 */
export function filterCuratedShadowedByLocal({
  localRelativePaths,
  curatedRelativePaths,
  artifactKind,
  entryNoun,
  treeDirPath,
  logger,
}: {
  localRelativePaths: readonly string[];
  curatedRelativePaths: readonly string[];
  artifactKind: string;
  entryNoun: string;
  treeDirPath: string;
  logger: Logger;
}): string[] {
  const localSpellingsByIdentity = groupSpellingsByCaseFoldedIdentity(localRelativePaths);
  return curatedRelativePaths.filter((relativePath) => {
    const spellings = localSpellingsByIdentity.get(caseFoldIdentity(relativePath));
    if (spellings === undefined) {
      return true;
    }
    if (!spellings.includes(relativePath)) {
      logger.warn(
        formatCuratedCaseCollisionWarning({
          artifactKind,
          entryNoun,
          treeDirPath,
          curatedSpelling: join(".curated", relativePath),
          localSpellings: spellings,
        }),
      );
    }
    return false;
  });
}

/**
 * Merge artifacts whose filenames are case-insensitive identities, warning
 * when distinct spellings collapse to the same key. Exact-name overlays are
 * intentional and remain quiet; only case-only ambiguity is diagnosed.
 *
 * Precedence here is the opposite of {@link ClaimedIdentities}: this merges
 * overlay roots, where the LAST entry wins, while the tool-side loaders keep
 * the FIRST root to claim a name.
 */
export function mergeByCaseInsensitiveIdentity<T>({
  perRoot,
  identity,
  artifactName,
  logger,
}: {
  perRoot: readonly T[][];
  identity: (item: T) => string;
  artifactName: string;
  logger: Logger;
}): T[] {
  const spellingByKey = new Map<string, string>();
  const warnedKeys = new Set<string>();

  return mergeByIdentity({
    perRoot,
    identity: (item) => {
      const spelling = identity(item);
      const key = caseFoldIdentity(spelling);
      const previousSpelling = spellingByKey.get(key);

      if (previousSpelling !== undefined && previousSpelling !== spelling && !warnedKeys.has(key)) {
        logger.warn(
          // Both spellings can come from `.curated/`, which is expanded from an
          // external Git repository or npm package, so they are untrusted.
          `Case-insensitive ${artifactName} collision: '${stripControlCharacters(previousSpelling)}' and '${stripControlCharacters(spelling)}' resolve to the same identity. The later entry wins.`,
        );
        warnedKeys.add(key);
      }

      if (previousSpelling === undefined) {
        spellingByKey.set(key, spelling);
      }

      return key;
    },
  });
}

/**
 * A claim an earlier scan already holds on an identity: the spelling it used,
 * and the caller-supplied label for where it came from.
 */
export type ClaimedIdentity = {
  /**
   * Equal to the identity being claimed for a plain duplicate, and differing
   * from it for a case-only collision, so callers can word the two apart.
   */
  spelling: string;
  /**
   * Whatever the first claimer passed as `source` — a discovery root for the
   * tool-side loaders. Comparing it against the current source separates a
   * collision across roots from one inside a single root, so the same
   * "a higher-precedence root wins" sentence is not used for both.
   */
  source: string;
};

/**
 * Tracks the import identities already claimed while scanning, folding case
 * through {@link caseFoldIdentity}.
 *
 * The tool-side loaders scan several roots in precedence order and keep the
 * first spelling of each identity. Comparing those identities exactly lets
 * `.junie/skills/dup-skill` and `.agents/skills/Dup-Skill` both through, and
 * since macOS and Windows resolve the two written-back directories to a
 * single one, the shared Agent Skills copy lands last and overwrites the
 * tool-specific one — inverting the precedence the roots were ordered by.
 *
 * The FIRST claimer wins, which is the opposite of the overlay precedence in
 * {@link mergeByCaseInsensitiveIdentity}: roots are passed in precedence
 * order, so the earliest one to name a skill is the one that should keep it.
 */
export class ClaimedIdentities {
  private readonly claimByKey = new Map<string, ClaimedIdentity>();

  /**
   * Claim `identity` on behalf of `source`. Returns `null` when nothing held
   * it yet, or the standing claim when something did.
   */
  claim({ identity, source }: { identity: string; source: string }): ClaimedIdentity | null {
    const key = caseFoldIdentity(identity);
    const claimed = this.claimByKey.get(key);
    if (claimed !== undefined) {
      return claimed;
    }
    this.claimByKey.set(key, { spelling: identity, source });
    return null;
  }
}
