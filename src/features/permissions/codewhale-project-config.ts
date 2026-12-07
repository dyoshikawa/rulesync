import { join } from "node:path";

import { CODEWHALE_CONFIG_FILE_NAME, CODEWHALE_DIR } from "../../constants/codewhale-paths.js";
import type { ValidationResult } from "../../types/ai-file.js";
import type { PermissionsConfig } from "../../types/permissions.js";
import { ToolFile } from "../../types/tool-file.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { isRecord } from "../../utils/type-guards.js";
import {
  applySharedConfigPatch,
  parseSharedConfig,
  sharedConfigFileKey,
} from "../shared/shared-config-gateway.js";
import { collectShellCommandRules } from "./shell-command-categories.js";

/**
 * The top-level key of the per-project `.codewhale/config.toml` overlay that
 * hides Codewhale's shell tools. The overlay only tightens: `false` disables
 * shell for the session, while `true` is ignored with a warning.
 * @see https://github.com/Hmbown/Codewhale/blob/fead51eeea0fb6038ea3e30923751b1a1c765b25/docs/CONFIGURATION.md#per-project-overlay-485
 * @see https://github.com/Hmbown/Codewhale/blob/fead51eeea0fb6038ea3e30923751b1a1c765b25/crates/tui/src/lib.rs
 */
const CODEWHALE_ALLOW_SHELL_KEY = "allow_shell";

/**
 * The `[auto_review]` table of the user `~/.codewhale/config.toml`: the
 * tool-call review policy (`reviewer_model`, `environment`,
 * `review_all_shell`, `[[auto_review.allow]]` / `[[auto_review.block]]`
 * rules, ...). Codewhale reads it from the user and managed config only; a
 * project-scope `[auto_review]` table is ignored with a warning.
 * @see https://github.com/codewhale-hq/Codewhale/blob/main/docs/CONFIGURATION.md
 */
const CODEWHALE_AUTO_REVIEW_KEY = "auto_review";

/**
 * The top-level posture keys of a Codewhale `config.toml` that the
 * `codewhale.approval_policy` / `codewhale.sandbox_mode` overrides write, with
 * the closed vocabulary Codewhale's config loader accepts for each (compared
 * trimmed and case-insensitively, as Codewhale does). A value outside it makes
 * Codewhale refuse to load the user config, and `codewhale config set` rejects
 * it, so it is skipped with a warning instead of being written. In the
 * per-project overlay Codewhale applies a value only when it tightens the
 * user's current posture and ignores it with a startup warning otherwise.
 * @see https://github.com/codewhale-hq/Codewhale/blob/v0.10.4/crates/config/src/project_config.rs (`config_toml_choices`)
 * @see https://github.com/codewhale-hq/Codewhale/blob/v0.10.4/crates/runtime/src/config.rs (`Config::validate`)
 * @see https://github.com/codewhale-hq/Codewhale/blob/v0.10.4/docs/CONFIGURATION.md#per-project-overlay-485
 */
const CODEWHALE_POSTURE_KEYS = {
  approval_policy: new Set(["on-request", "untrusted", "never", "auto", "suggest", "accept-edits"]),
  sandbox_mode: new Set(["read-only", "workspace-write", "danger-full-access", "external-sandbox"]),
} as const;

type CodewhalePostureKey = keyof typeof CODEWHALE_POSTURE_KEYS;

const CODEWHALE_POSTURE_KEY_NAMES = Object.keys(
  CODEWHALE_POSTURE_KEYS,
) as readonly CodewhalePostureKey[];

export const CODEWHALE_PROJECT_CONFIG_PATHS = {
  relativeDirPath: CODEWHALE_DIR,
  relativeFilePath: CODEWHALE_CONFIG_FILE_NAME,
} as const;

/**
 * A Codewhale `config.toml` as written by the permissions feature: the project
 * overlay (`allow_shell`, `approval_policy`, `sandbox_mode`) or the user
 * config (`[auto_review]`, `approval_policy`, `sandbox_mode`).
 */
class CodewhaleConfigFile extends ToolFile {
  validate(): ValidationResult {
    return { success: true, error: null };
  }
}

