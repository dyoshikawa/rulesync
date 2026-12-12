import { join } from "node:path";

import {
  TAKT_CONFIG_FILE_NAME,
  TAKT_DIR,
  TAKT_RUNTIME_CONFIG_FILE_NAME,
} from "../../constants/takt-paths.js";
import type { AiFileParams } from "../../types/ai-file.js";
import type { PermissionsConfig } from "../../types/permissions.js";
import { formatError } from "../../utils/error.js";
import { getHomeDirectory, readFileContentOrNull } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject } from "../../utils/type-guards.js";
import { getRunFeatures, getRunSharedEntries } from "../../utils/warned-once.js";
import { hasIgnorePatternForClaudeReadDenyPath } from "../ignore/claude-read-deny-pattern.js";
import {
  applySharedConfigPatch,
  buildReadDenyEntry,
  isReadDenyEntry,
  mergeSharedConfigDeep,
  parseSharedConfig,
  TAKT_CONFIG_SHARED_FILE_KEY,
} from "../shared/shared-config-gateway.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import { CATCH_ALL_PATTERN } from "./shell-command-categories.js";
import {
  ToolPermissions,
  type ToolPermissionsFromFileParams,
  type ToolPermissionsFromRulesyncPermissionsParams,
  type ToolPermissionsSettablePaths,
} from "./tool-permissions.js";

// Takt config keys (`.takt/config.yaml`).
// https://github.com/nrslib/takt/blob/main/docs/configuration.md
const TAKT_PROVIDER_KEY = "provider";
const TAKT_PROVIDER_PROFILES_KEY = "provider_profiles";
const TAKT_DEFAULT_PERMISSION_MODE_KEY = "default_permission_mode";
// Per-workflow-step mode map inside a provider profile (`<step>` →
// readonly/edit/full); routed through the `takt` override.
const TAKT_STEP_PERMISSION_OVERRIDES_KEY = "step_permission_overrides";
// Top-level, per-provider sandbox/network options table; routed through the
// `takt` override.
export const TAKT_PROVIDER_OPTIONS_KEY = "provider_options";

// Keys of Takt's runtime provider config (`runtime.yaml`, Takt 0.56.0+). Only
// read, never written: rulesync resolves the active provider from it and lifts
// each profile's flat `options` bag back out on import.
// https://github.com/nrslib/takt/blob/main/docs/configuration.md
const TAKT_RUNTIME_PROVIDER_KEY = "provider";
const TAKT_RUNTIME_DEFAULTS_KEY = "defaults";
const TAKT_RUNTIME_PROFILES_KEY = "profiles";
const TAKT_RUNTIME_TARGETS_KEY = "targets";
const TAKT_RUNTIME_AUTO_ROUTING_KEY = "auto_routing";
const TAKT_RUNTIME_PROFILE_KEY = "profile";
const TAKT_RUNTIME_OPTIONS_KEY = "options";
const TAKT_RUNTIME_ASSIGNMENTS_KEY = "assignments";
const TAKT_RUNTIME_LADDER_KEY = "ladder";
const TAKT_RUNTIME_EXTENDS_KEY = "extends";
const TAKT_RUNTIME_ROUTER_PROFILE_KEY = "router_profile";
const TAKT_RUNTIME_POOLS_KEY = "pools";
const TAKT_RUNTIME_CANDIDATES_KEY = "candidates";
const TAKT_RUNTIME_FALLBACK_PROFILE_KEY = "fallback_profile";
/** The one `targets` map that routes companion reviewers rather than agents. */
const TAKT_RUNTIME_COMPANIONS_TARGET_KEY = "companions";
// Top-level `companion:` policy of runtime.yaml. Companions are opt-in
// (`DEFAULT_COMPANION_ENABLED = false` upstream), and while they are off Takt
// ignores every companion-only assignment before deciding which mode it is in.
// https://github.com/nrslib/takt/blob/main/src/infra/config/runtime-provider/schema.ts
const TAKT_RUNTIME_COMPANION_KEY = "companion";
const TAKT_RUNTIME_ENABLED_KEY = "enabled";
const TAKT_DEFAULT_COMPANION_ENABLED = false;

// Takt's default-deny "workflow security policies": each admits one class of
// user-supplied code (an Arpeggio module, a runtime-prepare script, a
// workflow-declared command gate, a `system_inputs` `type: command` input, a
// sync-conflict tool) or re-enables git hooks
// and filters during Takt-managed commits. All are top-level keys of
// `config.yaml` in both scopes, and all are routed through the `takt` override
// because none maps onto a canonical permission category.
// https://github.com/nrslib/takt/blob/main/docs/configuration.md
// Each entry names the sub-keys Takt's own schema declares, or `null` for the
// two plain booleans. The sub-keys are checked rather than passed through:
// Takt's schemas are `.strict()`, so one misspelled flag makes it reject the
// whole config.yaml — a typo in `.rulesync/permissions.*` would take the user's
// Takt install down rather than leave one capability denied.
// https://github.com/nrslib/takt/blob/main/docs/configuration.md
const TAKT_SECURITY_POLICIES: Record<string, readonly string[] | null> = {
  workflow_arpeggio: ["custom_data_source_modules", "custom_merge_inline_js", "custom_merge_files"],
  workflow_runtime_prepare: ["custom_scripts"],
  workflow_command_gates: ["custom_scripts"],
  // Takt 0.74.0: admits `system_inputs` entries of `type: command`. Independent
  // of `workflow_command_gates.custom_scripts`.
  workflow_system_commands: ["custom_scripts"],
  // Takt 0.80.0: admits the `type: command` executors of global/project
  // machine-check definitions (`.takt/checks/`), including the ones the checks
  // feature writes for `machine_check: true`. Independent of
  // `workflow_command_gates.custom_scripts`.
  workflow_machine_checks: ["custom_scripts"],
  sync_conflict_resolver: ["auto_approve_tools"],
  allow_git_hooks: null,
  allow_git_filters: null,
};

const TAKT_SECURITY_POLICY_KEYS = Object.keys(TAKT_SECURITY_POLICIES);

// Takt's three coarse permission modes, ordered readonly < edit < full.
type TaktPermissionMode = "readonly" | "edit" | "full";

// Default provider when the config has no top-level `provider:` and no profiles.
// Takt 0.68.0 made the Claude Agent SDK (`claude-sdk`) the default and looks
// permission profiles up by the selected provider name without resolving the
// `claude` alias, so an omitted provider reads `provider_profiles.claude-sdk`.
const TAKT_DEFAULT_PROVIDER = "claude-sdk";

// The fallback rulesync wrote before Takt 0.68.0. A lone profile under this key
// with no `provider:` is what an earlier generate left behind, not a provider
// choice, so it is not promoted to the active provider.
const TAKT_LEGACY_DEFAULT_PROVIDER = "claude";

// Providers that receive `provider_options.claude.permissions.deny` (Takt
// 0.76.0+): `claude-sdk`, its `claude` alias, and `claude-headless`.
// `claude-terminal` does not receive the rules.
// https://github.com/nrslib/takt/blob/main/docs/configuration.md#claude-read-deny-rules
export const TAKT_CLAUDE_READ_DENY_PROVIDERS: readonly string[] = [
  "claude-sdk",
  "claude",
  "claude-headless",
];
export const TAKT_CLAUDE_PROVIDER_OPTIONS_KEY = "claude";
export const TAKT_CLAUDE_PERMISSIONS_KEY = "permissions";
export const TAKT_CLAUDE_PERMISSIONS_DENY_KEY = "deny";
const TAKT_TOOL_TARGET = "takt";
export const TAKT_CLAUDE_DENY_LIST_PATH = "provider_options.claude.permissions.deny";

/**
 * Permissions adapter for Takt (`.takt/config.yaml`).
 *
 * Takt has no per-pattern permission rules. Tool gating is a single coarse mode
 * per provider profile (`default_permission_mode`), ordered
 * `readonly` < `edit` < `full`:
 *   - `readonly` — the agent may only read.
 *   - `edit` — the agent may read and edit/write files.
 *   - `full` — the agent may also run shell commands.
 *
 * The mode lives under `provider_profiles.<provider>.default_permission_mode` in
 * `.takt/config.yaml` (project) / `~/.takt/config.yaml` (global), where
 * `<provider>` is the active provider named by the top-level `provider:` key.
 *
 * rulesync's permission model is per-category, per-pattern `allow`/`ask`/`deny`,
 * so the mapping is **lossy** (a single mode cannot express per-pattern rules):
 *   - Generate: derive a single mode with this precedence —
 *     1. any `deny` rule anywhere ⇒ `readonly` (conservative — keep the
 *        narrowest mode whenever the user expressed any restriction);
 *     2. else any `edit`/`write` category `allow` rule ⇒ `edit`;
 *     3. else any `bash` category `allow` rule ⇒ `full`;
 *     4. else ⇒ `readonly` (safe default).
 *   - Import: `full` ⇒ `bash: { "*": "allow" }`; `edit` ⇒
 *     `edit: { "*": "allow" }`; `readonly` (or unset/unknown) ⇒
 *     `bash: { "*": "deny" }`. These round-trip the generate mapping.
 *
 * Both project and global scope are supported. The shared config is merged in
 * place: `provider_profiles.<provider>.default_permission_mode` is set from the
 * derived mode; every other provider profile and all other top-level keys are
 * preserved. The file is never deleted.
 *
 * Two Takt-specific surfaces with no canonical category round-trip through the
 * `takt` override (see `TaktPermissionsOverrideSchema`):
 * `step_permission_overrides` (a per-step mode map inside the active provider
 * profile, layered on top of `default_permission_mode`) and `provider_options`
 * (a top-level per-provider sandbox/network table). Both are authored on
 * generate and re-extracted on import.
 *
 * Canonical `read` deny rules are also kept per path where the active provider
 * is Claude-family (Takt 0.76.0+): they are written as `Read(<pattern>)`
 * entries into `provider_options.claude.permissions.deny`, in addition to the
 * `readonly` mode they already derive. That list is shared with the ignore
 * feature; see `addClaudeReadDenyRules` for who owns which entries.
 *
 * Takt 0.56.0 moved provider configuration into a separate `runtime.yaml`
 * (`.takt/runtime.yaml`, `~/.takt/runtime.yaml`). Once its `provider:` section
 * carries an assignment ("runtime mode" — the state a freshly installed Takt is
 * in, since it generates an active global runtime.yaml on first launch), any
 * legacy provider setting left in `config.yaml` makes Takt stop before running
 * an agent with "Mixed provider configuration detected". rulesync only reads
 * that file, in two places:
 *   - the active provider is resolved from it first (the `provider_profiles`
 *     key that carries the permission mode is still keyed by provider name, and
 *     `provider_profiles` is not itself a legacy signal);
 *   - an authored `provider_options` is refused with a warning rather than
 *     written while runtime mode is active, and its runtime-side counterpart
 *     (`provider.profiles.*.options`) is lifted back out on import.
 * Installs with no runtime.yaml, or an inactive one, keep the legacy behavior
 * unchanged.
 */
