import { join, posix } from "node:path";

import {
  FETCH_CONCURRENCY_LIMIT,
  formatMegabytes,
  MAX_FILE_SIZE,
  MAX_FILE_SIZE_MB,
} from "../../constants/rulesync-paths.js";
import type { GitHubFileEntry } from "../../types/fetch.js";
import { Semaphore } from "../../utils/concurrency.js";
import { formatError } from "../../utils/error.js";
import {
  assertNoSymlinkBelowRoot,
  checkPathTraversal,
  PathOutsideRootError,
  removeFileWithoutFollowingSymlinks,
  toPosixPath,
  writeFileBuffer,
} from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import {
  GitHubClient,
  GitHubClientError,
  GitHubFileTooLargeError,
  logGitHubAuthHints,
} from "../github-client.js";
import { getListedFileBuffer, listDirectoryRecursive, withSemaphore } from "../github-utils.js";
import {
  assertLockedContentHashMatches,
  computeInstallContentHash,
  RULESYNC_CONTENT_HASH_REGEX,
} from "../install-content-hash.js";
import { findLockedCommitProblem } from "../source-lock-pin.js";
import {
  type ApmLock,
  type ApmLockDependency,
  createEmptyApmLock,
  findApmLockDependency,
  readApmLock,
  writeApmLock,
} from "./apm-lock.js";
import { type ApmDependency, readApmManifest } from "./apm-manifest.js";

/** APM compatibility marker written into `apm_version` when rulesync writes a lockfile. */
const RULESYNC_APM_COMPAT_VERSION = "rulesync-compat/0.1";

/**
 * Primitives the first iteration deploys. Ordered by scan priority.
 * Each entry maps a package-relative source directory (rooted at the
 * dependency's `path` if given, else the repo root) to the on-disk
 * deployment directory. This matches the default APM layout when the
 * github-copilot host is present.
 */
const APM_PRIMITIVES: Array<{ sourceDir: string; deployDir: string; packageType: string }> = [
  {
    sourceDir: ".apm/instructions",
    deployDir: ".github/instructions",
    packageType: "apm_package",
  },
  {
    sourceDir: ".apm/skills",
    deployDir: ".github/skills",
    packageType: "apm_package",
  },
];

/** One file a dependency deploys: its project-relative path and its content. */
type ApmDeployment = { path: string; content: Buffer };

export type ApmInstallOptions = {
  /** Force re-resolve all refs, ignoring the lockfile. */
  update?: boolean;
  /** Fail if the lockfile is missing or out of sync (for CI). */
  frozen?: boolean;
  /** GitHub token for private repositories. */
  token?: string;
};

export type ApmInstallResult = {
  dependenciesProcessed: number;
  deployedFileCount: number;
  failedDependencyCount: number;
};

/**
 * Entry point for `rulesync install --mode apm`. Reads `apm.yml`, resolves
 * every declared APM dependency, fetches the subset of primitives rulesync
 * currently understands (Instructions and Skills), and updates `rulesync-apm.lock.yaml`.
 */
