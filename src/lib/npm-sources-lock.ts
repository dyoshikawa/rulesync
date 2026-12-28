import { join } from "node:path";

import { RULESYNC_NPM_SOURCES_LOCK_RELATIVE_FILE_PATH } from "../constants/rulesync-paths.js";
import { fileExists, readFileContent, writeFileContent } from "../utils/file.js";
import { blankBom } from "../utils/jsonc.js";
import type { Logger } from "../utils/logger.js";
import * as v from "../utils/valibot.js";
import { stripSourceCredentials, stripSourceQueryAndFragment } from "./source-credentials.js";

/**
 * Lockfile for npm-transport sources (EXPERIMENTAL), written to
 * `rulesync-npm.lock.json` at the project root. Kept separate from the main
 * `rulesync.lock` because that lockfile pins git commit SHAs, while npm
 * sources pin a resolved package version plus the registry tarball integrity.
 * Mirrors the conventions of the gh (`rulesync-gh.lock.yaml`) and apm
 * (`rulesync-apm.lock.yaml`) lockfiles, which are also mode/transport-specific.
 */

/** Current npm lockfile format version. Bump when the schema changes. */
export const NPM_LOCKFILE_VERSION = 1;

const NpmLockedSkillSchema = v.object({
  integrity: v.string(),
});

/**
 * Schema for a single locked npm source entry.
 */
const NpmLockedSourceSchema = v.object({
  registry: v.optional(v.string()),
  requestedVersion: v.optional(v.string()),
  resolvedVersion: v.string(),
  /** SRI integrity of the package tarball as reported by the registry. */
  integrity: v.optional(v.string()),
  resolvedAt: v.optional(v.string()),
  skills: v.record(v.string(), NpmLockedSkillSchema),
  /**
   * The normalized `skills` selection the entry was written for. Absent from
   * lockfiles written before the selection was recorded.
   */
  skillSelection: v.optional(v.array(v.string())),
  /**
   * The normalized path the skills were read from in the package. Absent from
   * lockfiles written before the path was recorded.
   */
  skillsPath: v.optional(v.string()),
  rules: v.optional(v.record(v.string(), NpmLockedSkillSchema)),
  ruleSelection: v.optional(v.array(v.string())),
  rulesPath: v.optional(v.string()),
  resolvedRuleNames: v.optional(v.array(v.string())),
  commands: v.optional(v.record(v.string(), NpmLockedSkillSchema)),
  commandSelection: v.optional(v.array(v.string())),
  commandsPath: v.optional(v.string()),
  resolvedCommandNames: v.optional(v.array(v.string())),
  subagents: v.optional(v.record(v.string(), NpmLockedSkillSchema)),
  subagentSelection: v.optional(v.array(v.string())),
  subagentsPath: v.optional(v.string()),
  resolvedSubagentNames: v.optional(v.array(v.string())),
});
export type NpmLockedSource = v.InferOutput<typeof NpmLockedSourceSchema>;

const NpmSourcesLockSchema = v.object({
  lockfileVersion: v.number(),
  sources: v.record(v.string(), NpmLockedSourceSchema),
});
export type NpmSourcesLock = v.InferOutput<typeof NpmSourcesLockSchema>;

/**
 * Create an empty npm lockfile structure.
 */
export function createEmptyNpmLock(): NpmSourcesLock {
  return { lockfileVersion: NPM_LOCKFILE_VERSION, sources: {} };
}

/**
 * Read the npm lockfile from disk.
 * @returns The parsed lockfile, or an empty lockfile if it doesn't exist or is invalid.
 */
