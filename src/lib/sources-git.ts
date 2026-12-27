import { join } from "node:path";

import type { SourceEntry } from "../config/config.js";
import {
  RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH,
  RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH,
} from "../constants/rulesync-paths.js";
import { quoteForLog } from "../utils/control-characters.js";
import type { Logger } from "../utils/logger.js";
import {
  fetchSkillFiles,
  GitCommitNotInHistoryError,
  type GitSkillFile,
  resolveDefaultRef,
  resolveRefTarget,
  resolveRefToSha,
  validateRef,
} from "./git-client.js";
import { redactSourceForLog } from "./source-credentials.js";
import {
  assertMatchingFilesFound,
  assertMatchingSkillsFound,
  buildFileLockUpdate,
  buildLockUpdate,
  canReuseLockedFiles,
  canReuseLockedSkills,
  cleanPreviousCuratedSkills,
  getCuratedFileFeatureRelativeDirPath,
  getFirstPathSeparatorIndex,
  groupRemoteFilesBySkillRoot,
  isWildcardSelection,
  lockedRefMatchesDeclared,
  normalizeRuleSelection,
  normalizeSkillSelection,
  replaceCuratedFiles,
  resolveFileFeaturePath,
  resolveFileFeatureSourcePath,
  resolveSkillsPath,
  resolveSkillsSourcePath,
  selectDeclaredFiles,
  shouldSkipSkill,
  type VerifiedSha,
  writeSkillAndComputeIntegrity,
} from "./sources-artifacts.js";
import {
  type LockedSkill,
  type LockedSource,
  type SourceFileFeature,
  type SourcesLock,
  getLockedFileNames,
  getLockedSkillNames,
  getLockedSource,
} from "./sources-lock.js";

/**
 * Resolve a git-transport source to the commit it points at now: the declared
 * `ref`, or the remote's default branch when none is declared. Used by
 * `install --update` (and unlocked installs) and by `install --outdated`.
 */
export async function resolveGitSourceRef(
  sourceEntry: SourceEntry,
): Promise<{ requestedRef: string; resolvedSha: string }> {
  if (sourceEntry.ref) {
    return {
      requestedRef: sourceEntry.ref,
      resolvedSha: await resolveRefToSha(sourceEntry.source, sourceEntry.ref),
    };
  }
  const defaultRef = await resolveDefaultRef(sourceEntry.source);
  return { requestedRef: defaultRef.ref, resolvedSha: defaultRef.sha };
}

/**
 * The commit a git source is fetched at: the lockfile's, or the one its ref
 * points at now.
 */
type GitFetchRef =
  | { fromLock: false; requestedRef: string; resolvedSha: string }
  | {
      fromLock: true;
      /** The ref the lock entry was recorded for, if it says. */
      lockedRef: string | undefined;
      /** The ref the manifest declares, if any. */
      declaredRef: string | undefined;
      resolvedSha: string;
    };

/**
 * Resolve a git-transport source's ref to a commit SHA, preferring the locked
 * SHA for deterministic fetches. A locked commit needs no network call here,
 * so a reusable lock entry is reused offline; {@link settleGitFetchTarget}
 * checks it once the source has to be fetched.
 */
async function resolveGitFetchRef(params: {
  sourceEntry: SourceEntry;
  locked: LockedSource | undefined;
  updateSources: boolean;
}): Promise<GitFetchRef> {
  const { sourceEntry, locked, updateSources } = params;
  if (
    locked &&
    !updateSources &&
    lockedRefMatchesDeclared({ locked, declaredRef: sourceEntry.ref })
  ) {
    // A malformed locked ref is still refused, although only a ref from the
    // manifest or the remote is cloned and recorded.
    if (locked.requestedRef) {
      validateRef(locked.requestedRef);
    }
    return {
      fromLock: true,
      lockedRef: locked.requestedRef,
      declaredRef: sourceEntry.ref,
      resolvedSha: locked.resolvedRef,
    };
  }
  return { fromLock: false, ...(await resolveGitSourceRef(sourceEntry)) };
}