export class TaktPermissions extends ToolPermissions {
  /**
   * The sibling `runtime.yaml` as read from the same scope, or `""` when the
   * install has none. Import needs it — `toRulesyncPermissions()` is
   * synchronous, so the file is read alongside config.yaml in `fromFile()`.
   */
  private readonly runtimeFileContent: string;

  constructor({ runtimeFileContent, ...params }: AiFileParams & { runtimeFileContent?: string }) {
    super({
      ...params,
      fileContent: params.fileContent ?? "",
    });
    this.runtimeFileContent = runtimeFileContent ?? "";
  }

  static getSettablePaths(_options?: { global?: boolean }): ToolPermissionsSettablePaths {
    // Project: `.takt/config.yaml`; global: `~/.takt/config.yaml` (the home
    // directory is resolved by the processor through outputRoot).
    return {
      relativeDirPath: TAKT_DIR,
      relativeFilePath: TAKT_CONFIG_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolPermissionsFromFileParams): Promise<TaktPermissions> {
    const paths = TaktPermissions.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? "";
    // Same scope only: import reads the tree it was pointed at, so it must not
    // reach into the home directory for a file the source tree does not have.
    const runtimeFileContent =
      (await readFileContentOrNull(
        join(outputRoot, paths.relativeDirPath, TAKT_RUNTIME_CONFIG_FILE_NAME),
      )) ?? "";
    return new TaktPermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      runtimeFileContent,
      validate,
      global,
    });
  }

  static async fromRulesyncPermissions({
    outputRoot = process.cwd(),
    rulesyncPermissions,
    global = false,
    logger,
  }: ToolPermissionsFromRulesyncPermissionsParams): Promise<TaktPermissions> {
    const paths = TaktPermissions.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    // Read without initializing so a dry-run/check does not create the user's
    // config.yaml as a side effect (mirrors the Goose/Grok adapters).
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const config = parseSharedConfig({
      format: "yaml",
      fileContent: existingContent,
      filePath,
      invalidRootPolicy: "error",
    });

    const runtime = await readTaktRuntimeConfig({ outputRoot, logger });
    const globalLayer = await readGlobalTaktLayer({ global, projectFilePath: filePath, logger });

    const rulesyncJson = rulesyncPermissions.getJson();
    const provider = resolveActiveProvider({
      config,
      runtime: runtime.active ? runtime.config : undefined,
      inheritedProvider: globalLayer.provider,
    });
    const mode = deriveTaktPermissionMode(rulesyncJson);
    const override = isPlainObject(rulesyncJson.takt) ? rulesyncJson.takt : undefined;

    // `step_permission_overrides` lives inside the active provider profile,
    // alongside the derived coarse `default_permission_mode`; Takt layers the
    // per-step mode on top of the default, so the two coexist without conflict.
    const stepOverrides = isPlainObject(override?.[TAKT_STEP_PERMISSION_OVERRIDES_KEY])
      ? override[TAKT_STEP_PERMISSION_OVERRIDES_KEY]
      : undefined;
    // `provider_options` is a top-level table keyed by provider name, each
    // holding an options object orthogonal to the permission mode.
    const authoredProviderOptions = isPlainObject(override?.[TAKT_PROVIDER_OPTIONS_KEY])
      ? override[TAKT_PROVIDER_OPTIONS_KEY]
      : undefined;
    // Under runtime mode `provider_options` in config.yaml is a legacy provider
    // signal: Takt stops before running any agent with "Mixed provider
    // configuration detected". Writing it would take the user's Takt install
    // down, so it is refused rather than emitted — the option belongs in
    // runtime.yaml, which rulesync does not write (a profile is provider- and
    // scope-specific, and upstream replaces a same-named profile wholesale
    // rather than merging it, so there is no safe key for rulesync to own).
    const runtimeModeRefusesProviderOptions =
      authoredProviderOptions !== undefined && runtime.active;
    if (runtimeModeRefusesProviderOptions) {
      logger?.warn(
        `Takt permissions: not writing "${TAKT_PROVIDER_OPTIONS_KEY}" to ${filePath} because ` +
          `${runtime.filePaths.join(" + ")} puts Takt in runtime provider mode (Takt 0.56.0+), ` +
          `where any legacy provider setting in config.yaml makes Takt fail with "Mixed provider ` +
          `configuration detected". Move those options to ` +
          `\`provider.profiles.<profile>.options\` in runtime.yaml, and remove them from the ` +
          `\`takt\` block of the rulesync source. A "${TAKT_PROVIDER_OPTIONS_KEY}" already in ` +
          `${filePath} is left untouched — rulesync does not own that key.`,
      );
    }
    const trustedProviderOptions = runtimeModeRefusesProviderOptions
      ? undefined
      : dropUntrustedProviderOptions({
          providerOptions: authoredProviderOptions,
          global,
          filePath,
          logger,
        });
    const overrideProviderOptions = addClaudeReadDenyRules({
      providerOptions: trustedProviderOptions,
      readDenyRules: collectReadDenyRules(rulesyncJson),
      existingProviderOptions: config[TAKT_PROVIDER_OPTIONS_KEY],
      globalProviderOptions: globalLayer.providerOptions,
      globalFilePath: globalLayer.filePath,
      provider,
      runtimeActive: runtime.active,
      runtimeFilePaths: runtime.filePaths,
      filePath,
      logger,
    });

    const authoredPolicies = pickSecurityPolicies(override, {
      filePath,
      logger,
      source: "the `takt` override block",
    });
    const patch: Record<string, unknown> = {
      [TAKT_PROVIDER_PROFILES_KEY]: {
        [provider]: {
          [TAKT_DEFAULT_PERMISSION_MODE_KEY]: mode,
          ...(stepOverrides !== undefined && {
            [TAKT_STEP_PERMISSION_OVERRIDES_KEY]: stepOverrides,
          }),
        },
      },
      ...(overrideProviderOptions.kind === "delete"
        ? { [TAKT_PROVIDER_OPTIONS_KEY]: undefined }
        : overrideProviderOptions.value !== undefined && {
            [TAKT_PROVIDER_OPTIONS_KEY]: overrideProviderOptions.value,
          }),
      // Every policy key is present in the patch — an authored value, or
      // `undefined` for one the source no longer states. The gateway replaces
      // these keys wholesale and an `undefined` drops out of the written
      // document, so revoking a capability in `.rulesync/permissions.*` revokes
      // it in config.yaml instead of leaving the old `true` behind.
      ...Object.fromEntries(TAKT_SECURITY_POLICY_KEYS.map((key) => [key, authoredPolicies[key]])),
    };

    // These keys are owned, so one the source does not state is removed even if
    // rulesync never wrote it. The checks adapter announces the same kind of
    // removal, and without this a user who adds a policy by hand — after Takt
    // refused to run something — watches it disappear on the next generate with
    // no idea why.
    // Sub-key granularity: a table is replaced wholesale, so a flag the user set
    // by hand beside the authored one goes too and is worth naming on its own.
    const existingPolicies = pickSecurityPolicies(config);
    const removedPolicies = TAKT_SECURITY_POLICY_KEYS.flatMap((key) => {
      const existing = existingPolicies[key];
      if (existing === undefined) {
        return [];
      }
      const authored = authoredPolicies[key];
      if (authored === undefined) {
        return [key];
      }
      if (!isPlainObject(existing) || !isPlainObject(authored)) {
        return [];
      }
      return Object.keys(existing)
        .filter((subKey) => authored[subKey] === undefined)
        .map((subKey) => `${key}.${subKey}`);
    });
    if (removedPolicies.length > 0) {
      logger?.warn(
        `Takt permissions: removing ${removedPolicies.map((key) => `"${key}"`).join(", ")} from ` +
          `${filePath} because the \`takt\` block of the rulesync source does not state them. ` +
          `That is the revocation if you removed them there; if you added them to config.yaml by ` +
          `hand, author them in the rulesync source instead — these keys are rewritten on every ` +
          `generate.`,
      );
    }

    return new TaktPermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey: TAKT_CONFIG_SHARED_FILE_KEY,
        feature: "permissions",
        existingContent,
        patch,
        filePath,
      }),
      validate: true,
      global,
    });
  }

  toRulesyncPermissions(): RulesyncPermissions {
    const config = parseSharedConfig({
      format: "yaml",
      fileContent: this.getFileContent(),
      filePath: join(this.getRelativeDirPath(), this.getRelativeFilePath()),
      invalidRootPolicy: "error",
    });

    const runtimeFilePath = join(this.getRelativeDirPath(), TAKT_RUNTIME_CONFIG_FILE_NAME);
    const runtime = parseSharedConfig({
      format: "yaml",
      fileContent: this.runtimeFileContent,
      filePath: runtimeFilePath,
    });
    const runtimeActive = isRuntimeModeActive(runtime);

    const provider = resolveActiveProvider({
      config,
      runtime: runtimeActive ? runtime : undefined,
    });
    const profiles = isPlainObject(config[TAKT_PROVIDER_PROFILES_KEY])
      ? config[TAKT_PROVIDER_PROFILES_KEY]
      : {};
    const profile = isPlainObject(profiles[provider]) ? profiles[provider] : {};
    const mode = profile[TAKT_DEFAULT_PERMISSION_MODE_KEY];

    const rulesyncConfig: PermissionsConfig = taktModeToRulesyncConfig(mode);

    // Route Takt's step-permission map and provider-options table into the
    // `takt` override — neither has a canonical category. The step map is lifted
    // from the active provider profile; `provider_options` round-trips whole.
    const stepOverrides = isPlainObject(profile[TAKT_STEP_PERMISSION_OVERRIDES_KEY])
      ? profile[TAKT_STEP_PERMISSION_OVERRIDES_KEY]
      : undefined;
    // Provider options can sit on either side of the 0.56.0 split: the legacy
    // `provider_options` table in config.yaml, and — under runtime mode — the
    // per-profile `options` bags in runtime.yaml, re-keyed by each profile's
    // provider. Both are lifted so nothing is lost on import; the runtime side
    // wins on a collision, since a config.yaml still carrying the legacy key in
    // runtime mode is precisely the state Takt refuses to run.
    const legacyProviderOptions = isPlainObject(config[TAKT_PROVIDER_OPTIONS_KEY])
      ? config[TAKT_PROVIDER_OPTIONS_KEY]
      : {};
    const runtimeProviderOptions = runtimeActive ? collectRuntimeProviderOptions(runtime) : {};
    // When the ignore feature is imported in the same run, it takes the
    // `Read(...)` entries of the Claude deny list it can express as
    // `.rulesync/.aiignore` patterns, so those are left out here rather than
    // imported twice. Everything else — and every entry when ignore is not part
    // of the import — stays in the `takt` block, so generate writes it again.
    const mergedProviderOptions = mergeSharedConfigDeep({
      base: legacyProviderOptions,
      patch: runtimeProviderOptions,
    });
    const ignoreImported =
      !this.global && (getRunFeatures(TAKT_TOOL_TARGET)?.includes("ignore") ?? false);
    const providerOptions = ignoreImported
      ? withoutIgnoreImportedReadDenies(mergedProviderOptions)
      : mergedProviderOptions;
    const taktOverride: Record<string, unknown> = {};
    if (stepOverrides && Object.keys(stepOverrides).length > 0) {
      taktOverride[TAKT_STEP_PERMISSION_OVERRIDES_KEY] = stepOverrides;
    }
    if (providerOptions && Object.keys(providerOptions).length > 0) {
      taktOverride[TAKT_PROVIDER_OPTIONS_KEY] = providerOptions;
    }
    Object.assign(taktOverride, pickSecurityPolicies(config));

    const result: Record<string, unknown> = { ...rulesyncConfig };
    if (Object.keys(taktOverride).length > 0) {
      result.takt = taktOverride;
    }

    return this.toRulesyncPermissionsDefault({
      fileContent: JSON.stringify(result, null, 2),
    });
  }
}

