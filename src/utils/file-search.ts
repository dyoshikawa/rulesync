import { type Dirent, lstatSync, readdirSync, realpathSync, type Stats, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { gitIgnoresCase } from "./git-ignore-case.js";
import {
  foldCase,
  type IgnoreRule,
  judgeDirectory,
  parseIgnoreRules,
  toByteNames,
} from "./gitignore-rules.js";
import { readRegularFileSync } from "./regular-file.js";
import {
  advanceMatch,
  canContinue,
  contentsOf,
  endsInDirectoryName,
  entersAnyDepth,
  hasWildcard,
  isMatch,
  literalPrefix,
  matchesAnyDepth,
  type MatchState,
  parseSearchPattern,
  type SearchPattern,
  spellPattern,
  startMatch,
} from "./search-pattern.js";

/**
 * The walks over a directory tree behind `findFilesByGlobs` and
 * `filterOutPathsInGitIgnoredDirectories`. What a pattern or an ignore rule
 * matches is decided in `search-pattern.ts` and `gitignore-rules.ts`; this
 * module only reads directories.
 */

type EntryType = "file" | "dir" | "all";

type WalkOptions = {
  type: EntryType;
  followSymbolicLinks: boolean;
  suppressErrors: boolean;
  skipDirectory: ((dirPath: string) => boolean) | undefined;
};

/** Patterns a search leaves out, and how far the path of the walk got through them. */
type Exclusions = readonly { pattern: SearchPattern; state: MatchState }[];

type EntryKind = { isFile: () => boolean; isDirectory: () => boolean };

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/** Run `read`, answering `undefined` for a missing path and, when asked to, for any failure. */
function readOrSkip<T>(read: () => T, suppressErrors: boolean): T | undefined {
  try {
    return read();
  } catch (error) {
    if (suppressErrors || hasErrorCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
}

function assertUsableRoot(directory: string): void {
  let stats: Stats | undefined;
  try {
    stats = statSync(directory);
  } catch {
    // A missing directory holds nothing; an unreadable one fails when it is read.
    return;
  }
  if (!stats.isDirectory()) {
    throw new Error(`The \`cwd\` option must be a path to a directory, got: ${directory}`);
  }
}

function isDirectoryAt(path: string, followSymbolicLinks: boolean): boolean {
  try {
    return (followSymbolicLinks ? statSync(path) : lstatSync(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Parse `pattern`, together with the one for the contents of what it names when
 * it names a directory: a tool may keep `AGENTS.md` or `.rules` as a directory,
 * and the files in it are then what the pattern stands for.
 */
function parseWithContents({
  pattern,
  dot,
  cwd,
  followSymbolicLinks,
}: {
  pattern: string;
  dot: boolean;
  cwd: string;
  followSymbolicLinks: boolean;
}): SearchPattern[] {
  const parsed = parseSearchPattern({ pattern, dot });
  const namesDirectory =
    !pattern.endsWith("/**") && isDirectoryAt(resolve(cwd, pattern), followSymbolicLinks);
  return parsed.flatMap((one) =>
    namesDirectory || endsInDirectoryName(one) ? [one, contentsOf(one)] : [one],
  );
}

/**
 * The absolute paths of the entries `patterns` match, in no particular order and
 * posix-separated on every platform (`C:/project/a.md`).
 *
 * A pattern starting with `!` excludes from the results of the patterns before
 * it, `ignore` from those of every pattern; a directory either one matches is
 * not read. Each pattern is searched for on its own, so one walk's record of
 * where it has been never cuts another one short.
 */
export function searchFiles({
  patterns,
  ignore = [],
  cwd = process.cwd(),
  dot = false,
  ...walkOptions
}: {
  patterns: readonly string[];
  ignore?: readonly string[];
  cwd?: string;
  dot?: boolean;
} & WalkOptions): Set<string> {
  const { followSymbolicLinks } = walkOptions;
  const root = resolve(cwd);
  assertUsableRoot(cwd);
  const parse = (pattern: string, matchesDot: boolean): SearchPattern[] =>
    parseWithContents({ pattern, dot: matchesDot, cwd: root, followSymbolicLinks });

  const found = new Set<string>();
  for (const { included, excluded } of groupByExclusions(patterns)) {
    // Whatever `dot` says, nothing an exclusion matches is reported.
    const hidden = [...ignore, ...excluded].flatMap((pattern) =>
      parse(pattern, true).map((parsed) => ({ parsed, cutsTree: cutsTree({ pattern, parsed }) })),
    );
    // A hidden directory is only kept from being read, too, when `dot` is set
    // or the exclusion spells its dot out.
    const cut = hidden.filter((one) => one.cutsTree).map(({ parsed }) => ({ ...parsed, dot }));
    const parsed = included.flatMap((pattern) => parse(pattern, dot));
    // Paths named outright come first where the order shows, which is only in
    // which of several failures is reported.
    const searched = followSymbolicLinks
      ? parsed
      : [...parsed.filter((one) => !hasWildcard(one)), ...parsed.filter(hasWildcard)];
    // Without links to follow, patterns starting in different directories are
    // searched for from `cwd` as soon as one of them has to be: a directory an
    // earlier part of a pattern names is then read only where it exists.
    const fromCwd =
      !followSymbolicLinks &&
      searched.some((pattern) => pattern.root === "" && pattern.literalPrefixLength === 0);
    for (const pattern of searched) {
      const params = {
        pattern,
        cwd: root,
        hidden: startExclusions(
          hidden.map((exclusion) => exclusion.parsed),
          pattern,
        ),
        cut: startExclusions(cut, pattern),
        found,
        options: walkOptions,
      };
      if (hasWildcard(pattern)) {
        walk({ ...params, fromCwd: fromCwd && pattern.root === "" });
      } else {
        lookUp(params);
      }
    }
  }
  return found;
}

/**
 * Whether the directories an exclusion matches are not read either. That holds
 * for `dir/**` and `dir`, while `*.md` or `**\/a*` only leave out what they
 * name: a file inside a directory called `notes.md` is still found.
 */
function cutsTree({ pattern, parsed }: { pattern: string; parsed: SearchPattern }): boolean {
  return /[^/]\/\*\*$/.test(spellPattern(parsed)) || !/[*{][^/]*$/.test(pattern);
}

/**
 * The runs of patterns to search for, each with the `!` patterns that follow
 * it, without their `!`: an exclusion covers what comes before it.
 */
function groupByExclusions(
  patterns: readonly string[],
): { included: string[]; excluded: string[] }[] {
  const groups: { included: string[]; excluded: string[] }[] = [];
  let excluded: string[] = [];
  for (const pattern of patterns.toReversed()) {
    if (pattern.startsWith("!")) {
      excluded = [pattern.slice(1), ...excluded];
    } else if (groups[0]?.excluded.length === excluded.length) {
      groups[0].included.unshift(pattern);
    } else {
      groups.unshift({ included: [pattern], excluded });
    }
  }
  if (groups.length === 0) {
    throw new Error("A file search needs at least one pattern that does not start with `!`.");
  }
  return groups;
}

function startExclusions(excluded: readonly SearchPattern[], searched: SearchPattern): Exclusions {
  return excluded.map((pattern) => {
    if (pattern.root !== "" && pattern.root !== searched.root) {
      throw new Error(
        `Unsupported file search exclusion ${JSON.stringify(spellPattern(pattern))}: an absolute exclusion needs an absolute pattern below the same root.`,
      );
    }
    const state = startMatch(pattern);
    return {
      pattern,
      // Below an absolute pattern a relative exclusion sees the whole path, so
      // only one starting with `**` can match anything there.
      state: pattern.root === "" && searched.root !== "" ? advanceMatch(pattern, state, "") : state,
    };
  });
}

function advanceExclusions(exclusions: Exclusions, name: string): Exclusions {
  const advanced: { pattern: SearchPattern; state: MatchState }[] = [];
  for (const { pattern, state } of exclusions) {
    const next = advanceMatch(pattern, state, name);
    if (next.length > 0) {
      advanced.push({ pattern, state: next });
    }
  }
  return advanced;
}

function isExcluded(exclusions: Exclusions, isDirectory: boolean): boolean {
  return exclusions.some(({ pattern, state }) => isMatch(pattern, state, { isDirectory }));
}

function isWanted(type: EntryType, entry: EntryKind): boolean {
  return type === "all" || (type === "file" ? entry.isFile() : entry.isDirectory());
}

type SearchParams = {
  pattern: SearchPattern;
  cwd: string;
  hidden: Exclusions;
  cut: Exclusions;
  found: Set<string>;
  options: WalkOptions;
};

/** Find what a pattern without a wildcard names, without reading a directory. */
function lookUp({ pattern, cwd, hidden, found, options }: SearchParams): void {
  const path = resolve(cwd, spellPattern(pattern));
  const entry = readOrSkip(() => {
    const stats = lstatSync(path);
    return stats.isSymbolicLink() && options.followSymbolicLinks ? statSync(path) : stats;
  }, options.suppressErrors);
  if (
    entry !== undefined &&
    isWanted(options.type, entry) &&
    !isExcluded(literalPrefix(pattern).reduce(advanceExclusions, hidden), entry.isDirectory())
  ) {
    found.add(toPosix(path));
  }
}

/** A directory a walk is about to read. */
type PendingDirectory = {
  path: string;
  state: MatchState;
  hidden: Exclusions;
  cut: Exclusions;
  /** Whether a `**` was reached, below which every directory is read. */
  isAnyDepth: boolean;
  /** The real paths of the directories above it in the same walk. */
  realAncestors: readonly string[];
};

/** The directory a walk starts in: `cwd`, or the one the literal start of the pattern names. */
function startDirectory({
  pattern,
  cwd,
  hidden,
  cut,
  fromCwd,
}: Pick<SearchParams, "pattern" | "cwd" | "hidden" | "cut"> & {
  fromCwd: boolean;
}): PendingDirectory {
  const prefix = fromCwd ? [] : literalPrefix(pattern);
  const state = prefix.reduce(
    (reached, name) => advanceMatch(pattern, reached, name),
    startMatch(pattern),
  );
  return {
    path: resolve(cwd, pattern.root, ...prefix),
    state,
    hidden: prefix.reduce(advanceExclusions, hidden),
    cut: prefix.reduce(advanceExclusions, cut),
    isAnyDepth: entersAnyDepth(pattern, state),
    realAncestors: [],
  };
}

const NOTHING_OPENED = { entries: [], realAncestors: [] };

/**
 * The entries of a directory and the real paths down to it, or `undefined` for
 * one the walk leaves alone: a skipped one, one it is already inside, or one it
 * cannot read.
 */
function openDirectory(
  { path, realAncestors }: PendingDirectory,
  { followSymbolicLinks, suppressErrors, skipDirectory }: WalkOptions,
): { entries: Dirent[]; realAncestors: readonly string[] } | undefined {
  if (skipDirectory?.(path)) {
    return undefined;
  }
  const realPaths = followSymbolicLinks ? withRealPath(path, realAncestors) : realAncestors;
  if (realPaths === undefined) {
    return undefined;
  }
  const entries = readOrSkip(() => readdirSync(path, { withFileTypes: true }), suppressErrors);
  return entries && { entries, realAncestors: realPaths };
}

function walk({
  pattern,
  cwd,
  hidden,
  cut,
  found,
  fromCwd,
  options,
}: SearchParams & { fromCwd: boolean }): void {
  const { type, followSymbolicLinks } = options;
  const pending = [startDirectory({ pattern, cwd, hidden, cut, fromCwd })];
  // Breadth first; the array grows while it is read.
  for (const directory of pending) {
    const { entries, realAncestors } = openDirectory(directory, options) ?? NOTHING_OPENED;
    for (const entry of entries) {
      const kind =
        followSymbolicLinks && entry.isSymbolicLink()
          ? followLink(entry, join(directory.path, entry.name))
          : entry;
      const isDirectory = kind.isDirectory();
      const entryState = advanceMatch(pattern, directory.state, entry.name);
      const matches = isMatch(pattern, entryState, { isDirectory }) && isWanted(type, kind);
      const isAnyDepth = directory.isAnyDepth || entersAnyDepth(pattern, entryState);
      const continues = isDirectory && (isAnyDepth || canContinue(pattern, entryState));
      if (!matches && !continues) {
        continue;
      }
      const path = join(directory.path, entry.name);
      const entryHidden = advanceExclusions(directory.hidden, entry.name);
      if (matches && !isExcluded(entryHidden, isDirectory)) {
        found.add(toPosix(path));
      }
      const entryCut = continues ? advanceExclusions(directory.cut, entry.name) : [];
      if (continues && !isExcluded(entryCut, false)) {
        pending.push({
          path,
          state: entryState,
          hidden: entryHidden,
          cut: entryCut,
          isAnyDepth,
          realAncestors,
        });
      }
    }
  }
}

/** What a link stands for; one that leads nowhere stays a link. */
function followLink(entry: Dirent, path: string): EntryKind {
  try {
    return statSync(path);
  } catch {
    return entry;
  }
}

/**
 * `realAncestors` with the real path of `directory` added, or `undefined` when
 * that is already among them -- the loop check `find -L` makes. Without it, a
 * walk follows a directory link cycle until the kernel's ELOOP limit, and two
 * links back to one directory (`a -> .`, `b -> .`) double the walk at every
 * level, so it never finishes in practice.
 *
 * Only ancestors are compared, not every directory seen: a link that aliases a
 * sibling (`aaa -> zzz`) is still walked, so both names reach the deduplication
 * in `findFilesByGlobs` and the real path can represent the file. A directory
 * cut here only repeats one the walk is already inside, so its files are still
 * found under the ancestor's path (a pattern that names the looping link itself,
 * like `**\/loop/*.md`, no longer matches through it), and every endless descent
 * must repeat such a real path, so the walk always ends without a depth cap.
 */
function withRealPath(
  directory: string,
  realAncestors: readonly string[],
): readonly string[] | undefined {
  let real: string;
  try {
    real = realpathSync.native(directory);
  } catch {
    // Leave an unresolvable directory to `readdirSync` and its own error.
    return realAncestors;
  }
  return realAncestors.includes(real) ? undefined : [...realAncestors, real];
}

/** Directories no `.gitignore` is looked for in, as their contents are never tracked. */
const DIRECTORIES_WITHOUT_IGNORE_FILES: ReadonlySet<string> = new Set([".git", "node_modules"]);

const GITIGNORE_FILE_NAME = ".gitignore";

/** The rules of an ignore file, the depth of its directory, and the ones above it. */
type RuleScope = { rules: readonly IgnoreRule[]; depth: number; outer: RuleScope | undefined };

/**
 * Read the `.gitignore` files at and below `rootDir` and return a check that
 * tells whether they ignore a directory, given as an absolute posix-separated
 * path with a trailing slash. A directory outside `rootDir` is never ignored.
 *
 * As in Git, a directory that is ignored takes everything below it with it, so
 * neither a rule nor a `.gitignore` in there can include it again; such a
 * directory is not read. A `.gitignore` that is a symbolic link is not read
 * and links to directories are not followed. Unlike Git, the ones inside
 * `node_modules` are not read either.
 *
 * With `suppressErrors` a directory or an ignore file that cannot be read
 * counts as an empty one; without it the first failure is thrown.
 */
export function readGitignoreFiles({
  rootDir,
  suppressErrors,
}: {
  rootDir: string;
  suppressErrors: boolean;
}): (directory: string) => boolean {
  const root = resolve(rootDir);
  assertUsableRoot(rootDir);
  const ignoreCase = gitIgnoresCase(root);
  // The directory of an ignore file is compared like the names in its rules.
  const keyOf = (directory: string): string => (ignoreCase ? foldCase(directory) : directory);
  /** The rules by the directory of their file, relative to the root (`""`). */
  const rulesByDirectory = new Map<string, readonly IgnoreRule[]>();
  const scopes = new Map<string, RuleScope | undefined>();
  const verdicts = new Map<string, boolean>([["", false]]);

  /** Whether a directory, spelled relative to the root, is ignored. */
  const isIgnored = (directory: string): boolean => {
    const known = verdicts.get(directory);
    if (known !== undefined) {
      return known;
    }
    const verdict = isIgnored(parentOf(directory)) || (judgeByNearestRule(directory) ?? false);
    verdicts.set(directory, verdict);
    return verdict;
  };

  /** What the closest ignore file with a rule about a directory says. */
  const judgeByNearestRule = (directory: string): boolean | undefined => {
    const names = toByteNames(directory, ignoreCase);
    for (let scope = scopeIn(parentOf(directory)); scope !== undefined; scope = scope.outer) {
      const judged = judgeDirectory(scope.rules, names, scope.depth);
      if (judged !== undefined) {
        return judged;
      }
    }
    return undefined;
  };

  /** The ignore files that apply to what `directory` holds, the closest one first. */
  const scopeIn = (directory: string): RuleScope | undefined => {
    if (scopes.has(directory)) {
      return scopes.get(directory);
    }
    const outer = directory === "" ? undefined : scopeIn(parentOf(directory));
    const rules = rulesByDirectory.get(keyOf(directory));
    const depth = directory === "" ? 0 : directory.split("/").length;
    const scope = rules === undefined ? outer : { rules, depth, outer };
    scopes.set(directory, scope);
    return scope;
  };

  let failure: Error | undefined;
  const pending = [""];
  for (const directory of pending) {
    const path = join(root, directory);
    const entries = readOrSkip(() => readdirSync(path, { withFileTypes: true }), suppressErrors);
    if (entries === undefined) {
      continue;
    }
    if (
      matchesAnyDepth(directory, true) &&
      entries.some((entry) => entry.name === GITIGNORE_FILE_NAME && entry.isFile())
    ) {
      const filePath = join(path, GITIGNORE_FILE_NAME);
      try {
        const content = readRegularFileSync(filePath);
        // Directories whose names differ in case only share their rules.
        rulesByDirectory.set(keyOf(directory), [
          ...(rulesByDirectory.get(keyOf(directory)) ?? []),
          ...parseIgnoreRules({ content, ignoreCase }),
        ]);
      } catch (error) {
        // A directory that cannot be read is reported before a file that cannot.
        failure ??= new Error(
          `Failed to read ignore file at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }
    for (const entry of entries) {
      const { name } = entry;
      const child = directory === "" ? name : `${directory}/${name}`;
      if (entry.isDirectory() && !DIRECTORIES_WITHOUT_IGNORE_FILES.has(name) && !isIgnored(child)) {
        pending.push(child);
      }
    }
  }
  if (failure !== undefined && !suppressErrors) {
    throw failure;
  }
  // What was decided on the way did not know the rules read later, which can
  // matter only to a directory sharing them because of its case.
  verdicts.clear();
  verdicts.set("", false);
  scopes.clear();

  // The caller spells a backslash in a name as `/`, so the root is spelled that way too.
  const prefix = `${root.replaceAll("\\", "/").replace(/\/$/, "")}/`;
  return (directory) =>
    directory.startsWith(prefix) &&
    isIgnored(
      directory
        .slice(prefix.length)
        .replaceAll(/\/{2,}/g, "/")
        .replace(/\/$/, ""),
    );
}

function parentOf(directory: string): string {
  return directory.slice(0, Math.max(directory.lastIndexOf("/"), 0));
}

/** A native path with `/` as its separator; elsewhere a backslash is part of a name. */
function toPosix(path: string): string {
  return process.platform === "win32" ? path.replaceAll("\\", "/") : path;
}
