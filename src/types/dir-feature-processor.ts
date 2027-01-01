import { dirname, join, relative, resolve } from "node:path";

import { caseFoldIdentity } from "../utils/case-fold-identity.js";
import {
  companionFileContentsEquivalent,
  fileContentsEquivalent,
} from "../utils/content-equivalence.js";
import { quoteForLog, stripControlCharacters } from "../utils/control-characters.js";
import { formatError } from "../utils/error.js";
import {
  addTrailingNewline,
  applyFileMode,
  assertWritablePathInsideRoot,
  displayPath,
  ensureDir,
  listFilePathsRecursively,
  pathEscapesRoot,
  readFileBufferOrNull,
  readFileContentOrNull,
  tryRemoveDirectory,
  tryRemoveFile,
  restoreMissingExecutableBit,
  toPosixPath,
  writeFileBuffer,
  writeFileContent,
} from "../utils/file.js";
import { stringifyFrontmatter } from "../utils/frontmatter.js";
import { type Logger, warnOnceWithFallback } from "../utils/logger.js";
import { isRemovedInPreview, recordPreviewChange } from "../utils/preview-write-overlay.js";
import type { WriteResult } from "../utils/result.js";
import { hasIncompleteCarriedFiles } from "../utils/warned-once.js";
import { AiDir, AiDirFile } from "./ai-dir.js";
import {
  refusesAnyWriteOutsideRoot,
  warnIfWriteFollowsLink,
  refusesDirWriteOntoRoot,
  sweepRefusalReason,
} from "./feature-processor.js";
import { RulesyncSourceConsumer } from "./rulesync-source-consumer.js";
import { ToolTarget } from "./tool-targets.js";

/**
 * Where a candidate's directory sits relative to the root it was enumerated
 * from: `inside` it, `equal` to it, or `outside` it altogether — or
 * `root-outside`, when that root is not even in the directory this run writes
 * to, which says nothing about where the directory sits within it.
 *
 * Positional rather than delegated: a subclass that overrides
 * {@link AiDir.getDirPath} without keeping {@link AiDir.ownsDirTree} in
 * agreement with it is caught here, since the answer comes from comparing the
 * path against the root instead of from asking the candidate whether the path
 * is its own. `equal` is called out separately because a candidate that reports
 * the root is never swept — deleting that takes every sibling in it — but
 * for a tool that flattens into a shared root it is the expected shape rather
 * than a mismatch.
 *
 * It is a backstop, not the guard: the comparison is lexical, so a root that is
 * itself a link into another tree still passes it, and the caller-side
 * `assertWritablePathInsideRoot` — which resolves the real path — is what rules
 * that out.
 */
function locateInOwnRoot(params: { aiDir: AiDir; dirPath: string; outputRoot: string }): {
  verdict: "inside" | "equal" | "outside" | "root-outside";
  root: string;
} {
  const { aiDir, dirPath, outputRoot } = params;
  const root = join(aiDir.getOutputRoot(), aiDir.getRelativeDirPath());
  // The candidate's own root has to sit in the processor's output root as well.
  // Both halves of it are values the candidate carries, and a `relativeDirPath`
  // that climbs out would otherwise make everything below it look contained.
  if (pathEscapesRoot(relative(resolve(outputRoot), resolve(root)))) {
    return { verdict: "root-outside", root };
  }
  // One `relative()` decides both questions, so the equal case cannot be
  // classified one way here and the other way in the message: on Windows the
  // comparison ignores case, and a direct string equality test would not.
  const relativeToRoot = relative(resolve(root), resolve(dirPath));
  if (relativeToRoot === "") {
    return { verdict: "equal", root };
  }
  return { verdict: pathEscapesRoot(relativeToRoot) ? "outside" : "inside", root };
}

/** The directory a write of `aiDir` lands in, and every file it writes there. */
function listWrittenPaths(aiDir: AiDir): string[] {
  const dirPath = aiDir.getDirPath();
  const mainFile = aiDir.getMainFile();
  return [
    dirPath,
    ...(mainFile ? [join(dirPath, mainFile.name)] : []),
    ...aiDir.getOtherFiles().map((file) => join(dirPath, file.relativeFilePathToDirPath)),
  ];
}

