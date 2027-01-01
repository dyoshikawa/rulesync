import { randomBytes } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import type { FileHandle } from "node:fs/promises";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  posix,
  relative,
  resolve,
  sep,
  win32,
} from "node:path";

import { mapWithConcurrency } from "./concurrency.js";
import { quoteForLog, stripControlCharacters } from "./control-characters.js";
import { formatError } from "./error.js";
import { eventLoopTurnIfDue } from "./event-loop-turn.js";
import { readGitignoreFiles, searchFiles } from "./file-search.js";
import { kebabCase } from "./kebab-case.js";
import { type Logger, warnOnceWithFallback } from "./logger.js";
import { getPreviewWrite } from "./preview-write-overlay.js";
import { hasReadConfinement, isReadRefused, isReadRefusedSync } from "./read-confinement.js";
import { recordRead } from "./read-recorder.js";
import { isEnvTest } from "./vitest.js";
import { getKnownNonLinkPaths } from "./write-landing-cache.js";

// Most functions here that look up a path, or read or write one file, do so
// with the synchronous calls of `node:fs`. A run makes tens of thousands of them,
// nearly all one after another, and a call through the thread pool takes many times
// as long as the lookup itself. They await `eventLoopTurnIfDue()`, so that the
// process still reacts meanwhile. What can take long stays asynchronous: copying or
// removing trees, writing buffers, and anything but a file of ordinary size (see
// `mayTakeLong`). `realpathSync.native` is the counterpart of the `realpath()` of
// `node:fs/promises`; plain `realpathSync` is not.

/**
 * Whether a relative path leads out of the root it is relative to. Matching
 * whole segments matters: a directory really named `..cache` relatively
 * resolves to `..cache/file`, which a prefix test would report as an escape.
 */
export function pathEscapesRoot(relativePath: string): boolean {
  return relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath);
}

/** Whether a single path segment is a hidden (dot-prefixed) name. */
export function isHiddenPathSegment(segment: string): boolean {
  return segment.startsWith(".") && segment !== "." && segment !== "..";
}

/** Split a path on both separators, so one predicate serves either platform. */
export function splitPathSegments(filePath: string): string[] {
  return filePath.split(/[/\\]/);
}

/** Number of directory levels in a relative file path (`a.md` is 0, `x/a.md` is 1). */
export function subdirectoryDepthOf(relativeFilePath: string): number {
  return splitPathSegments(relativeFilePath).length - 1;
}

/**
 * Asked right before a write or a deletion, so it always looks at the disk: an
 * answer remembered from earlier in the run would miss a directory that has
 * been replaced by a link since.
 */
export async function assertWritablePathInsideRoot(params: {
  rootPath: string;
  targetPath: string;
}): Promise<void> {
  const { rootPath, targetPath } = params;
  let existingPath = targetPath;
  while (true) {
    try {
      const stats = lstatSync(existingPath);
      if (resolve(existingPath) !== resolve(rootPath) && stats.isSymbolicLink()) {
        throw new Error(`Refusing to write through a symbolic link: ${targetPath}.`);
      }
      const relativeRealPath = relative(
        realpathSync.native(rootPath),
        realpathSync.native(existingPath),
      );
      if (pathEscapesRoot(relativeRealPath)) {
        throw new Error(`Writable path must resolve inside the root: ${targetPath}.`);
      }
      return;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
      const parentPath = dirname(existingPath);
      if (parentPath === existingPath) {
        throw error;
      }
      existingPath = parentPath;
    }
  }
}

/**
 * Thrown by {@link assertPathResolvesInsideRoot} when a symbolic link leads
 * the target outside the root, or the target is reached through a dangling
 * link. Any other error it throws comes from the filesystem itself.
 */
export class PathOutsideRootError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PathOutsideRootError";
  }
}

/**
 * Thrown by {@link assertNoSymlinkBelowRoot} when the target is reached
 * through a symbolic link below the root, even one that stays inside it. A
 * subclass of {@link PathOutsideRootError}, so callers that tell refusals from
 * filesystem errors keep working.
 */
export class SymlinkRefusedError extends PathOutsideRootError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SymlinkRefusedError";
  }
}

/**
 * Refuse a write or removal target whose real location is outside `rootPath`.
 *
 * Unlike {@link assertWritablePathInsideRoot}, a symbolic link on the way is
 * allowed as long as it resolves inside the root: projects deliberately link a
 * skill directory to a shared one next to it. What this stops is a link that
 * leads elsewhere — a cloned repository committing `.rulesync/skills/x ->
 * ~/.ssh`, say — which a textual check such as {@link checkPathTraversal}
 * cannot see. The deepest existing ancestor of `targetPath` is resolved, and
 * an existing target that is itself a link is resolved too.
 */
export async function assertPathResolvesInsideRoot(params: {
  rootPath: string;
  targetPath: string;
}): Promise<void> {
  const { rootPath, targetPath } = params;
  let realRoot: string;
  try {
    realRoot = realpathSync.native(rootPath);
  } catch (error) {
    // A root that does not exist yet has nothing inside it, so no link either;
    // the write will create the whole tree. A dangling link in its place would
    // send that tree elsewhere, though.
    if (isFileNotFoundError(error)) {
      if (await isSymlink(rootPath)) {
        throw new PathOutsideRootError(
          `Refusing to write through a dangling symbolic link: ${rootPath}.`,
          {
            cause: error,
          },
        );
      }
      return;
    }
    throw error;
  }
  let existingPath = resolve(targetPath);
  while (true) {
    let realExisting: string;
    try {
      realExisting = realpathSync.native(existingPath);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
      // A dangling link has no real path; resolve where it points instead of
      // skipping past it to its parent.
      if (await isSymlink(existingPath)) {
        throw new PathOutsideRootError(
          `Refusing to write through a dangling symbolic link: ${targetPath}.`,
          {
            cause: error,
          },
        );
      }
      const parentPath = dirname(existingPath);
      if (parentPath === existingPath) {
        throw error;
      }
      existingPath = parentPath;
      continue;
    }
    if (pathEscapesRoot(relative(realRoot, realExisting))) {
      throw new PathOutsideRootError(
        `Path resolves outside ${rootPath} through a symbolic link: ${targetPath}.`,
      );
    }
    return;
  }
}

/**
 * Refuse a write target that lies outside `rootPath`, or that is reached
 * through a symbolic link anywhere below `rootPath` — the target itself
 * included. `rootPath` itself may be a link (a project checked out under a
 * linked directory is fine).
 *
 * This is stricter than {@link assertPathResolvesInsideRoot}, which accepts a
 * link whose real path stays inside the root. That is not enough for files
 * whose bytes come from a remote source: a cloned repository can commit
 * `.agents/skills/x/config -> ../../../.git/config`, a link that stays inside
 * the root while still sending the remote bytes into `.git/`. Every existing
 * path component between the root and the target is `lstat`ed; once one is
 * missing, nothing below it exists and the write's `mkdir -p` creates it.
 */
export async function assertNoSymlinkBelowRoot(params: {
  rootPath: string;
  targetPath: string;
}): Promise<void> {
  const { rootPath, targetPath } = params;
  const relativeTarget = relative(resolve(rootPath), resolve(targetPath));
  if (relativeTarget === "" || pathEscapesRoot(relativeTarget)) {
    throw new PathOutsideRootError(`Path is outside ${rootPath}: ${targetPath}.`);
  }
  let currentPath = resolve(rootPath);
  for (const segment of relativeTarget.split(sep)) {
    currentPath = join(currentPath, segment);
    let stats: Stats;
    try {
      stats = lstatSync(currentPath);
    } catch (error) {
      if (isFileNotFoundError(error)) {
        return;
      }
      throw error;
    }
    if (stats.isSymbolicLink()) {
      throw new SymlinkRefusedError(
        `Refusing to follow a symbolic link: ${currentPath} (for ${targetPath}).`,
      );
    }
  }
}

/**
 * Remove a stale file below `rootPath` without following any symbolic link.
 * Every parent component between the root and the target must be a real
 * directory (as {@link assertNoSymlinkBelowRoot} checks); a target that is
 * itself a link is unlinked rather than followed, so the link goes and
 * whatever it points at stays. A missing target is a no-op, and a directory
 * is refused, since only files are ever recorded as deployed.
 */
export async function removeFileWithoutFollowingSymlinks(params: {
  rootPath: string;
  targetPath: string;
}): Promise<void> {
  const { rootPath, targetPath } = params;
  const relativeTarget = relative(resolve(rootPath), resolve(targetPath));
  if (relativeTarget === "" || pathEscapesRoot(relativeTarget)) {
    throw new PathOutsideRootError(`Path is outside ${rootPath}: ${targetPath}.`);
  }
  const parentPath = dirname(resolve(targetPath));
  if (parentPath !== resolve(rootPath)) {
    await assertNoSymlinkBelowRoot({ rootPath, targetPath: parentPath });
  }
  let stats: Stats;
  try {
    stats = lstatSync(targetPath);
  } catch (error) {
    if (isFileNotFoundError(error)) {
      return;
    }
    throw error;
  }
  if (stats.isDirectory()) {
    throw new Error(`Refusing to remove a directory: ${targetPath}.`);
  }
  // `rm` removes a link itself (it `lstat`s first), never what it points at.
  await rm(targetPath, { force: true });
}

/**
 * Refuse a directory tree that holds a symbolic link anywhere inside it.
 * `operation` names what the caller is about to do, for the message.
 */
export async function assertTreeContainsNoSymlinks(
  dirPath: string,
  { operation = "write into" }: { operation?: "write into" | "read" } = {},
): Promise<void> {
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const entryPath = join(dirPath, entry.name);
    if (entry.isSymbolicLink()) {
      throw new SymlinkRefusedError(
        `Refusing to ${operation} a tree containing a symbolic link: ${entryPath}.`,
      );
    }
    if (entry.isDirectory()) {
      await assertTreeContainsNoSymlinks(entryPath, { operation });
    }
  }
}

