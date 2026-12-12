import { join } from "node:path";

import { GITLABDUO_DIR, GITLABDUO_SANDBOX_FILE_NAME } from "../../constants/gitlabduo-paths.js";
import type { ValidationResult } from "../../types/ai-file.js";
import {
  type GitlabduoSandbox,
  GitlabduoSandboxSchema,
  type PermissionsConfig,
} from "../../types/permissions.js";
import { ToolFile } from "../../types/tool-file.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { isPlainObject } from "../../utils/type-guards.js";

const TOOL_LABEL = "GitLab Duo CLI";

/**
 * The GitLab Duo CLI local sandbox policy file. Rulesync always writes the
 * default `~/.gitlab/duo/sandbox.json`; it does not follow `XDG_CONFIG_HOME`,
 * `--sandbox-config` or `DUO_SANDBOX_CONFIG`.
 */
export const GITLABDUO_SANDBOX_PATHS = {
  relativeDirPath: GITLABDUO_DIR,
  relativeFilePath: GITLABDUO_SANDBOX_FILE_NAME,
} as const;

/** The sections of `sandbox.json`, each an object of independent keys. */
const SANDBOX_SECTIONS = ["filesystem", "network", "srt"] as const;

/** A `~/.gitlab/duo/sandbox.json` as written by the permissions feature. */
class GitlabduoSandboxFile extends ToolFile {
  validate(): ValidationResult {
    return { success: true, error: null };
  }
}

/**
 * Parse the existing policy file. Duo refuses to start sandboxed work on a file
 * it cannot read, so rulesync refuses to rewrite one it cannot read either,
 * rather than replacing the user's policy.
 */
function parseSandboxDocument({
  content,
  filePath,
}: {
  content: string;
  filePath: string;
}): Record<string, unknown> {
  if (content.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new Error(
      `Failed to parse the ${TOOL_LABEL} sandbox policy at ${filePath}: ${formatError(error)}`,
      { cause: error },
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`The ${TOOL_LABEL} sandbox policy at ${filePath} must contain a JSON object.`);
  }
  return parsed;
}

/**
 * Merge the `gitlabduo.sandbox` override into the existing policy, key by key.
 * Each key the override sets replaces the same key of the file, an empty list
 * or map removes it, and every key the override does not name is kept — the
 * file stays the user's, and rulesync owns only the keys it is told to write.
 * A section left empty by a removal is removed too.
 */
export function mergeGitlabduoSandbox({
  existing,
  sandbox,
}: {
  existing: Record<string, unknown>;
  sandbox: GitlabduoSandbox;
}): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existing };
  for (const section of SANDBOX_SECTIONS) {
    const overrides: Record<string, unknown> | undefined = sandbox[section];
    if (overrides === undefined) continue;
    const current = merged[section];
    const next: Record<string, unknown> = isPlainObject(current) ? { ...current } : {};
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined || isPrototypePollutionKey(key)) continue;
      const isEmpty =
        (Array.isArray(value) && value.length === 0) ||
        (isPlainObject(value) && Object.keys(value).length === 0);
      if (isEmpty) {
        delete next[key];
      } else {
        next[key] = value;
      }
    }
    if (Object.keys(next).length > 0) {
      merged[section] = next;
    } else {
      delete merged[section];
    }
  }
  return merged;
}

/** Strip trailing separators and a trailing `/*` or `/**` from a path entry. */
function pathRoot(entry: string): string {
  const stripped = entry
    .trim()
    .replace(/(?:\/\*\*?)+$/, "")
    .replace(/\/+$/, "");
  return stripped === "" ? "/" : stripped;
}

/** Paths Duo always keeps writable, so a `denyWrite` covering them is dropped. */
const BASELINE_WRITE_PATHS = ["/tmp", "/private/tmp"];

/**
 * Report the entries Duo drops with a warning of its own: a `denyWrite` that
 * covers a baseline write path (`/tmp`; the workspace too, which rulesync
 * cannot see from the user file) and a `deniedDomains` entry that would block
 * GitLab.com. A self-managed instance is not known here, so it is not checked.
 */