/**
 * Whether the canonical config denies every shell command: a `deny` on the
 * catch-all `*` (or `**`) pattern of `bash` or of the all-tools `*` category.
 * Codewhale decides by action before specificity, so such a deny already
 * blocks every command in global scope too, whatever `allow` rules sit beside
 * it.
 */
export function deniesEveryShellCommand(permission: PermissionsConfig["permission"]): boolean {
  return collectShellCommandRules(permission).rules.some(
    ({ pattern, action }) => action === "deny" && isShellCatchAll(pattern),
  );
}

/** Whether a canonical shell pattern names every command. */
export function isShellCatchAll(pattern: string): boolean {
  const trimmed = pattern.trim();
  return trimmed === "*" || trimmed === "**";
}

function codewhaleConfigFilePath(outputRoot: string): string {
  return join(
    outputRoot,
    CODEWHALE_PROJECT_CONFIG_PATHS.relativeDirPath,
    CODEWHALE_PROJECT_CONFIG_PATHS.relativeFilePath,
  );
}

function parseProjectConfig({
  fileContent,
  filePath,
}: {
  fileContent: string;
  filePath: string;
}): Record<string, unknown> {
  return parseSharedConfig({ format: "toml", fileContent, filePath, invalidRootPolicy: "error" });
}

/**
 * The `codewhale.approval_policy` / `codewhale.sandbox_mode` overrides of the
 * canonical config that Codewhale recognizes, keyed by the `config.toml` key
 * they are written to. An unrecognized value is skipped with a warning.
 */
function authoredPostureKeys({
  config,
  logger,
}: {
  config: PermissionsConfig;
  logger?: Logger;
}): Partial<Record<CodewhalePostureKey, string>> {
  const result: Partial<Record<CodewhalePostureKey, string>> = {};
  for (const key of CODEWHALE_POSTURE_KEY_NAMES) {
    const value = config.codewhale?.[key];
    if (typeof value !== "string") continue;
    if (!CODEWHALE_POSTURE_KEYS[key].has(normalizePostureValue(value))) {
      logger?.warn(
        `Codewhale permissions: skipping codewhale.${key} = ${JSON.stringify(value)} because Codewhale does not accept it (expected one of: ${[...CODEWHALE_POSTURE_KEYS[key]].join(", ")}).`,
      );
      continue;
    }
    result[key] = value;
  }
  return result;
}

/** A posture value as Codewhale compares it: trimmed and lowercased. */
function normalizePostureValue(value: string): string {
  return value.trim().toLowerCase();
}

/** Whether a file value already means the same posture as `value`. */
function holdsPostureValue(current: unknown, value: string): boolean {
  return (
    typeof current === "string" && normalizePostureValue(current) === normalizePostureValue(value)
  );
}

/**
 * What import reads from the `.codewhale/config.toml` of one scope: whether
 * the project overlay disables shell (`allow_shell = false`), and the
 * tool-scoped overrides the file carries (`approval_policy`, `sandbox_mode`,
 * and in global scope the `[auto_review]` table).
 */
export type CodewhaleConfigImport = {
  shellDisabled: boolean;
  overrides: Record<string, unknown>;
};

/**
 * Read the `.codewhale/config.toml` under `outputRoot` for import: the project
 * overlay (`global: false`) or the user config (`global: true`). A missing
 * file reads as empty; a file that cannot be read as TOML is reported and
 * treated as empty too.
 */
export async function readCodewhaleConfigForImport({
  outputRoot,
  global,
  logger,
}: {
  outputRoot: string;
  global: boolean;
  logger?: Logger;
}): Promise<CodewhaleConfigImport> {
  const empty: CodewhaleConfigImport = { shellDisabled: false, overrides: {} };
  const filePath = codewhaleConfigFilePath(outputRoot);
  const fileContent = await readFileContentOrNull(filePath);
  if (fileContent === null) return empty;
  let document: Record<string, unknown>;
  try {
    document = parseProjectConfig({ fileContent, filePath });
  } catch (error) {
    logger?.warn(
      `Codewhale permissions: not reading ${filePath}, so the ${global ? "[auto_review], approval_policy and sandbox_mode" : "allow_shell, approval_policy and sandbox_mode"} settings there are not taken into account: ${formatError(error)}`,
    );
    return empty;
  }
  const overrides: Record<string, unknown> = {};
  for (const key of CODEWHALE_POSTURE_KEY_NAMES) {
    const value = document[key];
    if (typeof value === "string") overrides[key] = value;
  }
  if (global) {
    const autoReview = document[CODEWHALE_AUTO_REVIEW_KEY];
    if (isRecord(autoReview)) overrides[CODEWHALE_AUTO_REVIEW_KEY] = autoReview;
    return { shellDisabled: false, overrides };
  }
  return { shellDisabled: document[CODEWHALE_ALLOW_SHELL_KEY] === false, overrides };
}

