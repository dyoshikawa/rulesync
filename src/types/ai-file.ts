import path, { relative, resolve } from "node:path";

import { isSharedUserManagedConfigPath } from "../constants/shared-config-paths.js";
import type { OrderedKeyPaths } from "../utils/content-equivalence.js";
import { pathEscapesRoot, toPosixPath } from "../utils/file.js";

export type ValidationResult =
  | {
      success: true;
      error: undefined | null;
    }
  | {
      success: false;
      error: Error;
    };

export type AiFileParams = {
  outputRoot?: string;
  relativeDirPath: string;
  relativeFilePath: string;
  fileContent: string;
  validate?: boolean;
  global?: boolean;
};

export type AiFileFromFileParams = Pick<
  AiFileParams,
  "outputRoot" | "validate" | "relativeFilePath" | "global"
> & {
  relativeDirPath?: string;
};
/** See {@link AiFile.composeContentAfterRemoval}. */
export type RemovalOutcome =
  | { action: "delete" }
  | { action: "rewrite"; content: string }
  | { action: "keep" };

export abstract class AiFile {
  /**
   * @example "."
   */
  protected readonly outputRoot: string;

  /**
   * @example ".claude/agents"
   */
  protected readonly relativeDirPath: string;
  /**
   * @example "planner.md"
   */
  protected readonly relativeFilePath: string;

  /**
   * Whole raw file content
   */
  protected fileContent: string;

  /**
   * @example true
   */
  protected readonly global: boolean;

  constructor({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    fileContent,
    global = false,
  }: AiFileParams) {
    this.outputRoot = outputRoot;
    this.relativeDirPath = relativeDirPath;
    this.relativeFilePath = relativeFilePath;
    this.fileContent = fileContent;
    this.global = global;
  }

  static async fromFile(_params: AiFileFromFileParams): Promise<AiFile> {
    throw new Error("Please implement this method in the subclass.");
  }

  getOutputRoot(): string {
    return this.outputRoot;
  }

  /**
   * A copy of this file that is written under `outputRoot` instead, with
   * every other field unchanged. `import` uses it to send the converted
   * rulesync sources to the project's `.rulesync/` whichever output root the
   * tool files were read from.
   */
  withOutputRoot(outputRoot: string): this {
    if (outputRoot === this.outputRoot) {
      return this;
    }
    const copy: this = Object.create(Object.getPrototypeOf(this));
    return Object.assign(copy, this, { outputRoot });
  }

  getRelativeDirPath(): string {
    return this.relativeDirPath;
  }

  getRelativeFilePath(): string {
    return this.relativeFilePath;
  }

  getFilePath(): string {
    const fullPath = path.join(this.outputRoot, this.relativeDirPath, this.relativeFilePath);

    // Security check: ensure the final path doesn't escape outputRoot via path traversal
    // This prevents attacks like: new AiFile({ relativeDirPath: "../../etc", ... })
    const resolvedFull = resolve(fullPath);
    const resolvedBase = resolve(this.outputRoot);
    const rel = relative(resolvedBase, resolvedFull);

    // Check if the resolved path is outside outputRoot
    if (pathEscapesRoot(rel)) {
      throw new Error(
        `Path traversal detected: Final path escapes outputRoot. ` +
          `outputRoot="${this.outputRoot}", relativeDirPath="${this.relativeDirPath}", ` +
          `relativeFilePath="${this.relativeFilePath}"`,
      );
    }

    return fullPath;
  }

  getFileContent(): string {
    return this.fileContent;
  }

  /**
   * Returns the relative path from CWD with POSIX separators for consistent cross-platform output.
   */
  getRelativePathFromCwd(): string {
    return toPosixPath(path.join(this.relativeDirPath, this.relativeFilePath));
  }

  setFileContent(newFileContent: string): void {
    this.fileContent = newFileContent;
  }

  shouldMergeExistingFileContent(): boolean {
    return false;
  }

