import { createHash } from "node:crypto";
import { join } from "node:path";

import { getSourceTransport, type SourceEntry } from "../config/config.js";
import { RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH } from "../constants/rulesync-paths.js";
import {
  fileExists,
  normalizePosixDirPath,
  readFileContent,
  writeFileContent,
} from "../utils/file.js";
import { blankBom } from "../utils/jsonc.js";
import type { Logger } from "../utils/logger.js";
import * as v from "../utils/valibot.js";
import { sourceHasCredentials, stripSourceCredentials } from "./source-credentials.js";

/** Current lockfile format version. Bump when the schema changes. */
export const LOCKFILE_VERSION = 1;

/**
 * Schema for a single locked skill entry with content integrity.
 */
const LockedSkillSchema = v.object({
  integrity: v.string(),
});
export type LockedSkill = v.InferOutput<typeof LockedSkillSchema>;

/** Schema for a single locked rule entry with content integrity. */
const LockedRuleSchema = v.object({
  integrity: v.string(),
});
export type LockedRule = v.InferOutput<typeof LockedRuleSchema>;

/**
 * Schema for a single locked source entry.
 */
const LockedSourceSchema = v.object({
  requestedRef: v.optional(v.string()),
  resolvedRef: v.pipe(
    v.string(),
    v.check((value) => /^[0-9a-f]{40}$/.test(value), "resolvedRef must be a 40-character hex SHA"),
  ),
  resolvedAt: v.optional(v.string()),
  skills: v.record(v.string(), LockedSkillSchema),
  /**
   * The normalized `skills` selection the entry was written for. Absent from
   * lockfiles written before the selection was recorded.
   */
  skillSelection: v.optional(v.array(v.string())),
  /**
   * The normalized path the skills were read from in the source. Absent from
   * lockfiles written before the path was recorded.
   */
  skillsPath: v.optional(v.string()),
  rules: v.optional(v.record(v.string(), LockedRuleSchema)),
  ruleSelection: v.optional(v.array(v.string())),
  rulesPath: v.optional(v.string()),
  resolvedRuleNames: v.optional(v.array(v.string())),
  // Commands and subagents mirror the rule fields above. They are optional so
  // lockfiles written before sources could install them keep parsing as they
  // are, without a `lockfileVersion` bump.
  commands: v.optional(v.record(v.string(), LockedRuleSchema)),
  commandSelection: v.optional(v.array(v.string())),
  commandsPath: v.optional(v.string()),
  resolvedCommandNames: v.optional(v.array(v.string())),
  subagents: v.optional(v.record(v.string(), LockedRuleSchema)),
  subagentSelection: v.optional(v.array(v.string())),
  subagentsPath: v.optional(v.string()),
  resolvedSubagentNames: v.optional(v.array(v.string())),
});
export type LockedSource = v.InferOutput<typeof LockedSourceSchema>;

/**
 * Schema for the full lockfile (current version).
 */
const SourcesLockSchema = v.object({
  lockfileVersion: v.number(),
  sources: v.record(v.string(), LockedSourceSchema),
});
export type SourcesLock = v.InferOutput<typeof SourcesLockSchema>;

/**
 * Schema for the legacy v0 lockfile format (skills as string array, no version field).
 */
const LegacyLockedSourceSchema = v.object({
  resolvedRef: v.string(),
  skills: v.array(v.string()),
});

const LegacySourcesLockSchema = v.object({
  sources: v.record(v.string(), LegacyLockedSourceSchema),
});

/**
 * Migrate a legacy lockfile (string[] skills, no version) to the current format.
 * Skills get empty integrity since we can't compute it retroactively.
 */