export async function readNpmLockFile(params: {
  projectRoot: string;
  logger: Logger;
}): Promise<NpmSourcesLock> {
  const { logger } = params;
  const lockPath = join(params.projectRoot, RULESYNC_NPM_SOURCES_LOCK_RELATIVE_FILE_PATH);

  if (!(await fileExists(lockPath))) {
    logger.debug("No npm sources lockfile found, starting fresh.");
    return createEmptyNpmLock();
  }

  try {
    const content = await readFileContent(lockPath);
    const result = v.safeParse(NpmSourcesLockSchema, JSON.parse(blankBom(content)));
    if (result.success) {
      return result.data;
    }
    logger.warn(
      `Invalid npm sources lockfile format (${RULESYNC_NPM_SOURCES_LOCK_RELATIVE_FILE_PATH}). Starting fresh.`,
    );
    return createEmptyNpmLock();
  } catch {
    logger.warn(
      `Failed to read npm sources lockfile (${RULESYNC_NPM_SOURCES_LOCK_RELATIVE_FILE_PATH}). Starting fresh.`,
    );
    return createEmptyNpmLock();
  }
}

/**
 * Write the npm lockfile to disk.
 */
export async function writeNpmLockFile(params: {
  projectRoot: string;
  lock: NpmSourcesLock;
  logger: Logger;
}): Promise<void> {
  const { logger } = params;
  const lockPath = join(params.projectRoot, RULESYNC_NPM_SOURCES_LOCK_RELATIVE_FILE_PATH);
  const content = JSON.stringify(params.lock, null, 2) + "\n";
  await writeFileContent(lockPath, content);
  logger.debug(`Wrote npm sources lockfile to ${lockPath}`);
}

/**
 * Normalize an npm source key (package name) for lockfile lookups.
 */
export function normalizeNpmSourceKey(source: string): string {
  return source.trim();
}

/**
 * Get the locked entry for an npm source key, if it exists.
 */
export function getNpmLockedSource(
  lock: NpmSourcesLock,
  sourceKey: string,
): NpmLockedSource | undefined {
  const normalized = normalizeNpmSourceKey(sourceKey);
  return Object.prototype.hasOwnProperty.call(lock.sources, normalized)
    ? lock.sources[normalized]
    : undefined;
}

/**
 * Set (or update) a locked entry for an npm source key (immutable).
 */
export function setNpmLockedSource(
  lock: NpmSourcesLock,
  sourceKey: string,
  entry: NpmLockedSource,
): NpmSourcesLock {
  return {
    lockfileVersion: lock.lockfileVersion,
    sources: {
      ...lock.sources,
      [normalizeNpmSourceKey(sourceKey)]: entry,
    },
  };
}

/**
 * Get the skill names from a locked npm source entry.
 */
export function getNpmLockedSkillNames(entry: NpmLockedSource): string[] {
  return Object.keys(entry.skills);
}

/**
 * The `registry` of an npm source in the form the lockfile records it:
 * without user information, query string and fragment. Unlike the git
 * lockfiles, which keep the query string of a source URL because it is part of
 * what the source names, the npm lockfile only records the registry for
 * reference: nothing reads it back, and the query string and fragment of a
 * registry URL are never sent, because each request URL is resolved against
 * the registry URL as a relative path, which drops them. A token there would
 * be written to a committed file for nothing.
 */
export function registryForLockfile(registry: string): string {
  return stripSourceQueryAndFragment(stripSourceCredentials(registry));
}

/**
 * `lock` with every entry's `registry` in the form `registryForLockfile`
 * gives, so that a lockfile written by an earlier version, which recorded the
 * registry as declared, is rewritten without its credentials and query
 * string. Returns `lock` itself when every entry is in that form already.
 */
export function normalizeNpmLockRegistries(lock: NpmSourcesLock): NpmSourcesLock {
  const entries = Object.entries(lock.sources);
  const changed = entries.some(
    ([, entry]) =>
      entry.registry !== undefined && entry.registry !== registryForLockfile(entry.registry),
  );
  if (!changed) {
    return lock;
  }
  return {
    ...lock,
    sources: Object.fromEntries(
      entries.map(([key, entry]) => [
        key,
        entry.registry === undefined
          ? entry
          : { ...entry, registry: registryForLockfile(entry.registry) },
      ]),
    ),
  };
}