  /**
   * The content the write phase puts on disk, given what the file holds now
   * (`null` when it does not exist) and the generated content (already ending
   * in a newline). Defaults to the generated content; override for a file
   * that keeps part of the existing content, such as a root rule file under
   * `preserveUnmanagedRuleContent`. `generate --check` compares the same
   * composed content, so content kept this way is never reported as drift.
   */
  composeWrittenContent({
    generatedContent,
  }: {
    existingContent: string | null;
    generatedContent: string;
  }): string {
    return generatedContent;
  }

  /**
   * Why the write phase has to leave this file as it is (or not create it),
   * given what it holds now (`null` when it does not exist) and the generated
   * content (already ending in a newline), or `undefined` to let the write go
   * ahead. A refused write is reported as a warning naming the file (see
   * {@link describeRefusedWriteSubject}), and — since the file is
   * then not what this run would make it — as a pending change, so
   * `generate --check` fails. The file still counts as generated, so the
   * `--delete` sweep does not take it for an orphan.
   */
  describeWriteRefusal(_params: {
    existingContent: string | null;
    generatedContent: string;
  }): string | undefined {
    return undefined;
  }

  /**
   * A warning about how this write reads what the file holds now, for the
   * write phase to give naming the file, or `undefined`: something it had to
   * guess, such as where the part rulesync owns ends. Asked only of a write
   * that is not refused. `preview` is set under `--dry-run`/`--check`, where
   * nothing is written yet, so the warning can say what would happen rather
   * than what did.
   */
  describeWriteWarning(_params: {
    existingContent: string | null;
    generatedContent: string;
    preview: boolean;
  }): string | undefined {
    return undefined;
  }

  /**
   * What the warning about a refused write names, given the file as the
   * warning names it: the whole file by default. A file another feature
   * writes part of names only its own part, since the other feature may still
   * change the file in the same run. The warning says the subject was left as
   * it is, or that it was not written when there is none yet (see
   * {@link hasRefusedWriteSubject}).
   */
  describeRefusedWriteSubject(shownPath: string): string {
    return shownPath;
  }

  /**
   * Whether the subject of a refused write (see
   * {@link describeRefusedWriteSubject}) already exists, given what the file
   * holds now (`null` when it does not exist): the warning then says the
   * subject was left as it is, and otherwise that it was not written. By
   * default, whether the file exists; a file another feature writes part of
   * looks for its own part only, since the other feature's part may have been
   * written earlier in the same run.
   */
  hasRefusedWriteSubject(existingContent: string | null): boolean {
    return existingContent !== null;
  }

  /**
   * Whether removing this file (the `--delete` sweep, `retireTargets`) has to
   * look at what it holds first, through {@link composeContentAfterRemoval}.
   */
  keepsContentOnRemoval(): boolean {
    return false;
  }

  /**
   * How removing this file treats what it holds: `delete` it as a whole (the
   * default), `rewrite` it with rulesync's own content taken out, or `keep` it
   * untouched because none of it is rulesync's any more. Only consulted when
   * {@link keepsContentOnRemoval} is true.
   */
  composeContentAfterRemoval(_params: { existingContent: string }): RemovalOutcome {
    return { action: "delete" };
  }

  /**
   * Whether removing this file takes out only the part this feature writes, a
   * part no other target or feature writes. The `--delete` sweep leaves a path
   * alone when anything in the run generated it, which would also keep the
   * orphaned part of a shared file another feature still writes; for a file
   * that answers `true` it asks {@link composeContentAfterRemoval} instead. Only
   * meaningful together with {@link keepsContentOnRemoval}.
   */
  removesOnlyOwnPart(): boolean {
    return false;
  }

  /**
   * POSIX mode to apply after writing, or `undefined` to leave the default
   * alone. Override in subclasses whose output the tool executes directly
   * (e.g. Cline's hook scripts, which are spawned by path and therefore need
   * the executable bit).
   */
  getFileMode(): number | undefined {
    return undefined;
  }

  /**
   * Key paths, from the document root, of the objects in this file whose key
   * order carries meaning: a permission map the tool reads first- or
   * last-match-wins, where the same entries in another order decide
   * differently. The up-to-date check (`generate`, `--check`, `--dry-run`)
   * compares key order under them, so a file holding the generated entries in
   * another order is rewritten. Empty by default: elsewhere a structured file
   * that differs only in key order, comments or whitespace is up to date.
   */
  getOrderedKeyPaths(): OrderedKeyPaths {
    return [];
  }

