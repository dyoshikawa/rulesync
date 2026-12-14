import { posix, relative, resolve, win32 } from "node:path";

import { KIRO_DIR } from "../constants/kiro-paths.js";
import type { ToolTarget } from "../types/tool-targets.js";
import {
  checkPathTraversal,
  getHomeDirectory,
  isSameOrAncestor,
  isSameOrAncestorIncludingLinks,
  realpathOfNearestExisting,
} from "./file.js";

export const KIRO_HOME_ENV = "KIRO_HOME";

type PathFlavour = typeof posix | typeof win32;

/**
 * Validate a `KIRO_HOME` value the way Kiro does, without touching the
 * environment or the filesystem: the absolute directory it names, or
 * `undefined` when Kiro falls back to `~/.kiro`.
 *
 * Kiro documents that it "ignores a relative path, a filesystem root, your home
 * directory, or one of its ancestors and uses `~/.kiro` instead". The value is
 * not trimmed, so one with leading whitespace is relative and falls back, and
 * an empty value selects the default too. `~` is not expanded: a value such as
 * `~/work` is a relative path, so it falls back as well.
 *
 * The platform picks the path flavour, so a Windows value (`C:\Users\me\kiro`)
 * is judged by Windows rules — drive roots, UNC shares and case-insensitive
 * ancestor checks included. The Windows device namespaces (`\\?\`, `\\.\`)
 * fall back too: they bypass path normalization, so the home and ancestor
 * checks could not be trusted for them. On macOS, whose default file system is
 * case-insensitive, the home and ancestor checks ignore case as well, so a
 * differently cased spelling of the home directory still falls back.
 *
 * @see https://kiro.dev/docs/configuration/
 * @see https://kiro.dev/docs/reference/settings/
 */
export function resolveKiroHome({
  value,
  homeDirectory,
  platform = process.platform,
}: {
  value: string | undefined;
  homeDirectory: string;
  platform?: NodeJS.Platform;
}): string | undefined {
  if (!value) return undefined;

  const path = platform === "win32" ? win32 : posix;
  if (!path.isAbsolute(value)) return undefined;
  if (platform === "win32" && /^[\\/]{2}[?.][\\/]/.test(value)) return undefined;

  const candidate = stripTrailingSeparators({ path, value: path.normalize(value) });
  if (path.parse(candidate).root === candidate) return undefined;

  const home = stripTrailingSeparators({ path, value: path.normalize(homeDirectory) });
  if (
    isSameOrAncestor({
      path,
      ancestor: candidate,
      descendant: home,
      caseInsensitive: platform === "darwin",
    })
  ) {
    return undefined;
  }
  return candidate;
}

function stripTrailingSeparators({ path, value }: { path: PathFlavour; value: string }): string {
  const root = path.parse(value).root;
  let result = value;
  while (result.length > root.length && /[\\/]$/.test(result)) {
    result = result.slice(0, -1);
  }
  return result;
}

type KiroCliHomeResolution =
  | { kind: "relocated"; kiroHome: string }
  | { kind: "default" }
  | { kind: "ignored"; reason: "links-to-home" | "unresolvable"; value: string };

/**
 * Where Kiro CLI's global directory is, and, when rulesync declines a
 * `KIRO_HOME` that Kiro itself would use, why. See {@link getKiroCliHome}.
 */
function resolveKiroCliHome(): KiroCliHomeResolution {
  const value = process.env[KIRO_HOME_ENV];
  if (!value) return { kind: "default" };
  const homeDirectory = getHomeDirectory();
  const kiroHome = resolveKiroHome({ value, homeDirectory });
  if (kiroHome === undefined) return { kind: "default" };
  const defaultHome = resolveKiroHome({
    value: resolve(homeDirectory, KIRO_DIR),
    homeDirectory,
  });
  if (kiroHome === defaultHome) return { kind: "default" };

  // `resolve` gives a rooted Windows value (`\\kiro`) the current drive, as
  // every other output root has one.
  const resolved = resolve(kiroHome);
  // On Windows, `realpathSync.native` (libuv's `uv_fs_realpath`) already
  // strips the `\\?\` prefix and turns `\\?\UNC\` into `\\`, and it fails
  // for a path it cannot express that way (a volume without a drive letter),
  // which lands in the `unresolvable` branch below.
  let realKiroHome: string;
  let realHome: string;
  let realDefaultHome: string;
  try {
    realKiroHome = realpathOfNearestExisting(resolved);
    realHome = realpathOfNearestExisting(resolve(homeDirectory));
    realDefaultHome = realpathOfNearestExisting(resolve(homeDirectory, KIRO_DIR));
  } catch {
    return { kind: "ignored", reason: "unresolvable", value };
  }
  if (resolveKiroHome({ value: realKiroHome, homeDirectory: realHome }) === undefined) {
    return { kind: "ignored", reason: "links-to-home", value };
  }
  // A link to `~/.kiro` is the default directory under another name: Kiro and
  // rulesync then use the same files, so nothing needs reporting.
  if (realKiroHome === realDefaultHome) return { kind: "default" };
  return { kind: "relocated", kiroHome: resolved };
}