/** A directory held back whole, named for `WriteResult.refusedPaths` by its main file. */
function displayRefusedDir(aiDir: AiDir): string {
  const mainFile = aiDir.getMainFile();
  return displayPath({
    filePath: mainFile ? join(aiDir.getDirPath(), mainFile.name) : aiDir.getDirPath(),
  });
}

export abstract class DirFeatureProcessor extends RulesyncSourceConsumer {
  protected readonly avoidBlockScalars: boolean;
  constructor({
    outputRoot,
    inputRoots,
    dryRun,
    avoidBlockScalars = false,
    logger,
  }: {
    outputRoot?: string;
    inputRoots?: readonly [string, ...string[]] | readonly string[];
    dryRun?: boolean;
    avoidBlockScalars?: boolean;
    logger: Logger;
  }) {
    super({ outputRoot, inputRoots, dryRun, logger });

    this.avoidBlockScalars = avoidBlockScalars;
  }

  abstract loadRulesyncDirs(): Promise<AiDir[]>;

  abstract loadToolDirs(): Promise<AiDir[]>;

  abstract loadToolDirsToDelete(): Promise<AiDir[]>;

  /**
   * The flat files to consider for deletion: the `<name>.md` a tool that
   * flattens into a shared root writes for each entry, instead of a directory
   * of its own (`TaktSkill`). Every candidate returned must report that file
   * from {@link AiDir.getFlatFilePath}.
   *
   * A directory feature whose tools all own their directories has none, which
   * is why the default is empty: the directory half of the sweep already covers
   * everything such a tool writes.
   */
  async loadToolFlatFilesToDelete(): Promise<AiDir[]> {
    return [];
  }

  /**
   * Every entry name directly under the directories the orphan sweep looks in,
   * of whatever kind — symbolic links and hidden names included, never
   * followed — for telling a name that is on disk but never swept (a linked
   * skill, a command's skill) from one that is nowhere at all; for a tool
   * whose entries can be flat `<name>.md` files, each such file's stem too.
   * Read only; nothing is decided from it beyond that. Empty by default.
   */
  async listSweepRootEntryNames(): Promise<string[]> {
    return [];
  }

  /**
   * The outputs of the sources {@link loadRulesyncDirs} found but had to leave
   * out because they could not be read, whether or not they are on disk. This
   * run writes none of them, and no orphan sweep may delete them.
   */
  async listUnreadableSourceDirs(): Promise<AiDir[]> {
    return [];
  }

  abstract convertRulesyncDirsToToolDirs(rulesyncDirs: AiDir[]): Promise<AiDir[]>;

  abstract convertToolDirsToRulesyncDirs(toolDirs: AiDir[]): Promise<AiDir[]>;

  /**
   * Return tool targets that this feature supports.
   */
  static getToolTargets(
    _params: { global?: boolean; includeSimulated?: boolean } = {},
  ): ToolTarget[] {
    throw new Error("Not implemented");
  }

  /**
   * Whether {@link writeAiDirs} has to hold `aiDir` back: a link on the way to
   * any path it writes leads out of the output root, or its directory lands on
   * the root itself. Each refusal is warned about.
   */
  private async refusesDirWrite({
    aiDir,
    writtenPaths,
  }: {
    aiDir: AiDir;
    writtenPaths: readonly string[];
  }): Promise<boolean> {
    const rootPath = aiDir.getOutputRoot();
    return (
      (await refusesAnyWriteOutsideRoot({
        logger: this.logger,
        rootPath,
        targetPaths: writtenPaths,
      })) ||
      (await refusesDirWriteOntoRoot({
        logger: this.logger,
        rootPath,
        dirPath: aiDir.getDirPath(),
      }))
    );
  }

  /**
   * Warn about each file of `aiDir` about to be written through a symbolic link
   * that stays inside the output root (see {@link warnIfWriteFollowsLink}).
   */
  private async warnIfFilesFollowLinks({
    aiDir,
    filePaths,
  }: {
    aiDir: AiDir;
    filePaths: readonly string[];
  }): Promise<void> {
    for (const targetPath of filePaths) {
      await warnIfWriteFollowsLink({
        logger: this.logger,
        rootPath: aiDir.getOutputRoot(),
        targetPath,
      });
    }
  }