/**
 * What decides whether `provider_options.claude.permissions.deny` in a Takt
 * `config.yaml` reaches anything: the provider the project actually runs (with
 * the same runtime.yaml / global-config resolution the permissions adapter
 * uses) and whether runtime provider mode refuses `provider_options` in
 * config.yaml. Shared with the ignore adapter, which writes the same list.
 */
export async function resolveTaktClaudeDenyContext({
  outputRoot,
  config,
  filePath,
  global,
  logger,
}: {
  outputRoot: string;
  config: Record<string, unknown>;
  filePath: string;
  global: boolean;
  logger?: Logger | undefined;
}): Promise<{
  provider: string;
  claudeFamily: boolean;
  runtimeActive: boolean;
  runtimeFilePaths: string[];
  /** The deny list of the global `~/.takt/config.yaml` a project list replaces. */
  globalDeny: string[];
  globalFilePath: string | undefined;
}> {
  const runtime = await readTaktRuntimeConfig({ outputRoot, logger });
  const globalLayer = await readGlobalTaktLayer({ global, projectFilePath: filePath, logger });
  const provider = resolveActiveProvider({
    config,
    runtime: runtime.active ? runtime.config : undefined,
    inheritedProvider: globalLayer.provider,
  });
  return {
    provider,
    claudeFamily: TAKT_CLAUDE_READ_DENY_PROVIDERS.includes(provider),
    runtimeActive: runtime.active,
    runtimeFilePaths: runtime.filePaths,
    globalDeny: isPlainObject(globalLayer.providerOptions)
      ? (readClaudeDenyList(globalLayer.providerOptions[TAKT_CLAUDE_PROVIDER_OPTIONS_KEY]) ?? [])
      : [],
    globalFilePath: globalLayer.filePath,
  };
}

/**
 * Resolve the active Takt provider.
 *
 * Under runtime mode (Takt 0.56.0+) the real provider assignment lives in
 * `runtime.yaml`, and `config.yaml:provider` cannot coexist with it, so the
 * runtime document is consulted first: the provider of the profile named by
 * `provider.defaults.profile`. Everything else falls through to the legacy
 * chain — the top-level `provider:` value, else the sole key in
 * `provider_profiles` (unless that key is the pre-0.68.0 `claude` fallback),
 * else the `claude-sdk` default (Takt 0.68.0+).
 */
function resolveActiveProvider({
  config,
  runtime,
  inheritedProvider,
}: {
  config: Record<string, unknown>;
  runtime?: Record<string, unknown> | undefined;
  /**
   * The top-level `provider:` of the global `~/.takt/config.yaml`, for a
   * project config that names none: Takt resolves `provider` local → global →
   * default, so it is the provider the project actually runs.
   */
  inheritedProvider?: string | undefined;
}): string {
  const fromRuntime = runtime === undefined ? undefined : resolveRuntimeProvider(runtime);
  if (fromRuntime !== undefined) {
    return fromRuntime;
  }
  const local = readProviderName(config);
  if (local !== undefined) {
    return local;
  }
  if (inheritedProvider !== undefined) {
    return inheritedProvider;
  }
  const profiles = config[TAKT_PROVIDER_PROFILES_KEY];
  if (isPlainObject(profiles)) {
    const keys = Object.keys(profiles);
    if (keys.length === 1 && keys[0] !== TAKT_LEGACY_DEFAULT_PROVIDER) {
      return keys[0]!;
    }
  }
  return TAKT_DEFAULT_PROVIDER;
}

/**
 * The top-level `provider:` of a Takt `config.yaml`, when it names one: either
 * the plain name or the block form `provider: { type: <name>, ... }` Takt also
 * accepts (`ConfigProviderReference`).
 */
function readProviderName(config: Record<string, unknown>): string | undefined {
  const raw = config[TAKT_PROVIDER_KEY];
  const provider = isPlainObject(raw) ? raw.type : raw;
  return typeof provider === "string" && provider.trim() !== "" ? provider : undefined;
}

/**
 * What a project-scope generate inherits from the global `~/.takt/config.yaml`:
 * its provider and its `provider_options`. Nothing at global scope, where that
 * file is the one being generated.
 */
async function readGlobalTaktLayer({
  global,
  projectFilePath,
  logger,
}: {
  global: boolean;
  projectFilePath: string;
  logger?: Logger | undefined;
}): Promise<{
  provider: string | undefined;
  providerOptions: unknown;
  filePath: string | undefined;
}> {
  const globalConfig = global ? undefined : await readGlobalTaktConfig({ projectFilePath, logger });
  if (globalConfig === undefined) {
    return { provider: undefined, providerOptions: undefined, filePath: undefined };
  }
  return {
    provider: readProviderName(globalConfig.config),
    providerOptions: globalConfig.config[TAKT_PROVIDER_OPTIONS_KEY],
    filePath: globalConfig.filePath,
  };
}

/**
 * The global `~/.takt/config.yaml`, read for a project-scope generate: its
 * top-level `provider:` is inherited by a project config that names none, and
 * its `provider_options.claude.permissions.deny` is the list a project list
 * would replace. An unresolvable home directory or a missing or unparsable file
 * all mean "nothing inherited".
 */
