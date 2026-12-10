import { posix, relative, resolve, win32 } from "node:path";

import { KIRO_DIR } from "../constants/kiro-paths.js";
import type { ToolTarget } from "../types/tool-targets.js";
import { checkPathTraversal, getHomeDirectory } from "./file.js";

export const KIRO_HOME_ENV = "KIRO_HOME";

/**
 * Validate a `KIRO_HOME` value the way Kiro does, without touching the
 * environment: the absolute directory it names, or `undefined` when Kiro falls
 * back to `~/.kiro`.
 *
 * Kiro documents that it "ignores a relative path, a filesystem root, your home
 * directory, or one of its ancestors and uses `~/.kiro` instead". A blank value
 * selects the default too. `~` is not expanded: a value such as `~/work` is a
 * relative path, so it falls back as well.
 *
 * The platform picks the path flavour, so a Windows value (`C:\Users\me\kiro`)
 * is judged by Windows rules — drive roots, UNC shares and case-insensitive
 * ancestor checks included.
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
  const configured = value?.trim();
  if (!configured) return undefined;

  const path = platform === "win32" ? win32 : posix;
  if (!path.isAbsolute(configured)) return undefined;

  const candidate = stripTrailingSeparators({ path, value: path.normalize(configured) });
  if (path.parse(candidate).root === candidate) return undefined;

  // `relative(candidate, home)` stays inside `candidate` exactly when
  // `candidate` is the home directory or one of its ancestors. Windows'
  // `relative` already compares case-insensitively.
  const home = stripTrailingSeparators({ path, value: path.normalize(homeDirectory) });
  const fromCandidateToHome = path.relative(candidate, home);
  if (
    fromCandidateToHome === "" ||
    (fromCandidateToHome !== ".." &&
      !fromCandidateToHome.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(fromCandidateToHome))
  ) {
    return undefined;
  }
  return candidate;
}

function stripTrailingSeparators({
  path,
  value,
}: {
  path: typeof posix | typeof win32;
  value: string;
}): string {
  const root = path.parse(value).root;
  let result = value;
  while (result.length > root.length && /[\\/]$/.test(result)) {
    result = result.slice(0, -1);
  }
  return result;
}

/**
 * The global directory Kiro CLI reads when `KIRO_HOME` relocates it, or
 * `undefined` when the default `~/.kiro` applies — unset, ignored by Kiro, or
 * naming `~/.kiro` itself.
 *
 * Only the `kiro-cli` target follows it: Kiro documents the variable for the
 * CLI's V3 harness, and not for the Kiro IDE.
 */
export function getKiroCliHome(): string | undefined {
  const value = process.env[KIRO_HOME_ENV];
  if (!value?.trim()) return undefined;
  const homeDirectory = getHomeDirectory();
  const kiroHome = resolveKiroHome({ value, homeDirectory });
  if (kiroHome === undefined) return undefined;
  const defaultHome = resolveKiroHome({
    value: resolve(homeDirectory, KIRO_DIR),
    homeDirectory,
  });
  // `resolve` gives a rooted Windows value (`\\kiro`) the current drive, as
  // every other output root has one.
  return kiroHome === defaultHome ? undefined : resolve(kiroHome);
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
