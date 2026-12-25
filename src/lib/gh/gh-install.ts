import type { BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, join, posix } from "node:path";

import type { SourceEntry } from "../../config/config.js";
import {
  FETCH_CONCURRENCY_LIMIT,
  formatMegabytes,
  MAX_FILE_SIZE,
  MAX_FILE_SIZE_MB,
} from "../../constants/rulesync-paths.js";
import { Semaphore } from "../../utils/concurrency.js";
import { quoteForLog, stripControlCharacters } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import {
  assertNoSymlinkBelowRoot,
  checkPathTraversal,
  getHomeDirectory,
  isFileNotFoundError,
  isNotDirectoryError,
  PathOutsideRootError,
  readFileBuffer,
  removeFileWithoutFollowingSymlinks,
  SymlinkRefusedError,
  toPosixPath,
  writeFileBuffer,
  writeFileContent,
} from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import {
  GitHubClient,
  GitHubClientError,
  GitHubFileTooLargeError,
  logGitHubAuthHints,
} from "../github-client.js";
import {
  getListedFileBuffer,
  getListedFileContent,
  isGitHubNotFoundError,
  listDirectoryRecursive,
  withSemaphore,
} from "../github-utils.js";
import {
  assertLockedContentHashMatches,
  computeInstallContentHash,
  RULESYNC_CONTENT_HASH_REGEX,
} from "../install-content-hash.js";
import {
  redactSourceForLog,
  sourceHasCredentials,
  stripSourceCredentials,
} from "../source-credentials.js";
import { findCommitHistoryProblem, findLockedCommitProblem } from "../source-lock-pin.js";
import { parseSource } from "../source-parser.js";
import {
  injectSourceMetadata,
  prependSourceMetadata,
  readSkillFrontmatter,
} from "./gh-frontmatter.js";
import {
  createEmptyGhLock,
  findGhLockInstallation,
  type GhLock,
  type GhLockInstallation,
  readGhLock,
  writeGhLock,
} from "./gh-lock.js";
import { type GhAgent, GH_AGENTS, type GhScope, relativeInstallDirFor } from "./gh-paths.js";

const SKILLS_REMOTE_DIR = "skills";
const SKILL_FILE_NAME = "SKILL.md";

export type GhInstallOptions = {
  /** Force re-resolve all refs, ignoring the lockfile. */
  update?: boolean;
  /** Fail if the lockfile is missing or out of sync (for CI). */
  frozen?: boolean;
  /** GitHub token for private repositories. */
  token?: string;
};

export type GhInstallResult = {
  sourcesProcessed: number;
  installedSkillCount: number;
  failedSourceCount: number;
};

type ResolvedSource = {
  entry: SourceEntry;
  owner: string;
  repo: string;
  ref?: string;
  agent: GhAgent;
  scope: GhScope;
};

type DeployedFile = {
  /** Relative POSIX path under the install dir's scope root. Recorded in the lockfile. */
  relativeToScopeRoot: string;
  /** Absolute on-disk path where the bytes are written. */
  absolutePath: string;
  /** Text for a `SKILL.md`, which gets provenance injected; bytes for any other file. */
  content: string | Buffer;
  /**
   * Project root the write must not pass a symbolic link under. Unset for
   * user scope, where linking `~/.claude` into a dotfiles checkout is the
   * user's own, deliberate setup.
   */
  symlinkFreeRoot?: string;
};

type SkillInstallation = {
  installation: GhLockInstallation;
  deployed: DeployedFile[];
};

type SourceResult =
  | { status: "ok"; installations: SkillInstallation[] }
  | { status: "failed"; preserved: GhLockInstallation[] };

/**
 * Entry point for `rulesync install --mode gh`. Reads `sources` from
 * `rulesync.jsonc`, resolves each one against the GitHub API, and deploys
 * each discovered `skills/<name>/` tree under the agent-specific install
 * directory recorded by `resolveGhInstallDir`. Updates `rulesync-gh.lock.yaml`
 * to pin commits and per-skill content hashes.
 */
export async function installGh(params: {
  projectRoot: string;
  sources: SourceEntry[];
  options?: GhInstallOptions;
  logger: Logger;
}): Promise<GhInstallResult> {
  const { projectRoot, sources, options = {}, logger } = params;

  if (sources.length === 0) {
    return { sourcesProcessed: 0, installedSkillCount: 0, failedSourceCount: 0 };
  }

  // Pre-resolve every source's owner/repo + agent/scope defaults so the
  // frozen-mode coverage check below has a stable view of what installations
  // are required. We do not contact the API yet — that happens per-source.
  // GitHub is reached through the API with a token of its own, so credentials
  // in a source URL are never used. Each declaration is resolved without them
  // and then carries the `source` its lockfile entries are stored under, which
  // holds none either.
  const declaredSources = sources.map((entry) =>
    resolveGhSource({ ...entry, source: stripSourceCredentials(entry.source) }),
  );
  const storedLock = await readGhLock(projectRoot);
  const lockSources = resolveGhLockSources({
    sources,
    resolvedSources: declaredSources,
    lock: storedLock,
  });
  const resolvedSources: ResolvedSource[] = declaredSources.map((rs, index) => ({
    ...rs,
    entry: { ...rs.entry, source: lockSources[index] ?? rs.entry.source },
  }));

  const existingLock = migrateGhLockCredentials({
    lock: storedLock,
    sources,
    resolvedSources,
  });
  const frozen = options.frozen ?? false;
  const update = options.update ?? false;

  if (frozen && existingLock !== storedLock) {
    logger.warn(
      "rulesync-gh.lock.yaml has credentials in a source URL, and a frozen install does not rewrite it. Run 'rulesync install --mode gh' without --frozen to remove them from the lockfile.",
    );
  }

  if (frozen && !existingLock) {
    throw new Error(
      "Frozen install failed: rulesync-gh.lock.yaml is missing. Run 'rulesync install --mode gh' to create it.",
    );
  }

  if (frozen && existingLock) {
    assertFrozenLockCoversSources({ existingLock, resolvedSources });
  }

  const token = GitHubClient.resolveToken(options.token);
  const client = new GitHubClient({ token });
  const semaphore = new Semaphore(FETCH_CONCURRENCY_LIMIT);

  const newLock: GhLock = createEmptyGhLock({ existingLock });

  // Decided before any source is installed: the deployment overwrites the
  // files a release still ships, so only now do the files in the home
  // directory still show what the previous run wrote.
  const unchangedUserEntries = existingLock
    ? await collectUnchangedUserScopeEntries({
        lock: existingLock,
        resolvedSources,
        client,
        update,
        logger,
      })
    : new Map<GhLockInstallation, ConfirmUserScopePin>();

  const runOne = async (rs: ResolvedSource): Promise<SourceResult> => {
    const installations = await installSource({
      rs,
      client,
      semaphore,
      projectRoot,
      existingLock,
      frozen,
      update,
      logger,
    });
    return { status: "ok", installations };
  };

  const results: SourceResult[] = frozen
    ? await Promise.all(
        resolvedSources.map((rs) =>
          runOne(rs).catch((error: unknown) => {
            // GitHub's own error ("Not found") names no source.
            if (!(error instanceof GitHubClientError)) throw error;
            throw new Error(
              `Failed to install gh source "${redactSourceForLog(rs.entry.source)}": ${formatError(error)}`,
              { cause: error },
            );
          }),
        ),
      )
    : await Promise.all(
        resolvedSources.map(async (rs): Promise<SourceResult> => {
          try {
            return await runOne(rs);
          } catch (error) {
            logger.error(
              `Failed to install gh source "${redactSourceForLog(rs.entry.source)}": ${formatError(error)}`,
            );
            if (error instanceof GitHubClientError) {
              logGitHubAuthHints({ error, logger });
            }
            // Preserve all prior installations for this source so that a
            // transient error does not erase previously pinned commit SHAs.
            const preserved = existingLock
              ? existingLock.installations.filter(
                  (i) => i.source.toLowerCase() === rs.entry.source.toLowerCase(),
                )
              : [];
            return { status: "failed", preserved };
          }
        }),
      );

  if (frozen) {
    await writeDeferredFrozenFiles(results);
  }

  const { totalInstalled, failedCount } = aggregateSourceResults({ results, newLock });

  // Stale-file cleanup. Same hardening shape as apm-install.
  if (existingLock) {
    await removeStaleGhFiles({
      existingLock,
      newLock,
      projectRoot,
      unchangedUserEntries,
      logger,
    });
  }

  if (!frozen) {
    newLock.generated_at = new Date().toISOString();
    await writeGhLock({ projectRoot, lock: newLock });
    if (failedCount === 0) {
      logger.debug("rulesync-gh.lock.yaml updated.");
    } else {
      logger.warn(
        `rulesync-gh.lock.yaml written with partially successful installs (${failedCount} source(s) failed).`,
      );
    }
  }

  return {
    sourcesProcessed: sources.length,
    installedSkillCount: totalInstalled,
    failedSourceCount: failedCount,
  };
}