/** What a git source is fetched at, settled before anything is fetched. */
type GitFetchTarget = {
  /**
   * The ref cloned, whose history must hold `resolvedSha`, and recorded in the
   * lockfile: the declared `ref`, or the remote's default branch. It comes
   * from the manifest or the remote, never from the lock, which is as easy to
   * edit as the commit it pins.
   */
  requestedRef: string;
  resolvedSha: string;
  /** For a locked commit, the commit `requestedRef` points at now. */
  refTip: string | undefined;
  /** Whether `resolvedSha` was read from the lockfile rather than resolved now. */
  fromLock: boolean;
};

function lockPinError(params: {
  url: string;
  resolvedSha: string;
  detail: string;
  cause?: unknown;
}): Error {
  const { url, resolvedSha, detail, cause } = params;
  return new Error(
    `${RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH} pins ${redactSourceForLog(url)} to ${resolvedSha}, but ${detail}. Run 'rulesync install --update' to re-resolve it.`,
    cause === undefined ? undefined : { cause },
  );
}

/**
 * Settle the ref a git source is cloned at and, for a locked commit, the
 * commit that ref points at now. Deferred from {@link resolveGitFetchRef} so
 * that a reusable lock entry needs no network call.
 *
 * A locked commit of a declared tag must be the tag's commit. One of a branch
 * (the declared one, or the default branch when none is declared) must be its
 * tip or one of its ancestors, which {@link fetchSkillFiles} checks. A legacy
 * lock entry that records no ref for a source that declares none is
 * re-resolved at the default branch, which a frozen install refuses.
 *
 * A commit an earlier feature of the source resolved or checked in this run
 * ({@link VerifiedSha}) is fetched at the ref that feature recorded.
 */
async function settleGitFetchTarget(params: {
  url: string;
  fetchRef: GitFetchRef;
  frozen: boolean;
  verifiedSha: VerifiedSha;
}): Promise<GitFetchTarget> {
  const { url, fetchRef, frozen, verifiedSha } = params;
  if (!fetchRef.fromLock) {
    return { ...fetchRef, refTip: undefined };
  }
  const { lockedRef, declaredRef, resolvedSha } = fetchRef;
  const recordedRef = lockedRef ?? declaredRef;
  if (resolvedSha === verifiedSha && recordedRef) {
    return { requestedRef: recordedRef, resolvedSha, refTip: undefined, fromLock: true };
  }
  if (declaredRef !== undefined) {
    const target = await resolveRefTarget(url, declaredRef);
    if (target.isTag && target.sha !== resolvedSha) {
      throw lockPinError({
        url,
        resolvedSha,
        detail: `the tag ${quoteForLog(declaredRef)} points at ${target.sha}`,
      });
    }
    return { requestedRef: declaredRef, resolvedSha, refTip: target.sha, fromLock: true };
  }
  if (!lockedRef) {
    if (frozen) {
      throw new Error(
        `Frozen install failed: lockfile entry for "${redactSourceForLog(url)}" is missing requestedRef. Run 'rulesync install' to update the lockfile.`,
      );
    }
    const defaultRef = await resolveDefaultRef(url);
    return {
      requestedRef: defaultRef.ref,
      resolvedSha: defaultRef.sha,
      refTip: undefined,
      fromLock: false,
    };
  }
  const defaultRef = await resolveDefaultRef(url);
  return { requestedRef: defaultRef.ref, resolvedSha, refTip: defaultRef.sha, fromLock: true };
}

/**
 * Fetch the files under `path` of a git source at the commit it resolved to.
 * The clone is made at the ref the manifest declares, or at the remote's
 * default branch when it declares none, and {@link fetchSkillFiles} refuses a
 * commit that is neither its tip nor one of its ancestors. A lockfile edited to
 * pin a commit that only a pull-request ref, or no ref, holds therefore
 * installs nothing, under `--frozen` too.
 */
