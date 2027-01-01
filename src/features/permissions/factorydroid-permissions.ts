import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  FACTORYDROID_DIR,
  FACTORYDROID_SETTINGS_FILE_NAME,
} from "../../constants/factorydroid-paths.js";
import {
  FACTORYDROID_OVERRIDE_KEYS,
  FACTORYDROID_RULESYNC_MODEL_ID_PREFIX,
} from "../../constants/factorydroid-settings-keys.js";
import type { AiFileParams } from "../../types/ai-file.js";
import type { PermissionAction, PermissionsConfig } from "../../types/permissions.js";
import { formatError } from "../../utils/error.js";
import { readFactorydroidHooksFileSwitches } from "../../utils/factorydroid-hook-switches.js";
import { readFactorydroidSettingsWithLocalOverlay } from "../../utils/factorydroid-settings.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { withoutKeys } from "../../utils/object.js";
import { isPlainObject } from "../../utils/type-guards.js";
import { applyFactorydroidPermissions } from "../shared/shared-config-gateway.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import {
  collectShellCommandRules,
  partitionCommandRules,
  warnAboutUnwrittenCommandRules,
} from "./shell-command-categories.js";
import {
  ToolPermissions,
  type ToolPermissionsFromFileParams,
  type ToolPermissionsFromRulesyncPermissionsParams,
  type ToolPermissionsSettablePaths,
} from "./tool-permissions.js";

/**
 * Factory Droid's `settings.json` shape (only the keys this adapter manages are
 * modeled; all other keys are preserved verbatim on round-trip).
 *
 * @see https://docs.factory.com/droid-cli/settings
 */
type FactorydroidSettingsJson = {
  commandAllowlist?: string[];
  commandDenylist?: string[];
  commandBlocklist?: string[];
  [key: string]: unknown;
};

/**
 * Permissions adapter for Factory Droid.
 *
 * Factory Droid gates **shell command** execution through two arrays in
 * `.factory/settings.json` (project) / `~/.factory/settings.json` (global):
 * - `commandAllowlist` — commands that run without confirmation.
 * - `commandDenylist` — commands that always require confirmation (denylist
 *   wins when a command is in both).
 *
 * rulesync's canonical `permission.bash` patterns map directly: `allow` →
 * `commandAllowlist`, `deny` → `commandDenylist`. Factory Droid has no separate
 * "ask" list (any command not in the allowlist already prompts), so `ask` rules
 * write nothing — they only withhold the allow rules they cover, since the
 * stricter rule wins whatever its width. The all-tools `*` category contributes
 * its restricting rules too, because a rule written there covers shell commands
 * as well. They withhold the allow rules they cover the way a `bash` `ask`
 * does, because a pattern written under `*` need not name a command at all: a
 * `deny` there is written to `commandDenylist` too, for the case where it *is*
 * one, but an entry naming no command enforces nothing by itself.
 * The allow/deny lists only model shell commands, so categories other
 * than `bash` and `*` cannot be represented and are skipped (with a warning
 * when they carry `deny` rules, to surface the gap).
 *
 * Factory Droid also has a stronger `commandBlocklist` tier — commands that can
 * never run, not even under full autonomy — plus other security controls
 * (`networkPolicy`, `sandbox`, `mcpPolicy`, `enableDroidShield`, autonomy
 * settings) that do not fit the canonical `allow | ask | deny` per-command
 * model. These are authored and round-tripped through the `factorydroid`
 * override namespace (see `FactorydroidPermissionsOverrideSchema`): on **import**
 * they are lifted from `settings.json` into the override, and on **export** they
 * are merged back in — so `commandBlocklist`'s never-runs guarantee is preserved
 * faithfully rather than being collapsed onto an approvable `deny`.
 */
export class FactorydroidPermissions extends ToolPermissions {
  constructor(params: AiFileParams) {
    super({
      ...params,
      fileContent: params.fileContent ?? "{}",
    });
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolPermissionsSettablePaths {
    // Project: `.factory/settings.json`; global: `~/.factory/settings.json`
    // (the home directory is resolved by the processor through outputRoot).
    return {
      relativeDirPath: FACTORYDROID_DIR,
      relativeFilePath: FACTORYDROID_SETTINGS_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolPermissionsFromFileParams): Promise<FactorydroidPermissions> {
    const paths = FactorydroidPermissions.getSettablePaths({ global });
    // Droid applies `settings.local.json` on top of `settings.json` at this
    // scope, so importing without it would read permissions Droid does not
    // actually enforce. Generation still writes `settings.json` alone.
    const fileContent =
      (await readFactorydroidSettingsWithLocalOverlay({
        outputRoot,
        relativeDirPath: paths.relativeDirPath,
        baseFileName: paths.relativeFilePath,
        logger,
      })) ?? "{}";
    return new FactorydroidPermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
    });
  }