/**
 * The `source` each declaration's lockfile entries are stored under,
 * index-aligned with `sources`: the declared source without its URL
 * credentials.
 *
 * A version that stored the declared source whole told declarations of one
 * repository apart by their credentials. When several declarations with the
 * same agent and scope come down to the same source that way, one keeps it
 * and each other gets `#entry=2`, `#entry=3`, ... appended, so that every
 * declaration still has lock entries of its own. Declarations that were
 * spelled the same share a source, as they always did.
 *
 * Which declaration gets which source does not follow from the order of the
 * declarations alone, or reordering them would hand one declaration's entries
 * to another: a declaration first takes the source whose entries in the
 * lockfile were recorded for its `ref` (preferring the one with more of its
 * `skills`). Only what is left is given out by position, the declaration
 * without credentials first; so declarations that agree in every declared
 * field are told apart by their order, which is harmless, as their entries
 * are interchangeable.
 */
function resolveGhLockSources(params: {
  sources: SourceEntry[];
  resolvedSources: ResolvedSource[];
  lock: GhLock | null;
}): string[] {
  const { sources, resolvedSources, lock } = params;
  const installations = lock?.installations ?? [];
  // One group per stripped source, agent and scope; in it, one member per
  // spelling of the declared source, represented by its first declaration.
  type Member = { spelling: string; rs: ResolvedSource };
  const groups = new Map<string, Member[]>();
  const memberships = resolvedSources.map((rs, index) => {
    const spelling = (sources[index]?.source ?? rs.entry.source).toLowerCase();
    const groupKey = [rs.entry.source.toLowerCase(), rs.agent, rs.scope].join("\0");
    const members = groups.get(groupKey) ?? [];
    if (!members.some((member) => member.spelling === spelling)) {
      // The spelling without credentials is the stripped source itself.
      if (spelling === rs.entry.source.toLowerCase()) {
        members.unshift({ spelling, rs });
      } else {
        members.push({ spelling, rs });
      }
      groups.set(groupKey, members);
    }
    return { groupKey, spelling };
  });

  const assigned = new Map<string, Map<string, string>>();
  for (const [groupKey, members] of groups) {
    const base = members[0]?.rs.entry.source ?? "";
    const names = members.map((_, position) =>
      position === 0 ? base : `${base}#entry=${position + 1}`,
    );
    const bySpelling = new Map<string, string>();
    const taken = new Set<string>();
    if (members.length > 1) {
      for (const { spelling, rs } of members) {
        const recorded = installations.filter((i) => i.agent === rs.agent && i.scope === rs.scope);
        // Its entries are still stored under the source as it was declared:
        // the credential migration moves them, wherever this one ends up.
        if (
          recorded.some(
            (i) => i.source.toLowerCase() === spelling && spelling !== base.toLowerCase(),
          )
        ) {
          continue;
        }
        const wanted = rs.entry.skills;
        const score = (name: string): number => {
          const own = recorded.filter(
            (i) => i.source.toLowerCase() === name.toLowerCase() && i.requested_ref === rs.ref,
          );
          if (own.length === 0) {
            return 0;
          }
          return 1 + own.filter((i) => wanted === undefined || wanted.includes(i.skill)).length;
        };
        const best = names
          .filter((name) => !taken.has(name))
          .map((name) => ({ name, score: score(name) }))
          .filter((candidate) => candidate.score > 0)
          .toSorted((a, b) => b.score - a.score)[0];
        if (best !== undefined) {
          bySpelling.set(spelling, best.name);
          taken.add(best.name);
        }
      }
    }
    for (const { spelling } of members) {
      if (bySpelling.has(spelling)) {
        continue;
      }
      const name = names.find((candidate) => !taken.has(candidate)) ?? base;
      bySpelling.set(spelling, name);
      taken.add(name);
    }
    assigned.set(groupKey, bySpelling);
  }
  return resolvedSources.map((rs, index) => {
    const membership = memberships[index];
    return (
      (membership && assigned.get(membership.groupKey)?.get(membership.spelling)) ?? rs.entry.source
    );
  });
}

/**
 * The lockfile with no URL credentials in its `source` fields, which a version
 * that stored the declared source whole could leave there. Returns the same
 * object when no field changes.
 *
 * An entry stored under exactly the source a declaration spells (with the same
 * agent and scope) moves to that declaration's source. One that no declaration
 * spells is stale; it is marked as such rather than stripped, so that it is
 * not taken for the entry of a declaration of the same repository, and the
 * stale-file cleanup still sees it.
 */
function migrateGhLockCredentials(params: {
  lock: GhLock | null;
  sources: SourceEntry[];
  resolvedSources: ResolvedSource[];
}): GhLock | null {
  const { lock, sources, resolvedSources } = params;
  if (lock === null || !lock.installations.some((i) => sourceHasCredentials(i.source))) {
    return lock;
  }
  return {
    ...lock,
    installations: lock.installations.map((installation) => {
      if (!sourceHasCredentials(installation.source)) {
        return installation;
      }
      const index = sources.findIndex(
        (entry, i) =>
          entry.source.toLowerCase() === installation.source.toLowerCase() &&
          resolvedSources[i]?.agent === installation.agent &&
          resolvedSources[i]?.scope === installation.scope,
      );
      const source =
        resolvedSources[index]?.entry.source ??
        `${stripSourceCredentials(installation.source)}#stale`;
      return { ...installation, source };
    }),
  };
}

/**
 * Validate and normalize a single declared source into a ResolvedSource without
 * contacting the API. Rejects non-GitHub providers and the gh-unsupported
 * rulesync-mode-only fields, and applies the agent/scope defaults.
 */
function resolveGhSource(entry: SourceEntry): ResolvedSource {
  const parsed = parseSource(entry.source);
  if (parsed.provider !== "github") {
    throw new Error(
      `--mode gh only supports GitHub sources. "${redactSourceForLog(entry.source)}" resolves to provider "${parsed.provider}".`,
    );
  }
  // gh mode does not honor these rulesync-mode-only SourceEntry fields.
  // Silently dropping them would
  // surprise users migrating from --mode rulesync, so reject up-front
  // with a message that names the offending field.
  if (entry.transport !== undefined && entry.transport !== "github") {
    throw new Error(
      `--mode gh: field "transport" is not supported (got "${entry.transport}" for source "${redactSourceForLog(entry.source)}"). Drop the field or switch to --mode rulesync.`,
    );
  }
  if (entry.path !== undefined) {
    throw new Error(
      `--mode gh: field "path" is not supported for source "${redactSourceForLog(entry.source)}". The remote layout is fixed to "skills/<name>/SKILL.md".`,
    );
  }
  for (const [field, kind] of [
    ["rules", "rules"],
    ["rulesPath", "rules"],
    ["commands", "commands"],
    ["commandsPath", "commands"],
    ["subagents", "subagents"],
    ["subagentsPath", "subagents"],
  ] as const) {
    if (entry[field] !== undefined) {
      throw new Error(
        `--mode gh: field "${field}" is not supported for source "${redactSourceForLog(entry.source)}". Switch to --mode rulesync to install declarative ${kind}.`,
      );
    }
  }
  const agent = entry.agent ?? "github-copilot";
  if (!GH_AGENTS.includes(agent)) {
    throw new Error(
      `--mode gh: unknown agent "${agent}" for source "${redactSourceForLog(entry.source)}". Valid agents: ${GH_AGENTS.join(", ")}.`,
    );
  }
  const scope: GhScope = entry.scope ?? "project";
  return {
    entry,
    owner: parsed.owner,
    repo: parsed.repo,
    ref: entry.ref ?? parsed.ref,
    agent,
    scope,
  };
}

/**
 * Frozen mode: per-source coverage check plus `ref` drift detection. A
 * brand-new source (no installations at all in the lock) must fail before we
 * contact the GitHub API — both to save quota and to prevent in-flight
 * Promise.all siblings from writing files when another source is going to
 * throw. Per-skill coverage is enforced lazily inside installSource, since that
 * requires API discovery to know which skills exist remotely.
 */
function assertFrozenLockCoversSources(params: {
  existingLock: GhLock;
  resolvedSources: ResolvedSource[];
}): void {
  const { existingLock, resolvedSources } = params;
  const uncovered: string[] = [];
  for (const rs of resolvedSources) {
    const hasAny = existingLock.installations.some(
      (i) =>
        i.source.toLowerCase() === rs.entry.source.toLowerCase() &&
        i.agent === rs.agent &&
        i.scope === rs.scope,
    );
    if (!hasAny) {
      uncovered.push(
        `${redactSourceForLog(rs.entry.source)} (agent=${rs.agent}, scope=${rs.scope})`,
      );
    }
  }
  if (uncovered.length > 0) {
    throw new Error(
      `Frozen install failed: rulesync-gh.lock.yaml is missing entries for: ${uncovered.join(", ")}. Run 'rulesync install --mode gh' to update the lockfile.`,
    );
  }

  // Detect manifest drift on `ref`: when the user edited `ref` in
  // rulesync.jsonc without re-running install, refuse rather than
  // silently install the locked SHA against a different declared ref.
  // A `ref` added or dropped counts as drift too: the lock pin is only used
  // for the exact `ref` it was written for (see resolveLockedGhRef).
  const drifted: string[] = [];
  for (const rs of resolvedSources) {
    const matches = existingLock.installations.filter(
      (i) =>
        i.source.toLowerCase() === rs.entry.source.toLowerCase() &&
        i.agent === rs.agent &&
        i.scope === rs.scope,
    );
    for (const m of matches) {
      if (m.requested_ref !== rs.ref) {
        drifted.push(
          `${redactSourceForLog(rs.entry.source)} (manifest=${rs.ref ?? "<none>"}, lock=${m.requested_ref ?? "<none>"})`,
        );
        break;
      }
    }
  }
  if (drifted.length > 0) {
    throw new Error(
      `Frozen install failed: manifest ref does not match rulesync-gh.lock.yaml for: ${drifted.join(", ")}. Run 'rulesync install --mode gh' to update the lockfile.`,
    );
  }
}