function migrateLegacyLock(params: {
  legacy: v.InferOutput<typeof LegacySourcesLockSchema>;
  logger: Logger;
}): SourcesLock {
  const { legacy, logger } = params;
  const sources: Record<string, LockedSource> = {};
  for (const [key, entry] of Object.entries(legacy.sources)) {
    const skills: Record<string, LockedSkill> = {};
    for (const name of entry.skills) {
      skills[name] = { integrity: "" };
    }
    sources[key] = {
      resolvedRef: entry.resolvedRef,
      skills,
    };
  }
  logger.info(
    "Migrated legacy sources lockfile to version 1. Run 'rulesync install --update' to populate integrity hashes.",
  );
  return { lockfileVersion: LOCKFILE_VERSION, sources };
}

/**
 * Create an empty lockfile structure.
 */
export function createEmptyLock(): SourcesLock {
  return { lockfileVersion: LOCKFILE_VERSION, sources: {} };
}

/**
 * Read the lockfile from disk.
 * @returns The parsed lockfile, or an empty lockfile if it doesn't exist or is invalid.
 */
export async function readLockFile(params: {
  projectRoot: string;
  logger: Logger;
}): Promise<SourcesLock> {
  const { logger } = params;
  const lockPath = join(params.projectRoot, RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH);

  if (!(await fileExists(lockPath))) {
    logger.debug("No sources lockfile found, starting fresh.");
    return createEmptyLock();
  }

  try {
    const content = await readFileContent(lockPath);
    const data = JSON.parse(blankBom(content));

    // Try current schema first
    const result = v.safeParse(SourcesLockSchema, data);
    if (result.success) {
      return result.data;
    }

    // Try legacy schema (no lockfileVersion, skills as string[])
    const legacyResult = v.safeParse(LegacySourcesLockSchema, data);
    if (legacyResult.success) {
      return migrateLegacyLock({ legacy: legacyResult.data, logger });
    }

    logger.warn(
      `Invalid sources lockfile format (${RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH}). Starting fresh.`,
    );
    return createEmptyLock();
  } catch {
    logger.warn(
      `Failed to read sources lockfile (${RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH}). Starting fresh.`,
    );
    return createEmptyLock();
  }
}

/**
 * Write the lockfile to disk.
 */
export async function writeLockFile(params: {
  projectRoot: string;
  lock: SourcesLock;
  logger: Logger;
}): Promise<void> {
  const { logger } = params;
  const lockPath = join(params.projectRoot, RULESYNC_SOURCES_LOCK_RELATIVE_FILE_PATH);
  const content = JSON.stringify(params.lock, null, 2) + "\n";
  await writeFileContent(lockPath, content);
  logger.debug(`Wrote sources lockfile to ${lockPath}`);
}

/**
 * Compute a SHA-256 integrity hash for a skill's contents.
 * Takes a sorted list of [relativePath, content] pairs to produce a deterministic hash.
 */
export function computeSkillIntegrity(
  files: Array<{ path: string; content: string | Buffer }>,
): string {
  const hash = createHash("sha256");
  // Sort by path for deterministic ordering
  const sorted = files.toSorted((a, b) => a.path.localeCompare(b.path));
  for (const file of sorted) {
    hash.update(file.path);
    hash.update("\0");
    hash.update(file.content);
    hash.update("\0");
  }
  return `sha256-${hash.digest("hex")}`;
}

/** Compute a SHA-256 integrity hash for one rule file. */
export function computeRuleIntegrity(content: string): string {
  const hash = createHash("sha256");
  hash.update(content);
  return `sha256-${hash.digest("hex")}`;
}

/**
 * Normalize a source key for consistent lockfile lookups.
 * Strips URL credentials, URL prefixes, provider prefixes, trailing slashes,
 * .git suffix, and lowercases.
 *
 * The credentials of a source URL (`https://user:token@host/owner/repo`) are
 * dropped so that they are never written to the lockfile, which is meant to
 * be committed. A key written with them by an earlier version still matches,
 * since both sides of every lookup are normalized.
 */
export function normalizeSourceKey(source: string): string {
  return normalizeSourceKeyWith({ source, keepCredentials: false });
}

/**
 * {@link normalizeSourceKey}, optionally the way versions before the
 * credentials were dropped did it, which is the key those versions wrote.
 */
