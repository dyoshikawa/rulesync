import { lstat, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  FREEHAND_CONFIG_FILE_NAME,
  FREEHAND_DIR,
  FREEHAND_HOME_ENV,
} from "../constants/freehand-paths.js";
import {
  parseSharedConfigFile,
  sharedConfigFileKey,
} from "../features/shared/shared-config-gateway.js";
import type { SharedWritePath } from "../lib/shared-file-derive.js";
import { type Logger, warnOnceWithFallback } from "./logger.js";
import { getToolRulesyncOutputRoot } from "./tool-home.js";
import { isRecord } from "./type-guards.js";

/**
 * The home Freehand reads when `FREEHAND_HOME` is set, or `undefined` when the
 * default `~/.freehand` applies. Upstream uses the variable as given whenever
 * it is non-empty (`Path(os.environ.get("FREEHAND_HOME") or ...)`); a relative
 * value is resolved against the working directory here, as it is there.
 *
 * @see https://github.com/microsoft/FreeHand/blob/v0.1.6/src/freehand/runtime/auth.py
 */
export function getFreehandHome(): string | undefined {
  const configuredHome = process.env[FREEHAND_HOME_ENV]?.trim();
  return configuredHome ? resolve(configuredHome) : undefined;
}

/**
 * A warning for a relative `FREEHAND_HOME`, or `undefined`. Freehand resolves
 * it against the directory it is started in, so it only finds the files
 * rulesync writes when that is rulesync's own working directory.
 */
export function getFreehandHomeWarning(): string | undefined {
  const configuredHome = process.env[FREEHAND_HOME_ENV]?.trim();
  if (!configuredHome || isAbsolute(configuredHome)) return undefined;
  return `${FREEHAND_HOME_ENV} ${JSON.stringify(configuredHome)} is a relative path, which Rulesync resolves against the current directory as ${JSON.stringify(resolve(configuredHome))} and Freehand against the directory it is started in (neither expands "~"). Use an absolute path.`;
}

/**
 * Map a path relative to the Freehand home (`commands`, `skills`, `.` for the
 * home itself) onto the directory rulesync writes in the requested scope:
 * `.freehand/<path>` in a project and under the home directory, or `<path>`
 * when `FREEHAND_HOME` names the home itself in global scope.
 */
export function getFreehandRelativeDirPath({
  global,
  relativeDirPath = ".",
}: {
  global: boolean;
  relativeDirPath?: string;
}): string {
  return global && getFreehandHome() ? relativeDirPath : join(FREEHAND_DIR, relativeDirPath);
}

/**
 * Both spellings the user `config.json` can take: under `.freehand/`, or at the
 * root of `FREEHAND_HOME`. Declared unconditionally so the derived shared-file
 * keys, and the drift guards checked against them, do not depend on the
 * ambient environment.
 */
export function getFreehandSharedConfigWritePaths(): SharedWritePath[] {
  return [
    { relativeDirPath: FREEHAND_DIR, relativeFilePath: FREEHAND_CONFIG_FILE_NAME },
    { relativeDirPath: ".", relativeFilePath: FREEHAND_CONFIG_FILE_NAME },
  ];
}

/**
 * The `SHARED_CONFIG_OWNERSHIP` key of the `config.json` actually being
 * written. Both spellings carry the same declaration, but passing the key of
 * the file being written keeps the write path and the drift guards on the same
 * entry.
 */
export function getFreehandConfigSharedFileKey({ global }: { global: boolean }): string {
  return sharedConfigFileKey({
    relativeDirPath: getFreehandRelativeDirPath({ global }),
    relativeFilePath: FREEHAND_CONFIG_FILE_NAME,
  });
}

export function getFreehandRulesyncOutputRoot({
  nativeOutputRoot,
  global,
}: {
  nativeOutputRoot: string;
  global: boolean;
}): string {
  return getToolRulesyncOutputRoot({ nativeOutputRoot, global, toolHome: getFreehandHome });
}

/**
 * Warn when `config.json` is a symbolic link to a file that others can read:
 * rulesync writes the file with mode 0600, but never changes the mode of a file
 * behind a link, and it can hold MCP secrets.
 */
export async function warnOnReadableLinkedFreehandConfig({
  filePath,
  logger,
}: {
  filePath: string;
  logger?: Logger;
}): Promise<void> {
  if (process.platform === "win32") return;
  try {
    if (!(await lstat(filePath)).isSymbolicLink()) return;
    if (((await stat(filePath)).mode & 0o077) === 0) return;
  } catch {
    // No file yet, or a dangling link.
    return;
  }
  warnOnceWithFallback(
    logger,
    `${filePath} is a symbolic link to a file that other users of this machine can access. Rulesync does not change the mode of a linked file; if it holds MCP secrets, run chmod 600 on it.`,
  );
}

/**
 * Warn when a generate is about to replace a non-empty `key` of the user
 * `config.json` whose value differs from what rulesync writes: rulesync owns
 * the key, so entries added by hand (a `pre_bash` guard, a server added with
 * `freehand mcp add`) would be lost without a word. An unparseable file is
 * left to the write itself, which refuses it.
 */
export function warnOnReplacedFreehandConfigKey({
  existingContent,
  fileKey,
  key,
  generated,
  filePath,
  logger,
}: {
  existingContent: string;
  fileKey: string;
  key: string;
  generated: unknown;
  filePath: string;
  logger?: Logger;
}): void {
  if (!logger) return;
  let existing: unknown;
  try {
    existing = parseSharedConfigFile({ fileKey, fileContent: existingContent, filePath })[key];
  } catch {
    return;
  }
  if (existing === undefined || (isRecord(existing) && Object.keys(existing).length === 0)) {
    return;
  }
  if (isDeepStrictEqual(existing, generated)) return;
  logger.warn(
    `Replacing "${key}" in ${filePath}, which differs from what Rulesync generates: Rulesync owns that key, so entries written there by hand or by Freehand are dropped. Import them first (rulesync import --targets freehand --global) to keep them.`,
  );
}