/**
 * Whether an overlay disables shell (`allow_shell = false`), for the warning
 * about a value rulesync keeps. A file that cannot be read as TOML is reported
 * and treated as not disabling shell.
 */
function disablesShell({
  fileContent,
  filePath,
  logger,
}: {
  fileContent: string;
  filePath: string;
  logger?: Logger;
}): boolean {
  try {
    return parseProjectConfig({ fileContent, filePath })[CODEWHALE_ALLOW_SHELL_KEY] === false;
  } catch (error) {
    logger?.warn(
      `Codewhale permissions: not reading "allow_shell" from ${filePath}, so a shell deny set there is not taken into account: ${formatError(error)}`,
    );
    return false;
  }
}

/**
 * The project `.codewhale/config.toml` overlay carrying `allow_shell = false`
 * when the canonical config denies every shell command, and the
 * `codewhale.approval_policy` / `codewhale.sandbox_mode` overrides when they
 * are set, or `null` when the file needs no change.
 *
 * Only those keys are written; every other overlay key (`model`,
 * `max_subagents`, ...) is kept, a key that already holds the value is left
 * alone, and an existing file that is not valid TOML is an error only when
 * there is something to write. An existing `allow_shell = false` is never
 * removed: the overlay cannot widen access, and a hand-written value cannot be
 * told apart from one rulesync wrote, so it is reported instead. Likewise,
 * removing a posture override leaves the key in place.
 */
export async function createCodewhaleProjectConfigFile({
  outputRoot = process.cwd(),
  config,
  logger,
}: {
  outputRoot?: string;
  config: PermissionsConfig;
  logger?: Logger;
}): Promise<CodewhaleConfigFile | null> {
  const filePath = codewhaleConfigFilePath(outputRoot);
  // Read without initializing so a dry run or `--check` stays side-effect-free.
  const existingContent = await readFileContentOrNull(filePath);
  const shellDenied = deniesEveryShellCommand(config.permission);
  const posture = authoredPostureKeys({ config, logger });
  if (
    posture.sandbox_mode !== undefined &&
    normalizePostureValue(posture.sandbox_mode) === "external-sandbox"
  ) {
    logger?.warn(
      `Codewhale permissions: codewhale.sandbox_mode = "external-sandbox" in the project overlay takes effect only when the user config already sets it, since Codewhale never treats it as tightening; otherwise Codewhale ignores it with a startup warning.`,
    );
  }

  if (
    !shellDenied &&
    existingContent !== null &&
    disablesShell({ fileContent: existingContent, filePath, logger })
  ) {
    logger?.warn(
      `Codewhale permissions: keeping "allow_shell = false" in ${filePath}; rulesync does not remove it. Delete it by hand to re-enable shell tools in this project, or add bash: { "*": "deny" } to the rulesync permissions to match it.`,
    );
  }
  if (!shellDenied && Object.keys(posture).length === 0) return null;

  const existing = parseProjectConfig({ fileContent: existingContent ?? "", filePath });
  const patch: Record<string, unknown> = {};
  if (shellDenied && existing[CODEWHALE_ALLOW_SHELL_KEY] !== false) {
    patch[CODEWHALE_ALLOW_SHELL_KEY] = false;
  }
  for (const [key, value] of Object.entries(posture)) {
    if (!holdsPostureValue(existing[key], value)) patch[key] = value;
  }
  if (Object.keys(patch).length === 0) return null;

  return new CodewhaleConfigFile({
    outputRoot,
    ...CODEWHALE_PROJECT_CONFIG_PATHS,
    fileContent: applySharedConfigPatch({
      fileKey: sharedConfigFileKey(CODEWHALE_PROJECT_CONFIG_PATHS),
      feature: "permissions",
      existingContent: existingContent ?? "",
      patch,
      filePath,
      logger,
    }),
  });
}