  static async fromRulesyncPermissions({
    outputRoot = process.cwd(),
    rulesyncPermissions,
    logger,
    global = false,
  }: ToolPermissionsFromRulesyncPermissionsParams): Promise<FactorydroidPermissions> {
    const paths = FactorydroidPermissions.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? JSON.stringify({}, null, 2);

    let settings: FactorydroidSettingsJson;
    try {
      settings = JSON.parse(blankBom(existingContent));
    } catch (error) {
      throw new Error(
        `Failed to parse existing Factory Droid settings at ${filePath}: ${formatError(error)}`,
        { cause: error },
      );
    }

    const config = rulesyncPermissions.getJson();
    const { allow, deny } = convertRulesyncToFactorydroidPermissions({ config, logger });

    // rulesync owns the commandAllowlist/commandDenylist surface; every other
    // key in settings.json (hooks, autonomy, etc.) is preserved verbatim.
    // The `factorydroid` override authors Factory-specific security keys
    // (commandBlocklist, networkPolicy, sandbox, ...); overlay them here (the
    // override wins), before setting the managed allow/deny lists below.
    const override = withoutModelsFeatureKeys({
      override: config.factorydroid ?? {},
      settings,
      relativeFilePath: join(paths.relativeDirPath, paths.relativeFilePath),
      logger,
    });
    const merged = applyFactorydroidPermissions({ settings, override, allow, deny });
    await warnOnConflictingHooksFile({
      outputRoot,
      hooksDisabled: override.hooksDisabled,
      relativeFilePath: join(paths.relativeDirPath, paths.relativeFilePath),
      logger,
    });

    return new FactorydroidPermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: JSON.stringify(merged, null, 2),
      validate: true,
    });
  }

  toRulesyncPermissions(): RulesyncPermissions {
    let settings: FactorydroidSettingsJson;
    try {
      settings = JSON.parse(blankBom(this.getFileContent()));
      if (!isPlainObject(settings)) throw new Error("Expected a JSON object");
    } catch (error) {
      throw new Error(
        `Failed to parse Factory Droid permissions content in ${join(this.getRelativeDirPath(), this.getRelativeFilePath())}: ${formatError(error)}`,
        { cause: error },
      );
    }

    const config = convertFactorydroidToRulesyncPermissions({
      allow: Array.isArray(settings.commandAllowlist) ? settings.commandAllowlist : [],
      deny: Array.isArray(settings.commandDenylist) ? settings.commandDenylist : [],
    });

    // Route Factory Droid's security controls into the `factorydroid` override.
    // `commandBlocklist` (the hard-block tier) now round-trips faithfully here
    // rather than collapsing onto an approvable canonical `deny`.
    const factorydroidOverride: Record<string, unknown> = {};
    for (const key of FACTORYDROID_OVERRIDE_KEYS) {
      const value = key === "hooksDisabled" ? readHooksDisabled(settings) : settings[key];
      if (value !== undefined) factorydroidOverride[key] = value;
    }

    const result: Record<string, unknown> = { ...config };
    if (Object.keys(factorydroidOverride).length > 0) {
      result.factorydroid = factorydroidOverride;
    }

    return this.toRulesyncPermissionsDefault({
      fileContent: JSON.stringify(result, null, 2),
    });
  }
}

/**
 * `hooksDisabled` inside the `hooks` key or, when that does not set it, at the
 * top level, where Droid read it before and an earlier Rulesync wrote it.
 */
function readHooksDisabled(settings: FactorydroidSettingsJson): unknown {
  const nested = isPlainObject(settings.hooks) ? settings.hooks.hooksDisabled : undefined;
  return nested ?? settings.hooksDisabled;
}

/**
 * The loose override without a `customModels` or `model` that the models
 * feature writes in this file, as its entry IDs show. Models are written
 * first, so laying the override over them would undo them on every run.
 */