  /**
   * Once converted to rulesync/tool dirs, write them to the filesystem.
   * Returns the number of directories written.
   *
   * Note: This method uses directory-level change detection. If any file within
   * a directory has changed, ALL files in that directory are rewritten. This is
   * an intentional design decision to ensure consistency within directory units.
   *
   * A directory held back whole is listed in `refusedPaths` by its main file.
   */
  async writeAiDirs(aiDirs: AiDir[]): Promise<WriteResult> {
    let changedCount = 0;
    const changedPaths: string[] = [];
    const refusedPaths: string[] = [];
    for (const aiDir of aiDirs) {
      const dirPath = aiDir.getDirPath();
      const mainFile = aiDir.getMainFile();
      const otherFiles: AiDirFile[] = aiDir.getOtherFiles();
      // A directory that is a link out of the root would send every file
      // written below it out of the root, and so would any one file that is
      // a link of its own — the main file and the companions alike. The
      // directory is written as a unit, so one such file holds back the whole
      // directory; the check happens before anything is read or written. A
      // directory linked onto the root itself is held back the same way.
      const writtenPaths = listWrittenPaths(aiDir);
      if (await this.refusesDirWrite({ aiDir, writtenPaths })) {
        refusedPaths.push(displayRefusedDir(aiDir));
        continue;
      }
      let dirHasChanges = false;

      // Compute content for main file
      let mainFileContent = "";
      if (mainFile) {
        const mainFilePath = join(dirPath, mainFile.name);
        const content = stringifyFrontmatter(mainFile.body, mainFile.frontmatter, {
          avoidBlockScalars: this.avoidBlockScalars,
        });
        mainFileContent = addTrailingNewline(content);
        const existingContent = await readFileContentOrNull(mainFilePath);
        if (
          !fileContentsEquivalent({
            filePath: mainFilePath,
            expected: mainFileContent,
            existing: existingContent,
          })
        ) {
          dirHasChanges = true;
        }
      }

      // Companion files beside the main file are written byte for byte. Most
      // of them are user assets — images, archives, CRLF fixtures, a file whose
      // missing trailing newline is deliberate — and unlike the main file,
      // whose body and frontmatter rulesync composes, nothing about them is
      // rulesync's to normalize. Sending them through a UTF-8 round-trip with
      // trailing-newline normalization silently rewrote their bytes.
      for (const file of otherFiles) {
        // Detection only; the write loop below covers every file once the
        // directory is known to have changed.
        if (dirHasChanges) {
          break;
        }
        const filePath = join(dirPath, file.relativeFilePathToDirPath);
        const existingBuffer = await readFileBufferOrNull(filePath);
        if (
          !companionFileContentsEquivalent({
            filePath,
            expected: file.fileBuffer,
            existing: existingBuffer,
            composed: file.composed,
          })
        ) {
          dirHasChanges = true;
        }
      }

      if (!dirHasChanges) {
        // The bytes are already right, but a mode may not be: a copy that
        // dropped the executable bit, or an output from a version that never
        // carried one, and the write that would restore it is the one being
        // skipped here. Only a *missing* executable bit is restored, so a user
        // who tightened the mode keeps it.
        if (!this.dryRun) {
          for (const file of otherFiles) {
            if (file.fileMode !== undefined) {
              await restoreMissingExecutableBit(
                join(dirPath, file.relativeFilePathToDirPath),
                file.fileMode,
              );
            }
          }
        }
        continue;
      }

      // The directory entry itself is not written; every file below it is.
      await this.warnIfFilesFollowLinks({ aiDir, filePaths: writtenPaths.slice(1) });
      const relativeDir = aiDir.getRelativePathFromCwd();
      if (this.dryRun) {
        this.logger.info(`[DRY RUN] Would create directory: ${stripControlCharacters(dirPath)}`);
        if (mainFile) {
          const filePath = join(dirPath, mainFile.name);
          this.logger.info(`[DRY RUN] Would write: ${stripControlCharacters(filePath)}`);
          recordPreviewChange({ filePath, content: mainFileContent });
          changedPaths.push(join(relativeDir, mainFile.name));
        }
        for (const file of otherFiles) {
          const filePath = join(dirPath, file.relativeFilePathToDirPath);
          this.logger.info(`[DRY RUN] Would write: ${stripControlCharacters(filePath)}`);
          recordPreviewChange({ filePath, content: file.fileBuffer });
          changedPaths.push(join(relativeDir, file.relativeFilePathToDirPath));
        }
      } else {
        // Create directory
        await ensureDir(dirPath);

        // Write main file if exists
        if (mainFile && mainFileContent) {
          const mainFilePath = join(dirPath, mainFile.name);
          await writeFileContent(mainFilePath, mainFileContent);
          changedPaths.push(join(relativeDir, mainFile.name));
        }

        // Write other files
        for (const file of otherFiles) {
          const filePath = join(dirPath, file.relativeFilePathToDirPath);
          await writeFileBuffer(filePath, file.fileBuffer);
          if (file.fileMode !== undefined) {
            await applyFileMode(filePath, file.fileMode);
          }
          changedPaths.push(join(relativeDir, file.relativeFilePathToDirPath));
        }
      }
      changedCount++;
    }

    return {
      count: changedCount,
      paths: changedPaths,
      ...(refusedPaths.length > 0 && { refusedPaths }),
    };
  }