/**
 * The `codewhale.auto_review` override of the canonical config, or `undefined`
 * when it is not set.
 */
function authoredAutoReview(config: PermissionsConfig): Record<string, unknown> | undefined {
  const autoReview = config.codewhale?.auto_review;
  return isRecord(autoReview) ? autoReview : undefined;
}

/**
 * Warn that a `codewhale.auto_review` override is not written in project scope:
 * Codewhale ignores a project `[auto_review]` table, so a checked-in
 * repository cannot relax the review of its own tool calls.
 */
export function warnAboutProjectAutoReview({
  config,
  logger,
}: {
  config: PermissionsConfig;
  logger?: Logger;
}): void {
  if (authoredAutoReview(config) === undefined) return;
  logger?.warn(
    `Codewhale permissions: skipping codewhale.auto_review in project mode because Codewhale reads [auto_review] only from the user ~/.codewhale/config.toml (a project-scope table is ignored). Run generate with --global to write it.`,
  );
}

/**
 * The user `~/.codewhale/config.toml` with its `[auto_review]` table replaced
 * by the `codewhale.auto_review` override and its top-level `approval_policy`
 * / `sandbox_mode` set from the overrides of the same name, or `null` when
 * none of them is set or the file already holds every posture value. Every other table (`[hooks]`, `model`, `projects`, ...)
 * is kept, and a file that is not valid TOML is an error. Removing an override
 * leaves its key in place.
 */
export async function createCodewhaleUserConfigFile({
  outputRoot = process.cwd(),
  config,
  logger,
}: {
  outputRoot?: string;
  config: PermissionsConfig;
  logger?: Logger;
}): Promise<CodewhaleConfigFile | null> {
  let autoReview = authoredAutoReview(config);
  const posture = authoredPostureKeys({ config, logger });
  if (autoReview === undefined && Object.keys(posture).length === 0) return null;
  const filePath = codewhaleConfigFilePath(outputRoot);
  // Read without initializing so a dry run or `--check` stays side-effect-free.
  const existingContent = (await readFileContentOrNull(filePath)) ?? "";
  const existing = parseProjectConfig({ fileContent: existingContent, filePath });

  // Codewhale refuses to load a config whose `[auto_review]` table has
  // `disabled = true` beside `approval_policy = "auto"`, so neither override
  // may produce that combination together with what the file already holds.
  const effectiveAutoReview = autoReview ?? existing[CODEWHALE_AUTO_REVIEW_KEY];
  if (
    posture.approval_policy !== undefined &&
    holdsPostureValue(posture.approval_policy, "auto") &&
    isRecord(effectiveAutoReview) &&
    effectiveAutoReview.disabled === true
  ) {
    logger?.warn(
      `Codewhale permissions: skipping codewhale.approval_policy = "auto" because [auto_review] ${autoReview !== undefined ? "in codewhale.auto_review" : `in ${filePath}`} has disabled = true, and Codewhale refuses to load that combination.`,
    );
    delete posture.approval_policy;
  }
  const effectivePolicy = posture.approval_policy ?? existing.approval_policy;
  if (autoReview?.disabled === true && holdsPostureValue(effectivePolicy, "auto")) {
    logger?.warn(
      `Codewhale permissions: skipping codewhale.auto_review because it sets disabled = true while ${filePath} keeps approval_policy = "auto", and Codewhale refuses to load that combination. Set codewhale.approval_policy to another value (or change it in the file) to write it.`,
    );
    autoReview = undefined;
  }
  const patch: Record<string, unknown> = {
    ...Object.fromEntries(
      Object.entries(posture).filter(([key, value]) => !holdsPostureValue(existing[key], value)),
    ),
    ...(autoReview !== undefined && { [CODEWHALE_AUTO_REVIEW_KEY]: autoReview }),
  };
  if (Object.keys(patch).length === 0) return null;
  return new CodewhaleConfigFile({
    outputRoot,
    ...CODEWHALE_PROJECT_CONFIG_PATHS,
    fileContent: applySharedConfigPatch({
      fileKey: sharedConfigFileKey(CODEWHALE_PROJECT_CONFIG_PATHS),
      feature: "permissions",
      existingContent,
      patch,
      filePath,
      logger,
    }),
  });
}