function normalizeSourceKeyWith(params: { source: string; keepCredentials: boolean }): string {
  let key = params.keepCredentials ? params.source : stripSourceCredentials(params.source);

  // Strip common URL prefixes
  for (const prefix of [
    "https://www.github.com/",
    "https://github.com/",
    "http://www.github.com/",
    "http://github.com/",
    "https://www.gitlab.com/",
    "https://gitlab.com/",
    "http://www.gitlab.com/",
    "http://gitlab.com/",
  ]) {
    if (key.toLowerCase().startsWith(prefix)) {
      key = key.substring(prefix.length);
      break;
    }
  }

  // Strip provider prefix
  for (const provider of ["github:", "gitlab:"]) {
    if (key.startsWith(provider)) {
      key = key.substring(provider.length);
      break;
    }
  }

  // Remove trailing slashes
  key = key.replace(/\/+$/, "");

  // Remove .git suffix from repo
  key = key.replace(/\.git$/, "");

  // Lowercase for case-insensitive matching
  key = key.toLowerCase();

  return key;
}

/**
 * Separates the repository part of a lock key from the qualifier that tells
 * apart several declared entries of the same repository.
 */
const LOCK_KEY_QUALIFIER_SEPARATOR = "#";

/**
 * Normalize a lock key for comparison. The repository part is normalized with
 * {@link normalizeSourceKey}; a qualifier (see {@link resolveSourceLockKeys})
 * is kept verbatim, since paths and refs are case-sensitive. A key without a
 * qualifier normalizes exactly as before qualifiers existed.
 */
export function normalizeLockKey(key: string): string {
  const separatorIndex = key.indexOf(LOCK_KEY_QUALIFIER_SEPARATOR);
  if (separatorIndex === -1) {
    return normalizeSourceKey(key);
  }
  return normalizeSourceKey(key.slice(0, separatorIndex)) + key.slice(separatorIndex);
}

/** The normalized repository part of a lock key, without its qualifier. */
export function getLockKeyRepository(key: string): string {
  const separatorIndex = key.indexOf(LOCK_KEY_QUALIFIER_SEPARATOR);
  return normalizeSourceKey(separatorIndex === -1 ? key : key.slice(0, separatorIndex));
}

function encodeLockKeyQualifierValue(value: string): string {
  return encodeURIComponent(value).replace(/%2F/gi, "/");
}

function normalizeLockKeyDirPath(dirPath: string): string {
  return normalizePosixDirPath(dirPath);
}

/**
 * The location fields of a declared entry that tell it apart from other
 * entries of the same repository, as a lock key qualifier (empty when the
 * entry declares none of them).
 */
function buildLockKeyQualifier(sourceEntry: SourceEntry): string {
  const parts: string[] = [];
  if (sourceEntry.path !== undefined) {
    parts.push(`path=${encodeLockKeyQualifierValue(normalizeLockKeyDirPath(sourceEntry.path))}`);
  }
  for (const field of ["rulesPath", "commandsPath", "subagentsPath"] as const) {
    const dirPath = sourceEntry[field];
    if (dirPath !== undefined) {
      parts.push(`${field}=${encodeLockKeyQualifierValue(normalizeLockKeyDirPath(dirPath))}`);
    }
  }
  if (sourceEntry.ref !== undefined) {
    parts.push(`ref=${encodeLockKeyQualifierValue(sourceEntry.ref)}`);
  }
  return parts.join("&");
}

/**
 * The key each declared source's lock entry is stored under, index-aligned
 * with `sources`.
 *
 * A repository declared once keeps the bare {@link normalizeSourceKey} key,
 * so lockfiles written before multiple entries per repository were supported
 * stay valid unchanged. Only when several git/GitHub entries normalize to the
 * same repository does each of them get a qualified key
 * (`owner/repo#path=plugins/team-a/skills&ref=main`) built from its `path`,
 * `rulesPath`, `commandsPath`, `subagentsPath` and `ref`, so each entry keeps its own lock entry, its own
 * curated-artifact cleanup and its own `--frozen` check. An entry declaring
 * none of those fields keeps the bare key, and entries declaring the same
 * location are told apart by their order (`entry=2`, `entry=3`, ...).
 *
 * npm-transport sources are locked in a separate lockfile by package name;
 * their key here is unused and left bare.
 */
