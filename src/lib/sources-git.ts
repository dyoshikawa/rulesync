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

/** The commit a git source is fetched at, and the ref whose history must hold it. */
type GitFetchRef = {
  requestedRef: string | undefined;
  resolvedSha: string;
  /**
   * The ref `resolvedSha` must be the tip of, or an ancestor of: the declared
   * `ref`, or the remote's default branch. It comes from the manifest or the
   * remote, never from the lock, which is as easy to edit as the commit it
   * pins. `undefined` for a locked commit of a source that declares no ref:
   * the default branch is only asked for once the source has to be fetched.
   */
  historyRef: string | undefined;
  /** Whether `resolvedSha` was read from the lockfile rather than resolved now. */
  fromLock: boolean;
};

/**
 * Resolve a git-transport source's ref to a commit SHA, preferring the locked
 * SHA for deterministic fetches. The locked path may leave `requestedRef`
 * unset (a legacy entry without it); {@link ensureGitRequestedRef} fills it in
 * lazily so a reusable lock entry needs no network call.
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
    const requestedRef = locked.requestedRef ?? sourceEntry.ref;
    // The clone uses `historyRef`, but a malformed locked ref is still refused
    // rather than written back to the lockfile.
    if (requestedRef) {
      validateRef(requestedRef);
    }
    return {
      requestedRef,
      resolvedSha: locked.resolvedRef,
      historyRef: sourceEntry.ref,
      fromLock: true,
    };
  }
  const resolved = await resolveGitSourceRef(sourceEntry);
  return { ...resolved, historyRef: resolved.requestedRef, fromLock: false };
}

/**
 * Resolve `requestedRef` lazily (deferred from the locked path to avoid
 * unnecessary network calls) by falling back to the default branch, which a
 * frozen install refuses.
 */
async function ensureGitRequestedRef(params: {
  url: string;
  fetchRef: GitFetchRef;
  frozen: boolean;
}): Promise<GitFetchRef & { requestedRef: string }> {
  const { url, fetchRef, frozen } = params;
  const { requestedRef } = fetchRef;
  if (requestedRef) {
    return { ...fetchRef, requestedRef };
  }
  if (frozen) {
    throw new Error(
      `Frozen install failed: lockfile entry for "${redactSourceForLog(url)}" is missing requestedRef. Run 'rulesync install' to update the lockfile.`,
    );
  }
  const defaultRef = await resolveDefaultRef(url);
  return {
    requestedRef: defaultRef.ref,
    resolvedSha: defaultRef.sha,
    historyRef: defaultRef.ref,
    fromLock: false,
  };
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
  fetchRef: GitFetchRef;
  path: string;
  logger: Logger;
}): Promise<GitSkillFile[]> {
  const { url, fetchRef, path, logger } = params;
  const historyRef = fetchRef.historyRef ?? (await resolveDefaultRef(url)).ref;
  try {
    return await fetchSkillFiles({
      url,
      ref: historyRef,
      resolvedRef: fetchRef.resolvedSha,
      skillsPath: path,
      logger,
    });
  } catch (error) {
    if (fetchRef.fromLock && error instanceof GitCommitNotInHistoryError) {
      throw new Error(
        `${RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH} pins ${redactSourceForLog(url)} to ${fetchRef.resolvedSha}, but that commit is not in the history of ${quoteForLog(historyRef)}. Run 'rulesync install --update' to re-resolve it.`,
        { cause: error },
      );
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
  logger: Logger;
}): Promise<{ count: number; fetchedNames: string[]; updatedLock: SourcesLock }> {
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
    return { count: 0, fetchedNames: lockedNames, updatedLock: lock };
  }
  const fetchRef = await ensureGitRequestedRef({ url, fetchRef: lockedOrResolved, frozen });
  const { requestedRef, resolvedSha: resolvedRef } = fetchRef;
  const files = await fetchGitFilesAtRef({
    url,
    fetchRef,
    path: resolveFileFeatureSourcePath(sourceEntry, feature),
    logger,
  });
  const remoteFiles = selectDeclaredFiles({
    feature,
    sourceEntry,
    candidates: files.filter((file) => getFirstPathSeparatorIndex(file.relativePath) === -1),
    getFileName: (file) => file.relativePath,
  }).map(({ candidate, name }) => ({ name, content: candidate.content }));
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
  logger: Logger;
}): Promise<{ skillCount: number; fetchedSkillNames: string[]; updatedLock: SourcesLock }> {
  const {
    sourceEntry,
    lockKey,
    projectRoot,
    localSkillNames,
    alreadyFetchedSkillNames,
    updateSources,
    frozen,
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
    return { skillCount: 0, fetchedSkillNames: lockedSkillNames, updatedLock: lock };
  }

  const fetchRef = await ensureGitRequestedRef({ url, fetchRef: lockedOrResolved, frozen });
  const { requestedRef, resolvedSha } = fetchRef;

  const skillFilter = sourceEntry.skills ?? ["*"];
  const isWildcard = isWildcardSelection(skillFilter);
  const remoteFiles = await fetchGitFilesAtRef({
    url,
    fetchRef,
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
  };
}

// ---------------------------------------------------------------------------
// npm transport (EXPERIMENTAL)
// ---------------------------------------------------------------------------
