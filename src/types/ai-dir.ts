import {
  closeSync,
  constants,
  type Dirent,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFile,
  readFileSync,
  readlinkSync,
  realpathSync,
  type Stats,
  statSync,
} from "node:fs";
import path, { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import { mapWithConcurrency } from "../utils/concurrency.js";
import { stripControlCharacters } from "../utils/control-characters.js";
import { formatError } from "../utils/error.js";
import { eventLoopTurnIfDue } from "../utils/event-loop-turn.js";
import {
  fileExists,
  isHiddenPathSegment,
  pathEscapesRoot,
  splitPathSegments,
  toPosixPath,
} from "../utils/file.js";
import { warnOnceWithFallback } from "../utils/logger.js";
import { hasReadConfinement, isReadRefused } from "../utils/read-confinement.js";
import { recordIncompleteCarriedFiles } from "../utils/warned-once.js";
import type { ValidationResult } from "./ai-file.js";

/**
 * Whether `name` is a path rather than a single name.
 *
 * Both separators are rejected on every platform, which is why neither
 * `path.sep` nor the platform is consulted: a backslash is a legal character in
 * a POSIX name, but a name carrying one is a path the moment it reaches
 * Windows, and `AiDir` names travel between the two — most tools take one
 * straight from a skill's frontmatter.
 *
 * Exported because the checks that run *before* a name reaches `AiDir` — so
 * that an unusable name is reported and skipped rather than thrown over — have
 * to reject exactly the set this guard does. Two spellings of one rule drift
 * apart the moment either is tightened, and the pre-filter drifting narrower
 * turns a reported name back into a failed run.
 */
export function containsPathSeparator(name: string): boolean {
  return name.includes("/") || name.includes("\\");
}

export type { ValidationResult };

/**
 * The permission bits worth carrying from a source file: only an executable
 * one has a mode the copy must keep, and only its read and execute bits plus
 * the owner's write bit are kept. Group and world write bits are dropped the
 * way a umask would drop them, so a source sitting on a mount that reports
 * everything as 0777 does not turn the generated copy world-writable; setuid,
 * setgid and sticky are never carried. Windows reports no executable bit, so
 * nothing is carried there and the copy takes the platform default, as it
 * always has.
 */
export function carriedFileMode(mode: number): { fileMode?: number } {
  const permissionBits = mode & 0o755;
  if ((permissionBits & 0o111) === 0) {
    return {};
  }
  return { fileMode: permissionBits };
}

export type AiDirFile = {
  relativeFilePathToDirPath: string;
  fileBuffer: Buffer;
  /**
   * Set on a file rulesync composes itself rather than carries through from the
   * source directory (Codex CLI's `agents/openai.yaml`). Such a file is
   * compared structurally, so a formatter re-indenting it is not reported as a
   * change on every generate; a carried-through user asset is compared — and
   * always written — byte for byte.
   */
  composed?: boolean;
  /**
   * The source file's permission bits, set only when the source carries an
   * executable bit. A skill's `scripts/*.sh` is copied so that the agent can
   * run it the way the skill says (`./scripts/foo.sh`); a plain data file is
   * left to the platform's default mode, exactly as before.
   */
  fileMode?: number;
};

/** Why an entry is never carried, which decides whether its exclusion is reported. */
type NeverCarriedReason = "credential" | "noise";

/**
 * Directories that hold credentials. Excluding these protects something, so
 * their exclusion is reported rather than silent.
 */
const NEVER_CARRIED_CREDENTIAL_DIR_NAMES = new Set([".ssh", ".aws", ".gnupg"]);

/**
 * Directories that are refused only when the path leaves the skill directory to
 * reach them. These are the per-application trees of a home directory, where
 * naming every credential file is a list always one release behind -- `gcloud`
 * alone writes `credentials.db` and `application_default_credentials.json`, and
 * `.config/anthropic/` holds an API key. A skill that ships a `.config/` of its
 * own still carries it: what is refused is a link that reaches the *user's*.
 *
 * A tool home is deliberately absent. `~/.claude/skills/` and `~/.codex/` hold
 * the global skills this feature exists to share, so refusing a link that
 * reaches one would refuse the ordinary case along with the bad one.
 */
const NEVER_CARRIED_ESCAPING_DIR_NAMES = new Set([
  ".config",
  ".local",
  ".azure",
  ".m2",
  ".terraform.d",
  ".docker",
  ".kube",
  "keychains",
]);

/**
 * Whether an escaping real path passes through a directory only reachable by
 * escaping.
 *
 * Only the segments *past* the skill directory count. A global skill lives
 * under `~/.config/` (e.g. `~/.config/agents/skills/<name>` for Amp), so judging
 * the whole real path would refuse a link that never left the skills tree it
 * was already in -- the shared-directory case, reported as a credential.
 */
function escapesIntoCredentialDir({
  realDirPath,
  realFilePath,
}: {
  realDirPath: string;
  realFilePath: string;
}): boolean {
  const normalize = (segment: string): string => normalizePathSegment(segment.toLowerCase());
  const dirSegments = splitPathSegments(realDirPath).map(normalize);
  const fileSegments = splitPathSegments(realFilePath).map(normalize);
  let shared = 0;
  while (
    shared < dirSegments.length &&
    shared < fileSegments.length &&
    dirSegments[shared] === fileSegments[shared]
  ) {
    shared += 1;
  }
  // The exemption is for a sibling: a path that leaves the skill directory and
  // goes no higher than its parent. Anything that branches further up has left
  // the skills tree as well, and `~/.config/agents/skills/<name>` reaching
  // `~/.config/gcloud/` is the case the whole rule is about -- exempting the
  // shared `.config` there would exempt every application tree in the home
  // directory.
  const branchedAbove = dirSegments.length - shared;
  const judged = branchedAbove > 1 ? fileSegments : fileSegments.slice(shared);
  return judged.some((segment) => NEVER_CARRIED_ESCAPING_DIR_NAMES.has(segment));
}

/**
 * Directories that are never part of a skill for the ordinary reasons: a
 * nested repository, or a build/cache tree. Leaving these out is what a user
 * expects, so it happens quietly.
 */
const NEVER_CARRIED_NOISE_DIR_NAMES = new Set([
  ".git",
  ".hg",
  ".svn",
  ".cache",
  ".venv",
  ".tox",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".gradle",
  ".next",
  ".nuxt",
  ".turbo",
  ".parcel-cache",
  ".nyc_output",
  ".terraform",
]);

/** Files that hold credentials. Compared lower-cased. */
const NEVER_CARRIED_CREDENTIAL_FILE_NAMES = new Set([
  ".npmrc",
  ".netrc",
  ".git-credentials",
  ".pgpass",
  ".pypirc",
  ".htpasswd",
  ".dockercfg",
  ".envrc",
]);

/** Files that are local noise. Compared lower-cased. */
const NEVER_CARRIED_NOISE_FILE_NAMES = new Set([".ds_store"]);

/** Credential files whose parent directory is otherwise ordinary content. */
const NEVER_CARRIED_PATH_SUFFIXES = [
  ".docker/config.json",
  ".kube/config",
  ".config/gh/hosts.yml",
  ".config/gcloud/credentials.db",
  ".gem/credentials",
  "gcloud/application_default_credentials.json",
  ".codex/auth.json",
  ".gemini/oauth_creds.json",
];

/** Whether a path ends in one of the credential files named above. */
function endsWithNeverCarriedSuffix(filePath: string): boolean {
  const posixPath = toPosixPath(filePath).toLowerCase();
  return NEVER_CARRIED_PATH_SUFFIXES.some(
    (suffix) => posixPath === suffix || posixPath.endsWith(`/${suffix}`),
  );
}

/**
 * `.env.<suffix>` spellings that are templates rather than real values.
 * Everything else matching `.env*` is treated as holding secrets, because
 * `.env.production` is no less sensitive than `.env` itself.
 */
const ENV_TEMPLATE_SUFFIXES = new Set(["example", "sample", "template", "dist", "defaults"]);

/**
 * Kernel pseudo-filesystems, matched against the resolved real path. A link
 * into one of these does not reach a file at all: `/proc/self/environ` reads
 * back the entire environment of the running process, API keys included, and
 * `stat` reports it as an ordinary file. Nothing a skill carries lives here.
 */
const NEVER_CARRIED_REAL_PATH_ROOTS = ["/proc", "/sys", "/dev"];

/**
 * Whether a directory of this name is pruned during the walk, so it is never
 * descended into at all. Derived from the directory names above so the pruning
 * and the path check below cannot drift apart.
 */
function isNeverCarriedDirName(dirName: string): boolean {
  const normalized = normalizePathSegment(dirName.toLowerCase());
  return (
    NEVER_CARRIED_CREDENTIAL_DIR_NAMES.has(normalized) ||
    NEVER_CARRIED_NOISE_DIR_NAMES.has(normalized) ||
    isCredentialFileName(normalized)
  );
}

/**
 * Windows drops trailing dots and spaces from a name, so a file called `.env `
 * is written as `.env` once it lands in a tool directory there. Normalizing
 * before every comparison means the name is judged as what it becomes.
 */
function normalizePathSegment(segment: string): string {
  const normalized = segment.replace(/[\s.]+$/, "");
  return normalized === "" ? segment : normalized;
}

/**
 * Why a path reaches something that is never skill content, or `undefined`
 * when it does not.
 *
 * Carrying hidden entries means a secret sitting in a skill directory would be
 * copied into every enabled tool root, multiplying the places it can be
 * committed from, and a `.venv` would be copied file by file into each of them.
 * None of these names is ever skill content, so excluding them costs nothing.
 *
 * The check is applied to the resolved real path as well as the literal one:
 * the names are what makes an entry dangerous, and a symbolic link named
 * `vendor` pointing at `~/.aws` is exactly as dangerous as a directory called
 * `.aws`. Comparison is lower-cased because macOS and Windows resolve `.SSH`
 * and `.ssh` to the same file.
 */
function classifyNeverCarried(relativePath: string): NeverCarriedReason | undefined {
  const segments = toPosixPath(relativePath)
    .toLowerCase()
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .map(normalizePathSegment);
  const fileName = segments.at(-1) ?? "";
  const posixPath = segments.join("/");
  // A credential name is a credential name wherever it sits in the path. A
  // directory called `.env` is a real layout -- one file per environment, or a
  // virtual environment -- and reading only the last segment would carry every secret
  // under it, `.netrc/machine` and `.npmrc/token` along with them.
  if (segments.slice(0, -1).some((segment) => isCredentialFileName(segment))) {
    return "credential";
  }

  if (segments.some((segment) => NEVER_CARRIED_CREDENTIAL_DIR_NAMES.has(segment))) {
    return "credential";
  }
  if (segments.some((segment) => NEVER_CARRIED_NOISE_DIR_NAMES.has(segment))) {
    return "noise";
  }
  if (isCredentialFileName(fileName)) {
    return "credential";
  }
  if (NEVER_CARRIED_NOISE_FILE_NAMES.has(fileName)) {
    return "noise";
  }
  if (
    NEVER_CARRIED_PATH_SUFFIXES.some(
      (suffix) => posixPath === suffix || posixPath.endsWith(`/${suffix}`),
    )
  ) {
    return "credential";
  }
  return undefined;
}

/**
 * Whether a single path segment names a credential file, whether it is the file
 * itself or a directory somebody gave that name to.
 */
function isCredentialFileName(segment: string): boolean {
  const name = normalizePathSegment(segment.toLowerCase());
  if (NEVER_CARRIED_CREDENTIAL_FILE_NAMES.has(name)) {
    return true;
  }
  // `.envrc` alongside `.env`: direnv keeps real values in `.envrc.local` and
  // `.envrc.private` as routinely as a project keeps them in `.env.local`.
  for (const base of [".env", ".envrc"]) {
    if (name === base) {
      return true;
    }
    if (name.startsWith(`${base}.`)) {
      // What decides is the last piece of the name, not the whole suffix chain:
      // `.env.local.example` is as much a template as `.env.example` is, and a
      // `.dist` or `.example` marker means template whichever environment name
      // precedes it.
      const lastPiece = name.split(".").at(-1) ?? "";
      return !ENV_TEMPLATE_SUFFIXES.has(lastPiece);
    }
  }
  return false;
}

/** Whether a resolved real path points into a kernel pseudo-filesystem. */
function isSystemPseudoPath(absolutePath: string): boolean {
  const posixPath = toPosixPath(absolutePath);
  return NEVER_CARRIED_REAL_PATH_ROOTS.some(
    (root) => posixPath === root || posixPath.startsWith(`${root}/`),
  );
}

/** How many links a chain may be followed before it is treated as a loop. */
const MAX_LINK_CHAIN_HOPS = 40;

/**
 * Whether reaching a path goes through a kernel pseudo-filesystem, even when it
 * does not end in one.
 *
 * Asking `realpath` alone is not enough, and the entries it is not enough for
 * are the dangerous ones: `/proc/<pid>/fd/N`, `exe`, `cwd` and `root` are magic
 * links, so resolving them lands *outside* `/proc`, on whatever file the
 * process happens to hold open — a private key another program is reading right
 * now would come back as an ordinary path and be carried. Following the chain a
 * hop at a time, and checking each hop, is what sees the `/proc` in the middle.
 */
async function resolvesThroughSystemPseudoPath(
  filePath: string,
): Promise<{ throughPseudoPath: boolean; hops: number }> {
  let currentPath = resolve(filePath);
  let hops = 0;
  for (; hops < MAX_LINK_CHAIN_HOPS; hops++) {
    if (isSystemPseudoPath(currentPath)) {
      return { throughPseudoPath: true, hops };
    }
    // The kernel resolves the directory part of a path before it looks at the
    // last segment, so a `/proc` one link further in never appears in the
    // string this loop builds: with `p -> /proc/self/fd`, the path `p/3` reads
    // a file descriptor while spelling nothing but the skill's own directory.
    // Resolving the parent at every hop is what sees it.
    try {
      if (isSystemPseudoPath(realpathSync.native(dirname(currentPath)))) {
        return { throughPseudoPath: true, hops };
      }
    } catch {
      // A parent that cannot be resolved decides nothing on its own; the hop
      // below fails too and ends the walk.
    }
    let linkStats: Stats;
    try {
      linkStats = lstatSync(currentPath);
    } catch {
      return { throughPseudoPath: false, hops };
    }
    if (!linkStats.isSymbolicLink()) {
      break;
    }
    let target: string;
    try {
      target = readlinkSync(currentPath);
    } catch {
      return { throughPseudoPath: false, hops };
    }
    currentPath = isAbsolute(target) ? target : resolve(dirname(currentPath), target);
  }
  return { throughPseudoPath: false, hops };
}

/**
 * Bounds on what one directory may carry. A single link to a home directory
 * reaches a tree of any size, so a tree somebody else wrote could otherwise
 * exhaust the heap. The depth is far past any real skill layout; the count and
 * the total size mirror what `git-client.ts` allows a fetched repository.
 *
 * These are enforced *while walking*, not after: a bound applied to the result
 * of the walk is a bound applied to an array that already grew without one.
 */
export const MAX_CARRIED_DEPTH = 12;
const MAX_CARRIED_FILES = 10_000;
const MAX_CARRIED_DIRECTORIES = 10_000;
/**
 * The bounds above limit what is *carried*; this one limits what is *looked at*.
 * A directory holding nothing but a few hundred thousand links to itself carries
 * no files and occupies no depth, and would still cost a `stat` apiece.
 */
const MAX_CARRIED_ENTRIES_EXAMINED = 200_000;
const MAX_CARRIED_BYTES = 100 * 1024 * 1024;

/** The size up to which a carried file is read in one synchronous call. */
const MAX_SYNC_READ_BYTES = 1024 * 1024;
const readFileAsync = promisify(readFile);

/** How many entries the carried-file filter judges at once. */
const CARRIED_REALPATH_CONCURRENCY = 32;

/** Sort directory entries by name so a walk of the same tree is reproducible. */
function compareByName(left: Dirent, right: Dirent): number {
  if (left.name === right.name) {
    return 0;
  }
  return left.name < right.name ? -1 : 1;
}

/** Why a walk stopped early, so the shortfall can be reported rather than silent. */
type CarriedWalkTruncation = "depth" | "count" | "directories" | "entries";

/** A directory the walk has yet to enter, and what reaching it cost. */
type PendingCarriedDir = {
  dirPath: string;
  depth: number;
  /** Dot-prefixed segments below the carried directory, ties broken by path. */
  hiddenSegments: number;
};

/**
 * Order the routes that cross the same number of symbolic links: the one with
 * the fewest hidden segments first, so a named alias represents a shared tree
 * rather than a hidden one that a hidden-entry rule then refuses, taking the
 * named route's content with it.
 */
function comparePendingCarriedDirs(left: PendingCarriedDir, right: PendingCarriedDir): number {
  if (left.hiddenSegments !== right.hiddenSegments) {
    return left.hiddenSegments - right.hiddenSegments;
  }
  // The shallower route next: it leaves more of the depth bound for whatever the
  // directory itself contains, so a tree claimed through a deep route does not
  // lose its own lower levels.
  if (left.depth !== right.depth) {
    return left.depth - right.depth;
  }
  if (left.dirPath === right.dirPath) {
    return 0;
  }
  return left.dirPath < right.dirPath ? -1 : 1;
}

/**
 * What a filtering pass decided about one walk's paths. The refusals travel back
 * to the caller rather than being reported here, because a second pass may still
 * carry the same file through a route this one had to refuse.
 */
type CarriedFilterResult = {
  filePaths: string[];
  realFilePathByPath: Map<string, string>;
  refusedCredentials: Set<string>;
  refusedPseudoPaths: Set<string>;
  refusedEscapedHidden: Set<string>;
  refusedNoiseAliases: Set<string>;
  carriedFromOutside: Set<string>;
};

type CarriedWalkResult = {
  filePaths: string[];
  truncations: Set<CarriedWalkTruncation>;
  unreadablePaths: string[];
  /** Linked directories the walk refused to descend into, reported by the caller. */
  pseudoPaths: string[];
};

/**
 * Collect the files under a carried directory, following symbolic links but
 * visiting each real directory exactly once, by its cheapest route.
 *
 * A glob walk cannot do this safely. Two links in one directory that both point
 * back at an ancestor double the paths walked per level, and the walker follows
 * them until the kernel's ELOOP limit (~40), so the path array alone exhausts
 * the heap long before anything reads a file — a depth bound only lowers the
 * exponent, while the base is whatever number of links the tree's author chose.
 * Remembering the real directories already visited removes the multiplication
 * itself: a cycle, and an alias for a directory already walked, both stop at the
 * entry that closes them.
 *
 * Which route represents a directory then matters, because the others are
 * dropped. The walk proceeds in rounds by the number of symbolic links crossed:
 * everything reachable without crossing one, then everything one link away, and
 * so on. A real location therefore always wins over an alias for it — at any
 * nesting depth, not just among siblings, which a depth-first walk could not
 * promise — and among aliases the named one wins over a hidden one.
 *
 * A broken link is skipped: it resolves to nothing to read.
 */
async function walkCarriedFiles(
  dirPath: string,
  { skipHiddenRoutes = false }: { skipHiddenRoutes?: boolean } = {},
): Promise<CarriedWalkResult> {
  const filePaths: string[] = [];
  const visitedRealDirPaths = new Set<string>();
  const truncations = new Set<CarriedWalkTruncation>();
  const unreadablePaths = new Set<string>();
  const pseudoPaths = new Set<string>();
  // A route the depth bound stopped costs nothing if another route reaches the
  // same directory within the bound, which is why the verdict waits for the end.
  const depthStoppedRealDirPaths = new Set<string>();
  let deferredLinkedDirs: PendingCarriedDir[] = [];

  /** Whether the walk has hit a bound that ends it rather than one branch of it. */
  let examinedEntries = 0;
  const isFull = (): boolean =>
    truncations.has("count") || truncations.has("directories") || truncations.has("entries");

  const addFile = (filePath: string): void => {
    if (filePaths.length >= MAX_CARRIED_FILES) {
      truncations.add("count");
      return;
    }
    filePaths.push(filePath);
  };

  /** Carry what a symbolic link names, or hold its directory for the next round. */
  const routeLinkedEntry = async (child: PendingCarriedDir, entryName: string): Promise<void> => {
    await eventLoopTurnIfDue();
    let targetStats: Stats;
    try {
      targetStats = statSync(child.dirPath);
    } catch {
      // A broken link resolves to nothing to read.
      return;
    }
    if (targetStats.isFile()) {
      addFile(child.dirPath);
      return;
    }
    if (!targetStats.isDirectory() || isNeverCarriedDirName(entryName)) {
      return;
    }
    // Under a read confinement (`import` and `convert` at project scope), a
    // directory linked out of the confined root is reported once, by its own
    // name, and not walked: every file below it would be refused anyway.
    if (await isReadRefused(child.dirPath)) {
      return;
    }
    const { throughPseudoPath, hops } = await resolvesThroughSystemPseudoPath(child.dirPath);
    // Following a chain costs a `lstat`, a `readlink` and a `realpath` per hop,
    // so a directory of long chains buys far more work per entry than a
    // directory of files. Charge the hops to the same budget the entries are
    // counted against, or the entry bound stops bounding the walk.
    examinedEntries += hops;
    if (throughPseudoPath) {
      // Walking `/proc` would read back process state, and its `<pid>/fd`
      // entries would hand out whatever every process on the machine has open.
      // It is also a tree of tens of thousands of entries.
      pseudoPaths.add(child.dirPath);
      return;
    }
    deferredLinkedDirs.push(child);
  };

  /** Walk one directory and everything below it that no symbolic link leads to. */
  const walkWithoutCrossingLinks = async (pending: PendingCarriedDir): Promise<void> => {
    if (isFull()) {
      return;
    }
    await eventLoopTurnIfDue();
    let realCurrentPath: string;
    try {
      realCurrentPath = realpathSync.native(pending.dirPath);
    } catch {
      unreadablePaths.add(pending.dirPath);
      return;
    }
    // A route to a directory already covered loses nothing, so it is not a
    // truncation even when it is the depth bound that stops it -- which is
    // exactly what a cycle produces.
    if (visitedRealDirPaths.has(realCurrentPath)) {
      return;
    }
    // A link that lands on `/` -- or on anything above `/proc` -- reaches the
    // pseudo-filesystems as ordinary directories, and every one of their tens
    // of thousands of entries would be paid for out of this walk's budget.
    if (isSystemPseudoPath(realCurrentPath)) {
      pseudoPaths.add(pending.dirPath);
      return;
    }
    if (pending.depth > MAX_CARRIED_DEPTH) {
      depthStoppedRealDirPaths.add(realCurrentPath);
      return;
    }
    if (visitedRealDirPaths.size >= MAX_CARRIED_DIRECTORIES) {
      truncations.add("directories");
      return;
    }
    visitedRealDirPaths.add(realCurrentPath);

    let entries: Dirent[];
    try {
      entries = readdirSync(pending.dirPath, { withFileTypes: true });
    } catch {
      unreadablePaths.add(pending.dirPath);
      return;
    }

    const realSubDirs: PendingCarriedDir[] = [];
    for (const entry of entries.toSorted(compareByName)) {
      if (isFull()) {
        return;
      }
      examinedEntries += 1;
      if (examinedEntries > MAX_CARRIED_ENTRIES_EXAMINED) {
        truncations.add("entries");
        return;
      }
      if (skipHiddenRoutes && isHiddenPathSegment(entry.name)) {
        continue;
      }
      const entryPath = join(pending.dirPath, entry.name);
      const child: PendingCarriedDir = {
        dirPath: entryPath,
        depth: pending.depth + 1,
        hiddenSegments: pending.hiddenSegments + (isHiddenPathSegment(entry.name) ? 1 : 0),
      };
      if (entry.isFile()) {
        addFile(entryPath);
        continue;
      }
      if (entry.isDirectory()) {
        if (!isNeverCarriedDirName(entry.name)) {
          realSubDirs.push(child);
        }
        continue;
      }
      if (!entry.isSymbolicLink()) {
        // A socket, a FIFO, or a device is never skill content.
        continue;
      }
      await routeLinkedEntry(child, entry.name);
    }

    for (const realSubDir of realSubDirs) {
      if (isFull()) {
        return;
      }
      await walkWithoutCrossingLinks(realSubDir);
    }
  };

  let round: PendingCarriedDir[] = [{ dirPath, depth: 0, hiddenSegments: 0 }];
  while (round.length > 0 && !isFull()) {
    deferredLinkedDirs = [];
    for (const pending of round.toSorted(comparePendingCarriedDirs)) {
      if (isFull()) {
        break;
      }
      await walkWithoutCrossingLinks(pending);
    }
    round = deferredLinkedDirs;
  }

  for (const realDirPath of depthStoppedRealDirPaths) {
    if (!visitedRealDirPaths.has(realDirPath)) {
      truncations.add("depth");
      break;
    }
  }

  return {
    filePaths: filePaths.toSorted(),
    truncations,
    unreadablePaths: [...unreadablePaths],
    pseudoPaths: [...pseudoPaths],
  };
}

/** How many paths a single warning names before it counts the rest. */
export const MAX_REPORTED_PATHS = 10;

/** Render a set of refused or noteworthy paths for one warning line. */
function formatReportedPaths(paths: Iterable<string>): { count: number; list: string } {
  const sorted = [...paths].toSorted();
  // The names come from a tree that may have been cloned from anywhere, and two
  // of these warnings report paths whose names an attacker picks; a file called
  // `a\r[2K` must not be able to rewrite the line it is printed on.
  const named = sorted
    .slice(0, MAX_REPORTED_PATHS)
    .map((filePath) => stripControlCharacters(toPosixPath(filePath)))
    .join(", ");
  const remaining = sorted.length - MAX_REPORTED_PATHS;
  return {
    count: sorted.length,
    list: `${named}${remaining > 0 ? `, and ${remaining} more` : ""}`,
  };
}

/** "entry" or "entries", so the warnings below read as sentences. */
function entryWord(count: number): string {
  return count === 1 ? "entry" : "entries";
}

/** "resolves" or "resolve", to agree with the entry count it follows. */
function resolveWord(count: number): string {
  return count === 1 ? "resolves" : "resolve";
}

export type AiDirParams = {
  outputRoot?: string;
  relativeDirPath: string;
  dirName: string;
  mainFile?: {
    name: string;
    body: string;
    frontmatter?: Record<string, unknown>;
  };
  otherFiles?: AiDirFile[];
  global?: boolean;
};

export type AiDirFromDirParams = Pick<
  AiDirParams,
  "outputRoot" | "relativeDirPath" | "dirName" | "global"
>;

/**
 * What {@link AiDir.getDirPath} worked out, since a run asks each directory
 * many times. The fields it is made of never change. Kept outside the instance,
 * so that a copy with another output root does not take it along.
 */
const dirPaths = new WeakMap<AiDir, string>();

export abstract class AiDir {
  /**
   * @example "."
   */
  protected readonly outputRoot: string;

  /**
   * @example ".rulesync/skills"
   */
  protected readonly relativeDirPath: string;

  /**
   * @example "my-skill"
   */
  protected readonly dirName: string;

  /**
   * Optional main file with frontmatter support
   */
  protected mainFile?: {
    name: string;
    body: string;
    frontmatter?: Record<string, unknown>;
  };

  /**
   * Additional files in the directory
   */
  protected otherFiles: AiDirFile[];

  /**
   * @example false
   */
  protected readonly global: boolean;

  constructor({
    outputRoot = process.cwd(),
    relativeDirPath,
    dirName,
    mainFile,
    otherFiles = [],
    global = false,
  }: AiDirParams) {
    // Security check: ensure dirName doesn't contain path separators
    if (containsPathSeparator(dirName)) {
      throw new Error(`Directory name cannot contain path separators: dirName="${dirName}"`);
    }

    // Security check: reject names that `path.join` normalizes away. `"."` collapses
    // the directory onto its parent root and `".."` onto that root's parent, neither
    // of which trips the traversal guard in `getDirPath()` because both stay inside
    // `outputRoot`. Several tools take this name straight from a skill's frontmatter
    // `name`, so it is attacker-influenced input, and a collapsed directory both
    // writes `SKILL.md` outside its own directory and claims an over-broad tree
    // during the `--delete` orphan sweep.
    if (dirName === "" || dirName === "." || dirName === "..") {
      throw new Error(`Directory name cannot be empty, ".", or "..": dirName="${dirName}"`);
    }

    this.outputRoot = outputRoot;
    this.relativeDirPath = relativeDirPath;
    this.dirName = dirName;
    this.mainFile = mainFile;
    this.otherFiles = otherFiles;
    this.global = global;
  }

  static async fromDir(_params: AiDirFromDirParams): Promise<AiDir> {
    throw new Error("Please implement this method in the subclass.");
  }

  getOutputRoot(): string {
    return this.outputRoot;
  }

  /**
   * A copy of this directory that is written under `outputRoot` instead, with
   * every other field unchanged. `import` uses it to send the converted
   * rulesync sources to the project's `.rulesync/` whichever output root the
   * tool files were read from.
   */
  withOutputRoot(outputRoot: string): this {
    if (outputRoot === this.outputRoot) {
      return this;
    }
    const copy: this = Object.create(Object.getPrototypeOf(this));
    return Object.assign(copy, this, { outputRoot });
  }

  getRelativeDirPath(): string {
    return this.relativeDirPath;
  }

  getDirName(): string {
    return this.dirName;
  }

  /**
   * True when {@link getDirPath} really is this instance's own directory, so
   * everything under it belongs to this instance.
   *
   * The `--delete` orphan sweep uses this to decide whether it may claim the
   * whole tree. Subclasses that flatten into a shared root instead of nesting
   * under `dirName` (`TaktSkill`) return false here, because claiming that root
   * as a tree would exempt every sibling in it from the sweep.
   *
   * Returning false also removes the instance from the sweep entirely: a
   * directory it does not own must never be deleted on its behalf, and it has
   * no directory of its own left to delete. Overriding `getDirPath()` for any
   * other reason — normalizing a path, say — therefore silently disables
   * deletion for that tool unless this method is kept in agreement with it.
   *
   * The comparison is structural rather than a name match on the last segment:
   * a takt skill named after its own facet root (`.takt/facets/knowledge` and a
   * skill called `knowledge`) ends on the same segment without ever nesting
   * inside it.
   */
  ownsDirTree(): boolean {
    return this.getDirPath() === path.join(this.outputRoot, this.relativeDirPath, this.dirName);
  }

  /**
   * The one file this entry flattens into under the shared root, for a subclass
   * that writes a flat `<name>.md` instead of owning a directory of its own
   * ({@link ownsDirTree}). `undefined` for an entry that owns its directory —
   * the tree is what stands for it then — and for one that carries no main
   * file or names it through a path separator, since neither leaves a single
   * file directly under the root to name.
   *
   * The `--delete` orphan sweep is keyed on this for the flattened tools: they
   * contribute no directory of their own to sweep, so this file is the only
   * thing a run can claim, or remove, on their behalf.
   */
  getFlatFilePath(): string | undefined {
    if (this.ownsDirTree()) {
      return undefined;
    }
    const mainFile = this.getMainFile();
    if (mainFile === undefined) {
      return undefined;
    }
    // The same names `dirName` is rejected for, checked the same way and for
    // the same reason: a name with a separator in it lands the file somewhere
    // other than directly under the root, and `"."` or `".."` collapses onto
    // the root itself or its parent without ever tripping a traversal check.
    // Both separators, on every platform — a backslash is a legal character in
    // a POSIX name, but a name carrying one is a path once it reaches Windows.
    const name = mainFile.name;
    if (name === "" || name === "." || name === ".." || containsPathSeparator(name)) {
      return undefined;
    }
    return path.join(this.getDirPath(), name);
  }

  getDirPath(): string {
    const known = dirPaths.get(this);
    if (known !== undefined) {
      return known;
    }
    const fullPath = path.join(this.outputRoot, this.relativeDirPath, this.dirName);

    // Security check: ensure the final path doesn't escape outputRoot via path traversal
    // This prevents attacks like: new AiDir({ relativeDirPath: "../../etc", ... })
    const resolvedFull = resolve(fullPath);
    const resolvedBase = resolve(this.outputRoot);
    const rel = relative(resolvedBase, resolvedFull);

    // Check if the resolved path is outside outputRoot
    if (pathEscapesRoot(rel)) {
      throw new Error(
        `Path traversal detected: Final path escapes outputRoot. ` +
          `outputRoot="${this.outputRoot}", relativeDirPath="${this.relativeDirPath}", ` +
          `dirName="${this.dirName}"`,
      );
    }

    dirPaths.set(this, fullPath);
    return fullPath;
  }

  getMainFile():
    | {
        name: string;
        body: string;
        frontmatter?: Record<string, unknown>;
      }
    | undefined {
    return this.mainFile;
  }

  getOtherFiles(): AiDirFile[] {
    return this.otherFiles;
  }

  /**
   * Returns the relative path from CWD with POSIX separators for consistent cross-platform output.
   */
  getRelativePathFromCwd(): string {
    return toPosixPath(path.join(this.relativeDirPath, this.dirName));
  }

  getGlobal(): boolean {
    return this.global;
  }

  setMainFile(name: string, body: string, frontmatter?: Record<string, unknown>): void {
    this.mainFile = { name, body, frontmatter };
  }

  /**
   * A nested repository inside a carried directory is the one exclusion worth
   * reporting: unlike `.DS_Store`, it is there on purpose, and the tree it
   * points at is simply not reproduced on generate. Only the top level is
   * checked, which is where a submodule or a stray `git init` puts it, so the
   * check costs one stat per directory rather than a second walk. `fileExists`
   * is a bare `stat`, so it answers for a submodule pointer file and for a real
   * `.git` directory alike.
   */
  private static async warnOnNestedGitDirectory(dirPath: string): Promise<void> {
    const gitEntryPath = join(dirPath, ".git");
    if (await fileExists(gitEntryPath)) {
      warnOnceWithFallback(
        undefined,
        `Not carrying ${stripControlCharacters(toPosixPath(gitEntryPath))} with its directory: a nested repository is excluded, so the files it tracks are copied but its history is not.`,
      );
    }
  }

  /** Whether any segment of a relative path is dot-prefixed. */
  private static hasHiddenSegment(relativePath: string): boolean {
    return splitPathSegments(relativePath).some(isHiddenPathSegment);
  }

  /**
   * Whether the entry a path ends at is itself hidden, its ancestors aside.
   * A shared skill tree usually lives under a dot-directory, so an ancestor
   * says nothing about the file; its own name is what was chosen for it.
   */
  private static hasHiddenName(relativePath: string): boolean {
    return isHiddenPathSegment(splitPathSegments(relativePath).at(-1) ?? "");
  }

  /**
   * Drop the entries a skill directory must not carry.
   *
   * Three rules. `classifyNeverCarried` comes first, evaluated against the
   * resolved real path as well as the literal one: names that are never skill
   * content stay out however they are reached, so renaming a symbolic link
   * does not turn `~/.aws` into content a skill carries. Next, a real path
   * inside a kernel pseudo-filesystem is refused outright — that is process
   * state, not a file.
   *
   * The third concerns hidden entries a symbolic link reaches outside the
   * directory. Following symlinks out of a source tree is deliberate and
   * documented — it is how a shared skill is referenced from several projects
   * without being duplicated (issue #1707), and the trust boundary is the tree
   * you point Rulesync at. Carrying hidden entries changes what that costs,
   * though: one ordinary-looking link to a home directory would pull in every
   * dotfile under it, and those are the entries with credential value. What
   * decides is the name in the skill directory, not what the link resolves
   * through: a named file keeps its documented behavior even when the target
   * sits under a dot-directory such as `~/.dotfiles`, because somebody chose
   * that name. What the link resolves *to* still counts at the end of the path,
   * though — `notes.md` pointing at `~/.claude/.credentials.json` reaches a
   * file nobody named for a skill — so a hidden final segment is refused on
   * either side. Reaching outside is reported either way, since content from
   * outside the tree is about to be copied into every enabled tool root.
   *
   * A path that cannot be resolved is kept: `realpath` fails on a broken link
   * or a race, and neither is a reason to silently drop a file.
   */
  /** Report what a carried directory left out, once both walks have had their say. */
  private static warnOnRefusedCarriedFiles(dirPath: string, carried: CarriedFilterResult): void {
    const reportedDirPath = stripControlCharacters(toPosixPath(dirPath));
    if (carried.refusedCredentials.size > 0) {
      const { count, list } = formatReportedPaths(carried.refusedCredentials);
      warnOnceWithFallback(
        undefined,
        `Not carrying ${count} ${entryWord(count)} named as a credential store: ${list}. A skill must not ship secrets; read them from the environment instead.`,
      );
    }
    if (carried.refusedPseudoPaths.size > 0) {
      const { count, list } = formatReportedPaths(carried.refusedPseudoPaths);
      warnOnceWithFallback(
        undefined,
        `Not carrying ${count} ${entryWord(count)} that ${resolveWord(count)} into a system pseudo-filesystem: ${list}. Those read back process state, not skill content.`,
      );
    }
    if (carried.refusedNoiseAliases.size > 0) {
      const { count, list } = formatReportedPaths(carried.refusedNoiseAliases);
      warnOnceWithFallback(
        undefined,
        `Not carrying ${count} ${entryWord(count)} that ${resolveWord(count)} into a directory a skill never carries: ${list}. A nested repository, or a build or cache tree, is the usual target.`,
      );
    }
    if (carried.refusedEscapedHidden.size > 0) {
      const { count, list } = formatReportedPaths(carried.refusedEscapedHidden);
      warnOnceWithFallback(
        undefined,
        `Not carrying ${count} hidden ${entryWord(count)} that ${resolveWord(count)} outside ${reportedDirPath}: ${list}. Copy them into the directory if the skill really needs them.`,
      );
    }
    if (carried.carriedFromOutside.size > 0) {
      // Named with what they resolve to: `vendor/3` says nothing about whether
      // the file it reaches is a shared reference or a private key.
      const { count, list } = formatReportedPaths(
        [...carried.carriedFromOutside].map((filePath) => {
          const realFilePath = carried.realFilePathByPath.get(filePath);
          return realFilePath === undefined ? filePath : `${filePath} -> ${realFilePath}`;
        }),
      );
      warnOnceWithFallback(
        undefined,
        `Carrying ${count} ${entryWord(count)} that ${resolveWord(count)} outside ${reportedDirPath}: ${list}. Their content is copied into every generated tool directory.`,
      );
    }
  }

  private static async filterCarriedFiles(
    dirPath: string,
    filePaths: string[],
  ): Promise<CarriedFilterResult> {
    let realDirPath: string;
    try {
      realDirPath = realpathSync.native(dirPath);
    } catch {
      realDirPath = resolve(dirPath);
    }

    const refusedCredentials = new Set<string>();
    const refusedPseudoPaths = new Set<string>();
    const refusedEscapedHidden = new Set<string>();
    const refusedNoiseAliases = new Set<string>();
    const carriedFromOutside = new Set<string>();
    const realFilePathByPath = new Map<string, string>();

    // Bounded rather than `Promise.all`: a carried directory can hold thousands
    // of entries.
    const verdicts = await mapWithConcurrency({
      items: filePaths,
      limit: CARRIED_REALPATH_CONCURRENCY,
      mapper: async (filePath: string) => {
        const literalPath = relative(dirPath, filePath);
        const literalReason = classifyNeverCarried(literalPath);
        if (literalReason !== undefined) {
          if (literalReason === "credential") {
            refusedCredentials.add(filePath);
          }
          return false;
        }

        await eventLoopTurnIfDue();
        let realFilePath: string;
        try {
          realFilePath = realpathSync.native(filePath);
        } catch {
          return true;
        }
        realFilePathByPath.set(filePath, realFilePath);

        if (isSystemPseudoPath(realFilePath)) {
          refusedPseudoPaths.add(filePath);
          return false;
        }

        const realPath = relative(realDirPath, realFilePath);
        const realReason = classifyNeverCarried(realPath);
        if (realReason !== undefined) {
          if (realReason === "credential") {
            refusedCredentials.add(filePath);
          } else {
            // The literal path said nothing about it -- a link renamed the tree,
            // or its target simply lives under one -- so leaving it out silently
            // would give the author no hint at all.
            refusedNoiseAliases.add(filePath);
          }
          return false;
        }

        if (!pathEscapesRoot(realPath)) {
          return true;
        }
        // Only a path that resolves outside the directory can have gone through
        // `/proc`, so the extra walk of the link chain is paid for by those.
        if ((await resolvesThroughSystemPseudoPath(filePath)).throughPseudoPath) {
          refusedPseudoPaths.add(filePath);
          return false;
        }
        // `classifyNeverCarried` above sees the path *relative* to the skill
        // directory, so a shared ancestor eats the very segments these suffixes
        // name: `~/.config/gh/hosts.yml` reached from `~/.config/agents/skills/`
        // arrives as `../../../gh/hosts.yml`. Match the absolute path too.
        if (endsWithNeverCarriedSuffix(realFilePath)) {
          refusedCredentials.add(filePath);
          return false;
        }
        if (escapesIntoCredentialDir({ realDirPath, realFilePath })) {
          refusedCredentials.add(filePath);
          return false;
        }
        if (AiDir.hasHiddenSegment(literalPath) || AiDir.hasHiddenName(realPath)) {
          refusedEscapedHidden.add(filePath);
          return false;
        }
        carriedFromOutside.add(filePath);
        return true;
      },
    });

    // The warnings are the caller's to emit: a path refused here may still be
    // carried through another route, and a shortfall reported before that is
    // settled would send the author to fix something that is not broken.
    return {
      filePaths: filePaths.filter((_filePath, index) => verdicts[index]),
      realFilePathByPath,
      refusedCredentials,
      refusedPseudoPaths,
      refusedEscapedHidden,
      refusedNoiseAliases,
      carriedFromOutside,
    };
  }

  /**
   * Report what the walk had to leave behind, so a skill that silently lost
   * files says so rather than generating a directory that is quietly short.
   */
  private static warnOnCarriedWalkLimits({
    reportedDirPath,
    truncations,
    unreadablePaths,
  }: {
    reportedDirPath: string;
    truncations: Set<CarriedWalkTruncation>;
    unreadablePaths: string[];
  }): void {
    // Every branch below describes files the run wanted and did not get, which
    // is what makes this run's picture of the source incomplete. Recorded here
    // rather than in each branch so a bound added later cannot forget it.
    if (truncations.size > 0 || unreadablePaths.length > 0) {
      recordIncompleteCarriedFiles();
    }
    if (truncations.has("depth")) {
      warnOnceWithFallback(
        undefined,
        `Not carrying the entries more than ${MAX_CARRIED_DEPTH} directories below ${reportedDirPath}: a skill directory is walked to that depth only. A symbolic link that reaches a large tree is the usual cause.`,
      );
    }
    if (truncations.has("count")) {
      warnOnceWithFallback(
        undefined,
        `Not carrying the entries under ${reportedDirPath} beyond the first ${MAX_CARRIED_FILES}: a directory may carry at most that many files. A symbolic link that reaches a large tree is the usual cause.`,
      );
    }
    if (truncations.has("directories")) {
      warnOnceWithFallback(
        undefined,
        `Not carrying the entries under ${reportedDirPath} below the first ${MAX_CARRIED_DIRECTORIES} directories: a directory may carry files from at most that many directories. A symbolic link that reaches a large tree is the usual cause.`,
      );
    }
    if (truncations.has("entries")) {
      warnOnceWithFallback(
        undefined,
        `Not carrying the entries under ${reportedDirPath} that come after the first ${MAX_CARRIED_ENTRIES_EXAMINED} looked at: a directory is walked over at most that many entries. A tree of symbolic links that lead back into it is the usual cause.`,
      );
    }
    if (unreadablePaths.length > 0) {
      const { count, list } = formatReportedPaths(unreadablePaths);
      warnOnceWithFallback(
        undefined,
        `Not carrying ${count} ${entryWord(count)} that could not be read: ${list}. A permission the current user does not hold is the usual cause.`,
      );
    }
  }

  /**
   * Walk the directory once more with the hidden routes pruned, and take the
   * files the first walk had to leave behind because the route that reached
   * them ran through a hidden directory. This can only add files, and only ones
   * a fully named route reaches.
   */
  private static async recoverCarriedFilesFromNamedRoutes({
    dirPath,
    carried,
    carriedPaths,
    carriedRealPaths,
    walk,
  }: {
    dirPath: string;
    carried: CarriedFilterResult;
    carriedPaths: string[];
    carriedRealPaths: Set<string>;
    walk: CarriedWalkResult;
  }): Promise<void> {
    const named = await walkCarriedFiles(dirPath, { skipHiddenRoutes: true });
    const recovered = await AiDir.filterCarriedFiles(dirPath, named.filePaths);
    // What the second walk ran into is reported with what the first one did.
    // A bound it hit, or an entry it refused, is a file the author is missing
    // just the same, and this pass is the only route that reaches some of them.
    for (const truncation of named.truncations) {
      walk.truncations.add(truncation);
    }
    for (const unreadablePath of named.unreadablePaths) {
      if (!walk.unreadablePaths.includes(unreadablePath)) {
        walk.unreadablePaths.push(unreadablePath);
      }
    }
    for (const pseudoPath of named.pseudoPaths) {
      carried.refusedPseudoPaths.add(pseudoPath);
    }
    for (const refused of recovered.refusedCredentials) {
      carried.refusedCredentials.add(refused);
    }
    for (const refused of recovered.refusedPseudoPaths) {
      carried.refusedPseudoPaths.add(refused);
    }
    for (const refused of recovered.refusedNoiseAliases) {
      carried.refusedNoiseAliases.add(refused);
    }
    for (const refused of recovered.refusedEscapedHidden) {
      carried.refusedEscapedHidden.add(refused);
    }
    for (const filePath of recovered.filePaths) {
      const realFilePath = recovered.realFilePathByPath.get(filePath) ?? filePath;
      if (carriedRealPaths.has(realFilePath)) {
        continue;
      }
      if (carriedPaths.length >= MAX_CARRIED_FILES) {
        walk.truncations.add("count");
        break;
      }
      carriedRealPaths.add(realFilePath);
      carriedPaths.push(filePath);
      // The path this pass resolved is the one the read must open. Without it
      // the read falls back to the literal path, which is the very link the
      // classification was meant to pin down -- and `O_NOFOLLOW` then refuses
      // to open the file at all.
      carried.realFilePathByPath.set(filePath, realFilePath);
      if (recovered.carriedFromOutside.has(filePath)) {
        carried.carriedFromOutside.add(filePath);
      }
    }
    // A file the named route carried is not a file the skill is missing.
    for (const filePath of carried.refusedEscapedHidden) {
      const realFilePath = carried.realFilePathByPath.get(filePath) ?? filePath;
      if (carriedRealPaths.has(realFilePath)) {
        carried.refusedEscapedHidden.delete(filePath);
      }
    }
  }

  /**
   * Recursively collects all files from a directory, excluding the specified main file.
   * This is a common utility for loading additional files alongside the main file.
   *
   * Hidden entries are included. The directories this walks are skill trees,
   * whose specification says a skill directory "may contain any files and
   * directories beyond the required `SKILL.md`" — a `.env.example` beside the
   * scripts that read it is content, not noise, and dropping it silently on
   * both import and generate loses part of the skill. What is left out is the
   * set of entries that are never skill content — a nested repository's `.git`,
   * the macOS Finder's `.DS_Store`, credential stores, build and cache trees —
   * as decided by `classifyNeverCarried`. Whole directories from that set are
   * pruned during the walk too, so it never descends into them at all.
   *
   * The walk is bounded and cycle-aware — see `walkCarriedFiles` — because the
   * tree may contain symbolic links that somebody else chose.
   *
   * @see https://agentskills.io/specification
   *
   * @param outputRoot - The base directory path
   * @param relativeDirPath - The relative path to the directory containing the skill
   * @param dirName - The name of the directory
   * @param excludeFileName - The name of the file to exclude (typically the main file)
   * @returns Array of files with their relative paths and buffers
   */
  private static async listReadsRefusedByConfinement(filePaths: string[]): Promise<Set<string>> {
    if (!hasReadConfinement()) {
      return new Set();
    }
    const refused = await mapWithConcurrency({
      items: filePaths,
      limit: CARRIED_REALPATH_CONCURRENCY,
      mapper: async (filePath: string) => await isReadRefused(filePath),
    });
    return new Set(filePaths.filter((_filePath, index) => refused[index]));
  }

  protected static async collectOtherFiles(
    outputRoot: string,
    relativeDirPath: string,
    dirName: string,
    excludeFileName: string,
  ): Promise<AiDirFile[]> {
    const dirPath = join(outputRoot, relativeDirPath, dirName);
    const walk = await walkCarriedFiles(dirPath);
    const reportedDirPath = stripControlCharacters(toPosixPath(dirPath));
    await AiDir.warnOnNestedGitDirectory(dirPath);
    const carried = await AiDir.filterCarriedFiles(dirPath, walk.filePaths);
    const carriedPaths = [...carried.filePaths];
    const carriedRealPaths = new Set(
      carriedPaths.map((filePath) => carried.realFilePathByPath.get(filePath) ?? filePath),
    );

    // A directory is walked by one route only, and the route that claimed it may
    // be one the hidden-entry rule then refuses -- a link inside a hidden
    // directory, say -- while a fully named route to the same tree exists a
    // little further out. Rather than let the walk order decide a rule it cannot
    // see, walk once more with the hidden routes pruned and take what the first
    // pass had to leave behind. This can only add files, and only ones a named
    // route reaches.
    if (carried.refusedEscapedHidden.size > 0) {
      await AiDir.recoverCarriedFilesFromNamedRoutes({
        dirPath,
        carried,
        carriedPaths,
        carriedRealPaths,
        walk,
      });
    }

    for (const pseudoPath of walk.pseudoPaths) {
      carried.refusedPseudoPaths.add(pseudoPath);
    }
    // Under a read confinement (`import` and `convert` at project scope), a
    // file that resolves out of the confined root is left out before it is
    // read, whatever the rules above made of it; the confinement reports it.
    const refusedByConfinement = await AiDir.listReadsRefusedByConfinement(carriedPaths);
    for (const refusedPath of refusedByConfinement) {
      carried.carriedFromOutside.delete(refusedPath);
    }
    // Reported only now: the recovery pass above may hit a bound of its own,
    // and a shortfall announced before that pass has run is a shortfall that
    // may not exist.
    AiDir.warnOnCarriedWalkLimits({
      reportedDirPath,
      truncations: walk.truncations,
      unreadablePaths: walk.unreadablePaths,
    });
    AiDir.warnOnRefusedCarriedFiles(dirPath, carried);
    const filteredPaths = carriedPaths
      .toSorted()
      .filter(
        (filePath) => basename(filePath) !== excludeFileName && !refusedByConfinement.has(filePath),
      );

    // Read one at a time, and measure each file before reading it: a running
    // total checked after the fact is a total that has already been read into
    // memory, and one link to a multi-gigabyte file is enough.
    const files: AiDirFile[] = [];
    let carriedBytes = 0;
    for (const [index, filePath] of filteredPaths.entries()) {
      // Read the path the filter resolved and judged, not the one it started
      // from, and hold it open across the measurement and the read. Measuring a
      // name, then opening that name again, decides on one file and reads
      // another if the link moved in between -- long enough for `--watch` or a
      // script the skill itself runs to swap a benign target for a private key.
      const classifiedPath = carried.realFilePathByPath.get(filePath) ?? filePath;
      await eventLoopTurnIfDue();
      let fd: number;
      try {
        // `O_NOFOLLOW`: the classified path is already fully resolved, so it is
        // a link only if one was put there since. `O_NONBLOCK`: nor can a FIFO
        // put there since hold up the open.
        fd = openSync(
          classifiedPath,
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
        );
      } catch (error) {
        recordIncompleteCarriedFiles();
        warnOnceWithFallback(
          undefined,
          `Not carrying ${stripControlCharacters(toPosixPath(filePath))}: ${stripControlCharacters(formatError(error))}.`,
        );
        continue;
      }
      try {
        const fileStats = fstatSync(fd);
        if (!fileStats.isFile()) {
          // Put there since it was listed. A FIFO would read as an empty file.
          throw new Error("not a regular file");
        }
        const fileSize = fileStats.size;
        if (carriedBytes + fileSize > MAX_CARRIED_BYTES) {
          recordIncompleteCarriedFiles();
          warnOnceWithFallback(
            undefined,
            `Not carrying ${filteredPaths.length - index} of the ${filteredPaths.length} entries under ${reportedDirPath}: a directory may carry at most ${MAX_CARRIED_BYTES / 1024 / 1024}MB. A symbolic link that reaches a large tree is the usual cause.`,
          );
          break;
        }
        const fileBuffer =
          fileSize > 0 && fileSize <= MAX_SYNC_READ_BYTES
            ? readFileSync(fd)
            : await readFileAsync(fd);
        carriedBytes += fileBuffer.byteLength;
        files.push({
          relativeFilePathToDirPath: relative(dirPath, filePath),
          fileBuffer,
          ...carriedFileMode(fileStats.mode),
        });
      } catch (error) {
        // A file that opened but would not read -- a permission dropped in
        // between, or a device that refuses a plain read -- is skipped rather
        // than allowed to abort the whole directory.
        recordIncompleteCarriedFiles();
        warnOnceWithFallback(
          undefined,
          `Not carrying ${stripControlCharacters(toPosixPath(filePath))}: ${stripControlCharacters(formatError(error))}.`,
        );
      } finally {
        closeSync(fd);
      }
    }

    return files;
  }

  abstract validate(): ValidationResult;
}