function warnAboutDroppedEntries({
  sandbox,
  logger,
}: {
  sandbox: GitlabduoSandbox;
  logger?: Logger;
}): void {
  const droppedWrites = (sandbox.filesystem?.denyWrite ?? []).filter((entry) => {
    const root = pathRoot(entry);
    return BASELINE_WRITE_PATHS.some(
      (baseline) => root === "/" || baseline === root || baseline.startsWith(`${root}/`),
    );
  });
  if (droppedWrites.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} always keeps /tmp and the workspace writable in its sandbox, so it drops ` +
        `the filesystem.denyWrite entr${droppedWrites.length === 1 ? "y" : "ies"} ` +
        `${droppedWrites.join(", ")} with a warning.`,
    );
  }
  const droppedDomains = (sandbox.network?.deniedDomains ?? []).filter((entry) => {
    const host = entry.trim().toLowerCase().replace(/:\d+$/, "");
    return host === "*" || host === "gitlab.com" || host === "*.gitlab.com";
  });
  if (droppedDomains.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} always lets its sandbox reach the GitLab instance, so it drops the ` +
        `network.deniedDomains entr${droppedDomains.length === 1 ? "y" : "ies"} ` +
        `${droppedDomains.join(", ")} with a warning.`,
    );
  }
}

/**
 * Build `~/.gitlab/duo/sandbox.json` from the `gitlabduo.sandbox` override, or
 * return `null` when there is no override (the file is then left alone).
 */
export async function createGitlabduoSandboxFile({
  outputRoot = process.cwd(),
  config,
  logger,
}: {
  outputRoot?: string;
  config: PermissionsConfig;
  logger?: Logger;
}): Promise<ToolFile | null> {
  const sandbox = config.gitlabduo?.sandbox;
  if (sandbox === undefined) return null;

  const filePath = join(
    outputRoot,
    GITLABDUO_SANDBOX_PATHS.relativeDirPath,
    GITLABDUO_SANDBOX_PATHS.relativeFilePath,
  );
  // Read without initializing, so a dry run or `--check` stays side-effect-free.
  const existingContent = await readFileContentOrNull(filePath);
  const merged = mergeGitlabduoSandbox({
    existing: parseSandboxDocument({ content: existingContent ?? "", filePath }),
    sandbox,
  });
  if (existingContent === null && Object.keys(merged).length === 0) return null;

  warnAboutDroppedEntries({ sandbox, logger });

  return new GitlabduoSandboxFile({
    outputRoot,
    ...GITLABDUO_SANDBOX_PATHS,
    fileContent: `${JSON.stringify(merged, null, 2)}\n`,
  });
}

/**
 * Read `~/.gitlab/duo/sandbox.json` back into the `gitlabduo.sandbox`
 * override. Returns `undefined` when the file is absent or empty, and when it
 * holds something Duo itself would reject (invalid JSON, an unknown key, a
 * wrong type) — that file enforces nothing, so it is reported and not imported.
 */
export function parseGitlabduoSandboxForImport({
  content,
  filePath,
  logger,
}: {
  content: string | null;
  filePath: string;
  logger?: Logger;
}): GitlabduoSandbox | undefined {
  if (content === null || content.trim() === "") return undefined;
  let document: Record<string, unknown>;
  try {
    document = parseSandboxDocument({ content, filePath });
  } catch (error) {
    warnWithFallback(logger, `${formatError(error)}; the sandbox policy was not imported.`);
    return undefined;
  }
  const result = GitlabduoSandboxSchema.safeParse(document);
  if (!result.success) {
    warnWithFallback(
      logger,
      `The ${TOOL_LABEL} sandbox policy at ${filePath} holds a key or value Duo rejects ` +
        `(${formatError(result.error)}), so it was not imported.`,
    );
    return undefined;
  }
  return Object.keys(result.data).length > 0 ? result.data : undefined;
}