/**
 * Frozen-mode deferred writes. `installSource` never touches the disk under
 * --frozen — every write lands here, only after Promise.all has resolved
 * successfully for every source. Without this gate, source A could finish
 * writing its bytes before source B's coverage / integrity check throws,
 * leaving the working tree in a partially-frozen state despite the install
 * reporting failure.
 */
async function writeDeferredFrozenFiles(results: SourceResult[]): Promise<void> {
  const deployed = results.flatMap((result) =>
    result.status === "ok" ? result.installations.flatMap((inst) => inst.deployed) : [],
  );
  // Check every target before writing any, so a symbolic link rejected for
  // one file does not leave the files before it on disk.
  for (const d of deployed) {
    await assertDeployTargetIsSafe(d);
  }
  for (const d of deployed) {
    // Re-check right before the write: an earlier write of this run may have
    // created directories, and the tree may have changed since the pass above.
    await assertDeployTargetIsSafe(d);
    await writeDeployedFile(d);
  }
}

async function writeDeployedFile(d: DeployedFile): Promise<void> {
  if (typeof d.content === "string") {
    await writeFileContent(d.absolutePath, d.content);
  } else {
    await writeFileBuffer(d.absolutePath, d.content);
  }
}

async function assertDeployTargetIsSafe(d: DeployedFile): Promise<void> {
  if (d.symlinkFreeRoot !== undefined) {
    await assertNoSymlinkBelowRoot({ rootPath: d.symlinkFreeRoot, targetPath: d.absolutePath });
  }
}

/**
 * Push each source result's installations (or preserved prior entries on
 * failure) into the new lock, returning the installed and failed counts.
 */
function aggregateSourceResults(params: { results: SourceResult[]; newLock: GhLock }): {
  totalInstalled: number;
  failedCount: number;
} {
  const { results, newLock } = params;
  let totalInstalled = 0;
  let failedCount = 0;
  for (const result of results) {
    if (result.status === "ok") {
      for (const inst of result.installations) {
        newLock.installations.push(inst.installation);
      }
      totalInstalled += result.installations.length;
    } else {
      failedCount += 1;
      for (const preserved of result.preserved) {
        newLock.installations.push(preserved);
      }
    }
  }
  return { totalInstalled, failedCount };
}

/**
 * Remove files deployed by a previous install that are no longer part of any
 * current installation, keyed by (scope, path) so identically-named files under
 * different scope roots are not conflated. A user-scope entry's files are only
 * removed when it is in `unchangedUserEntries` and the repository confirms its
 * pin (see `collectUnchangedUserScopeEntries`).
 */
async function removeStaleGhFiles(params: {
  existingLock: GhLock;
  newLock: GhLock;
  projectRoot: string;
  unchangedUserEntries: ReadonlyMap<GhLockInstallation, ConfirmUserScopePin>;
  logger: Logger;
}): Promise<void> {
  const { existingLock, newLock, projectRoot, unchangedUserEntries, logger } = params;
  const newDeployed = new Set<string>();
  const newDeployedPaths: Record<GhScope, string[]> = { project: [], user: [] };
  for (const inst of newLock.installations) {
    for (const file of inst.deployed_files) {
      newDeployed.add(deployedFileKey({ scope: inst.scope, path: file }));
      newDeployedPaths[inst.scope].push(file);
    }
  }
  // Looked up once per scope, and only when a stale file is about to go.
  const identities = new Map<GhScope, Promise<DeployedFileIdentities>>();
  const deployedIdentities = (scope: GhScope): Promise<DeployedFileIdentities> => {
    const known = identities.get(scope);
    if (known !== undefined) {
      return known;
    }
    const pending = identifyDeployedFiles({
      scopeRoot: scope === "user" ? getHomeDirectory() : projectRoot,
      paths: newDeployedPaths[scope],
    });
    identities.set(scope, pending);
    return pending;
  };
  for (const prev of existingLock.installations) {
    const scope: GhScope = prev.scope === "user" ? "user" : "project";
    const target = staleRemovalTarget({ installation: prev, scope });
    if (target === undefined) {
      logger.warn(
        `Refusing to remove stale gh files for an unrecognized lock entry (agent ${quoteForLog(prev.agent)}, skill ${quoteForLog(prev.skill)}).`,
      );
      continue;
    }
    const stale = prev.deployed_files.filter(
      (deployed) => !newDeployed.has(deployedFileKey({ scope: prev.scope, path: deployed })),
    );
    if (stale.length === 0) {
      continue;
    }
    if (
      scope === "user" &&
      !(await mayCleanUpUserScopeEntry({
        prev,
        newLock,
        unchangedUserEntries,
        stale,
        target,
        logger,
      }))
    ) {
      continue;
    }
    for (const deployed of stale) {
      await removeStaleFile({
        relativePath: deployed,
        scope,
        target,
        projectRoot,
        deployedIdentities: () => deployedIdentities(scope),
        logger,
      });
    }
  }
}

/**
 * The key a deployed file is compared under when looking for stale files: its
 * scope and its normalized path, so a file at `<home>/.claude/skills/foo` and
 * one at `<base>/.claude/skills/foo` are not conflated, and a `./` or `//`
 * spelling of a file this run deployed is not taken for a stale one. Other
 * names of a deployed file (another letter case on a case-insensitive file
 * system, say) are caught by `isOtherNameOfDeployedFile` instead, since on a
 * case-sensitive file system they name a separate file.
 */
function deployedFileKey(params: { scope: string; path: string }): string {
  return `${params.scope}::${posix.normalize(toPosixPath(params.path))}`;
}

function foldDeployedPath(path: string): string {
  return posix.normalize(toPosixPath(path)).toLowerCase();
}

/** What tells the files this run deployed in one scope apart from other files. */
type DeployedFileIdentities = {
  /** `<dev>:<ino>` of each deployed file the file system gives an inode number. */
  ids: Set<string>;
  /** Each deployed path, normalized and lower-cased. */
  foldedPaths: Set<string>;
  /** The folded paths of deployed files that could not be identified that way. */
  unidentified: Set<string>;
};

async function identifyDeployedFiles(params: {
  scopeRoot: string;
  paths: string[];
}): Promise<DeployedFileIdentities> {
  const ids = new Set<string>();
  const unidentified = new Set<string>();
  for (const path of params.paths) {
    try {
      const stats = await lstat(join(params.scopeRoot, path), { bigint: true });
      if (stats.ino === 0n) {
        unidentified.add(foldDeployedPath(path));
      } else {
        ids.add(`${stats.dev}:${stats.ino}`);
      }
    } catch (error) {
      // A deployed file that is not there has no other name to protect.
      if (!isFileNotFoundError(error) && !isNotDirectoryError(error)) {
        unidentified.add(foldDeployedPath(path));
      }
    }
  }
  return { ids, foldedPaths: new Set(params.paths.map(foldDeployedPath)), unidentified };
}

/**
 * Whether the stale file at `absolutePath` is a file this run deployed under
 * another name: another letter case on a case-insensitive file system, or a
 * Windows short name, whose removal would remove the deployed file (or a hard
 * link, a name rulesync never gives it). Compared by device and inode number;
 * where the file system gives none, or a file cannot be looked up, by its path
 * folded to lower case, keeping the file when in doubt. A file with a name of
 * its own is not, whatever its spelling, so a case-only rename upstream still
 * removes the old file on a case-sensitive file system.
 */
async function isOtherNameOfDeployedFile(params: {
  absolutePath: string;
  relativePath: string;
  deployed: DeployedFileIdentities;
}): Promise<boolean> {
  const { absolutePath, relativePath, deployed } = params;
  const folded = foldDeployedPath(relativePath);
  if (deployed.unidentified.has(folded)) {
    return true;
  }
  let stats: BigIntStats;
  try {
    stats = await lstat(absolutePath, { bigint: true });
  } catch (error) {
    if (isFileNotFoundError(error) || isNotDirectoryError(error)) {
      return false;
    }
    return deployed.foldedPaths.has(folded);
  }
  if (stats.ino === 0n) {
    return deployed.foldedPaths.has(folded);
  }
  return deployed.ids.has(`${stats.dev}:${stats.ino}`);
}

