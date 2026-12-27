import { join, resolve } from "node:path";

import {
  KIMCHI_AGENT_DIR_DERIVED_ENV,
  KIMCHI_AGENT_DIR_ENV,
  KIMCHI_DIR,
  KIMCHI_GLOBAL_DIR,
} from "../constants/kimchi-paths.js";
import { sharedConfigFileKey } from "../features/shared/shared-config-gateway.js";
import { getHomeDirectory } from "./file.js";
import { getToolRulesyncOutputRoot } from "./tool-home.js";

/**
 * Kimchi's agent directory when `KIMCHI_CODING_AGENT_DIR` moves it, or
 * `undefined` when the default `~/.config/kimchi/harness` applies.
 *
 * As Kimchi does, an empty value counts as unset, a value equal to
 * `KIMCHI_CODING_AGENT_DIR_DERIVED` is one a parent Kimchi derived from the
 * home directory rather than an override, a leading `~` is expanded, and a
 * relative value is resolved against the working directory.
 *
 * @see https://github.com/getkimchi/kimchi/blob/v1.70.1/src/agent-dir.ts
 */
export function getKimchiAgentDir(): string | undefined {
  const configured = process.env[KIMCHI_AGENT_DIR_ENV];
  if (!configured?.trim() || configured === process.env[KIMCHI_AGENT_DIR_DERIVED_ENV]) {
    return undefined;
  }
  const isTilde =
    configured === "~" ||
    configured.startsWith("~/") ||
    (process.platform === "win32" && configured.startsWith("~\\"));
  const resolved = isTilde
    ? resolve(join(getHomeDirectory(), configured.slice(1)))
    : resolve(configured);
  // The agent directory owns everything beneath it, so the home directory
  // itself would scatter Kimchi's files, and the `--delete` sweep of `skills/`
  // and `agents/`, across the home.
  if (resolved === resolve(getHomeDirectory())) {
    throw new Error(
      `Invalid ${KIMCHI_AGENT_DIR_ENV}: it resolves to the home directory itself. Point it at a subdirectory such as "~/.config/kimchi/harness".`,
    );
  }
  return resolved === resolve(getHomeDirectory(), KIMCHI_GLOBAL_DIR) ? undefined : resolved;
}

/**
 * The directory of a Kimchi file relative to the output root: `.kimchi/<path>`
 * in a project, `.config/kimchi/harness/<path>` under the home directory, or
 * `<path>` itself when `KIMCHI_CODING_AGENT_DIR` is the output root.
 */
export function getKimchiRelativeDirPath({
  global,
  relativeDirPath = ".",
}: {
  global: boolean;
  relativeDirPath?: string;
}): string {
  if (!global) return join(KIMCHI_DIR, relativeDirPath);
  return getKimchiAgentDir() ? relativeDirPath : join(KIMCHI_GLOBAL_DIR, relativeDirPath);
}

/**
 * The `SHARED_CONFIG_OWNERSHIP` key of a Kimchi file. The relocated spelling
 * (`mcp.json` at the root of `KIMCHI_CODING_AGENT_DIR`) uses the key of the
 * default user file, so it does not claim that generic name for every tool.
 */
export function getKimchiSharedFileKey({
  global,
  relativeFilePath,
}: {
  global: boolean;
  relativeFilePath: string;
}): string {
  return sharedConfigFileKey({
    relativeDirPath: global ? KIMCHI_GLOBAL_DIR : KIMCHI_DIR,
    relativeFilePath,
  });
}

export function getKimchiRulesyncOutputRoot({
  nativeOutputRoot,
  global,
}: {
  nativeOutputRoot: string;
  global: boolean;
}): string {
  return getToolRulesyncOutputRoot({ nativeOutputRoot, global, toolHome: getKimchiAgentDir });
}