async function readGlobalTaktConfig({
  projectFilePath,
  logger,
}: {
  projectFilePath: string;
  logger?: Logger | undefined;
}): Promise<{ filePath: string; config: Record<string, unknown> } | undefined> {
  let globalPath: string;
  try {
    globalPath = join(getHomeDirectory(), TAKT_DIR, TAKT_CONFIG_FILE_NAME);
  } catch {
    // `getHomeDirectory()` throws when it cannot be resolved (and in tests
    // unless mocked), which just means "no global config.yaml here".
    return undefined;
  }
  if (globalPath === projectFilePath) {
    return undefined;
  }
  try {
    const content = await readFileContentOrNull(globalPath);
    if (content === null) {
      return undefined;
    }
    return {
      filePath: globalPath,
      config: parseSharedConfig({
        format: "yaml",
        fileContent: content,
        filePath: globalPath,
        invalidRootPolicy: "error",
      }),
    };
  } catch (error) {
    logger?.warn(
      `Takt permissions: could not read the provider from ${globalPath} (${formatError(error)}); falling back to the project config alone.`,
    );
    return undefined;
  }
}

/** A plain object carrying at least one entry (Takt's "assignment" test). */
function hasEntries(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value) && Object.keys(value).length > 0;
}

function runtimeProfiles(runtime: Record<string, unknown>): Record<string, unknown> {
  const provider = runtime[TAKT_RUNTIME_PROVIDER_KEY];
  if (!isPlainObject(provider)) {
    return {};
  }
  const profiles = provider[TAKT_RUNTIME_PROFILES_KEY];
  return isPlainObject(profiles) ? profiles : {};
}

/** A `targets` map (`personas`, `tags`, …) with at least one non-empty entry. */
function hasTargetContent(targets: unknown): boolean {
  return isPlainObject(targets) && Object.values(targets).some(hasEntries);
}

/** The profile names an assignment points at: `profile` plus every `ladder` rung. */
function assignmentProfileNames(assignment: unknown): string[] {
  if (!isPlainObject(assignment)) {
    return [];
  }
  const names: string[] = [];
  const profile = assignment[TAKT_RUNTIME_PROFILE_KEY];
  if (typeof profile === "string") {
    names.push(profile);
  }
  const ladder = assignment[TAKT_RUNTIME_LADDER_KEY];
  if (Array.isArray(ladder)) {
    names.push(...ladder.filter((rung): rung is string => typeof rung === "string"));
  }
  return names;
}

/** The assignments under a `targets` map, split by whether they route companions. */
function targetAssignments(targets: unknown, { companions }: { companions: boolean }): unknown[] {
  if (!isPlainObject(targets)) {
    return [];
  }
  return Object.entries(targets)
    .filter(([name]) => (name === TAKT_RUNTIME_COMPANIONS_TARGET_KEY) === companions)
    .flatMap(([, targetMap]) => (isPlainObject(targetMap) ? Object.values(targetMap) : []));
}

/**
 * Record the profiles a `defaults` + `targets` pair (the top-level provider
 * section or one named assignment set) reaches, keeping companion roots apart
 * from the roots agents use.
 */
function addAssignmentSetRoots({
  set,
  companionRoots,
  agentRoots,
}: {
  set: Record<string, unknown>;
  companionRoots: Set<string>;
  agentRoots: Set<string>;
}): void {
  for (const name of assignmentProfileNames(set[TAKT_RUNTIME_DEFAULTS_KEY])) {
    agentRoots.add(name);
  }
  const targets = set[TAKT_RUNTIME_TARGETS_KEY];
  for (const assignment of targetAssignments(targets, { companions: false })) {
    for (const name of assignmentProfileNames(assignment)) {
      agentRoots.add(name);
    }
  }
  for (const assignment of targetAssignments(targets, { companions: true })) {
    for (const name of assignmentProfileNames(assignment)) {
      companionRoots.add(name);
    }
  }
}

/** The profiles `auto_routing` reaches: the router plus every pool candidate/fallback. */
function addAutoRoutingRoots(autoRouting: unknown, roots: Set<string>): void {
  if (!isPlainObject(autoRouting)) {
    return;
  }
  const routerProfile = autoRouting[TAKT_RUNTIME_ROUTER_PROFILE_KEY];
  if (typeof routerProfile === "string") {
    roots.add(routerProfile);
  }
  const pools = autoRouting[TAKT_RUNTIME_POOLS_KEY];
  if (!isPlainObject(pools)) {
    return;
  }
  for (const pool of Object.values(pools)) {
    if (!isPlainObject(pool)) {
      continue;
    }
    const candidates = pool[TAKT_RUNTIME_CANDIDATES_KEY];
    for (const candidate of Array.isArray(candidates) ? candidates : []) {
      for (const name of assignmentProfileNames(candidate)) {
        roots.add(name);
      }
    }
    const fallback = pool[TAKT_RUNTIME_FALLBACK_PROFILE_KEY];
    if (typeof fallback === "string") {
      roots.add(fallback);
    }
  }
}

/** Every profile reachable from `roots` by following `extends`. */
function profileClosure(
  profiles: Record<string, unknown>,
  roots: ReadonlySet<string>,
): Set<string> {
  const closure = new Set<string>();
  const visit = (name: string): void => {
    if (closure.has(name)) {
      return;
    }
    closure.add(name);
    const profile = profiles[name];
    const parent = isPlainObject(profile) ? profile[TAKT_RUNTIME_EXTENDS_KEY] : undefined;
    if (typeof parent === "string") {
      visit(parent);
    }
  };
  for (const root of roots) {
    visit(root);
  }
  return closure;
}

/** The `targets` map minus its `companions` entry (`undefined` when not a map). */
function withoutCompanionTargets(targets: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(targets)) {
    return undefined;
  }
  const { [TAKT_RUNTIME_COMPANIONS_TARGET_KEY]: _companions, ...remaining } = targets;
  return remaining;
}

/**
 * The named assignment sets with their companion targets removed; a set left
 * with neither `defaults` nor a non-empty `targets` map is dropped, and
 * `undefined` means none survived.
 */
function withoutCompanionAssignments(assignments: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(assignments)) {
    return undefined;
  }
  const remaining: Record<string, unknown> = {};
  for (const [name, set] of Object.entries(assignments)) {
    if (!isPlainObject(set)) {
      continue;
    }
    const defaults = set[TAKT_RUNTIME_DEFAULTS_KEY];
    const targets = withoutCompanionTargets(set[TAKT_RUNTIME_TARGETS_KEY]);
    const keepTargets = hasTargetContent(targets);
    if (defaults === undefined && !keepTargets) {
      continue;
    }
    remaining[name] = {
      ...(defaults === undefined ? {} : { [TAKT_RUNTIME_DEFAULTS_KEY]: defaults }),
      ...(keepTargets ? { [TAKT_RUNTIME_TARGETS_KEY]: targets } : {}),
    };
  }
  return Object.keys(remaining).length > 0 ? remaining : undefined;
}

/** Whether the section (or any of its named assignment sets) routes companions at all. */
function hasCompanionTargets(section: Record<string, unknown>): boolean {
  const routesCompanions = (set: unknown): boolean => {
    const targets = isPlainObject(set) ? set[TAKT_RUNTIME_TARGETS_KEY] : undefined;
    return isPlainObject(targets) && targets[TAKT_RUNTIME_COMPANIONS_TARGET_KEY] !== undefined;
  };
  const assignments = section[TAKT_RUNTIME_ASSIGNMENTS_KEY];
  return (
    routesCompanions(section) ||
    (isPlainObject(assignments) && Object.values(assignments).some(routesCompanions))
  );
}

/**
 * The `provider:` section as Takt itself evaluates it, mirroring upstream's
 * `getEffectiveProviderSection`: unless `companion.enabled` is `true`
 * (companions are opt-in), the `targets.companions` maps — top-level and inside
 * every named assignment set — are dropped, along with each profile that only a
 * companion target reaches through `extends`. A profile an agent assignment
 * (`defaults`, the other `targets` maps, `auto_routing`) also reaches is kept.
 * https://github.com/nrslib/takt/blob/main/src/infra/config/runtime-provider/schema.ts
 */
function effectiveRuntimeProviderSection(
  runtime: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const section = runtime[TAKT_RUNTIME_PROVIDER_KEY];
  if (!isPlainObject(section)) {
    return undefined;
  }
  const companion = runtime[TAKT_RUNTIME_COMPANION_KEY];
  const companionEnabled =
    (isPlainObject(companion) ? companion[TAKT_RUNTIME_ENABLED_KEY] : undefined) ??
    TAKT_DEFAULT_COMPANION_ENABLED;
  if (companionEnabled === true || !hasCompanionTargets(section)) {
    return section;
  }

  const profiles = runtimeProfiles(runtime);
  const companionRoots = new Set<string>();
  const agentRoots = new Set<string>();
  addAssignmentSetRoots({ set: section, companionRoots, agentRoots });
  const assignments = section[TAKT_RUNTIME_ASSIGNMENTS_KEY];
  for (const set of isPlainObject(assignments) ? Object.values(assignments) : []) {
    if (isPlainObject(set)) {
      addAssignmentSetRoots({ set, companionRoots, agentRoots });
    }
  }
  addAutoRoutingRoots(section[TAKT_RUNTIME_AUTO_ROUTING_KEY], agentRoots);
  const companionClosure = profileClosure(profiles, companionRoots);
  const agentClosure = profileClosure(profiles, agentRoots);

  const effective: Record<string, unknown> = {
    ...section,
    [TAKT_RUNTIME_PROFILES_KEY]: Object.fromEntries(
      Object.entries(profiles).filter(
        ([name]) => !companionClosure.has(name) || agentClosure.has(name),
      ),
    ),
  };
  for (const [key, value] of [
    [TAKT_RUNTIME_TARGETS_KEY, withoutCompanionTargets(section[TAKT_RUNTIME_TARGETS_KEY])],
    [TAKT_RUNTIME_ASSIGNMENTS_KEY, withoutCompanionAssignments(assignments)],
  ] as const) {
    if (value === undefined) {
      delete effective[key];
    } else {
      effective[key] = value;
    }
  }
  return effective;
}