/**
 * Whether the stale files of the user-scope entry `prev` may be removed. When
 * they may not, warns with the files left behind, and with the paths the entry
 * lists that rulesync would never remove, unless there are neither.
 */
async function mayCleanUpUserScopeEntry(params: {
  prev: GhLockInstallation;
  newLock: GhLock;
  unchangedUserEntries: ReadonlyMap<GhLockInstallation, ConfirmUserScopePin>;
  stale: string[];
  target: StaleRemovalTarget;
  logger: Logger;
}): Promise<boolean> {
  const { prev, newLock, unchangedUserEntries, stale, target, logger } = params;
  const candidates: string[] = [];
  const refused: string[] = [];
  for (const relativePath of stale) {
    (skillDirPathProblem({ relativePath, skillDir: target.skillDir }) === undefined
      ? candidates
      : refused
    ).push(relativePath);
  }
  const list = (paths: string[]) => paths.map((path) => quoteForLog(path)).join(", ");
  const warnLeft = (reason: string, paths: string[]) => {
    if (paths.length === 0 && refused.length === 0) {
      return;
    }
    // Refused paths are not looked up, and not offered for removal by hand:
    // the lockfile may name anything there.
    logger.warn(
      [
        `Not removing stale user-scope gh files of "${redactSourceForLog(prev.source)}" (skill ${quoteForLog(prev.skill)}): ${reason}.`,
        ...(paths.length > 0
          ? [`Remove them by hand if they are no longer wanted: ${list(paths)}.`]
          : []),
        ...(refused.length > 0
          ? [`The lock entry also lists paths rulesync does not write there: ${list(refused)}.`]
          : []),
      ].join(" "),
    );
  };
  // The lockfile is committed with the project, so a user-scope entry alone
  // must not be enough to delete files under the home directory: only clean
  // up after a source the current config still installs at user scope. The
  // home directory is not looked at for such an entry, so the warning lists
  // the paths the entry names.
  if (
    !newLock.installations.some(
      (inst) => inst.scope === "user" && inst.source === prev.source && inst.agent === prev.agent,
    )
  ) {
    warnLeft("the source is no longer installed at user scope", candidates);
    return false;
  }
  // Even for a declared source, the entry itself names the skill directory
  // and the files, and the config may be trusted where the lockfile is not
  // (a reviewed rulesync.jsonc, or the user's own rulesync.local.jsonc). So
  // the files must also still be the ones a previous run deployed for it.
  const confirmPin = unchangedUserEntries.get(prev);
  if (confirmPin === undefined) {
    warnLeft(
      "rulesync cannot confirm that they are the files it deployed for that skill, unchanged since (run with --verbose to see why)",
      await presentUserScopeFiles({ paths: candidates, target }),
    );
    return false;
  }
  const pinProblem = await confirmPin();
  if (pinProblem !== undefined) {
    logger.debug(
      `The repository did not confirm the pin of the user-scope gh files of "${redactSourceForLog(prev.source)}" (skill ${quoteForLog(prev.skill)}): ${pinProblem}.`,
    );
    warnLeft(
      "the repository did not confirm the pin these files were installed from (run with --verbose to see why)",
      await presentUserScopeFiles({ paths: candidates, target }),
    );
    return false;
  }
  return true;
}

/**
 * The paths among `paths`, files of a declared source's skill directory, that
 * are there, looked up without passing a symbolic link below the agent's
 * install directory: a path reached through one is the user's own and is not
 * reported.
 */
async function presentUserScopeFiles(params: {
  paths: string[];
  target: StaleRemovalTarget;
}): Promise<string[]> {
  const homeDir = getHomeDirectory();
  const installDir = join(homeDir, params.target.installDir);
  const present: string[] = [];
  for (const relativePath of params.paths) {
    const filePath = join(homeDir, relativePath);
    try {
      await assertNoSymlinkBelowRoot({ rootPath: installDir, targetPath: filePath });
      await lstat(filePath);
      present.push(relativePath);
    } catch (error) {
      // Anything but a link or a missing file (a permission error, say) may
      // still leave the file there.
      if (
        !(error instanceof SymlinkRefusedError) &&
        !isFileNotFoundError(error) &&
        !isNotDirectoryError(error)
      ) {
        present.push(relativePath);
      }
    }
  }
  return present;
}

/** Where a lock entry's deployed files may be removed from. */
type StaleRemovalTarget = {
  /** The install directory of the entry's agent and scope, relative to the scope root. */
  installDir: string;
  /** `<install dir>/<skill>/`, the POSIX prefix every deployed path of the entry has. */
  skillDir: string;
};

/**
 * The only directory a lock entry's deployed files may be removed from: the
 * install directory of its agent and scope, joined with its skill name. A
 * committed lockfile names arbitrary paths, so without this a lock entry could
 * list `.ssh/authorized_keys` as a "stale" file. Returns `undefined` for an
 * entry whose agent or skill name rulesync would never have written.
 */
function staleRemovalTarget(params: {
  installation: GhLockInstallation;
  scope: GhScope;
}): StaleRemovalTarget | undefined {
  const { installation, scope } = params;
  const agent = GH_AGENTS.find((candidate) => candidate === installation.agent);
  const skill = installation.skill;
  if (
    agent === undefined ||
    // Dot-only names and a trailing dot or space collapse under Windows path
    // normalization, which would move the prefix up a directory.
    /^\.*$/.test(skill) ||
    /[. ]$/.test(skill) ||
    /[/\\]/.test(skill) ||
    // Git refuses a `.git` entry in a tree, so no GitHub repository has a
    // skill by that name, while a skills directory kept as a repository does.
    isGitDirName(skill)
  ) {
    return undefined;
  }
  const installDir = relativeInstallDirFor({ agent, scope });
  return { installDir, skillDir: `${toPosixPath(join(installDir, skill))}/` };
}

function isGitDirName(segment: string): boolean {
  return segment.toLowerCase() === ".git";
}

/**
 * Why `relativePath`, a path a lock entry lists, is not a file rulesync could
 * have deployed into the skill directory `skillDir`, or `undefined` when it
 * could have. rulesync records each deployed file once, relative to the scope
 * root, with forward slashes and normalized; any other spelling (`./`, `//`,
 * `..`, a backslash, a `:` on Windows, where it names a data stream) could name a file
 * outside the directory, or another name of a file the run deploys. A `.git` segment is refused for the same reason
 * as a `.git` skill name.
 */
function skillDirPathProblem(params: {
  relativePath: string;
  skillDir: string;
}): string | undefined {
  const { relativePath, skillDir } = params;
  if (
    !relativePath.startsWith(skillDir) ||
    relativePath.length === skillDir.length ||
    posix.isAbsolute(relativePath)
  ) {
    return "outside the skill's install directory";
  }
  if (
    relativePath.includes("\\") ||
    // On Windows, `file:stream` names an alternate data stream of `file`;
    // elsewhere a colon is an ordinary character of a file name.
    (process.platform === "win32" && relativePath.includes(":")) ||
    relativePath.endsWith("/") ||
    posix.normalize(relativePath) !== relativePath ||
    relativePath.split("/").includes("..")
  ) {
    return "not spelled the way rulesync records the files it deploys";
  }
  if (relativePath.split("/").some(isGitDirName)) {
    return "inside a .git directory, which no GitHub repository ships";
  }
  return undefined;
}

/**
 * Why the repository does not confirm the pin of a user-scope lock entry, or
 * `undefined` when it does; see `collectUnchangedUserScopeEntries`.
 */
type ConfirmUserScopePin = () => Promise<string | undefined>;

/**
 * The user-scope entries of `lock` whose files in the home directory are still
 * exactly what rulesync deployed for them, each with the check of its pin;
 * only these may have stale files removed from the home directory, once the
 * check passes. An entry qualifies when all of these hold:
 *
 * - The current config declares its source and agent at user scope. Nothing is
 *   read for any other entry, nor for a config without user-scope sources.
 * - It has a content_hash in rulesync's format, it is pinned to the same
 *   resolved ref and commit as every other entry of its source and agent
 *   recorded for the same requested ref (as resolveLockedGhRef requires), and
 *   every file it lists is in its own skill directory, spelled once and the
 *   way rulesync records it.
 * - Its `SKILL.md` is among them and carries the provenance rulesync injects
 *   for that declared source at that pin: its repository, and the commit (the
 *   release tag instead, when no ref was requested and a release was used).
 *   A skill written by hand or installed from another repository does not,
 *   whatever hash the lockfile gives.
 * - No component below the install directory is a symbolic link (rulesync
 *   never creates one), every file is a regular file no larger than rulesync
 *   deploys, and the files, read back in lock order, hash to the content_hash
 *   (which covers the bytes rulesync wrote, the injected metadata included).
 * - Its commit is in the history of the declared repository. When the ref
 *   it was recorded for is still the declared one, resolveLockedGhRef checks
 *   the pin before the source is installed (a pin that fails it fails the
 *   source, which then keeps its entries, so nothing of it is stale); with
 *   `--update` the same check (`checkLockedGhPin`) is asked of the
 *   repository before the pin is trusted, and so it is for an entry recorded
 *   without a ref. An entry recorded for a ref no longer declared names that
 *   ref only in the lockfile, so `lockOnlyPinProblem` checks it instead. That
 *   check is what each entry maps to: it asks nothing of the disk, so it only
 *   runs for an entry with stale files, once per pin.
 *
 * This has to run before the install writes anything: the deployment
 * overwrites the files a new release still ships, and the ref injected into
 * SKILL.md changes with every release, so a check made afterwards would refuse
 * the cleanup of every update that both changes and drops files.
 */