export async function installApm(params: {
  projectRoot: string;
  options?: ApmInstallOptions;
  logger: Logger;
}): Promise<ApmInstallResult> {
  const { projectRoot, options = {}, logger } = params;

  const manifest = await readApmManifest(projectRoot);
  if (manifest.dependencies.length === 0) {
    logger.warn("apm.yml has no dependencies.apm entries. Nothing to install.");
    return { dependenciesProcessed: 0, deployedFileCount: 0, failedDependencyCount: 0 };
  }

  const existingLock = await readApmLock(projectRoot);
  if (options.frozen) {
    assertFrozenLockCoversManifest({ existingLock, dependencies: manifest.dependencies });
  }

  const token = GitHubClient.resolveToken(options.token);
  const client = new GitHubClient({ token });
  const semaphore = new Semaphore(FETCH_CONCURRENCY_LIMIT);

  const newLock: ApmLock = createEmptyApmLock({
    apmVersion: existingLock?.apm_version ?? RULESYNC_APM_COMPAT_VERSION,
    existingLock,
  });

  // Dependencies are independent, so install them in parallel. The within-dep
  // tree walk is already rate-limited by the shared FETCH_CONCURRENCY_LIMIT
  // semaphore, so top-level parallelism is bounded naturally.
  //
  // Semantics:
  //   frozen=true  — any failure aborts the whole install (Promise.all
  //                   rejects on the first rejection).
  //   frozen=false — each dep's promise resolves to a result object so that
  //                   one failing dep does not abort the others.
  type DepResult =
    | {
        status: "ok";
        lockEntry: ApmLockDependency;
        deployedCount: number;
        pendingWrites: ApmDeployment[];
      }
    | { status: "failed"; previous: ApmLockDependency | undefined };

  const frozen = options.frozen ?? false;

  const runOne = async (dep: ApmDependency): Promise<DepResult> => {
    const installed = await installDependency({
      dep,
      client,
      semaphore,
      projectRoot,
      existingLock,
      frozen,
      update: options.update ?? false,
      logger,
    });
    return {
      status: "ok",
      lockEntry: installed.lockEntry,
      deployedCount: installed.deployedFiles.length,
      pendingWrites: installed.pendingWrites,
    };
  };

  const results: DepResult[] = frozen
    ? await Promise.all(
        manifest.dependencies.map((dep) =>
          runOne(dep).catch((error: unknown) => {
            // GitHub's own error ("Not found") names no dependency.
            if (!(error instanceof GitHubClientError)) throw error;
            throw new Error(
              `Failed to install apm dependency "${dep.gitUrl}": ${formatError(error)}`,
              { cause: error },
            );
          }),
        ),
      )
    : await Promise.all(
        manifest.dependencies.map(async (dep): Promise<DepResult> => {
          try {
            return await runOne(dep);
          } catch (error) {
            logger.error(`Failed to install apm dependency "${dep.gitUrl}": ${formatError(error)}`);
            if (error instanceof GitHubClientError) {
              logGitHubAuthHints({ error, logger });
            }
            // Preserve the prior lock entry for failed deps so that a
            // transient network error does not destroy a previously pinned
            // commit SHA. We return it rather than pushing here so that the
            // post-loop pushes preserved entries in manifest order, not in
            // promise-completion order.
            const previous = existingLock
              ? findApmLockDependency(existingLock, canonicalRepoUrl(dep))
              : undefined;
            return { status: "failed", previous };
          }
        }),
      );

  // Under --frozen every dependency deferred its writes until its hash check
  // passed. Every target of every dependency is checked before any is
  // written, so a dependency rejected late (a failed hash check, a symbolic
  // link) does not leave the files of the dependencies before it on disk.
  if (frozen) {
    await writeFrozenApmDeployments({
      projectRoot,
      deployments: results.flatMap((result) =>
        result.status === "ok" ? result.pendingWrites : [],
      ),
    });
  }

  let totalDeployed = 0;
  let failedCount = 0;
  // Iterate in manifest order to keep the lockfile deterministic regardless
  // of promise-completion timing.
  for (const result of results) {
    if (result.status === "ok") {
      newLock.dependencies.push(result.lockEntry);
      totalDeployed += result.deployedCount;
    } else {
      failedCount += 1;
      if (result.previous) {
        newLock.dependencies.push(result.previous);
      }
    }
  }

  // Remove files that were deployed by a previous install but are no longer
  // part of any current dependency's deployed_files. Without this, stale
  // artifacts would accumulate on disk forever as upstream content changes.
  //
  // SECURITY: `deployed_files` is only schema-validated as `v.array(v.string())`,
  // so a hostile lockfile (planted in a repo and processed by CI) could try
  // to make us `removeFile("../../etc/passwd")`. We defense-in-depth guard
  // each entry: (a) reject absolute paths and `..` segments by shape, then
  // (b) run `checkPathTraversal` for the canonical check used on the write
  // path. Offending entries are skipped with a warn log rather than fatal so
  // that a single bad row cannot brick the install.
  if (existingLock) {
    await removeStaleApmFiles({ existingLock, newLock, projectRoot, logger });
  }

  // Always rewrite the lockfile (except under --frozen, which is a verify-only
  // mode). Even on a partially successful install we persist the union of
  // newly pinned entries and preserved previous entries so that first-ever
  // runs with mixed results still record the successful pins.
  if (!frozen) {
    newLock.generated_at = new Date().toISOString();
    await writeApmLock({ projectRoot, lock: newLock });
    if (failedCount === 0) {
      logger.debug("rulesync-apm.lock.yaml updated.");
    } else {
      logger.warn(
        `rulesync-apm.lock.yaml written with partially successful installs (${failedCount} dep(s) failed).`,
      );
    }
  }

  return {
    dependenciesProcessed: manifest.dependencies.length,
    deployedFileCount: totalDeployed,
    failedDependencyCount: failedCount,
  };
}

