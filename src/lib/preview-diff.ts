import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

import { stripControlCharacters } from "../utils/control-characters.js";
import { formatError } from "../utils/error.js";
import {
  displayPath,
  firstLinkBelowRoot,
  isFileNotFoundError,
  isNotDirectoryError,
  pathEscapesRoot,
} from "../utils/file.js";
import { getPreviewChanges } from "../utils/preview-write-overlay.js";
import { formatUnifiedDiff } from "../utils/unified-diff.js";

/** What a preview would change in one file, as `generate --diff` reports it. */
export type FileDiff = {
  /**
   * Relative to the working directory, with `/` separators, when the file is
   * inside it; absolute otherwise.
   */
  path: string;
  /** Unified diff, or one line saying that the content is binary or not shown. */
  diff: string;
};

export type PreviewDiffOptions = {
  /**
   * The directories whose files are shown, besides the working directory; "all"
   * for no limit. Only what the caller named counts: a checkout's own
   * `rulesync.jsonc` can choose the global scope or output roots as well, and
   * must not get to print those files.
   */
  shownRoots: readonly string[] | "all";
};

/**
 * The bytes at `filePath` now, or `null` when nothing is there. A link about to
 * be removed is read as the path it points to, as git does: only the link goes.
 */
async function readCurrentContent({
  filePath,
  removed,
}: {
  filePath: string;
  removed: boolean;
}): Promise<Buffer | null> {
  try {
    if (removed && (await lstat(filePath)).isSymbolicLink()) {
      return Buffer.from(await readlink(filePath));
    }
    return await readFile(filePath);
  } catch (error) {
    if (isFileNotFoundError(error) || isNotDirectoryError(error)) return null;
    throw error;
  }
}

/**
 * Why the content of a changed file is kept out of the diff, if it is. A
 * checkout decides where its links lead, so a committed `CLAUDE.md -> .env`
 * would otherwise print `.env` into the log.
 */
async function reasonNotShown({
  filePath,
  removed,
  shownRoots,
}: PreviewDiffOptions & { filePath: string; removed: boolean }): Promise<string | undefined> {
  const roots = [process.cwd(), ...(shownRoots === "all" ? [] : shownRoots)];
  const rootPath = roots.find((root) => !pathEscapesRoot(relative(root, filePath)));
  if (rootPath === undefined) {
    return shownRoots === "all" ? undefined : "outside the working directory";
  }
  const targetPath = removed ? dirname(filePath) : filePath;
  const link = await firstLinkBelowRoot({ rootPath, targetPath });
  return link === null ? undefined : `through the symbolic link ${displayPath({ filePath: link })}`;
}

async function diffFile({
  filePath,
  after,
  shownRoots,
}: PreviewDiffOptions & { filePath: string; after: Buffer | null }): Promise<string | undefined> {
  const path = displayPath({ filePath });
  const removed = after === null;
  let reason: string | undefined;
  try {
    const before = await readCurrentContent({ filePath, removed });
    // A skill directory is rewritten whole when one file in it changes.
    if (before === after || (before !== null && after?.equals(before))) return undefined;
    reason = await reasonNotShown({ filePath, removed, shownRoots });
    if (reason === undefined) return formatUnifiedDiff({ path, before, after });
  } catch (error) {
    reason = formatError(error);
  }
  return stripControlCharacters(`Diff of ${path} not shown: ${reason}`);
}

/**
 * `path`, or every file and link below it when it is a directory. Walked level
 * by level because the recursive `readdir` follows links to directories.
 */
async function listRemovedPaths(path: string): Promise<string[]> {
  try {
    if (!(await lstat(path)).isDirectory()) return [path];
    const names = await readdir(path);
    return (await Promise.all(names.map((name) => listRemovedPaths(join(path, name))))).flat();
  } catch {
    // Reading it again as a file reports why.
    return [path];
  }
}

/**
 * Diffs of everything the current preview run would change, sorted by path. A
 * preview writes nothing, so the disk still holds the "before" of every file
 * and one that several features write gets a single diff of the net change.
 */
export async function buildPreviewDiffs({ shownRoots }: PreviewDiffOptions): Promise<FileDiff[]> {
  const changes = new Map<string, Buffer | null>();
  for (const [filePath, content] of getPreviewChanges()) {
    if (content === null) {
      for (const removedPath of await listRemovedPaths(filePath)) changes.set(removedPath, null);
    } else {
      changes.set(filePath, Buffer.from(content));
    }
  }

  const diffs: FileDiff[] = [];
  for (const [filePath, after] of changes) {
    const diff = await diffFile({ filePath, after, shownRoots });
    if (diff !== undefined) diffs.push({ path: displayPath({ filePath }), diff });
  }
  return diffs.toSorted((a, b) => (a.path < b.path ? -1 : 1));
}