async function collectUnchangedUserScopeEntries(params: {
  lock: GhLock;
  resolvedSources: ResolvedSource[];
  client: GitHubClient;
  update: boolean;
  logger: Logger;
}): Promise<Map<GhLockInstallation, ConfirmUserScopePin>> {
  const { lock, resolvedSources, client, update, logger } = params;
  const unchanged = new Map<GhLockInstallation, ConfirmUserScopePin>();
  const candidates = lock.installations.flatMap((installation) => {
    if (installation.scope !== "user") {
      return [];
    }
    const declared = resolvedSources.filter(
      (candidate) =>
        candidate.scope === "user" &&
        candidate.agent === installation.agent &&
        candidate.entry.source === installation.source,
    );
    // The declaration the entry was recorded for, if its ref is unchanged.
    const recordedFor = declared.find((candidate) => candidate.ref === installation.requested_ref);
    const rs = recordedFor ?? declared[0];
    return rs === undefined ? [] : [{ installation, rs, refDeclared: recordedFor !== undefined }];
  });
  if (candidates.length === 0) {
    return unchanged;
  }
  const homeDir = getHomeDirectory();
  // One check per pin, whichever agents and skills share it.
  const pinChecks = new Map<string, Promise<string | undefined>>();
  for (const { installation, rs, refDeclared } of candidates) {
    const siblings = lock.installations.filter(
      (other) =>
        other.scope === "user" &&
        other.agent === installation.agent &&
        other.source.toLowerCase() === installation.source.toLowerCase() &&
        other.requested_ref === installation.requested_ref,
    );
    const problem = await userScopeDeploymentProblem({ installation, siblings, rs, homeDir });
    if (problem !== undefined) {
      logger.debug(
        `The user-scope gh files of "${redactSourceForLog(installation.source)}" (skill ${quoteForLog(installation.skill)}) are not left as rulesync deployed them: ${problem}.`,
      );
      continue;
    }
    unchanged.set(installation, async () => {
      if (refDeclared && !update) {
        return undefined;
      }
      const ref = installation.requested_ref;
      const refOnlyInLock = !refDeclared && ref !== undefined;
      const key = JSON.stringify([
        rs.owner.toLowerCase(),
        rs.repo.toLowerCase(),
        ref ?? null,
        installation.resolved_ref,
        installation.resolved_commit,
        refOnlyInLock,
      ]);
      const pending =
        pinChecks.get(key) ??
        (refOnlyInLock
          ? lockOnlyPinProblem({ installation, ref, rs, client })
          : lockedPinProblem({ installation, rs, client }));
      pinChecks.set(key, pending);
      return pending;
    });
  }
  return unchanged;
}

/**
 * Why the pin of a user-scope lock entry recorded for `ref`, a ref the config
 * no longer declares, is not in the declared repository's history, or
 * `undefined` when it is. GitHub's compare resolves far more than branch and
 * tag names (commit SHAs, abbreviated or in `git describe` output, pull request
 * refs, another repository's `owner:branch`), so a name taken from the
 * lockfile alone could make it vouch for any commit of the fork network.
 * Instead, the name is looked up exactly as a branch, then as a tag, of the
 * repository, and the commit must be in the history of what it points to.
 * A name that is not one (a commit SHA that was declared, a branch deleted
 * since) falls back to the repository's default branch, which commits that
 * only a fork or a pull request has are not in either.
 */
async function lockOnlyPinProblem(params: {
  installation: GhLockInstallation;
  ref: string;
  rs: ResolvedSource;
  client: GitHubClient;
}): Promise<string | undefined> {
  const { installation, ref, rs, client } = params;
  const { owner, repo } = rs;
  const pinned = `the lockfile pins it to ${installation.resolved_commit} (ref ${quoteForLog(ref)})`;
  // rulesync records a requested ref as the resolved one.
  if (installation.resolved_ref !== ref) {
    return `${pinned}, but resolved as ${quoteForLog(installation.resolved_ref)}`;
  }
  try {
    const refCommit =
      (await client.getRefCommitSha({ owner, repo, ref: `heads/${ref}` })) ??
      (await client.getRefCommitSha({ owner, repo, ref: `tags/${ref}` }));
    // Without a branch or tag by that name, the default branch has to hold it.
    const problem = await findCommitHistoryProblem({
      client,
      owner,
      repo,
      commit: installation.resolved_commit,
      ref: refCommit ?? (await client.getDefaultBranch(owner, repo)),
      pin: "the lockfile pins it to",
    });
    if (problem !== undefined) {
      return stripControlCharacters(`${pinned}, but ${problem.detail}`);
    }
    return undefined;
  } catch (error) {
    return stripControlCharacters(
      `${pinned}, but the repository could not be asked: ${formatError(error)}`,
    );
  }
}

/**
 * Why the pin of a user-scope lock entry is not one rulesync could have
 * resolved in the declared repository for the ref it was recorded for, or
 * `undefined` when it is (see `checkLockedGhPin`).
 */
async function lockedPinProblem(params: {
  installation: GhLockInstallation;
  rs: ResolvedSource;
  client: GitHubClient;
}): Promise<string | undefined> {
  const { installation, rs, client } = params;
  try {
    await checkLockedGhPin({
      owner: rs.owner,
      repo: rs.repo,
      ref: installation.requested_ref,
      pin: installation,
      client,
      sourceKey: installation.source,
    });
    return undefined;
  } catch (error) {
    const detail = error instanceof LockedPinError ? error.detail : formatError(error);
    return stripControlCharacters(
      `the lockfile pins it to ${installation.resolved_commit} (ref ${installation.resolved_ref}), but ${detail}`,
    );
  }
}

/**
 * Why the files of a user-scope lock entry are not the ones rulesync deployed
 * for the declared source `rs`, unchanged; `undefined` when they are. See
 * `collectUnchangedUserScopeEntries`.
 */
async function userScopeDeploymentProblem(params: {
  installation: GhLockInstallation;
  /**
   * The user-scope lock entries of the same source and agent recorded for the
   * same requested ref, `installation` included.
   */
  siblings: GhLockInstallation[];
  rs: ResolvedSource;
  homeDir: string;
}): Promise<string | undefined> {
  const { installation, siblings, rs, homeDir } = params;
  const contentHash = installation.content_hash;
  if (contentHash === undefined || !RULESYNC_CONTENT_HASH_REGEX.test(contentHash)) {
    return "the lock entry has no content_hash in rulesync's format";
  }
  // Every skill of a source is installed from one commit, so its entries for
  // one requested ref share one pin. An entry pinned otherwise was not written
  // by rulesync.
  if (
    siblings.some(
      (other) =>
        other.resolved_ref !== installation.resolved_ref ||
        other.resolved_commit !== installation.resolved_commit,
    )
  ) {
    return "the lock entries of its source and ref are not pinned to one ref and commit";
  }
  const target = staleRemovalTarget({ installation, scope: "user" });
  if (target === undefined) {
    return "rulesync does not deploy a skill by that name";
  }
  const deployedFiles = installation.deployed_files;
  for (const relativePath of deployedFiles) {
    const problem = skillDirPathProblem({ relativePath, skillDir: target.skillDir });
    if (problem !== undefined) {
      return `${quoteForLog(relativePath)} is ${problem}`;
    }
  }
  if (new Set(deployedFiles).size !== deployedFiles.length) {
    return "the lock entry lists a file more than once";
  }
  const skillFile = `${target.skillDir}${SKILL_FILE_NAME}`;
  if (!deployedFiles.includes(skillFile)) {
    return `the lock entry does not list ${quoteForLog(skillFile)}`;
  }

  const installDir = join(homeDir, target.installDir);
  const read = (relativePath: string) =>
    readUserScopeDeployedFile({ installDir, filePath: join(homeDir, relativePath) });
  const skillRead = await read(skillFile);
  if ("problem" in skillRead) {
    return `${quoteForLog(skillFile)} ${skillRead.problem}`;
  }
  const repository = `${rs.owner}/${rs.repo}`;
  if (
    !carriesInjectedProvenance({ content: skillRead.content.toString(), repository, installation })
  ) {
    return `${quoteForLog(skillFile)} does not carry the provenance rulesync injects for ${repository} at the locked ref`;
  }
  const files: Array<{ path: string; content: Buffer }> = [];
  for (const relativePath of deployedFiles) {
    const fileRead = relativePath === skillFile ? skillRead : await read(relativePath);
    if ("problem" in fileRead) {
      return `${quoteForLog(relativePath)} ${fileRead.problem}`;
    }
    files.push({ path: relativePath, content: fileRead.content });
  }
  if (computeInstallContentHash(files) !== contentHash) {
    return "the files changed since rulesync deployed them";
  }
  return undefined;
}