/**
 * Frozen-mode validation: the lockfile must exist, cover every manifest
 * dependency, and not have drifted from any declared `ref`. Throws with
 * remediation guidance on the first failing check (preserving the original
 * order: missing-lock, missing-entries, then ref drift).
 */
function assertFrozenLockCoversManifest(params: {
  existingLock: ApmLock | null;
  dependencies: ApmDependency[];
}): asserts params is { existingLock: ApmLock; dependencies: ApmDependency[] } {
  const { existingLock, dependencies } = params;
  if (!existingLock) {
    throw new Error(
      "Frozen install failed: rulesync-apm.lock.yaml is missing. Run 'rulesync install --mode apm' to create it.",
    );
  }
  const missing = dependencies.filter(
    (dep) => !findApmLockDependency(existingLock, canonicalRepoUrl(dep)),
  );
  if (missing.length > 0) {
    const names = missing.map((d) => d.gitUrl).join(", ");
    throw new Error(
      `Frozen install failed: rulesync-apm.lock.yaml is missing entries for: ${names}. Run 'rulesync install --mode apm' to update the lockfile.`,
    );
  }
  // Detect manifest drift: when the user edited `ref` in apm.yml without
  // re-running install, the locked ref no longer matches the declared one.
  // In frozen mode we refuse rather than silently install the locked SHA.
  const drifted = dependencies.filter((dep) => {
    if (dep.ref === undefined) return false;
    const locked = findApmLockDependency(existingLock, canonicalRepoUrl(dep));
    return locked?.resolved_ref !== undefined && locked.resolved_ref !== dep.ref;
  });
  if (drifted.length > 0) {
    const names = drifted
      .map((d) => {
        const locked = findApmLockDependency(existingLock, canonicalRepoUrl(d));
        return `${d.gitUrl} (manifest=${d.ref}, lock=${locked?.resolved_ref})`;
      })
      .join(", ");
    throw new Error(
      `Frozen install failed: manifest ref does not match rulesync-apm.lock.yaml for: ${names}. Run 'rulesync install --mode apm' to update the lockfile.`,
    );
  }
}

/**
 * Remove files that a previous install deployed but that are no longer part of
 * any current dependency's `deployed_files`. Each entry is path-traversal
 * hardened (shape check + `checkPathTraversal`), must lie under one of the
 * `APM_PRIMITIVES` deploy directories, and is removed without following a
 * symbolic link (a stale entry that is itself a link is unlinked). Offending
 * rows are skipped with a warn log rather than fatal.
 */
async function removeStaleApmFiles(params: {
  existingLock: ApmLock;
  newLock: ApmLock;
  projectRoot: string;
  logger: Logger;
}): Promise<void> {
  const { existingLock, newLock, projectRoot, logger } = params;
  const newDeployedFiles = new Set(newLock.dependencies.flatMap((d) => d.deployed_files));
  const toDelete: string[] = [];
  for (const prev of existingLock.dependencies) {
    for (const deployed of prev.deployed_files) {
      if (!newDeployedFiles.has(deployed)) {
        toDelete.push(deployed);
      }
    }
  }
  for (const relativePath of toDelete) {
    if (posix.isAbsolute(relativePath) || relativePath.split(/[/\\]/).includes("..")) {
      logger.warn(`Refusing to remove stale apm file with suspicious path: "${relativePath}".`);
      continue;
    }
    // Only files under a directory this install deploys to are ever removed:
    // a lockfile committed to the repository could otherwise name any file of
    // the checkout, such as `.git/HEAD`.
    if (!APM_PRIMITIVES.some(({ deployDir }) => relativePath.startsWith(`${deployDir}/`))) {
      logger.warn(
        `Refusing to remove stale apm file outside the apm deploy directories: "${relativePath}".`,
      );
      continue;
    }
    try {
      checkPathTraversal({ relativePath, intendedRootDir: projectRoot });
    } catch {
      logger.warn(`Refusing to remove stale apm file outside projectRoot: "${relativePath}".`);
      continue;
    }
    const absolute = join(projectRoot, relativePath);
    // checkPathTraversal is textual only: a symbolic link already inside the
    // project could still lead the removal elsewhere. A stale entry that is
    // itself a link is unlinked without following it.
    try {
      await removeFileWithoutFollowingSymlinks({ rootPath: projectRoot, targetPath: absolute });
    } catch (error) {
      logger.warn(
        error instanceof PathOutsideRootError
          ? `Refusing to remove stale apm file "${relativePath}": ${error.message}`
          : `Skipping removal of stale apm file "${relativePath}": ${formatError(error)}`,
      );
      continue;
    }
    logger.debug(`Removed stale apm file: ${relativePath}`);
  }
}