  /**
   * Remove orphan directories that exist in the tool directory but not in the generated directories.
   * This only deletes directories that are no longer in the rulesync source, not directories that will be overwritten.
   */
  async removeOrphanAiDirs(existingDirs: AiDir[], generatedDirs: AiDir[]): Promise<number> {
    // Case-folded for the same reason as `removeOrphanAiFiles`: on a
    // case-insensitive filesystem, renaming a directory only by case still
    // writes into the existing directory, and comparing paths exactly would
    // otherwise classify it as an orphan and delete what was just generated.
    const generatedPaths = new Set(generatedDirs.map((d) => caseFoldIdentity(d.getDirPath())));
    // A set, so two candidates that report the same directory delete it once
    // and are counted once.
    const orphanPaths = new Set<string>();
    const quotedOutputRoot = quoteForLog(this.outputRoot);

    for (const aiDir of existingDirs) {
      // Read once, and check and delete that one value: `getDirPath()` is a
      // method a subclass supplies, so calling it again could answer
      // differently and delete something the checks below never saw.
      const dirPath = aiDir.getDirPath();
      const { verdict, root } = locateInOwnRoot({ aiDir, dirPath, outputRoot: this.outputRoot });
      // Quoted by the serializer: the last segment of `dirPath` is a name that
      // came off disk, and while the strip rules out forging a whole line, an
      // unquoted path like `Deleted directory: /home/you/important` still reads
      // as one. The root is quoted with it so one line reads consistently.
      const quotedDirPath = quoteForLog(dirPath);
      const quotedRoot = quoteForLog(root);

      // Reported before anything about the directory's position, because a root
      // that is not in the directory this run writes to makes that position
      // meaningless: the directory can sit squarely inside a root that is
      // itself somewhere else entirely.
      if (verdict === "root-outside") {
        this.logger.warn(
          `Refusing to delete ${quotedDirPath}: the root ${quotedRoot} it was found in is not ` +
            `inside ${quotedOutputRoot}, the directory this run writes to`,
        );
        continue;
      }

      if (!aiDir.ownsDirTree()) {
        // False for two different shapes. A tool that flattens into a shared
        // root reports that root as its path: expected, and quiet, since the
        // root is never swept anyway — deleting it takes every sibling in it.
        // Anything else is a `getDirPath()` override that was not kept in
        // agreement with `ownsDirTree()`, and calling that a shared root would
        // be untrue, so it is reported rather than passed over in silence.
        if (verdict === "equal") {
          this.logger.debug(
            `Skipping orphan sweep for ` +
              `${quoteForLog(aiDir.getDirName())}: ` +
              `${quotedDirPath} is a shared root, not a directory of its own`,
          );
        } else {
          this.logger.warn(
            `Refusing to delete ${quotedDirPath}: it does not own that directory, and it is not ` +
              `the shared root ${quotedRoot} it was found in either`,
          );
        }
        continue;
      }

      // Checked here rather than trusted from the caller: this method is public
      // on the base class and takes any `AiDir`, so a future caller inherits the
      // recursive deletion without the caller-side guards `SkillsProcessor`
      // applies. A candidate that claims its directory as its own and reports a
      // path that is not in the root it was found in has a contract mismatch,
      // and this is where that stops being a deletion the user cannot undo.
      if (verdict !== "inside") {
        this.logger.warn(
          verdict === "equal"
            ? `Refusing to delete ${quotedDirPath}: it is the root it was found in, not a ` +
                `directory inside that root`
            : `Refusing to delete ${quotedDirPath}: it is not inside ${quotedRoot}, the root it ` +
                `was found in`,
        );
        continue;
      }

      if (!generatedPaths.has(caseFoldIdentity(dirPath))) {
        orphanPaths.add(dirPath);
      }
    }

    return await this.deleteOrphanPaths({ paths: orphanPaths, kind: "directory" });
  }