/**
 * Read a file a user-scope lock entry lists, refusing anything rulesync would
 * not have left there: a symbolic link at or below the agent's install
 * directory (links above it, such as `~/.claude` linked into a dotfiles
 * checkout, are the user's own setup and are followed), something other than
 * a regular file (a FIFO would block the read), or a file larger than
 * rulesync deploys.
 */
async function readUserScopeDeployedFile(params: {
  installDir: string;
  filePath: string;
}): Promise<{ content: Buffer } | { problem: string }> {
  const { installDir, filePath } = params;
  try {
    await assertNoSymlinkBelowRoot({ rootPath: installDir, targetPath: filePath });
    const stats = await lstat(filePath);
    if (!stats.isFile()) {
      return { problem: "is not a regular file" };
    }
    if (stats.size > MAX_FILE_SIZE) {
      return { problem: `is larger than the ${MAX_FILE_SIZE_MB}MB rulesync deploys at most` };
    }
    return { content: await readFileBuffer(filePath) };
  } catch (error) {
    if (error instanceof SymlinkRefusedError) {
      return { problem: "is reached through a symbolic link below the install directory" };
    }
    if (isFileNotFoundError(error) || isNotDirectoryError(error)) {
      return { problem: "is missing" };
    }
    return { problem: `could not be read: ${stripControlCharacters(formatError(error))}` };
  }
}

/**
 * Whether a SKILL.md carries the provenance block `buildSkillDeployment`
 * injects for `repository`, with the ref it records for the lock entry's
 * pin: the commit when a ref was requested; otherwise the release tag when one
 * was used, the commit when the default branch was.
 */
function carriesInjectedProvenance(params: {
  content: string;
  repository: string;
  installation: GhLockInstallation;
}): boolean {
  const { content, repository, installation } = params;
  const frontmatter = readSkillFrontmatter(content);
  if (frontmatter === undefined) {
    return false;
  }
  const { source, repository: recordedRepository, ref } = frontmatter;
  // GitHub routes owner and repository names case-insensitively.
  return (
    typeof recordedRepository === "string" &&
    recordedRepository.toLowerCase() === repository.toLowerCase() &&
    typeof source === "string" &&
    source.toLowerCase() === `https://github.com/${repository}`.toLowerCase() &&
    typeof ref === "string" &&
    (ref === installation.resolved_commit ||
      (installation.requested_ref === undefined && ref === installation.resolved_ref))
  );
}

async function installSource(params: {
  rs: ResolvedSource;
  client: GitHubClient;
  semaphore: Semaphore;
  projectRoot: string;
  existingLock: GhLock | null;
  frozen: boolean;
  update: boolean;
  logger: Logger;
}): Promise<SkillInstallation[]> {
  const { rs, client, semaphore, projectRoot, existingLock, frozen, update, logger } = params;
  const { entry, owner, repo, agent, scope } = rs;
  const sourceKey = entry.source;

  // Without --update, a source the lockfile already pins is installed at the
  // locked commit, so a plain install reproduces what was reviewed and only
  // --update moves it to whatever the upstream publishes now.
  const lockedRef =
    existingLock && !update
      ? await resolveLockedGhRef({ rs, existingLock, client, sourceKey, logger })
      : undefined;
  const { resolvedRef, resolvedSha, usedTag } =
    lockedRef ??
    (await resolveGhRef({
      rs,
      client,
      owner,
      repo,
      sourceKey,
      logger,
    }));

  // Discover skills under `skills/`.
  const validatedSkills = await discoverValidatedSkills({
    client,
    semaphore,
    owner,
    repo,
    resolvedSha,
    sourceKey,
    logger,
  });
  if (validatedSkills === null) {
    return [];
  }

  // Apply the explicit skill filter when provided.
  const selected = selectSkills({ validatedSkills, entry, sourceKey, logger });

  // Frozen-mode coverage check (per-skill). Only enforceable now that we know
  // the requested skill set.
  if (frozen && existingLock) {
    assertFrozenSkillCoverage({ selected, existingLock, sourceKey, agent, scope });
  }

  const results: SkillInstallation[] = [];
  const installRelDir = relativeInstallDirFor({ agent, scope });
  const scopeRoot = scope === "user" ? getHomeDirectory() : projectRoot;

  // Source URL recorded in injected frontmatter. Mirrors the canonical form
  // used by `gh skill install`.
  const sourceUrl = `https://github.com/${owner}/${repo}`;
  const repository = `${owner}/${repo}`;
  // gh records the *resolved* ref (the tag name when one was used, else the
  // commit SHA) into the SKILL.md frontmatter so the deployed file has a
  // human-readable provenance hint.
  const provenanceRef = usedTag ? resolvedRef : resolvedSha;

  for (const sk of selected) {
    const locked =
      existingLock && !update
        ? findGhLockInstallation(existingLock, {
            source: sourceKey,
            agent,
            scope,
            skill: sk.name,
          })
        : undefined;

    // Recursively list this skill's tree.
    const allFiles = await listDirectoryRecursive({
      client,
      owner,
      repo,
      path: sk.path,
      ref: resolvedSha,
      semaphore,
    });

    const deployed = await buildSkillDeployment({
      sk,
      allFiles,
      client,
      semaphore,
      owner,
      repo,
      resolvedSha,
      installRelDir,
      scope,
      scopeRoot,
      sourceUrl,
      repository,
      provenanceRef,
      sourceKey,
      frozen,
      logger,
    });

    deployed.sort((a, b) =>
      a.relativeToScopeRoot < b.relativeToScopeRoot
        ? -1
        : a.relativeToScopeRoot > b.relativeToScopeRoot
          ? 1
          : 0,
    );
    const deployedFiles = deployed.map((d) => d.relativeToScopeRoot);
    const hashedFiles = deployed.map((d) => ({
      path: d.relativeToScopeRoot,
      content: d.content,
    }));
    const contentHash = computeInstallContentHash(hashedFiles);

    assertFrozenSkillIntegrity({
      frozen,
      locked,
      files: hashedFiles,
      contentHash,
      sourceKey,
      skillName: sk.name,
      agent,
      scope,
      logger,
    });

    // Under --frozen we deliberately do NOT write here even after the
    // integrity check passes. Writes are deferred to the top-level installGh
    // so that a sibling source failing its check cannot leave partial bytes
    // on disk from a peer that already passed.
    const installation: GhLockInstallation = {
      source: sourceKey,
      owner,
      repo,
      agent,
      scope,
      skill: sk.name,
      resolved_ref: resolvedRef,
      resolved_commit: resolvedSha,
      install_dir: toPosixPath(installRelDir),
      deployed_files: deployedFiles,
      content_hash: contentHash,
    };
    if (rs.ref !== undefined) {
      installation.requested_ref = rs.ref;
    }
    results.push({ installation, deployed });

    logger.info(
      `Installed gh skill "${sk.name}" from ${redactSourceForLog(sourceKey)} (agent=${agent}, scope=${scope}, ref=${resolvedRef})`,
    );
  }

  return results;
}

/**
 * The ref a source is pinned to in the lockfile, or `undefined` when the lock
 * has no installation of this (source, agent, scope) for the declared `ref`.
 * A changed `ref` in the manifest (or a `ref` added or dropped) is not
 * covered by the lock, so it is resolved afresh.
 *
 * Every skill of one source is installed from the same commit, so the lock
 * entries of a source agree on it; entries that disagree were not written by
 * rulesync, and no single pin can be honored for them.
 */
async function resolveLockedGhRef(params: {
  rs: ResolvedSource;
  existingLock: GhLock;
  client: GitHubClient;
  sourceKey: string;
  logger: Logger;
}): Promise<{ resolvedRef: string; resolvedSha: string; usedTag: boolean } | undefined> {
  const { rs, existingLock, client, sourceKey, logger } = params;
  const matches = existingLock.installations.filter(
    (i) =>
      i.source.toLowerCase() === sourceKey.toLowerCase() &&
      i.agent === rs.agent &&
      i.scope === rs.scope &&
      i.requested_ref === rs.ref,
  );
  const [first] = matches;
  if (first === undefined) {
    return undefined;
  }
  if (
    matches.some(
      (i) => i.resolved_commit !== first.resolved_commit || i.resolved_ref !== first.resolved_ref,
    )
  ) {
    throw new Error(
      `rulesync-gh.lock.yaml pins ${redactSourceForLog(sourceKey)} (agent=${rs.agent}, scope=${rs.scope}) to more than one commit. Run 'rulesync install --mode gh --update' to re-resolve it.`,
    );
  }
  const { usedTag } = await checkLockedGhPin({
    owner: rs.owner,
    repo: rs.repo,
    ref: rs.ref,
    pin: first,
    client,
    sourceKey,
  });
  logger.debug(
    `Using locked commit for ${redactSourceForLog(sourceKey)}: ref=${first.resolved_ref} sha=${first.resolved_commit}`,
  );
  return { resolvedRef: first.resolved_ref, resolvedSha: first.resolved_commit, usedTag };
}