async function installDependency(params: {
  dep: ApmDependency;
  client: GitHubClient;
  semaphore: Semaphore;
  projectRoot: string;
  existingLock: ApmLock | null;
  frozen: boolean;
  update: boolean;
  logger: Logger;
}): Promise<{
  lockEntry: ApmLockDependency;
  deployedFiles: string[];
  pendingWrites: ApmDeployment[];
}> {
  const { dep, client, semaphore, projectRoot, existingLock, frozen, update, logger } = params;
  const repoUrl = canonicalRepoUrl(dep);
  const locked = existingLock ? findApmLockDependency(existingLock, repoUrl) : undefined;

  const { resolvedRef, resolvedSha } = await resolveApmDependencyRef({
    dep,
    locked: update ? undefined : locked,
    client,
    repoUrl,
    frozen,
    logger,
  });

  // Collect (path, content) pairs before writing to disk. This lets us hash
  // them up-front and, under --frozen, refuse to overwrite good files with
  // tampered bytes. Under non-frozen we still write as we go for incremental
  // progress feedback on large dep trees.
  const deployed: ApmDeployment[] = [];
  for (const primitive of APM_PRIMITIVES) {
    const remoteBase = dep.path
      ? toPosixPath(posix.join(dep.path, primitive.sourceDir))
      : primitive.sourceDir;
    const files = await listPrimitiveFiles({
      client,
      semaphore,
      owner: dep.owner,
      repo: dep.repo,
      ref: resolvedSha,
      remoteBase,
      logger,
    });
    if (files.length === 0) continue;

    await collectPrimitiveDeployments({
      dep,
      client,
      semaphore,
      projectRoot,
      primitive,
      remoteBase,
      files,
      resolvedSha,
      repoUrl,
      frozen,
      deployed,
      logger,
    });
  }

  deployed.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const deployedFiles = deployed.map((d) => d.path);
  const contentHash = computeInstallContentHash(deployed);

  assertFrozenContentHashMatches({ frozen, locked, deployed, contentHash, repoUrl, logger });

  const lockEntry: ApmLockDependency = {
    repo_url: repoUrl,
    resolved_commit: resolvedSha,
    resolved_ref: resolvedRef,
    depth: 1,
    package_type: "apm_package",
    content_hash: contentHash,
    deployed_files: deployedFiles,
  };
  if (dep.path) {
    lockEntry.virtual_path = dep.path;
  }

  logger.info(`Installed ${deployedFiles.length} file(s) from ${repoUrl}@${shortSha(resolvedSha)}`);

  // Under --frozen nothing was written yet: the caller writes every
  // dependency's files at once, after all of them passed their checks.
  return { lockEntry, deployedFiles, pendingWrites: frozen ? deployed : [] };
}

/**
 * Write the deployments every dependency deferred under --frozen, checking
 * every target for a symbolic link before writing any of them.
 */
async function writeFrozenApmDeployments(params: {
  projectRoot: string;
  deployments: ApmDeployment[];
}): Promise<void> {
  const { projectRoot, deployments } = params;
  for (const { path: deployRelative } of deployments) {
    await assertNoSymlinkBelowRoot({
      rootPath: projectRoot,
      targetPath: join(projectRoot, deployRelative),
    });
  }
  for (const { path: deployRelative, content } of deployments) {
    await writeApmFile({ projectRoot, deployRelative, content });
  }
}

/**
 * Resolve the commit a dependency is installed from: the locked commit when
 * the lock pins one for the ref the manifest declares (the default branch when
 * it declares none), otherwise the ref's current commit.
 *
 * The ref the locked commit is checked against comes from the manifest or the
 * repository, never from the lock alone, and the locked commit must still be
 * part of that ref's history in this very repository, as in gh mode (see
 * {@link findLockedCommitProblem}).
 */
