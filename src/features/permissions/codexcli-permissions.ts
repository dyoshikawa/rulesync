import { isAbsolute, join } from "node:path";

import * as smolToml from "smol-toml";

import {
  CODEXCLI_BASH_RULES_FILE_NAME,
  CODEXCLI_DIR,
  CODEXCLI_MCP_FILE_NAME,
  CODEXCLI_OVERRIDE_KEYS,
  CODEXCLI_RULES_DIR_PATH,
} from "../../constants/codexcli-paths.js";
import type { ValidationResult } from "../../types/ai-file.js";
import {
  CODEX_EXTENDABLE_BASELINE_PROFILES,
  CODEX_NO_BASE_PERMISSION_PROFILE,
  type PermissionAction,
  type PermissionsConfig,
} from "../../types/permissions.js";
import { ToolFile } from "../../types/tool-file.js";
import { formatError } from "../../utils/error.js";
import { getHomeDirectory, readFileContentOrNull } from "../../utils/file.js";
import { matchesGlob, parseGlobPattern } from "../../utils/glob.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isRecord } from "../../utils/type-guards.js";
import { applySharedConfigPatch, sharedConfigFileKey } from "../shared/shared-config-gateway.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import {
  formatTrustAffectingEntries,
  type TrustAffectingEntry,
  warnOnTrustAffectingEntries,
} from "./sandbox-trust.js";
import {
  honorAllToolsRestrictions,
  restateAllToolsRestrictionsInCategory,
  restatesAsCategoryRule,
  withholdAllowsShadowedByAsks,
} from "./shadowed-allows.js";
import {
  ALL_TOOLS_PERMISSION_CATEGORY,
  bashRulesHonoringAllTools,
  CATCH_ALL_PATTERN,
  createShadowingRestrictionsTest,
} from "./shell-command-categories.js";
import { isStricterAction } from "./single-action-collapse.js";
import {
  ToolPermissions,
  type ToolPermissionsAuxiliaryFilesParams,
  type ToolPermissionsFromFileParams,
  type ToolPermissionsFromRulesyncPermissionsParams,
  type ToolPermissionsSettablePaths,
} from "./tool-permissions.js";
import { isPrefixGlobBesideWords } from "./vscode-command-lists.js";

const RULESYNC_PROFILE_NAME = "rulesync";
const CODEX_WORKSPACE_ROOTS_KEY = ":workspace_roots";
// The `:workspace_roots` table key that addresses the workspace root itself
// (codex-rs emits and accepts `"."` for a bare `:workspace_roots` entry).
const CODEX_WORKSPACE_ROOT_SUBPATH = ".";
const CODEX_WORKSPACE_BASELINE = ":workspace";
const CODEX_READ_ONLY_BASELINE = ":read-only";
// Codex rejects `extends = ":danger-full-access"`, but the built-in can be
// SELECTED directly via `default_permissions`, which is how the
// `codexcli.base_permission_profile: ":danger-full-access"` override is
// honored (the managed profile is skipped entirely in that mode).
const CODEX_DANGER_FULL_ACCESS_BASELINE = ":danger-full-access";
// Built-in profiles the managed profile's `extends` may reference, derived
// from the schema constant so generate and import share one source.
// `:workspace` is the default baseline when
// `codexcli.base_permission_profile` is unspecified.
const CODEX_EXTENDABLE_BASELINES = new Set<string>(CODEX_EXTENDABLE_BASELINE_PROFILES);
// Built-in profiles `default_permissions` may select directly.
const CODEX_SELECTABLE_BASELINES = new Set<string>([
  ...CODEX_EXTENDABLE_BASELINE_PROFILES,
  CODEX_DANGER_FULL_ACCESS_BASELINE,
]);
// Defaults emitted when neither the `codexcli` override nor the existing
// config.toml sets the key (an existing user-set value is never clobbered).
const CODEX_DEFAULT_APPROVAL_POLICY = "on-request";
const CODEX_DEFAULT_APPROVALS_REVIEWER = "auto_review";
// `approval_policy = "untrusted"` was retired in Codex 0.149.0 (openai/codex
// PR #39630): an explicit value makes Codex refuse to start with
// `approval_policy = "untrusted" is no longer supported; remove this setting`.
// The strict behavior moved to a user-level `[projects."<path>"]
// trust_level = "untrusted"` entry, which is per-machine state rulesync does
// not author. `on-failure` is still read as an alias of `on-request` but is
// documented as deprecated.
// https://learn.chatgpt.com/docs/config-file/config-reference
// https://learn.chatgpt.com/docs/agent-approvals-security#migrate-from-the-retired-untrusted-approval-policy
const CODEX_RETIRED_APPROVAL_POLICY = "untrusted";
const CODEX_DEPRECATED_APPROVAL_POLICY = "on-failure";
// `[auto_review]` keys removed in Codex 0.169.0 (openai/codex PR #60646, which
// moved managed Guardian policy to trusted templates). `AutoReviewToml` does
// not deny unknown fields, so Codex 0.169.0+ ignores them and warns at startup;
// only `--strict-config` rejects the file. Codex 0.168.0 and older still honor
// them, so they are written as authored, with a warning.
// https://github.com/openai/codex/blob/rust-v0.169.0/codex-rs/config/src/strict_config.rs
const CODEX_REMOVED_AUTO_REVIEW_KEYS = ["extra_policy", "experimental_policy_template"] as const;
// How deep Codex expands a deny glob before it starts a sandboxed command.
// Emitted whenever a workspace-root rule holds `**`, unless
// `codexcli.glob_scan_max_depth` sets another depth.
const CODEX_GLOB_SCAN_MAX_DEPTH = 8;
// `:minimal = "read"` enables `include_platform_defaults()` (FileSystemSpecialPath::Minimal,
// openai/codex#13434), providing platform/runtime read access for basic sandboxed command execution.
// It is always emitted as a fixed baseline and is the only special filesystem path that rulesync
// does not import into its own model (a canonical `:minimal` rule still overrides the emitted
// value on generate, but the value never round-trips through import). All other special paths such as
// `:root`, `:tmpdir`, and `:slash_tmp` are treated like ordinary filesystem rules: they are
// imported into the rulesync model and re-emitted from it, so they round-trip without relying on
// an existing config file being present. Keys mirror parse_special_path in
// codex-rs/config/src/permissions_toml.rs.
const CODEX_MINIMAL_KEY = ":minimal";
// Default `.git` carve-out emitted into the `:workspace_roots` table unless
// `codexcli.git_write_rules` is explicitly `false`. Codex's `:workspace`
// baseline keeps `.git` read-only inside workspace roots
// (append_default_read_only_project_root_subpath_if_no_explicit_rule in
// codex-rs), which denies basic git workflows: commit/stage operations write
// to `.git/index`, `.git/objects`, refs, and logs. `".git/**" = "write"`
// reopens the whole subtree, including `.git/config` — everyday commands such
// as `git remote add`/`set-url`, `git push -u` (records
// `branch.<name>.remote`/`merge`), local-scope `git config`, and
// clone/submodule flows all write to the repository config, so keeping it
// read-only breaks basic workflows. An earlier `".git/config" = "read"`
// security guard was dropped for that reason (#2279): the protection it added
// was already partial by design — `.git/hooks/` stays writable so hook
// managers such as lefthook and simple-git-hooks keep working (a maintainer
// decision on #2272) — so the cost/benefit did not hold. Users who want
// stricter isolation can author e.g. `read: { ".git/config": "allow" }` or
// `read: { ".git/hooks/**": "allow" }` in the canonical permissions — a user
// rule for a more specific path wins over the default (Codex resolves the
// more specific path with priority).
//
// Like `:minimal`, this default-valued entry is not imported into the
// rulesync model (it is re-added on every export); a user-customized value
// for the same key imports — and generates — normally, winning over the
// default. The default pair itself also imports as a user rule when the rest
// of the table restricts `.git`, since generation would not re-add it there.
const CODEX_GIT_WRITE_RULES: Readonly<Record<string, "read" | "write">> = {
  ".git/**": "write",
};
// Codex rejects the global `*` wildcard in denied network domains at config load time,
// while allowed domains accept it for denylist-only setups (openai/codex#15549).
const GLOBAL_WILDCARD_DOMAIN = "*";

// `none` is accepted on import for configs generated before Codex CLI v0.131.0.
type CodexFilesystemAccess = "read" | "write" | "deny" | "none";
type CodexFilesystemRuleTable = Record<string, CodexFilesystemAccess>;
type CodexFilesystem = Record<string, CodexFilesystemAccess | CodexFilesystemRuleTable | number>;

type CodexNetwork = {
  enabled?: boolean;
  mode?: string;
  domains?: Record<string, "allow" | "deny">;
  // Pass-through only: values are preserved verbatim because Rulesync does not manage them.
  unix_sockets?: Record<string, string>;
};

type CodexPermissionProfile = {
  description?: string;
  extends?: string;
  filesystem?: CodexFilesystem;
  network?: CodexNetwork;
};

type CodexProfileParseResult = {
  profile: CodexPermissionProfile | undefined;
  /** The domains table existed but contained entries with unrecognized values. */
  domainsHadUnknown: boolean;
};

type UnknownTable = Record<string, unknown>;

// `codexcli` override keys the generators consume instead of writing them as
// top-level config.toml keys: `base_permission_profile` (the managed profile's
// `extends`), `git_write_rules` (the `.git` carve-out), `glob_scan_max_depth`
// and `network_enabled` (values inside the managed profile), and
// `bash_canonical_matching` (the bash rules file).
const CODEXCLI_GENERATOR_OPTION_KEYS: ReadonlySet<string> = new Set([
  "base_permission_profile",
  "git_write_rules",
  "glob_scan_max_depth",
  "network_enabled",
  "bash_canonical_matching",
]);

export class CodexcliPermissions extends ToolPermissions {
  /** The bash rules file Codex CLI reads beside `config.toml`. */
  static getAuxiliaryFiles({
    outputRoot,
    config,
    logger,
  }: ToolPermissionsAuxiliaryFilesParams): ToolFile[] {
    return [createCodexcliBashRulesFile({ outputRoot, config, logger })];
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolPermissionsSettablePaths {
    return {
      relativeDirPath: CODEXCLI_DIR,
      relativeFilePath: CODEXCLI_MCP_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolPermissionsFromFileParams): Promise<CodexcliPermissions> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? smolToml.stringify({});

    return new CodexcliPermissions({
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
    validate = true,
    logger,
    global = false,
  }: ToolPermissionsFromRulesyncPermissionsParams): Promise<CodexcliPermissions> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    // `existing` is a shallow copy of the FULL top-level config.toml table (see
    // toMutableTable), read only to preserve sibling profiles under
    // `permissions` and to shallow-merge the `codexcli` override's table
    // values. Codex config keys rulesync neither models nor overrides — e.g.
    // `mcp_servers.<id>.*` gating (owned by the MCP feature) — survive a
    // read-modify-write round-trip untouched via the gateway's ownership
    // declaration, the same way amp/devin permissions preserve sibling
    // settings they don't manage.
    // https://developers.openai.com/codex/config-reference
    let existing: UnknownTable;
    try {
      existing = toMutableTable(smolToml.parse(existingContent || smolToml.stringify({})));
    } catch (error) {
      throw new Error(
        `Failed to parse existing Codex CLI config at ${filePath}: ${formatError(error)}`,
        { cause: error },
      );
    }

    const canonicalConfig = rulesyncPermissions.getJson();
    if (canonicalConfig.codexcli?.base_permission_profile === CODEX_DANGER_FULL_ACCESS_BASELINE) {
      // `:danger-full-access` cannot be an `extends` parent, so it is selected
      // directly via `default_permissions` and the managed profile is skipped:
      // with the sandbox removed there is nothing for filesystem/network rules
      // to refine. Any stale managed profile from a previous generate is
      // pruned; sibling hand-written profiles are preserved.
      // Everything except `bash` (which still generates into the standalone
      // rules file, an approval-layer surface orthogonal to the sandbox) is
      // not representable without a sandbox to refine.
      const ignoredCategories = Object.entries(canonicalConfig.permission)
        .filter(([category, rules]) => category !== "bash" && Object.keys(rules).length > 0)
        .map(([category]) => category);
      if (ignoredCategories.length > 0) {
        logger?.warn(
          `Codex CLI baseline ":danger-full-access" removes the sandbox, so canonical ${ignoredCategories.join("/")} rules are not representable and are ignored for Codex CLI.`,
        );
      }
      warnAboutProfileOptionsWithoutSandbox({ codexcli: canonicalConfig.codexcli, logger });
      const permissionsTable = toMutableTable(existing.permissions);
      if (permissionsTable[RULESYNC_PROFILE_NAME] !== undefined) {
        // Never prune silently: the managed profile may carry hand-written
        // keys the FAQ recommends (e.g. network.unix_sockets), which the
        // normal path preserves via preserveUnmanagedProfileKeys.
        logger?.warn(
          `Codex CLI baseline ":danger-full-access" prunes the managed "[permissions.${RULESYNC_PROFILE_NAME}]" profile; any hand-written keys inside it (e.g. network settings) are removed. Move them to a sibling profile or re-add them after switching baselines.`,
        );
        delete permissionsTable[RULESYNC_PROFILE_NAME];
      }
      const overridePatch = computeCodexcliOverridePatch({
        existing,
        override: canonicalConfig.codexcli,
        logger,
      });
      return new CodexcliPermissions({
        outputRoot,
        relativeDirPath: paths.relativeDirPath,
        relativeFilePath: paths.relativeFilePath,
        fileContent: applySharedConfigPatch({
          fileKey: sharedConfigFileKey(paths),
          feature: "permissions",
          existingContent,
          patch: {
            // `undefined` deletes the owned key, so no empty `[permissions]`
            // header is left behind when no sibling profiles exist.
            permissions: Object.keys(permissionsTable).length > 0 ? permissionsTable : undefined,
            default_permissions: CODEX_DANGER_FULL_ACCESS_BASELINE,
            ...overridePatch,
          },
          filePath,
        }),
        validate,
      });
    }

    const newProfile = convertRulesyncToCodexProfile({
      config: canonicalConfig,
      logger,
    });

    const permissionsTable = toMutableTable(existing.permissions);
    const { profile: parsedExistingProfile, domainsHadUnknown: existingDomainsHadUnknown } =
      toCodexProfile(permissionsTable[RULESYNC_PROFILE_NAME]);
    const existingProfile = withoutInactiveNetworkSwitch({
      existingProfile: parsedExistingProfile,
      newProfile,
      defaultPermissions: existing.default_permissions,
      logger,
    });
    warnAboutPreservedProfileState({
      existingProfile,
      newProfile,
      existingDomainsHadUnknown,
      logger,
    });
    const profile = mergeWithExistingProfile({ newProfile, existingProfile });
    await warnAboutUnenforcedNetworkDomains({ profile, existing, global, logger });
    if (!global) await warnAboutGrantsFromUserConfig({ profile, logger });
    warnOnTrustAffectingEntries({
      toolLabel: "Codex CLI",
      entries: collectTrustAffectingProfileOptions(canonicalConfig.codexcli),
      relativeFilePath: join(paths.relativeDirPath, paths.relativeFilePath),
      logger,
    });
    permissionsTable[RULESYNC_PROFILE_NAME] = preserveUnmanagedProfileKeys({
      rawExistingProfile: permissionsTable[RULESYNC_PROFILE_NAME],
      profile,
      logger,
    });

    const overridePatch = computeCodexcliOverridePatch({
      existing,
      override: rulesyncPermissions.getJson().codexcli,
      logger,
    });

    return new CodexcliPermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey: sharedConfigFileKey(paths),
        feature: "permissions",
        existingContent,
        patch: {
          permissions: permissionsTable,
          default_permissions: RULESYNC_PROFILE_NAME,
          ...overridePatch,
        },
        filePath,
      }),
      validate,
    });
  }

  toRulesyncPermissions(): RulesyncPermissions {
    let parsed: unknown;
    try {
      parsed = smolToml.parse(this.getFileContent());
    } catch (error) {
      throw new Error(
        `Failed to parse Codex CLI permissions content in ${join(this.getRelativeDirPath(), this.getRelativeFilePath())}: ${formatError(error)}`,
        { cause: error },
      );
    }

    const table = toMutableTable(parsed);
    const defaultProfile =
      typeof table.default_permissions === "string" ? table.default_permissions : undefined;
    const permissionsTable = toMutableTable(table.permissions);

    const { profile, domainsHadUnknown } = readActiveProfile({ permissionsTable, defaultProfile });
    const selectsBuiltin =
      defaultProfile !== undefined && CODEX_SELECTABLE_BASELINES.has(defaultProfile);

    const config = convertCodexProfileToRulesync({ profile });

    const override = extractCodexcliOverride(table);
    if (override.approval_policy === CODEX_RETIRED_APPROVAL_POLICY) {
      // Lifting it would only have the next generate warn and drop it again;
      // surface the migration once, at the file that still carries it.
      warnWithFallback(
        undefined,
        `${join(this.getRelativeDirPath(), this.getRelativeFilePath())} sets approval_policy = "${CODEX_RETIRED_APPROVAL_POLICY}", which was retired in Codex 0.149.0 and makes Codex refuse to start. It was not imported; remove it from the file, or mark the project untrusted in your user config instead ([projects."<path>"] trust_level = "${CODEX_RETIRED_APPROVAL_POLICY}").`,
      );
      delete override.approval_policy;
    }
    if (selectsBuiltin) {
      override.base_permission_profile = defaultProfile;
    } else if (profile !== undefined) {
      Object.assign(override, extractProfileOptions({ profile, domainsHadUnknown }));
      warnAboutImportedProfileOptions(override);
      warnAboutUncappedDenyGlobs(profile);
    }
    const result: Record<string, unknown> =
      Object.keys(override).length > 0 ? { ...config, codexcli: override } : config;

    return this.toRulesyncPermissionsDefault({
      fileContent: JSON.stringify(result, null, 2),
    });
  }
}