/** A pin of the lockfile the repository does not confirm; `detail` says why. */
class LockedPinError extends Error {
  readonly detail: string;

  constructor(params: { detail: string; message: string; cause: unknown }) {
    super(params.message, params.cause === undefined ? undefined : { cause: params.cause });
    this.name = "LockedPinError";
    this.detail = params.detail;
  }
}

/**
 * Check a pin of the lockfile against the repository, for the `ref` it was
 * recorded for (the ref declared then, or none): the pin must be one
 * resolveGhRef could have produced there, and its commit must still be in that
 * ref's history. Returns whether the pin uses a release tag, which decides the
 * `ref` recorded in the deployed SKILL.md; throws otherwise.
 */
async function checkLockedGhPin(params: {
  owner: string;
  repo: string;
  ref: string | undefined;
  pin: { resolved_ref: string; resolved_commit: string };
  client: GitHubClient;
  sourceKey: string;
}): Promise<{ usedTag: boolean }> {
  const { owner, repo, ref, pin, client, sourceKey } = params;
  const pinError = (detail: string, cause?: unknown): Error =>
    new LockedPinError({
      detail,
      message: `rulesync-gh.lock.yaml pins ${redactSourceForLog(sourceKey)} to ${pin.resolved_commit} (ref ${pin.resolved_ref}), but ${detail}. Run 'rulesync install --mode gh --update' to re-resolve it.`,
      cause,
    });
  // The ref the locked commit is checked against must not come from the lock
  // alone, since the lock is as easy to edit as the commit it pins: a
  // `resolved_ref` equal to the commit, or a cross-repository `fork:branch`,
  // would vouch for any commit of the fork network. So it is either the
  // declared `ref`, which resolveGhRef records as is, or — without one — the
  // repository's current default branch or one of its release tags, the only
  // two refs resolveGhRef falls back to. Which of the two it is also decides
  // the `ref` recorded in the deployed SKILL.md.
  let usedTag: boolean;
  if (ref !== undefined) {
    if (pin.resolved_ref !== ref) {
      throw pinError(`the declared ref is ${ref}`);
    }
    usedTag = false;
  } else {
    // A repository that cannot be read fails with its own error, not with
    // `pinError`: `--update` would run into it too.
    const defaultBranch = await client.getDefaultBranch(owner, repo);
    usedTag = pin.resolved_ref !== defaultBranch;
    if (usedTag) {
      let releaseTag: string;
      try {
        releaseTag = (await client.getReleaseByTag({ owner, repo, tag: pin.resolved_ref }))
          .tag_name;
      } catch (error) {
        if (!isGitHubNotFoundError(error)) throw error;
        throw pinError(
          `${pin.resolved_ref} is neither the default branch nor a release of the repository: ${formatError(error)}`,
          error,
        );
      }
      if (releaseTag !== pin.resolved_ref) {
        throw pinError(`the repository's release for it is tagged ${releaseTag}`);
      }
    }
  }
  // The locked commit must still be part of that ref's history in this very
  // repository. A commit that disappeared upstream (a force-push, a deleted
  // branch) would otherwise make the skill listing read the 404 as "no skills/
  // directory", install nothing and sweep the deployed files as stale; for one
  // that only exists in a fork, see `findLockedCommitProblem`.
  const problem = await findLockedCommitProblem({
    client,
    owner,
    repo,
    commit: pin.resolved_commit,
    ref: pin.resolved_ref,
    pin: `rulesync-gh.lock.yaml pins ${redactSourceForLog(sourceKey)} to`,
  });
  if (problem !== undefined) {
    throw pinError(problem.detail, problem.cause);
  }
  return { usedTag };
}

/**
 * Resolve the ref for a gh source. Order: explicit `entry.ref`, then the latest
 * release's tag, then the default branch (when the repo has no releases).
 * Returns the resolved ref, its commit SHA, and whether a release tag was used.
 */
async function resolveGhRef(params: {
  rs: ResolvedSource;
  client: GitHubClient;
  owner: string;
  repo: string;
  sourceKey: string;
  logger: Logger;
}): Promise<{ resolvedRef: string; resolvedSha: string; usedTag: boolean }> {
  const { rs, client, owner, repo, sourceKey, logger } = params;
  let resolvedRef: string;
  let usedTag = false;
  if (rs.ref) {
    resolvedRef = rs.ref;
  } else {
    try {
      const release = await client.getLatestRelease(owner, repo);
      resolvedRef = release.tag_name;
      usedTag = true;
    } catch (error) {
      // gh's behavior: when a repo has no releases, getLatestRelease returns
      // 404. We treat any 404 (real GitHubClientError or any thrown value
      // carrying statusCode 404) as "no releases" and fall back to the
      // default branch. Other errors propagate.
      if (isGitHubNotFoundError(error)) {
        resolvedRef = await client.getDefaultBranch(owner, repo);
      } else {
        throw error;
      }
    }
  }
  const resolvedSha = await client.resolveRefToSha(owner, repo, resolvedRef);
  logger.debug(
    `Resolved ${redactSourceForLog(sourceKey)} -> ref=${resolvedRef} sha=${resolvedSha}`,
  );
  return { resolvedRef, resolvedSha, usedTag };
}

/**
 * List `skills/` and validate which subdirectories are actual skills (contain a
 * SKILL.md). Returns null (with a warn log) when the `skills/` directory 404s so
 * the caller can skip the source. Validation is sequential to avoid hammering
 * the API for large monorepos beyond FETCH_CONCURRENCY_LIMIT.
 */
async function discoverValidatedSkills(params: {
  client: GitHubClient;
  semaphore: Semaphore;
  owner: string;
  repo: string;
  resolvedSha: string;
  sourceKey: string;
  logger: Logger;
}): Promise<Array<{ name: string; path: string }> | null> {
  const { client, semaphore, owner, repo, resolvedSha, sourceKey, logger } = params;
  let topLevel: Awaited<ReturnType<GitHubClient["listDirectory"]>>;
  try {
    topLevel = await client.listDirectory(owner, repo, SKILLS_REMOTE_DIR, resolvedSha);
  } catch (error) {
    if (isGitHubNotFoundError(error)) {
      logger.warn(`No skills/ directory found in ${redactSourceForLog(sourceKey)}. Skipping.`);
      return null;
    }
    throw error;
  }

  const skillDirs = topLevel
    .filter((e) => e.type === "dir")
    .map((e) => ({ name: e.name, path: e.path }));

  const validatedSkills: Array<{ name: string; path: string }> = [];
  for (const sk of skillDirs) {
    const info = await withSemaphore(semaphore, () =>
      client.getFileInfo(owner, repo, posix.join(sk.path, SKILL_FILE_NAME), resolvedSha),
    );
    if (info) {
      validatedSkills.push(sk);
    }
  }
  return validatedSkills;
}

/**
 * Apply the explicit `entry.skills` filter to the validated skills, warning for
 * each requested name that is absent upstream. Returns all validated skills when
 * no filter is provided.
 */
function selectSkills(params: {
  validatedSkills: Array<{ name: string; path: string }>;
  entry: SourceEntry;
  sourceKey: string;
  logger: Logger;
}): Array<{ name: string; path: string }> {
  const { validatedSkills, entry, sourceKey, logger } = params;
  if (!entry.skills || entry.skills.length === 0) {
    return validatedSkills;
  }
  const requested = new Set(entry.skills);
  const selected = validatedSkills.filter((s) => requested.has(s.name));
  const presentNames = new Set(validatedSkills.map((s) => s.name));
  for (const want of entry.skills) {
    if (!presentNames.has(want)) {
      logger.warn(
        `Requested skill "${want}" not found in ${redactSourceForLog(sourceKey)} under skills/. Skipping.`,
      );
    }
  }
  return selected;
}

/**
 * Frozen-mode per-skill coverage check. Throws when any selected skill has no
 * matching lock installation for the (source, agent, scope) tuple.
 */
function assertFrozenSkillCoverage(params: {
  selected: Array<{ name: string; path: string }>;
  existingLock: GhLock;
  sourceKey: string;
  agent: GhAgent;
  scope: GhScope;
}): void {
  const { selected, existingLock, sourceKey, agent, scope } = params;
  const missing: string[] = [];
  for (const sk of selected) {
    const locked = findGhLockInstallation(existingLock, {
      source: sourceKey,
      agent,
      scope,
      skill: sk.name,
    });
    if (!locked) {
      missing.push(sk.name);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `Frozen install failed: rulesync-gh.lock.yaml is missing entries for ${redactSourceForLog(sourceKey)} (agent=${agent}, scope=${scope}) skills: ${missing.join(", ")}. Run 'rulesync install --mode gh' to update the lockfile.`,
    );
  }
}

