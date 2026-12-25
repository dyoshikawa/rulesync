import type { GitHubFileEntry } from "../types/fetch.js";
import { Semaphore } from "../utils/concurrency.js";
import { quoteForLog, stripControlCharacters } from "../utils/control-characters.js";
import { formatError } from "../utils/error.js";
import type { Logger } from "../utils/logger.js";
import { type GitHubClient, GitHubClientError, GitHubFileSizeError } from "./github-client.js";

/**
 * How many directory levels below the requested path the walk descends.
 * Exported so a consumer that walks the fetched tree locally can stop at the
 * same place, rather than below anything that could have been fetched.
 */
export const MAX_RECURSION_DEPTH = 15;

/**
 * Detect a 404 "not found" error in a way that tolerates both real
 * `GitHubClientError` instances and any other thrown value that exposes a
 * `statusCode` of 404 (e.g. plain Errors raised from a test mock that does not
 * import the real client class).
 */
export function isGitHubNotFoundError(error: unknown): boolean {
  if (error instanceof GitHubClientError && error.statusCode === 404) {
    return true;
  }
  return (
    typeof error === "object" && error !== null && "statusCode" in error && error.statusCode === 404
  );
}

/** The bytes of a UTF-8 byte order mark, which decoding a file as text removes. */
const BYTE_ORDER_MARK_LENGTH = 3;

/**
 * The text of a file whose size is known from a directory listing. A response
 * with less in it than that is refused: an empty body, or one cut short inside
 * its compression, would otherwise be written as if it were the file. Text can
 * be longer than the listed size, since a byte that is not UTF-8 is replaced by
 * a longer character.
 */
export async function getListedFileContent(params: {
  client: GitHubClient;
  owner: string;
  repo: string;
  file: Pick<GitHubFileEntry, "path" | "size">;
  ref?: string;
}): Promise<string> {
  const { client, owner, repo, file, ref } = params;
  const content = await client.getFileContent(owner, repo, file.path, ref);
  const byteLength = Buffer.byteLength(content, "utf8");
  if ((byteLength === 0 && file.size > 0) || byteLength < file.size - BYTE_ORDER_MARK_LENGTH) {
    throw new GitHubClientError(
      `Incomplete download of ${quoteForLog(file.path)}: expected ${file.size} bytes, received ${byteLength}`,
    );
  }
  return content;
}

/**
 * The size of the file a symlink listed as a regular file points to, or
 * `undefined` when `file` is a file of its own. GitHub resolves a symlink to a
 * file of the same repository, and only such a one: asked for directly, it is
 * described with the size of its target, while the listing of its directory
 * gives the length of the link's text. One whose target has just that length
 * cannot be told apart this way.
 */
export async function getSymlinkTargetSize(params: {
  client: GitHubClient;
  owner: string;
  repo: string;
  file: Pick<GitHubFileEntry, "path" | "size">;
  ref?: string;
}): Promise<number | undefined> {
  const { client, owner, repo, file, ref } = params;
  const info = await client.getFileInfo(owner, repo, file.path, ref);
  return info === null || info.size === file.size ? undefined : info.size;
}

/**
 * The bytes of a file whose size is known from a directory listing. A symlink
 * to a file of the repository gives the bytes of that file, checked against its
 * own size, which `getFileInfo` holds to the limit for a file.
 */
export async function getListedFileBuffer(params: {
  client: GitHubClient;
  owner: string;
  repo: string;
  file: Pick<GitHubFileEntry, "path" | "size">;
  ref?: string;
}): Promise<Buffer> {
  const { client, owner, repo, file, ref } = params;
  try {
    return await client.getFileBuffer({ owner, repo, file, ref });
  } catch (error) {
    if (!(error instanceof GitHubFileSizeError)) {
      throw error;
    }
    const size = await getSymlinkTargetSize(params);
    if (size === undefined) {
      throw error;
    }
    return client.getFileBuffer({ owner, repo, file: { path: file.path, size }, ref });
  }
}

/**
 * Execute an async function with semaphore-controlled concurrency.
 * Ensures the semaphore permit is always released, even if the function throws.
 */