  /**
   * Remove the files left inside a directory this run still generates, but
   * which the run no longer writes.
   *
   * The directory sweep above cannot see them: it removes a directory that no
   * longer corresponds to any generated entry, and never looks inside one that
   * does. So deleting a companion file from a source directory that is
   * otherwise kept left the generated copy in place — and, because change
   * detection compares only the files the run will write, the run reported
   * itself up to date while an agent went on reading the stale file. The same
   * gap left any file that was never rulesync's sitting inside a directory the
   * user now believes rulesync owns.
   *
   * Only a directory that owns its whole tree is swept, and only when this run
   * generated it. That is the same claim the directory sweep already acts on,
   * one level down: a directory whose entry disappears is deleted outright,
   * companion files and all, so a file inside one whose entry is still here and
   * which no source produces is stale by exactly the same reasoning.
   *
   * Two kinds of file are left alone:
   *
   * - **Hidden entries.** The loader does carry a hidden companion — a
   *   `.env.example` beside the script that reads it is skill content — so a
   *   hidden file here may be rulesync's. But a hidden name is also where a
   *   user's own files live: a `.gitkeep`, a `.env` with real values in it. The
   *   sweep cannot tell the two apart by name, and deleting the user's is the
   *   worse mistake, so a stale hidden companion is the one leftover it
   *   knowingly keeps.
   * - **Symbolic links**, which the writer never creates. The walk neither
   *   follows nor reports them, so a link is never removed and never resolved
   *   into a deletion somewhere outside the tree.
   *
   * Nothing is swept at all by a run that could not read its sources in full.
   * `AiDir` drops a companion file it cannot open, and stops short of a subtree
   * it is denied or that runs past one of its bounds -- warning each time, but
   * carrying on, because a skill that is short one file is still worth writing.
   * The output copy of such a file is then indistinguishable here from a file
   * whose source was deleted, and the wrong guess deletes something the next
   * readable run would put straight back. So a shortfall anywhere in the run
   * calls the whole sweep off: it is the sweeps that are optional, not the
   * files.
   *
   * @param isClaimed - Whether some other target or feature in this run wrote
   *   this exact path. A shared output root -- `.agents/skills/`, written by
   *   several targets at once -- is a directory whose entry here lists only
   *   *this* target's files, so without the run's own record a sibling's fresh
   *   output reads as an orphan. Asked per path rather than per tree: a tree
   *   claim covers the directory this sweep is looking inside of, and would
   *   answer yes to every file in it.
   */
  async removeOrphanFilesInAiDirs({
    generatedDirs,
    isClaimed,
  }: {
    generatedDirs: AiDir[];
    isClaimed: (path: string) => boolean | Promise<boolean>;
  }): Promise<number> {
    if (hasIncompleteCarriedFiles()) {
      // Once per run, not once per target: the message is about the sources,
      // which every target of the run reads alike.
      warnOnceWithFallback(
        this.logger,
        "Not sweeping the files inside generated directories: this run could not read every " +
          "file its sources carry, so a file it did not write may still be one it wants. " +
          "The warnings above name what it could not read.",
      );
      return 0;
    }

    const orphanPaths = new Set<string>();
    const quotedOutputRoot = quoteForLog(this.outputRoot);

    for (const aiDir of generatedDirs) {
      // Read once and act on that one value, as the sweeps around this one do:
      // `getDirPath()` is a method a subclass supplies, and a second call could
      // answer differently from the one the checks below ruled on.
      const dirPath = aiDir.getDirPath();
      const { verdict, root } = locateInOwnRoot({ aiDir, dirPath, outputRoot: this.outputRoot });
      const quotedDirPath = quoteForLog(dirPath);
      const quotedRoot = quoteForLog(root);

      // Asked before anything else, in the order the directory sweep asks it: a
      // root that is not in the directory this run writes to makes every
      // position inside it meaningless.
      if (verdict === "root-outside") {
        this.logger.warn(
          `Refusing to sweep ${quotedDirPath}: the root ${quotedRoot} it was found in is not ` +
            `inside ${quotedOutputRoot}, the directory this run writes to`,
        );
        continue;
      }

      if (!aiDir.ownsDirTree()) {
        // False for two different shapes, as it is one sweep up. A tool that
        // flattens into a shared root reports that root here: expected, and
        // quiet, since its files are swept by `removeOrphanFlatFiles` — which
        // sweeps only the ones it can name — and everything else in a shared
        // root belongs to somebody else. Anything else is a `getDirPath()`
        // override out of agreement with `ownsDirTree()`, and passing that over
        // in silence is how a contract mismatch goes unnoticed.
        if (verdict === "equal") {
          this.logger.debug(
            `Skipping orphan sweep for ` +
              `${quoteForLog(aiDir.getDirName())}: ` +
              `${quotedDirPath} is a shared root, not a directory of its own`,
          );
        } else {
          this.logger.warn(
            `Refusing to sweep ${quotedDirPath}: it does not own that directory, and it is not ` +
              `the shared root ${quotedRoot} it was found in either`,
          );
        }
        continue;
      }

      if (verdict !== "inside") {
        this.logger.warn(
          `Refusing to sweep ${quotedDirPath}: it is not a directory inside ${quotedRoot}, the ` +
            `root it was found in`,
        );
        continue;
      }

      // The verdict above is lexical. The walk below reads the directory
      // through whatever `dirPath` really is, and a skill directory that is a
      // symbolic link — to a vendored checkout, say — reads back a tree this
      // run never wrote and unlinks through the link into it. The other sweeps
      // never meet one: their candidates come from an enumeration that does not
      // follow links. This one's come from the sources, so it asks here — of
      // the root as well, under the same guard the directory sweep puts on it:
      // a root that is itself a link, such as a dotfiles checkout linked from
      // the home directory, has its sweep skipped there, and a directory
      // inside it must not be swept through the link here either.
      try {
        await assertWritablePathInsideRoot({ rootPath: this.outputRoot, targetPath: root });
        await assertWritablePathInsideRoot({ rootPath: this.outputRoot, targetPath: dirPath });
      } catch (error) {
        this.logger.warn(
          `Refusing to sweep ${quotedDirPath}: ${stripControlCharacters(formatError(error))}`,
        );
        continue;
      }
      // The checks above look at the deepest existing path only; a link
      // further up (a committed `.cursor -> .claude`) is the flat sweep's rule.
      const sweepRefusal = await sweepRefusalReason({
        rootPath: this.outputRoot,
        dirPath,
        allowInRootLinks: this.sweepsThroughInRootLinks(),
      });
      if (sweepRefusal !== null) {
        this.logger.warn(`Refusing to sweep ${quotedDirPath}: ${sweepRefusal}`);
        continue;
      }

      const generatedNames = new Set<string>();
      const mainFile = aiDir.getMainFile();
      if (mainFile) {
        generatedNames.add(toPosixPath(mainFile.name));
      }
      for (const file of aiDir.getOtherFiles()) {
        generatedNames.add(toPosixPath(file.relativeFilePathToDirPath));
      }
      // Folded alongside the exact names for the same reason the flat-file
      // sweep folds its paths: on a case-insensitive filesystem a companion
      // renamed from `Ref.md` to `ref.md` is written through the directory
      // entry that is still spelled `Ref.md`, and the name read back would
      // otherwise match nothing this run wrote and be swept as an orphan.
      const generatedNamesFolded = new Set(
        [...generatedNames].map((name) => caseFoldIdentity(name)),
      );

      // A subdirectory this run cannot read is refused the same way as the
      // rest, not thrown: every file has been written by now, and a sweep is
      // not worth failing the run over. The source side treats an unreadable
      // subtree the same way, as a warning and a stand-down.
      let existingNames: string[];
      try {
        existingNames = await listFilePathsRecursively(dirPath, {
          followSymbolicLinks: false,
          includeHidden: false,
        });
      } catch (error) {
        this.logger.warn(
          `Refusing to sweep ${quotedDirPath}: ${stripControlCharacters(formatError(error))}`,
        );
        continue;
      }
      for (const existingName of existingNames) {
        const posixName = toPosixPath(existingName);
        if (generatedNames.has(posixName)) {
          continue;
        }
        const filePath = join(dirPath, existingName);
        if (generatedNamesFolded.has(caseFoldIdentity(posixName))) {
          // Reported rather than skipped in silence, as the flat-file sweep
          // reports it: on a case-sensitive filesystem the two names really are
          // two files, and the one this run did not write is stale — exactly
          // what this sweep exists to remove. Refusing it is the safe half of
          // the guess; saying so is what lets the other half be corrected.
          this.logger.warn(
            `Refusing to delete ${quoteForLog(filePath)}: this run ` +
              `wrote a file whose path differs from it only in case, which on a case-insensitive ` +
              `filesystem is the very file it wrote`,
          );
          continue;
        }
        if (await isClaimed(filePath)) {
          continue;
        }
        orphanPaths.add(filePath);
      }
    }

    return await this.deleteOrphanPaths({ paths: orphanPaths, kind: "file" });
  }