/**
 * Whether a parsed `runtime.yaml` puts Takt into runtime mode, mirroring
 * upstream's mode detection: the effective `provider:` section (see
 * `effectiveRuntimeProviderSection` — companion-only routing does not count
 * while companions are disabled) must carry an actual assignment — a non-empty
 * `defaults`, `profiles` or `auto_routing`, a `targets` map with at least one
 * non-empty nested map, or a named assignment set with a non-empty `defaults`
 * or such a `targets` map. The file existing is not enough, and empty nested
 * maps (`defaults: {}`, `targets: { personas: {} }`) must not flip the mode.
 * https://github.com/nrslib/takt/blob/main/src/infra/config/runtime-provider/mode.ts
 */
function isRuntimeModeActive(runtime: Record<string, unknown>): boolean {
  const section = effectiveRuntimeProviderSection(runtime);
  if (section === undefined) {
    return false;
  }
  const assignments = section[TAKT_RUNTIME_ASSIGNMENTS_KEY];
  const hasAssignments =
    isPlainObject(assignments) &&
    Object.values(assignments).some(
      (set) =>
        isPlainObject(set) &&
        (hasEntries(set[TAKT_RUNTIME_DEFAULTS_KEY]) ||
          hasTargetContent(set[TAKT_RUNTIME_TARGETS_KEY])),
    );
  return (
    hasEntries(section[TAKT_RUNTIME_DEFAULTS_KEY]) ||
    hasEntries(section[TAKT_RUNTIME_PROFILES_KEY]) ||
    hasEntries(section[TAKT_RUNTIME_AUTO_ROUTING_KEY]) ||
    hasTargetContent(section[TAKT_RUNTIME_TARGETS_KEY]) ||
    hasAssignments
  );
}

/** The provider named by the runtime profile Takt would use by default. */
function resolveRuntimeProvider(runtime: Record<string, unknown>): string | undefined {
  const provider = runtime[TAKT_RUNTIME_PROVIDER_KEY];
  const profiles = runtimeProfiles(runtime);
  const providerOf = (profileName: string | undefined): string | undefined => {
    if (profileName === undefined) {
      return undefined;
    }
    const profile = profiles[profileName];
    if (!isPlainObject(profile)) {
      return undefined;
    }
    const value = profile[TAKT_RUNTIME_PROVIDER_KEY];
    return typeof value === "string" && value.trim() !== "" ? value : undefined;
  };

  if (!isPlainObject(provider)) {
    return undefined;
  }
  const defaults = provider[TAKT_RUNTIME_DEFAULTS_KEY];
  if (!isPlainObject(defaults) || typeof defaults[TAKT_RUNTIME_PROFILE_KEY] !== "string") {
    // Upstream names no provider without `defaults.profile` — a lone profile is
    // not promoted to the default, and `defaults.pool`/ladder forms resolve at
    // run time. Falling through keeps the legacy chain (and ultimately Takt's
    // own `claude-sdk` default) rather than inventing a resolution Takt lacks.
    return undefined;
  }
  return providerOf(defaults[TAKT_RUNTIME_PROFILE_KEY]);
}

/**
 * Lift the runtime profiles' flat `options` bags back into the per-provider
 * shape the `takt` override uses. Each profile's options belong to that
 * profile's own provider; when several profiles name the same provider they are
 * merged in document order, so a later profile wins on a colliding option key.
 * Profiles Takt itself ignores (companion-only ones while companions are
 * disabled) are skipped, as they never reach an agent.
 */
function collectRuntimeProviderOptions(runtime: Record<string, unknown>): Record<string, unknown> {
  const collected: Record<string, unknown> = {};
  const profiles = effectiveRuntimeProviderSection(runtime)?.[TAKT_RUNTIME_PROFILES_KEY];
  for (const profile of Object.values(isPlainObject(profiles) ? profiles : {})) {
    if (!isPlainObject(profile)) {
      continue;
    }
    const providerName = profile[TAKT_RUNTIME_PROVIDER_KEY];
    const options = profile[TAKT_RUNTIME_OPTIONS_KEY];
    if (typeof providerName !== "string" || providerName.trim() === "" || !hasEntries(options)) {
      continue;
    }
    const existing = collected[providerName];
    collected[providerName] = { ...(isPlainObject(existing) ? existing : {}), ...options };
  }
  return collected;
}

/**
 * Read one `runtime.yaml`. A file that cannot be parsed reports `unparsable`
 * rather than a document: Takt refuses to start on a broken runtime.yaml, and
 * treating it as legacy would be the one outcome that writes the
 * mixed-configuration key into the user's config.yaml.
 */
async function readTaktRuntimeFile({
  filePath,
  logger,
}: {
  filePath: string;
  logger?: Logger | undefined;
}): Promise<{ config: Record<string, unknown>; unparsable: boolean } | undefined> {
  const fileContent = await readFileContentOrNull(filePath);
  if (fileContent === null) {
    return undefined;
  }
  try {
    return {
      config: parseSharedConfig({ format: "yaml", fileContent, filePath }),
      unparsable: false,
    };
  } catch (error) {
    logger?.warn(
      `Takt permissions: could not parse ${filePath} (${formatError(error)}); assuming Takt's ` +
        `runtime provider mode is active so no legacy provider setting is written to config.yaml.`,
    );
    return { config: {}, unparsable: true };
  }
}

/** A map-valued key of a `provider:` section, or `undefined` when it is not a map. */
function runtimeSectionMap(
  section: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  return isPlainObject(section[key]) ? section[key] : undefined;
}

/**
 * Collapse the project and global `runtime.yaml` into the single document Takt
 * itself resolves against, matching upstream's loader: `profiles` and
 * `assignments` are unions with the project definition of a same-named entry
 * replacing the global one, while `defaults`, `targets` and `auto_routing` are
 * taken from the project file whole whenever it states them at all (`??`, so a
 * project `targets: {}` masks the global one rather than merging with it). The
 * top-level `companion.enabled` — which decides whether companion routing
 * counts for mode detection — is carried as upstream carries it: unset when
 * neither file states it, otherwise on only when neither file turns it off.
 * https://github.com/nrslib/takt/blob/main/src/infra/config/runtime-provider/loader.ts
 *
 * Merging before mode detection matters in both directions: a project file
 * active only through `targets:` still resolves its provider from the global
 * file's `defaults`/`profiles`, and a project section that masks the global one
 * leaves the merged document inactive even though the global file alone was not.
 */
function mergeTaktRuntimeConfigs({
  project,
  global: globalConfig,
}: {
  project: Record<string, unknown> | undefined;
  global: Record<string, unknown> | undefined;
}): Record<string, unknown> {
  const sectionOf = (config: Record<string, unknown> | undefined): Record<string, unknown> => {
    const provider = config?.[TAKT_RUNTIME_PROVIDER_KEY];
    return isPlainObject(provider) ? provider : {};
  };
  const projectSection = sectionOf(project);
  const globalSection = sectionOf(globalConfig);
  const replaced = (key: string): unknown => projectSection[key] ?? globalSection[key];

  const provider: Record<string, unknown> = {};
  for (const key of [TAKT_RUNTIME_PROFILES_KEY, TAKT_RUNTIME_ASSIGNMENTS_KEY]) {
    const globalMap = runtimeSectionMap(globalSection, key);
    const projectMap = runtimeSectionMap(projectSection, key);
    if (globalMap !== undefined || projectMap !== undefined) {
      provider[key] = { ...globalMap, ...projectMap };
    }
  }
  for (const key of [
    TAKT_RUNTIME_DEFAULTS_KEY,
    TAKT_RUNTIME_TARGETS_KEY,
    TAKT_RUNTIME_AUTO_ROUTING_KEY,
  ]) {
    const value = replaced(key);
    if (value !== undefined) {
      provider[key] = value;
    }
  }

  const enabledOf = (config: Record<string, unknown> | undefined): unknown => {
    const companion = config?.[TAKT_RUNTIME_COMPANION_KEY];
    return isPlainObject(companion) ? companion[TAKT_RUNTIME_ENABLED_KEY] : undefined;
  };
  const globalEnabled = enabledOf(globalConfig);
  const projectEnabled = enabledOf(project);
  const companion =
    globalEnabled === undefined && projectEnabled === undefined
      ? undefined
      : { [TAKT_RUNTIME_ENABLED_KEY]: globalEnabled !== false && projectEnabled !== false };
  return {
    [TAKT_RUNTIME_PROVIDER_KEY]: provider,
    ...(companion === undefined ? {} : { [TAKT_RUNTIME_COMPANION_KEY]: companion }),
  };
}

/**
 * The runtime provider configuration in force for a generate run: the project
 * and global `runtime.yaml` merged the way Takt merges them, plus whether the
 * result puts Takt in runtime mode.
 *
 * Both scopes are read whichever scope is being generated: Takt collects legacy
 * signals from the project and global `config.yaml` alike, so a global
 * `runtime.yaml` — the one Takt generates on first launch — makes a legacy key
 * in the project config.yaml a hard failure just the same.
 */