async function fetchGitFilesAtRef(params: {
  url: string;
  target: GitFetchTarget;
  path: string;
  logger: Logger;
}): Promise<GitSkillFile[]> {
  const { url, target, path, logger } = params;
  try {
    return await fetchSkillFiles({
      url,
      ref: target.requestedRef,
      resolvedRef: target.resolvedSha,
      refTip: target.refTip,
      skillsPath: path,
      logger,
    });
  } catch (error) {
    if (target.fromLock && error instanceof GitCommitNotInHistoryError) {
      throw lockPinError({
        url,
        resolvedSha: target.resolvedSha,
        detail: `that commit is not in the history of ${quoteForLog(target.requestedRef)}`,
        cause: error,
      });
    }
    throw error;
  }
}

/**
 * Fetch one per-file feature (rules, commands or subagents) of a git source:
 * the Markdown files directly inside the feature's path, as selected, into the
 * feature's curated directory.
 */
export async function fetchFilesViaGit(params: {
  feature: SourceFileFeature;
  sourceEntry: SourceEntry;
  lockKey: string;
  projectRoot: string;
  lock: SourcesLock;
  localNames: Set<string>;
  alreadyFetchedNames: Set<string>;
  updateSources: boolean;
  forceRefetch: boolean;
  frozen: boolean;
  /** See {@link VerifiedSha}. */
  verifiedSha: VerifiedSha;
  logger: Logger;
}): Promise<{
  count: number;
  fetchedNames: string[];
  updatedLock: SourcesLock;
  verifiedSha: VerifiedSha;
}> {
  const {
    feature,
    sourceEntry,
    lockKey,
    projectRoot,
    lock,
    localNames,
    alreadyFetchedNames,
    updateSources,
    forceRefetch,
    frozen,
    verifiedSha,
    logger,
  } = params;
  const url = sourceEntry.source;
  const sourceKey = redactSourceForLog(url);
  const locked = getLockedSource(lock, lockKey);
  const lockedNames = locked ? getLockedFileNames(locked, feature) : [];
  const lockedOrResolved = await resolveGitFetchRef({ sourceEntry, locked, updateSources });
  const curatedDir = join(projectRoot, getCuratedFileFeatureRelativeDirPath(feature));
  if (
    locked &&
    lockedOrResolved.resolvedSha === locked.resolvedRef &&
    !updateSources &&
    !forceRefetch &&
    (await canReuseLockedFiles({
      feature,
      locked,
      sourceEntry,
      lockedNames,
      localNames,
      alreadyFetchedNames,
      curatedDir,
    }))
  ) {
    return { count: 0, fetchedNames: lockedNames, updatedLock: lock, verifiedSha };
  }
  const target = await settleGitFetchTarget({
    url,
    fetchRef: lockedOrResolved,
    frozen,
    verifiedSha,
  });
  const { requestedRef, resolvedSha: resolvedRef } = target;
  const files = await fetchGitFilesAtRef({
    url,
    target,
    path: resolveFileFeatureSourcePath(sourceEntry, feature),
    logger,
  });
  const remoteFiles = selectDeclaredFiles({
    feature,
    sourceEntry,
    candidates: files.filter((file) => getFirstPathSeparatorIndex(file.relativePath) === -1),
    getFileName: (file) => file.relativePath,
  }).map(({ candidate, name }) => ({ name, content: candidate.content.toString() }));
  const remoteNames = remoteFiles.map((file) => file.name);
  assertMatchingFilesFound({ feature, names: remoteNames, source: sourceKey });
  const fetchedFiles = await replaceCuratedFiles({
    feature,
    files: remoteFiles,
    curatedDir,
    locked,
    lockedNames,
    resolvedRef,
    sourceKey,
    localNames,
    alreadyFetchedNames,
    compareLockedIntegrity: !updateSources && !forceRefetch,
    frozen,
    logger,
  });
  const result = buildFileLockUpdate({
    feature,
    lock,
    lockKey,
    sourceKey,
    fetchedFiles,
    locked,
    requestedRef,
    resolvedRef,
    selection: normalizeRuleSelection(sourceEntry[feature] ?? []),
    path: resolveFileFeaturePath(sourceEntry, feature),
    resolvedNames: remoteNames,
    logger,
  });
  return {
    count: result.fetchedNames.length,
    fetchedNames: result.fetchedNames,
    updatedLock: result.updatedLock,
    verifiedSha: resolvedRef,
  };
}