  /**
   * Path to an external advisory lock file to hold across the read-compose-write
   * transaction of this file, or `undefined` when no lock applies. Held only on
   * real writes (not `--dry-run` / `--check`) of a file that would change, and
   * the file is read and composed again under it; acquiring it ensures the
   * lock file and its parent directory exist.
   */
  async getAdvisoryLockPath(): Promise<string | undefined> {
    return undefined;
  }

  /**
   * Whether {@link getFileMode} is applied even when the file's content is
   * already up to date. By default an unchanged file only gets a missing
   * executable bit back, so a user who tightened a script's mode keeps it.
   * Override for a file whose mode the tool itself checks, so a loose mode
   * left from before is corrected on the next run too.
   */
  enforcesFileMode(): boolean {
    return false;
  }

  /**
   * Returns whether this file can be deleted by rulesync.
   * Override in subclasses that should not be deleted (e.g., user-managed config files).
   */
  isDeletable(): boolean {
    return true;
  }

  /**
   * Returns whether rulesync should refrain from creating this file when it does
   * not exist yet and the generated payload carries no content.
   *
   * Defaults to the shared, user-managed config files listed in
   * `SHARED_USER_MANAGED_CONFIG_PATHS` — the same set that is deliberately kept
   * out of `rulesync gitignore`. Because those paths stay committable,
   * materializing an empty `{}` there hands the user an untracked file to manage
   * without giving them anything in return.
   *
   * Every other file is still written, because for a file rulesync owns its mere
   * existence is part of what rulesync generates. This deliberately does NOT key
   * off `isDeletable()`: that flag also protects global-scope files and files the
   * orphan sweep cannot rediscover, which are unrelated concerns.
   *
   * Override and return `false` for any file whose emptiness is itself
   * meaningful (e.g. an ignore format where an empty file blocks everything).
   */
  shouldSkipCreationWhenPayloadEmpty(): boolean {
    return isSharedUserManagedConfigPath(this.getRelativePathFromCwd());
  }

  /**
   * Whether an existing file is removed, instead of rewritten, when the
   * generated content is an empty payload (see {@link shouldSkipCreationWhenPayloadEmpty}).
   * Opt in for a file whose mere presence changes the tool's behavior, such
   * as OpenHands' project `.openhands/hooks.json`, which hides the user-level
   * hooks file whenever it exists, even empty. Such a file is never created
   * empty either.
   */
  shouldRemoveWhenPayloadEmpty(): boolean {
    return false;
  }

  /**
   * Whether an existing file is removed, instead of rewritten, when a write
   * leaves nothing at all in it although it held a document with content: a
   * shared config file Rulesync just took its last managed key out of. The
   * merge keeps every key Rulesync does not manage, so an empty result means
   * nothing unrelated was left, and the file is one Rulesync never creates
   * empty ({@link shouldSkipCreationWhenPayloadEmpty}), so the next run does
   * not write it again. Unrelated to {@link isDeletable}, which lets the
   * orphan sweep delete a file whatever it holds. Global-scope files are left
   * in place.
   */
  shouldRemoveWhenLeftEmpty(): boolean {
    return !this.global && this.shouldSkipCreationWhenPayloadEmpty();
  }

  /**
   * Why this file must not be removed even though
   * {@link shouldRemoveWhenPayloadEmpty} asks for it (the write phase warns and
   * leaves it untouched), or `undefined` when removing it is fine.
   */
  describeRemovalRefusal(): string | undefined {
    return undefined;
  }

  /**
   * Directories this file stands for in the `--delete` orphan sweep, on top of
   * its own path. Override in a file feature that emits into a directory
   * another feature sweeps as a whole (Antigravity commands emitted as
   * `.agents/skills/<name>/SKILL.md`, a root every `.agents/skills/` writer
   * sweeps), so that directory is not read as an orphan skill.
   */
  getClaimedDirPaths(): string[] {
    return [];
  }

  abstract validate(): ValidationResult;
}