async function readTaktRuntimeConfig({
  outputRoot,
  logger,
}: {
  outputRoot: string;
  logger?: Logger | undefined;
}): Promise<{ filePaths: string[]; config: Record<string, unknown>; active: boolean }> {
  const projectPath = join(outputRoot, TAKT_DIR, TAKT_RUNTIME_CONFIG_FILE_NAME);
  let globalPath: string | undefined;
  try {
    // In global scope `outputRoot` already is the home directory, hence the
    // dedupe. `getHomeDirectory()` throws when it cannot be resolved (and in
    // tests unless mocked), which just means "no global runtime.yaml here".
    const resolved = join(getHomeDirectory(), TAKT_DIR, TAKT_RUNTIME_CONFIG_FILE_NAME);
    globalPath = resolved === projectPath ? undefined : resolved;
  } catch {
    // Ignored on purpose: an unresolvable home directory is not a generate error.
  }

  const [project, globalFile] = await Promise.all([
    readTaktRuntimeFile({ filePath: projectPath, logger }),
    globalPath === undefined
      ? Promise.resolve(undefined)
      : readTaktRuntimeFile({ filePath: globalPath, logger }),
  ]);

  const filePaths = [
    ...(project === undefined ? [] : [projectPath]),
    ...(globalFile === undefined || globalPath === undefined ? [] : [globalPath]),
  ];
  const config = mergeTaktRuntimeConfigs({
    project: project?.config,
    global: globalFile?.config,
  });
  const unparsable = project?.unparsable === true || globalFile?.unparsable === true;
  return { filePaths, config, active: unparsable || isRuntimeModeActive(config) };
}

/**
 * Collapse a rulesync permissions config into Takt's single coarse mode.
 *
 * Precedence: any `deny` or `ask` ⇒ `readonly`; else an `edit`/`write` `allow`
 * ⇒ `edit`; else a `bash` `allow` ⇒ `full`; else the safe default `readonly`.
 *
 * An `ask` restricts like a `deny` here: Takt's coarse modes have no prompting
 * tier, so a mode derived from the allows beside it (`full` for `{"git *":
 * "allow", "git push *": "ask"}`) would auto-approve what the ask should prompt
 * for — the canonical order is `deny > ask > allow`.
 */
function deriveTaktPermissionMode(config: PermissionsConfig): TaktPermissionMode {
  let hasEditAllow = false;
  let hasBashAllow = false;

  for (const [category, rules] of Object.entries(config.permission)) {
    for (const action of Object.values(rules)) {
      if (action === "deny" || action === "ask") {
        return "readonly";
      }
      if (action === "allow") {
        if (category === "edit" || category === "write") {
          hasEditAllow = true;
        } else if (category === "bash") {
          hasBashAllow = true;
        }
      }
    }
  }

  if (hasEditAllow) {
    return "edit";
  }
  if (hasBashAllow) {
    return "full";
  }
  return "readonly";
}

/**
 * Map a Takt permission mode back into a rulesync permissions config. This
 * round-trips the generate mapping; unset/unknown modes fall back to the safe
 * `readonly` projection (`bash: { "*": "deny" }`).
 */
function taktModeToRulesyncConfig(mode: unknown): PermissionsConfig {
  switch (mode) {
    case "full":
      return { permission: { bash: { [CATCH_ALL_PATTERN]: "allow" } } };
    case "edit":
      return { permission: { edit: { [CATCH_ALL_PATTERN]: "allow" } } };
    default:
      // `readonly` and any unset/unknown mode.
      return { permission: { bash: { [CATCH_ALL_PATTERN]: "deny" } } };
  }
}

/**
 * The canonical `read` deny rules as Claude Code `Read(...)` entries, in the
 * form the Claude Code permissions and ignore adapters write them: the pattern
 * verbatim, and a bare `Read` for the catch-all.
 */
function collectReadDenyRules(config: PermissionsConfig): string[] {
  const rules = config.permission.read ?? {};
  return Object.entries(rules)
    .filter(([, action]) => action === "deny")
    .map(([pattern]) => (pattern === CATCH_ALL_PATTERN ? "Read" : buildReadDenyEntry(pattern)));
}

/**
 * Reconcile `provider_options.claude.permissions.deny` (Takt 0.76.0+), which
 * Takt passes to `claude-sdk` / `claude-headless` as Claude Code
 * `permissions.deny` rules, with the canonical `read` deny rules, the authored
 * `takt.provider_options.claude.permissions.deny` list and the entries the
 * ignore feature owns.
 *
 * Without the ignore feature taking part for this file in this run (another
 * feature set, or global scope, where it never writes), this is the handling
 * from before ignore support: canonical `read` deny rules are added to the
 * list in force (the authored one, else config.yaml's) and nothing is removed.
 *
 * When ignore takes part, ownership mirrors `applyPermissions` /
 * `applyIgnoreReadDenies` for `.claude/settings.json`: non-`Read` entries are
 * replaced by an authored list and kept otherwise, and the `Read(...)` entries
 * are exactly the ones rulesync emits plus the ignore ones, so a rule dropped
 * from either source is dropped. A missing project list is created for
 * canonical `read` deny rules or an authored list (the ignore entries then
 * ride along), never for the ignore entries alone: the ignore adapter declines
 * that case, and this step warns for it when it does not create the list. A
 * list left empty is removed (with the tables it leaves empty) rather than
 * written as `[]`, which would mask a global list.
 *
 * At project scope the written list replaces a global `~/.takt/config.yaml`
 * deny list for this project (Takt replaces deny lists per layer). Its rules
 * usually hold personal paths, so they are not copied into the (committed)
 * project file; a warning names them instead.
 *
 * Skipped when the active provider is not Claude-family (no other provider
 * reads the list) and, with a warning, in runtime mode, where `provider_options`
 * in config.yaml stops Takt with "Mixed provider configuration detected".
 * https://github.com/nrslib/takt/blob/main/docs/configuration.md#claude-read-deny-rules
 */
function addClaudeReadDenyRules({
  providerOptions,
  readDenyRules,
  existingProviderOptions,
  globalProviderOptions,
  globalFilePath,
  provider,
  runtimeActive,
  runtimeFilePaths,
  filePath,
  logger,
}: {
  providerOptions: Record<string, unknown> | undefined;
  readDenyRules: string[];
  existingProviderOptions: unknown;
  globalProviderOptions?: unknown;
  globalFilePath?: string | undefined;
  provider: string;
  runtimeActive: boolean;
  runtimeFilePaths: string[];
  filePath: string;
  logger?: Logger | undefined;
}): ProviderOptionsPatch {
  const unchanged: ProviderOptionsPatch = { kind: "set", value: providerOptions };
  if (!TAKT_CLAUDE_READ_DENY_PROVIDERS.includes(provider)) {
    return unchanged;
  }
  const authoredDeny = readClaudeDenyList(providerOptions?.[TAKT_CLAUDE_PROVIDER_OPTIONS_KEY]);
  const globalDeny = denyListOfProviderOptions(globalProviderOptions) ?? [];
  const ignoreRun = readTaktIgnoreRun(filePath);
  if (ignoreRun === undefined) {
    // The ignore feature does not take part for this file (another feature
    // set, or global scope where it never writes): behave exactly as before
    // ignore support — add-only, in the same order.
    return {
      kind: "set",
      value: addClaudeReadDenyRulesWithoutIgnore({
        providerOptions,
        authoredDeny,
        readDenyRules,
        existingProviderOptions,
        globalDeny,
        globalFilePath,
        runtimeActive,
        runtimeFilePaths,
        filePath,
        logger,
      }),
    };
  }

  return addClaudeReadDenyRulesWithIgnore({
    providerOptions,
    authoredDeny,
    readDenyRules,
    ignoreRun,
    existingProviderOptions,
    globalDeny,
    globalFilePath,
    runtimeActive,
    runtimeFilePaths,
    filePath,
    logger,
  });
}

/** {@link addClaudeReadDenyRules} when the ignore feature takes part for the file. */
function addClaudeReadDenyRulesWithIgnore({
  providerOptions,
  authoredDeny,
  readDenyRules,
  ignoreRun,
  existingProviderOptions,
  globalDeny,
  globalFilePath,
  runtimeActive,
  runtimeFilePaths,
  filePath,
  logger,
}: {
  providerOptions: Record<string, unknown> | undefined;
  authoredDeny: string[] | undefined;
  readDenyRules: string[];
  ignoreRun: { entries: readonly string[]; declined: boolean };
  existingProviderOptions: unknown;
  globalDeny: string[];
  globalFilePath: string | undefined;
  runtimeActive: boolean;
  runtimeFilePaths: string[];
  filePath: string;
  logger?: Logger | undefined;
}): ProviderOptionsPatch {
  const unchanged: ProviderOptionsPatch = { kind: "set", value: providerOptions };
  const createsListAnyway = authoredDeny !== undefined || readDenyRules.length > 0;
  if (ignoreRun.declined && !createsListAnyway) {
    // Ignore left the creation of a missing list to this step, which has no
    // rules of its own to create it for: the ignore entries alone never
    // create a list that would hide the global one.
    warnTaktIgnoreDeclined({
      readDenies: ignoreRun.entries,
      globalDeny,
      globalFilePath,
      filePath,
      logger,
    });
  }
  const ignoreEntries = ignoreRun.declined && !createsListAnyway ? [] : ignoreRun.entries;
  const existingList = denyListOfProviderOptions(existingProviderOptions);
  if (!createsListAnyway && existingList === undefined) {
    return unchanged;
  }
  if (runtimeActive) {
    warnReadDeniesSkippedInRuntimeMode({ readDenyRules, runtimeFilePaths, filePath, logger });
    return unchanged;
  }

  // Ignore takes part: the `Read(...)` entries are exactly what the two
  // sources state, so a rule dropped from either source is dropped here.
  const emitted = new Set([...(authoredDeny ?? []), ...readDenyRules, ...ignoreEntries]);
  const base =
    authoredDeny ??
    (existingList ?? []).filter((rule) => !isReadDenyEntry(rule) || emitted.has(rule));
  const deny = [...new Set([...base, ...ignoreEntries, ...readDenyRules])];
  if (existingList === undefined && deny.length === 0) {
    return unchanged;
  }
  warnShadowedGlobalDeny({ deny, globalDeny, globalFilePath, filePath, logger });

  const baseOptions = isPlainObject(existingProviderOptions) ? existingProviderOptions : {};
  const desired = withClaudeDenyList({
    providerOptions: mergeSharedConfigDeep({ base: baseOptions, patch: providerOptions ?? {} }),
    deny,
  });
  return desired === undefined
    ? { kind: "delete" }
    : { kind: "set", value: toReplacementPatch({ base: baseOptions, desired }) };
}