  /**
   * Delete the paths the sweeps decided on, or report what a real run would
   * have deleted. Shared by both halves so the dry-run wording, the quoting of
   * a name that came off disk, and the count they return stay one behavior
   * rather than two that drift.
   */
  private async deleteOrphanPaths({
    paths,
    kind,
  }: {
    paths: Set<string>;
    kind: "directory" | "file";
  }): Promise<number> {
    let count = 0;
    for (const targetPath of paths) {
      // Still on disk in a preview, though an earlier sweep would have removed it.
      if (isRemovedInPreview(targetPath)) continue;
      const loggedPath = quoteForLog(targetPath);
      if (this.dryRun) {
        this.logger.info(`[DRY RUN] Would delete ${kind}: ${loggedPath}`);
        recordPreviewChange({ filePath: targetPath, content: null });
      } else {
        // `rm` cannot empty a directory, or unlink a file from one, this run
        // may not read or write, and a path that is still there is neither
        // logged nor counted as deleted. Reported and left, like every other
        // path a sweep cannot take: the files are written by now, and the run
        // goes on.
        const error =
          kind === "directory"
            ? await tryRemoveDirectory(targetPath)
            : await tryRemoveFile(targetPath);
        if (error !== undefined) {
          this.logger.warn(
            `Could not delete ${kind} ${loggedPath}: ${stripControlCharacters(formatError(error))}`,
          );
          this.recordFailedRemoval();
          continue;
        }
        this.logger.info(`Deleted ${kind}: ${loggedPath}`);
      }
      count += 1;
      this.removedPaths.push({
        path: toPosixPath(relative(resolve(this.outputRoot), resolve(targetPath))),
        kind,
      });
    }

    return count;
  }