/**
 * Fetch skills from a single source using git CLI (works with any git remote).
 */
export async function fetchSourceViaGit(params: {
  sourceEntry: SourceEntry;
  lockKey: string;
  projectRoot: string;
  lock: SourcesLock;
  localSkillNames: Set<string>;
  alreadyFetchedSkillNames: Set<string>;
  updateSources: boolean;
  frozen: boolean;
  /** See {@link VerifiedSha}. */
  verifiedSha: VerifiedSha;
  logger: Logger;
}): Promise<{
  skillCount: number;
  fetchedSkillNames: string[];
  updatedLock: SourcesLock;
  verifiedSha: VerifiedSha;
}> {
  const {
    sourceEntry,
    lockKey,
    projectRoot,
    localSkillNames,
    alreadyFetchedSkillNames,
    updateSources,
    frozen,
    verifiedSha,
    logger,
  } = params;
  const { lock } = params;
  const url = sourceEntry.source;
  const sourceKey = redactSourceForLog(url);
  const locked = getLockedSource(lock, lockKey);
  const lockedSkillNames = locked ? getLockedSkillNames(locked) : [];

  const lockedOrResolved = await resolveGitFetchRef({ sourceEntry, locked, updateSources });

  const curatedDir = join(projectRoot, RULESYNC_CURATED_SKILLS_RELATIVE_DIR_PATH);
  if (
    await canReuseLockedSkills({
      locked,
      resolvedSha: lockedOrResolved.resolvedSha,
      updateSources,
      frozen,
      sourceEntry,
      curatedDir,
      getAlreadyFetchedSkillNames: async () => alreadyFetchedSkillNames,
    })
  ) {
    return { skillCount: 0, fetchedSkillNames: lockedSkillNames, updatedLock: lock, verifiedSha };
  }

  const target = await settleGitFetchTarget({
    url,
    fetchRef: lockedOrResolved,
    frozen,
    verifiedSha,
  });
  const { requestedRef, resolvedSha } = target;

  const skillFilter = sourceEntry.skills ?? ["*"];
  const isWildcard = isWildcardSelection(skillFilter);
  const remoteFiles = await fetchGitFilesAtRef({
    url,
    target,
    path: resolveSkillsSourcePath(sourceEntry),
    logger,
  });

  const skillFileMap = groupRemoteFilesBySkillRoot({ remoteFiles, skillFilter, isWildcard });

  const allNames = [...skillFileMap.keys()];
  const filteredNames = isWildcard ? allNames : allNames.filter((n) => skillFilter.includes(n));
  assertMatchingSkillsFound({ skillNames: filteredNames, source: sourceKey });

  if (locked) {
    await cleanPreviousCuratedSkills({
      curatedDir,
      lockedSkillNames,
      protectedSkillNames: alreadyFetchedSkillNames,
      logger,
    });
  }

  const fetchedSkills: Record<string, LockedSkill> = {};
  for (const skillName of filteredNames) {
    if (
      shouldSkipSkill({
        skillName,
        sourceKey,
        localSkillNames,
        alreadyFetchedSkillNames,
        logger,
      })
    ) {
      continue;
    }

    fetchedSkills[skillName] = await writeSkillAndComputeIntegrity({
      skillName,
      files: skillFileMap.get(skillName) ?? [],
      curatedDir,
      locked,
      resolvedSha,
      sourceKey,
      frozen,
      logger,
    });
  }

  const result = buildLockUpdate({
    lock,
    lockKey,
    sourceKey,
    fetchedSkills,
    locked,
    requestedRef,
    resolvedSha,
    skillSelection: normalizeSkillSelection(skillFilter),
    skillsPath: resolveSkillsPath(sourceEntry),
    remoteSkillNames: filteredNames,
    logger,
  });
  return {
    skillCount: result.fetchedNames.length,
    fetchedSkillNames: result.fetchedNames,
    updatedLock: result.updatedLock,
    verifiedSha: resolvedSha,
  };
}

// ---------------------------------------------------------------------------
// npm transport (EXPERIMENTAL)
// ---------------------------------------------------------------------------
