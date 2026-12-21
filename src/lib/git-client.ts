import { execFile } from "node:child_process";
import { isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";

import { formatMegabytes, MAX_FILE_SIZE, MAX_FILE_SIZE_MB } from "../constants/rulesync-paths.js";
import { quoteForLog } from "../utils/control-characters.js";
import {
  createTempDirectory,
  directoryExists,
  getFileSizeAndExecutableBit,
  isRootDirPath,
  isSymlink,
  listDirectoryEntryNames,
  normalizePosixDirPath,
  posixRelativePathEscapesRoot,
  readFileContent,
  removeTempDirectory,
  resolvedRelativePath,
  toPosixPath,
} from "../utils/file.js";
import type { Logger } from "../utils/logger.js";
import { findControlCharacter } from "../utils/validation.js";
import { redactSourceForLog, redactSourceInError } from "./source-credentials.js";

const execFileAsync = promisify(execFile);

/** Timeout for all git CLI operations (60 seconds). */
const GIT_TIMEOUT_MS = 60_000;

const ALLOWED_URL_SCHEMES =
  /^(https?:\/\/|ssh:\/\/|git:\/\/|file:\/\/\/).+$|^[a-zA-Z0-9_.+-]+@[a-zA-Z0-9.-]+:[a-zA-Z0-9_.+/~-]+$/;

const INSECURE_URL_SCHEMES = /^(git:\/\/|http:\/\/)/;

export class GitClientError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "GitClientError";
  }
}

/** The commit asked for is neither the tip of the cloned ref nor one of its ancestors. */
export class GitCommitNotInHistoryError extends GitClientError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = "GitCommitNotInHistoryError";
  }
}

export function validateGitUrl(url: string, options?: { logger?: Logger }): void {
  const ctrl = findControlCharacter(url);
  if (ctrl) {
    throw new GitClientError(
      `Git URL contains control character ${ctrl.hex} at position ${ctrl.position}`,
    );
  }
  if (!ALLOWED_URL_SCHEMES.test(url)) {
    throw new GitClientError(
      `Unsupported or unsafe git URL: "${redactSourceForLog(url)}". Use https, ssh, git, or file schemes.`,
    );
  }
  const authority = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/.exec(url)?.[1];
  if (authority !== undefined && hasMalformedAuthority(authority)) {
    // Without an "@" anywhere, what follows the ":" was meant as a path
    // (`ssh://github.com:owner/repo.git`) rather than as part of a password.
    const advice = /[@＠﹫]/.test(url)
      ? 'If its user name or password holds "/", "?", "#" or "@", percent-encode them.'
      : 'What follows the ":" after the host must be a port number; for a path, use the scp form (git@host:owner/repo.git) or put a "/" after the host.';
    throw new GitClientError(
      `Git URL "${redactSourceForLog(url)}" has no valid host or port. ${advice}`,
    );
  }
  if (INSECURE_URL_SCHEMES.test(url)) {
    options?.logger?.warn(
      `URL "${redactSourceForLog(url)}" uses an unencrypted protocol. Consider using https:// or ssh:// instead.`,
    );
  }
}

/**
 * Whether the authority of a URL (what stands between `//` and the next `/`,
 * `?` or `#`) cannot be a host with an optional port: it holds a fullwidth or
 * small `@`, which no host name has, or what follows its `:` is not a port
 * number although no `@` precedes it. The latter is what is left of
 * `https://user:pass/word@host/...`, where the unencoded `/` of the password
 * ends the authority early; git cannot reach such a URL either, and refusing
 * it here keeps the password from being fetched, stored or reported as part
 * of a path.
 */
function hasMalformedAuthority(authority: string): boolean {
  if (/[＠﹫]/.test(authority)) {
    return true;
  }
  if (authority.includes("@") || authority.startsWith("[")) {
    return false;
  }
  const colon = authority.indexOf(":");
  return colon !== -1 && !/^\d*$/.test(authority.slice(colon + 1));
}

