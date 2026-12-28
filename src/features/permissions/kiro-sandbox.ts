import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { KIRO_SANDBOX_FILE_NAME, KIRO_SETTINGS_DIR_PATH } from "../../constants/kiro-paths.js";
import type { ValidationResult } from "../../types/ai-file.js";
import {
  type KiroSandbox,
  KiroSandboxSchema,
  type PermissionsConfig,
} from "../../types/permissions.js";
import { ToolFile } from "../../types/tool-file.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import { getKiroRelativeDirPath } from "../../utils/kiro.js";
import type { Logger } from "../../utils/logger.js";
import { omitPrototypePollutionKeysDeep } from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";

/**
 * Kiro's local command sandbox (`sandbox.json`; Kiro IDE 1.3+, CLI 2.31+ V3
 * sessions), written from the `kiro.sandbox` override by the `kiro-cli` and
 * `kiro-ide` targets next to their main permissions file. Both write the same
 * file from the same shared block, like `mcp.json`: the project
 * `.kiro/settings/sandbox.json`, and `~/.kiro/settings/sandbox.json` in global
 * scope (`$KIRO_HOME/settings/sandbox.json` for `kiro-cli`).
 *
 * Kiro writes this file too (`/sandbox on`), so the authored keys are merged
 * into it and every other key is kept. Removing `kiro.sandbox` leaves the file
 * as it is.
 *
 * @see https://kiro.dev/docs/sandbox/
 */
class KiroSandboxFile extends ToolFile {
  validate(): ValidationResult {
    return { success: true, error: null };
  }

  override isDeletable(): boolean {
    return false;
  }
}

type KiroSandboxLocation = {
  outputRoot: string;
  global: boolean;
  toolTarget: ToolTarget;
};

function sandboxPaths({ global, toolTarget }: Omit<KiroSandboxLocation, "outputRoot">): {
  relativeDirPath: string;
  relativeFilePath: string;
} {
  return {
    relativeDirPath: getKiroRelativeDirPath({
      toolTarget,
      global,
      relativeDirPath: KIRO_SETTINGS_DIR_PATH,
    }),
    relativeFilePath: KIRO_SANDBOX_FILE_NAME,
  };
}

/** Kiro's network modes, narrowest first; the first is the default. */
const NETWORK_MODES: readonly unknown[] = [
  "DEFAULT_BLOCKED",
  "COMMON_DEPENDENCIES",
  "DEFAULT_ALLOWED",
];

function networkWidth(mode: unknown): number {
  return Math.max(0, NETWORK_MODES.indexOf(mode));
}

/**
 * What an authored value loosens. An `enabled: false` and a wider network mode are
 * named even in a new file; `fsMode` and `mcpSandboxing` have a wide default,
 * so stating it only loosens a stricter value already in the file.
 */
const LOOSENING_VALUES: ReadonlyArray<{
  key: keyof KiroSandbox & string;
  widens: (params: { before: unknown; after: unknown }) => boolean;
  reason: string;
}> = [
  {
    key: "enabled",
    widens: ({ after }) => after === false,
    reason: "turns the sandbox off, so the agent's shell commands run unconfined",
  },
  {
    key: "networkAccess",
    // The default is `DEFAULT_BLOCKED`, so an authored wider mode is named
    // unless the file already has one at least as wide.
    widens: ({ before, after }) => networkWidth(after) > networkWidth(before),
    reason: "opens outbound network access for sandboxed commands",
  },
  {
    key: "fsMode",
    widens: ({ before, after }) => before === "block" && after === "allow",
    reason: "lets sandboxed commands read and write paths that no permission rule covers",
  },
  {
    key: "mcpSandboxing",
    widens: ({ before, after }) => before === true && after === false,
    reason: "runs stdio MCP servers outside the sandbox",
  },
];

function warnOnLoosenedSandbox({
  before,
  after,
  filePath,
  logger,
}: {
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  filePath: string;
  logger?: Logger;
}): void {
  const loosened = LOOSENING_VALUES.filter(
    ({ key, widens }) =>
      after[key] !== before[key] && widens({ before: before[key], after: after[key] }),
  );
  if (loosened.length === 0) return;
  logger?.warn(
    `Kiro permissions: 'kiro.sandbox' loosens the command sandbox in ${filePath}: ${loosened.map(({ key, reason }) => `${key} = ${JSON.stringify(after[key])} ${reason}`).join("; ")}. Make sure that is intended.`,
  );
}