/**
 * The global directory Kiro CLI reads when `KIRO_HOME` relocates it, or
 * `undefined` when the default `~/.kiro` applies — unset, ignored by Kiro, or
 * naming `~/.kiro` itself.
 *
 * Beyond Kiro's own rules, a value that reaches the home directory or one of
 * its ancestors only through a symbolic link falls back too: the relocated
 * directory owns everything beneath it, so it must never be the home directory
 * in disguise. Any error while resolving the links falls back as well. Kiro has
 * neither rule, so {@link getKiroCliHomeWarning} reports those two fallbacks.
 *
 * Only the `kiro-cli` target follows it: Kiro documents the variable for the
 * CLI's V3 harness, and not for the Kiro IDE.
 */
export function getKiroCliHome(): string | undefined {
  const resolution = resolveKiroCliHome();
  return resolution.kind === "relocated" ? resolution.kiroHome : undefined;
}

/**
 * A warning for a `KIRO_HOME` that Kiro CLI uses but rulesync does not: one
 * that reaches the home directory or one of its ancestors through a symbolic
 * link, or whose links could not be resolved. Kiro then reads `KIRO_HOME`
 * while rulesync writes the `kiro-cli` global output to `~/.kiro`, so the user
 * is told why. A value Kiro ignores as well (relative, a root, the home
 * directory or an ancestor) needs no warning: both fall back to `~/.kiro`.
 */
export function getKiroCliHomeWarning(): string | undefined {
  const resolution = resolveKiroCliHome();
  if (resolution.kind !== "ignored") return undefined;
  const why =
    resolution.reason === "links-to-home"
      ? "it reaches the home directory or one of its ancestors through a symbolic link"
      : "its symbolic links could not be resolved";
  return `${KIRO_HOME_ENV} ${JSON.stringify(resolution.value)} is not used by rulesync because ${why}, so the kiro-cli global output goes to ~/${KIRO_DIR} while Kiro CLI reads ${KIRO_HOME_ENV}. Point ${KIRO_HOME_ENV} at a dedicated directory, or unset it.`;
}

/**
 * Refuse a `KIRO_HOME` that equals, contains or lies inside a rulesync input
 * root, for a global run that targets `kiro-cli`. An input root is the source
 * directory itself (`~/.rulesync`, not `~`), so the Kiro CLI's files
 * (`skills/`, `agents/`, `hooks/` …) would then be written over, or swept from,
 * the very sources they are generated from. A `KIRO_HOME` beside the source
 * directory (`~/kiro-work` next to `~/.rulesync/`) touches no source. Both
 * sides are also compared with symbolic links resolved, so a link into
 * `.rulesync/` (or macOS's `/tmp` versus `/private/tmp`) cannot slip past.
 *
 * This throws instead of falling back to `~/.kiro`: every Kiro adapter
 * resolves its paths from the environment alone (`getSettablePaths` knows no
 * input roots), so a fallback decided here could not reach them, and the run
 * would mix the two locations. Failing before anything is written is the safe
 * choice.
 *
 * `configFilePaths` names the configuration files (`rulesync.jsonc` and
 * `rulesync.local.jsonc`) when `kiro-cli` is not in the run's own targets but
 * only in theirs, so the error says where it came from.
 *
 * Symbolic links are followed only through `isSameOrAncestorIncludingLinks`,
 * which compares the two paths as spelled and then with links resolved
 * (`realpathOfNearestExisting`, dangling links followed), and falls back to
 * the spelled comparison alone when a side's links cannot be resolved. That
 * fallback does not open a hole here: a `KIRO_HOME` whose links cannot be
 * resolved never reaches this check, because {@link getKiroCliHome} already
 * declines it (and {@link getKiroCliHomeWarning} says so), and the errors that
 * stop link resolution on an input root (a link loop, a missing search
 * permission) stop the run from reading its sources as well. The
 * `CLAUDE_CONFIG_DIR` guard in `claudecode-config-dir.ts` works the same way.
 */