async function resolveApmDependencyRef(params: {
  dep: ApmDependency;
  locked: ApmLockDependency | undefined;
  client: GitHubClient;
  repoUrl: string;
  frozen: boolean;
  logger: Logger;
}): Promise<{ resolvedRef: string; resolvedSha: string }> {
  const { dep, locked, client, repoUrl, frozen, logger } = params;
  const declaredRef = dep.ref ?? (await client.getDefaultBranch(dep.owner, dep.repo));
  if (locked?.resolved_commit && locked.resolved_ref) {
    const pinError = ({ detail, cause }: { detail: string; cause?: unknown }): Error =>
      new Error(
        `rulesync-apm.lock.yaml pins ${repoUrl} to ${locked.resolved_commit} (ref ${locked.resolved_ref}), but ${detail}. Run 'rulesync install --mode apm --update' to re-resolve it.`,
        cause === undefined ? undefined : { cause },
      );
    if (locked.resolved_ref === declaredRef) {
      const problem = await findLockedCommitProblem({
        client,
        owner: dep.owner,
        repo: dep.repo,
        commit: locked.resolved_commit,
        ref: declaredRef,
        pin: `rulesync-apm.lock.yaml pins ${repoUrl} to`,
      });
      if (problem !== undefined) {
        throw pinError(problem);
      }
      logger.debug(`Using locked commit for ${repoUrl}: ${locked.resolved_commit}`);
      return { resolvedRef: declaredRef, resolvedSha: locked.resolved_commit };
    }
    if (frozen) {
      throw pinError({ detail: `the ref to install is ${declaredRef}` });
    }
    logger.debug(
      `Locked ref "${locked.resolved_ref}" for ${repoUrl} differs from "${declaredRef}"; re-resolving.`,
    );
  }
  const resolvedSha = await client.resolveRefToSha(dep.owner, dep.repo, declaredRef);
  logger.debug(`Resolved ${repoUrl} ref "${declaredRef}" -> ${resolvedSha}`);
  return { resolvedRef: declaredRef, resolvedSha };
}

/**
 * Fetch and validate the files for a single primitive directory, appending the
 * deployable (path, content) pairs to `deployed`. Oversized or out-of-bounds
 * files are skipped with a warn log; under non-frozen mode bytes are written to
 * disk as they are collected.
 */
async function collectPrimitiveDeployments(params: {
  dep: ApmDependency;
  client: GitHubClient;
  semaphore: Semaphore;
  projectRoot: string;
  primitive: (typeof APM_PRIMITIVES)[number];
  remoteBase: string;
  files: GitHubFileEntry[];
  resolvedSha: string;
  repoUrl: string;
  frozen: boolean;
  deployed: ApmDeployment[];
  logger: Logger;
}): Promise<void> {
  const {
    dep,
    client,
    semaphore,
    projectRoot,
    primitive,
    remoteBase,
    files,
    resolvedSha,
    repoUrl,
    frozen,
    deployed,
    logger,
  } = params;

  for (const file of files) {
    if (file.size > MAX_FILE_SIZE) {
      logger.warn(
        `Skipping "${file.path}" from ${repoUrl}: ${formatMegabytes(file.size)}MB exceeds ${MAX_FILE_SIZE_MB}MB limit.`,
      );
      continue;
    }
    const relativeToBase = posix.relative(remoteBase, toPosixPath(file.path));
    if (!relativeToBase || relativeToBase.startsWith("..") || posix.isAbsolute(relativeToBase)) {
      logger.warn(`Skipping "${file.path}" from ${repoUrl}: resolved outside of "${remoteBase}".`);
      continue;
    }
    const deployRelative = toPosixPath(join(primitive.deployDir, relativeToBase));
    checkPathTraversal({
      relativePath: deployRelative,
      intendedRootDir: projectRoot,
    });
    let content: Buffer;
    try {
      content = await withSemaphore(semaphore, () =>
        getListedFileBuffer({ client, owner: dep.owner, repo: dep.repo, file, ref: resolvedSha }),
      );
    } catch (error) {
      if (!(error instanceof GitHubFileTooLargeError)) {
        throw error;
      }
      const reason = `${formatMegabytes(error.size)}MB exceeds ${MAX_FILE_SIZE_MB}MB limit`;
      // A skill is nothing without its SKILL.md.
      if (/^[^/]+\/SKILL\.md$/.test(relativeToBase)) {
        throw new Error(`Cannot install the skill of "${file.path}" from ${repoUrl}: ${reason}.`, {
          cause: error,
        });
      }
      logger.warn(`Skipping "${file.path}" from ${repoUrl}: ${reason}.`);
      continue;
    }
    // The tree-listing size can lie (LFS pointers, filter-driver output),
    // so enforce the cap on the fetched bytes as well.
    const byteLength = content.length;
    if (byteLength > MAX_FILE_SIZE) {
      logger.warn(
        `Skipping "${file.path}" from ${repoUrl}: fetched ${formatMegabytes(byteLength)}MB exceeds ${MAX_FILE_SIZE_MB}MB limit.`,
      );
      continue;
    }
    deployed.push({ path: deployRelative, content });
    if (!frozen) {
      await writeApmFile({ projectRoot, deployRelative, content });
    }
  }
}