/**
 * Fetch, validate, and (under non-frozen) write a single skill's file tree,
 * returning the deployable files. Oversized or out-of-bounds files are skipped
 * with a warn log; SKILL.md files have provenance frontmatter injected.
 */
async function buildSkillDeployment(params: {
  sk: { name: string; path: string };
  allFiles: Awaited<ReturnType<typeof listDirectoryRecursive>>;
  client: GitHubClient;
  semaphore: Semaphore;
  owner: string;
  repo: string;
  resolvedSha: string;
  installRelDir: string;
  scope: GhScope;
  scopeRoot: string;
  sourceUrl: string;
  repository: string;
  provenanceRef: string;
  sourceKey: string;
  frozen: boolean;
  logger: Logger;
}): Promise<DeployedFile[]> {
  const {
    sk,
    allFiles,
    client,
    semaphore,
    owner,
    repo,
    resolvedSha,
    installRelDir,
    scope,
    scopeRoot,
    sourceUrl,
    repository,
    provenanceRef,
    sourceKey,
    frozen,
    logger,
  } = params;

  const deployed: DeployedFile[] = [];
  for (const file of allFiles) {
    if (file.size > MAX_FILE_SIZE) {
      logger.warn(
        `Skipping "${file.path}" from ${redactSourceForLog(sourceKey)}: ${formatMegabytes(file.size)}MB exceeds ${MAX_FILE_SIZE_MB}MB limit.`,
      );
      continue;
    }
    // Path of the file relative to the skill directory root upstream.
    const relativeToSkill = posix.relative(sk.path, toPosixPath(file.path));
    if (!relativeToSkill || relativeToSkill.startsWith("..") || posix.isAbsolute(relativeToSkill)) {
      logger.warn(
        `Skipping "${file.path}" from ${redactSourceForLog(sourceKey)}: resolved outside of "${sk.path}".`,
      );
      continue;
    }

    // Path under the scope root (relative). This is the value persisted to
    // the lockfile.
    const deployRelative = toPosixPath(join(installRelDir, sk.name, relativeToSkill));
    // Path-traversal hardening rooted at the scope root, then a tighter
    // check rooted at the per-(agent,scope) install dir to refuse anything
    // that escapes the agent-specific deployment directory.
    checkPathTraversal({ relativePath: deployRelative, intendedRootDir: scopeRoot });
    const installAbs = join(scopeRoot, installRelDir);
    const withinInstallDir = toPosixPath(join(sk.name, relativeToSkill));
    checkPathTraversal({ relativePath: withinInstallDir, intendedRootDir: installAbs });

    const isSkillFile = basename(file.path) === SKILL_FILE_NAME;
    const listed = { client, owner, repo, file, ref: resolvedSha };
    let fetched: string | Buffer;
    try {
      fetched = await withSemaphore<string | Buffer>(semaphore, () =>
        isSkillFile ? getListedFileContent(listed) : getListedFileBuffer(listed),
      );
    } catch (error) {
      if (!(error instanceof GitHubFileTooLargeError)) {
        throw error;
      }
      // A symlink to a file over the limit. A skill whose own SKILL.md is one
      // does not get here: `discoverValidatedSkills` refuses it.
      logger.warn(
        `Skipping "${file.path}" from ${redactSourceForLog(sourceKey)}: ${formatMegabytes(error.size)}MB exceeds ${MAX_FILE_SIZE_MB}MB limit.`,
      );
      continue;
    }
    const byteLength = Buffer.byteLength(fetched);
    if (byteLength > MAX_FILE_SIZE) {
      logger.warn(
        `Skipping "${file.path}" from ${redactSourceForLog(sourceKey)}: fetched ${formatMegabytes(byteLength)}MB exceeds ${MAX_FILE_SIZE_MB}MB limit.`,
      );
      continue;
    }

    // Inject provenance frontmatter into SKILL.md files. Other files
    // (e.g. supporting markdown, scripts) pass through unchanged.
    let content = fetched;
    if (typeof content === "string") {
      try {
        content = injectSourceMetadata({
          content,
          source: sourceUrl,
          repository,
          ref: provenanceRef,
        });
      } catch {
        // Frontmatter exists but is not parseable. Fall back to a fresh
        // prepend so we still record provenance — but warn the user.
        logger.warn(
          `Frontmatter in ${file.path} (${redactSourceForLog(sourceKey)}) is invalid. Prepending a fresh provenance block.`,
        );
        content = prependSourceMetadata({
          content,
          source: sourceUrl,
          repository,
          ref: provenanceRef,
        });
      }
    }

    const absolutePath = join(scopeRoot, deployRelative);
    // checkPathTraversal is textual only: a symbolic link committed to the
    // project would otherwise redirect the write — out of the project
    // (`.agents/skills -> ~/somewhere`), or into a sensitive file inside it
    // (`.agents/skills/x/config -> ../../../.git/config`). So no path
    // component under the project root may be a link. User scope is left
    // alone, since linking `~/.claude` into a dotfiles checkout is the user's
    // own, deliberate setup.
    const deployedFile: DeployedFile = {
      relativeToScopeRoot: deployRelative,
      absolutePath,
      content,
      ...(scope === "project" ? { symlinkFreeRoot: scopeRoot } : {}),
    };
    await assertDeployTargetIsSafe(deployedFile);
    deployed.push(deployedFile);

    if (!frozen) {
      await writeDeployedFile(deployedFile);
    }
  }
  return deployed;
}

/**
 * Frozen integrity check: refuse to overwrite known-good bytes with tampered
 * ones when the prior content_hash matches the rulesync format. Hashes not
 * written by rulesync are skipped (debug-logged), preserving the commit-SHA pin.
 */
function assertFrozenSkillIntegrity(params: {
  frozen: boolean;
  locked: GhLockInstallation | undefined;
  files: ReadonlyArray<{ path: string; content: string | Buffer }>;
  contentHash: string;
  sourceKey: string;
  skillName: string;
  agent: GhAgent;
  scope: GhScope;
  logger: Logger;
}): void {
  const { frozen, locked, files, contentHash, sourceKey, skillName, agent, scope, logger } = params;
  if (frozen && locked?.content_hash) {
    if (RULESYNC_CONTENT_HASH_REGEX.test(locked.content_hash)) {
      assertLockedContentHashMatches({
        files,
        contentHash,
        lockedContentHash: locked.content_hash,
        subject: `${redactSourceForLog(sourceKey)} skill "${skillName}" (agent=${agent}, scope=${scope})`,
        installCommand: "rulesync install --mode gh",
      });
    } else {
      logger.debug(
        `Skipping content_hash integrity check for ${redactSourceForLog(sourceKey)} skill "${skillName}": recorded hash "${locked.content_hash}" was not written by rulesync.`,
      );
    }
  }
}

async function removeStaleFile(params: {
  relativePath: string;
  scope: GhScope;
  target: StaleRemovalTarget;
  projectRoot: string;
  deployedIdentities: () => Promise<DeployedFileIdentities>;
  logger: Logger;
}): Promise<void> {
  const { relativePath, scope, target, projectRoot, deployedIdentities, logger } = params;
  const problem = skillDirPathProblem({ relativePath, skillDir: target.skillDir });
  if (problem !== undefined) {
    logger.warn(`Refusing to remove stale gh file ${problem}: ${quoteForLog(relativePath)}.`);
    return;
  }
  const scopeRoot = scope === "user" ? getHomeDirectory() : projectRoot;
  try {
    checkPathTraversal({ relativePath, intendedRootDir: scopeRoot });
  } catch {
    logger.warn(
      `Refusing to remove stale gh file outside ${scope} root: ${quoteForLog(relativePath)}.`,
    );
    return;
  }
  const absolute = join(scopeRoot, relativePath);
  if (
    await isOtherNameOfDeployedFile({
      absolutePath: absolute,
      relativePath,
      deployed: await deployedIdentities(),
    })
  ) {
    logger.debug(
      `Keeping stale gh file ${quoteForLog(relativePath)}: it is a file this run deployed, under another name.`,
    );
    return;
  }
  // No parent component below the link-free root may be a link; a stale file
  // that is itself a link is unlinked without following it. At project scope
  // that root is the project root. At user scope it is the agent's install
  // directory: linking `~/.claude` or the skills directory into a dotfiles
  // checkout is the user's own setup, as the deploy write assumes (see
  // `symlinkFreeRoot`), but rulesync never links a skill directory or
  // anything in it, so a link there leads to something the user keeps
  // elsewhere.
  const linkFreeRoot = scope === "user" ? join(scopeRoot, target.installDir) : scopeRoot;
  try {
    await removeFileWithoutFollowingSymlinks({ rootPath: linkFreeRoot, targetPath: absolute });
  } catch (error) {
    logger.warn(
      error instanceof PathOutsideRootError
        ? `Refusing to remove stale gh file ${quoteForLog(relativePath)}: ${stripControlCharacters(error.message)}`
        : `Skipping removal of stale gh file ${quoteForLog(relativePath)}: ${stripControlCharacters(formatError(error))}`,
    );
    return;
  }
  logger.debug(`Removed stale gh file: ${quoteForLog(relativePath)}`);
}
