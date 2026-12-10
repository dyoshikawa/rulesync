import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, posix, relative, resolve, win32 } from "node:path";

import { KIRO_DIR } from "../constants/kiro-paths.js";
import { RULESYNC_RELATIVE_DIR_PATH } from "../constants/rulesync-paths.js";
import type { ToolTarget } from "../types/tool-targets.js";
import { checkPathTraversal, getHomeDirectory } from "./file.js";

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

/**
 * Whether `ancestor` is `descendant` itself or one of its ancestors.
 * `relative(ancestor, descendant)` stays inside `ancestor` exactly then.
 * Windows' `relative` already compares case-insensitively.
 */
function isSameOrAncestor({
  path,
  ancestor,
  descendant,
  caseInsensitive = false,
}: {
  path: PathFlavour;
  ancestor: string;
  descendant: string;
  caseInsensitive?: boolean;
}): boolean {
  const fromAncestor = caseInsensitive
    ? path.relative(ancestor.toLowerCase(), descendant.toLowerCase())
    : path.relative(ancestor, descendant);
  return (
    fromAncestor === "" ||
    (fromAncestor !== ".." &&
      !fromAncestor.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(fromAncestor))
  );
}

function stripTrailingSeparators({ path, value }: { path: PathFlavour; value: string }): string {
  const root = path.parse(value).root;
  let result = value;
  while (result.length > root.length && /[\\/]$/.test(result)) {
    result = result.slice(0, -1);
  }
  return result;
}

/**
 * The real path of `target`: its nearest existing ancestor with symbolic links
 * resolved, joined with the part that does not exist yet.
 */
function realpathOfNearestExisting(target: string): string {
  const missing: string[] = [];
  let current = target;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    missing.unshift(basename(current));
    current = parent;
  }
  return join(realpathSync.native(current), ...missing);
}

/**
 * The global directory Kiro CLI reads when `KIRO_HOME` relocates it, or
 * `undefined` when the default `~/.kiro` applies — unset, ignored by Kiro, or
 * naming `~/.kiro` itself.
 *
 * Beyond Kiro's own rules, a value that reaches the home directory or one of
 * its ancestors only through a symbolic link falls back too: the relocated
 * directory owns everything beneath it, so it must never be the home directory
 * in disguise. Any error while resolving the links falls back as well.
 *
 * Only the `kiro-cli` target follows it: Kiro documents the variable for the
 * CLI's V3 harness, and not for the Kiro IDE.
 */
export function getKiroCliHome(): string | undefined {
  const value = process.env[KIRO_HOME_ENV];
  if (!value) return undefined;
  const homeDirectory = getHomeDirectory();
  const kiroHome = resolveKiroHome({ value, homeDirectory });
  if (kiroHome === undefined) return undefined;
  const defaultHome = resolveKiroHome({
    value: resolve(homeDirectory, KIRO_DIR),
    homeDirectory,
  });
  if (kiroHome === defaultHome) return undefined;

  // `resolve` gives a rooted Windows value (`\\kiro`) the current drive, as
  // every other output root has one.
  const resolved = resolve(kiroHome);
  try {
    const realKiroHome = realpathOfNearestExisting(resolved);
    const realHome = realpathOfNearestExisting(resolve(homeDirectory));
    if (resolveKiroHome({ value: realKiroHome, homeDirectory: realHome }) === undefined) {
      return undefined;
    }
    if (realKiroHome === realpathOfNearestExisting(resolve(homeDirectory, KIRO_DIR))) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return resolved;
}

/**
 * Refuse a `KIRO_HOME` that equals or contains a rulesync input root, or lies
 * inside its `.rulesync/` source directory, for a global run that targets
 * `kiro-cli`. The Kiro CLI's files (`skills/`, `agents/`, `hooks/` …) would
 * then be written over, or swept from, the very sources they are generated
 * from.
 *
 * A `KIRO_HOME` elsewhere inside an input root is allowed: a global run is
 * commonly started from the home directory, which makes `~` the input root,
 * and `~/kiro-work` beside `~/.rulesync/` touches no source.
 *
 * This throws instead of falling back to `~/.kiro`: every Kiro adapter
 * resolves its paths from the environment alone (`getSettablePaths` knows no
 * input roots), so a fallback decided here could not reach them, and the run
 * would mix the two locations. Failing before anything is written is the safe
 * choice.
 */
export function assertKiroHomeOutsideInputRoots({
  inputRoots,
}: {
  inputRoots: readonly string[];
}): void {
  const kiroHome = getKiroCliHome();
  if (kiroHome === undefined) return;
  const path = process.platform === "win32" ? win32 : posix;
  const caseInsensitive = process.platform === "darwin";
  for (const inputRoot of inputRoots) {
    const root = resolve(inputRoot);
    const sourceDir = join(root, RULESYNC_RELATIVE_DIR_PATH);
    if (
      isSameOrAncestor({ path, ancestor: kiroHome, descendant: root, caseInsensitive }) ||
      isSameOrAncestor({ path, ancestor: sourceDir, descendant: kiroHome, caseInsensitive })
    ) {
      throw new Error(
        `${KIRO_HOME_ENV} ${JSON.stringify(kiroHome)} overlaps the rulesync input root ${JSON.stringify(root)}, so the kiro-cli global output would land among its own sources. Point ${KIRO_HOME_ENV} at a directory outside the input roots, or unset it.`,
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