  /**
   * Remove the orphan files of a tool that flattens into a shared root: the
   * `<name>.md` files under that root which no source in this run produces.
   *
   * The directory sweep above cannot see them. Such a tool owns no directory of
   * its own — the root it writes into is shared, and deleting that takes every
   * sibling in it, hand-authored files included — so the file each entry writes
   * is the only thing there is to sweep. Anything else under the root is left
   * alone: a subdirectory, and any file the enumeration did not hand over.
   *
   * A root this run wrote no file into is left alone entirely. Every file in
   * it would count as an orphan there, and a root with no source behind it is
   * not one whose contents have all gone orphan — it is one rulesync does not
   * manage.
   */
  async removeOrphanFlatFiles({
    existingFlatFiles,
    generatedDirs,
  }: {
    existingFlatFiles: AiDir[];
    generatedDirs: AiDir[];
  }): Promise<number> {
    // Everything this run wrote into a shared root, not just the file that
    // stands for each entry: a takt skill's companion files land beside it,
    // directly under the same root, and one of those is exactly as much a file
    // of this run as the main file is.
    const generatedPaths = new Set<string>();
    // The roots this run actually wrote a file into. A root it wrote nothing
    // into is a root it does not manage, and every file in it would be an
    // orphan — which is the difference between "one skill was renamed" and
    // "there is no source here at all", and the whole of a shared root is far
    // too much to delete on the strength of the second.
    const generatedRoots = new Set<string>();
    for (const generatedDir of generatedDirs) {
      const flatFilePath = generatedDir.getFlatFilePath();
      if (flatFilePath === undefined) {
        continue;
      }
      const generatedDirPath = generatedDir.getDirPath();
      generatedRoots.add(generatedDirPath);
      generatedPaths.add(flatFilePath);
      for (const file of generatedDir.getOtherFiles()) {
        generatedPaths.add(join(generatedDirPath, file.relativeFilePathToDirPath));
      }
    }
    // Case-folded alongside the exact paths, for a case-insensitive filesystem
    // only: there, a source renamed from `Foo` to `foo` writes through the
    // directory entry that is still spelled `Foo.md`, so the name the
    // enumeration reads back never matches the path this run wrote and the
    // file the run just produced would be swept as an orphan.
    const generatedPathsFolded = new Set(
      [...generatedPaths].map((generatedPath) => caseFoldIdentity(generatedPath)),
    );
    // A set, for the same reason the directory sweep uses one: two candidates
    // that report the same file delete it once and are counted once.
    const orphanPaths = new Set<string>();
    const quotedOutputRoot = quoteForLog(this.outputRoot);

    for (const aiDir of existingFlatFiles) {
      // Read once and delete that one value, as in the directory sweep: both
      // this and `getDirPath()` below are methods a subclass supplies, and a
      // second call could answer differently from the one that was checked.
      const filePath = aiDir.getFlatFilePath();
      if (filePath === undefined) {
        this.logger.warn(
          `Refusing to sweep ${quoteForLog(aiDir.getDirName())}: it ` +
            `owns a directory of its own, or names no file directly under the root it was found in`,
        );
        continue;
      }

      const dirPath = aiDir.getDirPath();
      const { verdict, root } = locateInOwnRoot({ aiDir, dirPath, outputRoot: this.outputRoot });
      // Quoted for the same reason the directory sweep quotes: the last segment
      // of the path is a name that came off disk.
      const quotedFilePath = quoteForLog(filePath);
      const quotedRoot = quoteForLog(root);

      if (verdict === "root-outside") {
        this.logger.warn(
          `Refusing to delete ${quotedFilePath}: the root ${quotedRoot} it was found in is not ` +
            `inside ${quotedOutputRoot}, the directory this run writes to`,
        );
        continue;
      }

      // The file has to sit directly in the root the candidate was enumerated
      // from. `getDirPath()` is what the root check above ruled on, so the
      // directory the file itself is in has to be that same path — checked
      // against the path, not against the candidate's word for it, so an
      // override that returns a file somewhere else entirely is caught here
      // rather than deleting outside the root that was vetted.
      if (verdict !== "equal" || relative(resolve(dirname(filePath)), resolve(dirPath)) !== "") {
        this.logger.warn(
          `Refusing to delete ${quotedFilePath}: it is not directly inside ${quotedRoot}, the ` +
            `shared root it was found in`,
        );
        continue;
      }

      // Nothing in a root this run wrote no file into is swept. Emptying the
      // source of a flattening tool therefore leaves its last files in place,
      // to be deleted by hand — the same trade the TAKT checks block makes,
      // and the price of never mistaking a root rulesync does not manage for
      // one whose every file has gone orphan.
      if (!generatedRoots.has(dirPath)) {
        this.logger.debug(
          `Skipping orphan sweep in ${quotedRoot}: this run wrote no file into that shared root`,
        );
        continue;
      }

      if (generatedPaths.has(filePath)) {
        continue;
      }
      if (generatedPathsFolded.has(caseFoldIdentity(filePath))) {
        this.logger.warn(
          `Refusing to delete ${quotedFilePath}: this run wrote a file whose path differs from ` +
            `it only in case, which on a case-insensitive filesystem is the very file it wrote`,
        );
        continue;
      }
      orphanPaths.add(filePath);
    }

    return await this.deleteOrphanPaths({ paths: orphanPaths, kind: "file" });
  }
}