/**
 * The read-deny handling without the ignore feature, unchanged from before
 * ignore support (#3935): canonical `read` deny rules are added to the list in
 * force — the authored one, else config.yaml's — and nothing is removed.
 */
function addClaudeReadDenyRulesWithoutIgnore({
  providerOptions,
  authoredDeny,
  readDenyRules,
  existingProviderOptions,
  globalDeny,
  globalFilePath,
  runtimeActive,
  runtimeFilePaths,
  filePath,
  logger,
}: {
  providerOptions: Record<string, unknown> | undefined;
  authoredDeny: string[] | undefined;
  readDenyRules: string[];
  existingProviderOptions: unknown;
  globalDeny: string[];
  globalFilePath: string | undefined;
  runtimeActive: boolean;
  runtimeFilePaths: string[];
  filePath: string;
  logger?: Logger | undefined;
}): Record<string, unknown> | undefined {
  if (readDenyRules.length === 0) {
    return providerOptions;
  }
  if (runtimeActive) {
    warnReadDeniesSkippedInRuntimeMode({ readDenyRules, runtimeFilePaths, filePath, logger });
    return providerOptions;
  }
  const baseDeny = authoredDeny ?? denyListOfProviderOptions(existingProviderOptions) ?? [];
  const deny = [...new Set([...baseDeny, ...readDenyRules])];
  warnShadowedGlobalDeny({ deny, globalDeny, globalFilePath, filePath, logger });

  const authoredClaude = providerOptions?.[TAKT_CLAUDE_PROVIDER_OPTIONS_KEY];
  const claude = isPlainObject(authoredClaude) ? authoredClaude : {};
  const permissions = isPlainObject(claude[TAKT_CLAUDE_PERMISSIONS_KEY])
    ? claude[TAKT_CLAUDE_PERMISSIONS_KEY]
    : {};
  return {
    ...providerOptions,
    [TAKT_CLAUDE_PROVIDER_OPTIONS_KEY]: {
      ...claude,
      [TAKT_CLAUDE_PERMISSIONS_KEY]: {
        ...permissions,
        [TAKT_CLAUDE_PERMISSIONS_DENY_KEY]: deny,
      },
    },
  };
}

/**
 * Warn that the ignore patterns are not written because the project file has
 * no deny list and creating one would hide the global list. Said by the
 * ignore adapter when permissions does not run for the file, else by
 * permissions once it knows it does not create the list itself.
 */
export function warnTaktIgnoreDeclined({
  readDenies,
  globalDeny,
  globalFilePath,
  filePath,
  logger,
}: {
  readDenies: readonly string[];
  globalDeny: readonly string[];
  globalFilePath: string | undefined;
  filePath: string;
  logger?: Logger | undefined;
}): void {
  logger?.warn(
    `Takt ignore: not writing the ignore patterns (${quoteList(readDenies)}) to ` +
      `"${TAKT_CLAUDE_DENY_LIST_PATH}" in ${filePath}: that file has no such list yet, and ` +
      `creating one would replace the list in ${globalFilePath ?? "the global config.yaml"} ` +
      `for this project (Takt does not concatenate deny lists across layers), so Claude would ` +
      `stop applying ${quoteList(globalDeny)} here. To opt in, author ` +
      `\`takt.provider_options.claude.permissions.deny\` in .rulesync/permissions.* (copying ` +
      `the global rules you want to keep), or add the list to ${filePath} yourself.`,
  );
}

function warnReadDeniesSkippedInRuntimeMode({
  readDenyRules,
  runtimeFilePaths,
  filePath,
  logger,
}: {
  readDenyRules: string[];
  runtimeFilePaths: string[];
  filePath: string;
  logger?: Logger | undefined;
}): void {
  if (readDenyRules.length === 0) {
    return;
  }
  logger?.warn(
    `Takt permissions: not writing the read deny rules (${quoteList(readDenyRules)}) to ` +
      `"${TAKT_CLAUDE_DENY_LIST_PATH}" in ${filePath} because ` +
      `${runtimeFilePaths.join(" + ")} puts Takt in runtime provider mode. They still ` +
      `make the mode readonly; to have Claude enforce them per path, add them under ` +
      `\`${TAKT_CLAUDE_PERMISSIONS_KEY}.${TAKT_CLAUDE_PERMISSIONS_DENY_KEY}\` in the options ` +
      `of a Claude profile in runtime.yaml.`,
  );
}

/**
 * What the permissions adapter does with the top-level `provider_options`
 * key: deep-merge `value` into it (nothing when `undefined`), or remove it.
 */
type ProviderOptionsPatch =
  | { kind: "set"; value: Record<string, unknown> | undefined }
  | { kind: "delete" };

/** The Claude deny list of a `provider_options` table, when it has one. */
export function denyListOfProviderOptions(providerOptions: unknown): string[] | undefined {
  return isPlainObject(providerOptions)
    ? readClaudeDenyList(providerOptions[TAKT_CLAUDE_PROVIDER_OPTIONS_KEY])
    : undefined;
}

/**
 * What the ignore feature did for this file in this run: the entries it owns
 * and whether it declined to create a missing list (leaving that to this
 * step). `undefined` when it did not take part for the file.
 */
function readTaktIgnoreRun(
  filePath: string,
): { entries: readonly string[]; declined: boolean } | undefined {
  const entries = getRunSharedEntries(taktIgnoreReadDeniesKey(filePath));
  if (entries === undefined) {
    return undefined;
  }
  const declined = getRunSharedEntries(taktIgnoreDeclinedKey(filePath)) !== undefined;
  return { entries, declined };
}

/**
 * At project scope a written list replaces the global `~/.takt/config.yaml`
 * one for the project; name the global rules Claude stops applying.
 */
function warnShadowedGlobalDeny({
  deny,
  globalDeny,
  globalFilePath,
  filePath,
  logger,
}: {
  deny: string[];
  globalDeny: string[];
  globalFilePath: string | undefined;
  filePath: string;
  logger?: Logger | undefined;
}): void {
  const shadowed = deny.length === 0 ? [] : globalDeny.filter((rule) => !deny.includes(rule));
  if (shadowed.length === 0) {
    return;
  }
  logger?.warn(
    `Takt permissions: the "${TAKT_CLAUDE_DENY_LIST_PATH}" list in ${filePath} replaces the ` +
      `one in ${globalFilePath ?? "the global config.yaml"} for this project, because Takt ` +
      `does not concatenate deny lists across layers. Claude will no longer apply ` +
      `${quoteList(shadowed)} here unless you add them to ` +
      `\`takt.provider_options.claude.permissions.deny\` in .rulesync/permissions.* (or, for ` +
      `Read() rules, to the canonical \`read\` rules or .rulesync/.aiignore).`,
  );
}

/** Entries quoted for a diagnostic, comma-separated. */
export function quoteList(entries: readonly string[]): string {
  return entries.map((entry) => quoteValueForWarning(entry)).join(", ");
}

/**
 * `provider_options` with `claude.permissions.deny` set to `deny`, or — when
 * `deny` is empty — without it and without the `claude.permissions` /
 * `claude` tables that leaves empty. `undefined` when nothing is left at all.
 */
export function withClaudeDenyList({
  providerOptions,
  deny,
}: {
  providerOptions: Record<string, unknown>;
  deny: string[];
}): Record<string, unknown> | undefined {
  const claude = isPlainObject(providerOptions[TAKT_CLAUDE_PROVIDER_OPTIONS_KEY])
    ? providerOptions[TAKT_CLAUDE_PROVIDER_OPTIONS_KEY]
    : {};
  const permissions = isPlainObject(claude[TAKT_CLAUDE_PERMISSIONS_KEY])
    ? claude[TAKT_CLAUDE_PERMISSIONS_KEY]
    : {};
  const { [TAKT_CLAUDE_PERMISSIONS_DENY_KEY]: _deny, ...permissionsRest } = permissions;
  const nextPermissions =
    deny.length > 0
      ? { ...permissionsRest, [TAKT_CLAUDE_PERMISSIONS_DENY_KEY]: deny }
      : permissionsRest;
  const { [TAKT_CLAUDE_PERMISSIONS_KEY]: _permissions, ...claudeRest } = claude;
  const nextClaude =
    Object.keys(nextPermissions).length > 0
      ? { ...claudeRest, [TAKT_CLAUDE_PERMISSIONS_KEY]: nextPermissions }
      : claudeRest;
  const { [TAKT_CLAUDE_PROVIDER_OPTIONS_KEY]: _claude, ...rest } = providerOptions;
  const next =
    Object.keys(nextClaude).length > 0
      ? { ...rest, [TAKT_CLAUDE_PROVIDER_OPTIONS_KEY]: nextClaude }
      : rest;
  return Object.keys(next).length > 0 ? next : undefined;
}