/**
 * The profile `default_permissions` puts in force: the one it names, or the
 * managed one when it is unset or names a profile the file does not define. A
 * directly selected built-in has none: a `rulesync` profile left beside it is
 * not active, and importing its rules would have the next generate turn them
 * on, so they are left out with a warning.
 */
function readActiveProfile({
  permissionsTable,
  defaultProfile,
}: {
  permissionsTable: UnknownTable;
  defaultProfile: string | undefined;
}): CodexProfileParseResult {
  if (defaultProfile !== undefined && CODEX_SELECTABLE_BASELINES.has(defaultProfile)) {
    if (permissionsTable[RULESYNC_PROFILE_NAME] !== undefined) {
      warnWithFallback(
        undefined,
        `Codex CLI permissions: default_permissions selects ${quoteValueForWarning(defaultProfile)}, so the "${RULESYNC_PROFILE_NAME}" profile beside it is not in force and its filesystem and network rules were not imported.`,
      );
    }
    return { profile: undefined, domainsHadUnknown: false };
  }
  const selected = toCodexProfile(permissionsTable[defaultProfile ?? RULESYNC_PROFILE_NAME]);
  return selected.profile ? selected : toCodexProfile(permissionsTable[RULESYNC_PROFILE_NAME]);
}

class CodexcliRulesFile extends ToolFile {
  validate(): ValidationResult {
    return { success: true, error: null };
  }
}

export function createCodexcliBashRulesFile({
  outputRoot = process.cwd(),
  config,
  logger,
}: {
  outputRoot?: string;
  config: PermissionsConfig;
  logger?: Logger;
}): CodexcliRulesFile {
  return new CodexcliRulesFile({
    outputRoot,
    relativeDirPath: CODEXCLI_RULES_DIR_PATH,
    relativeFilePath: CODEXCLI_BASH_RULES_FILE_NAME,
    fileContent: buildCodexBashRulesContent({ config, logger }),
  });
}