/**
 * Validate a ref string before passing to git commands.
 * Rejects refs that start with "-" or contain control characters.
 */
export function validateRef(ref: string): void {
  if (ref.startsWith("-")) {
    throw new GitClientError(`Ref must not start with "-": "${ref}"`);
  }
  const ctrl = findControlCharacter(ref);
  if (ctrl) {
    throw new GitClientError(
      `Ref contains control character ${ctrl.hex} at position ${ctrl.position}`,
    );
  }
}

let gitChecked = false;

export async function checkGitAvailable(): Promise<void> {
  if (gitChecked) return;
  try {
    await execFileAsync("git", ["--version"], { timeout: GIT_TIMEOUT_MS });
    gitChecked = true;
  } catch {
    throw new GitClientError("git is not installed or not found in PATH");
  }
}

/** Reset the cached git availability check (for testing). */
export function resetGitCheck(): void {
  gitChecked = false;
}

export async function resolveDefaultRef(url: string): Promise<{ ref: string; sha: string }> {
  validateGitUrl(url);
  await checkGitAvailable();
  try {
    const { stdout } = await execFileAsync("git", ["ls-remote", "--symref", "--", url, "HEAD"], {
      timeout: GIT_TIMEOUT_MS,
    });
    const ref = stdout.match(/^ref: refs\/heads\/(.+)\tHEAD$/m)?.[1];
    const sha = stdout.match(/^([0-9a-f]{40})\tHEAD$/m)?.[1];
    if (!ref || !sha)
      throw new GitClientError(`Could not parse default branch from: ${redactSourceForLog(url)}`);
    validateRef(ref);
    return { ref, sha };
  } catch (error) {
    if (error instanceof GitClientError) throw error;
    throw new GitClientError(
      `Failed to resolve default ref for ${redactSourceForLog(url)}`,
      redactSourceInError({ error, source: url }),
    );
  }
}

function parseLsRemote(stdout: string): Map<string, string> {
  const refs = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/^([0-9a-f]{40})\t(.+)$/);
    if (match?.[1] && match[2]) refs.set(match[2], match[1]);
  }
  return refs;
}

export async function resolveRefToSha(url: string, ref: string): Promise<string> {
  validateGitUrl(url);
  validateRef(ref);
  await checkGitAvailable();
  // Query the exact branch and tag ref names (plus the peeled `^{}` commit of
  // an annotated tag) instead of passing `ref` as an `ls-remote` pattern:
  // patterns match by suffix, so a branch such as `feature/v1` would otherwise
  // be able to stand in for the tag `v1`.
  const branchRef = `refs/heads/${ref}`;
  const tagRef = `refs/tags/${ref}`;
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      "git",
      ["ls-remote", "--", url, branchRef, tagRef, `${tagRef}^{}`],
      { timeout: GIT_TIMEOUT_MS },
    ));
  } catch (error) {
    throw new GitClientError(
      `Failed to resolve ref "${ref}" for ${redactSourceForLog(url)}`,
      redactSourceInError({ error, source: url }),
    );
  }
  const refs = parseLsRemote(stdout);
  const branchSha = refs.get(branchRef);
  const tagSha = refs.get(`${tagRef}^{}`) ?? refs.get(tagRef);
  if (branchSha && tagSha && branchSha !== tagSha) {
    throw new GitClientError(
      `Ref "${ref}" is ambiguous in ${redactSourceForLog(url)}: a branch and a tag of that name point at different commits.`,
    );
  }
  const sha = tagSha ?? branchSha;
  if (!sha) throw new GitClientError(`Ref "${ref}" not found in ${redactSourceForLog(url)}`);
  return sha;
}

/**
 * Resolve the repository-local exclude file (`info/exclude`) for the Git
 * repository containing `cwd`. The path comes from `git rev-parse --git-path`
 * rather than `<cwd>/.git/info/exclude`, so it honors linked worktrees (where
 * `.git` is a file and the exclude file lives under `$GIT_COMMON_DIR`) and
 * `GIT_DIR` / `GIT_COMMON_DIR` overrides.
 *
 * `prefix` is the path of `cwd` relative to the worktree's top-level directory
 * (empty at the top level, otherwise ending with `/`). Patterns in the exclude
 * file are matched relative to the top level, so callers can warn when `cwd`
 * is a subdirectory.
 */
