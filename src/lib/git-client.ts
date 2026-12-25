// cspell:ignore uploadpack -- the git config section of upload-pack (uploadpack.allowFilter)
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
  readFileBuffer,
  removeTempDirectory,
  resolvedRelativePath,
  toPosixPath,
} from "../utils/file.js";
import type { Logger } from "../utils/logger.js";
import { findControlCharacter } from "../utils/validation.js";
import { redactSourceForLog, redactSourceInError } from "./source-credentials.js";

const execFileAsync = promisify(execFile);

/** Timeout for git CLI operations (60 seconds), except fetching a ref's history. */
const GIT_TIMEOUT_MS = 60_000;

/** Timeout for one fetch of a ref's history to check a locked commit (5 minutes). */
const GIT_HISTORY_TIMEOUT_MS = 300_000;

/**
 * The depths a clone is deepened to, one after the other, to find a locked
 * commit among the ancestors of the ref's tip, before its whole history is
 * fetched. A depth counts generations from the tip, not commits: a history
 * with many merges holds far more commits than that within it. A lockfile is
 * usually a few generations behind, so most checks stop at the first step
 * instead of downloading a large repository's history.
 */
const HISTORY_DEPTHS = [64, 512, 4096] as const;

/**
 * The filters a history fetch asks for, in turn: commits alone, then commits
 * and trees, the clone's own filter, for a server that refuses the `tree`
 * filter. A fetch without `--filter` would ask for the clone's filter again,
 * so there is no third step.
 */
const HISTORY_FETCH_FILTERS = ["--filter=tree:0", "--filter=blob:none"] as const;

/**
 * What git prints when the server refuses a filter it was asked for. A server
 * that ignores filters altogether only makes the client warn ("filtering not
 * recognized by server, ignoring"), which this must not match.
 */
const FILTER_REFUSED_PATTERN = /filter '[^']*' not supported|tree filter allows max depth/;

/** Room for `git rev-list` to list a history deepened to the last of {@link HISTORY_DEPTHS}. */
const REV_LIST_MAX_BUFFER = 64 * 1024 * 1024;

const ALLOWED_URL_SCHEMES =
  /^(https?:\/\/|ssh:\/\/|git:\/\/|file:\/\/\/).+$|^[a-zA-Z0-9_.+-]+@[a-zA-Z0-9.-]+:[a-zA-Z0-9_.+/~-]+$/;

const INSECURE_URL_SCHEMES = /^(git:\/\/|http:\/\/)/;

export class GitClientError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "GitClientError";
  }
}

/**
 * The remote answered, but its refs do not allow what was asked: a ref that
 * names both a branch and a tag, one that moved meanwhile, or one whose
 * history lacks the commit. Credentials would not change that.
 */
export class GitRefError extends GitClientError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = "GitRefError";
  }
}

/** The commit asked for is neither the tip of the cloned ref nor one of its ancestors. */
export class GitCommitNotInHistoryError extends GitRefError {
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
  return (await resolveRefTarget(url, ref)).sha;
}

/**
 * Resolve a branch or tag name to the commit it points at, and tell whether it
 * names a tag. A name that is both a branch and a tag is refused when they
 * point at different commits.
 */
export async function resolveRefTarget(
  url: string,
  ref: string,
): Promise<{ sha: string; isTag: boolean }> {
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
    throw new GitRefError(
      `Ref "${ref}" is ambiguous in ${redactSourceForLog(url)}: a branch and a tag of that name point at different commits.`,
    );
  }
  if (tagSha) return { sha: tagSha, isTag: true };
  if (branchSha) return { sha: branchSha, isTag: false };
  throw new GitClientError(`Ref "${ref}" not found in ${redactSourceForLog(url)}`);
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
  content: string | Buffer;
  size: number;
  executable?: boolean;
};