/**
 * The `sandbox.json` with the `kiro.sandbox` override merged in, or `null` when
 * the override is not set or changes nothing. A file that is not a JSON object
 * is an error rather than being replaced.
 */
export async function createKiroSandboxFile({
  outputRoot,
  config,
  global,
  toolTarget,
  logger,
}: KiroSandboxLocation & {
  config: PermissionsConfig;
  logger?: Logger;
}): Promise<ToolFile | null> {
  const authored = config.kiro?.sandbox;
  if (authored === undefined || Object.keys(authored).length === 0) return null;
  const paths = sandboxPaths({ global, toolTarget });
  const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
  // Read without initializing so a dry run or `--check` stays side-effect-free.
  const existing = parseSandbox({
    fileContent: (await readFileContentOrNull(filePath)) ?? "{}",
    filePath,
  });
  const merged = { ...existing, ...authored };
  if (typeof merged.enabled !== "boolean") {
    // Kiro requires the key: it ignores a project file without it, and a user
    // file without it makes the sandbox configuration unavailable.
    logger?.warn(
      `Kiro permissions: skipping 'kiro.sandbox' because neither it nor ${filePath} sets "enabled", which Kiro requires. Add "enabled": true to turn the sandbox on.`,
    );
    return null;
  }
  const invalidKeys = invalidSandboxKeys(merged);
  if (invalidKeys.length > 0) {
    logger?.warn(
      `Kiro permissions: ${filePath} holds a value Kiro does not accept (${invalidKeys.map((key) => `${quoteValueForWarning(key)}: ${quoteValueForWarning(merged[key])}`).join(", ")}), so Kiro does not use the file and the sandbox settings in it have no effect. Correct it there, or set the key in 'kiro.sandbox'.`,
    );
  }
  if (isDeepStrictEqual(merged, existing)) return null;
  warnOnLoosenedSandbox({ before: existing, after: merged, filePath, logger });
  return new KiroSandboxFile({
    outputRoot,
    ...paths,
    fileContent: JSON.stringify(merged, null, 2),
    global,
  });
}

/** The keys of a sandbox config whose value Kiro does not accept. */
function invalidSandboxKeys(sandbox: Record<string, unknown>): string[] {
  return Object.entries(sandbox)
    .filter(([key, value]) => !v.safeParse(KiroSandboxSchema, { [key]: value }).success)
    .map(([key]) => key);
}

function parseSandbox({
  fileContent,
  filePath,
}: {
  fileContent: string;
  filePath: string;
}): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(blankBom(fileContent.trim() === "" ? "{}" : fileContent));
  } catch (error) {
    throw new Error(`Failed to parse Kiro sandbox config at ${filePath}: ${formatError(error)}`, {
      cause: error,
    });
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Failed to parse Kiro sandbox config at ${filePath}: not a JSON object`);
  }
  return parsed;
}

/**
 * The `kiro.sandbox` override for the `sandbox.json` of the scope, or
 * `undefined` when there is none. A key whose value Kiro does not accept is
 * left out with a warning, since the override would refuse to load with it;
 * keys Rulesync does not know are kept.
 */
export async function readKiroSandboxForImport({
  outputRoot,
  global,
  toolTarget,
  logger,
}: KiroSandboxLocation & { logger?: Logger }): Promise<KiroSandbox | undefined> {
  const paths = sandboxPaths({ global, toolTarget });
  const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
  const fileContent = await readFileContentOrNull(filePath);
  if (fileContent === null) return undefined;
  let parsed: Record<string, unknown>;
  try {
    parsed = omitPrototypePollutionKeysDeep(parseSandbox({ fileContent, filePath })) as Record<
      string,
      unknown
    >;
  } catch (error) {
    logger?.warn(`${formatError(error)}. The sandbox settings were not imported.`);
    return undefined;
  }
  const invalidKeys = new Set(invalidSandboxKeys(parsed));
  const entries = Object.entries(parsed).filter(([key, value]) => {
    if (!invalidKeys.has(key)) return true;
    logger?.warn(
      `Kiro permissions: ${quoteValueForWarning(key)} in ${filePath} was not imported: ${quoteValueForWarning(value)} is not a value Kiro documents for it.`,
    );
    return false;
  });
  return entries.length === 0 ? undefined : (Object.fromEntries(entries) as KiroSandbox);
}