export async function resolveGitExcludePath({
  cwd,
}: {
  cwd: string;
}): Promise<{ excludePath: string; prefix: string }> {
  await checkGitAvailable();
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--show-prefix", "--git-path", "info/exclude"],
      { cwd, timeout: GIT_TIMEOUT_MS },
    ));
  } catch (error) {
    throw new GitClientError(
      `Failed to resolve the Git exclude file (info/exclude) from "${cwd}". ` +
        "Is this directory inside a Git repository?",
      error,
    );
  }
  const [prefix = "", rawPath = ""] = stdout.split(/\r?\n/);
  const trimmedPath = rawPath.trim();
  if (trimmedPath === "") {
    throw new GitClientError(
      `Failed to resolve the Git exclude file (info/exclude) from "${cwd}": git returned no path.`,
    );
  }
  return {
    excludePath: isAbsolute(trimmedPath) ? trimmedPath : join(cwd, trimmedPath),
    prefix: prefix.trim(),
  };
}

/**
 * A file read from a cloned repository. `executable` is the checked-out
 * file's execute bit, which git sets from a `100755` tree entry.
 */
export type GitSkillFile = {
  relativePath: string;
  content: string;
  size: number;
  executable?: boolean;
};

/**
 * Clone a repo at the given branch or tag and return all files under skillsPath.
 * When `resolvedRef` is provided, check out that exact commit before reading
 * files so a mutable branch cannot drift from its lockfile SHA.
 *
 * `resolvedRef` must be the tip of `ref` or one of its ancestors, and it is
 * never fetched by id: a remote also serves commits that no branch or tag
 * holds (a pull-request ref, an unreferenced object, on GitHub any commit of
 * the fork network), and a lockfile pinning one of them would otherwise
 * install its files under the source's name. So `ref` must come from the
 * manifest or the remote, never from a lockfile.
 */
