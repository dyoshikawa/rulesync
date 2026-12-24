import { relative, resolve } from "node:path";

import { DSH_CORDIS_PATCH_FILE_NAME, DSH_DIR, DSH_HOME_ENV } from "../constants/dsh-paths.js";
import type { SharedWritePath } from "../lib/shared-file-derive.js";
import { getHomeDirectory } from "./file.js";

/**
 * The harness home when `DSH_HOME` is set, or `undefined` when the default
 * `~/.dsh` applies. As dsh does, a blank value counts as unset, a leading `~`
 * is expanded, and a relative value is resolved against the working directory.
 *
 * @see https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/util/home-paths/src/index.ts
 */
export function getDshHome(): string | undefined {
  const configuredHome = process.env[DSH_HOME_ENV];
  if (configuredHome === undefined || configuredHome.trim() === "") return undefined;
  if (configuredHome === "~") return resolve(getHomeDirectory());
  if (configuredHome.startsWith("~/") || configuredHome.startsWith("~\\")) {
    return resolve(getHomeDirectory(), configuredHome.slice(2));
  }
  return resolve(configuredHome);
}

/**
 * Map a `.dsh/...` path constant onto the directory rulesync writes in the
 * requested scope: unchanged in a project and under the home directory, or
 * without the `.dsh` prefix when `DSH_HOME` names the harness home itself.
 */
export function getDshRelativeDirPath({
  global,
  relativeDirPath = DSH_DIR,
}: {
  global: boolean;
  relativeDirPath?: string;
}): string {
  if (!global || getDshHome() === undefined) return relativeDirPath;
  return relative(DSH_DIR, relativeDirPath) || ".";
}

/**
 * Both spellings the home `cordis.patch.yml` can take: under `.dsh/`, or at the
 * root of `DSH_HOME`. Declared unconditionally so the derived shared-file keys,
 * and the drift guards checked against them, do not depend on the ambient
 * environment.
 */
export function getDshCordisPatchWritePaths(): SharedWritePath[] {
  return [
    { relativeDirPath: DSH_DIR, relativeFilePath: DSH_CORDIS_PATCH_FILE_NAME },
    { relativeDirPath: ".", relativeFilePath: DSH_CORDIS_PATCH_FILE_NAME },
  ];
}