export function resolveSourceLockKeys(sources: SourceEntry[]): string[] {
  return resolveSourceLockKeysWith({ sources, keepCredentials: false });
}

function resolveSourceLockKeysWith(params: {
  sources: SourceEntry[];
  keepCredentials: boolean;
}): string[] {
  const { sources, keepCredentials } = params;
  const bareKeys = sources.map((sourceEntry) =>
    normalizeSourceKeyWith({ source: sourceEntry.source, keepCredentials }),
  );
  const repositoryCounts = new Map<string, number>();
  sources.forEach((sourceEntry, index) => {
    if (getSourceTransport(sourceEntry) === "npm") return;
    const bareKey = bareKeys[index] ?? "";
    repositoryCounts.set(bareKey, (repositoryCounts.get(bareKey) ?? 0) + 1);
  });
  const qualifierCounts = new Map<string, number>();
  return sources.map((sourceEntry, index) => {
    const bareKey = bareKeys[index] ?? "";
    if (getSourceTransport(sourceEntry) === "npm" || (repositoryCounts.get(bareKey) ?? 0) < 2) {
      return bareKey;
    }
    const qualifier = buildLockKeyQualifier(sourceEntry);
    const base =
      qualifier === "" ? bareKey : `${bareKey}${LOCK_KEY_QUALIFIER_SEPARATOR}${qualifier}`;
    const occurrence = (qualifierCounts.get(base) ?? 0) + 1;
    qualifierCounts.set(base, occurrence);
    if (occurrence === 1) {
      return base;
    }
    const joiner = qualifier === "" ? LOCK_KEY_QUALIFIER_SEPARATOR : "&";
    return `${base}${joiner}entry=${occurrence}`;
  });
}

/**
 * Rewrite a lockfile that a version which kept source URLs whole wrote, so
 * that no key holds credentials (immutable; returns the same object when no
 * key carries credentials, which is how a lockfile already in today's form is
 * told).
 *
 * The move is driven by the declared sources and matches keys exactly: for
 * each declaration, the key that version wrote is computed (the same
 * resolution without dropping the credentials), and the entry under exactly
 * that key goes to the declaration's key of today. Matching through the
 * normalized key instead would confuse declarations of one repository that
 * differ only in their credentials, which that version kept apart by their
 * keys, and pin a declaration to another declaration's commit.
 *
 * This holds for a declaration without credentials too: next to one with
 * credentials it used to be the only declaration of its repository, under the
 * bare key, and is one of several now, possibly under a qualified key. All
 * moves are applied at once from the lockfile as it was read, since the key
 * one declaration leaves can be the key another one moves to.
 *
 * An entry that no declaration wrote is stale. It is kept, so that the usual
 * cleanup still removes the artifacts it lists before pruning it: under its
 * clean key when no declaration owns that key and nothing else has it, and
 * otherwise under a `stale=N` qualifier that no declaration resolves to.
 */