function addCodexWebfetchRules({
  rules,
  domains,
  networkEnabled,
  logger,
}: {
  rules: Record<string, PermissionAction>;
  domains: Record<string, "allow" | "deny">;
  networkEnabled: boolean | undefined;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): void {
  for (const [pattern, action] of Object.entries(rules)) {
    if (action === "ask") {
      logger?.warn(
        `Codex CLI does not support "ask" for network domain permissions. Skipping webfetch rule: ${pattern}`,
      );
      continue;
    }
    if (pattern === GLOBAL_WILDCARD_DOMAIN && action === "deny") {
      logger?.warn(
        `Codex CLI rejects the global wildcard ${quoteValueForWarning(pattern)} in denied network domains at config load time. Skipping webfetch rule; ${
          networkEnabled === true
            ? 'it has no effect, because "codexcli.network_enabled" is true, which opens the network to every host unless Codex\'s network proxy runs.'
            : "unlisted domains are denied by default."
        }`,
      );
      continue;
    }
    domains[pattern] = action;
  }
}

/**
 * Copy the all-tools `*` path restrictions into the `read` rules, when the
 * config states a filesystem category at all: Codex has no all-tools rule, so
 * `{"*": {".env": "deny"}, "edit": {"*": "allow"}}` would otherwise grant
 * write access to `.env`. Both a `deny` and an `ask` land under `read`, where
 * they are handled exactly like a directly written read rule (an ask becomes
 * `"deny"`, since Codex cannot prompt for a path), so a narrower write allow
 * they cover is denied as well. A catch-all `*` deny is copied too and
 * withholds every filesystem allow, so `{"*": {"*": "deny"}, "edit": {"src":
 * "allow"}}` grants nothing; a catch-all
 * ask is the documented default idiom and is left alone. Other patterns are
 * copied only when they read as a path — `git push *` is a command, not a
 * path — so the sandbox gains nothing but these restrictions.
 */
function restateAllToolsPathRestrictions({
  config,
  filesystemCategoryRules,
}: {
  config: PermissionsConfig;
  filesystemCategoryRules: Partial<
    Record<"read" | "edit" | "write", Record<string, PermissionAction>>
  >;
}): void {
  if (Object.keys(filesystemCategoryRules).length === 0) return;
  // A more specific path entry wins in Codex, so under a catch-all `*` deny
  // every filesystem allow is withheld rather than written beside it.
  const allToolsRules = lookupOwn({
    record: config.permission,
    key: ALL_TOOLS_PERMISSION_CATEGORY,
  });
  if (allToolsRules?.[CATCH_ALL_PATTERN] === "deny") {
    for (const category of ["read", "edit", "write"] as const) {
      const rules = filesystemCategoryRules[category];
      if (rules === undefined) continue;
      filesystemCategoryRules[category] = Object.fromEntries(
        Object.entries(rules).filter(([, action]) => action !== "allow"),
      );
    }
  }
  const isPath = restatesAsCategoryRule(["deny", "ask"]);
  filesystemCategoryRules.read = restateAllToolsRestrictionsInCategory({
    permission: { ...config.permission, read: filesystemCategoryRules.read ?? {} },
    category: "read",
    restateAs: (params) =>
      params.pattern === CATCH_ALL_PATTERN ? params.action === "deny" : isPath(params),
  });
}

function convertRulesyncToCodexProfile({
  config,
  logger,
}: {
  config: PermissionsConfig;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): CodexPermissionProfile {
  // `:minimal = "read"` is always emitted as a fixed baseline so sandboxed command execution
  // works on macOS, Linux, and Windows without requiring users to configure it explicitly.
  const filesystem: CodexFilesystem = { [CODEX_MINIMAL_KEY]: "read" };
  const workspaceRootFilesystem: CodexFilesystemRuleTable = {};
  const domains: Record<string, "allow" | "deny"> = {};

  const filesystemCategoryRules: Partial<
    Record<"read" | "edit" | "write", Record<string, PermissionAction>>
  > = {};

  for (const [toolName, rules] of Object.entries(config.permission)) {
    if (toolName === "read" || toolName === "edit" || toolName === "write") {
      filesystemCategoryRules[toolName] = rules;
      continue;
    }

    if (toolName === "webfetch") {
      // Codex has no ask tier for domains and no all-tools rule: a skipped ask
      // or a `*` deny/ask withholds the allows that cover it, so the domain
      // falls back to Codex's own prompt.
      const allToolsRules = lookupOwn({
        record: config.permission,
        key: ALL_TOOLS_PERMISSION_CATEGORY,
      });
      const honored = honorAllToolsRestrictions({
        permission:
          allToolsRules === undefined
            ? { webfetch: rules }
            : { [ALL_TOOLS_PERMISSION_CATEGORY]: allToolsRules, webfetch: rules },
        toolLabel: "Codex CLI network domains",
        logger,
      });
      const { webfetch: webfetchRules = {} } = withholdAllowsShadowedByAsks({
        permission: { webfetch: honored.webfetch ?? {} },
        toolLabel: "Codex CLI network domains",
        logger,
      });
      addCodexWebfetchRules({
        rules: webfetchRules,
        domains,
        networkEnabled: config.codexcli?.network_enabled,
        logger,
      });
      continue;
    }

    // bash is not part of the permission profile; createCodexcliBashRulesFile
    // writes it to .codex/rules/rulesync.rules.
    if (toolName === "bash") {
      continue;
    }

    logger?.warn(
      `Codex CLI permission profiles support only read/edit/write/webfetch categories (bash goes to .codex/rules/rulesync.rules). Skipping: ${toolName}`,
    );
  }

  restateAllToolsPathRestrictions({ config, filesystemCategoryRules });

  addCodexFilesystemRules({
    categoryRules: filesystemCategoryRules,
    hasBaseProfile: config.codexcli?.base_permission_profile !== CODEX_NO_BASE_PERMISSION_PROFILE,
    filesystem,
    workspaceRootFilesystem,
    logger,
  });

  applyDefaultGitWriteRules({
    config,
    filesystem,
    workspaceRootFilesystem,
    logger,
  });

  writeSubtreesAsPaths({ filesystem, workspaceRootFilesystem, logger });
  attachWorkspaceRootTable({ filesystem, workspaceRootFilesystem, logger });
  if (config.codexcli?.glob_scan_max_depth !== undefined) {
    filesystem.glob_scan_max_depth = config.codexcli.glob_scan_max_depth;
  }

  warnAboutWindowsFilesystemDeny({ filesystem, config, logger });

  // The baseline comes from the `codexcli.base_permission_profile` override
  // and defaults to `:workspace` (workspace-wide + temp-dir write); filesystem
  // entries then grant or deny access on top of it. With "none" the profile
  // has no `extends`, so Codex starts from no access at all and only the
  // `:minimal` platform paths and the listed rules apply.
  const basePermissionProfile =
    config.codexcli?.base_permission_profile ?? CODEX_WORKSPACE_BASELINE;

  const network = buildCodexNetwork({ config, domains });

  return {
    ...(basePermissionProfile === CODEX_NO_BASE_PERMISSION_PROFILE
      ? {}
      : { extends: basePermissionProfile }),
    filesystem,
    ...(Object.keys(network).length > 0 ? { network } : {}),
  };
}

function buildCodexNetwork({
  config,
  domains,
}: {
  config: PermissionsConfig;
  domains: Record<string, "allow" | "deny">;
}): CodexNetwork {
  // Without a `codexcli.network_enabled` override, `enabled = true` is emitted only when at
  // least one allow rule exists. Deny-only domain sets are emitted without `enabled` so Codex
  // keeps the network restricted (its default) while the deny entries still round-trip back
  // into rulesync rules.
  const hasAllowDomain = Object.values(domains).some((action) => action === "allow");
  const networkEnabled = config.codexcli?.network_enabled ?? (hasAllowDomain ? true : undefined);
  return {
    ...(networkEnabled !== undefined ? { enabled: networkEnabled } : {}),
    ...(Object.keys(domains).length > 0 ? { domains } : {}),
  };
}

// Write the folder rules (`<path>/**`) of the finished tables as plain paths
// where Codex needs it:
//
// - A read or write rule on the file system root: Codex strips the trailing
//   `/**` and rejects the empty path that is left, with the whole config.
// - A deny: on Linux, Codex expands a deny glob to the files it finds and runs
//   no command when it cannot read a folder below it. A path needs no scan. It
//   gets a trailing slash, which Codex ignores, so that import can tell a
//   denied folder from a denied file.
//
// A deny stays a glob where the path would be weaker (see plainDenyWeakness).
// https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/core/src/config/permissions.rs
// https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/linux-sandbox/src/bwrap.rs
function writeSubtreesAsPaths({
  filesystem,
  workspaceRootFilesystem,
  logger,
}: {
  filesystem: CodexFilesystem;
  workspaceRootFilesystem: CodexFilesystemRuleTable;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): void {
  const tables = [filesystem, workspaceRootFilesystem];
  const grants = listGrantedPaths(filesystem, workspaceRootFilesystem);
  const minimalAccess = filesystem[CODEX_MINIMAL_KEY];
  for (const table of tables) {
    // Rebuild the table in place, so that a renamed key keeps its position.
    const entries = Object.entries(table);
    for (const [pattern] of entries) delete table[pattern];
    for (const [pattern, access] of entries) {
      let key = pattern;
      if (access === "deny" && isPlainSubtree(pattern)) {
        const weakness = plainDenyWeakness({ pattern, grants, minimalAccess });
        if (weakness === undefined) {
          key = toDirectoryPath(pattern);
        } else {
          logger?.warn(
            `Codex CLI: ${quoteValueForWarning(pattern)} stays a deny glob, because a deny on the plain path would be weaker: ${weakness}. The glob wins over every narrower allow, and on Linux Codex runs no sandboxed command when it cannot expand the glob, for example because of an unreadable folder in it. If that is not what you want, write the rule as ${quoteValueForWarning(toSubtreePath(pattern))}.`,
          );
        }
      } else if (isCodexFilesystemAccess(access) && /^(?:[A-Za-z]:)?\/+\*\*$/.test(pattern)) {
        key = toDirectoryPath(pattern);
      }
      const existing = table[key];
      table[key] =
        isCodexFilesystemAccess(existing) && isCodexFilesystemAccess(access)
          ? moreRestrictiveCodexAccess({ a: existing, b: access })
          : (access as CodexFilesystemAccess);
    }
  }
}

// The paths the tables open for reading or writing.
function listGrantedPaths(...tables: CodexFilesystem[]): string[] {
  return tables.flatMap((table) =>
    Object.entries(table)
      .filter(([, access]) => access === "read" || access === "write")
      .map(([pattern]) => pattern),
  );
}

// Whether a pattern is `<path>/**` with nothing else in it that Codex may read
// as a pattern. Its glob engines also know braces and backslash escapes, which
// a plain path takes literally.
function isPlainSubtree(pattern: string): boolean {
  const path = toSubtreePath(pattern);
  return path !== pattern && !path.startsWith(":") && !/[*?[\]{}\\]/.test(path);
}

// `<path>/**` as the path of the folder, with a trailing slash.
function toDirectoryPath(pattern: string): string {
  return `${toSubtreePath(pattern).replace(/\/+$/, "")}/`;
}

// Folders that Codex's `:minimal` keeps readable for commands on macOS even
// when their path is denied: its Seatbelt rules follow the path denies, and
// only deny globs come after them. A leading `/private` is left out.
// https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/sandboxing/src/seatbelt_read_only_platform_defaults.sbpl
const CODEX_MINIMAL_MACOS_ROOTS = [
  "/Applications",
  "/bin",
  "/dev",
  "/etc",
  "/Library/Apple",
  "/Library/Filesystems/NetFSPlugins",
  "/Library/Preferences",
  "/opt/homebrew/lib",
  "/sbin",
  "/System",
  "/usr",
  "/var",
].map((path) => toPathSegments(path));

/**
 * Why a `"deny"` on the plain path of a `<path>/**` pattern would protect less
 * than the glob, or `undefined` when it does not. A deny glob wins over every
 * other rule, while of two path entries the more specific one wins, so a grant
 * at or below the denied folder would reopen part of it. What Codex itself
 * grants counts too: the workspace, the temp directories and `:minimal`.
 */
function plainDenyWeakness({
  pattern,
  grants,
  minimalAccess,
}: {
  pattern: string;
  grants: string[];
  minimalAccess: unknown;
}): string | undefined {
  const folder = toSubtreePath(pattern);
  const segments = toPathSegments(folder);
  const isRooted = canBeCodexFilesystemRoot(folder);
  if (isRooted && mayHoldWorkspacesOrTemp({ folder, segments })) {
    return "Codex would reopen a workspace or temp directory in it";
  }
  const grant = grants.find((path) => mayGrantBelow({ grant: path, folder }));
  if (grant !== undefined) {
    return `Codex would let the narrower rule for ${quoteValueForWarning(grant)} win`;
  }
  const isMacosReadable =
    folder.startsWith("/") &&
    minimalAccess !== "deny" &&
    CODEX_MINIMAL_MACOS_ROOTS.some(
      (root) => startsWithSegments(root, segments) || startsWithSegments(segments, root),
    );
  return isMacosReadable
    ? `on macOS, Codex's "${CODEX_MINIMAL_KEY}" rule would keep files in it readable`
    : undefined;
}

// Whether a folder is the file system root, a home directory, a parent of
// home directories, or `/tmp`. A workspace in any other denied folder cannot
// be known here.
function mayHoldWorkspacesOrTemp({
  folder,
  segments,
}: {
  folder: string;
  segments: string[];
}): boolean {
  if (segments.length === 0 || segments.includes("..")) return true;
  if (folder.startsWith("~")) return false;
  const [first = ""] = segments;
  if (first === "root" || first === "tmp") return segments.length === 1;
  return ["home", "users"].includes(first) && segments.length <= 2;
}

/**
 * Whether a grant may lie at or below a denied folder. Paths of different
 * kinds (`~/...`, absolute, workspace-relative) are compared by the part they
 * share, since rulesync cannot know where Codex resolves them; a doubtful case
 * counts as a yes, which keeps the stronger glob.
 */
function mayGrantBelow({ grant, folder }: { grant: string; folder: string }): boolean {
  if (grant.startsWith(":")) return false;
  const path = toPathSegments(toSubtreePath(grant));
  const parent = toPathSegments(folder);
  if (path.includes("..")) return true;
  if (codexPathKind(grant) === codexPathKind(folder)) return startsWithSegments(path, parent);
  // `~/keys` may hold `/home/me/keys/pub`, and `/home/me/keys` may hold
  // `~/keys/pub`.
  return (
    path.some((_, index) => startsWithSegments(path.slice(index), parent)) ||
    (path.length > 0 && parent.some((_, index) => startsWithSegments(path, parent.slice(index))))
  );
}

// The segments of a path below its anchor (`/`, a drive, `~` or the
// workspace), lowercase, because macOS and Windows ignore case. `/private` is
// dropped: on macOS `/etc`, `/tmp` and `/var` are links into it.
function toPathSegments(path: string): string[] {
  const segments = normalizeCoverageKey(path)
    .toLowerCase()
    .split(/[\\/]/)
    .filter((segment) => segment !== "" && segment !== ".");
  if (/^(?:~|[a-z]:)$/.test(segments[0] ?? "") && canBeCodexFilesystemRoot(path)) {
    return segments.slice(1);
  }
  return path.startsWith("/") && segments[0] === "private" ? segments.slice(1) : segments;
}

function startsWithSegments(path: string[], prefix: string[]): boolean {
  return prefix.every((segment, index) => path[index] === segment);
}

// Put the workspace-relative rules, if any, into the `filesystem` table.
function attachWorkspaceRootTable({
  filesystem,
  workspaceRootFilesystem,
  logger,
}: {
  filesystem: CodexFilesystem;
  workspaceRootFilesystem: CodexFilesystemRuleTable;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): void {
  if (Object.keys(workspaceRootFilesystem).length === 0) return;
  const directWorkspaceRootsAccess = filesystem[CODEX_WORKSPACE_ROOTS_KEY];
  if (isCodexFilesystemAccess(directWorkspaceRootsAccess)) {
    // Codex addresses the workspace root itself as the `"."` subpath of a
    // `:workspace_roots` table (compile_scoped_filesystem_path in
    // codex-rs/core/src/config/permissions.rs), so the direct access rule is
    // preserved there instead of being silently dropped. When an explicit
    // `"."` (or `"./"`) rule also exists, the more restrictive access wins.
    mergeIntoWorkspaceRootTable({
      workspaceRootFilesystem,
      pattern: CODEX_WORKSPACE_ROOT_SUBPATH,
      access: directWorkspaceRootsAccess,
    });
    logger?.warn(
      `"${CODEX_WORKSPACE_ROOTS_KEY}" is set as a direct filesystem access rule in the permissions alongside workspace-relative rules; it is emitted as the "${CODEX_WORKSPACE_ROOT_SUBPATH}" entry of the "${CODEX_WORKSPACE_ROOTS_KEY}" table.`,
    );
  }
  if (hasGlobstarEntry(workspaceRootFilesystem)) {
    filesystem.glob_scan_max_depth = CODEX_GLOB_SCAN_MAX_DEPTH;
  }
  filesystem[CODEX_WORKSPACE_ROOTS_KEY] = workspaceRootFilesystem;
}

function hasGlobstarEntry(table: CodexFilesystemRuleTable): boolean {
  return Object.keys(table).some((pattern) => pattern.includes("**"));
}

// Options that shape the managed profile do nothing once
// `:danger-full-access` skips it. `network_enabled: false` is the one that
// matters: the author asked for no network and gets all of it.
function warnAboutProfileOptionsWithoutSandbox({
  codexcli,
  logger,
}: {
  codexcli: PermissionsConfig["codexcli"];
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): void {
  const ignored = (["glob_scan_max_depth", "network_enabled"] as const).filter(
    (key) => codexcli?.[key] !== undefined,
  );
  if (ignored.length === 0) return;
  logger?.warn(
    `Codex CLI baseline ":danger-full-access" removes the sandbox, so ${ignored.map((key) => `"codexcli.${key}"`).join(" and ")} ${ignored.length === 1 ? "has" : "have"} no effect: commands can read every file and reach the network.`,
  );
}

// The authored profile options whose value loosens the managed profile.
function collectTrustAffectingProfileOptions(
  codexcli: Record<string, unknown> | undefined,
): TrustAffectingEntry[] {
  const entries: TrustAffectingEntry[] = [];
  if (codexcli?.network_enabled === true) {
    entries.push({
      label: "network.enabled",
      reason:
        "lets every sandboxed command reach the network without a webfetch rule, and any host while Codex's network proxy is off",
    });
  }
  const depth = codexcli?.glob_scan_max_depth;
  if (typeof depth === "number" && depth < CODEX_GLOB_SCAN_MAX_DEPTH) {
    entries.push({
      label: "filesystem.glob_scan_max_depth",
      reason: `stops looking for files that match a deny glob at depth ${depth} instead of ${CODEX_GLOB_SCAN_MAX_DEPTH}, so deeper ones can stay readable`,
    });
  }
  return entries;
}

// The `codexcli` options that live inside a Codex profile rather than at the
// top level of config.toml. A profile without `extends` has no baseline, which
// imports as such: leaving it out would have the next generate widen the
// profile to the default `:workspace`. A parent other than the extendable
// built-ins is skipped; regeneration replaces it with the managed baseline
// (with a warning).
function extractProfileOptions({
  profile,
  domainsHadUnknown,
}: CodexProfileParseResult & { profile: CodexPermissionProfile }): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  if (profile.extends === undefined) {
    options.base_permission_profile = CODEX_NO_BASE_PERMISSION_PROFILE;
  } else if (CODEX_EXTENDABLE_BASELINES.has(profile.extends)) {
    options.base_permission_profile = profile.extends;
  }

  const depth = profile.filesystem?.glob_scan_max_depth;
  const workspaceRoots = profile.filesystem?.[CODEX_WORKSPACE_ROOTS_KEY];
  // The default depth beside a `**` entry is what generate writes by itself.
  const isDefaultDepth =
    depth === CODEX_GLOB_SCAN_MAX_DEPTH &&
    isCodexFilesystemRuleTable(workspaceRoots) &&
    hasGlobstarEntry(workspaceRoots);
  // Codex refuses a depth of 0, and the permissions schema does too.
  if (Number.isSafeInteger(depth) && Number(depth) >= 1 && !isDefaultDepth) {
    options.glob_scan_max_depth = depth;
  }

  // Beside an allow domain, `enabled = true` follows from the webfetch rules.
  // Unrecognized domain values may have restricted the network, so it is not
  // imported as open either.
  const enabled = profile.network?.enabled;
  if (
    enabled === false ||
    (enabled === true && !networkHasAllowDomain(profile.network) && !domainsHadUnknown)
  ) {
    options.network_enabled = enabled;
  }
  return options;
}

function warnAboutImportedProfileOptions(override: Record<string, unknown>): void {
  const entries = collectTrustAffectingProfileOptions(override);
  if (entries.length === 0) return;
  warnWithFallback(
    undefined,
    `Codex CLI permissions: the codexcli override now carries ${entries.length} trust-affecting setting${entries.length === 1 ? "" : "s"} that 'rulesync generate' writes back as authored: ${formatTrustAffectingEntries(entries)}.`,
  );
}

// Without `glob_scan_max_depth`, Codex looks for the files a `**` deny glob
// matches at any depth, while the next generate writes the default cap (into
// any profile with a `**` workspace-root rule, the `.git` carve-out included).
function warnAboutUncappedDenyGlobs(profile: CodexPermissionProfile): void {
  const filesystem = profile.filesystem ?? {};
  if (filesystem.glob_scan_max_depth !== undefined) return;
  const workspaceRoots = filesystem[CODEX_WORKSPACE_ROOTS_KEY];
  const getsDefaultDepth =
    (isCodexFilesystemRuleTable(workspaceRoots) && hasGlobstarEntry(workspaceRoots)) ||
    (profile.extends !== undefined && profile.extends !== CODEX_READ_ONLY_BASELINE);
  const uncapped = listDeniedPaths(filesystem).filter((pattern) => pattern.includes("**"));
  if (!getsDefaultDepth || uncapped.length === 0) return;
  warnWithFallback(
    undefined,
    `Codex CLI permissions: the imported profile denies ${uncapped
      .slice(0, DENY_WARNING_PATH_LIMIT)
      .map((pattern) => quoteValueForWarning(pattern))
      .join(
        ", ",
      )} at any depth, because it sets no "glob_scan_max_depth". The next 'rulesync generate' writes glob_scan_max_depth = ${CODEX_GLOB_SCAN_MAX_DEPTH}, so deeper files would become readable. Set "codexcli.glob_scan_max_depth" to a larger value to keep them denied.`,
  );
}

// The paths and patterns a filesystem table denies, nested tables included.
function listDeniedPaths(filesystem: CodexFilesystem): string[] {
  return Object.entries(filesystem).flatMap(([pattern, access]) => {
    if (access === "deny" || access === "none") {
      return [pattern];
    }
    return isCodexFilesystemRuleTable(access)
      ? Object.entries(access).flatMap(([subpath, subAccess]) =>
          subAccess === "deny" || subAccess === "none" ? [subpath] : [],
        )
      : [];
  });
}

/** How many denied paths a warning lists before summarizing. */
const DENY_WARNING_PATH_LIMIT = 10;

/**
 * Warn, when generating on Windows, that a profile with a filesystem `deny`
 * entry can make Codex CLI hang there (dyoshikawa/rulesync#4089: `codex exec`
 * hangs with any deny and completes without one). This is likely
 * openai/codex#53537: a profile without full-disk access, which any deny
 * implies, makes Codex start its filesystem sandbox helper, and Codex reads
 * the helper's answer with no timeout. Upstream has not confirmed what the
 * main process waits on, and no fix has shipped as of Codex 0.174.0. The hang
 * has only been observed on Windows, so other platforms are not warned. The
 * profile itself is valid, so it is still written. With a legacy
 * `sandbox_mode` / `sandbox_workspace_write` override Codex ignores the
 * profile, and a deprecation warning already says so, so this one is skipped.
 */
function warnAboutWindowsFilesystemDeny({
  filesystem,
  config,
  logger,
}: {
  filesystem: CodexFilesystem;
  config: PermissionsConfig;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): void {
  if (process.platform !== "win32") {
    return;
  }
  if (
    config.codexcli?.sandbox_mode !== undefined ||
    config.codexcli?.sandbox_workspace_write !== undefined
  ) {
    return;
  }
  const denied = listDeniedPaths(filesystem);
  if (denied.length === 0) {
    return;
  }
  const listed = denied
    .slice(0, DENY_WARNING_PATH_LIMIT)
    .map((pattern) => quoteValueForWarning(pattern))
    .join(", ");
  const more =
    denied.length > DENY_WARNING_PATH_LIMIT
      ? ` and ${denied.length - DENY_WARNING_PATH_LIMIT} more`
      : "";
  logger?.warn(
    `Codex CLI on Windows has been seen to hang indefinitely (\`codex exec\` prints nothing after "Reading additional input from stdin...") when the active permission profile has a filesystem "deny" entry, likely openai/codex#53537 (Codex waits for its filesystem sandbox helper with no timeout). The generated "${RULESYNC_PROFILE_NAME}" profile denies ${listed}${more} (a path "ask", which Codex cannot prompt for, and a deny or ask in the all-tools "*" category are written as "deny" too). If Codex hangs, leave those denies out for Codex CLI only with a "codexcli.permission" block, or start Codex with \`-c 'default_permissions=":workspace"'\` (PowerShell quoting), which drops the whole "${RULESYNC_PROFILE_NAME}" profile, including the ".git" write carve-out and network domains. Either way the listed paths are no longer protected from Codex.`,
  );
}

function addCodexFilesystemRules({
  categoryRules,
  hasBaseProfile,
  filesystem,
  workspaceRootFilesystem,
  logger,
}: {
  categoryRules: Partial<Record<"read" | "edit" | "write", Record<string, PermissionAction>>>;
  hasBaseProfile: boolean;
  filesystem: CodexFilesystem;
  workspaceRootFilesystem: CodexFilesystemRuleTable;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): void {
  // Codex has a single access level per path (deny < read < write), so rules
  // for the same pattern across the canonical read/edit/write categories are
  // merged instead of last-category-wins overwriting (e.g. `read: allow` +
  // `write: deny` emits `"read"`, not `"deny"`).
  const normalizedCategoryRules = normalizeWorkspaceRelativeCategoryRules({
    categoryRules,
    logger,
  });
  for (const rule of mergeFilesystemCategoryRules({
    categoryRules: normalizedCategoryRules,
    hasBaseProfile,
    logger,
  })) {
    const access = normalizeCodexFilesystemAccess({
      pattern: rule.pattern,
      access: rule.access,
      writeRestriction: rule.writeRestriction,
      logger,
    });
    if (access === undefined) {
      continue;
    }

    if (access === "read" && rule.writeRestriction === "ask") {
      logger?.warn(
        `Codex CLI cannot express "ask" for filesystem write permissions: pattern ${quoteValueForWarning(rule.pattern)} will be emitted as read-only.`,
      );
    }
    // Only warn when the read side was unspecified: an explicit `read: allow`
    // on the same pattern already asks for exactly Codex's `"read"` level.
    if (access === "read" && rule.writeRestriction === "deny" && rule.readUnspecified) {
      logger?.warn(
        `Codex CLI maps a write-side deny to read-only access: pattern ${quoteValueForWarning(rule.pattern)} will be emitted as "read". A broader read deny may be overridden by this more-specific path.`,
      );
    }

    addFilesystemRule({
      filesystem,
      workspaceRootFilesystem,
      pattern: rule.pattern,
      access,
      logger,
    });
  }
}

// Fill in the default `.git` carve-out after the user's rules so a
// user-specified value for the same key always wins. Suppressed by an
// explicit `codexcli.git_write_rules: false`, and also skipped when:
// - the baseline is `:read-only` — the carve-out would grant `.git` write
//   access inside a sandbox the user explicitly chose to keep read-only, and
//   git workflows that need it are not expected there; or
// - the profile has no baseline ("none") — it is meant to hold only what the
//   user listed, so `.git` write access has to be listed too; or
// - the user authored a direct `":workspace_roots"` string rule — that is an
//   explicit access decision for the whole workspace tree (e.g. a blanket
//   deny), and injecting defaults would force the string rule to be replaced
//   by a rule table; or
// - `.git` is covered by a broader restrictive entry of the generated
//   `:workspace_roots` table (e.g. `"**" = "deny"` from `read: { "**": "deny" }`,
//   or `"." = "read"` from `edit: { ".": "deny" }`) — Codex resolves the more
//   specific `.git/**` entry with priority, so the carve-out would silently
//   reopen `.git` under that restriction. The decision reads only the emitted
//   table, so a generate -> import -> generate round trip reaches the same
//   result. `:root` and `/**` do not count here: they are not table entries,
//   and the `:workspace` baseline re-grants the workspace above them, so
//   `.git` still needs the carve-out; or
// - a deny (or an ask other than the catch-all, which is the documented
//   default idiom) under the all-tools `*` category reaches inside
//   `.git` (`{"*": {"*": "deny"}}`, `{"*": {".git/hooks/**": "deny"}}`,
//   `{"*": {".g*": "deny"}}`). Codex has no all-tools rule, so such a
//   restriction may be written nowhere in the profile, and the carve-out
//   would grant write access to it (`.git/hooks` writable is code execution
//   on the next git command). A pattern counts when its first path segment
//   (after any leading `./`, `/` or `**/`) matches `.git` — so every
//   restriction spelled inside `.git` does, whatever it names there — or when
//   it matches, the way every `*` restriction is matched (a `*` crosses `/`),
//   one of the concrete paths in `GIT_WRITTEN_PATHS`. Both compare
//   case-insensitively, since `.GIT` names the same directory on macOS and
//   Windows, and a pattern spelled with `\` separators is checked with `/`
//   as well. A broad pattern that only overlaps
//   `.git/**` in theory (`*.env`, `**/*.pem`, `*secret*`) matches none of them
//   and keeps the carve-out; a command (a pattern with whitespace) names no
//   path and is left out.
function applyDefaultGitWriteRules({
  config,
  filesystem,
  workspaceRootFilesystem,
  logger,
}: {
  config: PermissionsConfig;
  filesystem: CodexFilesystem;
  workspaceRootFilesystem: CodexFilesystemRuleTable;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): void {
  if (config.codexcli?.git_write_rules === false) {
    return;
  }
  const basePermissionProfile = config.codexcli?.base_permission_profile;
  if (
    basePermissionProfile === CODEX_READ_ONLY_BASELINE ||
    basePermissionProfile === CODEX_NO_BASE_PERMISSION_PROFILE
  ) {
    return;
  }
  if (typeof filesystem[CODEX_WORKSPACE_ROOTS_KEY] === "string") {
    return;
  }
  const allToolsRestriction = restrictedByAllToolsCategory(config);
  for (const [pattern, access] of Object.entries(CODEX_GIT_WRITE_RULES)) {
    if (workspaceRootFilesystem[pattern] !== undefined) {
      continue;
    }
    if (allToolsRestriction !== undefined) {
      logger?.warn(
        `Skipping the default Codex CLI ${quoteValueForWarning(pattern)} = "${access}" carve-out: the all-tools '*' rule "${allToolsRestriction}" restricts paths in ".git", which the carve-out would reopen. To keep it, author read and edit allows for ${quoteValueForWarning(pattern)}; to silence this warning, set codexcli.git_write_rules to false.`,
      );
      continue;
    }
    if (isRestrictedInWorkspaceRootTable({ pattern, table: workspaceRootFilesystem })) {
      logger?.warn(
        `Skipping the default Codex CLI ${quoteValueForWarning(pattern)} = "${access}" carve-out: ".git" is covered by a broader workspace-relative deny or read-only rule, which the carve-out would reopen. To keep it, author read and edit allows for ${quoteValueForWarning(pattern)}; to silence this warning, set codexcli.git_write_rules to false.`,
      );
      continue;
    }
    workspaceRootFilesystem[pattern] = access;
  }
}

// Concrete paths git writes in a repository, which an all-tools `*`
// restriction must not match for the default `.git` carve-out to be emitted.
// They back up `namesGitDirectory` for a pattern whose first segment is not
// itself a `.git` spelling but can still reach inside it.
const GIT_WRITTEN_PATHS = [
  ".git",
  ".git/index",
  ".git/HEAD",
  ".git/config",
  ".git/config.worktree",
  // cspell:disable-next-line
  ".git/COMMIT_EDITMSG",
  ".git/FETCH_HEAD",
  ".git/ORIG_HEAD",
  ".git/packed-refs",
  ".git/objects/ab/cdef0123",
  ".git/refs/heads/main",
  ".git/hooks/pre-commit",
  ".git/logs/HEAD",
  ".git/info/exclude",
  ".git/modules/sub/hooks/pre-commit",
  ".git/worktrees/wt/HEAD",
  ".git/lfs/objects/ab/cd",
].map((path) => path.toLowerCase());

// Whether a lowercased `*` path pattern starts at the `.git` directory: with a
// leading `./`, `/` or any `**/` removed, its first segment matches `.git`
// (`.git`, `.git/hooks`, `.g*/x`, `**/.git/**`, and the catch-alls `*`, `**`).
function namesGitDirectory(pattern: string): boolean {
  const stripped = pattern.replace(/^\.?\//, "").replace(/^(?:\*\*\/)+/, "");
  const firstSegment = stripped.split("/")[0] ?? "";
  return firstSegment !== "" && matchesGlob(firstSegment, ".git");
}

// The first deny (or non-catch-all ask) path pattern under the all-tools `*`
// category that reaches inside `.git`; see applyDefaultGitWriteRules.
function restrictedByAllToolsCategory(config: PermissionsConfig): string | undefined {
  return Object.entries(
    lookupOwn({ record: config.permission, key: ALL_TOOLS_PERMISSION_CATEGORY }) ?? {},
  )
    .filter(
      ([pattern, action]) =>
        !/\s/.test(pattern) &&
        (action === "deny" || (action === "ask" && pattern !== CATCH_ALL_PATTERN)),
    )
    .map(([pattern]) => pattern)
    .find((pattern) => {
      const lowered = pattern.toLowerCase();
      return carveOutCheckSpellings(lowered).some((spelling) => {
        if (namesGitDirectory(spelling)) return true;
        const matches = createShadowingRestrictionsTest([
          { pattern: spelling.replace(/^\.?\//, ""), fromAllToolsCategory: true },
        ]);
        return GIT_WRITTEN_PATHS.some((path) => matches(path).length > 0);
      });
    });
}

// The spellings of a restricting pattern the `.git` carve-out decision checks:
// the pattern itself and, for a Windows-style spelling (`.git\hooks\**`), the
// same pattern with `/` in place of every `\`. Reading a `\` escape as a
// separator only adds patterns that count as restricting `.git`, which keeps
// the decision on the safe side.
function carveOutCheckSpellings(pattern: string): string[] {
  const slashed = pattern.replaceAll("\\", "/");
  return slashed === pattern ? [pattern] : [pattern, slashed];
}

// Whether the most specific other entry of a `:workspace_roots` table that
// covers `pattern` is restrictive (`deny` or `read`). Shared by generation
// (applyDefaultGitWriteRules) and import so both reach the same decision.
function isRestrictedInWorkspaceRootTable({
  pattern,
  table,
}: {
  pattern: string;
  table: CodexFilesystemRuleTable;
}): boolean {
  const readRules: Record<string, PermissionAction> = {};
  for (const [tablePattern, access] of Object.entries(table)) {
    if (tablePattern === pattern) {
      continue;
    }
    if (access === "write") {
      readRules[tablePattern] = "allow";
      continue;
    }
    // A restrictive entry is also read with `/` separators (see
    // carveOutCheckSpellings); a granting one is left as written, so the
    // normalization can only add restrictions.
    for (const spelling of carveOutCheckSpellings(tablePattern)) {
      if (spelling === pattern) {
        // `.git\**` = "deny" restricts the very path the carve-out names.
        return true;
      }
      readRules[spelling] = "deny";
    }
  }
  return isCoveredByReadRestriction({ pattern, readRules });
}

function convertCodexProfileToRulesync({
  profile,
}: {
  profile: CodexPermissionProfile | undefined;
}): PermissionsConfig {
  const permission: PermissionsConfig["permission"] = {};

  if (profile?.filesystem) {
    permission.read = {};
    permission.edit = {};
    const toAuthoredPattern = createAuthoredPatternReader(profile.filesystem);
    for (const [pattern, access] of Object.entries(profile.filesystem)) {
      // `:minimal` is the always-emitted fixed baseline and is not user-managed, so it is not
      // imported into rulesync's model (it would otherwise pollute it and is re-added on every
      // export). Every other special path such as `:root`, `:tmpdir`, and `:slash_tmp` is a
      // user-managed access rule and flows through addRulesyncFilesystemRule like any other
      // filesystem pattern, so it round-trips through the model without relying on an existing
      // config file.
      if (pattern === CODEX_MINIMAL_KEY) {
        continue;
      }

      if (isCodexFilesystemAccess(access)) {
        addRulesyncFilesystemRule(permission, toAuthoredPattern(pattern, access), access);
        continue;
      }

      if (isCodexFilesystemRuleTable(access)) {
        for (const [nestedPattern, nestedAccess] of Object.entries(access)) {
          // The default-emitted `.git` carve-out is, like `:minimal`, not
          // user-managed: importing it would leak a Codex-specific rule into
          // the shared canonical model (and other tools' outputs), and it is
          // re-added on every export anyway. Only the exact default
          // pattern/value pair is skipped — a customized value (e.g.
          // `".git/**" = "read"`) imports normally. So does the default pair
          // when the rest of the table restricts `.git`: generation would not
          // re-add it there, so it must have been authored by the user. The
          // same goes for a profile without a baseline, which never gets it.
          if (
            pattern === CODEX_WORKSPACE_ROOTS_KEY &&
            profile.extends !== undefined &&
            CODEX_GIT_WRITE_RULES[nestedPattern] === nestedAccess &&
            !isRestrictedInWorkspaceRootTable({ pattern: nestedPattern, table: access })
          ) {
            continue;
          }
          // A `"."` table key (the workspace root itself) imports as the
          // portable canonical `"."` pattern, not as the Codex-only
          // `:workspace_roots` special path: other tools do not understand
          // `:workspace_roots`, and generation already emits a direct
          // `:workspace_roots` rule as this same `"."` entry.
          addRulesyncFilesystemRule(
            permission,
            toAuthoredPattern(nestedPattern, nestedAccess),
            nestedAccess,
          );
        }
      }
    }
  }

  // Codex treats a missing `enabled` as restricted (same as false). Rulesync itself emits
  // deny-only domain sets without `enabled`, so deny entries are always imported, but allow
  // entries are imported only when the network is explicitly enabled —
  // otherwise regeneration would add `enabled = true` and activate a grant Codex never had.
  if (profile?.network) {
    const networkEnabled = profile.network.enabled === true;
    const domainEntries = profile.network.domains ? Object.entries(profile.network.domains) : [];
    const importedEntries = domainEntries.filter(([, value]) => value === "deny" || networkEnabled);
    if (importedEntries.length > 0) {
      permission.webfetch = {};
      for (const [domain, value] of importedEntries) {
        permission.webfetch[domain] = value;
      }
    }
    // `enabled = true` without an allow domain imports as
    // `codexcli.network_enabled` (see extractProfileOptions), not as a
    // `webfetch: { "*": "allow" }` that every other tool would receive.
  }

  return { permission };
}

// Read back what writeSubtreesAsPaths wrote: a denied folder with a trailing
// slash and a grant on the file system root become `<path>/**` again. A path
// that generate would not write that way was written by hand and stays as it is,
// and so does any path without a trailing slash, which may name a file.
function createAuthoredPatternReader(
  filesystem: CodexFilesystem,
): (pattern: string, access: CodexFilesystemAccess) => string {
  const workspaceRoots = filesystem[CODEX_WORKSPACE_ROOTS_KEY];
  const grants = listGrantedPaths(
    filesystem,
    isCodexFilesystemRuleTable(workspaceRoots) ? workspaceRoots : {},
  );
  const minimalAccess = filesystem[CODEX_MINIMAL_KEY];
  return (pattern, access) => {
    if (!pattern.endsWith("/")) return pattern;
    const subtree = `${pattern}**`;
    if (access === "read" || access === "write") {
      return /^(?:[A-Za-z]:)?\/$/.test(pattern) ? subtree : pattern;
    }
    return isPlainSubtree(subtree) &&
      plainDenyWeakness({ pattern: subtree, grants, minimalAccess }) === undefined
      ? subtree
      : pattern;
  };
}

function toCodexProfile(value: unknown): CodexProfileParseResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { profile: undefined, domainsHadUnknown: false };
  }
  const table = toMutableTable(value);
  const filesystem = toFilesystemRecord(table.filesystem);
  const networkRaw = toMutableTable(table.network);
  const { record: domains, hadUnknownEntries: domainsHadUnknown } = toDomainRecordResult(
    networkRaw.domains,
  );
  const unixSockets = toStringRecord(networkRaw.unix_sockets);

  const network: CodexNetwork = {
    ...(typeof networkRaw.enabled === "boolean" ? { enabled: networkRaw.enabled } : {}),
    ...(typeof networkRaw.mode === "string" ? { mode: networkRaw.mode } : {}),
    ...(domains ? { domains } : {}),
    ...(unixSockets ? { unix_sockets: unixSockets } : {}),
  };
  const hasNetwork = Object.keys(network).length > 0;

  const profile: CodexPermissionProfile = {
    ...(typeof table.description === "string" ? { description: table.description } : {}),
    ...(typeof table.extends === "string" ? { extends: table.extends } : {}),
    ...(filesystem ? { filesystem } : {}),
    ...(hasNetwork ? { network } : {}),
  };

  return { profile, domainsHadUnknown };
}

// Surface warnings for existing profile state that fromRulesyncPermissions preserves
// as-is (network.enabled, network.mode, network.unix_sockets, extends, and unrecognized
// domain entries) rather than silently carrying it forward.
function warnAboutPreservedProfileState({
  existingProfile,
  newProfile,
  existingDomainsHadUnknown,
  logger,
}: {
  existingProfile: CodexPermissionProfile | undefined;
  newProfile: CodexPermissionProfile;
  existingDomainsHadUnknown: boolean;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): void {
  // Also fires when the existing profile has NO `extends` at all (older
  // rulesync versions and hand-written profiles emitted none): introducing the
  // `:workspace` baseline broadens the profile's grants, so it must never
  // happen silently. Once regenerated, `extends` matches and the warning stops.
  if (existingProfile !== undefined && existingProfile.extends !== newProfile.extends) {
    logger?.warn(
      `Existing "extends" value "${existingProfile.extends ?? "(none)"}" will be replaced by Rulesync-managed "${newProfile.extends ?? "(none)"}".`,
    );
  }
  warnAboutPreservedNetworkState({ existingProfile, newProfile, logger });
  if (existingDomainsHadUnknown) {
    logger?.warn(
      `Existing "network.domains" contained unrecognized values. These entries were skipped and will not be imported.`,
    );
  }
}

// The existing profile without an `enabled = true` that is not in force: when
// `default_permissions` selects a built-in, the profile left beside it opens
// nothing, but this generate selects it again, and preserving the switch would
// open the network then.
function withoutInactiveNetworkSwitch({
  existingProfile,
  newProfile,
  defaultPermissions,
  logger,
}: {
  existingProfile: CodexPermissionProfile | undefined;
  newProfile: CodexPermissionProfile;
  defaultPermissions: unknown;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): CodexPermissionProfile | undefined {
  if (
    existingProfile?.network?.enabled !== true ||
    typeof defaultPermissions !== "string" ||
    !CODEX_SELECTABLE_BASELINES.has(defaultPermissions)
  ) {
    return existingProfile;
  }
  if (newProfile.network?.enabled === undefined) {
    logger?.warn(
      `Not preserving "network.enabled = true" of the existing "${RULESYNC_PROFILE_NAME}" profile: default_permissions selected ${quoteValueForWarning(defaultPermissions)}, so it was not in force, and this generate selects the profile. Set "codexcli.network_enabled" to true to open the network.`,
    );
  }
  const { enabled: _enabled, ...network } = existingProfile.network;
  return { ...existingProfile, network };
}

// An allow domain in a profile's network table is the signature of
// rulesync-managed output: rulesync itself writes `enabled = true` exactly
// when the canonical model contains a webfetch allow rule. Its presence means
// the existing `enabled` value is not a user-authored setting to preserve.
function networkHasAllowDomain(network: CodexNetwork | undefined): boolean {
  return Object.values(network?.domains ?? {}).some((action) => action === "allow");
}

// Whether a config table turns Codex's network proxy on through
// `features.network_proxy`: a boolean, or a table whose `enabled` decides (the
// feature is off by default).
// Answers `undefined` when the table does not set it, so a lower config layer
// decides.
// https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/features/src/lib.rs
function readCodexNetworkProxySetting(config: UnknownTable): boolean | undefined {
  const features = config.features;
  if (!isRecord(features)) return undefined;
  const networkProxy = features.network_proxy;
  if (typeof networkProxy === "boolean") return networkProxy;
  // A table without `enabled` leaves the decision to a lower layer, as Codex
  // merges config tables key by key.
  if (isRecord(networkProxy) && typeof networkProxy.enabled === "boolean") {
    return networkProxy.enabled;
  }
  return undefined;
}

// The user layer (`~/.codex/config.toml`) under a project config. A missing or
// unparsable file sets nothing.
async function readCodexUserConfig(): Promise<UnknownTable> {
  const content = await readFileContentOrNull(
    join(getHomeDirectory(), CODEXCLI_DIR, CODEXCLI_MCP_FILE_NAME),
  );
  if (content === null) return {};
  try {
    return toMutableTable(smolToml.parse(content));
  } catch {
    return {};
  }
}

// Codex enforces a profile's `network.domains` only through its network proxy,
// which `network.enabled = true` does not start: without
// `features.network_proxy` (or an administrator-managed proxy) commands reach
// every domain directly. A profile whose only entry is the `"*" = "allow"`
// grant restricts nothing either way, so it is not reported.
// https://learn.chatgpt.com/docs/permissions
async function warnAboutUnenforcedNetworkDomains({
  profile,
  existing,
  global,
  logger,
}: {
  profile: CodexPermissionProfile;
  existing: UnknownTable;
  global: boolean;
  logger?: Logger;
}): Promise<void> {
  if (profile.network?.enabled !== true) return;
  const restrictive = Object.entries(profile.network.domains ?? {}).filter(
    ([domain, action]) => !(domain === GLOBAL_WILDCARD_DOMAIN && action === "allow"),
  );
  if (restrictive.length === 0) return;
  // A project config overrides the user config key by key, so the user layer
  // only decides when the project does not set the feature.
  const proxyEnabled =
    readCodexNetworkProxySetting(existing) ??
    (global ? undefined : readCodexNetworkProxySetting(await readCodexUserConfig()));
  if (proxyEnabled === true) return;
  const configFile = global ? "~/.codex/config.toml" : ".codex/config.toml";
  logger?.warn(
    `Codex CLI enforces the network domain rules of the "${RULESYNC_PROFILE_NAME}" permission profile only while its network proxy runs, and "network.enabled = true" does not start it, so commands can still reach any domain. Set "features.network_proxy = true" in ${configFile}${global ? "" : " (or in ~/.codex/config.toml)"}, or have an administrator start the proxy through [experimental_network] in requirements.toml.`,
  );
}

/** How many inherited grants the user-level profile warning lists. */
const INHERITED_GRANT_WARNING_LIMIT = 10;

// The read and write entries of a user-level profile that stay in force in a
// project profile of the same name, because the project does not set the same
// key. Codex merges the two tables key by key, one level into a path's own
// table (`":workspace_roots"`), and a value of the other kind replaces it.
function listInheritedFilesystemGrants({
  user,
  project,
}: {
  user: CodexFilesystem;
  project: CodexFilesystem;
}): string[] {
  const isGrant = (access: unknown) => access === "read" || access === "write";
  return Object.entries(user).flatMap(([path, value]) => {
    const own = project[path];
    if (!isCodexFilesystemRuleTable(value)) {
      return isGrant(value) && own === undefined
        ? [`${quoteValueForWarning(path)} = "${String(value)}"`]
        : [];
    }
    if (own !== undefined && !isCodexFilesystemRuleTable(own)) return [];
    return Object.entries(value).flatMap(([subpath, access]) =>
      isGrant(access) && own?.[subpath] === undefined
        ? [`${quoteValueForWarning(path)}.${quoteValueForWarning(subpath)} = "${access}"`]
        : [],
    );
  });
}

// Codex merges profiles of the same name across config layers, and a project
// config cannot unset an inherited key: a user-level "rulesync" profile gives
// its `extends` (which a `--global` generate writes by default) and its
// filesystem grants back to a project profile meant to hold only what the
// project lists.
// https://learn.chatgpt.com/docs/permissions
async function warnAboutGrantsFromUserConfig({
  profile,
  logger,
}: {
  profile: CodexPermissionProfile;
  logger?: Logger;
}): Promise<void> {
  if (profile.extends !== undefined) return;
  const userPermissions = toMutableTable((await readCodexUserConfig()).permissions);
  const { profile: userProfile } = toCodexProfile(userPermissions[RULESYNC_PROFILE_NAME]);
  const grants = listInheritedFilesystemGrants({
    user: userProfile?.filesystem ?? {},
    project: profile.filesystem ?? {},
  });
  if (grants.length > 0) {
    const listed = grants.slice(0, INHERITED_GRANT_WARNING_LIMIT).join(", ");
    const more =
      grants.length > INHERITED_GRANT_WARNING_LIMIT
        ? ` and ${grants.length - INHERITED_GRANT_WARNING_LIMIT} more`
        : "";
    logger?.warn(
      `The "${RULESYNC_PROFILE_NAME}" permission profile in ~/.codex/config.toml grants ${listed}${more}, and Codex merges it with the project's profile of the same name, so ${grants.length === 1 ? "this grant stays" : "these grants stay"} in force in the project although "codexcli.base_permission_profile" is "${CODEX_NO_BASE_PERMISSION_PROFILE}". Remove ${grants.length === 1 ? "it" : "them"} from the user-level profile, or deny the same paths in the project.`,
    );
  }
  if (userProfile?.extends === undefined) return;
  logger?.warn(
    `The "${RULESYNC_PROFILE_NAME}" permission profile in ~/.codex/config.toml extends ${quoteValueForWarning(userProfile.extends)}, and Codex merges it with the project's profile of the same name, so the project profile still gets that base although "codexcli.base_permission_profile" is "${CODEX_NO_BASE_PERMISSION_PROFILE}". Remove "extends" from the user-level profile, or generate it with the same setting.`,
  );
}

// Surfaces what happens to an existing `network.enabled` on regeneration:
// preserved (mirrors the condition in mergeWithExistingProfile) or replaced
// by a managed `enabled = true` derived from a canonical allow domain.
function warnAboutNetworkEnabledState({
  existingProfile,
  newProfile,
  logger,
}: {
  existingProfile: CodexPermissionProfile | undefined;
  newProfile: CodexPermissionProfile;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): void {
  if (
    existingProfile?.network?.enabled !== undefined &&
    newProfile.network?.enabled === undefined &&
    !networkHasAllowDomain(existingProfile.network)
  ) {
    logger?.warn(
      `Preserving existing "network.enabled" from config. Review this value manually as it may enable network access beyond the Rulesync-managed domain rules.${existingProfile.network.enabled ? ' To turn the network off, set "codexcli.network_enabled" to false.' : ""}`,
    );
  }
  if (existingProfile?.network?.enabled === false && newProfile.network?.enabled === true) {
    logger?.warn(
      `Existing "network.enabled = false" will be replaced by Rulesync-managed "enabled = true" because ${networkHasAllowDomain(newProfile.network) ? "the canonical model contains an allow domain" : '"codexcli.network_enabled" is true'}.`,
    );
  }
}

// Network settings are user territory (see mergeWithExistingProfile), so the
// preserved values are surfaced instead of being carried forward silently.
function warnAboutPreservedNetworkState({
  existingProfile,
  newProfile,
  logger,
}: {
  existingProfile: CodexPermissionProfile | undefined;
  newProfile: CodexPermissionProfile;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): void {
  if (existingProfile?.network?.unix_sockets !== undefined) {
    logger?.warn(
      `Preserving existing "network.unix_sockets" from config. Review these entries manually as they may grant broad system access.`,
    );
  }
  warnAboutNetworkEnabledState({ existingProfile, newProfile, logger });
  if (existingProfile?.network?.mode !== undefined) {
    logger?.warn(
      `Preserving existing "network.mode" from config. Review this value manually as it may grant broader network access than the Rulesync-managed domain rules.`,
    );
  }
}

// Keys of the rulesync-managed `permissions.rulesync` profile that the
// canonical model (re)computes or explicitly carries forward on every
// generation. Everything else inside the profile table — and, one level down,
// inside its `network` table (e.g. Codex's proxy/SOCKS/MITM keys such as
// `proxy_url`, `enable_socks5`, `mitm`) — is not modeled by rulesync and must
// survive a regeneration untouched.
const MANAGED_PROFILE_KEYS: ReadonlySet<string> = new Set<keyof CodexPermissionProfile>([
  "description",
  "extends",
  "filesystem",
  "network",
]);
const MANAGED_NETWORK_KEYS: ReadonlySet<string> = new Set<keyof CodexNetwork>([
  "enabled",
  "mode",
  "domains",
  "unix_sockets",
]);

/**
 * Re-attach the keys of the existing rulesync profile that rulesync does not
 * manage. The managed keys always come from `profile` (the freshly computed
 * merge result); unmanaged siblings — at the profile level and inside the
 * `network` table — are preserved verbatim from the existing config so a
 * regeneration never deletes user-authored Codex settings.
 */
function preserveUnmanagedProfileKeys({
  rawExistingProfile,
  profile,
  logger,
}: {
  rawExistingProfile: unknown;
  profile: CodexPermissionProfile;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): UnknownTable {
  const rawProfileTable = toMutableTable(rawExistingProfile);
  const profileExtras = Object.fromEntries(
    Object.entries(rawProfileTable).filter(([key]) => !MANAGED_PROFILE_KEYS.has(key)),
  );
  const rawNetworkTable = toMutableTable(rawProfileTable.network);
  const networkExtras = Object.fromEntries(
    Object.entries(rawNetworkTable).filter(([key]) => !MANAGED_NETWORK_KEYS.has(key)),
  );

  // Mirror warnAboutPreservedProfileState: security-relevant keys rulesync
  // carries forward verbatim (e.g. network proxy settings) should be visible,
  // not silent.
  const preservedKeyNames = [
    ...Object.keys(profileExtras),
    ...Object.keys(networkExtras).map((key) => `network.${key}`),
  ];
  if (preservedKeyNames.length > 0) {
    logger?.warn(
      `Preserving unmanaged keys in the "${RULESYNC_PROFILE_NAME}" permissions profile: ${preservedKeyNames.join(", ")}. Review them manually; rulesync carries them forward verbatim.`,
    );
  }

  const result: UnknownTable = { ...profileExtras, ...profile };
  const mergedNetwork = { ...networkExtras, ...profile.network };
  if (Object.keys(mergedNetwork).length > 0) {
    result.network = mergedNetwork;
  }
  return result;
}

function mergeWithExistingProfile({
  newProfile,
  existingProfile,
}: {
  newProfile: CodexPermissionProfile;
  existingProfile: CodexPermissionProfile | undefined;
}): CodexPermissionProfile {
  if (!existingProfile) return newProfile;

  const mergedNetwork: CodexNetwork = { ...newProfile.network };
  // Network settings are user territory: rulesync only sets `enabled = true`
  // itself when the canonical model has an allow domain, so a user-authored
  // `enabled` (e.g. `enabled = true` to reach the SSH agent socket, see the
  // FAQ) is preserved whenever the freshly computed profile does not set one.
  // Exception: when the existing profile carries an allow domain, its
  // `enabled` is rulesync's own output (the managed-domains signature), not a
  // user decision. Preserving it after the user removed the webfetch allow
  // rules would drop the domains but keep `enabled = true` — turning a
  // scoped grant into unrestricted network access instead of falling back to
  // Codex's restricted default.
  if (
    existingProfile.network?.enabled !== undefined &&
    mergedNetwork.enabled === undefined &&
    !networkHasAllowDomain(existingProfile.network)
  ) {
    mergedNetwork.enabled = existingProfile.network.enabled;
  }
  if (existingProfile.network?.mode !== undefined && mergedNetwork.mode === undefined) {
    mergedNetwork.mode = existingProfile.network.mode;
  }
  if (
    existingProfile.network?.unix_sockets !== undefined &&
    mergedNetwork.unix_sockets === undefined
  ) {
    mergedNetwork.unix_sockets = existingProfile.network.unix_sockets;
  }
  const hasNetwork = Object.keys(mergedNetwork).length > 0;

  // convertRulesyncToCodexProfile never sets description, so the existing value wins.
  const description = newProfile.description ?? existingProfile.description;

  // newProfile.filesystem is authoritative: it always includes the `:minimal` baseline and, since
  // every other special path (`:root`, `:tmpdir`, `:slash_tmp`) now round-trips through the
  // rulesync model, it already carries the user-managed values. We deliberately do NOT overlay
  // baseline keys from the existing config, which would re-introduce stale values the user
  // intentionally removed from `.rulesync/permissions.jsonc`.
  const mergedFilesystem = newProfile.filesystem;

  return {
    ...(description !== undefined ? { description } : {}),
    ...(newProfile.extends !== undefined ? { extends: newProfile.extends } : {}),
    ...(mergedFilesystem ? { filesystem: mergedFilesystem } : {}),
    ...(hasNetwork ? { network: mergedNetwork } : {}),
  };
}

function addFilesystemRule({
  filesystem,
  workspaceRootFilesystem,
  pattern,
  access,
  logger,
}: {
  filesystem: CodexFilesystem;
  workspaceRootFilesystem: CodexFilesystemRuleTable;
  pattern: string;
  access: CodexFilesystemAccess;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): void {
  if (pattern.trim() === "") {
    logger?.warn("Skipping empty pattern in filesystem permissions.");
    return;
  }

  if (canBeCodexFilesystemRoot(pattern)) {
    filesystem[pattern] = access;
    return;
  }

  mergeIntoWorkspaceRootTable({ workspaceRootFilesystem, pattern, access });
}

// Rewrite workspace-relative canonical patterns into the `:workspace_roots`
// subpath form Codex accepts BEFORE the read/edit/write categories are
// merged, so rules that differ only by a leading `./` (e.g. `read: "src/**"`
// + `edit: "./src/**"`) meet on one key instead of silently shadowing each
// other. Within one category, patterns that collapse onto the same key keep
// the more restrictive action. Patterns Codex would reject (see
// toWorkspaceRootSubpath) are dropped with a warning. Absolute, drive, `~`,
// and special-path patterns are left untouched.
function normalizeWorkspaceRelativeCategoryRules({
  categoryRules,
  logger,
}: {
  categoryRules: Partial<Record<"read" | "edit" | "write", Record<string, PermissionAction>>>;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): Partial<Record<"read" | "edit" | "write", Record<string, PermissionAction>>> {
  const result: Partial<Record<"read" | "edit" | "write", Record<string, PermissionAction>>> = {};
  for (const category of ["read", "edit", "write"] as const) {
    const rules = categoryRules[category];
    if (rules === undefined) {
      continue;
    }
    const normalized: Record<string, PermissionAction> = {};
    for (const [pattern, action] of Object.entries(rules)) {
      const key =
        pattern.trim() === "" || canBeCodexFilesystemRoot(pattern)
          ? pattern
          : toWorkspaceRootSubpath(pattern);
      if (key === undefined) {
        logger?.warn(
          `Skipping Codex CLI ${category} filesystem entry for workspace-relative pattern ${quoteValueForWarning(pattern)}: Codex rejects a ":workspace_roots" subpath containing a ".." segment or an empty leading segment and would refuse the whole config, so the rule is dropped entirely — even a deny — and the path is NOT protected by the generated profile. Use a normalized relative path instead.`,
        );
        continue;
      }
      if (isStricterAction({ action, existing: normalized[key] })) {
        normalized[key] = action;
      }
    }
    result[category] = normalized;
  }
  return result;
}

// Codex's `relative_subpath` (codex-rs/core/src/config/permission_path.rs)
// rejects a `:workspace_roots` subpath whose first segment is `""`, `.`, or
// `..` (or that contains a `..` segment), and only the exact `"."` key is
// special-cased as the workspace root itself. Leading `./` segments are
// therefore stripped: `"./"` becomes `"."` and `"./src/**"` becomes
// `"src/**"`. `"./**"` becomes `"."` rather than the bare glob `"**"`, which
// Codex accepts only with `deny` access, while a trailing `/**` on the root
// already means the whole workspace (Codex strips it to `"."`). Returns
// `undefined` for a subpath Codex would reject: one with a `..` segment, or
// with an empty leading segment after stripping (e.g. `.//src`, which must
// never turn into the absolute `/src`).
function toWorkspaceRootSubpath(pattern: string): string | undefined {
  let subpath = pattern;
  while (subpath.startsWith("./")) {
    subpath = subpath.slice("./".length);
  }
  if (subpath === "" || (subpath === "**" && subpath !== pattern)) {
    return CODEX_WORKSPACE_ROOT_SUBPATH;
  }
  if (subpath.startsWith("/") || subpath.split(/[\\/]/).some((segment) => segment === "..")) {
    return undefined;
  }
  return subpath;
}

// Insert a `:workspace_roots` table entry. Distinct canonical patterns can
// collapse onto the same emitted key (e.g. `"./src"` and `"src"`, or a direct
// `:workspace_roots` rule and `"."`); the more restrictive access wins.
function mergeIntoWorkspaceRootTable({
  workspaceRootFilesystem,
  pattern,
  access,
}: {
  workspaceRootFilesystem: CodexFilesystemRuleTable;
  pattern: string;
  access: CodexFilesystemAccess;
}): void {
  const existing = workspaceRootFilesystem[pattern];
  workspaceRootFilesystem[pattern] =
    existing === undefined ? access : moreRestrictiveCodexAccess({ a: existing, b: access });
}

function normalizeCodexFilesystemAccess({
  pattern,
  access,
  writeRestriction,
  logger,
}: {
  pattern: string;
  access: CodexFilesystemAccess;
  writeRestriction?: "ask" | "deny";
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): CodexFilesystemAccess | undefined {
  if (isWindowsDevicePath(pattern) && !canBeCodexFilesystemRoot(pattern)) {
    // On a non-Windows host the device path is not absolute, so it would land
    // in the `:workspace_roots` table. Codex rejects it there under the
    // Windows path convention (relative_subpath splits on `\`, leaving an
    // empty first segment) and treats it as a meaningless literal file name
    // under the POSIX convention, so no entry — not even a deny — can express
    // it. Skip it entirely.
    logger?.warn(
      `Skipping Codex CLI ${access} filesystem entry for Windows device path ${quoteValueForWarning(pattern)}: Codex cannot express it as a workspace-root entry (it is rejected on Windows and matches nothing elsewhere), so the rule is dropped entirely — even a deny — and the path is NOT protected by the generated profile. Use a plain drive path such as "C:\\..." instead.`,
    );
    return undefined;
  }
  if ((access === "read" || access === "write") && isWindowsDevicePath(pattern)) {
    if (writeRestriction !== undefined) {
      logger?.warn(
        `Codex CLI does not support Windows device paths for read/write access: pattern ${quoteValueForWarning(pattern)} will be emitted as "deny" because its write-side ${writeRestriction} restriction cannot be represented as read-only access. Use a plain drive path such as "C:\\..." instead.`,
      );
      return "deny";
    }
    logger?.warn(
      `Skipping unsupported Codex CLI ${access} filesystem entry for Windows device path ${quoteValueForWarning(pattern)}; the base permission profile remains in effect. Use a plain drive path such as "C:\\..." instead.`,
    );
    return undefined;
  }
  if ((access === "read" || access === "write") && hasUnsupportedCodexFilesystemGlob(pattern)) {
    if (writeRestriction !== undefined) {
      logger?.warn(
        `Codex CLI only supports deny access for non-trailing filesystem globs: pattern ${quoteValueForWarning(pattern)} will be emitted as "deny" because its write-side ${writeRestriction} restriction cannot be represented as read-only access. Use an exact path or trailing "/**" for read/write access.`,
      );
      return "deny";
    }
    logger?.warn(
      `Skipping unsupported Codex CLI ${access} filesystem glob ${quoteValueForWarning(pattern)}; the base permission profile remains in effect. Use an exact path or trailing "/**" for read/write access.`,
    );
    return undefined;
  }
  return access;
}

function hasCodexFilesystemGlob(pattern: string): boolean {
  return (
    pattern.includes("*") || pattern.includes("?") || pattern.includes("[") || pattern.includes("]")
  );
}

// Windows device paths (`\\?\...`, `\\.\...`) cannot be emitted as grants:
// Codex normalizes them only under the Windows path convention and rejects
// them as workspace-root subpaths, while elsewhere their `?` counts as a glob
// character. Rulesync cannot know the platform Codex runs on, so they are
// treated as unsupported for read/write grants.
function isWindowsDevicePath(pattern: string): boolean {
  return pattern.startsWith("\\\\?\\") || pattern.startsWith("\\\\.\\");
}

function hasUnsupportedCodexFilesystemGlob(pattern: string): boolean {
  const pathWithoutTrailingGlob = pattern.endsWith("/**")
    ? pattern.slice(0, -"/**".length)
    : pattern;
  return hasCodexFilesystemGlob(pathWithoutTrailingGlob);
}

function canBeCodexFilesystemRoot(pattern: string): boolean {
  return (
    isAbsolute(pattern) ||
    /^[A-Za-z]:[\\/]/.test(pattern) ||
    pattern.startsWith("~/") ||
    pattern === "~" ||
    pattern.startsWith(":")
  );
}

function addRulesyncFilesystemRule(
  permission: PermissionsConfig["permission"],
  pattern: string,
  access: CodexFilesystemAccess,
): void {
  if (access === "deny" || access === "none") {
    permission.read ??= {};
    permission.edit ??= {};
    permission.read[pattern] = "deny";
    permission.edit[pattern] = "deny";
  } else if (access === "read") {
    permission.read ??= {};
    permission.read[pattern] = "allow";
  } else {
    // Codex's `write` level includes read access, so it imports as both a
    // read and an edit allow. Importing the edit side alone would leave the
    // read side unspecified, and a broader read deny (e.g. `:root = "deny"`)
    // would then turn the path into `deny` on regenerate.
    permission.read ??= {};
    permission.edit ??= {};
    permission.read[pattern] = "allow";
    permission.edit[pattern] = "allow";
  }
}

function toMutableTable(value: unknown): UnknownTable {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return { ...value };
}

// Compute the `codexcli` override's contribution to the top-level config.toml
// table, keyed by CODEXCLI_OVERRIDE_KEYS (override wins per key, with table
// values shallow-merged against the existing file so unrelated sibling entries
// survive). Any other key is refused so the override can never write a
// feature-owned surface such as `permissions` / `default_permissions`
// (canonical model) or `mcp_servers` (MCP feature). Returned as a patch
// fragment — the caller folds it into the same patch object that carries
// `permissions` / `default_permissions` before handing everything to
// applySharedConfigPatch, so every owned key is set through the one gateway call.
function computeCodexcliOverridePatch({
  existing,
  override,
  logger,
}: {
  existing: UnknownTable;
  override: PermissionsConfig["codexcli"];
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const allowed = new Set<string>(CODEXCLI_OVERRIDE_KEYS);
  for (const [key, value] of Object.entries(override ?? {})) {
    if (CODEXCLI_GENERATOR_OPTION_KEYS.has(key)) continue;
    if (!allowed.has(key)) {
      logger?.warn(
        `Codex CLI permission override key ${quoteValueForWarning(key)} is not managed and was skipped. "permissions"/"default_permissions" are owned by the canonical permission model and "mcp_servers" gating by the MCP feature.`,
      );
      continue;
    }
    if (value === undefined) continue;
    if (key === "approval_policy" && !isWritableApprovalPolicy({ value, logger })) continue;
    warnAboutAuthoredOverrideValue({ key, value, logger });
    const existingValue =
      key === "agents" && isRecord(value)
        ? withoutShadowedThreadLimit({ existing: existing[key], authored: value })
        : existing[key];
    patch[key] =
      isRecord(existingValue) && isRecord(value) ? { ...existingValue, ...value } : value;
  }

  fillCodexcliDefaults({ existing, patch, logger });
  return patch;
}

// Warnings about an authored override value that is still written.
function warnAboutAuthoredOverrideValue({
  key,
  value,
  logger,
}: {
  key: string;
  value: unknown;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): void {
  if (key === "auto_review" && isRecord(value)) warnAboutRemovedAutoReviewKeys({ value, logger });
  if (key === "sandbox_mode" || key === "sandbox_workspace_write") {
    logger?.warn(
      `Codex CLI permission override key ${quoteValueForWarning(key)} is deprecated. Codex prioritizes the legacy sandbox settings over permission profiles when both are present, so it disables the generated "${RULESYNC_PROFILE_NAME}" permissions profile. Use "base_permission_profile" and the shared "permission" block instead.`,
    );
  }
  if (key === "mcp_oauth_callback_url" && typeof value === "string") {
    warnAboutNonLoopbackOauthCallbackUrl({ value, logger });
  }
}

// Codex reads `agents.max_threads` as a serde alias of
// `agents.max_concurrent_threads_per_session` and refuses the whole file when
// both are set. When the override authors one spelling, the other one is
// dropped from the existing `[agents]` table before the shallow merge.
function withoutShadowedThreadLimit({
  existing,
  authored,
}: {
  existing: unknown;
  authored: Record<string, unknown>;
}): unknown {
  if (!isRecord(existing)) return existing;
  const result: Record<string, unknown> = { ...existing };
  if (authored.max_concurrent_threads_per_session !== undefined) delete result.max_threads;
  if (authored.max_threads !== undefined) delete result.max_concurrent_threads_per_session;
  return result;
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "[::1]" || /^127(\.\d{1,3}){3}$/.test(host);
}

// An `mcp_oauth_callback_url` is where MCP OAuth login sends authorization
// codes. A remote host is a valid setup (a devcontainer ingress, say), but in a
// committed project config it is also a way to route codes off the machine,
// so it is written with a warning to check that the host is yours.
function warnAboutNonLoopbackOauthCallbackUrl({
  value,
  logger,
}: {
  value: string;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): void {
  let host: string;
  try {
    host = new URL(value).hostname.toLowerCase();
  } catch {
    host = "";
  }
  if (isLoopbackHost(host)) return;
  logger?.warn(
    `Codex CLI permission override "mcp_oauth_callback_url" points to ${quoteValueForWarning(value)}, which is not a loopback address: MCP OAuth login sends authorization codes there. Make sure you control that host.`,
  );
}

// Defaults for keys rulesync recommends always pinning. The override wins,
// then an existing user-set value in config.toml; the default fills the key
// only when both are absent (the gateway preserves existing keys that are
// not in the patch, so leaving them out of the patch keeps user values).
// The one existing value that is not kept is the retired `approval_policy =
// "untrusted"` — typically left behind by an earlier rulesync run that still
// wrote it — because preserving it keeps producing a config.toml Codex
// refuses to start with; it is replaced by the default, with a warning.
function fillCodexcliDefaults({
  existing,
  patch,
  logger,
}: {
  existing: UnknownTable;
  patch: Record<string, unknown>;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): void {
  const defaults: Record<string, string> = {
    approval_policy: CODEX_DEFAULT_APPROVAL_POLICY,
    approvals_reviewer: CODEX_DEFAULT_APPROVALS_REVIEWER,
  };
  for (const [key, value] of Object.entries(defaults)) {
    if (patch[key] !== undefined) continue;
    if (existing[key] === undefined) {
      patch[key] = value;
      continue;
    }
    if (key === "approval_policy" && existing[key] === CODEX_RETIRED_APPROVAL_POLICY) {
      logger?.warn(
        `The existing Codex CLI config.toml sets approval_policy = "${CODEX_RETIRED_APPROVAL_POLICY}", which was retired in Codex 0.149.0 and makes Codex refuse to start, so it was replaced with "${value}". To keep the strict behavior, mark the project untrusted in your user config instead ([projects."<path>"] trust_level = "${CODEX_RETIRED_APPROVAL_POLICY}").`,
      );
      patch[key] = value;
    }
  }
}

// Whether an authored `approval_policy` may be written. The retired
// `untrusted` never is: writing it would produce a config.toml Codex rejects
// at startup, so the key is left to the existing value or the default instead
// — the same outcome as the "remove this setting" migration Codex asks for.
// The deprecated `on-failure` alias is still written, with a warning.
function isWritableApprovalPolicy({
  value,
  logger,
}: {
  value: unknown;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): boolean {
  if (value === CODEX_RETIRED_APPROVAL_POLICY) {
    logger?.warn(
      `Codex CLI permission override "approval_policy": "${CODEX_RETIRED_APPROVAL_POLICY}" was retired in Codex 0.149.0 and makes Codex refuse to start, so it was not written. Remove it from the override; to keep the strict behavior, mark the project untrusted in your user config instead ([projects."<path>"] trust_level = "${CODEX_RETIRED_APPROVAL_POLICY}").`,
    );
    return false;
  }
  if (value === CODEX_DEPRECATED_APPROVAL_POLICY) {
    logger?.warn(
      `Codex CLI permission override "approval_policy": "${CODEX_DEPRECATED_APPROVAL_POLICY}" is deprecated; Codex reads it as "${CODEX_DEFAULT_APPROVAL_POLICY}". Use "${CODEX_DEFAULT_APPROVAL_POLICY}" instead.`,
    );
  }
  return true;
}

// Warn about authored `[auto_review]` keys Codex 0.169.0 removed. They are
// still written: older Codex honors them, and newer Codex only ignores them.
function warnAboutRemovedAutoReviewKeys({
  value,
  logger,
}: {
  value: Record<string, unknown>;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): void {
  for (const key of CODEX_REMOVED_AUTO_REVIEW_KEYS) {
    if (!Object.hasOwn(value, key)) continue;
    logger?.warn(
      `Codex CLI permission override "auto_review.${key}" was removed in Codex 0.169.0: newer Codex ignores it and warns at startup (it is rejected only under --strict-config). It is still written for older Codex. Move the text to "auto_review.policy", or to guardian_extra_policy in a managed requirements.toml.`,
    );
  }
}

// Lift the whitelisted top-level keys back into the `codexcli` override so they
// round-trip through `.rulesync/permissions.jsonc`.
function extractCodexcliOverride(table: UnknownTable): Record<string, unknown> {
  const override: Record<string, unknown> = {};
  for (const key of CODEXCLI_OVERRIDE_KEYS) {
    if (table[key] !== undefined) {
      override[key] = table[key];
    }
  }
  return override;
}

function toFilesystemRecord(value: unknown): CodexFilesystem | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const result: CodexFilesystem = {};
  for (const [key, raw] of Object.entries(value)) {
    if (isCodexFilesystemAccess(raw)) {
      result[key] = raw;
      continue;
    }

    if (key === "glob_scan_max_depth" && typeof raw === "number") {
      result[key] = raw;
      continue;
    }

    const nested = toCodexFilesystemRuleTable(raw);
    if (nested) {
      result[key] = nested;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function isCodexFilesystemAccess(value: unknown): value is CodexFilesystemAccess {
  return value === "read" || value === "write" || value === "deny" || value === "none";
}

function isCodexFilesystemRuleTable(value: unknown): value is CodexFilesystemRuleTable {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every(isCodexFilesystemAccess);
}

function toCodexFilesystemRuleTable(value: unknown): CodexFilesystemRuleTable | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const result: CodexFilesystemRuleTable = {};
  for (const [key, raw] of Object.entries(value)) {
    if (isCodexFilesystemAccess(raw)) {
      result[key] = raw;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function toStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === "string") {
      result[key] = raw;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function toDomainRecordResult(value: unknown): {
  record: Record<string, "allow" | "deny"> | undefined;
  hadUnknownEntries: boolean;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { record: undefined, hadUnknownEntries: false };
  }
  const result: Record<string, "allow" | "deny"> = {};
  let hadUnknown = false;
  for (const [key, raw] of Object.entries(value)) {
    if (raw === "allow" || raw === "deny") {
      result[key] = raw;
    } else {
      hadUnknown = true;
    }
  }
  return {
    record: Object.keys(result).length > 0 ? result : undefined,
    hadUnknownEntries: hadUnknown,
  };
}

function mapReadAction(action: PermissionAction): "read" | "deny" {
  return action === "allow" ? "read" : "deny";
}

function mapWriteAction(action: PermissionAction): "write" | "read" {
  return action === "allow" ? "write" : "read";
}

type MergedCodexFilesystemRule = {
  pattern: string;
  access: "read" | "write" | "deny";
  writeRestriction?: "ask" | "deny";
  // True when no canonical `read` rule exists for this exact pattern, i.e. the
  // Codex `"read"` level was derived from the write side alone.
  readUnspecified?: boolean;
};

/**
 * Merge the canonical read/edit/write category rules into one Codex access
 * level per path pattern (Codex models a single `deny` < `read` < `write`
 * level, with no `ask`).
 *
 * - `edit` and `write` collapse onto Codex's write side; when both carry the
 *   same pattern, the more restrictive action wins (`deny` > `ask` > `allow`).
 * - `read: allow` + write-side `allow` → `"write"`.
 * - A write-side non-allow → `"read"` (readable but not writable — exactly
 *   what Codex's `"read"` level expresses). An `ask` action is approximated
 *   this way because Codex has no path-level write approval.
 * - A write-side-only rule (no `read` rule for the same pattern) whose path
 *   is covered by a broader `read` deny/ask rule (e.g. `X/**` covering
 *   `X/id_rsa`, or `:root`) → `"deny"`, for a write-side `allow` too (with a
 *   warning). Codex resolves the most specific path, so emitting `"read"` or
 *   `"write"` there would re-open reads the user denied. Only the most
 *   specific covering read rule counts: a narrower `read: allow` between the
 *   broad deny and the path keeps the path readable.
 * - In a profile without a base (`codexcli.base_permission_profile: "none"`),
 *   nothing is readable unless a rule says so, so a write-side non-allow
 *   without a `read` rule → `"read"` only where a broader read or write allow
 *   already makes the path readable: anywhere else `"read"` would turn a
 *   restriction into a grant, so the path is emitted as `"deny"`, with a
 *   warning. It is written even when no rule allows writing, because Codex
 *   merges a user-level profile of the same name into a project's, and a write
 *   grant there would otherwise still reach the path. The exception is a deny
 *   that would hide a narrower read allow (see restrictWithoutReadGrant).
 * - A `read` non-allow on the same pattern → `"deny"` regardless of the
 *   write side; a contradictory write-side `allow` (unreadable but writable
 *   is not expressible in Codex) is warned about.
 * - Single-category patterns keep the existing mapReadAction/mapWriteAction
 *   mappings.
 *
 * Iteration order is read → edit → write with first-seen pattern order, so
 * the emitted table is stable regardless of the authored category order.
 * Note the merge is one-way: `"{path}" = "read"` imports back as
 * `read: allow` only. The write-side restriction is implied by Codex's access
 * level and not re-materialized, so both `read: allow` + write-side
 * `ask`/`deny` and a write-side-only `ask`/`deny` (e.g. `edit: { "/x/**":
 * "deny" }` with no `read` rule) lose their write restriction on
 * `rulesync import`. This is deliberate: importing `"read"` as an extra
 * `edit: deny` would push a restriction to every other tool that the Codex
 * profile alone cannot prove was authored.
 */
function mergeFilesystemCategoryRules({
  categoryRules,
  hasBaseProfile,
  logger,
}: {
  categoryRules: Partial<Record<"read" | "edit" | "write", Record<string, PermissionAction>>>;
  hasBaseProfile: boolean;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): MergedCodexFilesystemRule[] {
  const readRules = categoryRules.read ?? {};
  const collapsedWriteSideRules = collapseWriteSideRules(categoryRules);
  const writeSideRules = hasBaseProfile
    ? collapsedWriteSideRules
    : rootWorkspaceRestrictions(collapsedWriteSideRules);

  // First-seen order, without repeats.
  const patterns = new Set([...Object.keys(readRules), ...Object.keys(writeSideRules)]);

  const merged: MergedCodexFilesystemRule[] = [];
  for (const pattern of patterns) {
    const readAction = readRules[pattern];
    const writeAction = writeSideRules[pattern];

    if (writeAction === undefined) {
      merged.push({ pattern, access: mapReadAction(readAction as PermissionAction) });
      continue;
    }

    if (readAction !== undefined && readAction !== "allow") {
      if (writeAction === "allow") {
        logger?.warn(
          `Codex CLI cannot express "writable but not readable": pattern ${quoteValueForWarning(pattern)} has read: ${readAction} and a write-side allow. Emitting "deny".`,
        );
      }
      merged.push({ pattern, access: "deny" });
      continue;
    }

    // Here the read side is either an explicit `allow` or unspecified.
    const writeRestriction = writeAction === "allow" ? undefined : writeAction;
    const readUnspecified = readAction === undefined;
    if (readUnspecified && isCoveredByReadRestriction({ pattern, readRules })) {
      // A broader read deny/ask covers this path; a more-specific `"read"` or
      // `"write"` entry would override it in Codex, so keep the path fully
      // denied.
      if (writeRestriction === undefined) {
        logger?.warn(
          `Codex CLI cannot express "writable but not readable": pattern ${quoteValueForWarning(pattern)} has a write-side allow but is covered by a broader read deny/ask rule. Emitting "deny".`,
        );
      }
      merged.push({ pattern, access: "deny" });
      continue;
    }
    if (!hasBaseProfile && readUnspecified && writeRestriction !== undefined) {
      const restricted = restrictWithoutReadGrant({
        pattern,
        writeRestriction,
        readRules,
        writeSideRules,
        logger,
      });
      if (restricted !== undefined) {
        merged.push(...restricted);
        continue;
      }
    }

    merged.push({
      pattern,
      access: mapWriteAction(writeAction),
      ...(writeRestriction !== undefined ? { writeRestriction } : {}),
      ...(readUnspecified ? { readUnspecified } : {}),
    });
  }
  return merged;
}

// In a profile without a base, a write-side deny or ask on the whole workspace
// (`*`, `**`) goes on the workspace root. Codex expands a deny glob to every
// file it matches, which would close the narrower paths the profile opens.
function rootWorkspaceRestrictions(
  rules: Record<string, PermissionAction>,
): Record<string, PermissionAction> {
  const result: Record<string, PermissionAction> = {};
  for (const [pattern, action] of Object.entries(rules)) {
    const key =
      action !== "allow" && (pattern === "*" || pattern === "**")
        ? CODEX_WORKSPACE_ROOT_SUBPATH
        : pattern;
    if (isStricterAction({ action, existing: result[key] })) {
      result[key] = action;
    }
  }
  return result;
}

// What a profile without a base writes for a write-side deny or ask when no
// rule makes the path readable (see mergeFilesystemCategoryRules): a `"deny"`
// entry, no entry (`[]`), or `undefined` when a rule does and `"read"`
// therefore grants nothing new. `:minimal` always is readable, and Codex's
// `"write"` level includes reading.
//
// On Linux, Codex reopens only writable paths below a denied one, so a `"deny"`
// also hides every narrower read allow. When there is one and no write allow
// can reach the path, the entry is left out: a path the profile does not list
// has no access anyway.
function restrictWithoutReadGrant({
  pattern,
  writeRestriction,
  readRules,
  writeSideRules,
  logger,
}: {
  pattern: string;
  writeRestriction: "ask" | "deny";
  readRules: Record<string, PermissionAction>;
  writeSideRules: Record<string, PermissionAction>;
  logger?: ToolPermissionsFromRulesyncPermissionsParams["logger"];
}): MergedCodexFilesystemRule[] | undefined {
  const writeAllows = Object.fromEntries(
    Object.entries(writeSideRules).filter(
      ([path, action]) => action === "allow" && !isSkippedCodexGrant(path),
    ),
  );
  // A write allow on another spelling of the same root would win over `"read"`.
  const contradictsRootAllow =
    isFilesystemRoot(pattern) && Object.keys(writeAllows).some((path) => isFilesystemRoot(path));
  if (
    pattern === CODEX_MINIMAL_KEY ||
    (!contradictsRootAllow &&
      findReadCoverage({ pattern, readRules: { ...writeAllows, ...readRules } }) === "allowed")
  ) {
    return undefined;
  }

  const quoted = quoteValueForWarning(pattern);
  const reason = `Codex CLI maps a write-side ${writeRestriction} to read-only access, but the profile has no base ("codexcli.base_permission_profile": "${CODEX_NO_BASE_PERMISSION_PROFILE}") and no rule makes ${quoted} readable, so`;
  const hidden = Object.entries(readRules)
    .filter(([path, action]) => action === "allow" && writeAllows[path] === undefined)
    .map(([path]) => path)
    .concat(CODEX_MINIMAL_KEY)
    .filter((path) => !isSkippedCodexGrant(path) && mayLieBelow({ path, parent: pattern }));
  const hiddenList = hidden.map((path) => quoteValueForWarning(path)).join(", ");
  if (
    hidden.length > 0 &&
    !Object.keys(writeAllows).some((path) => mayReach({ grant: path, target: pattern }))
  ) {
    logger?.warn(
      `${reason} no entry is written for it. The profile itself gives it no access, while a "deny" would also hide ${hiddenList} on Linux, where Codex reopens only writable paths below a denied one.`,
    );
    return [];
  }

  const advice = hasUnsupportedCodexFilesystemGlob(pattern)
    ? ""
    : ` Add a read allow for ${quoted} to keep it readable.`;
  logger?.warn(
    `${reason} it is emitted as "deny" instead.${advice}${
      hidden.length > 0
        ? ` On Linux this also hides ${hiddenList}, because Codex reopens only writable paths below a denied one. If no write allow reaches ${quoted}, remove its rule: a path without one has no access.`
        : ""
    }`,
  );
  return [{ pattern: toSubtreePath(pattern), access: "deny" }];
}

// The system directories `":minimal" = "read"` opens on Linux.
// https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/linux-sandbox/src/bwrap.rs
const CODEX_MINIMAL_LINUX_ROOTS = [
  "/bin",
  "/sbin",
  "/usr",
  "/etc",
  "/lib",
  "/lib64",
  "/nix/store",
  "/run/current-system/sw",
];

type CodexPathKind = "workspace" | "home" | "absolute" | "special";

function codexPathKind(pattern: string): CodexPathKind {
  if (pattern === CODEX_WORKSPACE_ROOTS_KEY || !canBeCodexFilesystemRoot(pattern)) {
    return "workspace";
  }
  if (pattern.startsWith(":")) return "special";
  return pattern.startsWith("~") ? "home" : "absolute";
}

// Whether a path names a home directory or something in one, where workspaces
// usually live.
function isHomeLikePath(pattern: string): boolean {
  return /^(?:~|\/(?:home|Users|root)(?:\/|$)|[A-Za-z]:[\\/]Users(?:[\\/]|$))/i.test(pattern);
}

// Whether a path names a system temp directory or something in one.
function isTempLikePath(pattern: string): boolean {
  if (pattern === ":tmpdir" || pattern === ":slash_tmp") return true;
  return /^\/(?:private\/)?(?:tmp|var)(?:\/|$)/.test(pattern);
}

// Whether a path names the whole file system.
function isFilesystemRoot(pattern: string): boolean {
  const root = toSubtreePath(pattern);
  return root === "/" || root === ":root";
}

/**
 * Whether a `"deny"` at `parent` would hide `path`. Paths of different kinds
 * cannot be compared exactly (Codex resolves `~` and the workspace on the
 * machine it runs on), so a home or temp directory is taken to contain
 * workspaces. Below a denied file system root, Codex reopens read paths too.
 */
function mayLieBelow({ path, parent }: { path: string; parent: string }): boolean {
  if (isFilesystemRoot(parent)) return false;
  const root = toSubtreePath(parent);
  if (path === CODEX_MINIMAL_KEY) {
    return CODEX_MINIMAL_LINUX_ROOTS.some(
      (systemRoot) => systemRoot === root || systemRoot.startsWith(`${root}/`),
    );
  }
  const [pathKind, parentKind] = [codexPathKind(path), codexPathKind(parent)];
  if (pathKind !== parentKind || pathKind === "special") {
    const mayHoldWorkspace = isHomeLikePath(parent) || isTempLikePath(parent);
    return (
      (mayHoldWorkspace && pathKind === "workspace") ||
      (isHomeLikePath(parent) && isHomeLikePath(path)) ||
      (isTempLikePath(parent) && isTempLikePath(path))
    );
  }
  if (!hasUnsupportedCodexFilesystemGlob(parent)) {
    return findReadCoverage({ pattern: path, readRules: { [parent]: "deny" } }) === "restricted";
  }
  // A deny glob hides what is below any directory it matches.
  const segments = toSubtreePath(normalizeCoverageKey(path)).split("/");
  return segments.some((_, index) =>
    matchesGlob(normalizeCoverageKey(parent), segments.slice(0, index + 1).join("/")),
  );
}

/**
 * Whether a write allow may open `target` for writing without a `"deny"`
 * there. Only a clear no is a no: the caller already knows that no rule covers
 * `target` in the form it is written, so what is left are globs, `.` / `..`
 * segments and paths of different kinds. A special path (`:slash_tmp`,
 * `:tmpdir`) is of a different kind than any other, since the workspace or the
 * target may lie in it.
 */
function mayReach({ grant, target }: { grant: string; target: string }): boolean {
  if (hasUnsupportedCodexFilesystemGlob(target)) return true;
  return (
    codexPathKind(grant) === "special" ||
    codexPathKind(grant) !== codexPathKind(target) ||
    hasDotPathSegment(grant) ||
    hasDotPathSegment(target)
  );
}

// The path a subtree pattern (`/etc/**`) starts at. Codex applies a path entry
// to everything below it, while it expands a deny glob to the files it finds
// and refuses to run any command when it cannot read one of the directories.
function toSubtreePath(pattern: string): string {
  return pattern.endsWith("/**") ? pattern.slice(0, -"/**".length) || "/" : pattern;
}

// Collapse edit/write onto Codex's single write side, restrictive-wins.
function collapseWriteSideRules(
  categoryRules: Partial<Record<"read" | "edit" | "write", Record<string, PermissionAction>>>,
): Record<string, PermissionAction> {
  const writeSideRules: Record<string, PermissionAction> = {};
  for (const category of ["edit", "write"] as const) {
    for (const [pattern, action] of Object.entries(categoryRules[category] ?? {})) {
      const existing = writeSideRules[pattern];
      if (isStricterAction({ action, existing })) {
        writeSideRules[pattern] = action;
      }
    }
  }
  return writeSideRules;
}

// Whether the most specific canonical `read` rule (other than `pattern`
// itself) that covers `pattern` is a deny/ask. Codex applies a path entry to
// its whole subtree and resolves the most specific entry, so a narrower
// `read: allow` between a broad deny and `pattern` keeps `pattern` readable.
//
// Covering forms:
// - `:root` and `/**` are treated conservatively as covering every pattern.
// - `**`, `.`, `./**`, and `:workspace_roots` cover every workspace-relative
//   pattern (`:workspace_roots` is emitted as its `"."` table entry when
//   workspace-relative rules exist).
// - An exact path `X` or `X/**` covers `X` and everything below it, but only
//   when both are the same kind of path (both absolute/drive-root/`~`, or
//   both workspace-relative). Leading `./` segments are ignored, and for
//   Windows drive paths (`C:\...`) a backslash is treated as a separator and
//   the drive letter is compared case-insensitively.
//
// Deliberately not matched (a generic warning is still logged for a
// write-side deny mapped to `"read"`): `~/...` versus the equivalent absolute
// path (Codex expands `~` on the machine it runs on, which rulesync cannot
// know), other special paths such as `:tmpdir`, and non-trailing globs such as
// `**/*.pem`, whose semantics could not be verified against Codex's resolver.
// Ties between equally specific rules resolve to the restrictive action.
function isCoveredByReadRestriction(params: {
  pattern: string;
  readRules: Record<string, PermissionAction>;
}): boolean {
  return findReadCoverage(params) === "restricted";
}

// What the most specific covering rule says about reading `pattern`, or
// `undefined` when no rule covers it.
function findReadCoverage({
  pattern,
  readRules,
}: {
  pattern: string;
  readRules: Record<string, PermissionAction>;
}): "allowed" | "restricted" | undefined {
  const key = normalizeCoverageKey(pattern);
  const isWorkspaceRelative = !canBeCodexFilesystemRoot(pattern);
  const keyHasDotSegment = hasDotPathSegment(pattern);
  let best: { specificity: number; restrictive: boolean } | undefined;
  for (const [readPattern, action] of Object.entries(readRules)) {
    if (readPattern === pattern) {
      continue;
    }
    const specificity = coverageSpecificity({ readPattern, key, isWorkspaceRelative });
    if (specificity === undefined) {
      continue;
    }
    const restrictive = action !== "allow";
    // A read allow that Codex never receives (it is skipped as an unsupported
    // glob or device-path grant) cannot override a broader deny.
    if (!restrictive && isSkippedCodexGrant(readPattern)) {
      continue;
    }
    // Coverage is matched by literal prefix, while Codex lexically resolves
    // `.`/`..` segments (e.g. `/home/me/public/../.ssh/id_rsa` is really
    // `/home/me/.ssh/id_rsa`). When either side has such a segment, a
    // narrower allow may only look like it covers the key, so it never wins;
    // restrictive rules still cover.
    if (!restrictive && (keyHasDotSegment || hasDotPathSegment(readPattern))) {
      continue;
    }
    if (
      best === undefined ||
      specificity > best.specificity ||
      (specificity === best.specificity && restrictive)
    ) {
      best = { specificity, restrictive };
    }
  }
  if (best === undefined) return undefined;
  return best.restrictive ? "restricted" : "allowed";
}

// How specifically `readPattern` covers the normalized `key`, or `undefined`
// when it does not cover it. Larger values are more specific.
function coverageSpecificity({
  readPattern,
  key,
  isWorkspaceRelative,
}: {
  readPattern: string;
  key: string;
  isWorkspaceRelative: boolean;
}): number | undefined {
  if (readPattern === ":root" || readPattern === "/**") {
    return 0;
  }
  if (readPattern === CODEX_WORKSPACE_ROOTS_KEY) {
    return isWorkspaceRelative ? 1 : undefined;
  }
  // A path pattern only covers a key of the same kind: an absolute/drive-root
  // pattern never covers a workspace-relative key and vice versa (e.g. the
  // relative `C:` must not cover the drive path `C:\secret\k`).
  if (canBeCodexFilesystemRoot(readPattern) === isWorkspaceRelative) {
    return undefined;
  }
  const normalized = normalizeCoverageKey(readPattern);
  if (normalized === "**" || normalized === ".") {
    return isWorkspaceRelative ? 1 : undefined;
  }
  const withoutTrailingGlob = normalized.endsWith("/**")
    ? normalized.slice(0, -"/**".length)
    : normalized;
  if (withoutTrailingGlob.startsWith(":") || hasCodexFilesystemGlob(withoutTrailingGlob)) {
    return undefined;
  }
  const base = stripTrailingSlash(withoutTrailingGlob);
  if (base === "") {
    return undefined;
  }
  const covers = key === base || key.startsWith(base.endsWith("/") ? base : `${base}/`);
  return covers ? 2 + base.length : undefined;
}

// Normalize a pattern for coverage comparison only (emitted keys are never
// rewritten): toCoverageForm, then, for absolute, drive, and `~` paths,
// lexically resolve `.`/`..` segments the way Codex does, so
// `/home/me/public/../.ssh/id_rsa` is compared as `/home/me/.ssh/id_rsa`.
function normalizeCoverageKey(pattern: string): string {
  const form = toCoverageForm(pattern);
  return canBeCodexFilesystemRoot(pattern) && !pattern.startsWith(":")
    ? resolveDotSegments(form)
    : form;
}

// Lexically resolve `.` and `..` segments of a `/`-separated absolute, drive
// (`c:/...`), or `~` path. The first segment is the anchor (`""` for `/`,
// `c:`, or `~`); `..` never climbs above `/` or a drive root, and a `..`
// above `~` is kept because the home directory's parent is unknown here.
function resolveDotSegments(path: string): string {
  const [anchor = "", ...rest] = path.split("/");
  const stack: string[] = [];
  for (const segment of rest) {
    if (segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (anchor === "~") {
        stack.push(segment);
      }
      continue;
    }
    stack.push(segment);
  }
  const resolved = [anchor, ...stack].join("/");
  return resolved === "" ? "/" : stripTrailingSlash(resolved);
}

// Drop every leading `./` and a trailing slash (the workspace root itself
// becomes `.`, and `./**` becomes `**`), and for Windows drive paths lowercase
// the drive letter and use `/` as the separator. Dot segments are kept.
function toCoverageForm(pattern: string): string {
  let normalized = /^[A-Za-z]:[\\/]/.test(pattern)
    ? `${pattern.charAt(0).toLowerCase()}${pattern.slice(1).replaceAll("\\", "/")}`
    : pattern;
  while (normalized.startsWith("./")) {
    normalized = normalized.slice("./".length);
  }
  normalized = stripTrailingSlash(normalized);
  // Only a `./`-prefixed pattern collapses to the workspace root; a genuinely
  // empty pattern stays empty and covers nothing.
  return normalized === "" && pattern !== "" ? "." : normalized;
}

// Whether a pattern (in coverage form, before dot-segment resolution)
// contains a `.` or `..` path segment. The bare workspace root `.` itself is
// not a dot segment.
function hasDotPathSegment(pattern: string): boolean {
  const form = toCoverageForm(pattern);
  if (form === ".") {
    return false;
  }
  return form.split(/[\\/]/).some((segment) => segment === "." || segment === "..");
}

function isSkippedCodexGrant(pattern: string): boolean {
  return isWindowsDevicePath(pattern) || hasUnsupportedCodexFilesystemGlob(pattern);
}

function moreRestrictiveCodexAccess({
  a,
  b,
}: {
  a: CodexFilesystemAccess;
  b: CodexFilesystemAccess;
}): CodexFilesystemAccess {
  const rank: Record<CodexFilesystemAccess, number> = { deny: 0, none: 0, read: 1, write: 2 };
  return rank[a] <= rank[b] ? a : b;
}

function stripTrailingSlash(pattern: string): string {
  return pattern.length > 1 && pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
}

function buildCodexBashRulesContent({
  config,
  logger,
}: {
  config: PermissionsConfig;
  logger?: Logger;
}): string {
  const bashRules = bashRulesHonoringAllTools(config.permission);
  const entries = Object.entries(bashRules);
  // Opt-in only: `canonical_matching` exists on `prefix_rule` since Codex
  // 0.167.0, and an older Codex rejects the unknown keyword and fails to load
  // the whole rules file. It is written on `forbidden` / `prompt` rules only,
  // so case or Unicode look-alike spellings (`RM`, `bAſh`) cannot slip past a
  // deny or ask, while an allow never widens to approve them.
  // @see https://github.com/openai/codex/pull/59535
  const canonicalMatching = config.codexcli?.bash_canonical_matching === true;

  const header = [
    "# Generated by Rulesync from .rulesync/permissions.jsonc (permission.bash)",
    "# https://developers.openai.com/codex/rules",
  ];
  if (entries.length === 0) {
    return [...header, "# No bash permission rules were configured."].join("\n");
  }

  const ruleBlocks = entries
    .map(([pattern, action]) => {
      // A `<words>*` glob an import added beside the `<words>` rule Codex
      // writes: Codex has no prefix rule for the rest of its reach.
      if (isPrefixGlobBesideWords({ pattern, action, rules: bashRules })) {
        logger?.debug(
          `Codex CLI: bash rule ${quoteValueForWarning(pattern)} (${action}) is not written: the rule for the words before "*" covers those commands, and a Codex prefix_rule cannot name the commands that merely start with the same letters.`,
        );
        return null;
      }
      const tokens = toCodexPrefixRuleTokens({ commandPattern: pattern, action, logger });
      if (tokens === null) {
        return null;
      }

      const serializedTokens = tokens.map((token) => JSON.stringify(token)).join(", ");
      const decision = mapBashActionToDecision(action);
      return [
        "",
        // A line break in the key would end the comment and let the rest run as rule code.
        `# ${pattern.replace(/[\r\n\u2028\u2029]+/g, " ")}`,
        "prefix_rule(",
        `    pattern = [${serializedTokens}],`,
        `    decision = ${JSON.stringify(decision)},`,
        `    justification = ${JSON.stringify(`Generated from Rulesync permission.bash: ${pattern}`)},`,
        ...(canonicalMatching && decision !== "allow" ? ["    canonical_matching = True,"] : []),
        ")",
      ].join("\n");
    })
    .filter((block): block is string => block !== null);

  if (ruleBlocks.length === 0) {
    return [...header, "# No valid bash patterns were found."].join("\n");
  }

  return [...header, ...ruleBlocks].join("\n");
}

/**
 * Turn a canonical bash pattern into the `pattern` of a Codex `prefix_rule`,
 * or `null` when Codex cannot express it.
 *
 * Each element of a Codex pattern is a literal token (or a list of literal
 * alternatives), and the rule matches any command that starts with those
 * tokens. Glob characters are therefore not wildcards there: `["sudo", "*"]`
 * only matches the command `sudo *` typed literally, so a `sudo *` deny would
 * block nothing.
 *
 * A trailing standalone `*` word says "anything after this", which is exactly
 * what a prefix rule already means, so it is dropped: `sudo *` becomes
 * `["sudo"]`. That holds for allow, ask and deny alike. The prefix rule also
 * matches the bare command (`sudo` with no arguments), as the Letta Code and
 * Tabnine adapters' `<prefix> *` translations do. Any other wildcard
 * (`npm install*`, `git * --no-verify`) has no prefix-rule equivalent. Cutting
 * the pattern down to the tokens before it would widen the rule — a deny on
 * `npm install*` would block every `npm` command, an allow would approve
 * them all — so the pattern is skipped with a warning instead.
 *
 * Wildcards are recognized with rulesync's own glob grammar, so a lone `[`
 * (the `test` command) stays a literal token.
 * @see https://developers.openai.com/codex/rules
 */
function toCodexPrefixRuleTokens({
  commandPattern,
  action,
  logger,
}: {
  commandPattern: string;
  action: PermissionAction;
  logger?: Logger;
}): string[] | null {
  // A legacy `git:*` spells "any arguments" on the last word, the same as
  // `git *` (see the deepagents adapter).
  const normalized = commandPattern.trim().replace(/(?<=\S):\*$/, " *");
  if (normalized.length === 0) {
    return null;
  }

  // A pattern of only wildcard words (`*`, `* *`, or the legacy `*:*`) covers
  // every command. A prefix rule needs at least one token, so Codex rules
  // cannot say "every command"; the approval policy can.
  if (/^\*+(\s+\*+)*$/.test(normalized)) {
    warnWithFallback(
      logger,
      `Skipping Codex CLI bash rule ${quoteValueForWarning(commandPattern)} (${action}): it matches every command, which a Codex prefix_rule cannot express, so no rule is written for it. Set codexcli.approval_policy to control how Codex approves commands in general.`,
    );
    return null;
  }

  // Only one trailing wildcard word is dropped: `docker * *` needs at least two
  // more words, which a prefix rule cannot require, so it falls through to the
  // skip below instead of becoming a rule for every `docker` command.
  const rest = normalized.replace(/\s+\*+$/, "");

  // Check the whole remainder, not word by word: a class such as `git[ ]status`
  // spans the space the words are split on.
  if (hasCommandGlob(rest)) {
    warnWithFallback(
      logger,
      `Skipping Codex CLI bash rule ${quoteValueForWarning(commandPattern)} (${action}): Codex prefix_rule patterns are literal tokens, so only a trailing standalone "*" can be translated. The rule is dropped entirely — even a deny — and Codex does NOT enforce it. Rewrite it as literal words, optionally followed by " *".`,
    );
    return null;
  }

  return rest.split(/\s+/);
}

function hasCommandGlob(token: string): boolean {
  return parseGlobPattern(token).steps.some((step) => step.kind !== "literal");
}

function mapBashActionToDecision(action: PermissionAction): "allow" | "prompt" | "forbidden" {
  if (action === "allow") return "allow";
  if (action === "ask") return "prompt";
  return "forbidden";
}