export async function fetchSkillFiles(params: {
  url: string;
  ref: string;
  resolvedRef?: string;
  skillsPath: string;
  logger?: Logger;
}): Promise<GitSkillFile[]> {
  const { url, ref, resolvedRef, skillsPath, logger } = params;
  validateGitUrl(url, { logger });
  validateRef(ref);
  if (resolvedRef !== undefined && !/^[0-9a-f]{40}$/.test(resolvedRef)) {
    throw new GitClientError(`Invalid resolvedRef "${resolvedRef}": expected a commit SHA`);
  }
  if (skillsPath.split(/[/\\]/).includes("..") || isAbsolute(skillsPath)) {
    throw new GitClientError(
      `Invalid skillsPath "${skillsPath}": must be a relative path without ".."`,
    );
  }
  const ctrl = findControlCharacter(skillsPath);
  if (ctrl) {
    throw new GitClientError(
      `skillsPath contains control character ${ctrl.hex} at position ${ctrl.position}`,
    );
  }
  await checkGitAvailable();
  const tmpDir = await createTempDirectory("rulesync-git-");
  // Treat empty/"." paths as the repository root. Cone-mode sparse-checkout
  // with such patterns only restores the top-level files (it intentionally
  // excludes any subdirectory), so we must check out the entire working tree
  // instead. Otherwise repositories whose skills live directly at the root
  // (e.g. `<repo>/<skill-name>/SKILL.md` without a `skills/` container)
  // would only yield root-level files like README.md.
  // Normalize first so variants like "./.", ".//", or Windows ".\\" are also
  // recognized as the root and don't fall back to the (buggy) sparse-checkout path.
  const isRootPath = isRootDirPath(normalizePosixDirPath(skillsPath));
  try {
    await execFileAsync(
      "git",
      [
        "clone",
        "--depth",
        "1",
        "--branch",
        ref,
        "--no-checkout",
        "--filter=blob:none",
        "--",
        url,
        tmpDir,
      ],
      { timeout: GIT_TIMEOUT_MS },
    );
    if (resolvedRef !== undefined) {
      await assertCommitInClonedHistory({ cloneDir: tmpDir, commit: resolvedRef, ref, url });
    }
    if (isRootPath) {
      // Disable sparse-checkout and restore the full tree.
      await execFileAsync("git", ["-C", tmpDir, "sparse-checkout", "disable"], {
        timeout: GIT_TIMEOUT_MS,
      });
    } else {
      await execFileAsync("git", ["-C", tmpDir, "sparse-checkout", "set", "--", skillsPath], {
        timeout: GIT_TIMEOUT_MS,
      });
    }
    await execFileAsync(
      "git",
      resolvedRef === undefined
        ? ["-C", tmpDir, "checkout"]
        : ["-C", tmpDir, "checkout", "--detach", resolvedRef],
      { timeout: GIT_TIMEOUT_MS },
    );
    if (resolvedRef !== undefined) {
      const { stdout } = await execFileAsync("git", ["-C", tmpDir, "rev-parse", "HEAD"], {
        timeout: GIT_TIMEOUT_MS,
      });
      if (stdout.trim() !== resolvedRef) {
        throw new GitClientError(
          `Checked out commit ${stdout.trim() || "(unknown)"}, expected locked commit ${resolvedRef}`,
        );
      }
    }
    const skillsDir = isRootPath ? tmpDir : join(tmpDir, skillsPath);
    if (!(await directoryExists(skillsDir))) return [];
    // `walkDirectory` skips symlinks it meets inside the tree, but never checks the
    // directory it starts from. A source repository can commit `skillsPath` itself
    // (or one of its parents) as a symlink pointing outside the clone, which would
    // make us read and install local files from the consuming machine. Resolve every
    // link and refuse a start directory that does not stay inside the clone.
    const unsafeReason = await findUnsafeStartDirectoryReason({
      rootPath: tmpDir,
      targetPath: skillsDir,
    });
    if (unsafeReason !== undefined) {
      logger?.warn(
        `Skipping ${quoteForLog(skillsPath)} from ${redactSourceForLog(url)}: ${unsafeReason}.`,
      );
      return [];
    }
    return await walkDirectory(skillsDir, skillsDir, 0, { totalFiles: 0, totalSize: 0 }, logger);
  } catch (error) {
    if (error instanceof GitClientError) throw error;
    throw new GitClientError(
      `Failed to fetch skill files from ${redactSourceForLog(url)}`,
      redactSourceInError({ error, source: url }),
    );
  } finally {
    await removeTempDirectory(tmpDir);
  }
}

/**
 * Check that `commit` is the tip of the shallow clone in `cloneDir`, made at
 * `ref`, or one of its ancestors. Only when it is not the tip is the rest of the
 * ref's history fetched to test ancestry: commits and trees only, since the
 * clone filters out file contents.
 */
async function assertCommitInClonedHistory(params: {
  cloneDir: string;
  commit: string;
  ref: string;
  url: string;
}): Promise<void> {
  const { cloneDir, commit, ref, url } = params;
  const git = (args: string[], env?: NodeJS.ProcessEnv) =>
    execFileAsync("git", ["-C", cloneDir, ...args], { timeout: GIT_TIMEOUT_MS, env });
  const { stdout: tip } = await git(["rev-parse", "HEAD"]);
  if (tip.trim() === commit) {
    return;
  }
  const { stdout: shallow } = await git(["rev-parse", "--is-shallow-repository"]);
  if (shallow.trim() === "true") {
    await git(["fetch", "--unshallow", "origin"]);
  }
  try {
    // A commit the fetched history lacks is not part of it, so it must not be
    // fetched by id on demand from the partial clone's remote either.
    await git(["merge-base", "--is-ancestor", commit, "HEAD"], {
      ...process.env,
      GIT_NO_LAZY_FETCH: "1",
    });
  } catch (error) {
    // Exit code 1: not an ancestor. 128: not in the clone at all.
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === 1 || code === 128) {
      throw new GitCommitNotInHistoryError(
        `Commit ${commit} is not in the history of ${quoteForLog(ref)} in ${redactSourceForLog(url)}`,
      );
    }
    throw error;
  }
}