export function migrateCredentialLockKeys(params: {
  lock: SourcesLock;
  sources: SourceEntry[];
  lockKeys: string[];
}): SourcesLock {
  const { lock, sources, lockKeys } = params;
  const storedKeys = Object.keys(lock.sources);
  if (!storedKeys.some(sourceHasCredentials)) {
    return lock;
  }
  const legacyKeys = resolveSourceLockKeysWith({ sources, keepCredentials: true });
  // Stored key -> today's key, for every entry a declaration owns. An entry
  // that stays where it is maps to itself, which keeps it from being taken
  // for a stale one below.
  const moves = new Map<string, string>();
  const ownedKeys = new Set<string>();
  // A key is matched as that version compared keys: normalized, credentials kept.
  const normalizeLegacyKey = (key: string): string => {
    const separatorIndex = key.indexOf(LOCK_KEY_QUALIFIER_SEPARATOR);
    const repository = separatorIndex === -1 ? key : key.slice(0, separatorIndex);
    const qualifier = separatorIndex === -1 ? "" : key.slice(separatorIndex);
    return normalizeSourceKeyWith({ source: repository, keepCredentials: true }) + qualifier;
  };
  const storedKeyByLegacyKey = new Map<string, string>();
  for (const key of storedKeys) {
    const legacyKey = normalizeLegacyKey(key);
    if (!storedKeyByLegacyKey.has(legacyKey)) {
      storedKeyByLegacyKey.set(legacyKey, key);
    }
  }
  sources.forEach((sourceEntry, index) => {
    const lockKey = lockKeys[index];
    const legacyKey = legacyKeys[index];
    if (
      getSourceTransport(sourceEntry) === "npm" ||
      lockKey === undefined ||
      legacyKey === undefined
    ) {
      return;
    }
    const targetKey = normalizeLockKey(lockKey);
    ownedKeys.add(targetKey);
    const storedKey = storedKeyByLegacyKey.get(normalizeLegacyKey(legacyKey));
    if (storedKey !== undefined && !moves.has(storedKey)) {
      moves.set(storedKey, targetKey);
    }
  });

  const result = new Map<string, LockedSource>();
  for (const [fromKey, targetKey] of moves) {
    const entry = lock.sources[fromKey];
    if (entry !== undefined && !result.has(targetKey)) {
      result.set(targetKey, entry);
    }
  }
  const takenKeys = new Set([...result.keys(), ...ownedKeys]);
  for (const [key, entry] of Object.entries(lock.sources)) {
    if (moves.has(key)) {
      continue;
    }
    // A key without credentials is kept as written while it is free.
    const cleanKey = sourceHasCredentials(key) ? normalizeLockKey(key) : key;
    let freeKey = cleanKey;
    for (let count = 1; takenKeys.has(normalizeLockKey(freeKey)); count++) {
      const joiner = cleanKey.includes(LOCK_KEY_QUALIFIER_SEPARATOR)
        ? "&"
        : LOCK_KEY_QUALIFIER_SEPARATOR;
      freeKey = `${cleanKey}${joiner}stale=${count}`;
    }
    takenKeys.add(normalizeLockKey(freeKey));
    result.set(freeKey, entry);
  }
  return { lockfileVersion: lock.lockfileVersion, sources: Object.fromEntries(result) };
}

/**
 * Move a lock entry to another key, keeping its position-independent content
 * unchanged (immutable — returns a fresh lock object).
 */
export function renameLockedSource(params: {
  lock: SourcesLock;
  fromKey: string;
  toKey: string;
}): SourcesLock {
  const { lock, fromKey, toKey } = params;
  const entry = getLockedSource(lock, fromKey);
  if (entry === undefined) {
    return lock;
  }
  const normalizedFrom = normalizeLockKey(fromKey);
  const remaining: Record<string, LockedSource> = {};
  for (const [key, value] of Object.entries(lock.sources)) {
    if (normalizeLockKey(key) !== normalizedFrom) {
      remaining[key] = value;
    }
  }
  return setLockedSource(
    { lockfileVersion: lock.lockfileVersion, sources: remaining },
    toKey,
    entry,
  );
}

/**
 * Get the locked entry for a lock key (see {@link resolveSourceLockKeys}),
 * if it exists.
 */
export function getLockedSource(lock: SourcesLock, lockKey: string): LockedSource | undefined {
  const normalized = normalizeLockKey(lockKey);
  // Look up by normalized key
  for (const [key, value] of Object.entries(lock.sources)) {
    if (normalizeLockKey(key) === normalized) {
      return value;
    }
  }
  return undefined;
}

/**
 * Set (or update) a locked entry for a lock key.
 */