export function assertKiroHomeOutsideInputRoots({
  inputRoots,
  configFilePaths,
}: {
  inputRoots: readonly string[];
  configFilePaths?: readonly string[];
}): void {
  const kiroHome = getKiroCliHome();
  if (kiroHome === undefined) return;
  for (const inputRoot of inputRoots) {
    const root = resolve(inputRoot);
    if (
      isSameOrAncestorIncludingLinks({ ancestor: kiroHome, descendant: root }) ||
      isSameOrAncestorIncludingLinks({ ancestor: root, descendant: kiroHome })
    ) {
      const origin =
        configFilePaths === undefined
          ? ""
          : ` kiro-cli comes from the targets of the configuration files (${configFilePaths.map((filePath) => JSON.stringify(filePath)).join(" / ")}), not from this run's own targets.`;
      throw new Error(
        `${KIRO_HOME_ENV} ${JSON.stringify(kiroHome)} overlaps the rulesync input root ${JSON.stringify(root)}, so the kiro-cli global output would land among its own sources.${origin} Point ${KIRO_HOME_ENV} at a directory outside the input roots, or unset it.`,
      );
    }
  }
}

/**
 * Map a canonical `.kiro/...` path constant onto the directory a Kiro target
 * actually writes in the requested scope.
 *
 * Project scope, every target but `kiro-cli`, and global scope without a
 * `KIRO_HOME` override keep the constant as-is. When `KIRO_HOME` relocates the
 * Kiro CLI's global directory, that directory becomes the output root (see
 * `resolveToolOutputRoot`), so the `.kiro` prefix is stripped:
 * `.kiro/settings` becomes `settings` beneath it.
 */
export function getKiroRelativeDirPath({
  toolTarget,
  global,
  relativeDirPath,
}: {
  toolTarget: ToolTarget | undefined;
  global: boolean | undefined;
  relativeDirPath: string;
}): string {
  if (!global || toolTarget !== "kiro-cli" || !getKiroCliHome()) return relativeDirPath;

  const relativePath = relative(KIRO_DIR, relativeDirPath);
  try {
    // The input is checked as well as the de-prefixed result: `relative()`
    // normalizes `..` away, so a path that walks out of `.kiro` and back in
    // would otherwise pass a containment check on the result alone.
    checkPathTraversal({ relativePath: relativeDirPath, intendedRootDir: "." });
    checkPathTraversal({ relativePath, intendedRootDir: KIRO_DIR });
  } catch {
    throw new Error(`Kiro global path must be within ${KIRO_DIR}: ${relativeDirPath}`);
  }
  // `.` rather than `""` for the Kiro directory itself, so the result always
  // names a directory the way the constants it replaces do.
  return relativePath || ".";
}

/**
 * Where the `.rulesync/` sources imported out of a Kiro file belong.
 *
 * `KIRO_HOME` redirects the Kiro CLI's own files, but the sources imported back
 * out of them are not part of the Kiro profile — they stay under the rulesync
 * home. A file is read from the relocated directory exactly when its output
 * root is that directory, since `KIRO_HOME` can never be the home directory.
 * The scope is not consulted: not every Kiro file carries it, and a
 * project-scope import re-roots its sources at the working directory anyway.
 *
 * `--output-roots` plays no part here: in global scope `resolveToolOutputRoot`
 * already replaced it with `KIRO_HOME` for reading, and the sources go where
 * an import from the default `~/.kiro` would put them, which is the rulesync
 * home.
 */
export function getKiroRulesyncOutputRoot({
  nativeOutputRoot,
}: {
  nativeOutputRoot: string;
}): string {
  const kiroHome = getKiroCliHome();
  return kiroHome !== undefined && resolve(nativeOutputRoot) === resolve(kiroHome)
    ? getHomeDirectory()
    : nativeOutputRoot;
}