export async function withSemaphore<T>(semaphore: Semaphore, fn: () => Promise<T>): Promise<T> {
  await semaphore.acquire();
  try {
    return await fn();
  } finally {
    semaphore.release();
  }
}

/**
 * Recursively list all files in a GitHub directory.
 */
export async function listDirectoryRecursive(params: {
  client: GitHubClient;
  owner: string;
  repo: string;
  path: string;
  ref?: string;
  depth?: number;
  semaphore: Semaphore;
  /**
   * Called with the path of a directory whose listing is known to be missing
   * entries. A caller that only consumes the files it got back can ignore this;
   * a caller that treats the result as the remote directory's complete content
   * must not, because the missing entries are indistinguishable from entries
   * the remote never had.
   */
  onIncompleteDirectory?: (remoteDirPath: string) => void;
}): Promise<GitHubFileEntry[]> {
  const { client, owner, repo, path, ref, depth = 0, semaphore, onIncompleteDirectory } = params;

  if (depth > MAX_RECURSION_DEPTH) {
    throw new Error(
      `Maximum recursion depth (${MAX_RECURSION_DEPTH}) exceeded while listing directory: ${path}`,
    );
  }

  // Symlinks and submodules are the entry kinds this walk has no counterpart
  // for, so they are dropped rather than descended into. The client reports the
  // entries it dropped itself — a capped page, or an item that did not parse.
  let dropped = false;

  // Semaphore is released here before the recursive listings below to avoid deadlock
  const entries = await withSemaphore(semaphore, () =>
    client.listDirectory(owner, repo, path, ref, {
      onIncompleteListing: () => {
        dropped = true;
      },
    }),
  );

  const files: GitHubFileEntry[] = [];
  const directories: GitHubFileEntry[] = [];

  for (const entry of entries) {
    if (entry.type === "file") {
      files.push(entry);
    } else if (entry.type === "dir") {
      directories.push(entry);
    } else {
      dropped = true;
    }
  }

  if (dropped) {
    onIncompleteDirectory?.(path);
  }

  // Settled rather than all, so a failed subdirectory does not return while its
  // siblings are still listing: a caller that bounds how many walks run at once
  // must see this one finished. The error thrown is the first failure to settle
  // at this level; in a nested tree that can differ from the one `Promise.all`
  // would have rejected with, since each level waits for all its siblings.
  // In the order they arrived.
  const failures: unknown[] = [];
  const settled = await Promise.allSettled(
    directories.map((dir) =>
      listDirectoryRecursive({
        client,
        owner,
        repo,
        path: dir.path,
        ref,
        depth: depth + 1,
        semaphore,
        onIncompleteDirectory,
      }).catch((error: unknown) => {
        failures.push(error);
        throw error;
      }),
    ),
  );
  if (failures.length > 0) {
    throw failures[0];
  }
  const subResults = settled.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );

  return [...files, ...subResults.flat()];
}

/** The repository paths whose git mode matters to a fetch or an install. */
export type SpecialFilePaths = { executablePaths: Set<string>; symlinkPaths: Set<string> };

/**
 * The repository paths git records as executable, so a skill's script keeps
 * its bit through a fetch or an install, and those it records as symlinks. The
 * contents API carries no mode, and a run that cannot read the tree still
 * completes -- the file is written and the bit is what it lacks.
 */
export async function resolveSpecialFilePaths({
  client,
  owner,
  repo,
  ref,
  logger,
}: {
  client: GitHubClient;
  owner: string;
  repo: string;
  ref: string;
  logger: Logger;
}): Promise<SpecialFilePaths> {
  try {
    const { paths, symlinkPaths, truncated } = await client.listExecutablePaths(owner, repo, ref);
    if (truncated) {
      logger.warn(
        "The repository's tree listing was cut short by the API, so a script it left out is written without its executable bit. Run `chmod +x` on it by hand.",
      );
    }
    return { executablePaths: paths, symlinkPaths };
  } catch (error) {
    logger.warn(
      `Could not read file modes from ${owner}/${repo}: ${stripControlCharacters(formatError(error))}. Scripts are written without their executable bit.`,
    );
    return { executablePaths: new Set(), symlinkPaths: new Set() };
  }
}