/**
 * The deep-merge patch that turns `base` into `desired`: every key of
 * `desired`, plus an `undefined` (a removal in `mergeSharedConfigDeep`) for
 * each key only `base` has, recursing where both sides hold a table.
 */
export function toReplacementPatch({
  base,
  desired,
}: {
  base: Record<string, unknown>;
  desired: Record<string, unknown>;
}): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(base)) {
    if (!Object.hasOwn(desired, key)) {
      patch[key] = undefined;
    }
  }
  for (const [key, value] of Object.entries(desired)) {
    const baseValue = base[key];
    patch[key] =
      isPlainObject(baseValue) && isPlainObject(value)
        ? toReplacementPatch({ base: baseValue, desired: value })
        : value;
  }
  return patch;
}

/**
 * The run-scoped keys under which the Takt ignore adapter records the
 * `Read(...)` entries it owns in a `config.yaml`, and that it declined to
 * create a missing list there (see `recordRunSharedEntries`).
 */
export function taktIgnoreReadDeniesKey(filePath: string): string {
  return `takt-ignore-read-denies:${filePath}`;
}

export function taktIgnoreDeclinedKey(filePath: string): string {
  return `takt-ignore-declined:${filePath}`;
}

/**
 * `provider_options` without the `Read(...)` entries of `claude.permissions.deny`
 * that the ignore import turns into `.rulesync/.aiignore` patterns, pruning the
 * tables that are left empty.
 */
function withoutIgnoreImportedReadDenies(
  providerOptions: Record<string, unknown>,
): Record<string, unknown> {
  const deny = denyListOfProviderOptions(providerOptions);
  if (deny === undefined) {
    return providerOptions;
  }
  const kept = deny.filter(
    (rule) => !isReadDenyEntry(rule) || !hasIgnorePatternForClaudeReadDenyPath(rule.slice(5, -1)),
  );
  return withClaudeDenyList({ providerOptions, deny: kept }) ?? {};
}

/** The string entries of `<claude options>.permissions.deny`, when it is a list. */
export function readClaudeDenyList(claudeOptions: unknown): string[] | undefined {
  if (!isPlainObject(claudeOptions)) {
    return undefined;
  }
  const permissions = claudeOptions[TAKT_CLAUDE_PERMISSIONS_KEY];
  if (!isPlainObject(permissions)) {
    return undefined;
  }
  const deny = permissions[TAKT_CLAUDE_PERMISSIONS_DENY_KEY];
  if (!Array.isArray(deny)) {
    return undefined;
  }
  return deny.filter((entry): entry is string => typeof entry === "string" && entry !== "");
}

// Providers whose `provider_options.<provider>.base_url` Takt restricts to
// loopback hosts when it comes from a project `.takt/config.yaml`.
// https://github.com/nrslib/takt/blob/main/src/infra/config/providerOptions.ts
const TAKT_BASE_URL_PROVIDERS = ["codex", "claude", "deepseek_harness"] as const;
const TAKT_DEEPSEEK_HARNESS_KEY = "deepseek_harness";

/** Mirrors Takt's `isLoopbackBaseUrl`: localhost, *.localhost, ::1 or 127.x.x.x. */
function isLoopbackBaseUrl(value: string): boolean {
  let hostname: string;
  try {
    hostname = new URL(value).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "::1" ||
    hostname === "[::1]"
  ) {
    return true;
  }
  const octets = hostname.split(".");
  return (
    octets.length === 4 &&
    octets[0] === "127" &&
    octets.every((octet) => /^\d+$/.test(octet) && Number(octet) <= 255)
  );
}

/** The keys of one `provider_options.<provider>` entry Takt rejects in config.yaml. */
function untrustedProviderOptionKeys({
  provider,
  options,
  global,
}: {
  provider: string;
  options: Record<string, unknown>;
  global: boolean;
}): string[] {
  const keys: string[] = [];
  if (provider === TAKT_DEEPSEEK_HARNESS_KEY) {
    if (options.reasoning_effort !== undefined) {
      keys.push("reasoning_effort");
    }
    // A non-array value is not a valid plugin list either way, so it is dropped
    // rather than passed through to fail Takt's schema at startup.
    const { plugins } = options;
    if (!global && plugins !== undefined && (!Array.isArray(plugins) || plugins.length > 0)) {
      keys.push("plugins");
    }
  }
  const baseUrl = options.base_url;
  if (
    !global &&
    (TAKT_BASE_URL_PROVIDERS as readonly string[]).includes(provider) &&
    baseUrl !== undefined &&
    (typeof baseUrl !== "string" || !isLoopbackBaseUrl(baseUrl))
  ) {
    keys.push("base_url");
  }
  return keys;
}

/**
 * Drop the `provider_options` entries Takt refuses to load from `config.yaml`
 * (it fails at startup with a `Configuration error`), warning for each:
 *   - `deepseek_harness.reasoning_effort` in either scope — Takt accepts it only
 *     in runtime profile options or `TAKT_PROVIDER_OPTIONS_DEEPSEEK_HARNESS_REASONING_EFFORT`.
 *   - at project scope, a non-empty `deepseek_harness.plugins` (Takt 0.71.0+,
 *     global config only) and a non-loopback `{codex,claude,deepseek_harness}.base_url`.
 * https://github.com/nrslib/takt/blob/main/src/infra/config/providerOptions.ts
 * https://github.com/nrslib/takt/blob/main/docs/configuration.md
 */
function dropUntrustedProviderOptions({
  providerOptions,
  global,
  filePath,
  logger,
}: {
  providerOptions: Record<string, unknown> | undefined;
  global: boolean;
  filePath: string;
  logger?: Logger;
}): Record<string, unknown> | undefined {
  if (providerOptions === undefined) {
    return undefined;
  }
  const dropped: string[] = [];
  const result: Record<string, unknown> = {};
  for (const [provider, options] of Object.entries(providerOptions)) {
    if (!isPlainObject(options)) {
      result[provider] = options;
      continue;
    }
    const untrusted = untrustedProviderOptionKeys({ provider, options, global });
    const kept = Object.fromEntries(
      Object.entries(options).filter(([key]) => !untrusted.includes(key)),
    );
    dropped.push(...untrusted.map((key) => `${TAKT_PROVIDER_OPTIONS_KEY}.${provider}.${key}`));
    // A provider left empty only because of the drops above is omitted.
    if (Object.keys(kept).length > 0 || Object.keys(options).length === 0) {
      result[provider] = kept;
    }
  }
  if (dropped.length === 0) {
    return providerOptions;
  }
  logger?.warn(
    `Takt permissions: not writing ${dropped.map((key) => `"${key}"`).join(", ")} to ${filePath} ` +
      `because Takt refuses to load ${dropped.length === 1 ? "it" : "them"} from ` +
      `${global ? "config.yaml" : "a project config.yaml"} and fails at startup with a ` +
      `"Configuration error". Set non-loopback base URLs and DeepSeek Harness plugins in the ` +
      `global ~/.takt/config.yaml (or the TAKT_PROVIDER_OPTIONS_* environment variables), and ` +
      `DeepSeek Harness reasoning_effort in a runtime.yaml profile's options or ` +
      `TAKT_PROVIDER_OPTIONS_DEEPSEEK_HARNESS_REASONING_EFFORT, then remove them from the ` +
      `\`takt\` block of the rulesync source.`,
  );
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Lift Takt's security-policy keys out of a source object, keeping only the
 * shapes Takt itself accepts (a boolean, or a table of booleans). Used in both
 * directions: from the `takt` override on generate, and from `config.yaml` on
 * import.
 */
function pickSecurityPolicies(
  source: Record<string, unknown> | undefined,
  report?: { filePath: string; logger?: Logger; source: string },
): Record<string, unknown> {
  if (!source) {
    return {};
  }
  const picked: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [key, subKeys] of Object.entries(TAKT_SECURITY_POLICIES)) {
    const value = source[key];
    // `null` reads as "not set" rather than as a value of the wrong type.
    if (value === undefined || value === null) {
      continue;
    }
    if (subKeys === null) {
      if (typeof value === "boolean") {
        picked[key] = value;
      } else {
        dropped.push(key);
      }
      continue;
    }
    if (!isPlainObject(value)) {
      dropped.push(key);
      continue;
    }
    const flags = Object.fromEntries(
      subKeys
        .filter((subKey) => typeof value[subKey] === "boolean")
        .map((subKey) => [subKey, value[subKey]]),
    );
    dropped.push(
      // Own-property check: a sub-key named `toString` would otherwise resolve
      // to something off `Object.prototype` and go unreported.
      ...Object.keys(value)
        .filter((subKey) => !Object.hasOwn(flags, subKey))
        .map((subKey) => `${key}.${subKey}`),
    );
    if (Object.keys(flags).length > 0) {
      picked[key] = flags;
    }
  }
  // Dropping keeps Takt loadable — its schemas reject the whole file on an
  // unknown key — but a capability the user meant to grant stays denied, which
  // is worth saying out loud.
  if (dropped.length > 0 && report) {
    report.logger?.warn(
      `Takt permissions: ignoring ${dropped.map((key) => `"${key}"`).join(", ")} from ` +
        `${report.source}; Takt declares no such workflow security policy, or not with that ` +
        `type, and writing it would make it reject ${report.filePath}.`,
    );
  }
  return picked;
}