/**
 * Clone a repo at the given branch or tag and return all files under skillsPath.
 * When `resolvedRef` is provided, check out that exact commit before reading
 * files so a mutable branch cannot drift from its lockfile SHA.
 *
 * `resolvedRef` must be the tip of `ref` or one of its ancestors, and it is
 * not fetched by id: a remote also serves commits that no branch or tag holds
 * (a pull-request ref, an unreferenced object, on GitHub any commit of the
 * fork network), and a lockfile pinning one of them would otherwise install
 * its files under the source's name. So `ref` must come from the manifest or
 * the remote, never from a lockfile.
 *
 * `refTip`, when given, is the commit `ref` was resolved to with
 * {@link resolveRefTarget} or {@link resolveDefaultRef}, and the clone must
 * start there: `git clone --branch` takes a branch over a tag of the same
 * name, so without it a branch could stand in for the tag the ref was
 * checked as.
 */
export async function fetchSkillFiles(params: {
  url: string;
  ref: string;
  resolvedRef?: string;
  refTip?: string;
  skillsPath: string;
  logger?: Logger;
}): Promise<GitSkillFile[]> {
  const { url, ref, resolvedRef, refTip, skillsPath, logger } = params;
  validateGitUrl(url, { logger });
  validateRef(ref);
  for (const [name, sha] of [
    ["resolvedRef", resolvedRef],
    ["refTip", refTip],
  ] as const) {
    if (sha !== undefined && !/^[0-9a-f]{40}$/.test(sha)) {
      throw new GitClientError(`Invalid ${name} "${sha}": expected a commit SHA`);
    }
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
    if (refTip !== undefined) {
      await assertCloneStartsAt({ cloneDir: tmpDir, commit: refTip, ref, url });
    }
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

/** Run git in a clone. */
function gitIn(params: {
  cloneDir: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBuffer?: number;
}): Promise<{ stdout: string; stderr: string }> {
  const { cloneDir, args, env, timeout = GIT_TIMEOUT_MS, maxBuffer } = params;
  return execFileAsync("git", ["-C", cloneDir, ...args], {
    timeout,
    env,
    ...(maxBuffer === undefined ? {} : { maxBuffer }),
  });
}

/** Check that the clone in `cloneDir`, made at `ref`, starts at `commit`. */
async function assertCloneStartsAt(params: {
  cloneDir: string;
  commit: string;
  ref: string;
  url: string;
}): Promise<void> {
  const { cloneDir, commit, ref, url } = params;
  const { stdout } = await gitIn({ cloneDir, args: ["rev-parse", "HEAD"] });
  const tip = stdout.trim();
  if (tip !== commit) {
    throw new GitRefError(
      `Cloned ${quoteForLog(ref)} of ${redactSourceForLog(url)} at ${tip || "(unknown)"}, but it was resolved to ${commit}: it may have moved meanwhile, so try again.`,
    );
  }
}

/**
 * For each ref tip and commit already checked by this process (one CLI run,
 * or the whole life of the MCP server), the index in {@link HISTORY_DEPTHS}
 * whose depth held the commit, so a source fetched for more than one feature
 * goes straight to that depth after its first check. The tip is part of the
 * key, so a ref that moves is checked from the first step again.
 */
const historyDepthSteps = new Map<string, number>();

/** Forget the depths found by earlier history checks (for testing). */
export function resetGitHistoryDepths(): void {
  historyDepthSteps.clear();
}

/**
 * Deepen the shallow clone in `cloneDir` to `depth`, or fetch the rest of its
 * history when `depth` is undefined, asking for as little as the server
 * accepts ({@link HISTORY_FETCH_FILTERS}).
 */
async function fetchHistory(params: {
  cloneDir: string;
  depth: number | undefined;
}): Promise<void> {
  const { cloneDir, depth } = params;
  for (const [index, filter] of HISTORY_FETCH_FILTERS.entries()) {
    try {
      await gitIn({
        cloneDir,
        args: [
          "fetch",
          "--no-tags",
          filter,
          depth === undefined ? "--unshallow" : `--depth=${depth}`,
          "origin",
        ],
        timeout: GIT_HISTORY_TIMEOUT_MS,
      });
      return;
    } catch (error) {
      // e.g. "fatal: filter 'tree' not supported" from a server that allows
      // some filters only. Any other failure, a timeout above all, is not
      // retried.
      const stderr = error instanceof Error && "stderr" in error ? String(error.stderr) : "";
      const stopped =
        error instanceof Error &&
        (("killed" in error && error.killed === true) ||
          ("signal" in error && typeof error.signal === "string"));
      if (
        index === HISTORY_FETCH_FILTERS.length - 1 ||
        stopped ||
        !FILTER_REFUSED_PATTERN.test(stderr)
      ) {
        throw error;
      }
    }
  }
}

/**
 * Check that `commit` is the tip of the shallow clone in `cloneDir`, made at
 * `ref`, or one of its ancestors. Only when it is not the tip is the ref's
 * history fetched, deeper and deeper ({@link HISTORY_DEPTHS}, then the rest)
 * until it holds the commit. Those fetches ask for the commits alone where
 * the server allows it: the check only walks commits, and the trees and file
 * contents of the commit checked out afterwards are fetched as the clone
 * needs them. A server without partial clone support (e.g. plain
 * `git daemon` or `file://` without `uploadpack.allowFilter`) ignores the
 * filter and sends the commits' trees and file contents too.
 */
async function assertCommitInClonedHistory(params: {
  cloneDir: string;
  commit: string;
  ref: string;
  url: string;
}): Promise<void> {
  const { cloneDir, commit, ref, url } = params;
  const { stdout: tipOutput } = await gitIn({ cloneDir, args: ["rev-parse", "HEAD"] });
  const tip = tipOutput.trim();
  if (tip === commit) {
    return;
  }
  const isShallow = async (): Promise<boolean> => {
    const { stdout } = await gitIn({ cloneDir, args: ["rev-parse", "--is-shallow-repository"] });
    return stdout.trim() === "true";
  };
  // While the history is shallow, and so bounded by HISTORY_DEPTHS, its
  // commits are listed instead of the locked commit being looked up: git
  // before 2.45 has no GIT_NO_LAZY_FETCH, and would fetch a commit the clone
  // lacks, with its ancestors, from a partial clone's remote on demand.
  const isListedInShallowHistory = async (): Promise<boolean> => {
    const { stdout } = await gitIn({
      cloneDir,
      args: ["rev-list", "HEAD"],
      maxBuffer: REV_LIST_MAX_BUFFER,
    });
    return stdout.split("\n").includes(commit);
  };
  const isAncestor = async (): Promise<boolean> => {
    try {
      // A commit the whole history lacks is not part of it, so it must not be
      // fetched by id on demand from the partial clone's remote. (git before
      // 2.45 ignores GIT_NO_LAZY_FETCH and fetches it, but still tells it is
      // not an ancestor.)
      await gitIn({
        cloneDir,
        args: ["merge-base", "--is-ancestor", commit, "HEAD"],
        env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
      });
      return true;
    } catch (error) {
      // Exit code 1: not an ancestor. 128: not in the clone.
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (code === 1 || code === 128) {
        return false;
      }
      throw error;
    }
  };
  const key = JSON.stringify([url, tip, commit]);
  // Each step deepens the clone to the next depth; the last one fetches the
  // rest of the history.
  for (let step = historyDepthSteps.get(key) ?? 0; ; step++) {
    const shallow = await isShallow();
    if (shallow ? await isListedInShallowHistory() : await isAncestor()) {
      return;
    }
    if (!shallow || step > HISTORY_DEPTHS.length) {
      throw new GitCommitNotInHistoryError(
        `Commit ${commit} is not in the history of ${quoteForLog(ref)} in ${redactSourceForLog(url)}`,
      );
    }
    await fetchHistory({ cloneDir, depth: HISTORY_DEPTHS[step] });
    historyDepthSteps.set(key, step);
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
      const content = await readFileBuffer(fullPath);
      results.push({ relativePath: relative(outputRoot, fullPath), content, size, executable });
    }
  }
  return results;
}