/**
 * Write one deployed apm file, refusing a target reached through a symbolic
 * link below the project root. `checkPathTraversal` only checks the path
 * text, so a link committed to the project would otherwise redirect the
 * write — out of the project (`.github/instructions -> ~/.ssh`), or into a
 * sensitive file inside it (`.github/instructions/x.instructions.md ->
 * ../../.git/config`).
 */
async function writeApmFile(params: {
  projectRoot: string;
  deployRelative: string;
  content: Buffer;
}): Promise<void> {
  const { projectRoot, deployRelative, content } = params;
  const targetPath = join(projectRoot, deployRelative);
  await assertNoSymlinkBelowRoot({ rootPath: projectRoot, targetPath });
  await writeFileBuffer(targetPath, content);
}

/**
 * Verify integrity against the lockfile when running frozen and the prior
 * lock recorded a hash rulesync itself wrote. A mismatch means either the
 * upstream content moved under the same SHA (unlikely with git) or someone
 * tampered with the lockfile / deployed files. We do this *before* writing
 * anything to disk under --frozen so that tampered bytes never hit the
 * filesystem.
 *
 * If the recorded hash does not match the rulesync format (e.g. the
 * lockfile was produced by the upstream `apm` CLI which writes a different
 * shape), we skip the integrity check rather than fail — the commit SHA
 * pin is still enforced, and this preserves interop for users migrating
 * from `apm` to `rulesync install --mode apm`.
 */
function assertFrozenContentHashMatches(params: {
  frozen: boolean;
  locked: ApmLockDependency | undefined;
  deployed: readonly ApmDeployment[];
  contentHash: string;
  repoUrl: string;
  logger: Logger;
}): void {
  const { frozen, locked, deployed, contentHash, repoUrl, logger } = params;
  if (frozen && locked?.content_hash) {
    if (RULESYNC_CONTENT_HASH_REGEX.test(locked.content_hash)) {
      assertLockedContentHashMatches({
        files: deployed,
        contentHash,
        lockedContentHash: locked.content_hash,
        subject: repoUrl,
        installCommand: "rulesync install --mode apm",
      });
    } else {
      logger.debug(
        `Skipping content_hash integrity check for ${repoUrl}: recorded hash "${locked.content_hash}" was not written by rulesync.`,
      );
    }
  }
}

async function listPrimitiveFiles(params: {
  client: GitHubClient;
  semaphore: Semaphore;
  owner: string;
  repo: string;
  ref: string;
  remoteBase: string;
  logger: Logger;
}): Promise<GitHubFileEntry[]> {
  const { client, semaphore, owner, repo, ref, remoteBase, logger } = params;
  try {
    return await listDirectoryRecursive({
      client,
      owner,
      repo,
      path: remoteBase,
      ref,
      semaphore,
    });
  } catch (error) {
    if (error instanceof GitHubClientError && error.statusCode === 404) {
      logger.debug(`No ${remoteBase}/ in ${owner}/${repo}, skipping.`);
      return [];
    }
    throw error;
  }
}

/**
 * Canonical repo_url written into the lockfile. We always use the HTTPS form
 * without a trailing `.git` so that lock files round-trip deterministically
 * regardless of whether the manifest referenced the repo with or without
 * the suffix.
 */
function canonicalRepoUrl(dep: ApmDependency): string {
  return `https://github.com/${dep.owner}/${dep.repo}`;
}

function shortSha(sha: string): string {
  return sha.substring(0, 7);
}