export async function assertDirectoryIfExists(dirPath: string): Promise<void> {
  try {
    if (!lstatSync(dirPath).isDirectory()) {
      throw new Error(`Expected a directory at writable path: ${dirPath}.`);
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
}

export async function runWithDirectoryRollback<T>(params: {
  directoryPaths: string[];
  action: () => Promise<T>;
}): Promise<T> {
  if (
    params.directoryPaths.some(
      (directoryPath) => !isAbsolute(directoryPath) || dirname(directoryPath) === directoryPath,
    )
  ) {
    throw new Error("Rollback directories must be absolute non-root paths.");
  }
  const backupRoot = await createTempDirectory("rulesync-rollback-");
  const snapshots: Array<{ directoryPath: string; backupPath: string; existed: boolean }> = [];
  let removeBackup = true;
  try {
    for (const [index, directoryPath] of params.directoryPaths.entries()) {
      const backupPath = join(backupRoot, String(index));
      let existed = false;
      try {
        const stats = lstatSync(directoryPath);
        if (!stats.isDirectory()) {
          throw new Error(`Expected a directory at rollback path: ${directoryPath}.`);
        }
        await cp(directoryPath, backupPath, { recursive: true });
        existed = true;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
      }
      snapshots.push({ directoryPath, backupPath, existed });
    }
    return await params.action();
  } catch (error) {
    try {
      for (const snapshot of snapshots) {
        await rm(snapshot.directoryPath, { recursive: true, force: true });
        if (snapshot.existed) {
          await cp(snapshot.backupPath, snapshot.directoryPath, { recursive: true });
        }
      }
    } catch (rollbackError) {
      removeBackup = false;
      // oxlint-disable-next-line preserve-caught-error -- AggregateError retains both failures.
      throw new AggregateError(
        [error, rollbackError],
        `Action and directory rollback both failed. Backup preserved at ${backupRoot}.`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    if (removeBackup) {
      await removeTempDirectory(backupRoot);
    }
  }
}

export async function ensureDir(dirPath: string): Promise<void> {
  await eventLoopTurnIfDue();
  try {
    statSync(dirPath);
    return;
  } catch {
    // Made below.
  }
  try {
    mkdirSync(dirPath, { recursive: true });
  } catch {
    // Its error names the last directory; that of `mkdir()` the one that failed.
    await mkdir(dirPath, { recursive: true });
  }
}

/**
 * Whether the part of `filePath` below `rootDir` holds a name containing a
 * backslash, on a platform whose separator is `/` (elsewhere a backslash is the
 * separator and no name can hold one).
 *
 * The project-wide nested scans (nested rule files, nested skills directories)
 * refuse such paths. A glob reports the name as it is on disk, but Rulesync
 * itself reads a backslash as a separator wherever it turns a path
 * into POSIX form (`toPosixPath`), so `b\\ack/AGENTS.md` would be imported as the
 * subproject `b/ack` and written back there by the next generate: content
 * scoped to a location it was never found at.
 */
export function relativePathHoldsBackslashName({
  rootDir,
  filePath,
}: {
  rootDir: string;
  filePath: string;
}): boolean {
  return sep === "/" && relative(rootDir, filePath).includes("\\");
}

/**
 * Drop paths that sit inside a directory the project's git ignore rules exclude.
 *
 * Deliberately tests the **directories** above each file rather than the file
 * itself. A project that ran `rulesync gitignore` has patterns for rulesync's
 * own outputs — `**\/AGENTS.md` among them — so a file-level test would exclude
 * every match and quietly disable the scan. What this is for is skipping
 * vendored and generated *trees*: content the project deliberately does not
 * track, which must not be copied into version-controlled rulesync sources.
 *
 * Ignore rules come from the `.gitignore` files at and below `rootDir`; a parent
 * repository's rules are not consulted, so running against a subdirectory of a
 * repository only sees that subdirectory's own rules. Otherwise a project kept
 * in a directory its parent repository ignores (a scratch checkout under an
 * ignored `tmp/`) would have every nested path dropped.
 *
 * `ownedDirPath` names a tool-owned directory (such as `.trae/rules`) whose
 * per-subdirectory copies are what the scan discovers. `rulesync gitignore`
 * ignores those directories themselves (`**\/.trae/rules/`), so the last
 * segment of the last such match and everything below it are not tested; its
 * parents (`<dir>/.trae`) still are, so a user's own ignore rule there holds.
 *
 * `suppressErrors` skips directories the `.gitignore` scan cannot read, as
 * `findFilesByGlobs` does; pass it when the paths came from such a walk. It
 * also skips a `.gitignore` file that cannot be read, which would then leave
 * that file's rules unapplied without a word, so each such file that could have
 * changed the outcome is named in a warning through `logger`.
 */
export function filterOutPathsInGitIgnoredDirectories({
  rootDir,
  filePaths,
  ownedDirPath,
  suppressErrors = false,
  logger,
}: {
  rootDir: string;
  filePaths: string[];
  ownedDirPath?: string;
  suppressErrors?: boolean;
  logger?: Logger;
}): string[] {
  if (filePaths.length === 0) {
    // Building the matcher scans the tree for `.gitignore` files, which is not
    // worth doing when there is nothing to filter.
    return filePaths;
  }

  const isIgnored = readGitignoreFiles({ rootDir, suppressErrors });
  const resolvedRoot = resolve(rootDir);
  const cache = new Map<string, boolean>();

  const isInIgnoredDirectory = (directory: string): boolean => {
    const cached = cache.get(directory);
    if (cached !== undefined) {
      return cached;
    }
    const parent = dirname(directory);
    // Stop at `rootDir`, and at the filesystem root for a path that never
    // reaches it — `dirname("/")` is `"/"`, so walking up would not terminate.
    const ignored =
      directory !== resolvedRoot &&
      parent !== directory &&
      // The trailing slash is what makes a `vendored/` rule match the directory.
      (isIgnored(`${toPosixPath(directory)}/`) || isInIgnoredDirectory(parent));
    cache.set(directory, ignored);
    return ignored;
  };

  const ownedPosix = ownedDirPath === undefined ? undefined : toPosixPath(ownedDirPath);
  const testedDirectory = (filePath: string): string => {
    const directory = dirname(resolve(filePath));
    if (ownedPosix === undefined) {
      return directory;
    }
    // Separators are one character on every platform, so an index into the
    // POSIX form is also an index into the native one.
    const index = `${toPosixPath(directory)}/`.lastIndexOf(`/${ownedPosix}/`);
    // Cut before the owned directory's last segment (`.../pkg/.trae`).
    return index === -1 ? directory : directory.slice(0, index + 1 + ownedPosix.lastIndexOf("/"));
  };

  if (suppressErrors) {
    warnAboutUnreadableGitignoreFiles({
      rootDir: resolvedRoot,
      directories: filePaths.map(testedDirectory),
      isIgnoredDirectory: isInIgnoredDirectory,
      logger,
    });
  }

  return filePaths.filter((filePath) => !isInIgnoredDirectory(testedDirectory(filePath)));
}

/**
 * Warn about each `.gitignore` the filter above would have read for these
 * paths but cannot: one in an ancestor of a tested directory, at or below
 * `rootDir`, that is searched (one that is not itself ignored, since neither
 * the search nor Git looks inside an ignored directory). A tested
 * directory's own `.gitignore` is left out: its rules cover what is below the
 * directory, never the directory itself, so they cannot change whether it is
 * ignored. Anything else, a missing file included, is skipped quietly without
 * `suppressErrors` too. Warned once per file, since a run
 * filters once per tool target.
 */
function warnAboutUnreadableGitignoreFiles({
  rootDir,
  directories,
  isIgnoredDirectory,
  logger,
}: {
  rootDir: string;
  directories: string[];
  isIgnoredDirectory: (directory: string) => boolean;
  logger: Logger | undefined;
}): void {
  const checked = new Set<string>();
  for (const tested of directories) {
    const fromRoot = relative(rootDir, tested);
    if (
      fromRoot === "" ||
      fromRoot === ".." ||
      fromRoot.startsWith(`..${sep}`) ||
      isAbsolute(fromRoot)
    ) {
      continue;
    }
    // Walking up from below `rootDir` reaches it, so the loop ends there at
    // the latest; it stops earlier at a directory an earlier path covered.
    for (let directory = dirname(tested); !checked.has(directory); directory = dirname(directory)) {
      checked.add(directory);
      if (!isIgnoredDirectory(directory)) {
        const gitignorePath = join(directory, ".gitignore");
        const error = probeReadable(gitignorePath);
        if (error !== undefined && !isFileNotFoundError(error) && !isNotADirectoryError(error)) {
          warnOnceWithFallback(
            logger,
            `Could not read ${quoteForLog(toPosixPath(relative(rootDir, gitignorePath)))}, so its ignore rules were not applied to the paths below it: ${stripControlCharacters(formatError(error))}`,
          );
        }
      }
      if (directory === rootDir) {
        break;
      }
    }
  }
}

/**
 * Open `filePath` for reading and close it again, returning the error if that
 * fails. A real open rather than `accessSync(R_OK)`, which does not consult
 * ACLs on Windows. `O_NONBLOCK` (where the platform has it) keeps a FIFO
 * from blocking the open.
 */
function probeReadable(filePath: string): unknown {
  try {
    closeSync(openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)));
    return undefined;
  } catch (error) {
    return error;
  }
}

/**
 * Converts OS-native path separators to POSIX forward slashes.
 * Use this instead of `path.posix.join` when input segments may already
 * contain backslashes (e.g., on Windows), because `path.posix.join` does
 * not normalize backslashes.
 */
export function toPosixPath(p: string): string {
  return p.replace(/\\/g, "/");
}

/**
 * Normalizes a directory path to POSIX form: forward slashes, `.`/`..`
 * segments resolved, and no trailing slash. The root comes back as `.`
 * (or `""`), which `isRootDirPath` recognizes.
 */
export function normalizePosixDirPath(p: string): string {
  return posix.normalize(toPosixPath(p)).replace(/\/+$/, "");
}

/**
 * Whether a path produced by `normalizePosixDirPath` points at the root.
 */
export function isRootDirPath(normalizedPath: string): boolean {
  return normalizedPath === "" || normalizedPath === ".";
}

export function checkPathTraversal({
  relativePath,
  intendedRootDir,
}: {
  relativePath: string;
  intendedRootDir: string;
}): void {
  // Check for .. segments in the path (even if they don't escape the directory)
  const segments = relativePath.split(/[/\\]/);
  if (segments.includes("..")) {
    throw new Error(`Path traversal detected: ${quoteForLog(relativePath)}`);
  }

  const resolved = resolve(intendedRootDir, relativePath);
  const rel = relative(intendedRootDir, resolved);
  if (rel.startsWith("..") || resolve(resolved) !== resolved) {
    throw new Error(`Path traversal detected: ${quoteForLog(relativePath)}`);
  }
}

/**
 * Resolves a path relative to a base directory, handling both absolute and relative paths
 * Includes protection against path traversal attacks
 */
export function resolvePath(relativePath: string, outputRoot?: string): string {
  if (!outputRoot) return relativePath;

  checkPathTraversal({ relativePath, intendedRootDir: outputRoot });

  return resolve(outputRoot, relativePath);
}

/**
 * Checks if a directory exists and is actually a directory
 */
export async function directoryExists(dirPath: string): Promise<boolean> {
  await eventLoopTurnIfDue();
  if (await isReadRefused(dirPath)) {
    return false;
  }
  try {
    const stats = statSync(dirPath);
    return stats.isDirectory();
  } catch {
    return false;
  }
}

/** The size up to which a file is read or written in one synchronous call. */
const MAX_SYNC_BYTES = 1024 * 1024;

/**
 * Whether reading or writing what is at the path could hold up the process: a
 * large file, or something else than a file. A FIFO blocks until its other end
 * is opened, which may never happen. A file without a size may be one of
 * `/proc`, and some of those have no end that is ever reached; the asynchronous
 * read gives up at 2 GiB, `readFileSync()` when the memory is used up.
 */
function mayTakeLong(filepath: string): boolean {
  try {
    const stats = statSync(filepath, { throwIfNoEntry: false });
    return (
      stats !== undefined && (!stats.isFile() || stats.size === 0 || stats.size > MAX_SYNC_BYTES)
    );
  } catch {
    return true;
  }
}

export async function readFileContent(filepath: string): Promise<string> {
  // Under `--dry-run`/`--check`, what an earlier write of the run would have
  // left (see `preview-write-overlay.ts`), so every reader decides the way it
  // would after the real write.
  const previewed = getPreviewWrite(filepath);
  if (previewed === null) {
    throw Object.assign(
      new Error(`ENOENT: no such file (removed by this preview), '${filepath}'`),
      {
        code: "ENOENT",
      },
    );
  }
  if (previewed !== undefined) return previewed;
  // Before the check, so that nothing else runs between it and the read.
  await eventLoopTurnIfDue();
  await assertReadNotRefused(filepath);
  try {
    const content = mayTakeLong(filepath)
      ? await readFile(filepath, "utf-8")
      : readFileSync(filepath, "utf-8");
    recordRead({ filePath: filepath, isBlank: content.trim() === "", content });
    return content;
  } catch (error) {
    if (!isFileNotFoundError(error)) recordRead({ filePath: filepath, isBlank: false });
    throw error;
  }
}

/**
 * Refuse, before anything is read, a path that a read confinement (see
 * `read-confinement.ts`) keeps out. The error reads as a missing file, which
 * is what the path is for the loader asking: {@link fileExists} answers
 * `false` for it too, so a read that tolerates a missing file goes on without
 * it.
 */
async function assertReadNotRefused(filepath: string): Promise<void> {
  if (hasReadConfinement() && (await isReadRefused(filepath))) {
    throw Object.assign(
      new Error(
        `ENOENT: not read, it resolves outside the directory being read through a symbolic link, '${filepath}'`,
      ),
      { code: "ENOENT" },
    );
  }
}

/**
 * Run `read`, answering `null` when the file does not exist. The read is
 * tried first and `fileExists` is consulted only when it fails, so the
 * common case costs one syscall instead of a `stat` plus a read, while the
 * outcome stays what checking first gave: `null` whenever `stat` fails, and
 * the read's own error when the path exists but cannot be read.
 */
async function readOrNullIfMissing<T>({
  filepath,
  read,
}: {
  filepath: string;
  read: (filepath: string) => Promise<T>;
}): Promise<T | null> {
  try {
    return await read(filepath);
  } catch (error) {
    if (!(await fileExists(filepath))) {
      return null;
    }
    throw error;
  }
}

/**
 * Read file content if it exists, otherwise return null.
 */
export async function readFileContentOrNull(filepath: string): Promise<string | null> {
  return readOrNullIfMissing({ filepath, read: readFileContent });
}

export async function readFileBuffer(filepath: string): Promise<Buffer> {
  await eventLoopTurnIfDue();
  await assertReadNotRefused(filepath);
  return mayTakeLong(filepath) ? readFile(filepath) : readFileSync(filepath);
}

/**
 * Read file as a buffer if it exists, otherwise return null.
 */
export async function readFileBufferOrNull(filepath: string): Promise<Buffer | null> {
  return readOrNullIfMissing({ filepath, read: readFileBuffer });
}

/**
 * Normalizes text to LF line endings and adds exactly one trailing newline.
 * Removes any existing trailing whitespace and appends a single newline.
 */
export function addTrailingNewline(content: string): string {
  if (!content) {
    return "\n";
  }

  return content.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trimEnd() + "\n";
}

export async function writeFileContent(filepath: string, content: string): Promise<void> {
  await ensureDir(dirname(filepath));
  if (content.length > MAX_SYNC_BYTES || mayTakeLong(filepath)) {
    await writeFile(filepath, content, "utf-8");
  } else {
    writeFileSync(filepath, content, "utf-8");
  }
}

/**
 * Atomically replace `filepath` via a sibling temp file, `fsync`, and `rename`,
 * so concurrent readers never see a truncated file. Existing symlinks (including
 * dangling ones) atomically write to their resolved destination while leaving
 * the symlink intact, and existing POSIX mode bits are preserved via `fh.chmod`.
 *
 * The replaced file keeps its owner and group, which a rename alone would hand
 * to the user running the process (`sudo`). A file root creates goes to the
 * owner of its directory. Where the owner cannot be kept, a warning says so, and
 * a group that cannot be kept takes its permissions with it. A hard link to the
 * old file keeps the old content.
 *
 * Whoever owns the directory can swap it for a link to another one while root
 * writes. A swap found right after the temp file was opened stops the write;
 * one that happens after that, or is undone by then, is not noticed. Node.js
 * has no call that opens a file relative to an open directory.
 *
 * With `options.removeStaleTempFiles`, the temp files that killed runs left
 * beside the file are removed first. Pass it only when nothing else can be
 * writing the file through this function, which a lock makes sure of.
 *
 * When `options.beforeRename` is provided, it runs right after closing the
 * flushed temp file and right before `rename` (for example to verify that an
 * external advisory lock helper is still alive); if it throws, the temp file is
 * removed and `filepath` is left untouched.
 */
export async function writeFileContentAtomic(
  filepath: string,
  content: string,
  options?: {
    beforeRename?: () => void;
    removeStaleTempFiles?: boolean;
    /** The mode of a file that does not exist yet; without it, the umask decides. */
    newFileMode?: number;
    logger?: Logger;
  },
): Promise<void> {
  const targetPath = await resolveAtomicTarget(filepath);
  const dir = dirname(targetPath);
  await ensureDir(dir);
  // Before the file's owner is read, so that a swap in between is noticed below.
  const directory = await stat(dir, { bigint: true });
  const existing = await statReplacedFile(targetPath);
  const existingMode = existing && existing.mode & 0o777;
  const owner =
    existing ??
    (process.getuid?.() === 0
      ? { uid: Number(directory.uid), gid: Number(directory.gid) }
      : undefined);
  const tmpPrefix = `.${basename(targetPath)}.rulesync-`;
  if (options?.removeStaleTempFiles === true) {
    await removeStaleTempFiles({ dir, prefix: tmpPrefix });
  }
  const tmpPath = join(dir, `${tmpPrefix}${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  let created = false;
  try {
    const fh = await open(
      tmpPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      // The group's and others' permissions wait until the file has its group.
      existingMode === undefined ? (options?.newFileMode ?? 0o666) : existingMode & 0o700,
    );
    created = true;
    try {
      if (!isSameInode(directory, await stat(dir, { bigint: true }))) {
        throw new Error(`Refusing to write ${targetPath}: its directory was just replaced.`);
      }
      await fh.writeFile(content, "utf-8");
      const keepsGroup =
        owner === undefined ||
        (await keepOwner({ fh, owner, filePath: targetPath, logger: options?.logger }));
      if (existingMode !== undefined) {
        await fh.chmod(keepsGroup ? existingMode : existingMode & ~0o070);
      }
      await fh.sync();
    } finally {
      await fh.close();
    }
    options?.beforeRename?.();
    await rename(tmpPath, targetPath);
  } catch (error) {
    if (created) await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

/** The file an atomic write to `filepath` replaces: the one behind a link, if it is one. */
async function resolveAtomicTarget(filepath: string): Promise<string> {
  if (!(await isSymlink(filepath))) return filepath;
  const landing = await writeLandingPath(filepath);
  if (landing === null) {
    throw new Error(`Refusing to write through a symbolic link cycle: ${filepath}.`);
  }
  return landing;
}

/** The mode and owner to keep: `undefined` when the file does not exist, and on Windows. */
async function statReplacedFile(path: string): Promise<Stats | undefined> {
  try {
    const stats = await lstat(path);
    return process.platform === "win32" ? undefined : stats;
  } catch (error) {
    if (!isFileNotFoundError(error)) throw error;
    return undefined;
  }
}

type FileOwner = { uid: number; gid: number };

/** Whether two results of `stat(..., { bigint: true })` are about one file or directory. */
export function isSameInode(
  a: Pick<BigIntStats, "dev" | "ino">,
  b: Pick<BigIntStats, "dev" | "ino">,
): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * Give the new file behind `fh` the owner and group of the one it replaces, or
 * at least the group, and warn about what it lost. Returns whether it has the
 * group.
 */
async function keepOwner({
  fh,
  owner,
  filePath,
  logger,
}: {
  fh: FileHandle;
  owner: FileOwner;
  filePath: string;
  logger: Logger | undefined;
}): Promise<boolean> {
  const { uid, gid } = await fh.stat();
  if (uid === owner.uid && gid === owner.gid) return true;
  try {
    await fh.chown(owner.uid, owner.gid);
    return true;
  } catch (error) {
    const keepsGroup =
      gid === owner.gid ||
      (await fh.chown(uid, owner.gid).then(
        () => true,
        () => false,
      ));
    warnOnceWithFallback(
      logger,
      `${quoteForLog(filePath)} changes its owner from ${owner.uid}:${owner.gid} to ` +
        `${uid}:${keepsGroup ? owner.gid : gid} with this write, because the old one could not be ` +
        `kept: ${formatError(error)}`,
    );
    return keepsGroup;
  }
}

/** Remove the temp files `writeFileContentAtomic` calls that were killed left in `dir`. */
async function removeStaleTempFiles({
  dir,
  prefix,
}: {
  dir: string;
  prefix: string;
}): Promise<void> {
  // Best effort all the way: a file that stays is clutter, not a reason to fail
  // the write.
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (
      entry.isFile() &&
      entry.name.startsWith(prefix) &&
      /^\d+-[0-9a-f]{12}\.tmp$/.test(entry.name.slice(prefix.length))
    ) {
      await rm(join(dir, entry.name), { force: true }).catch(() => {});
    }
  }
}

/**
 * Write a file that does not exist yet; fails with `EEXIST` when it does, also
 * when it appeared a moment ago, so nothing is ever overwritten. A write that
 * fails halfway leaves no file behind.
 */
export async function createFileContent({
  filePath,
  content,
  mode,
}: {
  filePath: string;
  content: string;
  mode: number;
}): Promise<void> {
  await ensureDir(dirname(filePath));
  const file = await open(filePath, "wx", mode);
  try {
    await file.writeFile(content, "utf-8");
  } catch (error) {
    await rm(filePath, { force: true }).catch(() => {});
    throw error;
  } finally {
    await file.close();
  }
}

/**
 * Apply a POSIX mode to an existing file. Windows has no executable bit and
 * `chmod` there only toggles the read-only flag, so the call is skipped rather
 * than writing a mode the platform cannot honor.
 *
 * The mode goes through a handle opened with `O_NOFOLLOW`, so a symbolic link
 * standing where the file should be is left alone rather than having the mode
 * land on whatever it points at -- possibly outside the output tree -- and the
 * file whose mode changes is the very one that was opened, with no path to
 * swap between the check and the `chmod`. The write side refuses to read
 * through links; the mode side refuses to write through them. A link is
 * skipped silently, like Windows; a file that does not exist still throws.
 */
export async function applyFileMode(filepath: string, mode: number): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  const fileHandle = await openNotFollowingLinks(filepath);
  if (fileHandle === undefined) {
    return;
  }
  try {
    await fileHandle.chmod(mode);
  } finally {
    await fileHandle.close();
  }
}

/**
 * Restore an executable bit that went missing (interrupted run, a copy that
 * dropped the mode). A file whose mode is merely stricter than `mode` — the
 * user chose 0700 over 0755 — is left alone, and so is a symbolic link or a
 * file that cannot be opened: this repairs, it never creates.
 */
export async function restoreMissingExecutableBit(filepath: string, mode: number): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  let fileHandle: FileHandle | undefined;
  try {
    fileHandle = await openNotFollowingLinks(filepath);
  } catch {
    return;
  }
  if (fileHandle === undefined) {
    return;
  }
  try {
    const current = await fileHandle.stat();
    if ((current.mode & 0o111) !== 0) {
      return;
    }
    await fileHandle.chmod(mode);
  } finally {
    await fileHandle.close();
  }
}

/**
 * Open a file for its mode without following a symbolic link at the path.
 * Returns `undefined` when the path is a link (`O_NOFOLLOW` fails with
 * `ELOOP`, or `EMLINK` on some BSDs); any other failure is the caller's.
 */
async function openNotFollowingLinks(filepath: string): Promise<FileHandle | undefined> {
  try {
    return await open(filepath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "EMLINK") {
      return undefined;
    }
    throw error;
  }
}

export async function writeFileBuffer(filepath: string, buffer: Buffer): Promise<void> {
  await ensureDir(dirname(filepath));
  await writeFile(filepath, buffer);
}

/**
 * Whether an error means the path simply does not exist.
 *
 * Loading a `.rulesync/` source treats an absent file as "this feature has no
 * source here", which is ordinary; every other failure means the file is there
 * but could not be read or parsed. The `cause` chain is followed so a wrapped
 * error is still recognized.
 */
function someErrorInChain(error: unknown, predicate: (candidate: Error) => boolean): boolean {
  // A `cause` may point back at an error already visited (nothing forbids a
  // cycle), so walking the chain has to keep track of where it has been.
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current instanceof Error && !seen.has(current)) {
    if (predicate(current)) {
      return true;
    }
    seen.add(current);
    current = current.cause;
  }
  return false;
}

export function isFileNotFoundError(error: unknown): boolean {
  return someErrorInChain(error, (candidate) => "code" in candidate && candidate.code === "ENOENT");
}

/** Whether the failure is a permission problem: `EACCES` or `EPERM`. */
export function isPermissionError(error: unknown): boolean {
  return someErrorInChain(
    error,
    (candidate) =>
      "code" in candidate && (candidate.code === "EACCES" || candidate.code === "EPERM"),
  );
}

/**
 * `errno` codes are the whole alphabet-soup family, so they are recognized by
 * shape rather than enumerated: any new one a future Node release surfaces has
 * to be treated as an I/O failure too.
 */
const ERRNO_CODE_PATTERN = /^E[A-Z0-9]+$/;

/**
 * Whether the failure came from the filesystem rather than from making sense of
 * what was read.
 *
 * A loader that deliberately skips a file it cannot parse still has to stop for
 * one it could not read at all. "This Markdown is not a subagent" is a decision
 * about that one file; "this entry is there and unreadable" says nothing about
 * what the source holds, so skipping it lets `--delete` remove output the run
 * was never able to regenerate.
 */
export function isFileSystemError(error: unknown): boolean {
  return someErrorInChain(
    error,
    (candidate) =>
      "code" in candidate &&
      typeof candidate.code === "string" &&
      ERRNO_CODE_PATTERN.test(candidate.code),
  );
}

/**
 * `stat` the path, separating plain absence from every other outcome.
 *
 * Answers `undefined` only when nothing is there at all. {@link fileExists} and
 * {@link directoryExists} answer `false` for every `stat` failure, so a path
 * that is present but cannot be examined — a symlink loop, a directory the
 * process may not traverse — is indistinguishable from one that was never
 * there. When absence is what decides whether a failure is reported, that
 * difference matters: mistaking an unreadable source for a missing one silently
 * drops the rules it was supposed to contain.
 */
async function statStrict(path: string): Promise<Stats | undefined> {
  await eventLoopTurnIfDue();
  if (await isReadRefused(path)) {
    return undefined;
  }
  try {
    return statSync(path);
  } catch (error) {
    if (!isFileNotFoundError(error)) {
      throw error;
    }

    // `stat` follows symlinks, so a link whose target is gone reports ENOENT
    // even though the entry itself is right there. Answering "absent" for it
    // would silently drop a source that the docs actively encourage pointing
    // at a shared tree by symlink — exactly the case where the target can go
    // missing. `lstat` looks at the link itself and settles which it is.
    try {
      lstatSync(path);
    } catch {
      return undefined;
    }

    throw new Error(`${path} is a symbolic link whose target does not exist.`, {
      cause: error,
    });
  }
}

/**
 * Whether something is at the path but cannot be resolved.
 *
 * `stat` follows symlinks, so a link into a tree that has been moved away
 * answers `false` from both {@link fileExists} and {@link directoryExists} —
 * the same answer as a path that was never configured. `lstat` looks at the
 * entry itself, which is what separates "there is nothing here" from "there is
 * something here that leads nowhere".
 */
export async function isPresentButUnresolvable(path: string): Promise<boolean> {
  try {
    statSync(path);
    return false;
  } catch {
    try {
      lstatSync(path);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Whether there is certainly nothing at the path.
 *
 * A broken symbolic link is something, so the entry itself is looked at. A
 * path that cannot be examined (`EACCES`, say) is not reported as absent, so a
 * caller about to delete it still tries, and reports the failure.
 */
export async function isPathAbsent(path: string): Promise<boolean> {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return isFileNotFoundError(error) || isNotDirectoryError(error);
  }
}

/**
 * Whether the path exists, treating any failure other than "it does not exist"
 * as an error rather than as absence.
 */
export async function fileExistsStrict(filepath: string): Promise<boolean> {
  return (await statStrict(filepath)) !== undefined;
}

/**
 * Whether the directory exists, treating anything other than plain absence as
 * an error — the {@link fileExistsStrict} contract, for a directory.
 *
 * A source-tree directory that is a symbolic link into a shared tree is a
 * documented layout, and a checkout where that tree is missing answers `false`
 * from {@link directoryExists}. The feature then loads no sources at all, which
 * reads as "there is nothing here" and lets `--delete` sweep away the configs
 * the run could not regenerate. A path occupied by something that is not a
 * directory is reported for the same reason: it is a misconfiguration, not an
 * empty source tree.
 */
export async function directoryExistsStrict(dirPath: string): Promise<boolean> {
  const stats = await statStrict(dirPath);

  if (stats === undefined) {
    return false;
  }

  if (!stats.isDirectory()) {
    throw new Error(`${dirPath} exists but is not a directory.`);
  }

  return true;
}

export async function fileExists(filepath: string): Promise<boolean> {
  const previewed = getPreviewWrite(filepath);
  if (previewed !== undefined) return previewed !== null;
  await eventLoopTurnIfDue();
  if (await isReadRefused(filepath)) {
    return false;
  }
  try {
    statSync(filepath);
    return true;
  } catch {
    return false;
  }
}

/**
 * The size of a file and whether it carries any execute bit, read with a single
 * `stat`. Windows reports no execute bits, so a file there is never seen as
 * executable.
 */
export async function getFileSizeAndExecutableBit(
  filepath: string,
): Promise<{ size: number; executable: boolean }> {
  try {
    const stats = statSync(filepath);
    return { size: stats.size, executable: (stats.mode & 0o111) !== 0 };
  } catch (error) {
    throw new Error(`Failed to stat "${filepath}": ${formatError(error)}`, {
      cause: error,
    });
  }
}

/**
 * Names a file the way the rest of the run does: relative to the working
 * directory when it lives under it (so `AGENTS.md`, or
 * `packages/app/AGENTS.md` for a second output root), absolute otherwise.
 */
export function displayPath({ filePath }: { filePath: string }): string {
  const rel = relative(process.cwd(), filePath);
  // `relative` hands back an absolute path across Windows drives, and a
  // sibling literally named `..x` must not read as "outside".
  const outside = rel === "" || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`);
  return outside ? filePath : toPosixPath(rel);
}

export async function isSymlink(filepath: string): Promise<boolean> {
  try {
    const stats = lstatSync(filepath);
    return stats.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Whether `existingPath`, which is on disk, and `otherPath` — a spelling of
 * the same name that differs only in case — are one file: a case-insensitive
 * file system resolves both to it, a case-sensitive one keeps them apart.
 * `true` when `otherPath` resolves to the same device and inode, `false` when
 * it resolves to another file or to nothing, and `undefined` when that cannot
 * be told (a stat that fails otherwise, or a file system without inode
 * numbers). Links are not followed.
 */
export async function isSameFileOnDisk({
  existingPath,
  otherPath,
}: {
  existingPath: string;
  otherPath: string;
}): Promise<boolean | undefined> {
  const existing = await lstat(existingPath, { bigint: true }).catch(() => undefined);
  if (existing === undefined || existing.ino === 0n) {
    return undefined;
  }
  // `null` for a spelling that resolves to nothing: a separate name, then.
  const other = await lstat(otherPath, { bigint: true }).then(
    (stats) => stats,
    (error: unknown) => (isFileNotFoundError(error) ? null : undefined),
  );
  if (other === undefined) {
    return undefined;
  }
  return other !== null && other.dev === existing.dev && other.ino === existing.ino;
}

/**
 * Every entry name directly under `dir`, of whatever kind, in the order the
 * filesystem reports them.
 *
 * Named for what it returns, because {@link listFileNames} sits beside it and
 * answers a narrower question: this one reports directories and links as well
 * as files, and reads an unreadable directory as an empty one instead of
 * failing. Picking this where the other was meant brings both of those back.
 */
export async function listDirectoryEntryNames(dir: string): Promise<string[]> {
  if (await isReadRefused(dir)) {
    return [];
  }
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  if (!hasReadConfinement()) {
    return names;
  }
  const refused = await mapWithConcurrency({
    items: names,
    limit: ENTRY_CLASSIFY_CONCURRENCY,
    mapper: async (name) => await isReadRefused(join(dir, name)),
  });
  return names.filter((_name, index) => !refused[index]);
}

/** How many dot-prefixed segments a path has, used to prefer a named alias over a hidden one. */
function countHiddenSegments(filePath: string): number {
  return splitPathSegments(filePath).filter(isHiddenPathSegment).length;
}

/**
 * A path the running platform produced, written posix-separated.
 *
 * Not {@link toPosixPath}, which rewrites every backslash whatever it means. That
 * is right for a path a caller spelled, which may be spelled either way; it is
 * wrong for one the platform handed back. On a posix platform a backslash is an
 * ordinary character in a name, so rewriting it folds `a\b` onto `a/b` -- two
 * different directories, and wherever the result is used as a file's identity the
 * second one to be seen is taken for a repeat of the first and dropped. On
 * Windows no name can hold a backslash, so the rewrite there is lossless.
 */
function nativePathToPosix(filePath: string): string {
  return sep === "\\" ? filePath.replaceAll("\\", "/") : filePath;
}

/**
 * The real file a path denotes, posix-separated so it compares against other resolved
 * paths. Two paths share an identity when they resolve to the very same file --
 * a link beside its target, a link into a shared tree, or a cycle that walks back into an
 * ancestor and yields the same file forty levels down.
 */
async function realFileIdentity(filePath: string): Promise<string> {
  await eventLoopTurnIfDue();
  try {
    return nativePathToPosix(realpathSync.native(filePath));
  } catch {
    // realpath can fail on a broken link or a race; fall back to the literal path so the
    // entry still counts (and is still deduplicated against identical literals).
    return nativePathToPosix(filePath);
  }
}

/**
 * Where the file `targetPath` really denotes sits relative to the one `rootPath`
 * does, with every link on both sides resolved. Posix-separated, because the
 * resolved paths it is built from are; a caller that splits it must split on `/`
 * alone, which is also the only separator a real name can never contain.
 *
 * Both sides fall back to their literal path when they cannot be resolved, so an
 * unresolvable path reads as an escape rather than as a contained one.
 */
export async function resolvedRelativePath({
  rootPath,
  targetPath,
}: {
  rootPath: string;
  targetPath: string;
}): Promise<string> {
  const [realRootPath, realTargetPath] = await Promise.all([
    realFileIdentity(rootPath),
    realFileIdentity(targetPath),
  ]);
  // Both sides are posix-separated by `realFileIdentity`, so the comparison has to be
  // too -- the native `relative` would read a posix path as one segment on Windows.
  return posix.relative(realRootPath, realTargetPath);
}

/**
 * Whether a posix relative path -- one {@link resolvedRelativePath} returned, or any
 * built the same way -- leads out of the root it was taken against.
 *
 * Exported so a caller that already holds the relative path can ask this of the very
 * path it goes on to read, instead of resolving both sides a second time and judging
 * a result it then has to trust is the same one.
 */
export function posixRelativePathEscapesRoot(relativePath: string): boolean {
  return relativePath === ".." || relativePath.startsWith("../") || posix.isAbsolute(relativePath);
}

/**
 * Whether the file `targetPath` really denotes sits outside `rootPath`. Unlike
 * `pathEscapesRoot`, which reads a path as it is spelled, this resolves every link
 * on both sides first, so a name that sits inside the root but is a link pointing
 * out of it is reported as the escape it is. Both sides fall back to their literal
 * path when they cannot be resolved, which reports an escape rather than hiding one.
 */
export async function resolvedPathEscapesRoot({
  rootPath,
  targetPath,
}: {
  rootPath: string;
  targetPath: string;
}): Promise<boolean> {
  return posixRelativePathEscapesRoot(await resolvedRelativePath({ rootPath, targetPath }));
}

/**
 * How many links {@link writeLandingPath} follows before it treats the chain as
 * a cycle it cannot write through. Linux itself gives up after 40.
 */
const MAX_LINK_HOPS = 40;

/**
 * Whether `error` is the ENOTDIR a lookup through a file raises. On the way to
 * a write it means the same as a missing entry: nothing at or below the path
 * exists, so nothing there can be a link.
 */
function isNotADirectoryError(error: unknown): boolean {
  return someErrorInChain(
    error,
    (candidate) => "code" in candidate && candidate.code === "ENOTDIR",
  );
}

/**
 * Where a write to `targetPath` lands once the OS has followed every link on
 * the way there, or `null` when the links form a cycle no write can get
 * through. The target itself usually does not exist yet, so the walk goes
 * segment by segment from the filesystem root: an existing segment that is a
 * link is replaced by what it resolves to, and a dangling link — one whose
 * target does not exist yet, which is exactly the shape of a link planted at
 * `AGENTS.md` pointing at a `~/.zshenv` that is still to be created — has its
 * target spliced into the walk in its place, so the segments of that target
 * are looked up one by one too. Once a segment is missing, nothing below it
 * exists, and the rest of the path is where the write's `mkdir -p` will put it.
 *
 * Walking segment by segment is what keeps a `..` honest. A link target is a
 * path the OS resolves left to right, so in `sub/../victim` the `..` climbs out
 * of wherever `sub` leads, not out of the directory `sub` is spelled in; a
 * lexical `resolve` folds `sub/..` away before `sub` is ever looked at, which
 * is how a link chain could be spelled to pass the check and still land
 * outside the root.
 */
export async function writeLandingPath(targetPath: string): Promise<string | null> {
  await eventLoopTurnIfDue();
  return writeLandingPathSync(targetPath);
}

function writeLandingPathSync(targetPath: string): string | null {
  const absolutePath = isAbsolute(targetPath) ? targetPath : resolve(targetPath);
  const knownNonLinks = getKnownNonLinkPaths();
  // A known path was reached with every link on the way resolved, so a write to
  // it lands right there, and the walk to an entry in it can start from it.
  if (knownNonLinks?.has(absolutePath)) {
    return absolutePath;
  }
  const parentPath = dirname(absolutePath);
  const start = knownNonLinks?.has(parentPath)
    ? { root: parentPath, segments: splitPathSegments(basename(absolutePath)) }
    : splitAbsolutePath(absolutePath);
  return followToLanding({ start, knownNonLinks });
}

/** The walk {@link writeLandingPath} describes, from `start.root`, which has no link in it. */
function followToLanding({
  start,
  knownNonLinks,
}: {
  start: { root: string; segments: string[] };
  knownNonLinks: Set<string> | undefined;
}): string | null {
  let current = start.root;
  let pending = start.segments;
  // Once a segment is missing, nothing below it can be a link.
  let exists = true;
  let linkHops = 0;
  while (pending.length > 0) {
    const segment = pending.shift();
    if (segment === undefined || segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      // `current` is fully resolved up to here, so its parent is the real one.
      current = dirname(current);
      continue;
    }
    current = join(current, segment);
    if (!exists || knownNonLinks?.has(current)) {
      continue;
    }
    let stats: Stats;
    try {
      stats = lstatSync(current);
    } catch (error) {
      if (!isFileNotFoundError(error) && !isNotADirectoryError(error)) {
        throw error;
      }
      exists = false;
      continue;
    }
    if (!stats.isSymbolicLink()) {
      knownNonLinks?.add(current);
      continue;
    }
    linkHops += 1;
    if (linkHops > MAX_LINK_HOPS) {
      return null;
    }
    try {
      // A link that resolves is replaced by what it resolves to.
      current = realpathSync.native(current);
      continue;
    } catch {
      // Dangling, or a cycle `realpath` gave up on: walk its target by hand.
    }
    const linkTarget = readlinkSync(current);
    if (isAbsolute(linkTarget)) {
      const target = splitAbsolutePath(linkTarget);
      current = target.root;
      pending = [...target.segments, ...pending];
    } else {
      current = dirname(current);
      pending = [...splitPathSegments(linkTarget), ...pending];
    }
  }
  return current;
}

/**
 * Split an absolute path into its root and its raw segments, without folding a
 * `..` away: {@link writeLandingPath} has to see every `..` where it is spelled.
 */
function splitAbsolutePath(absolutePath: string): { root: string; segments: string[] } {
  const root = parse(absolutePath).root;
  return { root, segments: splitPathSegments(absolutePath.slice(root.length)) };
}

/**
 * Whether writing `targetPath` would land outside `rootPath` once every link on
 * the way there is resolved. Both sides are taken to where a write to them
 * would land (see {@link writeLandingPath}), so a root that does not fully
 * exist yet is judged the same way as the target below it.
 *
 * A link that stays inside the root passes. That is what sets this apart from
 * the stricter {@link assertWritablePathInsideRoot} the sweep paths use: a
 * dotfiles checkout linked from inside the home directory is a common shape for
 * a global write target, and refusing it would refuse `--global` outright.
 *
 * A link chain that cycles is reported as an escape: the write could not get
 * through it, and refusing it is the answer that never writes somewhere
 * unexpected.
 */
export async function writablePathEscapesRoot({
  rootPath,
  targetPath,
}: {
  rootPath: string;
  targetPath: string;
}): Promise<boolean> {
  const relativeLanding = await relativeWriteLanding({ rootPath, targetPath });
  return relativeLanding === null || pathEscapesRoot(relativeLanding);
}

/**
 * Where a write to `targetPath` lands relative to where a write to `rootPath`
 * lands, both taken through {@link writeLandingPath}: `""` when the two land on
 * the same directory, and `null` when either side's links form a cycle. Errors
 * other than a missing entry (an `EACCES` on the way, say) propagate, so each
 * caller decides what an unreadable path means for it.
 */
export async function relativeWriteLanding({
  rootPath,
  targetPath,
}: {
  rootPath: string;
  targetPath: string;
}): Promise<string | null> {
  await eventLoopTurnIfDue();
  const rootLanding = writeLandingPathSync(rootPath);
  const targetLanding = writeLandingPathSync(targetPath);
  if (rootLanding === null || targetLanding === null) {
    return null;
  }
  // Both are resolved already, so what follows the root is the relative path.
  const rootPrefix = rootLanding.endsWith(sep) ? rootLanding : `${rootLanding}${sep}`;
  return targetLanding.startsWith(rootPrefix)
    ? targetLanding.slice(rootPrefix.length)
    : relative(rootLanding, targetLanding);
}

/**
 * The first symbolic link on the way from `rootPath` down to `targetPath`, or
 * `null` when no existing entry below the root is a link. Only the segments
 * below the root are looked at, so a root that is itself a link (macOS
 * `/tmp -> /private/tmp`, a linked home directory) does not count; nor does a
 * target that is not spelled below the root. Once a segment is missing,
 * nothing below it exists, so the walk stops there.
 */
export async function firstLinkBelowRoot({
  rootPath,
  targetPath,
}: {
  rootPath: string;
  targetPath: string;
}): Promise<string | null> {
  const relativeTarget = relative(resolve(rootPath), resolve(targetPath));
  if (relativeTarget === "" || pathEscapesRoot(relativeTarget)) {
    return null;
  }
  let current = resolve(rootPath);
  for (const segment of splitPathSegments(relativeTarget)) {
    if (segment === "") {
      continue;
    }
    current = join(current, segment);
    let stats: Stats;
    try {
      stats = lstatSync(current);
    } catch (error) {
      if (isFileNotFoundError(error) || isNotADirectoryError(error)) {
        return null;
      }
      throw error;
    }
    if (stats.isSymbolicLink()) {
      return current;
    }
  }
  return null;
}

/**
 * Directory names that hold version-control metadata. Bytes landing in one of
 * them change how the VCS behaves rather than what it tracks: `.git/config`
 * can set `core.fsmonitor`, `.git/hooks/*` run on the next commit.
 */
const VCS_METADATA_DIR_NAMES: ReadonlySet<string> = new Set([".git", ".hg", ".svn", ".jj"]);

function hasVcsMetadataSegment(path: string): boolean {
  // Folded the way case-insensitive and Windows filesystems fold names, so
  // `.GIT`, `.git.`, `.git ` and `.git::$DATA` all count as `.git`, and so
  // does a Windows short name such as `GIT~1`, which a dangling link keeps as
  // spelled.
  return splitPathSegments(path).some((segment) => {
    const folded = segment
      .replace(/:.*$/, "")
      .replace(/[. ]+$/, "")
      .toLowerCase();
    return VCS_METADATA_DIR_NAMES.has(folded) || /^(git|hg|svn|jj)~\d+$/.test(folded);
  });
}

/**
 * Whether a link on the way to `targetPath` carries it into version-control
 * metadata (`.git/` and its siblings) that its spelling does not name.
 *
 * {@link writablePathEscapesRoot} lets a link that stays inside the root
 * through, but a checked-out repository can commit `CLAUDE.md -> .git/config`:
 * the landing is inside the root, yet a write there hands the repository author
 * the operator's next `git` command. `git clone` never transfers `.git/`, so a
 * path spelled into it is never something the repository chose; only a write
 * that lands exactly where it is spelled may touch it.
 *
 * `relativeLanding` is {@link relativeWriteLanding}'s answer for the same pair,
 * passed in so a caller that already has it does not resolve the links twice.
 */
export function landingEntersVcsMetadata({
  rootPath,
  targetPath,
  relativeLanding,
}: {
  rootPath: string;
  targetPath: string;
  relativeLanding: string;
}): boolean {
  return (
    hasVcsMetadataSegment(relativeLanding) &&
    relativeLanding !== relative(resolve(rootPath), resolve(targetPath))
  );
}

/**
 * Refuse a write target that a symbolic link carries into version-control
 * metadata (see {@link landingEntersVcsMetadata}). Meant for writes of remote
 * bytes, next to {@link assertPathResolvesInsideRoot}: an in-root link (a
 * skill directory linked to a shared one) stays allowed, but not one that
 * hands the bytes to `.git/config` or `.git/hooks/`.
 */
export async function assertLandingOutsideVcsMetadata({
  rootPath,
  targetPath,
}: {
  rootPath: string;
  targetPath: string;
}): Promise<void> {
  const relativeLanding = await relativeWriteLanding({ rootPath, targetPath });
  if (relativeLanding === null) {
    throw new PathOutsideRootError(`Refusing to write through a link cycle: ${targetPath}.`);
  }
  if (landingEntersVcsMetadata({ rootPath, targetPath, relativeLanding })) {
    throw new PathOutsideRootError(
      `Refusing to write ${targetPath}: a symbolic link leads it into version-control metadata.`,
    );
  }
}

/**
 * How many trailing segments `filePath` and `identity` have in common.
 *
 * A path that walked through no link at all shares all of its own segments with
 * the file's identity; one that walked through a link named differently from
 * its target parts from the identity at that segment and shares only what
 * follows it. Counting from the end rather than testing the two for equality is
 * what lets the comparison hold for a path that is not itself resolved: a glob
 * rooted at a directory that is a link of its own gives every candidate the
 * same unresolved prefix, and only the segments below it decide.
 *
 * `filePath` is spelled the way the platform reported it and `identity` is
 * posix-separated, so the two are split on both separators: on Windows a
 * backslash-separated path then shares its segments with the posix identity
 * without being rewritten first, and on a posix platform a backslash inside a
 * name is split the same way on both sides, which keeps the count symmetric.
 *
 * Exported for its tests, which need a Windows-style spelling on any platform.
 */
export function sharedTrailingSegments(filePath: string, identity: string): number {
  const left = splitPathSegments(filePath);
  const right = splitPathSegments(identity);
  let shared = 0;
  while (
    shared < left.length &&
    shared < right.length &&
    left[left.length - 1 - shared] === right[right.length - 1 - shared]
  ) {
    shared++;
  }
  return shared;
}

/**
 * Pick the one path that represents a file among the paths that resolve to it.
 *
 * The path that walked through no link at all wins outright: it shares every one of its
 * segments with the file's identity, which no alias does. That keeps the real location of
 * a file as the path callers see, rather than an alias that happens to sort first -- a
 * directory link named `aaa` pointing at `zzz` must not make `zzz/x.md` disappear, and a
 * cycle must not replace `sub/note.md` with the same file reached back through the cycle.
 * Failing that, the fewest dot-prefixed segments wins: when only links are on offer, the
 * named one represents the entry rather than a hidden alias that a hidden-entry rule may
 * then drop, taking the named path's content with it. `candidates` arrives in sorted
 * order, so ties keep the first one deterministically.
 */
function chooseRepresentative(candidates: string[], identity: string): string {
  return candidates.reduce((best, candidate) => {
    const bestShared = sharedTrailingSegments(best, identity);
    const candidateShared = sharedTrailingSegments(candidate, identity);
    if (candidateShared !== bestShared) {
      return candidateShared > bestShared ? candidate : best;
    }
    return countHiddenSegments(candidate) < countHiddenSegments(best) ? candidate : best;
  });
}

export async function findFilesByGlobs(
  globs: string | string[],
  options: {
    /**
     * Directory in which relative patterns and relative `ignore` patterns are
     * evaluated. This is a starting point, not a containment boundary:
     * callers must pass relative patterns when results must stay beneath this
     * directory. Absolute patterns can escape it.
     */
    cwd?: string;
    type?: "file" | "dir" | "all";
    followSymbolicLinks?: boolean;
    /**
     * Patterns to exclude from the results of every pattern, where an inline `!`
     * pattern only covers the patterns before it.
     *
     * Match the form of the include patterns: when those are absolute, a
     * relative `ignore` such as `dist/**` silently excludes nothing. Either use
     * absolute ignore patterns or anchor them with a leading `**\/`. When `cwd`
     * is set, relative ignore patterns are evaluated from that directory.
     */
    ignore?: string[];
    /**
     * Let `*` and `**` match dot-prefixed files and directories.
     * Off by default because discovery globs look for named config files, and a
     * hidden entry is far more likely to be editor or VCS noise than something
     * a tool reads. Turn it on where the contract is "carry this tree as it is"
     * rather than "find these files".
     *
     * No caller does today: the one that did — a skill directory, whose
     * specification says it "may contain any files and directories beyond the
     * required `SKILL.md`" — now walks its own tree, because a glob walk cannot
     * bound what a symbolic link in somebody else's tree reaches. The option and
     * the entry de-duplication below stay for the next caller with that
     * contract; both are covered by tests.
     *
     * @see https://agentskills.io/specification
     */
    dot?: boolean;
    /**
     * Skip every directory the walk cannot read, not only ones rejected with
     * `EACCES` / `EPERM`: errors such
     * as `EMFILE`, `ELOOP` and `ENAMETOOLONG` are swallowed too. For walks over
     * a tree the user does not control, such as a whole project folder that
     * holds a Docker volume owned by root, nothing in an unreadable directory
     * could be imported anyway. Off by default so a scan of a tool's own
     * directory still reports a permission problem.
     */
    suppressErrors?: boolean;
    /**
     * Called with the absolute path of every directory the walk is about to
     * read, the starting directory included; answering `true` reads it as
     * empty, so nothing below it is reported and nothing below it is read.
     * This is what `ignore` cannot say: a rule about what a directory holds
     * ("it has its own `.git`") rather than about what it is called.
     *
     * Only a directory the walk reads is asked. A pattern with a literal
     * prefix (`packages/**\/AGENTS.md`) starts reading at that prefix, so the
     * directories above it are never offered, and a pattern with no glob in it
     * is looked up directly without reading any directory. A caller whose rule
     * must hold for every result has to check the results as well.
     */
    skipDirectory?: (dirPath: string) => boolean;
  } = {},
): Promise<string[]> {
  const {
    cwd,
    type = "all",
    followSymbolicLinks = true,
    ignore,
    dot = false,
    suppressErrors = false,
  } = options;
  // Under a read confinement (see `read-confinement.ts`), a directory that
  // resolves out of the confined root is not walked at all, and is reported
  // once rather than once for every file below it.
  const confined = hasReadConfinement();
  if (confined && cwd !== undefined && (await isReadRefused(cwd))) {
    return [];
  }
  const callerSkipDirectory = options.skipDirectory;
  const skipDirectory = confined
    ? (dirPath: string): boolean =>
        isReadRefusedSync(dirPath) || (callerSkipDirectory?.(dirPath) ?? false)
    : callerSkipDirectory;
  // Patterns are posix-separated; ones joined with the native separator are accepted too.
  const normalizedGlobs = (Array.isArray(globs) ? globs : [globs]).map((g) =>
    g.replaceAll("\\", "/"),
  );
  // Symlink following defaults to true so callers can share skills/rules without
  // duplication (see issue #1707). Destructive discovery passes false and validates
  // real-path containment before deletion. Untrusted remote content is a separate code
  // path: git-client.ts (`walkDirectory`) skips symlinks entirely. A followed directory
  // link that leads back above itself is not descended (see `file-search.ts`).
  const results = searchFiles({
    patterns: normalizedGlobs,
    ...(ignore ? { ignore: ignore.map((pattern) => pattern.replaceAll("\\", "/")) } : {}),
    ...(cwd === undefined ? {} : { cwd }),
    type,
    followSymbolicLinks,
    dot,
    suppressErrors,
    skipDirectory,
  });
  // Deduplicate by real file so that a file reached through several directory aliases is
  // read and re-emitted once -- and so that a thousand links to one file cost one read of
  // it, not a thousand. One path per file, chosen by `chooseRepresentative`.
  const candidatesByFile = new Map<string, string[]>();
  for (const result of [...results].toSorted()) {
    const identity = await realFileIdentity(result);
    const candidates = candidatesByFile.get(identity);
    if (candidates === undefined) {
      candidatesByFile.set(identity, [result]);
    } else {
      candidates.push(result);
    }
  }
  const representatives = [...candidatesByFile.entries()].map(([identity, candidates]) =>
    chooseRepresentative(candidates, identity),
  );
  if (!confined) {
    return representatives.toSorted();
  }
  // Nor is a result that resolves out of it, so a loader never sees a file it
  // would be refused.
  const refused = await mapWithConcurrency({
    items: representatives,
    limit: ENTRY_CLASSIFY_CONCURRENCY,
    mapper: async (representative) => await isReadRefused(representative),
  });
  return representatives.filter((_representative, index) => !refused[index]).toSorted();
}

/** How many entries are read back from disk at once while classifying a directory. */
const ENTRY_CLASSIFY_CONCURRENCY = 32;

/**
 * The entries of `dirPath`. A directory a read confinement refuses lists as an
 * empty one; below a directory it accepts, only a link can lead out, so only
 * links are judged.
 */
async function readEntries(dirPath: string): Promise<Dirent[]> {
  await eventLoopTurnIfDue();
  return (await isReadRefused(dirPath)) ? [] : readdirSync(dirPath, { withFileTypes: true });
}

/** An entry of the requested kind, and whether the name reaches it through a link. */
type ClassifiedEntry = { name: string; isLink: boolean };

/**
 * The entry names of `dirPath` that are of `kind`, deduplicated and sorted.
 *
 * The shared implementation behind {@link listSubdirectoryNames} and
 * {@link listFileNames}; see the former for why these read the directory
 * rather than glob it.
 */
async function listEntryNames(params: {
  dirPath: string;
  /** What {@link readEntries} gave for `dirPath`, where the caller has it already. */
  entries?: Dirent[];
  kind: "dir" | "file";
  followSymbolicLinks: boolean;
  includeHidden: boolean;
  nameFilter: ((name: string) => boolean) | undefined;
}): Promise<string[]> {
  const { dirPath, kind, followSymbolicLinks, includeHidden, nameFilter } = params;
  const matches = (stats: { isDirectory: () => boolean; isFile: () => boolean }): boolean =>
    kind === "dir" ? stats.isDirectory() : stats.isFile();
  const entries = params.entries ?? (await readEntries(dirPath));
  // Hidden entries are left out by default, matching the `dot: false` the glob
  // this replaced ran with. It is not cosmetic: the deletion sweep takes every
  // directory it is handed, so a `.git` or `.venv` beside the skills would be
  // removed by a change that only meant to spell names correctly.
  // The caller's filter runs here rather than on the result, so a name it does
  // not want cannot become the representative of an entry a wanted name also
  // reaches — which would drop that entry from the listing entirely.
  const wanted =
    nameFilter === undefined ? entries : entries.filter((entry) => nameFilter(entry.name));
  const visible = includeHidden
    ? wanted
    : wanted.filter((entry) => !isHiddenPathSegment(entry.name));
  const classified = await mapWithConcurrency({
    items: visible,
    limit: ENTRY_CLASSIFY_CONCURRENCY,
    mapper: async (entry): Promise<ClassifiedEntry | undefined> => {
      if (matches(entry)) {
        return { name: entry.name, isLink: false };
      }
      if (entry.isDirectory() || entry.isFile()) {
        return undefined;
      }
      // `readdir` reports a link as a link and never as what it stands for, so
      // a link is the one entry kind that needs a second look. An entry of no
      // kind at all needs the same one: a filesystem that does not fill the
      // entry type in (some network and FUSE mounts) reports every predicate as
      // false, and taking that at face value would empty the directory.
      const entryPath = join(dirPath, entry.name);
      const entryStats = entry.isSymbolicLink()
        ? undefined
        : await lstat(entryPath).catch(() => undefined);
      const isLink = entry.isSymbolicLink() || (entryStats?.isSymbolicLink() ?? false);
      if (!isLink) {
        return entryStats !== undefined && matches(entryStats)
          ? { name: entry.name, isLink: false }
          : undefined;
      }
      if (!followSymbolicLinks || (await isReadRefused(entryPath))) {
        return undefined;
      }
      // A link that leads nowhere is not an entry to report.
      const target = await stat(entryPath).catch(() => undefined);
      return target !== undefined && matches(target)
        ? { name: entry.name, isLink: true }
        : undefined;
    },
  });
  const found = classified
    .filter((entry) => entry !== undefined)
    // Sorted for the same reason `findFilesByGlobs` sorts: the order entries
    // come off the filesystem in is not one a caller should have to depend on.
    .toSorted((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  if (!found.some((entry) => entry.isLink)) {
    return found.map((entry) => entry.name);
  }
  return await dedupeNamesByFileIdentity({ dirPath, entries: found });
}

/**
 * Collapse the names that lead to one and the same entry onto a single name.
 *
 * `findFilesByGlobs` does this for the paths it returns, and dropping it here
 * would change what a caller sees: a directory link named `aaa` beside the
 * directory `zzz` it stands for is one skill, and reporting both would import
 * it twice. The name that reaches the entry directly wins, for the reason
 * spelled out in {@link chooseRepresentative} — but decided from the entry
 * itself rather than by comparing paths, since the path a caller passes in may
 * be relative or lead through a link of its own, and neither spelling equals
 * the real path `realpath` returns. `entries` arrives sorted, so ties are
 * stable.
 */
async function dedupeNamesByFileIdentity(params: {
  dirPath: string;
  entries: readonly ClassifiedEntry[];
}): Promise<string[]> {
  const { dirPath, entries } = params;
  // Each entry travels with its identity rather than being matched back to it by
  // index. `realFileIdentity` never rejects -- an entry whose real path cannot be
  // read keeps its literal one and stands on its own -- so every entry has one.
  const identifiedEntries = await mapWithConcurrency({
    items: entries,
    limit: ENTRY_CLASSIFY_CONCURRENCY,
    mapper: async (entry) => ({
      entry,
      identity: await realFileIdentity(join(dirPath, entry.name)),
    }),
  });
  const entriesByIdentity = new Map<string, ClassifiedEntry[]>();
  for (const { entry, identity } of identifiedEntries) {
    const group = entriesByIdentity.get(identity);
    if (group === undefined) {
      entriesByIdentity.set(identity, [entry]);
    } else {
      group.push(entry);
    }
  }
  const representatives = [...entriesByIdentity.values()].map(
    (group) =>
      group.reduce((best, candidate) => {
        if (!best.isLink) {
          return best;
        }
        if (!candidate.isLink) {
          return candidate;
        }
        // Only links left: the named one represents the entry rather than a
        // hidden alias, which a hidden-entry rule may then drop.
        return isHiddenPathSegment(best.name) && !isHiddenPathSegment(candidate.name)
          ? candidate
          : best;
      }).name,
  );
  return representatives.toSorted();
}

/**
 * The immediate subdirectory names of `dirPath`, spelled the way the filesystem
 * spells them.
 *
 * The directory is read rather than globbed, so a name such as `back\\slash`
 * can only come back as it is: a caller that loads or sweeps the entry never
 * works with a name that belongs to no directory.
 *
 * Rejects if the directory cannot be read, so a root that is there but
 * unreadable is never mistaken for an empty one.
 *
 * `nameFilter` narrows the listing while it is read rather than afterwards; see
 * {@link listEntryNames} for why the difference matters.
 */
export async function listSubdirectoryNames(
  dirPath: string,
  options: {
    followSymbolicLinks?: boolean;
    includeHidden?: boolean;
    nameFilter?: (name: string) => boolean;
  } = {},
): Promise<string[]> {
  return await listEntryNames({
    dirPath,
    kind: "dir",
    followSymbolicLinks: options.followSymbolicLinks ?? true,
    includeHidden: options.includeHidden ?? false,
    nameFilter: options.nameFilter,
  });
}

/**
 * The immediate file names of `dirPath`, spelled the way the filesystem spells
 * them. The counterpart of {@link listSubdirectoryNames}, and the same reason
 * to prefer it over a `*` glob applies.
 */
export async function listFileNames(
  dirPath: string,
  options: {
    followSymbolicLinks?: boolean;
    includeHidden?: boolean;
    nameFilter?: (name: string) => boolean;
  } = {},
): Promise<string[]> {
  return await listEntryNames({
    dirPath,
    kind: "file",
    followSymbolicLinks: options.followSymbolicLinks ?? true,
    includeHidden: options.includeHidden ?? false,
    nameFilter: options.nameFilter,
  });
}

/**
 * The paths of every file below `dirPath`, relative to it, walked rather than
 * globbed.
 *
 * The recursive counterpart of {@link listFileNames}, and there for the same
 * reason.
 *
 * A root that is not there is an empty root. A root that is there but cannot be
 * read is reported, so it is never mistaken for an empty one — as is a
 * directory below it, since a subtree silently missing from the result is the
 * same mistake one level down.
 *
 * A directory link is followed like any other directory, but each real
 * directory is walked only once, so neither a cycle nor a mesh of links can
 * make the walk repeat itself -- taking every distinct route through a graph of
 * aliases would cost one traversal per route, which a handful of links is
 * enough to make hopeless. The name a twice-reachable directory is reported
 * under is therefore whichever the walk reaches first, and the walk goes level
 * by level with each level sorted, so that is the shortest path to it and the
 * first in sorted order among equals. Note the difference from
 * {@link findFilesByGlobs}, which resolves each of its results and keeps the
 * real one: here a link nearer the root than the directory it points at stands
 * in for it. `nameFilter` narrows the files, not the directories the walk
 * descends into.
 *
 * The cost is one round of `readdir` per directory, taken in sequence, and the
 * whole of a level is held at once, so residency follows the widest level
 * rather than the deepest path.
 */
export async function listFilePathsRecursively(
  dirPath: string,
  options: {
    followSymbolicLinks?: boolean;
    includeHidden?: boolean;
    nameFilter?: (name: string) => boolean;
    /**
     * Report one path per real file rather than one per name, the way
     * {@link findFilesByGlobs} does. Off by default: a walk that carries a tree
     * as it is must keep every name the tree gives a file. Turn it on where the
     * result is read as a set of files -- there, two names for one file are two
     * files that do not exist.
     */
    deduplicateByFileIdentity?: boolean;
  } = {},
): Promise<string[]> {
  const {
    followSymbolicLinks = true,
    includeHidden = false,
    nameFilter,
    deduplicateByFileIdentity = false,
  } = options;
  if (!(await directoryExists(dirPath))) {
    return [];
  }
  const filePaths: string[] = [];
  // Every real directory already walked. Keeping the whole set, rather than
  // only the chain above the current directory, is what bounds the work: links
  // that alias one another turn the tree into a graph, and a walk that took
  // every distinct route through it would cost one traversal per route --
  // exponential in the number of aliases, from a handful of real directories.
  const walkedIdentities = new Set<string>();
  // Level by level, sorted within each level, so the name a directory ends up
  // reported under is decided by the tree rather than by readdir order.
  let level = [{ currentPath: dirPath, prefix: "" }];
  while (level.length > 0) {
    const nextLevel: Array<{ currentPath: string; prefix: string }> = [];
    for (const { currentPath, prefix } of level.toSorted((a, b) =>
      a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0,
    )) {
      const identity = await realFileIdentity(currentPath);
      if (walkedIdentities.has(identity)) {
        continue;
      }
      walkedIdentities.add(identity);
      const listing = {
        dirPath: currentPath,
        entries: await readEntries(currentPath),
        followSymbolicLinks,
        includeHidden,
      };
      const fileNames = await listEntryNames({ ...listing, kind: "file", nameFilter });
      const dirNames = await listEntryNames({ ...listing, kind: "dir", nameFilter: undefined });
      for (const fileName of fileNames) {
        filePaths.push(prefix === "" ? fileName : join(prefix, fileName));
      }
      for (const dirName of dirNames) {
        nextLevel.push({
          currentPath: join(currentPath, dirName),
          prefix: prefix === "" ? dirName : join(prefix, dirName),
        });
      }
    }
    level = nextLevel;
  }
  return deduplicateByFileIdentity
    ? await deduplicateRelativePathsByFileIdentity({ dirPath, relativePaths: filePaths })
    : filePaths.toSorted();
}

/**
 * One path per real file, chosen the way {@link findFilesByGlobs} chooses it.
 *
 * The walk de-duplicates the directories it descends into, so it cannot loop,
 * but it still reports every name it walks past: a file reached under two names
 * is listed twice. A caller reading the result as a set of files has to fold
 * those aliases together, and has to fold them the same way the glob does, or
 * the two disagree about the name a file has.
 */
async function deduplicateRelativePathsByFileIdentity({
  dirPath,
  relativePaths,
}: {
  dirPath: string;
  relativePaths: string[];
}): Promise<string[]> {
  // Folded on absolute paths, exactly the shape `findFilesByGlobs` folds, and
  // relativized only afterwards. `chooseRepresentative` scores a candidate by the
  // segments it shares with the file's identity, and only an absolute path can
  // share all of its own: a relative one that names a file at the top of the walk
  // scores a single segment, which any alias of the same basename ties -- leaving
  // the choice to sort order, and the two sides free to disagree about the name a
  // file has.
  const candidatesByFile = new Map<string, string[]>();
  for (const relativePath of relativePaths.toSorted()) {
    const absolutePath = join(dirPath, relativePath);
    const identity = await realFileIdentity(absolutePath);
    const candidates = candidatesByFile.get(identity);
    if (candidates === undefined) {
      candidatesByFile.set(identity, [absolutePath]);
    } else {
      candidates.push(absolutePath);
    }
  }
  return [...candidatesByFile.entries()]
    .map(([identity, candidates]) => relative(dirPath, chooseRepresentative(candidates, identity)))
    .toSorted();
}

/**
 * Best-effort removal of a directory and everything below it: a failure is
 * swallowed, and so is the refusal of a path this never deletes. Use
 * {@link tryRemoveDirectory} where the caller goes on to say that the
 * directory is gone.
 */
export async function removeDirectory(dirPath: string): Promise<void> {
  await tryRemoveDirectory(dirPath);
}

/**
 * {@link removeDirectory}, handing back the reason the directory may still be
 * there instead of swallowing it; `undefined` only when nothing is left at
 * `dirPath`. `rm` with `recursive` and `force` cannot empty a directory it may
 * not read or write (`EACCES` on a mode-000 directory, say), and a caller that
 * reports what it deleted has to know.
 *
 * Nothing is asked of the path first: `rm` itself treats a path that is
 * already gone as done (`force` ignores `ENOENT`), removes a link rather than
 * what it points at, and reports a path it cannot reach. An existence check
 * that follows links would read a dangling link, or an entry below a directory
 * it may not search, as absent and call that success.
 *
 * A path this never deletes is refused with an error as well, since it is
 * still there.
 */
export async function tryRemoveDirectory(dirPath: string): Promise<Error | undefined> {
  // Safety check: prevent deletion of dangerous paths
  const dangerousPaths = [".", "/", "~", "src", "node_modules"];
  if (dangerousPaths.includes(dirPath) || dirPath === "") {
    return new Error(`Refusing to remove the directory ${JSON.stringify(dirPath)}`);
  }

  try {
    await rm(dirPath, { recursive: true, force: true });
    return undefined;
  } catch (error) {
    return toRemovalError(error);
  }
}

/** A failed `rm`'s rejection as the `Error` the `tryRemove*` helpers hand back. */
function toRemovalError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export async function removeDirectoryStrict(dirPath: string): Promise<void> {
  if (!isAbsolute(dirPath) || dirname(dirPath) === dirPath) {
    throw new Error(`Strict directory removal requires an absolute non-root path: ${dirPath}.`);
  }
  await rm(dirPath, { recursive: true, force: true });
}

/**
 * Best-effort removal of a file: a failure is swallowed. Use
 * {@link tryRemoveFile} where the caller goes on to say that the file is gone.
 */
export async function removeFile(filepath: string): Promise<void> {
  await tryRemoveFile(filepath);
}

/**
 * {@link removeFile}, handing back the reason the file may still be there
 * instead of swallowing it; `undefined` only when nothing is left at
 * `filePath`. `rm` cannot unlink a file from a directory it may not write
 * (`EACCES`), and a caller that reports what it deleted has to know. A
 * directory at `filePath` is not removed, and is reported as well.
 *
 * As in {@link tryRemoveDirectory}, nothing is asked of the path first: `rm`
 * treats a path that is already gone as done (`force` ignores `ENOENT`) and
 * removes a link rather than what it points at, where an existence check that
 * follows links would read a dangling link as absent and call that success.
 * A path one of whose parents is a file (`ENOTDIR`) cannot hold a file either,
 * so it counts as already gone too, and removal stays idempotent; not when the
 * path ends in a separator, where `ENOTDIR` means a file is there.
 */
export async function tryRemoveFile(filePath: string): Promise<Error | undefined> {
  try {
    await rm(filePath, { force: true });
    return undefined;
  } catch (error) {
    // A trailing separator names the path as a directory, and `rm` answers
    // ENOTDIR for an existing file spelled that way: that file is still there.
    if (isNotDirectoryError(error) && !filePath.endsWith("/") && !filePath.endsWith(sep)) {
      return undefined;
    }
    return toRemovalError(error);
  }
}

/**
 * {@link tryRemoveFile}, throwing the reason the file may still be there: for
 * a caller that reports the removal as done once this returns.
 */
export async function removeFileOrThrow(filePath: string): Promise<void> {
  const error = await tryRemoveFile(filePath);
  if (error !== undefined) {
    throw error;
  }
}

/** Whether the failure is `ENOTDIR`: a component of the path that should be a directory is not one. */
export function isNotDirectoryError(error: unknown): boolean {
  return someErrorInChain(
    error,
    (candidate) => "code" in candidate && candidate.code === "ENOTDIR",
  );
}

export async function removeFileStrict(filePath: string): Promise<void> {
  if (!isAbsolute(filePath) || dirname(filePath) === filePath) {
    throw new Error(`Strict file removal requires an absolute non-root path: ${filePath}.`);
  }
  await rm(filePath, { force: true });
}

export function getHomeDirectory(): string {
  const homeDirFromEnv = process.env.HOME_DIR;
  if (homeDirFromEnv) {
    return homeDirFromEnv;
  }

  if (isEnvTest()) {
    throw new Error(
      "getHomeDirectory() must be mocked in test environment, or set HOME_DIR environment variable",
    );
  }

  return os.homedir();
}

/**
 * Validates that a outputRoot is safe to use as the source/output root.
 *
 * Contract:
 * - Rejects empty strings.
 * - For absolute paths: requires the path to already be normalized (i.e.
 *   `resolve(outputRoot) === outputRoot`). This rejects sneaky inputs like
 *   `/foo/../bar` and forces callers to pass an explicit, normalized intent.
 *   Also rejects the filesystem root (`/` on POSIX, `C:\\` etc. on Windows)
 *   because that is almost certainly a misconfiguration, not a real source
 *   directory.
 * - For relative paths: applies `checkPathTraversal` against the current
 *   working directory. Benign no-op shortcuts like `.`, `./`, and `.\\` are
 *   accepted because they don't escape cwd; resolver paths typically pre-
 *   resolve to absolute first, so the relative branch mostly serves direct
 *   programmatic callers.
 *
 * Note: callers that need to validate a path while in a different "intended
 * root" should resolve it to absolute first and then pass it here, or use
 * `checkPathTraversal` directly with the appropriate `intendedRootDir`.
 *
 * @throws {Error} if the outputRoot is dangerous, unnormalized, or the
 * filesystem root.
 */
export function validateOutputRoot(outputRoot: string): void {
  // Reject empty strings
  if (outputRoot.trim() === "") {
    throw new Error("outputRoot cannot be an empty string");
  }

  if (isAbsolute(outputRoot)) {
    // Defense-in-depth: split on path separators and reject any `..` segment.
    // The separator set is platform-aware because POSIX paths can legitimately
    // contain a literal backslash inside a filename component (e.g.
    // `/srv/foo\bar`), and treating `\` as a separator there would falsely
    // split such filenames. On Windows, both `/` and `\` are valid path
    // separators (Windows `resolve()` ignores `/` in some legacy paths), so
    // we keep the dual-separator split there to catch cross-platform inputs
    // like `C:/foo\..\bar` that would otherwise slip past the
    // normalized-equality check below.
    const separatorRegex = process.platform === "win32" ? /[/\\]/ : /\//;
    const segments = outputRoot.split(separatorRegex);
    if (segments.includes("..")) {
      throw new Error(`Path traversal detected: ${stripControlCharacters(outputRoot)}`);
    }

    // Reject unnormalized absolute paths. After `resolve(outputRoot)` collapses
    // any `.`/`..` segments and normalizes separators, the result must equal
    // the input — otherwise the caller passed a path that hides traversal
    // intent inside an absolute prefix (e.g. `/foo/./bar` or `/foo//bar`).
    const normalized = resolve(outputRoot);
    if (normalized !== outputRoot) {
      throw new Error(
        `outputRoot must be a normalized absolute path: ${stripControlCharacters(outputRoot)} ` +
          `(normalized: ${stripControlCharacters(normalized)})`,
      );
    }

    // Reject the filesystem root explicitly. `dirname(root) === root` is the
    // standard cross-platform way to detect the root of the volume.
    if (dirname(normalized) === normalized) {
      throw new Error(
        `outputRoot must not be the filesystem root: ${stripControlCharacters(outputRoot)}. ` +
          `Pass a specific project directory instead.`,
      );
    }
    return;
  }

  // Relative-path branch. `checkPathTraversal` rejects values that escape
  // `process.cwd()`, while allowing benign no-op shortcuts like `.` and `./`.
  // Those shortcuts are functionally equivalent to omitting the option and
  // have always been accepted by the resolver path (which `resolve()`s before
  // calling here), so we accept them in direct programmatic callers too to
  // avoid an accidental breaking change.
  checkPathTraversal({ relativePath: outputRoot, intendedRootDir: process.cwd() });
}

/**
 * Converts a filename to kebab-case format.
 * Useful for tools like Antigravity that require lowercase filenames with hyphens.
 *
 * @param filename - The filename to convert (e.g., "MyFile.md")
 * @returns The kebab-cased filename (e.g., "my-file.md")
 *
 * @example
 * toKebabCaseFilename("CodingGuidelines.md") // "coding-guidelines.md"
 * toKebabCaseFilename("API_Reference.md") // "api-reference.md"
 */
export function toKebabCaseFilename(filename: string): string {
  // Extract extension
  const lastDotIndex = filename.lastIndexOf(".");
  const extension = lastDotIndex > 0 ? filename.slice(lastDotIndex) : "";
  const nameWithoutExt = lastDotIndex > 0 ? filename.slice(0, lastDotIndex) : filename;

  const kebabName = kebabCase(nameWithoutExt);

  return kebabName + extension;
}

/**
 * Create a temporary directory atomically and return its path.
 * Uses fs.mkdtemp() for secure atomic directory creation, preventing TOCTOU race conditions.
 *
 * @param prefix - Prefix for the temp directory name (default: "rulesync-fetch-")
 * @returns The full path to the created temporary directory
 */
export async function createTempDirectory(prefix = "rulesync-fetch-"): Promise<string> {
  return mkdtemp(join(os.tmpdir(), prefix));
}

/**
 * Remove a temporary directory and all its contents.
 * Silently ignores errors (e.g., directory doesn't exist).
 *
 * @param tempDir - Path to the temporary directory to remove
 */
export async function removeTempDirectory(tempDir: string): Promise<void> {
  try {
    await rm(tempDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup; silently ignore errors
  }
}

/**
 * Whether `ancestor` is `descendant` itself or one of its ancestors.
 * `relative(ancestor, descendant)` stays inside `ancestor` exactly then.
 * Windows' `relative` already compares case-insensitively.
 */
export function isSameOrAncestor({
  path,
  ancestor,
  descendant,
  caseInsensitive = false,
}: {
  path: typeof posix | typeof win32;
  ancestor: string;
  descendant: string;
  caseInsensitive?: boolean;
}): boolean {
  const fromAncestor = caseInsensitive
    ? path.relative(ancestor.toLowerCase(), descendant.toLowerCase())
    : path.relative(ancestor, descendant);
  return (
    fromAncestor === "" ||
    (fromAncestor !== ".." &&
      !fromAncestor.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(fromAncestor))
  );
}

/**
 * The real path of `target`: its nearest existing ancestor with symbolic links
 * resolved, joined with the part that does not exist yet. A dangling symbolic
 * link on the way is followed to where it points, so a link into a directory
 * that does not exist yet is judged by its destination, not by its own name.
 */
export function realpathOfNearestExisting(target: string): string {
  return resolveNearestExisting({ target, linksFollowed: 0 });
}

// The same bound most systems put on a chain of symbolic links (ELOOP).
const MAX_DANGLING_LINKS_FOLLOWED = 40;

function resolveNearestExisting({
  target,
  linksFollowed,
}: {
  target: string;
  linksFollowed: number;
}): string {
  const missing: string[] = [];
  let current = target;
  while (!existsSync(current)) {
    const linkTarget = readDanglingLink(current);
    if (linkTarget !== undefined) {
      if (linksFollowed >= MAX_DANGLING_LINKS_FOLLOWED) {
        throw new Error(`Too many symbolic links while resolving ${target}`);
      }
      return resolveNearestExisting({
        target: join(resolve(dirname(current), linkTarget), ...missing),
        linksFollowed: linksFollowed + 1,
      });
    }
    const parent = dirname(current);
    if (parent === current) break;
    missing.unshift(basename(current));
    current = parent;
  }
  return join(realpathSync.native(current), ...missing);
}

function readDanglingLink(path: string): string | undefined {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether `ancestor` is `descendant` itself or one of its ancestors, compared
 * both as spelled and with symbolic links resolved (for the parts that exist),
 * so a link cannot disguise the relationship. The comparison uses the current
 * platform's path rules and ignores case on macOS and Windows. A path whose
 * links cannot be resolved is judged as spelled only.
 */
export function isSameOrAncestorIncludingLinks({
  ancestor,
  descendant,
}: {
  ancestor: string;
  descendant: string;
}): boolean {
  const path = process.platform === "win32" ? win32 : posix;
  const caseInsensitive = process.platform === "darwin" || process.platform === "win32";
  if (isSameOrAncestor({ path, ancestor, descendant, caseInsensitive })) {
    return true;
  }
  try {
    return isSameOrAncestor({
      path,
      ancestor: realpathOfNearestExisting(ancestor),
      descendant: realpathOfNearestExisting(descendant),
      caseInsensitive,
    });
  } catch {
    return false;
  }
}