function withoutModelsFeatureKeys({
  override,
  settings,
  relativeFilePath,
  logger,
}: {
  override: Record<string, unknown>;
  settings: FactorydroidSettingsJson;
  relativeFilePath: string;
  logger?: Logger;
}): Record<string, unknown> {
  const hasRulesyncId = (id: unknown): boolean =>
    typeof id === "string" && id.startsWith(FACTORYDROID_RULESYNC_MODEL_ID_PREFIX);
  const skipped = [
    ...(Array.isArray(settings.customModels) &&
    settings.customModels.some((entry) => isPlainObject(entry) && hasRulesyncId(entry.id))
      ? ["customModels"]
      : []),
    ...(hasRulesyncId(settings.model) ? ["model"] : []),
  ].filter(
    (key) => override[key] !== undefined && !isDeepStrictEqual(override[key], settings[key]),
  );
  if (skipped.length === 0) return override;
  logger?.warn(
    `Factory Droid permissions: not writing ${skipped.map((key) => `\`factorydroid.${key}\``).join(" and ")} to ${relativeFilePath}, because the models feature writes ${skipped.length === 1 ? "that setting" : "those settings"} there. Declare models and the default in .rulesync/models.jsonc instead.`,
  );
  return withoutKeys(override, skipped);
}

/**
 * Warn when the scope's hooks file sets `hooksDisabled` to the opposite of the
 * authored value: Droid reads `hooks.json` before `settings.json`.
 * @see https://docs.factory.com/harness/hooks
 */
async function warnOnConflictingHooksFile({
  outputRoot,
  hooksDisabled,
  relativeFilePath,
  logger,
}: {
  outputRoot: string;
  hooksDisabled: unknown;
  relativeFilePath: string;
  logger?: Logger;
}): Promise<void> {
  if (typeof hooksDisabled !== "boolean") return;
  const hooksFile = await readFactorydroidHooksFileSwitches({ outputRoot });
  const inHooksFile = hooksFile?.switches.hooksDisabled;
  if (hooksFile === undefined || inHooksFile === undefined || inHooksFile === hooksDisabled) return;
  logger?.warn(
    `Factory Droid permissions: "hooksDisabled" is ${hooksDisabled} in ${relativeFilePath}, but ${hooksFile.relativePath} sets it to ${inHooksFile}, and Droid reads that file first, so its hooks ${inHooksFile ? "stay off" : "still run"}. Set the same value in both files (\`factorydroid.hooksDisabled\` in .rulesync/hooks.jsonc writes the one in ${hooksFile.relativePath}).`,
  );
}

/**
 * Convert rulesync permissions config to Factory Droid allow/deny command lists.
 * The `bash` category maps, and so do the restricting rules of the all-tools
 * `*` category — a `deny` written there covers shell commands too, and skipping
 * it would auto-approve a command the file blocks. Other categories are dropped
 * (with a warning when they carry `deny` rules).
 */
function convertRulesyncToFactorydroidPermissions({
  config,
  logger,
}: {
  config: PermissionsConfig;
  logger?: Logger;
}): { allow: string[]; deny: string[] } {
  const { rules, foreignRestrictingCategories, ignoredAllToolsAllowPatterns } =
    collectShellCommandRules(config.permission);
  // Factory Droid's denylist is an ordinary command list that adds to nothing
  // it ships with, so an all-tools `*` deny can be written there verbatim,
  // where the deny-beats-allow order enforces it for whatever commands it does
  // name. It withholds the allow rules it covers all the same: a pattern under
  // `*` such as `secrets/**` names no command, so the entry alone would leave
  // the very access the author denied auto-approved by the allowlist.
  const {
    allow,
    deny,
    shadowedAllowPatterns,
    unenforcedAllToolsDenyPatterns,
    unenforcedAllToolsAskPatterns,
    intersectionBudgetExhausted,
  } = partitionCommandRules({
    rules,
    writesAllToolsDeny: true,
  });
  warnAboutUnwrittenCommandRules({
    toolLabel: "Factory Droid",
    surfaceLabel: "commandAllowlist/commandDenylist",
    foreignRestrictingCategories,
    shadowedAllowPatterns,
    unenforcedAllToolsDenyPatterns,
    unenforcedAllToolsAskPatterns,
    ignoredAllToolsAllowPatterns,
    intersectionBudgetExhausted,
    logger,
  });

  return { allow, deny };
}

/**
 * Convert Factory Droid allow/deny command lists back to rulesync config under
 * the `bash` category.
 *
 * `commandBlocklist` (the hard-block tier) is no longer collapsed here — it has
 * no canonical equivalent and now round-trips through the `factorydroid`
 * override so the never-runs guarantee is preserved instead of being weakened to
 * an approvable `deny`.
 */
function convertFactorydroidToRulesyncPermissions({
  allow,
  deny,
}: {
  allow: string[];
  deny: string[];
}): PermissionsConfig {
  const bash: Record<string, PermissionAction> = {};

  for (const pattern of allow) {
    bash[pattern] = "allow";
  }
  // Denylist wins when a command appears in both lists.
  for (const pattern of deny) {
    bash[pattern] = "deny";
  }

  const permission: Record<string, Record<string, PermissionAction>> = Object.keys(bash).length > 0
    ? { bash }
    : {};

  return { permission };
}