/**
 * Why the directory a walk would start from must not be read, or `undefined`
 * when it is safe. It is unsafe when its links resolve outside the clone, or
 * into the clone's own `.git`: that stays inside the clone but would hand its
 * metadata (config, hooks) to the caller as rule or skill files. `.git` is
 * compared case-insensitively, since a case-insensitive file system resolves
 * `.GIT` to the same directory.
 */
async function findUnsafeStartDirectoryReason({
  rootPath,
  targetPath,
}: {
  rootPath: string;
  targetPath: string;
}): Promise<string | undefined> {
  const relativePath = await resolvedRelativePath({ rootPath, targetPath });
  if (posixRelativePathEscapesRoot(relativePath)) {
    return "it resolves outside the repository through a symlink";
  }
  if (relativePath.split("/")[0]?.toLowerCase() === ".git") {
    return 'it resolves into the ".git" directory';
  }
  return undefined;
}

const MAX_WALK_DEPTH = 20;
const MAX_TOTAL_FILES = 10_000;
const MAX_TOTAL_SIZE = 100 * 1024 * 1024; // 100 MB

/** Mutable context for tracking totals across recursive walkDirectory calls. */
type WalkContext = { totalFiles: number; totalSize: number };

async function walkDirectory(
  dir: string,
  outputRoot: string,
  depth: number = 0,
  ctx: WalkContext = { totalFiles: 0, totalSize: 0 },
  logger?: Logger,
): Promise<GitSkillFile[]> {
  // Names in the walked tree come from the fetched repository, so they reach a
  // log line only stripped of control characters, and relative to the walk's
  // root rather than as a temporary directory path.
  const quotePath = (path: string) => quoteForLog(toPosixPath(relative(outputRoot, path)));
  if (depth > MAX_WALK_DEPTH) {
    throw new GitClientError(
      `Directory tree exceeds max depth of ${MAX_WALK_DEPTH}: ${quotePath(dir)}. Aborting to prevent resource exhaustion.`,
    );
  }
  const results: GitSkillFile[] = [];
  for (const name of await listDirectoryEntryNames(dir)) {
    // Case-insensitive on purpose, like the start-directory check: a `.GIT`
    // directory is skipped too, even on a case-sensitive file system.
    if (name.toLowerCase() === ".git") continue;
    const fullPath = join(dir, name);
    if (await isSymlink(fullPath)) {
      logger?.warn(`Skipping symlink ${quotePath(fullPath)}.`);
      continue;
    }
    if (await directoryExists(fullPath)) {
      results.push(...(await walkDirectory(fullPath, outputRoot, depth + 1, ctx, logger)));
    } else {
      const { size, executable } = await getFileSizeAndExecutableBit(fullPath);
      if (size > MAX_FILE_SIZE) {
        logger?.warn(
          `Skipping file ${quotePath(fullPath)} (${formatMegabytes(size)}MB exceeds ${MAX_FILE_SIZE_MB}MB limit).`,
        );
        continue;
      }
      ctx.totalFiles++;
      ctx.totalSize += size;
      if (ctx.totalFiles >= MAX_TOTAL_FILES) {
        throw new GitClientError(
          `Repository exceeds max file count of ${MAX_TOTAL_FILES}. Aborting to prevent resource exhaustion.`,
        );
      }
      if (ctx.totalSize >= MAX_TOTAL_SIZE) {
        throw new GitClientError(
          `Repository exceeds max total size of ${MAX_TOTAL_SIZE / 1024 / 1024}MB. Aborting to prevent resource exhaustion.`,
        );
      }
      const content = await readFileContent(fullPath);
      results.push({ relativePath: relative(outputRoot, fullPath), content, size, executable });
    }
  }
  return results;
}