export function setLockedSource(
  lock: SourcesLock,
  lockKey: string,
  entry: LockedSource,
): SourcesLock {
  const normalized = normalizeLockKey(lockKey);
  // Remove any existing entries with the same normalized key
  const filteredSources: Record<string, LockedSource> = {};
  for (const [key, value] of Object.entries(lock.sources)) {
    if (normalizeLockKey(key) !== normalized) {
      filteredSources[key] = value;
    }
  }
  return {
    lockfileVersion: lock.lockfileVersion,
    sources: {
      ...filteredSources,
      [normalized]: entry,
    },
  };
}

/**
 * Get the skill names from a locked source entry.
 */
export function getLockedSkillNames(entry: LockedSource): string[] {
  return Object.keys(entry.skills);
}

/**
 * The features a source installs as one Markdown file per item, each locked
 * with the same four fields (`rules` / `ruleSelection` / `rulesPath` /
 * `resolvedRuleNames`, and the command and subagent counterparts).
 */
export const SOURCE_FILE_FEATURES = ["rules", "commands", "subagents"] as const;
export type SourceFileFeature = (typeof SOURCE_FILE_FEATURES)[number];

/** Build a value for each per-file feature. */
export function mapFileFeatures<T>(
  map: (feature: SourceFileFeature) => T,
): Record<SourceFileFeature, T> {
  return { rules: map("rules"), commands: map("commands"), subagents: map("subagents") };
}

/** The lock fields of every per-file feature, shared by both lockfiles. */
export type FileFeatureLockFields = Pick<
  LockedSource,
  | "rules"
  | "ruleSelection"
  | "rulesPath"
  | "resolvedRuleNames"
  | "commands"
  | "commandSelection"
  | "commandsPath"
  | "resolvedCommandNames"
  | "subagents"
  | "subagentSelection"
  | "subagentsPath"
  | "resolvedSubagentNames"
>;

/** One per-file feature's side of a lock entry, independent of its field names. */
export type LockedFileFeatureState = {
  items: Record<string, LockedRule> | undefined;
  selection: string[] | undefined;
  path: string | undefined;
  resolvedNames: string[] | undefined;
};

/** Read one per-file feature's lock fields from a lock entry. */
export function getLockedFileFeatureState(
  entry: FileFeatureLockFields,
  feature: SourceFileFeature,
): LockedFileFeatureState {
  switch (feature) {
    case "rules":
      return {
        items: entry.rules,
        selection: entry.ruleSelection,
        path: entry.rulesPath,
        resolvedNames: entry.resolvedRuleNames,
      };
    case "commands":
      return {
        items: entry.commands,
        selection: entry.commandSelection,
        path: entry.commandsPath,
        resolvedNames: entry.resolvedCommandNames,
      };
    case "subagents":
      return {
        items: entry.subagents,
        selection: entry.subagentSelection,
        path: entry.subagentsPath,
        resolvedNames: entry.resolvedSubagentNames,
      };
  }
}

/** The lock fields that record one per-file feature's state. */
export function toFileFeatureLockFields(
  feature: SourceFileFeature,
  state: LockedFileFeatureState,
): FileFeatureLockFields {
  switch (feature) {
    case "rules":
      return {
        rules: state.items,
        ruleSelection: state.selection,
        rulesPath: state.path,
        resolvedRuleNames: state.resolvedNames,
      };
    case "commands":
      return {
        commands: state.items,
        commandSelection: state.selection,
        commandsPath: state.path,
        resolvedCommandNames: state.resolvedNames,
      };
    case "subagents":
      return {
        subagents: state.items,
        subagentSelection: state.selection,
        subagentsPath: state.path,
        resolvedSubagentNames: state.resolvedNames,
      };
  }
}

/** The item names one per-file feature of a lock entry locks. */
export function getLockedFileNames(
  entry: FileFeatureLockFields,
  feature: SourceFileFeature,
): string[] {
  return Object.keys(getLockedFileFeatureState(entry, feature).items ?? {});
}
