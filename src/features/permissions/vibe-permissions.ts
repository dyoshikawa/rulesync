import { join } from "node:path";

import * as smolToml from "smol-toml";

import type { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import type {
  PermissionAction,
  PermissionsConfig,
  VibePermissionsOverride,
} from "../../types/permissions.js";
import { stripControlCharacters } from "../../utils/control-characters.js";
import { shortenToWidth } from "../../utils/display-width.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { fallbackLogger, type Logger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { toStringArray } from "../../utils/type-guards.js";
import { applySharedConfigPatch, sharedConfigFileKey } from "../shared/shared-config-gateway.js";
import {
  describeVibeConfigFragmentsSettingKeys,
  readVibeConfigFragments,
  readVibeConfigFragmentsForWarning,
  VIBE_CONFIG_FRAGMENTS_DISPLAY_PATH,
  type VibeConfigFragment,
} from "../shared/vibe-config-fragments.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import {
  honorAllToolsRestrictions,
  RESTATED_ABSENT_CATEGORIES,
  restatesAsCategoryRule,
  urlPatternsOverlap,
  withholdAllowsShadowedByAsks,
} from "./shadowed-allows.js";
import {
  ALL_TOOLS_PERMISSION_CATEGORY,
  CATCH_ALL_PATTERN,
  createShadowingRestrictionsTest,
  mayCompareCommands,
  MCP_CATEGORY_PREFIX,
} from "./shell-command-categories.js";
import {
  ToolPermissions,
  type ToolPermissionsFromFileParams,
  type ToolPermissionsFromRulesyncPermissionsParams,
  type ToolPermissionsSettablePaths,
} from "./tool-permissions.js";

type VibeToolConfig = Record<string, unknown> & {
  permission?: string;
  allow?: string[];
  deny?: string[];
  allowlist?: string[];
  allowlist_extra?: string[];
  denylist?: string[];
  denied_domains?: string[];
  sensitive_patterns?: string[];
};

/** Which key canonical `allow` patterns land in; see `VibePermissionsOverride`. */
type VibeAllowlistMode = "replace" | "extend";

type VibeConfig = Record<string, unknown> & {
  enabled_tools?: string[];
  disabled_tools?: string[];
  enable_subagents?: unknown;
  outside_workdir?: unknown;
  tools?: Record<string, VibeToolConfig>;
};

// Shared fallback logger used by the importing direction (toRulesyncPermissions), where the
// instance method has no `logger` parameter. The exporting direction (fromRulesyncPermissions)
// forwards the caller-supplied logger explicitly. Unlike a private ConsoleLogger instance,
// `fallbackLogger` is configured from CLI flags and the resolved config, so `silent` is honored.
const moduleLogger: Logger = fallbackLogger;

/**
 * Vibe's builtin tool names are the snake_case of each tool class
 * (`BaseTool.get_name()`): `Edit` → `edit`, alongside `read_file`,
 * `write_file` and `bash`.
 * `edit` and `write_file` are distinct tools — `write_file` has been
 * create-only since v2.14.0 — so the canonical `edit` and `write` categories
 * must not collapse onto one name.
 *
 * `webfetch` and `websearch` map to the native `web_fetch` / `web_search`
 * tools Vibe v3.2.3 brought back (v3.0.x–v3.2.2 had retired both names in
 * favour of connector tools). `web_fetch` does not read the generic
 * `denylist`: its deny surface is `denied_domains`, see
 * {@link translateVibeWebToolRules}.
 *
 * `grep` and `agent` have no table here: since v3.0.0 every session runs on
 * the Unified Harness. There is no grep tool any more — searching goes
 * through the shell — and subagents are spawned by the built-in
 * `agents.spawn` tool, which the `enable_subagents` switch governs instead of
 * a `[tools.task]` table. See {@link VIBE_RETIRED_TOOL_TABLES}.
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.0.2/vibe/app_server/_unified_permissions.py
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.0.2/vibe/app_server/_ignored_tool_settings.py
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.2.3/vibe/core/config/_setting_keys.py
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.2.3/vibe/core/tools/builtins/web_fetch.py
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.2.3/vibe/core/tools/builtins/web_search.py
 */
const CANONICAL_TO_VIBE_TOOL_NAMES: Record<string, string> = {
  bash: "bash",
  read: "read_file",
  edit: "edit",
  write: "write_file",
  webfetch: "web_fetch",
  websearch: "web_search",
};

/** The canonical category Vibe's native `web_fetch` expresses. */
const WEBFETCH_PERMISSION_CATEGORY = "webfetch";

/** Vibe's native web fetch tool (v3.2.3+), whose deny surface is `denied_domains`. */
const VIBE_WEB_FETCH_TOOL = "web_fetch";

/** Vibe's native web search tool (v3.2.3+), which has a base permission only. */
const VIBE_WEB_SEARCH_TOOL = "web_search";

/**
 * The tables earlier rulesync versions wrote for canonical categories that
 * Vibe 3.x does not read: `[tools.grep]` (Vibe warns that it "has no
 * effect"), `[tools.task]` for the subagent tool v3.0.0 renamed to
 * `agents.*`, and `[tools.external_directory]` — Vibe has no such tool, and
 * its unused-settings check skips unknown tool names as custom/MCP tools, so
 * that deny was silently inert. A regenerate that configures the category
 * removes them — and the matching `disabled_tools` entry — instead of leaving
 * an inert table.
 * Import still reads them (see {@link VIBE_TO_CANONICAL_TOOL_NAMES}), so a
 * Vibe 2.x config is lifted into the canonical categories rather than lost.
 */
const VIBE_RETIRED_TOOL_TABLES: Readonly<Record<string, string>> = {
  grep: "grep",
  agent: "task",
  external_directory: "external_directory",
};

/** The canonical category Vibe's `enable_subagents` switch expresses. */
const VIBE_SUBAGENT_CATEGORY = "agent";

/** The canonical category Vibe's top-level `outside_workdir` setting expresses. */
const VIBE_OUTSIDE_WORKDIR_CATEGORY = "external_directory";

/**
 * The values of Vibe's `outside_workdir` (v3.0.3+). There is no allow value:
 * access outside the working directory is granted per path through a tool's
 * `allowlist` (`vibe-path:...`) or `--add-dir`.
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.0.3/README.md
 */
const VIBE_OUTSIDE_WORKDIR_VALUES: ReadonlySet<string> = new Set(["ask", "deny"]);

const VIBE_TO_CANONICAL_TOOL_NAMES: Record<string, string> = {
  bash: "bash",
  read_file: "read",
  edit: "edit",
  write_file: "write",
  web_fetch: "webfetch",
  web_search: "websearch",
  grep: "grep",
  task: "agent",
};

/**
 * Vibe's managed shell is a different tool — and therefore a different
 * permission table — on each platform. The POSIX one publishes `bash`
 * (`ExperimentalBash.get_name()`), so it already reads `[tools.bash]`, but the
 * Windows ones publish `git_bash` and `powershell`. A canonical `bash` rule
 * written only to `[tools.bash]` is silently inert on Windows, which is the
 * dangerous direction for a deny, so the canonical category is fanned out to
 * all three tables. An alias the author configured explicitly — as its own
 * category (see {@link resolveVibeToolNames}) or as a diverging entry already in
 * the config file (see {@link resolveFanOutShellAliases}) — is left alone.
 * @see https://github.com/mistralai/mistral-vibe/blob/main/vibe/core/tools/builtins/git_bash.py
 * @see https://github.com/mistralai/mistral-vibe/blob/main/vibe/core/tools/builtins/windows_shell.py
 */
const VIBE_SHELL_ALIAS_TOOL_NAMES = ["git_bash", "powershell"];

/** The canonical category (and Vibe tool name) the aliases above fan out from. */
const VIBE_SHELL_CATEGORY = "bash";

/**
 * The `[tools.<name>]` keys the `bash` fan-out mirrors onto the alias shells. The
 * legacy `allow`/`deny` spellings are listed because rulesync deletes them from
 * every table a category writes, so the mirror has to clear them too.
 *
 * This is the mirror's copy list only. Whether an alias table states a decision
 * of its own is decided independently, by `resolveFanOutShellAliases`, which
 * compares the legacy and canonical spellings as one list rather than key by key.
 *
 * `sensitive_patterns` is deliberately absent: it is written by the separate
 * `vibe.permission` pass, which addresses each shell by name, so a
 * `vibe.permission.git_bash` entry legitimately leaves that shell holding
 * patterns `[tools.bash]` does not have. Counting it here would read rulesync's
 * own output as an outside decision and freeze the fan-out, and mirroring it
 * would overwrite the per-shell patterns the author asked for.
 */
// `allowlist_extra` is mirrored only in "extend" mode, where rulesync writes it
// (see `mirrorFanOutState`). In "replace" mode it holds whatever the author or
// Vibe's "Always allow" saved per shell, and copying `[tools.bash]`'s onto the
// other shells would widen them.
const VIBE_FAN_OUT_PERMISSION_KEYS = [
  "permission",
  "allowlist",
  "denylist",
  "allow",
  "deny",
] as const;

/** The `[tools.<name>]` keys the fan-out mirrors and compares in the given mode. */
function fanOutPermissionKeys(allowlistMode: VibeAllowlistMode): readonly string[] {
  return allowlistMode === "extend"
    ? [...VIBE_FAN_OUT_PERMISSION_KEYS, "allowlist_extra"]
    : VIBE_FAN_OUT_PERMISSION_KEYS;
}

/** The only key `vibe.permission.<category>` can express. */
const VIBE_OVERRIDE_SUPPORTED_KEY = "sensitive_patterns";

/** Glob metacharacters that make an MCP category impossible to address as one table. */
const MCP_WILDCARD_PATTERN = /[*?[\]]/;

/**
 * Canonical rulesync permission categories that carry a cross-tool meaning (see
 * the "Supported tool categories" list in `docs/reference/file-formats.md`).
 * A category in this set that has no Vibe builtin (`glob`, `notebookedit`) is
 * skipped with a warning rather than emitted, because `[tools.glob]` would look
 * applied while Vibe never reads it. Any *other* name is taken at face value as
 * a Vibe tool name — MCP tools publish as `<server>_<tool>` and Vibe's tool
 * manager resolves `[tools.<name>]` for every registered tool, builtin or not.
 * @see https://github.com/mistralai/mistral-vibe/blob/main/vibe/core/tools/manager.py
 */
const CANONICAL_PERMISSION_CATEGORIES = new Set([
  "bash",
  "read",
  "edit",
  "write",
  "webfetch",
  "websearch",
  "grep",
  "glob",
  "notebookedit",
  "agent",
  "external_directory",
]);

export class VibePermissions extends ToolPermissions {
  private readonly toml: VibeConfig;

  constructor(params: AiFileParams) {
    super({
      ...params,
      fileContent: params.fileContent ?? smolToml.stringify({}),
    });
    this.toml = parseVibeConfig(this.fileContent);
  }

  getToml(): VibeConfig {
    return this.toml;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolPermissionsSettablePaths {
    return {
      relativeDirPath: ".vibe",
      relativeFilePath: "config.toml",
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolPermissionsFromFileParams): Promise<VibePermissions> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const configContent = (await readFileContentOrNull(filePath)) ?? smolToml.stringify({});
    // A fragment that cannot be read fails the import, as it does for the MCP
    // servers: going on without its denies could loosen the rulesync source.
    const fragments = global ? await readVibeConfigFragments({ outputRoot }) : [];
    warnOnImportedVibePermissionFragments({ fragments, logger });
    const fileContent = withFragmentRestrictions({ configContent, fragments });

    return new VibePermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global,
    });
  }

  static async fromRulesyncPermissions({
    outputRoot = process.cwd(),
    rulesyncPermissions,
    validate = true,
    logger,
    global = false,
  }: ToolPermissionsFromRulesyncPermissionsParams): Promise<VibePermissions> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const config = parseExistingVibeConfig({ fileContent: existingContent, filePath });
    await warnOnGeneratedVibePermissionFragments({ outputRoot, global, logger });

    // Vibe has no all-tools table: `*` restrictions reach `bash` and withhold
    // the allows they cover in the other categories. Vibe has no pattern-level
    // ask either: each one is skipped, so it withholds the allows that cover it
    // (a catch-all allow falls back to `permission = "ask"`).
    // A withheld catch-all allow is written as `permission = "ask"` (Vibe's
    // default for a read tool may be "always"), a `*` path deny is also written
    // into the category's `denylist`. A category's own catch-all ask stays the
    // documented default its `allowlist` entries carve out of.
    const permission = withholdAllowsShadowedByAsks({
      permission: honorAllToolsRestrictions({
        permission: rulesyncPermissions.getJson().permission,
        toolLabel: "Vibe",
        logger,
        restateAs: restatesAsCategoryRule(["deny"]),
        // Vibe's read default may be "always", so `read` gets the `*`
        // restrictions even when the config has no `read` category.
        restateIntoAbsentCategories: RESTATED_ABSENT_CATEGORIES,
        downgradeWithheldCatchAll: true,
      }),
      toolLabel: "Vibe",
      logger,
      isSkippedAsk: ({ pattern }) => pattern !== CATCH_ALL_PATTERN,
    });
    const vibeOverride = rulesyncPermissions.getJson().vibe;

    const tools = toVibeToolsRecord(config.tools);
    // Read before any pass mutates a table: the fan-out fills a shell's
    // `sensitive_patterns` from `[tools.bash]` but never clears one, so an
    // asymmetry has to be judged against the file as authored.
    const diskShellPatterns = new Map(
      [VIBE_SHELL_CATEGORY, ...VIBE_SHELL_ALIAS_TOOL_NAMES].map((vibeToolName) => [
        vibeToolName,
        toStringArray(readVibeToolConfig({ tools, vibeToolName }).sensitive_patterns),
      ]),
    );
    const enabledTools = new Set(toStringArray(config.enabled_tools));
    const disabledTools = new Set(toStringArray(config.disabled_tools));

    // Only a category that actually writes something may take a shell alias out
    // of `bash`'s fan-out; see `expressesVibePermission`.
    const shellRules = permission[VIBE_SHELL_CATEGORY] ?? {};
    const { claimingCategories, shellAliases, standDownShells } = resolveShellFanOutPlan({
      config,
      permission,
      shellRules,
      vibeOverride,
      logger,
    });
    const resolveNames = createVibeToolNameResolver({
      categories: claimingCategories,
      shellAliases,
      logger,
    });
    // The override pass additionally honors its own per-shell entries: the base
    // fan-out above has already given every shell its permission, so a
    // `vibe.permission.<shell>` entry only needs to keep `bash`'s patterns from
    // overwriting the ones authored for that shell.
    const resolveOverrideNames = createVibeToolNameResolver({
      categories: [...claimingCategories, ...Object.keys(vibeOverride?.permission ?? {})],
      shellAliases,
    });

    // rulesync is the source of truth for every tool it configures, so drop any
    // stale enabled/disabled filters for those tools before reapplying the
    // current state. Filters for tools rulesync does not configure are kept as-is
    // (e.g. a user-defined `enabled_tools` entry for a Vibe-only tool).
    //
    // `disabled_tools` is the exception: that filter IS a base permission, and
    // only a category with a `*` rule states one. Clearing it for a category
    // holding pattern rules alone would silently promote a disabled tool to
    // "enabled, with a denylist" — the dangerous direction. (`enabled_tools`
    // needs no such guard: rulesync no longer writes it at all, so every entry
    // is legacy output being migrated away, and the removal is warned about
    // below.)
    // The two passes resolve the same categories, so a name Vibe cannot reach is
    // reported once rather than once per pass.
    const warnedUnreachable = new Set<string>();
    const warnedLegacyAllow = new Set<string>();
    const allowlistMode: VibeAllowlistMode = vibeOverride?.allowlist_mode ?? "replace";
    const removedEnabledTools = clearStaleToolFilters({
      permission,
      resolveNames,
      enabledTools,
      disabledTools,
    });
    retireLegacyToolTables({ permission, tools, disabledTools, logger });
    const enableSubagentsPatch = resolveEnableSubagentsPatch({
      rules: permission[VIBE_SUBAGENT_CATEGORY],
      logger,
    });
    const outsideWorkdirPatch = resolveOutsideWorkdirPatch({
      rules: permission[VIBE_OUTSIDE_WORKDIR_CATEGORY],
      logger,
    });

    // The `agent` category was translated to `enable_subagents` and the
    // `external_directory` category to `outside_workdir` above.
    const tableCategories = Object.entries(permission).filter(
      ([category]) =>
        category !== VIBE_SUBAGENT_CATEGORY && category !== VIBE_OUTSIDE_WORKDIR_CATEGORY,
    );
    retireWithheldAllows({
      source: rulesyncPermissions.getJson().permission,
      permission,
      tools,
      resolveNames,
    });
    for (const [category, rules] of tableCategories) {
      const vibeToolNames = resolveNames(category);
      if (vibeToolNames === undefined) {
        warnOnUnmappedCategory({ category, rules, logger });
        continue;
      }
      warnOnUnreachableToolName({ category, vibeToolNames, warned: warnedUnreachable, logger });
      warnOnLegacyAllowPromotion({
        vibeToolNames,
        tools,
        allowlistMode,
        warned: warnedLegacyAllow,
        logger,
      });
      const translatedRules = translateVibeWebToolRules({
        vibeToolNames,
        category,
        rules,
        tools,
        global,
        logger,
      });
      applyCategoryRules({
        vibeToolNames,
        category,
        rules: translatedRules,
        tools,
        enabledTools,
        disabledTools,
        allowlistMode,
        logger,
      });
      applyWebFetchSource({ vibeToolNames, rules: translatedRules, tools, global, logger });
    }

    applyStandDownShellDenies({ shellRules, tools, standDownShells, disabledTools, logger });
    warnOnGlobDisabledTools({ tools, disabledTools, logger });
    warnOnStrandedShellPatterns({
      diskShellPatterns,
      shellAliases,
      ownedShells: new Set(Object.keys(vibeOverride?.permission ?? {})),
      logger,
    });

    applyVibeSensitivePatterns({
      tools,
      vibeOverride,
      resolveNames: resolveOverrideNames,
      warnedUnreachable,
      logger,
    });

    // `enabled_tools` is exclusive, so removing an entry changes semantics for
    // every OTHER tool too: an emptied list activates all tools, while a
    // surviving list excludes the tools whose entries were just removed. The
    // removal is intended migration for entries earlier rulesync versions
    // wrote, but for a hand-authored exclusive list it is a silent flip — surface it
    // unless the override takes explicit ownership of the key.
    if (removedEnabledTools.length > 0 && vibeOverride?.enabled_tools === undefined && logger) {
      logger.warn(
        `Removed ${removedEnabledTools.join(", ")} from Vibe's exclusive enabled_tools list ` +
          `(rulesync owns the tools it configures and no longer expresses allows through that ` +
          `key); their [tools.<name>] permission carries the rule instead. Note that any entry ` +
          `left in enabled_tools keeps every tool outside it inactive, so an allow authored here ` +
          `stays switched off until the key is empty. If the exclusive narrowing was intentional, ` +
          `declare the full list explicitly via vibe.enabled_tools in .rulesync/permissions.jsonc.`,
      );
    }

    return new VibePermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey: sharedConfigFileKey(paths),
        feature: "permissions",
        existingContent,
        patch: {
          // An empty table header is pure noise in a file shared with the MCP
          // feature, and a category that expresses nothing Vibe can read leaves
          // `tools` empty.
          tools: Object.keys(tools).length > 0 ? tools : undefined,
          enabled_tools: resolveEnabledToolsPatch({ vibeOverride, enabledTools }),
          disabled_tools: disabledTools.size > 0 ? [...disabledTools].toSorted() : undefined,
          ...enableSubagentsPatch,
          ...outsideWorkdirPatch,
        },
        filePath,
      }),
      validate,
      global,
    });
  }

  toRulesyncPermissions(): RulesyncPermissions {
    const permission: PermissionsConfig["permission"] = {};
    const vibeOverridePermission: Record<string, { sensitive_patterns: string[] }> = {};

    // A non-empty `enabled_tools` is an exclusive allowlist ("if set, only
    // these tools will be active"), not a set of allow grants — importing it
    // as `"*": "allow"` misrepresented it. It is lifted verbatim into the
    // `vibe` override below instead, so the narrowing round-trips honestly.
    const enabledToolsList = toStringArray(this.toml.enabled_tools);
    // Two spellings of the same list, because they answer different questions.
    // The canonical names are the categories the filter denies; the raw names are
    // what upstream actually matches a table against. Vibe's `name_matches` is a
    // glob over the RAW tool name, so `disabled_tools = ["read"]` matches nothing
    // — reading it as the `read` category and letting it silence
    // `[tools.read_file]` would disable a tool upstream leaves running.
    const disabledToolEntries = normalizeVibeDisabledToolEntries(
      toStringArray(this.toml.disabled_tools),
    );
    // The entry is still imported as a deny for its canonical category even when
    // no builtin bears that raw name, because rulesync cannot see Vibe's registry:
    // `disabled_tools = ["read"]` matches no builtin, but an MCP server is free to
    // publish a tool called exactly that, and denying something already off is
    // harmless where dropping a real deny is not. A glob entry is carried out
    // verbatim for the same reason — as a category named `read_*`, which regenerates
    // the same `disabled_tools` entry and so keeps the glob's reach over the tools
    // rulesync cannot enumerate. The tables the glob is KNOWN to silence are denied
    // beside it, below: those names the file does state.
    for (const tool of disabledToolEntries) {
      ensurePermission(permission, toCanonicalToolName(tool))["*"] = "deny";
    }
    const disablesToolName = createVibeDisabledToolMatcher(disabledToolEntries);
    // `source = "off"` on native `web_fetch` (v3.2.3+) exposes no fetch tool at
    // all, so it switches the tool off just like a `disabled_tools` entry.
    const isSwitchedOff = ({
      vibeToolName,
      toolConfig,
    }: {
      vibeToolName: string;
      toolConfig: VibeToolConfig;
    }): boolean =>
      disablesToolName(vibeToolName) || isWebFetchSourceOff({ vibeToolName, toolConfig });
    // The categories a switched-off table lands in, remembered so the deny can be
    // re-asserted once every table has been read. Two Vibe tools can share one
    // category — a legacy `task` table and an `agent` one, `read_file` and a bare `read` MCP table —
    // and only one of them need be switched off, so whichever table came later
    // in the file would otherwise decide the category's base permission. That
    // made the import depend on the order the tables happen to sit in, and in
    // one of the two orders a tool the file switched off was imported as a live
    // allow. The deny wins in both orders instead.
    const silencedCategories = new Set<string>();
    // Which allow key the file uses, so a file written in "extend" mode
    // regenerates into `allowlist_extra` rather than `allowlist`.
    const allowKeyUsage = { replacing: false, extra: false };

    for (const [vibeToolName, toolConfig] of Object.entries(toVibeToolsRecord(this.toml.tools))) {
      const category = toCanonicalToolName(vibeToolName);
      // `disabled_tools` is applied last and unconditionally upstream, so a tool
      // this filter reaches — by name or by glob, see `createVibeDisabledToolMatcher`
      // — is unavailable no matter what its table says. Letting the
      // table win here would import that contradiction as a mere `ask` (or even
      // `always` plus an allowlist) and the next generate would drop the filter
      // entirely — a silent broadening of what the file already forbids. The deny
      // wins instead; drop the contradiction, not the guard. The patterns go with
      // it: they are just as inert upstream, and importing one as an `allow` would
      // carry a hole through a tool the file switched off into every OTHER tool's
      // generated config, where nothing is switched off. The category is denied here
      // rather than left to the loop above, because a glob entry carries out under
      // its own literal name (`read_*`) and would leave the table it silences
      // (`read_file` → the `read` category) with no deny at all.
      if (isSwitchedOff({ vibeToolName, toolConfig })) {
        silencedCategories.add(category);
        const denied = ensurePermission(permission, category);
        denied["*"] = "deny";
        // The table's deny patterns come across even though its allow patterns
        // do not, because a category can be shared: `read_file` and a bare
        // `read` MCP table both canonicalize to `read`. The patterns are just as
        // binding as the blanket deny and dropping them would lose a restriction
        // the file states outright, which is the broadening direction.
        for (const pattern of readImportedDenyPatterns({ vibeToolName, toolConfig })) {
          denied[pattern] = "deny";
        }
        continue;
      }
      const rules = ensurePermission(permission, category);
      const action = fromVibePermission(toolConfig.permission);
      if (action !== undefined) {
        rules["*"] = action;
      }
      for (const pattern of readImportedAllowPatterns({ toolConfig, usage: allowKeyUsage })) {
        rules[pattern] = "allow";
      }
      for (const pattern of readImportedDenyPatterns({ vibeToolName, toolConfig })) {
        rules[pattern] = "deny";
      }
      capImportedWebFetch({ vibeToolName, toolConfig, rules });

      // `sensitive_patterns` (escalate-to-ASK-when-ALWAYS) has no canonical
      // action, so it round-trips through the `vibe` override rather than the
      // shared block.
      const sensitivePatterns = toStringArray(toolConfig.sensitive_patterns);
      if (sensitivePatterns.length > 0) {
        vibeOverridePermission[category] = { sensitive_patterns: sensitivePatterns };
      }
    }

    for (const category of silencedCategories) {
      ensurePermission(permission, category)["*"] = "deny";
    }

    // `enable_subagents = false` takes subagents away from the agent outright,
    // so it wins over whatever a legacy `[tools.task]` table said.
    if (this.toml.enable_subagents === false) {
      ensurePermission(permission, VIBE_SUBAGENT_CATEGORY)["*"] = "deny";
    }

    // The top-level `outside_workdir` is the native form of the canonical
    // `external_directory` category, so it wins over a legacy
    // `[tools.external_directory]` table an earlier rulesync wrote.
    const outsideWorkdir = this.toml.outside_workdir;
    if (typeof outsideWorkdir === "string" && VIBE_OUTSIDE_WORKDIR_VALUES.has(outsideWorkdir)) {
      ensurePermission(permission, VIBE_OUTSIDE_WORKDIR_CATEGORY)["*"] =
        outsideWorkdir === "deny" ? "deny" : "ask";
    }

    warnOnUnresolvableDisabledTools({ entries: disabledToolEntries, tools: this.toml.tools });

    // Drop categories that ended up with no rules (e.g. a Vibe tool that carries
    // only `sensitive_patterns`, which routes into the `vibe` override) so the
    // shared block does not accumulate empty `{}` entries.
    for (const [category, rules] of Object.entries(permission)) {
      if (Object.keys(rules).length === 0) {
        delete permission[category];
      }
    }

    collapseFannedShellAliases({ permission, vibeOverridePermission });

    const vibeOverride: Record<string, unknown> = {};
    if (Object.keys(vibeOverridePermission).length > 0) {
      vibeOverride.permission = vibeOverridePermission;
    }
    if (enabledToolsList.length > 0) {
      vibeOverride.enabled_tools = enabledToolsList;
    }
    Object.assign(vibeOverride, resolveImportedAllowlistMode(allowKeyUsage));

    const json: PermissionsConfig =
      Object.keys(vibeOverride).length > 0 ? { permission, vibe: vibeOverride } : { permission };

    return this.toRulesyncPermissionsDefault({
      fileContent: JSON.stringify(json, null, 2),
    });
  }

  validate(): ValidationResult {
    try {
      parseVibeConfig(this.fileContent);
      return { success: true, error: null };
    } catch (error) {
      return {
        success: false,
        error: new Error(`Failed to parse Vibe permissions TOML: ${formatError(error)}`),
      };
    }
  }
}

/**
 * The top-level keys an import takes a deny from in the fragments too: leaving
 * it out would hand a looser rule to the other tools. Anything else they can
 * say is not imported (see `withFragmentRestrictions`).
 */
const VIBE_FRAGMENT_RESTRICTION_KEYS = [
  "disabled_tools",
  "enable_subagents",
  "outside_workdir",
] as const;

/** The top-level keys rulesync reads from `config.toml` only; see the import below. */
const VIBE_CONFIG_ONLY_PERMISSION_KEYS = ["tools", "enabled_tools"] as const;

/**
 * `config.toml` with the denies of the user config fragments, the way Vibe
 * v3.2.4+ merges the fragments (`~/.vibe/config.d/*.toml`) below it: the
 * `disabled_tools` lists are concatenated, and the last file that sets another
 * key decides it. A key a fragment decides is taken only when it denies
 * (`enable_subagents = false`, `outside_workdir = "deny"`): an `ask` is Vibe's
 * default, and importing it would replace a deny of the rulesync source or of
 * a legacy `[tools.external_directory]` table. `[tools.*]` and `enabled_tools` are left to `config.toml`:
 * reproducing Vibe's merge of those (`allowlist_extra`, the `web_fetch`
 * policy) would risk importing a permission Vibe does not grant.
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.2.7/vibe/core/config/layers/fragments.py
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.2.7/vibe/core/config/builder.py
 */
function withFragmentRestrictions({
  configContent,
  fragments,
}: {
  configContent: string;
  fragments: readonly VibeConfigFragment[];
}): string {
  const setsRestriction = fragments.some(({ config }) =>
    VIBE_FRAGMENT_RESTRICTION_KEYS.some((key) => Object.hasOwn(config, key)),
  );
  if (!setsRestriction) {
    return configContent;
  }
  const config = parseVibeConfig(configContent);
  const layers = [...fragments.map((fragment) => fragment.config), config];
  const disabledTools = layers.flatMap((layer) => toStringArray(layer.disabled_tools));
  const merged: Record<string, unknown> = { ...config };
  if (disabledTools.length > 0) {
    merged.disabled_tools = [...new Set(disabledTools)];
  }
  for (const [key, deny] of [
    ["enable_subagents", false],
    ["outside_workdir", "deny"],
  ] as const) {
    if (layers.findLast((layer) => Object.hasOwn(layer, key))?.[key] === deny) {
      merged[key] = deny;
    }
  }
  return smolToml.stringify(merged);
}

function warnOnImportedVibePermissionFragments({
  fragments,
  logger,
}: {
  fragments: VibeConfigFragment[];
  logger?: Logger;
}): void {
  const where = `Vibe config fragments in ${VIBE_CONFIG_FRAGMENTS_DISPLAY_PATH} set permission keys`;
  const imported = describeVibeConfigFragmentsSettingKeys({
    fragments,
    keys: VIBE_FRAGMENT_RESTRICTION_KEYS,
  });
  if (imported.length > 0) {
    logger?.warn(
      `${where}: ${imported.join(", ")}. What they deny is imported, merged as Vibe merges it; ` +
        "the fragments keep applying in Vibe whatever rulesync generates later.",
    );
  }
  const skipped = describeVibeConfigFragmentsSettingKeys({
    fragments,
    keys: VIBE_CONFIG_ONLY_PERMISSION_KEYS,
  });
  if (skipped.length > 0) {
    logger?.warn(
      `${where}: ${skipped.join(", ")}. They are not imported: rulesync reads those keys from ` +
        "~/.vibe/config.toml only. Move them into config.toml to import them.",
    );
  }
}

/** A fragment still applies beneath what rulesync writes into `config.toml`. */
async function warnOnGeneratedVibePermissionFragments({
  outputRoot,
  global,
  logger,
}: {
  outputRoot: string;
  /** Vibe reads fragments only beside the user config. */
  global: boolean;
  logger?: Logger;
}): Promise<void> {
  if (!global) {
    return;
  }
  const fragments = await readVibeConfigFragmentsForWarning({ outputRoot, logger });
  const described = describeVibeConfigFragmentsSettingKeys({
    fragments,
    keys: [...VIBE_CONFIG_ONLY_PERMISSION_KEYS, ...VIBE_FRAGMENT_RESTRICTION_KEYS],
  });
  if (described.length === 0) {
    return;
  }
  logger?.warn(
    `Vibe config fragments in ${VIBE_CONFIG_FRAGMENTS_DISPLAY_PATH} set permission keys: ` +
      `${described.join(", ")}. They still apply: rulesync writes only ~/.vibe/config.toml, and ` +
      "Vibe v3.2.4+ merges the fragments below it ([tools.*] key by key, disabled_tools " +
      "appended), so they can widen or narrow what rulesync generates.",
  );
}

/**
 * Drop the stale `enabled_tools` / `disabled_tools` entries of every tool
 * rulesync is about to configure, so the current state is reapplied cleanly.
 * Returns the `enabled_tools` entries that were removed, which the caller warns
 * about because that key is an exclusive allowlist.
 */
function clearStaleToolFilters({
  permission,
  resolveNames,
  enabledTools,
  disabledTools,
}: {
  permission: PermissionsConfig["permission"];
  resolveNames: (category: string) => string[] | undefined;
  enabledTools: Set<string>;
  disabledTools: Set<string>;
}): string[] {
  const removedEnabledTools: string[] = [];
  for (const [category, rules] of Object.entries(permission)) {
    const statesBasePermission = Object.hasOwn(rules, "*");
    for (const vibeToolName of resolveNames(category) ?? []) {
      if (enabledTools.delete(vibeToolName)) {
        removedEnabledTools.push(vibeToolName);
      }
      if (statesBasePermission) {
        disabledTools.delete(vibeToolName);
      }
    }
  }
  return removedEnabledTools;
}

/**
 * Remove the tables (and `disabled_tools` entries) earlier rulesync versions
 * wrote for the categories in {@link VIBE_RETIRED_TOOL_TABLES}, once the
 * author configures that category again. They are inert on Vibe 3.x, and
 * `[tools.grep]` makes every session open with a config warning.
 */
function retireLegacyToolTables({
  permission,
  tools,
  disabledTools,
  logger,
}: {
  permission: PermissionsConfig["permission"];
  tools: Record<string, VibeToolConfig>;
  disabledTools: Set<string>;
  logger?: Logger;
}): void {
  const removed: string[] = [];
  for (const [category, legacyToolName] of Object.entries(VIBE_RETIRED_TOOL_TABLES)) {
    if (!Object.hasOwn(permission, category)) {
      continue;
    }
    if (Object.hasOwn(tools, legacyToolName)) {
      delete tools[legacyToolName];
      removed.push(`[tools.${legacyToolName}]`);
    }
    if (disabledTools.delete(legacyToolName)) {
      removed.push(`disabled_tools entry '${legacyToolName}'`);
    }
  }
  if (removed.length > 0) {
    logger?.warn(
      `Removed ${removed.join(", ")} from the Vibe config: Vibe 3.x does not read ` +
        `[tools.grep], the former 'task' subagent tool or an 'external_directory' tool ` +
        `(the 'external_directory' category is written to outside_workdir instead), so those ` +
        `entries had no effect.`,
    );
  }
}

/**
 * Report the rules of a category that has no Vibe tool table. `grep` gets its
 * own message: Vibe 3.x has no grep tool — "the agent searches through the
 * shell", so `rg` and `grep` follow `[tools.bash]` — and the author needs to
 * know where the restriction has to be written instead.
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.0.2/vibe/app_server/_ignored_tool_settings.py
 */
function warnOnUnmappedCategory({
  category,
  rules,
  logger,
}: {
  category: string;
  rules: Record<string, PermissionAction>;
  logger?: Logger;
}): void {
  const ruleCount = Object.keys(rules).length;
  if (ruleCount === 0) {
    return;
  }
  if (category === "grep") {
    logger?.warn(
      `Vibe has no grep tool (searching goes through the shell, so 'rg' and 'grep' follow ` +
        `[tools.bash]); skipping ${ruleCount} 'grep' rule(s). Author a 'bash' rule such as ` +
        `"grep *" or "rg *" to restrict searching on Vibe.`,
    );
    return;
  }
  logger?.warn(
    `Vibe has no tool table for the '${category}' category; skipping ${ruleCount} ` +
      `rule(s) instead of emitting an inert [tools.${category}] table.`,
  );
}

/**
 * Translate the canonical `agent` category into Vibe's `enable_subagents`
 * switch (v2.26.1+), the only subagent control the Unified Harness reads. A
 * `*` deny writes `enable_subagents = false`; a `*` allow or ask removes the
 * key, leaving subagents on. Without a `*` rule the key is left as the file
 * has it. Pattern rules have no Vibe equivalent and are skipped with a warning.
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.0.2/README.md
 */
function resolveEnableSubagentsPatch({
  rules,
  logger,
}: {
  rules: Record<string, PermissionAction> | undefined;
  logger?: Logger;
}): { enable_subagents?: false | undefined } {
  if (rules === undefined) {
    return {};
  }
  const patternCount = Object.keys(rules).filter((pattern) => pattern !== "*").length;
  if (patternCount > 0) {
    logger?.warn(
      `Vibe can only switch subagents on or off as a whole (enable_subagents); skipping ` +
        `${patternCount} pattern rule(s) of the '${VIBE_SUBAGENT_CATEGORY}' category.`,
    );
  }
  const action = rules["*"];
  if (action === undefined) {
    return {};
  }
  if (action === "ask") {
    logger?.warn(
      `Vibe cannot prompt before spawning a subagent; the '${VIBE_SUBAGENT_CATEGORY}' ` +
        `category's "*": "ask" leaves subagents enabled.`,
    );
  }
  return { enable_subagents: action === "deny" ? false : undefined };
}

/**
 * Translate the canonical `external_directory` category into Vibe's top-level
 * `outside_workdir` setting (v3.0.3+), which decides whether a file or shell
 * tool call reaching outside the working directory prompts (`"ask"`, the
 * default) or is refused with a tool error (`"deny"`). A `*` deny or ask writes
 * that value; a `*` allow has no Vibe value, so it is warned about and the key
 * is removed, leaving Vibe's default prompt. Without a `*` rule the key is left
 * as the file has it. Pattern rules are skipped with a warning: path grants go
 * in a tool's `allowlist` (`vibe-path:...`) instead.
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.0.3/README.md
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.0.3/vibe/app_server/_unified_permissions.py
 */
function resolveOutsideWorkdirPatch({
  rules,
  logger,
}: {
  rules: Record<string, PermissionAction> | undefined;
  logger?: Logger;
}): { outside_workdir?: "ask" | "deny" | undefined } {
  if (rules === undefined) {
    return {};
  }
  const patternCount = Object.keys(rules).filter((pattern) => pattern !== "*").length;
  if (patternCount > 0) {
    logger?.warn(
      `Vibe's outside_workdir applies to every path outside the working directory; skipping ` +
        `${patternCount} pattern rule(s) of the '${VIBE_OUTSIDE_WORKDIR_CATEGORY}' category. ` +
        `Grant a path through a tool's allowlist ("vibe-path:...") in the Vibe config instead.`,
    );
  }
  const action = rules["*"];
  if (action === undefined) {
    return {};
  }
  if (action === "allow") {
    logger?.warn(
      `Vibe's outside_workdir only takes "ask" or "deny"; the ` +
        `'${VIBE_OUTSIDE_WORKDIR_CATEGORY}' category's "*": "allow" leaves Vibe's default, ` +
        `which prompts before reaching outside the working directory.`,
    );
    return { outside_workdir: undefined };
  }
  return { outside_workdir: action };
}

/**
 * Apply the Vibe-scoped override's per-tool `sensitive_patterns` (patterns that
 * escalate to ASK even when the base permission is ALWAYS). rulesync owns this
 * list for any category the override names: a present list is set, an empty
 * one clears it. Categories not named keep whatever the existing file had.
 */
function applyVibeSensitivePatterns({
  tools,
  vibeOverride,
  resolveNames,
  warnedUnreachable,
  logger,
}: {
  tools: Record<string, VibeToolConfig>;
  vibeOverride: VibePermissionsOverride | undefined;
  resolveNames: (category: string) => string[] | undefined;
  warnedUnreachable: Set<string>;
  logger?: Logger;
}): void {
  for (const [category, toolOverride] of Object.entries(vibeOverride?.permission ?? {})) {
    const vibeToolNames = resolveNames(category);
    if (vibeToolNames === undefined) {
      logger?.warn(
        `Vibe has no tool table for the '${category}' category; skipping its ` +
          `vibe.permission.${category}.sensitive_patterns override.`,
      );
      continue;
    }
    warnOnUnreachableToolName({ category, vibeToolNames, warned: warnedUnreachable, logger });
    // The override block carries `sensitive_patterns` only. Anything else in it
    // is a restriction the author wrote and rulesync silently discards — say so,
    // because the base permission from the shared block can be its exact
    // opposite.
    const unsupportedKeys = Object.keys(toolOverride).filter(
      (key) => key !== VIBE_OVERRIDE_SUPPORTED_KEY,
    );
    if (unsupportedKeys.length > 0) {
      logger?.warn(
        `vibe.permission.${category} carries ${unsupportedKeys.join(", ")}, but the Vibe override ` +
          `only expresses '${VIBE_OVERRIDE_SUPPORTED_KEY}'; author the base permission and the ` +
          `allow/deny patterns in the shared 'permission' block instead. Ignoring those keys.`,
      );
    }
    const patterns = toStringArray(toolOverride.sensitive_patterns);
    // Anything past the first name is a `bash` fan-out alias. `sensitive_patterns`
    // is outside the state `resolveFanOutShellAliases` compares, so an alias can
    // still hold escalation patterns of its own here — and those are the author's
    // only defense once the base permission becomes ALWAYS. Keep them, and merge
    // the override's patterns in alongside rather than replacing either side.
    const [primaryToolName, ...aliasToolNames] = vibeToolNames;
    const primaryPatterns =
      primaryToolName === undefined
        ? []
        : toStringArray(
            readVibeToolConfig({ tools, vibeToolName: primaryToolName }).sensitive_patterns,
          );
    const divergingAliases = aliasToolNames.filter((aliasToolName) => {
      const existing = toStringArray(
        readVibeToolConfig({ tools, vibeToolName: aliasToolName }).sensitive_patterns,
      );
      // An empty list states no decision — it is the absent key spelled out, and
      // Vibe's own `BaseToolConfig` dumps the key that way — so it must not count
      // as patterns of the shell's own, the same rule `describe` applies to
      // `allowlist`/`denylist`.
      return existing.length > 0 && !arePatternListsEqual(existing, primaryPatterns);
    });
    if (divergingAliases.length > 0) {
      // An empty override list clears the patterns everywhere else, but a
      // diverging alias keeps its own — there is nothing to merge into it, so say
      // that instead of announcing a merge that does not happen.
      logger?.warn(
        patterns.length === 0
          ? `Keeping the existing Vibe sensitive_patterns of ${divergingAliases.join(", ")} ` +
              `even though vibe.permission.${category}.sensitive_patterns is empty, because an ` +
              `empty list clears only the patterns this override owns and that shell authored ` +
              `its own. Delete them from config.toml to clear them.`
          : `Merging vibe.permission.${category}.sensitive_patterns into the existing Vibe ` +
              `sensitive_patterns of ${divergingAliases.join(", ")} rather than replacing them, ` +
              `because the existing config.toml already sets different patterns for that shell. ` +
              `Author vibe.permission.${divergingAliases.join(", ")}.sensitive_patterns to own ` +
              `its list outright.`,
      );
    }

    for (const vibeToolName of vibeToolNames) {
      const nextTool = readVibeToolConfig({ tools, vibeToolName });
      // A diverging alias keeps its own patterns and gains the override's: a
      // `sensitive_patterns` hit only escalates to ASK (`_is_sensitive` in
      // `vibe/core/tools/builtins/bash.py` forces `_is_unconditionally_allowed`
      // false), so the union can restrict that shell but never broaden it.
      const merged = divergingAliases.includes(vibeToolName)
        ? [...new Set([...toStringArray(nextTool.sensitive_patterns), ...patterns])]
        : patterns;
      if (merged.length > 0) {
        nextTool.sensitive_patterns = merged.toSorted();
      } else {
        delete nextTool.sensitive_patterns;
      }
      // An override that only clears patterns has nothing left to say about a
      // tool the file never mentioned; emitting a bare `[tools.<name>]` for it
      // would be noise the fan-out then multiplies across all three shells.
      if (Object.keys(nextTool).length === 0 && !Object.hasOwn(tools, vibeToolName)) {
        continue;
      }
      tools[vibeToolName] = nextTool;
    }
  }
}

/**
 * Rewrite the rules of a category that lands on Vibe's native web tools
 * (v3.2.3+) into the spellings those tools read, before the generic per-tool
 * pass writes them. Every other category is returned unchanged.
 *
 * - `web_search` has a base permission only (`WebSearchConfig.permission`,
 *   default `always`), so its pattern rules are skipped with a warning.
 * - `web_fetch` matches `allowlist` entries against the request's exact origin
 *   (`_origin_in_allowlist`), and never reads the generic `denylist`: a deny goes
 *   to `denied_domains` (exact host, `*.sub` or `**.apex-and-sub`), which "always
 *   wins over allowed_domains and allowlist". An allow that names less than one
 *   whole origin, or more than one, is skipped (writing its origin would widen it);
 *   a deny scoped to a port or path is widened to its whole host, the safe
 *   direction, and both are reported.
 * - A deny either tool cannot express is skipped, and what it named then falls
 *   to the tool's base permission. So a base permission that would auto-approve
 *   it (`always`, from a `*` allow, from the table already on disk when the
 *   category states no `*` rule, or from `web_search`'s own default) is
 *   written as `ask` instead, with a warning.
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.2.3/vibe/core/tools/builtins/web_fetch.py
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.2.3/vibe/core/tools/builtins/web_search.py
 */
function translateVibeWebToolRules({
  vibeToolNames,
  category,
  rules,
  tools,
  global,
  logger,
}: {
  vibeToolNames: readonly string[];
  category: string;
  rules: Record<string, PermissionAction>;
  tools: Record<string, VibeToolConfig>;
  global: boolean;
  logger?: Logger;
}): Record<string, PermissionAction> {
  const [primaryToolName] = vibeToolNames;
  if (primaryToolName === VIBE_WEB_SEARCH_TOOL) {
    const diskPermission = readVibeToolConfig({ tools, vibeToolName: primaryToolName }).permission;
    return translateWebSearchRules({ category, rules, diskPermission, logger });
  }
  if (primaryToolName === VIBE_WEB_FETCH_TOOL) {
    const diskPermission = readVibeToolConfig({ tools, vibeToolName: primaryToolName }).permission;
    return translateWebFetchRules({ category, rules, diskPermission, global, logger });
  }
  return rules;
}

function translateWebSearchRules({
  category,
  rules,
  diskPermission,
  logger,
}: {
  category: string;
  rules: Record<string, PermissionAction>;
  diskPermission: unknown;
  logger?: Logger;
}): Record<string, PermissionAction> {
  const translated: Record<string, PermissionAction> = Object.create(null);
  const skipped: string[] = [];
  let skipsDeny = false;
  for (const [pattern, action] of Object.entries(rules)) {
    if (pattern === CATCH_ALL_PATTERN) {
      translated[pattern] = action;
    } else {
      skipped.push(pattern);
      skipsDeny ||= action === "deny";
    }
  }
  // `WebSearchConfig.permission` defaults to `always`, so with no `*` rule and
  // nothing on disk every query, the denied ones included, runs unasked.
  const baseFromRules = translated[CATCH_ALL_PATTERN] !== undefined;
  const autoApproves = skipsDeny
    ? describeAutoApprovingBase({
        catchAll: translated[CATCH_ALL_PATTERN],
        diskPermission,
        toolDefault: "allow",
        vibeToolName: VIBE_WEB_SEARCH_TOOL,
      })
    : undefined;
  if (autoApproves !== undefined) {
    translated[CATCH_ALL_PATTERN] = "ask";
  }
  if (skipped.length > 0) {
    logger?.warn(
      `Vibe's web_search tool has a base permission only, so it cannot restrict single ` +
        `queries; skipping ${skipped.length} '${category}' pattern rule(s): ` +
        `${displayVibeEntries(skipped)}. Use a '*' rule to set [tools.web_search] permission.` +
        (autoApproves === undefined
          ? ""
          : ` A deny among them would otherwise leave every query auto-approved by ` +
            `${autoApproves}, so [tools.web_search] is written as permission = "ask".` +
            (baseFromRules ? "" : keptAskNote(VIBE_WEB_SEARCH_TOOL))),
    );
  }
  return translated;
}

/**
 * What would auto-approve the inputs a skipped deny named: the category's `*`
 * allow, or, when the category states no `*` rule, the `permission =
 * "always"` already on disk or the tool's own default. `undefined` when the
 * base permission already asks or denies.
 */
function describeAutoApprovingBase({
  catchAll,
  diskPermission,
  toolDefault,
  vibeToolName,
}: {
  catchAll: PermissionAction | undefined;
  diskPermission: unknown;
  toolDefault: PermissionAction;
  vibeToolName: string;
}): string | undefined {
  if (catchAll !== undefined) {
    return catchAll === "allow" ? "the '*' allow" : undefined;
  }
  if (diskPermission !== undefined) {
    return fromVibePermission(diskPermission) === "allow"
      ? `the permission = ${JSON.stringify(diskPermission)} already in [tools.${vibeToolName}]`
      : undefined;
  }
  return toolDefault === "allow" ? `Vibe's default for ${vibeToolName} ("always")` : undefined;
}

/**
 * The note for a `permission = "ask"` written over a base that came from the
 * file or the tool's default rather than from a `*` rule: the next generate
 * reads that `ask` back as the base, so removing the skipped deny later does
 * not restore the auto-approval.
 */
function keptAskNote(vibeToolName: string): string {
  return (
    ` Removing the deny later does not undo this, because that "ask" is then what ` +
    `[tools.${vibeToolName}] holds: set it back by hand to auto-approve again.`
  );
}

/**
 * The skipped `web_fetch` deny hosts stay reachable under the base permission,
 * so a base that auto-approves (a catch-all allow, or with no catch-all rule
 * the `permission = "always"` already on disk) would approve exactly what the
 * author denied: write `ask` instead, and warn. (`WebFetchConfig.permission`
 * defaults to `ask`, so a table without one needs nothing.)
 */
function askOverSkippedWebFetchDenies({
  category,
  translated,
  skippedDenies,
  diskPermission,
  logger,
}: {
  category: string;
  translated: Record<string, PermissionAction>;
  skippedDenies: string[];
  diskPermission: unknown;
  logger?: Logger;
}): void {
  const baseFromRules = translated[CATCH_ALL_PATTERN] !== undefined;
  const autoApproves = describeAutoApprovingBase({
    catchAll: translated[CATCH_ALL_PATTERN],
    diskPermission,
    toolDefault: "ask",
    vibeToolName: VIBE_WEB_FETCH_TOOL,
  });
  if (autoApproves !== undefined) {
    translated[CATCH_ALL_PATTERN] = "ask";
  }
  logger?.warn(
    `Vibe's web_fetch denied_domains accepts an exact host, '*.sub' or '**.apex-and-sub' ` +
      `only; skipping ${skippedDenies.length} '${category}' deny rule(s) that cannot be ` +
      `written that way: ${displayVibeEntries(skippedDenies)}. Those hosts stay reachable ` +
      `under the base permission` +
      (autoApproves === undefined
        ? ""
        : `, so instead of leaving them auto-approved by ${autoApproves}, ` +
          `[tools.web_fetch] is written as permission = "ask"`) +
      `; restrict them in [tools.web_fetch] by hand.` +
      (autoApproves === undefined || baseFromRules ? "" : keptAskNote(VIBE_WEB_FETCH_TOOL)),
  );
}

function translateWebFetchRules({
  category,
  rules,
  diskPermission,
  global,
  logger,
}: {
  category: string;
  rules: Record<string, PermissionAction>;
  diskPermission: unknown;
  global: boolean;
  logger?: Logger;
}): Record<string, PermissionAction> {
  const translated: Record<string, PermissionAction> = Object.create(null);
  const skippedAllows: string[] = [];
  const skippedDenies: string[] = [];
  const widenedDenies: string[] = [];
  for (const [pattern, action] of Object.entries(rules)) {
    // A catch-all is the base permission, and a pattern-level ask is skipped
    // (and reported) by the generic pass, as for every other tool.
    if (pattern === CATCH_ALL_PATTERN || action === "ask") {
      translated[pattern] = action;
      continue;
    }
    if (action === "allow") {
      const origin = toVibeWebFetchOrigin(pattern);
      if (origin === undefined) {
        skippedAllows.push(pattern);
      } else {
        translated[origin] = "allow";
      }
      continue;
    }
    const domain = toVibeDeniedDomain(pattern);
    if (domain === undefined) {
      skippedDenies.push(pattern);
      continue;
    }
    if (domain.widened) {
      widenedDenies.push(pattern);
    }
    translated[domain.pattern] = "deny";
  }

  if (skippedAllows.length > 0) {
    logger?.warn(
      `Vibe's web_fetch allowlist matches exact origins (scheme://host[:port]) only; ` +
        `skipping ${skippedAllows.length} '${category}' allow rule(s) that do not name one ` +
        `whole origin: ${displayVibeEntries(skippedAllows)}.`,
    );
  }
  if (skippedDenies.length > 0) {
    askOverSkippedWebFetchDenies({ category, translated, skippedDenies, diskPermission, logger });
  }
  if (widenedDenies.length > 0) {
    logger?.warn(
      `Vibe's web_fetch denied_domains blocks whole hosts, so the '${category}' deny ` +
        `rule(s) ${displayVibeEntries(widenedDenies)} now block every scheme, port and ` +
        `path of their host.`,
    );
  }
  const grantsAccess = Object.values(translated).includes("allow");
  if (!global && grantsAccess) {
    logger?.warn(
      `Vibe merges a project [tools.web_fetch] over the user config tighten-only: a project ` +
        `permission applies only when it is stricter, and a project allowlist keeps only ` +
        `origins the user config already allows. The '${category}' allow rule(s) cannot ` +
        `widen web_fetch beyond ~/.vibe/config.toml; generate them with --global for that.`,
    );
  }
  return translated;
}

/**
 * Make the `webfetch` restrictions govern the route Vibe actually fetches
 * through. With `source` unset or `"auto"`, Vibe v3.2.3 serves fetches through
 * the builtin `connector_web_search.open_url` connector tool whenever it is
 * ready, and `[tools.web_fetch]` — `permission`, `denied_domains`, the
 * `disabled_tools` entry — governs only the local `web_fetch` tool.
 *
 * Only the `web_fetch` table is touched; other tables return at once.
 *
 * - A `*` deny writes `source = "off"`, which exposes neither route. It is the
 *   one `source` value a project config can set: the project-over-user merge
 *   keeps the user's `source` unless the project's is `"off"`.
 * - A deny pattern needs `source = "local"`. A `*` ask does not: the
 *   connector's `open_url` already defaults to ask (it is in neither
 *   `_ALLOWED_BY_DEFAULT` nor `_PINNED_ALLOWED` in `_unified_permissions.py`).
 *   In global mode it is written over an unset or `"auto"` source; in project
 *   mode it would be ignored, so a warning asks for it in the user config. An
 *   explicit `"connector"` is left alone and warned about; `"local"` and
 *   `"off"` already apply the rules.
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.2.3/vibe/app_server/web_tools/_source.py
 */
function applyWebFetchSource({
  vibeToolNames,
  rules,
  tools,
  global,
  logger,
}: {
  vibeToolNames: readonly string[];
  rules: Record<string, PermissionAction>;
  tools: Record<string, VibeToolConfig>;
  global: boolean;
  logger?: Logger;
}): void {
  if (vibeToolNames[0] !== VIBE_WEB_FETCH_TOOL) {
    return;
  }
  const catchAll = lookupOwn({ record: rules, key: CATCH_ALL_PATTERN });
  const tool = readVibeToolConfig({ tools, vibeToolName: VIBE_WEB_FETCH_TOOL });
  const source = tool.source;
  if (catchAll === "deny") {
    if (source !== "off") {
      tool.source = "off";
      tools[VIBE_WEB_FETCH_TOOL] = tool;
    }
    return;
  }
  if (source === "off") {
    // An earlier `*` deny wrote it, or the author did; either way a category
    // that no longer denies everything is left switched off, so say so.
    if (catchAll !== undefined || Object.values(rules).includes("allow")) {
      logger?.warn(
        `[tools.web_fetch] has source = "off", so Vibe exposes no web fetch tool and the ` +
          `'webfetch' rules other than a '*' deny have no effect. Remove the source key ` +
          `(rulesync writes it for a '*' deny but never removes it) to turn web fetching ` +
          `back on.`,
      );
    }
    return;
  }
  // Only a deny pattern needs the local route. A `*` ask does not: the
  // connector's open_url asks by default too (it is not allowed by default
  // upstream), so switching the route for it would change more than was asked.
  const restricts = Object.entries(rules).some(
    ([pattern, action]) => pattern !== CATCH_ALL_PATTERN && action === "deny",
  );
  if (!restricts || source === "local") {
    return;
  }
  const bypass =
    `Vibe fetches through the connector_web_search.open_url connector tool when it is ` +
    `available, and [tools.web_fetch] permission and denied_domains do not govern that tool`;
  if (source === "connector") {
    logger?.warn(
      `[tools.web_fetch] has source = "connector": ${bypass}, so the 'webfetch' ` +
        `deny rules do not apply. Set source = "local" to enforce them.`,
    );
    return;
  }
  if (global) {
    tool.source = "local";
    tools[VIBE_WEB_FETCH_TOOL] = tool;
    logger?.warn(
      `Wrote source = "local" to [tools.web_fetch]: with source unset or "auto", ${bypass}, ` +
        `so the 'webfetch' deny rules would not apply.`,
    );
    return;
  }
  logger?.warn(
    `With [tools.web_fetch] source unset or "auto", ${bypass}, so the 'webfetch' ` +
      `deny rules apply only when the connector is unavailable. A project config cannot ` +
      `change that (Vibe keeps the user config's source unless the project sets "off"): set ` +
      `source = "local" under [tools.web_fetch] in ~/.vibe/config.toml, or generate with --global.`,
  );
}

/**
 * The origin a canonical `webfetch` allow names, in the `scheme://host[:port]`
 * form Vibe's `web_fetch` allowlist matches: a URL with no path, or with a
 * path that covers the whole origin (`/`, `/*`, `/**`). Any other pattern
 * (a narrower path, a wildcard host, a bare domain) would be widened or
 * reinterpreted by an origin entry, so it yields `undefined`.
 */
function toVibeWebFetchOrigin(pattern: string): string | undefined {
  const match = /^(https?):\/\/([a-z0-9_.-]+)(:\d+)?(?:\/(?:\*\*?)?)?$/i.exec(pattern.trim());
  if (!match) {
    return undefined;
  }
  const [, scheme = "", host = "", port = ""] = match;
  if (!/^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/i.test(host)) {
    return undefined;
  }
  return `${scheme.toLowerCase()}://${host.toLowerCase()}${port}`;
}

/**
 * The `denied_domains` entry a canonical `webfetch` deny reduces to: its host,
 * in Vibe's domain-pattern syntax (exact, `*.sub` or `**.apex-and-sub`), with
 * the scheme, port and path dropped — `widened` reports that — because
 * `denied_domains` blocks a whole host over every scheme and port. A host Vibe's syntax cannot express (`*example.com`, `api.*.com`)
 * yields `undefined`.
 */
function toVibeDeniedDomain(pattern: string): { pattern: string; widened: boolean } | undefined {
  const trimmed = pattern.trim();
  const withoutScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const namesScheme = withoutScheme !== trimmed;
  const slash = withoutScheme.indexOf("/");
  const authority = slash === -1 ? withoutScheme : withoutScheme.slice(0, slash);
  const path = slash === -1 ? "" : withoutScheme.slice(slash);
  const portMatch = /:[\d*]+$/.exec(authority);
  const host = portMatch ? authority.slice(0, portMatch.index) : authority;
  if (!/^(\*\*?\.)?[a-z0-9_-]+(\.[a-z0-9_-]+)*\.?$/i.test(host)) {
    return undefined;
  }
  const widened = namesScheme || portMatch !== null || !["", "/", "/*", "/**"].includes(path);
  return { pattern: host.toLowerCase(), widened };
}

/**
 * Translate one canonical category's rules into the tool's `[tools.<name>]`
 * table and the top-level `disabled_tools` filter, mutating `tools` and the
 * filter sets in place.
 */
function applyCategoryRules({
  vibeToolNames,
  category,
  rules,
  tools,
  enabledTools,
  disabledTools,
  allowlistMode,
  logger,
}: {
  vibeToolNames: string[];
  category: string;
  rules: Record<string, PermissionAction>;
  tools: Record<string, VibeToolConfig>;
  enabledTools: Set<string>;
  disabledTools: Set<string>;
  allowlistMode: VibeAllowlistMode;
  logger?: Logger;
}): void {
  const [primaryToolName, ...aliasToolNames] = vibeToolNames;
  if (primaryToolName === undefined) {
    return;
  }

  applyCategoryRulesToTool({
    vibeToolName: primaryToolName,
    category,
    rules,
    tools,
    enabledTools,
    disabledTools,
    allowlistMode,
    logger,
  });

  // A category that expresses nothing Vibe can read (only pattern-level `ask`,
  // or no rules at all) states no permission, so it must not push `[tools.bash]`'s
  // existing one onto shells the file never configured — that would broaden them
  // to whatever `bash` happens to allow, silently and in the dangerous direction.
  if (!expressesVibePermission(rules)) {
    return;
  }

  // The fan-out must leave every shell holding the SAME permission state as the
  // primary table, so mirror it rather than merging each alias with its own
  // previous contents. Merging diverges the very first time `[tools.bash]`
  // carries an entry the aliases lack — which rulesync's own output does as soon
  // as a hand-authored `denylist` is merged into `bash` — and that divergence
  // then stands the fan-out down forever, silently stranding every later `bash`
  // deny on POSIX only. Mirroring is safe precisely because
  // `resolveFanOutShellAliases` has already excluded any alias that states a
  // decision of its own: what is left either matches `bash` or says nothing.
  for (const aliasToolName of aliasToolNames) {
    mirrorFanOutState({ tools, primaryToolName, aliasToolName, disabledTools, allowlistMode });
  }
}

/** Copy the primary tool's permission state onto one fan-out alias. */
function mirrorFanOutState({
  tools,
  primaryToolName,
  aliasToolName,
  disabledTools,
  allowlistMode,
}: {
  tools: Record<string, VibeToolConfig>;
  primaryToolName: string;
  aliasToolName: string;
  disabledTools: Set<string>;
  allowlistMode: VibeAllowlistMode;
}): void {
  const primaryTool: Record<string, unknown> = readVibeToolConfig({
    tools,
    vibeToolName: primaryToolName,
  });
  const nextTool: Record<string, unknown> = readVibeToolConfig({
    tools,
    vibeToolName: aliasToolName,
  });
  for (const key of fanOutPermissionKeys(allowlistMode)) {
    const value = primaryTool[key];
    // An empty `allowlist` switches the tool's defaults off. It is kept on the
    // table that already had it (see `writeAllowPatterns`), but spreading it
    // onto a shell that never set the key would turn off Vibe's defaults on a
    // shell the author never configured.
    if (
      key === "allowlist" &&
      Array.isArray(value) &&
      value.length === 0 &&
      !Object.hasOwn(nextTool, key)
    ) {
      continue;
    }
    if (value === undefined) {
      delete nextTool[key];
    } else {
      nextTool[key] = Array.isArray(value) ? [...value] : value;
    }
  }

  // `sensitive_patterns` is outside the mirrored state, because the
  // `vibe.permission` pass owns it and addresses each shell by name. But an
  // alias that has none of its own would otherwise receive `[tools.bash]`'s
  // permission while its ASK escalation stayed behind — spreading an allow and
  // dropping the guard that came with it. Fill it in; never overwrite.
  const primaryPatterns = primaryTool.sensitive_patterns;
  if (nextTool.sensitive_patterns === undefined && Array.isArray(primaryPatterns)) {
    // Copied in the order it was authored rather than sorted. Rulesync sorts the
    // lists it owns, but this one belongs to `[tools.bash]`, which is left in
    // authored order because reordering a key rulesync does not write is a diff
    // for nothing. Sorting only the copy made the two spellings of one guard
    // differ, which reads as a divergence between the shells and is not one. A
    // non-array value is left behind rather than replicated onto two more tables.
    nextTool.sensitive_patterns = [...primaryPatterns];
  }

  // `disabled_tools` membership is part of that shared state and is mirrored even
  // when the category itself did not state a base permission: the three shells are
  // one decision, and leaving the alias out would re-diverge them and stand the
  // fan-out down on the next generate. (`enabled_tools` needs no handling here —
  // `clearStaleToolFilters` already removed every name this category resolves to,
  // and warned about it.)
  if (disabledTools.has(primaryToolName)) {
    disabledTools.add(aliasToolName);
  } else {
    disabledTools.delete(aliasToolName);
  }

  // Unmanaged keys the alias already had (a `timeout`, an editor setting) are
  // kept; a table left with nothing at all is not created.
  if (Object.keys(nextTool).length === 0 && !Object.hasOwn(tools, aliasToolName)) {
    return;
  }
  tools[aliasToolName] = nextTool;
}

/** Write one canonical category's rules into a single `[tools.<name>]` table. */
function applyCategoryRulesToTool({
  vibeToolName,
  category,
  rules,
  tools,
  enabledTools,
  disabledTools,
  allowlistMode,
  logger,
}: {
  vibeToolName: string;
  category: string;
  rules: Record<string, PermissionAction>;
  tools: Record<string, VibeToolConfig>;
  enabledTools: Set<string>;
  disabledTools: Set<string>;
  allowlistMode: VibeAllowlistMode;
  logger?: Logger;
}): void {
  const existingTool = readVibeToolConfig({ tools, vibeToolName });
  const nextTool: VibeToolConfig = { ...existingTool };
  const allow = new Set(readVibeToolPatterns({ toolConfig: existingTool, kind: "allow" }));
  // Native `web_fetch` never consults `denylist`; its deny surface is
  // `denied_domains` (see `translateVibeWebToolRules`), so that is the list the
  // deny patterns merge into, and the inert generic keys are left as authored.
  const denyKey = vibeToolName === VIBE_WEB_FETCH_TOOL ? "denied_domains" : "denylist";
  const deny = new Set(
    denyKey === "denied_domains"
      ? toStringArray(existingTool.denied_domains)
      : readVibeToolPatterns({ toolConfig: existingTool, kind: "deny" }),
  );
  // `allowlist_extra` (Vibe v3.2.0+) adds to the tool's defaults instead of
  // replacing them. In "extend" mode it is the key rulesync writes, so what is
  // already there joins the merge. In "replace" mode it is left as authored (it
  // holds the "Always allow" choices Vibe itself saves), and a canonical allow it
  // already grants is not copied into `allowlist`, where it would newly replace
  // the defaults — an import of such a table must regenerate it unchanged.
  const existingExtra = toStringArray(existingTool.allowlist_extra);
  const extend = allowlistMode === "extend";
  const grantedByExtraOnly = new Set(
    extend ? [] : existingExtra.filter((pattern) => !allow.has(pattern)),
  );
  for (const pattern of extend ? existingExtra : []) {
    allow.add(pattern);
  }

  for (const [pattern, action] of Object.entries(rules)) {
    if (pattern === "*") {
      applyWildcardPermission({ action, toolConfig: nextTool });
      if (action === "deny") {
        disabledTools.add(vibeToolName);
        enabledTools.delete(vibeToolName);
      } else if (action === "allow") {
        // Deliberately NOT added to `enabled_tools`: that key is an exclusive
        // allowlist upstream ("if set, only these tools will be active"), so
        // appending tools here to express an allow silently switched off every
        // other builtin and MCP tool. The `[tools.<name>] permission =
        // "always"` entry written above already expresses the allow completely.
        disabledTools.delete(vibeToolName);
      }
      continue;
    }

    if (action === "ask") {
      logger?.warn(
        `Vibe permissions do not support pattern-level "ask" rules. Skipping ${category}: ${pattern}`,
      );
      continue;
    }

    if (action === "allow") {
      if (!grantedByExtraOnly.has(pattern)) {
        allow.add(pattern);
      }
    } else {
      deny.add(pattern);
    }
  }

  // Vibe's per-tool config honors `allowlist`/`denylist` (BaseToolConfig);
  // the legacy `allow`/`deny` keys are tolerated (extra="allow") but never
  // consulted. Emit the canonical keys and drop any legacy keys carried over
  // from the existing file so a server is never left with both.
  delete nextTool.allow;
  if (denyKey === "denylist") {
    delete nextTool.deny;
  }
  // An empty list states nothing, so it is dropped rather than carried over from
  // the existing file — otherwise the fan-out mirrors the empty key onto every
  // shell as pure noise.
  writeAllowPatterns({ nextTool, existingTool, allow, extend, vibeToolName, logger });
  if (deny.size > 0) {
    nextTool[denyKey] = [...deny].toSorted();
  } else {
    delete nextTool[denyKey];
  }

  // A category with no expressible rule (`{}`, or only skipped `ask` patterns)
  // has nothing to say about the tool. Emitting `[tools.<name>]` for it would be
  // noise, and the fan-out would multiply that noise across all three shells.
  if (Object.keys(nextTool).length === 0 && !Object.hasOwn(tools, vibeToolName)) {
    return;
  }
  tools[vibeToolName] = nextTool;
}

/**
 * Write the merged allow patterns to the key `vibe.allowlist_mode` selects.
 * An empty list states nothing, so it is dropped rather than carried over from
 * the existing file — otherwise the fan-out mirrors the empty key onto every
 * shell as pure noise.
 */
function writeAllowPatterns({
  nextTool,
  existingTool,
  allow,
  extend,
  vibeToolName,
  logger,
}: {
  nextTool: VibeToolConfig;
  existingTool: VibeToolConfig;
  allow: ReadonlySet<string>;
  extend: boolean;
  vibeToolName: string;
  logger?: Logger;
}): void {
  const allowKey = extend ? "allowlist_extra" : "allowlist";
  // An `allowlist` on disk is never dropped for being empty: upstream it still
  // replaces the tool's defaults, so `allowlist = []` is the explicit guard that
  // switches Vibe's built-in auto-allows off, and deleting it would widen the
  // tool. Only an absent or additive key is left out when it has nothing in it.
  const keepsEmptyAllowlist = !extend && Array.isArray(existingTool.allowlist);
  if (allow.size > 0 || keepsEmptyAllowlist) {
    nextTool[allowKey] = [...allow].toSorted();
  } else {
    delete nextTool[allowKey];
  }
  if (!extend || !Array.isArray(existingTool.allowlist)) {
    return;
  }
  if (existingTool.allowlist.length === 0) {
    // The same guard in "extend" mode: its patterns (none) have nothing to fold
    // into `allowlist_extra`, and it keeps the defaults off as authored.
    nextTool.allowlist = [];
    return;
  }
  delete nextTool.allowlist;
  // Dropping `allowlist` brings back what it replaced: the tool's built-in
  // defaults and the lower layers' additions. That is what "extend" asks for,
  // but it widens the tool, so it is said out loud.
  logger?.warn(
    `Moved the 'allowlist' of [tools.${vibeToolName}] into 'allowlist_extra' ` +
      `(vibe.allowlist_mode is "extend"). Vibe's built-in defaults for this tool and the ` +
      `'allowlist_extra' entries of lower config layers apply again; Vibe builds older than ` +
      `v3.2.0 ignore 'allowlist_extra'.`,
  );
}

/**
 * Remove from the existing tables what the current restrictions forbid. The
 * per-tool pass merges into the `allowlist` already on disk and only sets
 * `permission` when the category states a `*` rule, so a regenerate would
 * otherwise keep an `allowlist` entry (an earlier generate's, or a
 * hand-written one) that auto-approves what a canonical ask or deny now
 * covers, or the `permission = "always"` an earlier config wrote for an allow
 * that is now withheld. Only the tables of categories the config manages are
 * touched, and only entries that overlap a restriction are removed. A
 * category's own catch-all ask is the documented default its allowlist carves
 * out of, so it removes nothing.
 */
function retireWithheldAllows({
  source,
  permission,
  tools,
  resolveNames,
}: {
  source: PermissionsConfig["permission"];
  permission: PermissionsConfig["permission"];
  tools: Record<string, VibeToolConfig>;
  resolveNames: (category: string) => string[] | undefined;
}): void {
  const allToolsRestrictions = Object.entries(
    lookupOwn({ record: source, key: ALL_TOOLS_PERMISSION_CATEGORY }) ?? {},
  ).filter(
    ([pattern, action]) => action === "deny" || (action === "ask" && pattern !== CATCH_ALL_PATTERN),
  );
  for (const [category, rules] of Object.entries(source)) {
    if (category === ALL_TOOLS_PERMISSION_CATEGORY) continue;
    const honored = lookupOwn({ record: permission, key: category }) ?? {};
    const withheld = new Set(
      Object.entries(rules)
        .filter(([pattern, action]) => action === "allow" && honored[pattern] !== "allow")
        .map(([pattern]) => pattern),
    );
    const ownRestrictions = Object.entries(honored).filter(
      ([pattern, action]) => action !== "allow" && pattern !== CATCH_ALL_PATTERN,
    );
    const restrictions = [
      ...ownRestrictions.map(([pattern]) => ({ pattern, fromAllToolsCategory: false })),
      ...allToolsRestrictions.map(([pattern]) => ({ pattern, fromAllToolsCategory: true })),
    ];
    const globShadowed = createShadowingRestrictionsTest(restrictions, {
      comparesCommands: mayCompareCommands(category),
    });
    // `webfetch` patterns are URLs or domains, so they are compared as URLs
    // (`evil.com` covers an on-disk `https://evil.com/x` allowlist entry).
    const shadowed =
      category === WEBFETCH_PERMISSION_CATEGORY
        ? (pattern: string): boolean =>
            restrictions.some((restriction) => urlPatternsOverlap(restriction.pattern, pattern))
        : (pattern: string): boolean => globShadowed(pattern).length > 0;
    const retires = (pattern: string): boolean =>
      withheld.has(pattern) ||
      (restrictions.length > 0 && honored[pattern] !== "allow" && shadowed(pattern));
    for (const vibeToolName of resolveNames(category) ?? []) {
      if (!Object.hasOwn(tools, vibeToolName)) continue;
      const tool = readVibeToolConfig({ tools, vibeToolName });
      for (const key of ["allow", "allowlist", "allowlist_extra"] as const) {
        if (tool[key] !== undefined) {
          tool[key] = toStringArray(tool[key]).filter((pattern) => !retires(pattern));
        }
      }
      // An additive list left empty states nothing. (An emptied `allowlist`
      // stays: `allowlist = []` still replaces the defaults, so dropping it
      // would widen the tool.)
      if (tool.allowlist_extra !== undefined && tool.allowlist_extra.length === 0) {
        delete tool.allowlist_extra;
      }
      if (
        withheld.size > 0 &&
        tool.permission === "always" &&
        !Object.hasOwn(honored, CATCH_ALL_PATTERN)
      ) {
        tool.permission = "ask";
      }
      tools[vibeToolName] = tool;
    }
  }
}

/**
 * `enabled_tools` is an exclusive allowlist and therefore only ever
 * rulesync-authored explicitly, through `vibe.enabled_tools`. When the
 * override declares it (even empty), rulesync owns the whole list; when it
 * does not, the on-disk list survives minus the entries the caller's cleanup
 * loop removed for rulesync-configured tools (which also migrates away the
 * exclusive entries earlier rulesync versions wrote for allow rules).
 */
function resolveEnabledToolsPatch({
  vibeOverride,
  enabledTools,
}: {
  vibeOverride: VibePermissionsOverride | undefined;
  enabledTools: Set<string>;
}): string[] | undefined {
  if (vibeOverride?.enabled_tools !== undefined) {
    const declared = [...new Set(toStringArray(vibeOverride.enabled_tools))];
    return declared.length > 0 ? declared.toSorted() : undefined;
  }
  return enabledTools.size > 0 ? [...enabledTools].toSorted() : undefined;
}

/**
 * Parse the existing Vibe config a write merges into, naming the file in
 * the error (the parser's own message is reduced by `formatError` to its
 * reason and position, so a credential in the file is not echoed).
 */
function parseExistingVibeConfig({
  fileContent,
  filePath,
}: {
  fileContent: string;
  filePath: string;
}): VibeConfig {
  try {
    return parseVibeConfig(fileContent);
  } catch (error) {
    throw new Error(`Failed to parse existing Vibe config at ${filePath}: ${formatError(error)}`, {
      cause: error,
    });
  }
}

function parseVibeConfig(fileContent: string): VibeConfig {
  const parsed = smolToml.parse(fileContent || smolToml.stringify({}));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  return { ...(parsed as Record<string, unknown>) };
}

/**
 * Build the category → `[tools.<name>]` resolver shared by the shared-permission
 * loop and the Vibe override loop, so both agree on which tables `bash`'s
 * fan-out owns by construction instead of recomputing it and drifting apart.
 *
 * `categories` is the set allowed to claim a table. For the shared-permission
 * pass it holds only the categories that actually write one, so a
 * `vibe.permission.<alias>` entry — which can carry `sensitive_patterns` and
 * nothing else (see `VibePermissionsOverride`) — never strips the base `bash`
 * permission from a shell. For the override pass those entries ARE included,
 * because by then every shell already has its permission and the only thing
 * left to protect is the shell's own patterns.
 */
function createVibeToolNameResolver({
  categories,
  shellAliases,
  logger,
}: {
  categories: readonly string[];
  shellAliases: readonly string[];
  logger?: Logger;
}): (category: string) => string[] | undefined {
  // Resolving a non-`bash` category never consults the fan-out, so the empty
  // arguments here are inert — this pass exists only to learn the translated
  // names the other categories occupy.
  const claimedBy = new Map<string, string>();
  for (const category of categories) {
    if (category === VIBE_SHELL_CATEGORY) {
      continue;
    }
    const names = resolveVibeToolNames({ category, claimedToolNames: new Set(), shellAliases: [] });
    for (const vibeToolName of names ?? []) {
      const owner = claimedBy.get(vibeToolName);
      if (owner !== undefined) {
        logger?.warn(
          `The '${owner}' and '${category}' categories both resolve to [tools.${vibeToolName}]; ` +
            `their allow/deny patterns are merged, and the last base permission applied wins.`,
        );
        continue;
      }
      claimedBy.set(vibeToolName, category);
      if (
        VIBE_SHELL_ALIAS_TOOL_NAMES.includes(vibeToolName) &&
        categories.includes(VIBE_SHELL_CATEGORY)
      ) {
        logger?.warn(
          `The '${category}' category writes [tools.${vibeToolName}], which is one of Vibe's ` +
            `Windows managed shells, so the 'bash' category is no longer fanned out to it.`,
        );
      }
    }
  }

  const claimedToolNames = new Set(claimedBy.keys());
  return (category: string) => resolveVibeToolNames({ category, claimedToolNames, shellAliases });
}

/**
 * Whether a category's rules produce anything Vibe can read, and therefore
 * whether the category may claim a `[tools.<name>]` table out of `bash`'s
 * fan-out. A category holding only pattern-level `ask` rules (which Vibe cannot
 * express) or no rules at all writes no table — letting it claim `powershell`
 * would drop the `bash` deny for that shell and put nothing in its place, which
 * is the dangerous direction.
 */
/** What the `bash` category has to spread across the managed shells. */
type VibeShellFanOutKind = "permission" | "patterns" | "none";

/**
 * A `vibe.permission.bash` entry alone spreads `sensitive_patterns` and nothing
 * else, so it must not be reported as a `bash` *permission* that does or does
 * not reach a shell.
 */
function resolveShellFanOutKind({
  shellRules,
  vibeOverride,
}: {
  shellRules: Record<string, PermissionAction>;
  vibeOverride: VibePermissionsOverride | undefined;
}): VibeShellFanOutKind {
  if (expressesVibePermission(shellRules)) {
    return "permission";
  }
  return Object.hasOwn(vibeOverride?.permission ?? {}, VIBE_SHELL_CATEGORY) ? "patterns" : "none";
}

function expressesVibePermission(rules: Record<string, PermissionAction>): boolean {
  return Object.entries(rules).some(([pattern, action]) => pattern === "*" || action !== "ask");
}

/**
 * The Vibe tool tables a permission category writes to, or `undefined` when the
 * category has nowhere to land.
 *
 * A canonical category with a Vibe builtin maps to that builtin's name
 * (`bash` additionally fanning out to the Windows managed shells, see
 * {@link VIBE_SHELL_ALIAS_TOOL_NAMES}). A canonical category *without* one
 * (`glob`, `notebookedit`) resolves to `undefined`: Vibe has no such tool, so a
 * `deny` authored there would look applied while being silently inert — the
 * dangerous direction. There is no correct name to rename to, so the caller
 * skips it with a warning (the grokbuild adapter's pattern). `grep` is in the
 * same position since Vibe 3.x, and `agent` goes to `enable_subagents`
 * instead of a table.
 *
 * A canonical MCP category (`mcp__<server>__<tool>`) is translated to Vibe's own
 * published MCP name, `<server>_<tool>` — see {@link toVibeMcpToolName}. Every
 * other name is taken at face value as a Vibe tool name and written to
 * `[tools.<name>]`, because Vibe's tool manager looks the table up by tool name
 * without restricting it to builtins.
 */
function resolveVibeToolNames({
  category,
  claimedToolNames,
  shellAliases,
}: {
  category: string;
  claimedToolNames: ReadonlySet<string>;
  shellAliases: readonly string[];
}): string[] | undefined {
  // Vibe's config has per-tool tables only, so there is no all-tools table for a
  // bare `"*"` category. `disabled_tools` does match glob patterns (`name_matches`
  // in `vibe/core/utils/matching.py`), but an entry there removes the tool from
  // the registry outright rather than acting as a default the sibling
  // `[tools.<name>]` tables can override, so `disabled_tools = ["*"]` would
  // silently swallow every `allow` authored next to the wildcard.
  // @see https://github.com/mistralai/mistral-vibe/blob/main/vibe/core/tools/manager.py
  if (category === "*") {
    return undefined;
  }

  if (category.startsWith(MCP_CATEGORY_PREFIX)) {
    return toVibeMcpToolName(category);
  }

  const builtin = lookupOwn({ record: CANONICAL_TO_VIBE_TOOL_NAMES, key: category });
  if (builtin === undefined) {
    return CANONICAL_PERMISSION_CATEGORIES.has(category) ? undefined : [category];
  }

  if (builtin !== VIBE_SHELL_CATEGORY) {
    return [builtin];
  }

  // A table another category already owns wins over the fan-out; that category
  // writes it. The claim is checked on the *translated* name, so an MCP category
  // that happens to land on `git_bash` takes the alias too, instead of the
  // winner depending on `Object.entries` order.
  return [builtin, ...shellAliases.filter((name) => !claimedToolNames.has(name))];
}

/**
 * Vibe publishes an MCP tool as `f"{alias}_{remote.name}"`, where the alias is
 * the server's name — so rulesync's canonical `mcp__github__create_issue`
 * addresses `[tools.github_create_issue]`. Writing the canonical spelling
 * verbatim would produce a table Vibe never looks up: an inert deny, the
 * dangerous direction.
 *
 * Only the FIRST separator is split, matching the `zed-permissions.ts` and
 * `cursor-permissions.ts` precedent: upstream concatenates the two names without
 * escaping either, so a tool called `create__issue` is legitimately
 * `github_create__issue`.
 *
 * A server-scoped category (`mcp__github`, no tool part) resolves to
 * `undefined`: Vibe has no server-level permission table, only per-tool ones.
 *
 * The translation is one-way. Vibe's name carries no `mcp` marker and its
 * separator is the same `_` that appears inside server and tool names, so import
 * cannot tell `github_create_issue` from a builtin-shaped name and keeps it
 * as-is. Regenerating from that imported name writes the same table, so the
 * emitted config still round-trips.
 * @see https://github.com/mistralai/mistral-vibe/blob/main/vibe/core/mcp/tools.py
 */
function toVibeMcpToolName(category: string): string[] | undefined {
  const [server, ...toolParts] = category.slice(MCP_CATEGORY_PREFIX.length).split("__");
  const tool = toolParts.join("__");
  if (!server || !tool) {
    return undefined;
  }
  // A wildcard (`mcp__github__*`, `mcp__*__create_issue`) has no single table to
  // land in either: Vibe glob-matches `disabled_tools` entries, but a
  // `[tools.<name>]` lookup is exact, so `[tools."github_*"]` would be an inert
  // deny. Dropped with a warning, as `zed-permissions.ts` drops the same shapes.
  if (MCP_WILDCARD_PATTERN.test(server) || MCP_WILDCARD_PATTERN.test(tool)) {
    return undefined;
  }
  return [`${server}_${tool}`];
}

/**
 * Sort the Windows managed-shell tables into the ones `bash`'s fan-out may write
 * and the ones it has to stand down from, before any of that is reported.
 *
 * The two questions are separate on purpose. What a table already says is read
 * from the file alone; what to tell the user about it depends on what the `bash`
 * category has to spread, which the caller knows and this does not.
 */
function classifyFanOutShellCandidates({
  tools,
  disabledTools,
  claimedShells,
  allowlistMode,
}: {
  tools: Record<string, VibeToolConfig>;
  disabledTools: ReadonlySet<string>;
  /** Shells another category writes by name; neither claimed nor reported here. */
  claimedShells: ReadonlySet<string>;
  allowlistMode: VibeAllowlistMode;
}): { candidates: string[]; fanOutTargets: string[]; preserved: string[] } {
  // A table states a decision through its base permission and its allow/deny
  // patterns, plus `disabled_tools` membership. `enabled_tools` membership is
  // deliberately NOT part of it: that key is an exclusive registry filter, not a
  // per-tool permission, and counting it let `enabled_tools = ["powershell"]`
  // take that shell out of a `bash` deny AND leave it the only active tool.
  const stateOf = (name: string) => {
    const table = Object.hasOwn(tools, name) ? (tools[name] ?? {}) : {};
    // Compare the same union rulesync writes back (see `readVibeToolPatterns`),
    // so `[tools.bash] allow` next to `[tools.git_bash] allowlist` is the same
    // decision rather than a divergence. Authoring order is not part of it
    // either — upstream matches with `any()` and first-hit — and an empty list
    // states nothing at all, being the absent key spelled out.
    //
    // `allowlist_extra` is compared on its own rather than folded into the allow
    // union: it adds to the defaults where `allowlist` replaces them, so the same
    // patterns under the two keys are two different decisions. It is compared
    // only in "extend" mode, the one where the fan-out mirrors it: in "replace"
    // mode a shell's own "Always allow" entries are left where they are and must
    // not stand that shell down from `bash`'s permission.
    const kinds =
      allowlistMode === "extend"
        ? (["allow", "deny", "allowlist_extra"] as const)
        : (["allow", "deny"] as const);
    const patterns = kinds.flatMap((kind) => {
      const value = (
        kind === "allowlist_extra"
          ? [...new Set(toStringArray(table.allowlist_extra))]
          : readVibeToolPatterns({ toolConfig: table, kind })
      ).toSorted();
      return value.length > 0 ? [[kind, value] as const] : [];
    });
    // A key whose value is not a list reads as no patterns above, yet the author
    // plainly meant it as a decision. Vibe's own `BaseToolConfig` types these as
    // `list[str]`, so the file fails to load upstream either way and nothing it
    // asks for is in force — but of the two ways to be wrong about it, deleting
    // the key is the one the author cannot recover from. Treat it as a decision
    // and stand the fan-out down.
    const malformed = (
      ["allow", "allowlist", "allowlist_extra", "deny", "denylist"] as const
    ).flatMap((key) =>
      table[key] !== undefined && !Array.isArray(table[key]) ? [[key, table[key]] as const] : [],
    );
    return {
      managed: [
        ...(table.permission === undefined ? [] : [["permission", table.permission] as const]),
        ...patterns,
        ...(malformed.length > 0 ? [["malformed", malformed] as const] : []),
      ],
      disabled: disabledTools.has(name),
    };
  };
  // A table holding none of those — absent, empty, or carrying only keys this
  // comparison leaves out (an editor setting, or the `sensitive_patterns` the
  // `vibe.permission` pass owns and addresses per shell) — has no decision to
  // preserve.
  const statesDecision = (name: string): boolean => {
    const state = stateOf(name);
    return state.managed.length > 0 || state.disabled;
  };
  const describe = (name: string): string => JSON.stringify(stateOf(name));
  const bashState = describe(VIBE_SHELL_CATEGORY);
  // A shell its own category writes is neither a fan-out target nor something
  // this fan-out kept: reporting it would announce a stand-down that never
  // happened, and claim `bash`'s permission does not reach a shell whose own
  // category is about to give it one.
  const candidates = VIBE_SHELL_ALIAS_TOOL_NAMES.filter((name) => !claimedShells.has(name));
  const fanOutTargets = candidates.filter(
    (name) => !statesDecision(name) || describe(name) === bashState,
  );
  // Warn only about what is actually being kept from the shell. Announcing that
  // "the 'bash' permission does NOT apply" while the shared block has no `bash`
  // category points at a permission the file never authored.
  const preserved = candidates.filter((name) => !fanOutTargets.includes(name));
  return { candidates, fanOutTargets, preserved };
}

/**
 * The Windows managed-shell tables `bash`'s fan-out may claim: those the existing
 * config file says nothing about, plus those whose state is identical to
 * `bash`'s and therefore a previous fan-out coming back.
 *
 * An alias the file already configures *differently* is a decision someone made
 * outside this category. Overwriting it would broaden a `permission = "never"`
 * into whatever the canonical `bash` category says, so it is left untouched
 * instead and keeps round-tripping as its own category.
 *
 * Only the keys the fan-out itself writes take part in that comparison.
 * `applyCategoryRules` carries unmanaged keys (a `timeout`, an editor setting)
 * over for `bash` but never copies them to the aliases, so comparing whole
 * tables would make rulesync's OWN output look hand-authored from the second
 * generate onward and freeze the fan-out permanently — a `bash` deny would stop
 * reaching the Windows shells.
 */
function resolveFanOutShellAliases({
  config,
  fanOut,
  tightening,
  denyPatterns,
  claimedShells,
  allowlistMode,
  logger,
}: {
  config: VibeConfig;
  /** What the `bash` category has to spread: a permission, only `sensitive_patterns`, or nothing. */
  fanOut: VibeShellFanOutKind;
  /** Whether that permission denies every pattern, and so can only restrict. */
  tightening: boolean;
  /** The category's own deny patterns, which a stand-down still merges into a shell. */
  denyPatterns: readonly string[];
  /** Shells another category writes by name; neither claimed nor reported here. */
  claimedShells: ReadonlySet<string>;
  allowlistMode: VibeAllowlistMode;
  logger?: Logger;
}): { aliases: string[]; standDown: string[] } {
  const tools = toVibeToolsRecord(config.tools);
  const disabledTools = new Set(toStringArray(config.disabled_tools));
  const { candidates, fanOutTargets, preserved } = classifyFanOutShellCandidates({
    tools,
    disabledTools,
    claimedShells,
    allowlistMode,
  });
  if (preserved.length === 0 || fanOut === "none") {
    return { aliases: fanOutTargets, standDown: preserved };
  }

  if (fanOut === "patterns") {
    logger?.warn(
      `vibe.permission.bash.sensitive_patterns is not fanned out to ${preserved.join(", ")}, ` +
        `because the existing config.toml already configures that shell differently from 'bash'. ` +
        `Author vibe.permission.${preserved.join(", ")}.sensitive_patterns to set its patterns.`,
    );
    return { aliases: fanOutTargets, standDown: preserved };
  }

  // Standing down protects a decision made outside the category from being
  // *broadened* — a `permission = "never"` overwritten by whatever `bash` says.
  // A `bash` category that denies every pattern cannot broaden anything: the
  // shell ends up disabled outright, which is at least as strict as whatever it
  // held. Letting the stand-down win there would leave a deny the author wrote
  // silently absent from one of the three shells, which is the exact failure
  // this fan-out exists to prevent, so tightening always reaches every shell.
  if (tightening) {
    logger?.warn(
      `Overwriting the existing Vibe permission for ${preserved.join(", ")} with the 'bash' ` +
        `category, because that category denies every pattern and a deny must reach every ` +
        `managed shell. Its own allowlist/denylist entries are replaced too, since the shell ` +
        `ends up disabled outright. Author ${preserved.join(", ")} as its own category to keep ` +
        `a different permission for it.`,
    );
    return { aliases: candidates, standDown: [] };
  }

  // A shell whose only decision is its `disabled_tools` membership has no table
  // at all, so nothing is merged into it — saying otherwise would promise a deny
  // that was never written (it is off the registry, so none is needed).
  const offRegistry = preserved.filter(
    (name) => !Object.hasOwn(tools, name) && disabledTools.has(name),
  );
  // Promise the merge only where it actually happens. It does not when the
  // category has no deny patterns to spread, and it does not when the shell
  // spells its own deny key as a scalar — `applyStandDownShellDenies` leaves such
  // a table alone and says so, which left the two warnings contradicting each
  // other about the same shell.
  const onRegistry = preserved.filter((name) => !offRegistry.includes(name));
  const merged = onRegistry.filter(
    (name) =>
      denyPatterns.length > 0 &&
      malformedDenyKeysOf(readVibeToolConfig({ tools, vibeToolName: name })).length === 0,
  );
  const untouched = onRegistry.filter((name) => !merged.includes(name));
  if (merged.length > 0) {
    logger?.warn(
      `Keeping the existing Vibe permission for ${merged.join(", ")} instead of fanning the ` +
        `'bash' category out to it, because the existing config.toml already configures that ` +
        `shell differently from 'bash'. Only the 'bash' deny patterns are merged into it; its ` +
        `base permission and allow patterns are NOT changed.`,
    );
  }
  if (untouched.length > 0) {
    logger?.warn(
      `Keeping the existing Vibe permission for ${untouched.join(", ")} instead of fanning the ` +
        `'bash' category out to it, because the existing config.toml already configures that ` +
        `shell differently from 'bash'. Nothing from the category reaches it: its base ` +
        `permission, allow patterns and deny patterns all stay as authored.`,
    );
  }
  if (offRegistry.length > 0) {
    logger?.warn(
      `Not fanning the 'bash' category out to ${offRegistry.join(", ")}, because the existing ` +
        `config.toml disables that shell through 'disabled_tools' and gives it no table of its ` +
        `own. Nothing is written for it — an entry there would be inert, since the shell is off ` +
        `Vibe's registry entirely.`,
    );
  }
  return { aliases: fanOutTargets, standDown: preserved };
}

/**
 * The `bash` category's own deny patterns — the pattern rules only, since the
 * `*` rule is the base permission and is spread by the fan-out rather than
 * merged.
 */
function shellDenyPatternsOf(shellRules: Record<string, PermissionAction>): string[] {
  return Object.entries(shellRules)
    .filter(([pattern, action]) => pattern !== "*" && action === "deny")
    .map(([pattern]) => pattern);
}

/**
 * The deny keys a table spells as something other than a list.
 *
 * Such a key reads as no patterns at all, so merging into it would replace what
 * the author wrote rather than add to it — the one direction they cannot
 * recover from. Both the decision to leave the table alone and the warning that
 * announces a merge read this, so that the two cannot disagree about the same
 * shell.
 */
function malformedDenyKeysOf(toolConfig: VibeToolConfig): string[] {
  return (["deny", "denylist"] as const).filter(
    (key) => toolConfig[key] !== undefined && !Array.isArray(toolConfig[key]),
  );
}

/**
 * Merge the `bash` category's `deny` patterns into the shells the fan-out stood
 * down from.
 *
 * A stand-down keeps a decision made outside the category from being *broadened*,
 * so the shell keeps its own base permission and allow patterns. Its `denylist`
 * is a different matter: Vibe resolves a denylist match before the allowlist and
 * before the configured permission (`_find_denylist_match` in
 * `vibe/core/tools/builtins/bash.py`, `resolve_path_permission` in
 * `vibe/core/tools/utils.py`), so adding entries can only ever restrict that
 * shell. Leaving them out is exactly what a stand-down must not cost: a `deny`
 * the author wrote, silently absent from one of the three managed shells.
 * @see https://github.com/mistralai/mistral-vibe/blob/main/vibe/core/tools/builtins/bash.py
 */
function applyStandDownShellDenies({
  shellRules,
  tools,
  standDownShells,
  disabledTools,
  logger,
}: {
  shellRules: Record<string, PermissionAction>;
  tools: Record<string, VibeToolConfig>;
  standDownShells: readonly string[];
  disabledTools: ReadonlySet<string>;
  logger?: Logger;
}): void {
  const denyPatterns = shellDenyPatternsOf(shellRules);
  if (denyPatterns.length === 0) {
    return;
  }

  for (const vibeToolName of standDownShells) {
    // A shell that only exists as a `disabled_tools` entry is off the registry
    // entirely, so a denylist for it would be inert. Writing one would invent a
    // table the user never authored and, on the next import, materialize it as a
    // category of its own.
    if (!Object.hasOwn(tools, vibeToolName) && disabledTools.has(vibeToolName)) {
      continue;
    }
    const nextTool = readVibeToolConfig({ tools, vibeToolName });
    // A deny key that is not a list reads as no patterns, so the merge below
    // would silently replace it rather than add to it — the one direction the
    // author cannot recover from, and the same reason `resolveFanOutShellAliases`
    // counts such a key as a decision. Leave the table alone and say so.
    const malformed = malformedDenyKeysOf(nextTool);
    if (malformed.length > 0) {
      logger?.warn(
        `Not merging the 'bash' deny patterns into [tools.${vibeToolName}], because its ` +
          `${malformed.join(" and ")} is not a list and merging would replace it. Vibe reads ` +
          `these as arrays, so spell it as one to have the deny reach this shell.`,
      );
      continue;
    }
    // The legacy `deny` spelling is tolerated upstream but never consulted, so
    // fold it into the canonical key instead of leaving the shell with two lists.
    const deny = new Set([
      ...readVibeToolPatterns({ toolConfig: nextTool, kind: "deny" }),
      ...denyPatterns,
    ]);
    delete nextTool.deny;
    nextTool.denylist = [...deny].toSorted();
    tools[vibeToolName] = nextTool;
  }
}

/**
 * Warn when a glob left in `disabled_tools` silences a table rulesync just wrote
 * a live permission into.
 *
 * `clearStaleToolFilters` drops the exact-name entry of every tool rulesync
 * configures, so the file states the current decision and no contradiction
 * survives. A glob is deliberately not dropped: `disabled_tools = ["read_*"]`
 * also reaches tools rulesync never saw — an MCP tool registered at run time —
 * and deleting it to un-silence `read_file` would quietly switch those back on,
 * which is the broadening direction. The entry stays, and the contradiction is
 * reported instead: upstream applies `disabled_tools` last and unconditionally,
 * so the tool stays off however its table reads.
 */
function warnOnGlobDisabledTools({
  tools,
  disabledTools,
  logger,
}: {
  tools: Record<string, VibeToolConfig>;
  disabledTools: ReadonlySet<string>;
  logger?: Logger;
}): void {
  const live = Object.entries(tools)
    .filter(([, toolConfig]) => toolConfig.permission !== "never")
    .map(([name]) => name);
  if (live.length === 0) {
    return;
  }
  const entries = normalizeVibeDisabledToolEntries([...disabledTools]);
  const classified = classifyDisabledToolEntries(entries);
  // Only the globs that actually reach a live table are named. Listing every
  // glob in the file would read as though each of them silenced the tools the
  // line goes on to name, which is the opposite of what the warning is for.
  const hits = classified
    .filter(({ resolved, entry }) => resolved && VIBE_GLOB_METACHARACTERS.test(entry))
    .map(({ entry, matches }) => ({ entry, silenced: live.filter(matches) }))
    .filter(({ silenced }) => silenced.length > 0);
  if (hits.length > 0) {
    const silenced = [...new Set(hits.flatMap(({ silenced: names }) => names))];
    logger?.warn(
      `Vibe's disabled_tools keeps ${displayVibeEntries(hits.map(({ entry }) => entry))}, which ` +
        `also matches ${displayVibeEntries(silenced)} — tables rulesync just wrote a live ` +
        `permission into. Upstream applies disabled_tools last and unconditionally, so those ` +
        `tools stay switched off. The glob is left in place because it reaches tools rulesync ` +
        `cannot enumerate; delete it from .vibe/config.toml, or narrow it, to let the generated ` +
        `permission take effect.`,
    );
  }
  // An entry rulesync does not work out is reported on its own, because it
  // cannot be said which tables it reaches. Folding it into the line above would
  // name it beside tables another entry's glob matched, claiming a reach that
  // was never established.
  const unresolved = classified.filter(({ resolved }) => !resolved).map(({ entry }) => entry);
  if (unresolved.length > 0) {
    logger?.warn(
      `Vibe's disabled_tools keeps ${displayVibeEntries(unresolved)}, which rulesync does not ` +
        `evaluate: a 're:' entry is a Python regular expression rather than a glob, and a glob ` +
        `longer than ${MAX_VIBE_GLOB_LENGTH} characters is left alone. Check by hand whether it ` +
        `matches ${displayVibeEntries(live)} — the tables in .vibe/config.toml that carry a live ` +
        `permission. Upstream applies disabled_tools last and unconditionally, so any tool it ` +
        `reaches stays switched off however its table reads.`,
    );
  }
}

/**
 * Decide how the `bash` category spreads across Vibe's three managed-shell
 * tables: which categories may claim a table of their own, which shells the
 * fan-out writes, and which it stands down from.
 */
function resolveShellFanOutPlan({
  config,
  permission,
  shellRules,
  vibeOverride,
  logger,
}: {
  config: VibeConfig;
  permission: PermissionsConfig["permission"];
  shellRules: Record<string, PermissionAction>;
  vibeOverride: VibePermissionsOverride | undefined;
  logger?: Logger;
}): { claimingCategories: string[]; shellAliases: string[]; standDownShells: string[] } {
  const claimingCategories = Object.keys(permission).filter((category) =>
    expressesVibePermission(permission[category] ?? {}),
  );
  const fanOut = resolveShellFanOutKind({ shellRules, vibeOverride });
  // A shell another category writes by name belongs to that category, so the
  // fan-out neither claims it nor reports it as one it stood down from. In
  // `patterns` mode the shared block states no `bash` permission at all, so the
  // `vibe.permission.<shell>` entries are the only claims that exist.
  const claimedShells = new Set(
    resolveClaimedShellNames(
      fanOut === "patterns"
        ? [...claimingCategories, ...Object.keys(vibeOverride?.permission ?? {})]
        : claimingCategories,
    ),
  );
  const { aliases, standDown } = resolveFanOutShellAliases({
    config,
    fanOut,
    tightening: shellRules["*"] === "deny",
    denyPatterns: shellDenyPatternsOf(shellRules),
    claimedShells,
    allowlistMode: vibeOverride?.allowlist_mode ?? "replace",
    logger,
  });
  return { claimingCategories, shellAliases: aliases, standDownShells: standDown };
}

/**
 * Warn about a managed shell holding `sensitive_patterns` that `[tools.bash]`
 * does not have.
 *
 * The fan-out fills a shell's patterns from `[tools.bash]` but never clears
 * them, and the stand-down comparison deliberately leaves the key out, so
 * deleting the `[tools.bash]` guard strands the copies on the Windows shells
 * with nothing reporting it. Import then reads those copies as per-shell rules
 * and writes `vibe.permission.<shell>.sensitive_patterns` entries the author
 * never wrote — which claim the shell for good, so a later `vibe.permission.bash`
 * guard never reaches it again. The patterns themselves only escalate to ASK, so
 * the state is the safe direction; it is the silence that is not.
 *
 * The scope is deliberately the shells the fan-out actually writes. A shell that
 * carries patterns while no `bash` category exists at all is holding a list
 * rulesync never touched, in a file rulesync is not rewriting that part of —
 * reporting it would be commentary on the user's own config rather than on what
 * this generate just did, and it would fire on every unrelated run.
 */
function warnOnStrandedShellPatterns({
  diskShellPatterns,
  shellAliases,
  ownedShells,
  logger,
}: {
  diskShellPatterns: ReadonlyMap<string, string[]>;
  shellAliases: readonly string[];
  /** Shells whose patterns `vibe.permission.<shell>` already owns explicitly. */
  ownedShells: ReadonlySet<string>;
  logger?: Logger;
}): void {
  if ((diskShellPatterns.get(VIBE_SHELL_CATEGORY) ?? []).length > 0) {
    return;
  }
  const stranded = shellAliases.filter(
    (name) => !ownedShells.has(name) && (diskShellPatterns.get(name) ?? []).length > 0,
  );
  if (stranded.length === 0) {
    return;
  }
  logger?.warn(
    `${stranded.join(", ")} carries sensitive_patterns that [tools.${VIBE_SHELL_CATEGORY}] does ` +
      `not, and the 'bash' fan-out fills a shell's patterns but never clears them. If they are ` +
      `left over from an earlier vibe.permission.bash guard, delete them; otherwise author ` +
      `vibe.permission.${stranded.join(", ")}.sensitive_patterns, so importing this file does ` +
      `not invent that entry for you and claim the shell out of the fan-out for good.`,
  );
}

/**
 * The Windows managed-shell tables the given categories write by name. Resolved
 * the same way {@link createVibeToolNameResolver} resolves a claim, so the
 * fan-out and the resolver cannot disagree about which shells are already
 * owned — including an MCP category that happens to translate to `git_bash`.
 */
function resolveClaimedShellNames(categories: readonly string[]): string[] {
  return categories
    .filter((category) => category !== VIBE_SHELL_CATEGORY)
    .flatMap(
      (category) =>
        resolveVibeToolNames({ category, claimedToolNames: new Set(), shellAliases: [] }) ?? [],
    )
    .filter((name) => VIBE_SHELL_ALIAS_TOOL_NAMES.includes(name));
}

/**
 * A non-canonical category is written verbatim as a Vibe tool name, which is how
 * MCP tools stay reachable — but it also means a misspelled builtin, a
 * mis-cased MCP prefix, or a glob becomes a table Vibe never looks up. None of
 * those can be corrected without guessing, so flag them rather than emitting an
 * inert `[tools.Bash]` silently.
 */
function warnOnUnreachableToolName({
  category,
  vibeToolNames,
  warned,
  logger,
}: {
  category: string;
  vibeToolNames: string[];
  /** Categories already reported, so the shared and override passes say it once. */
  warned: Set<string>;
  logger?: Logger;
}): void {
  if (warned.has(category)) {
    return;
  }
  warned.add(category);
  // Only the prefix decides whether translation kicks in — a server or tool name
  // may legitimately be capitalized, and those ARE translated.
  const prefix = category.slice(0, MCP_CATEGORY_PREFIX.length);
  if (prefix !== MCP_CATEGORY_PREFIX && prefix.toLowerCase() === MCP_CATEGORY_PREFIX) {
    logger?.warn(
      `The '${category}' category looks like an MCP category, but the canonical prefix is ` +
        `lowercase '${MCP_CATEGORY_PREFIX}'; it is written verbatim to [tools.${category}] ` +
        `instead of being translated to Vibe's MCP tool name.`,
    );
  }
  for (const vibeToolName of vibeToolNames) {
    // `[tools.<name>]` is looked up by exact tool name, so a glob in the name
    // only ever reaches Vibe through the separately glob-matched
    // `disabled_tools` filter that a wildcard `deny` also writes.
    if (MCP_WILDCARD_PATTERN.test(vibeToolName)) {
      logger?.warn(
        `The '${category}' category contains a glob metacharacter, but Vibe looks ` +
          `[tools.${vibeToolName}] up by exact tool name. Only a wildcard '*' deny reaches Vibe ` +
          `here, through the 'disabled_tools' filter; its pattern-level rules are inert.`,
      );
      continue;
    }
    if (Object.hasOwn(VIBE_TO_CANONICAL_TOOL_NAMES, vibeToolName)) {
      continue;
    }
    const lowercased = vibeToolName.toLowerCase();
    if (lowercased !== vibeToolName && Object.hasOwn(VIBE_TO_CANONICAL_TOOL_NAMES, lowercased)) {
      logger?.warn(
        `The '${category}' category is written to [tools.${vibeToolName}], but Vibe's tool names ` +
          `are lowercase. Did you mean '${VIBE_TO_CANONICAL_TOOL_NAMES[lowercased]}'?`,
      );
    }
  }
}

function toCanonicalToolName(vibeToolName: string): string {
  return lookupOwn({ record: VIBE_TO_CANONICAL_TOOL_NAMES, key: vibeToolName }) ?? vibeToolName;
}

/**
 * The prefix Vibe's `name_matches` reads as a regular expression rather than a
 * glob: `re:web_.*` is matched with `re.fullmatch`, case-insensitively.
 * @see https://github.com/mistralai/mistral-vibe/blob/main/vibe/core/utils/matching.py
 */
const VIBE_REGEX_MATCHER_PREFIX = "re:";

/** The characters that make a `disabled_tools` entry a glob rather than a plain name. */
const VIBE_GLOB_METACHARACTERS = /[*?[]/;

/**
 * How long a `disabled_tools` glob may be before rulesync stops trying to work
 * out its reach.
 *
 * Matching a glob against a name costs the product of their lengths, and both
 * come from the same third-party config file: a checked-in `.vibe/config.toml`
 * carrying a kilobyte-long entry beside a kilobyte-long `[tools.<name>]` table
 * would otherwise buy itself a million comparisons per pair. A tool name is
 * short in every registry Vibe reads, so an entry this long is not spelling one
 * — it is reported as unresolvable, which imports the tables it names as
 * authored and says so, rather than being matched.
 */
const MAX_VIBE_GLOB_LENGTH = 256;

/**
 * One step of an fnmatch glob: a literal character, `?`, `*`, or a `[seq]` /
 * `[!seq]` class reduced to the code point ranges it admits.
 */
type VibeGlobToken =
  | { readonly kind: "literal"; readonly character: string }
  | { readonly kind: "any" }
  | { readonly kind: "star" }
  | {
      readonly kind: "class";
      readonly negated: boolean;
      readonly ranges: readonly (readonly [number, number])[];
    };

/** The code point of `-`, which a `[seq]` class admits as a member of its own. */
const HYPHEN_CODE_POINT = 45;

/**
 * One piece of a `[seq]` class body once its ranges have been worked out: a
 * character the class admits, or the `-` that joins the two around it into a
 * range.
 *
 * The distinction cannot be read off the body directly, which is the whole
 * difficulty of the bracket. `[a-c-e]` admits `a`-`c`, a literal `-`, and `e`,
 * because the second `-` is not a separator at all — CPython decides which is
 * which while it splits the body, and the split is reproduced below.
 */
type VibeGlobClassItem =
  | { readonly kind: "member"; readonly character: string }
  | { readonly kind: "separator" };

/**
 * Split a `[seq]` body the way `fnmatch.translate` does, and fold away the
 * ranges whose ends are the wrong way round.
 *
 * CPython walks the body looking for a `-` every three characters — the low
 * end, the `-`, the high end — and cuts the body at each one it finds, so every
 * cut lies between a range's two ends and every character inside a piece is a
 * plain member. An inverted range is then not dropped but *closed over*: the
 * piece before it loses its last character, the piece after it loses its first,
 * and the two are spliced together. That is why `[b-a!]` admits `!` alone while
 * `[a--!]` admits everything — splicing `a` out of `["a"]` and `-` out of
 * `["-!"]` leaves `!`, which is then read as the negating `!` rather than as a
 * member, and a negated class with no members admits every character.
 *
 * Reproducing the splice rather than simply discarding the bad range is what
 * keeps the two apart. Discarding it left `[a--!]` admitting only a literal `!`,
 * where upstream switches off every tool in the file.
 *
 * @see https://github.com/python/cpython/blob/main/Lib/fnmatch.py
 */
function chunkVibeGlobClassBody(body: readonly string[]): string[][] {
  const chunks: string[][] = [];
  let start = 0;
  // The negating `!` is never a range's low end, so the search for the first
  // separator starts past it.
  let cursor = body[0] === "!" ? 2 : 1;
  while (cursor < body.length) {
    if (body[cursor] !== "-") {
      cursor += 1;
      continue;
    }
    chunks.push(body.slice(start, cursor));
    start = cursor + 1;
    // Past the `-` and past the high end it takes with it.
    cursor += 3;
  }
  const tail = body.slice(start);
  if (tail.length > 0) {
    chunks.push(tail);
  } else {
    // The body ended on the `-` itself, which is then an ordinary member.
    chunks.at(-1)?.push("-");
  }
  for (let index = chunks.length - 1; index > 0; index -= 1) {
    const previous = chunks[index - 1];
    const current = chunks[index];
    const low = previous?.at(-1)?.codePointAt(0);
    const high = current?.[0]?.codePointAt(0);
    if (
      previous === undefined ||
      current === undefined ||
      low === undefined ||
      high === undefined
    ) {
      continue;
    }
    if (low > high) {
      chunks[index - 1] = [...previous.slice(0, -1), ...current.slice(1)];
      chunks.splice(index, 1);
    }
  }
  return chunks;
}

/** The body of a `[seq]` class as members and the separators between them. */
function toVibeGlobClassItems(body: readonly string[]): VibeGlobClassItem[] {
  if (!body.includes("-")) {
    return body.map((character) => ({ kind: "member", character }) as const);
  }
  return chunkVibeGlobClassBody(body).flatMap((chunk, index) => [
    ...(index > 0 ? [{ kind: "separator" } as const] : []),
    ...chunk.map((character) => ({ kind: "member", character }) as const),
  ]);
}

/**
 * Read a `[seq]` / `[!seq]` body into the class it stands for.
 *
 * The negation is decided here rather than by the caller because the splice
 * above can expose a `!` that was not leading in the body as written, and can
 * equally swallow one that was: `[!a--]` becomes a bare `!`, which negates an
 * empty class and so admits everything.
 *
 * A `-` left with nothing on one side of it is a member like any other, which is
 * what makes `[a-]` admit `a` and `-`, and a class left with no members at all
 * admits nothing — or, negated, every character, exactly as upstream's `(?!)`
 * and `.` do.
 */
function parseVibeGlobClass(body: readonly string[]): VibeGlobToken {
  const items = toVibeGlobClassItems(body);
  const negated = items[0]?.kind === "member" && items[0].character === "!";
  const members = negated ? items.slice(1) : items;
  const ranges: (readonly [number, number])[] = [];
  let index = 0;
  while (index < members.length) {
    const item = members[index];
    const separator = members[index + 1];
    const end = members[index + 2];
    if (item?.kind === "separator") {
      // A separator reached in member position had nothing to join on its left,
      // so it stands for itself.
      ranges.push([HYPHEN_CODE_POINT, HYPHEN_CODE_POINT]);
      index += 1;
      continue;
    }
    if (separator?.kind === "separator" && end?.kind === "member") {
      const low = item?.character.codePointAt(0) ?? 0;
      const high = end.character.codePointAt(0) ?? 0;
      if (low <= high) {
        ranges.push([low, high]);
      }
      index += 3;
      continue;
    }
    const code = item?.character.codePointAt(0) ?? 0;
    ranges.push([code, code]);
    index += 1;
  }
  return { kind: "class", negated, ranges };
}

/**
 * Read one fnmatch glob into the steps it is matched by: `*` matches any run of
 * characters, `?` exactly one, and `[seq]` / `[!seq]` a character class.
 *
 * The awkward corners are the bracket's, and they are the ones a hand-written
 * translation gets wrong. An unterminated `[` is a literal bracket rather than
 * the start of a class; a `]` immediately after the opening bracket (or after
 * the negating `!`) is a literal member rather than the terminator; a `!` first
 * means negation, while a `^` first is an ordinary caret in fnmatch. Nothing
 * inside a class escapes anything, so a backslash is a member like any other.
 *
 * Steps rather than a regular expression, which is what this used to build.
 * Translating to one meant reproducing Python's dialect in JavaScript's, and the
 * two disagree about exactly the corners above — a leading `]` is a member to
 * Python and an empty class to JavaScript, and `(?s:...)` makes Python's `.`
 * match a newline where JavaScript's does not. Matching the steps directly
 * settles those in fnmatch's favor by construction, and it cannot backtrack
 * catastrophically: `*a*a*a*a*b` translated to `^.*a.*a.*a.*a.*b$` takes minutes
 * against a forty-character name, while the same glob walked as steps is linear
 * in the name per `*`.
 *
 * `undefined` when the glob is longer than rulesync will resolve; the caller
 * reports the entry instead of matching it.
 */
function parseVibeGlob(pattern: string): VibeGlobToken[] | undefined {
  if (pattern.length > MAX_VIBE_GLOB_LENGTH) {
    return undefined;
  }
  const characters = [...pattern];
  const tokens: VibeGlobToken[] = [];
  let index = 0;
  while (index < characters.length) {
    const character = characters[index] ?? "";
    index += 1;
    if (character === "*") {
      // A run of stars says exactly what one says, and collapsing it here is
      // what Python's own translation does before it builds anything.
      if (tokens.at(-1)?.kind !== "star") {
        tokens.push({ kind: "star" });
      }
      continue;
    }
    if (character === "?") {
      tokens.push({ kind: "any" });
      continue;
    }
    if (character !== "[") {
      tokens.push({ kind: "literal", character });
      continue;
    }
    let end = index;
    if (characters[end] === "!") {
      end += 1;
    }
    if (characters[end] === "]") {
      end += 1;
    }
    while (end < characters.length && characters[end] !== "]") {
      end += 1;
    }
    if (end >= characters.length) {
      tokens.push({ kind: "literal", character: "[" });
      continue;
    }
    const body = characters.slice(index, end);
    index = end + 1;
    tokens.push(parseVibeGlobClass(body));
  }
  return tokens;
}

/** Whether one step admits one character. A `*` is handled by the walk, not here. */
function matchesVibeGlobToken({
  token,
  character,
}: {
  token: VibeGlobToken;
  character: string;
}): boolean {
  if (token.kind === "star") {
    return false;
  }
  if (token.kind === "any") {
    return true;
  }
  if (token.kind === "literal") {
    return token.character === character;
  }
  const code = character.codePointAt(0) ?? 0;
  const admitted = token.ranges.some(([low, high]) => code >= low && code <= high);
  return token.negated ? !admitted : admitted;
}

/**
 * Walk `characters` against the glob's steps, remembering the last `*` to fall
 * back to.
 *
 * One remembered `*` is enough: an earlier one can always give up whatever the
 * later one needed, so retrying only the most recent is what makes the walk cost
 * the product of the two lengths rather than an exponential of them.
 */
function matchesVibeGlob({
  tokens,
  characters,
}: {
  tokens: readonly VibeGlobToken[];
  characters: readonly string[];
}): boolean {
  let tokenIndex = 0;
  let characterIndex = 0;
  let starTokenIndex = -1;
  let starCharacterIndex = 0;
  while (characterIndex < characters.length) {
    const token = tokens[tokenIndex];
    if (token?.kind === "star") {
      starTokenIndex = tokenIndex;
      starCharacterIndex = characterIndex;
      tokenIndex += 1;
      continue;
    }
    if (
      token !== undefined &&
      matchesVibeGlobToken({ token, character: characters[characterIndex] ?? "" })
    ) {
      tokenIndex += 1;
      characterIndex += 1;
      continue;
    }
    if (starTokenIndex < 0) {
      return false;
    }
    starCharacterIndex += 1;
    tokenIndex = starTokenIndex + 1;
    characterIndex = starCharacterIndex;
  }
  let remaining = tokenIndex;
  while (tokens[remaining]?.kind === "star") {
    remaining += 1;
  }
  return remaining === tokens.length;
}

/**
 * The `disabled_tools` entries as upstream reads them: whitespace trimmed off
 * each one, and the blank ones dropped.
 *
 * Vibe's `name_matches` does `(raw or "").strip()` and skips the result when it
 * is empty, so `" read_file "` switches off `read_file` and `""` switches off
 * nothing. Carrying the entries across untrimmed matched neither: the padded
 * one silenced no table and was imported as a category named with its own
 * spaces, and the blank one became an empty category in `permissions.jsonc`.
 *
 * Duplicates collapse here too, since an entry that survives twice would be
 * carried out twice and named twice in a warning.
 *
 * @see https://github.com/mistralai/mistral-vibe/blob/main/vibe/core/utils/matching.py
 */
function normalizeVibeDisabledToolEntries(entries: readonly string[]): string[] {
  return [...new Set(entries.map((entry) => entry.trim()).filter((entry) => entry.length > 0))];
}

/** One `disabled_tools` entry, paired with what it was worked out to reach. */
type VibeDisabledToolEntry = {
  /** The entry exactly as the file spells it. */
  readonly entry: string;
  /** Whether its reach could be worked out at all; see the matcher below. */
  readonly resolved: boolean;
  readonly matches: (name: string) => boolean;
};

/**
 * Work out, the way Vibe's tool manager does, which tools each `disabled_tools`
 * entry switches off.
 *
 * Upstream globs the RAW tool name with `fnmatch` after lowercasing both sides,
 * so `disabled_tools = ["read_*"]` disables `read_file` as surely as spelling it
 * out does, and `disabled_tools` is applied last and unconditionally — after
 * `enabled_tools`, and regardless of what `[tools.read_file]` says. Comparing
 * names exactly here read that table as live and imported its permission and
 * patterns as an allow, carrying a hole through a tool the file had switched off
 * into every other tool's generated config.
 *
 * A `re:` entry is deliberately NOT evaluated. Python's regex dialect is not
 * JavaScript's, and this is the one place where being wrong in either direction
 * costs something real — a wrong match drops a table's rules, a wrong miss
 * carries a disabled tool out as an allow — so the entry is reported instead of
 * guessed at, and only its exact spelling is matched. A glob longer than
 * `MAX_VIBE_GLOB_LENGTH` is treated the same way.
 *
 * The reach and the report are worked out here together so that the two cannot
 * drift: every entry this returns unresolved is one the matcher took literally,
 * and every entry it resolved is one no warning is owed for.
 * @see https://github.com/mistralai/mistral-vibe/blob/main/vibe/core/tools/manager.py
 * @see https://github.com/mistralai/mistral-vibe/blob/main/vibe/core/utils/matching.py
 */
function classifyDisabledToolEntries(entries: readonly string[]): VibeDisabledToolEntry[] {
  return normalizeVibeDisabledToolEntries(entries).map((entry) => {
    // The fallback for an entry rulesync will not work out. It is deliberately
    // exact where the resolved paths fold case: an under-approximation that
    // matches only the spelling in the file cannot silence a table by accident,
    // and the entry is reported rather than relied on.
    const literally = (name: string): boolean => name === entry;
    if (entry.startsWith(VIBE_REGEX_MATCHER_PREFIX)) {
      return { entry, resolved: false, matches: literally };
    }
    if (!VIBE_GLOB_METACHARACTERS.test(entry)) {
      const folded = entry.toLowerCase();
      return { entry, resolved: true, matches: (name) => name.toLowerCase() === folded };
    }
    const tokens = parseVibeGlob(entry.toLowerCase());
    if (tokens === undefined) {
      return { entry, resolved: false, matches: literally };
    }
    return {
      entry,
      resolved: true,
      matches: (name) => matchesVibeGlob({ tokens, characters: [...name.toLowerCase()] }),
    };
  });
}

/** Whether any `disabled_tools` entry switches off the tool named `name`. */
function createVibeDisabledToolMatcher(entries: readonly string[]): (name: string) => boolean {
  const classified = classifyDisabledToolEntries(entries);
  return (name) => classified.some(({ matches }) => matches(name));
}

/** How wide one name from the config file may be drawn in a warning. */
const MAX_VIBE_ENTRY_COLUMNS = 80;

/** How many names one warning spells out before it starts counting them. */
const MAX_VIBE_ENTRIES_NAMED = 10;

/**
 * An entry copied out of `.vibe/config.toml` on its way into a log line: strip
 * the control characters that would let it forge a line or hide the warnings
 * beside it, and cut it to a width so one entry cannot fill the output.
 *
 * Columns rather than code units, via `shortenToWidth`, because the two part
 * company exactly where the cap is needed: eighty ideographs are eighty units
 * and a hundred and sixty columns, and a cut counted in units can land inside a
 * surrogate pair and emit half of one.
 */
function displayVibeEntry(entry: string): string {
  return shortenToWidth({
    text: stripControlCharacters(entry),
    budget: MAX_VIBE_ENTRY_COLUMNS,
  });
}

/**
 * The same, for the list a warning names — and a count in place of the tail,
 * since a file is free to carry hundreds of entries or tables and a warning
 * that names them all is one nobody reads.
 */
function displayVibeEntries(entries: readonly string[]): string {
  const named = entries.slice(0, MAX_VIBE_ENTRIES_NAMED).map(displayVibeEntry).join(", ");
  const rest = entries.length - MAX_VIBE_ENTRIES_NAMED;
  return rest > 0 ? `${named} and ${rest} more` : named;
}

/**
 * Report the `disabled_tools` entries whose reach rulesync could not work out,
 * naming the tables that were therefore imported as authored.
 *
 * Silence here is the failure mode worth avoiding: a `re:` entry that visibly
 * silences a tool upstream leaves that tool's table imported as a live allow,
 * and nothing about the resulting `permissions.jsonc` says so. The warning is
 * kept to the case where a table exists to be affected, so a file that merely
 * carries a `re:` entry says nothing.
 */
function warnOnUnresolvableDisabledTools({
  entries,
  tools,
}: {
  entries: readonly string[];
  tools: unknown;
}): void {
  const unresolvable = classifyDisabledToolEntries(entries)
    .filter(({ resolved }) => !resolved)
    .map(({ entry }) => entry);
  const toolNames = Object.keys(toVibeToolsRecord(tools));
  if (unresolvable.length === 0 || toolNames.length === 0) {
    return;
  }
  moduleLogger.warn(
    `Vibe's disabled_tools carries ${displayVibeEntries(unresolvable)}, which rulesync does not ` +
      `expand: a 're:' entry is a Python regular expression, and a glob longer than ` +
      `${MAX_VIBE_GLOB_LENGTH} characters is left alone. Any [tools.<name>] table it ` +
      `silences upstream is imported as authored, so review the imported permissions for ` +
      `${displayVibeEntries(toolNames)}; spell the entry as a plain name or a plain fnmatch glob ` +
      `to have rulesync honor it.`,
  );
}

/**
 * Read one tool's table. Null-prototype based so a `__proto__` tool name is a
 * plain own property here rather than an assignment that silently swaps the
 * record's prototype (and so a lookup for `toString` misses instead of
 * returning a function).
 */
/**
 * A tool table's allow (or deny) patterns, read as one list.
 *
 * Vibe's permission engine reads `allowlist` / `denylist` (`BaseToolConfig`);
 * the legacy `allow` / `deny` spellings are tolerated by the config model but
 * never consulted. A table carrying BOTH therefore holds one list Vibe enforces
 * and one it ignores, and preferring either alone drops the other — for the deny
 * side that silently discards a restriction Vibe was actually applying. Reading
 * them together means the canonical key rulesync writes back enforces every
 * pattern the file mentioned.
 *
 * The two sides are not symmetric. Reading both deny lists can only restrict
 * further, but reading both allow lists promotes a pattern Vibe was ignoring
 * into one it enforces, so `warnOnLegacyAllowPromotion` announces that before it
 * happens.
 */
function readVibeToolPatterns({
  toolConfig,
  kind,
}: {
  toolConfig: VibeToolConfig;
  kind: "allow" | "deny";
}): string[] {
  const [legacy, canonical] =
    kind === "allow"
      ? [toolConfig.allow, toolConfig.allowlist]
      : [toolConfig.deny, toolConfig.denylist];
  return [...new Set([...toStringArray(legacy), ...toStringArray(canonical)])];
}

function isWebFetchSourceOff({
  vibeToolName,
  toolConfig,
}: {
  vibeToolName: string;
  toolConfig: VibeToolConfig;
}): boolean {
  return vibeToolName === VIBE_WEB_FETCH_TOOL && toolConfig.source === "off";
}

/** The `[tools.web_fetch]` keys that restrict or reshape access but have no canonical rule. */
const VIBE_WEB_FETCH_UNIMPORTED_KEYS = [
  "allowed_domains",
  "allowed_ports",
  "private_hosts",
  "allow_loopback",
] as const;

/**
 * Keep an imported `webfetch` category from granting more than the native
 * `web_fetch` table did. `allowed_domains` and `allowed_ports` confine the tool
 * to some hosts and ports, and the network keys reshape what it may reach; none
 * has a canonical rule, so a `permission = "always"` read on its own would let
 * every other target generated from the import fetch anything unprompted. The
 * catch-all is capped at `ask` when the reach is confined, and the keys left
 * behind are reported.
 */
function capImportedWebFetch({
  vibeToolName,
  toolConfig,
  rules,
}: {
  vibeToolName: string;
  toolConfig: VibeToolConfig;
  rules: Record<string, PermissionAction>;
}): void {
  if (vibeToolName !== VIBE_WEB_FETCH_TOOL) {
    return;
  }
  dropAllowsOutsideAllowedDomains({ toolConfig, rules });
  const unimported = VIBE_WEB_FETCH_UNIMPORTED_KEYS.filter((key) => Object.hasOwn(toolConfig, key));
  if (unimported.length === 0) {
    return;
  }
  const confinesReach =
    toStringArray(toolConfig.allowed_domains).length > 0 ||
    Object.hasOwn(toolConfig, "allowed_ports");
  const capped = confinesReach && rules[CATCH_ALL_PATTERN] === "allow";
  if (capped) {
    rules[CATCH_ALL_PATTERN] = "ask";
  }
  moduleLogger.warn(
    `[tools.web_fetch] ${unimported.join(", ")} ${unimported.length === 1 ? "has" : "have"} ` +
      `no canonical rule and ${unimported.length === 1 ? "is" : "are"} not imported, so ` +
      `other targets generated from this import do not get ${unimported.length === 1 ? "it" : "them"}` +
      (capped
        ? `; permission = "always" is imported as a 'webfetch' '*' ask instead of an allow, ` +
          `because those keys confined where Vibe fetches unprompted.`
        : "."),
  );
}

/**
 * Drop the imported `webfetch` allows that Vibe's `allowed_domains` blocks.
 * Upstream checks `allowed_domains` before the `allowlist` (`_policy_denial_reason`
 * runs first in `resolve_permission`), so an allowlist origin whose host matches
 * no `allowed_domains` pattern is never fetched; imported as an allow it would
 * grant on every other target what Vibe refuses.
 */
function dropAllowsOutsideAllowedDomains({
  toolConfig,
  rules,
}: {
  toolConfig: VibeToolConfig;
  rules: Record<string, PermissionAction>;
}): void {
  const allowedDomains = toStringArray(toolConfig.allowed_domains);
  if (allowedDomains.length === 0) {
    return;
  }
  const dropped: string[] = [];
  for (const [pattern, action] of Object.entries(rules)) {
    if (action !== "allow" || pattern === CATCH_ALL_PATTERN) {
      continue;
    }
    const host = toUrlHost(pattern);
    const reachable =
      host !== undefined &&
      allowedDomains.some((domain) => hostMatchesVibeDomainPattern({ host, pattern: domain }));
    if (!reachable) {
      delete rules[pattern];
      dropped.push(pattern);
    }
  }
  if (dropped.length > 0) {
    moduleLogger.warn(
      `[tools.web_fetch] allowlist entries ${displayVibeEntries(dropped)} match no ` +
        `allowed_domains pattern, so Vibe never fetches them; they are not imported as ` +
        `'webfetch' allows.`,
    );
  }
}

/** The lowercased host of a URL, or `undefined` when it does not parse as one. */
function toUrlHost(value: string): string | undefined {
  try {
    const host = new URL(value.trim()).hostname.toLowerCase();
    return host === "" ? undefined : host;
  } catch {
    return undefined;
  }
}

/**
 * Vibe's `host_matches_domain_pattern`: `example.com` matches that host only,
 * `*.example.com` its subdomains only, `**.example.com` the apex and its
 * subdomains. (Upstream also IDNA-encodes both sides; `URL` already returns
 * the host in ASCII (IDNA) form, and a non-ASCII pattern simply matches nothing here,
 * which drops the allow — the safe direction.)
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.2.3/vibe/core/tools/builtins/web_fetch.py
 */
function hostMatchesVibeDomainPattern({
  host,
  pattern,
}: {
  host: string;
  pattern: string;
}): boolean {
  const raw = pattern.trim().replace(/\.+$/, "").toLowerCase();
  const normalizedHost = host.replace(/\.+$/, "");
  if (raw.startsWith("**.")) {
    const base = raw.slice(3);
    return base !== "" && (normalizedHost === base || normalizedHost.endsWith(`.${base}`));
  }
  if (raw.startsWith("*.")) {
    const base = raw.slice(2);
    return base !== "" && normalizedHost !== base && normalizedHost.endsWith(`.${base}`);
  }
  return raw !== "" && normalizedHost === raw;
}

/**
 * A tool table's deny patterns for import. Native `web_fetch` (v3.2.3+) keeps
 * its denies in `denied_domains`, which come across as `webfetch` denies in
 * Vibe's domain-pattern syntax; its `allowed_domains` is a restriction on
 * where the tool may go rather than a grant, so it has no canonical rule and
 * stays in the file as authored.
 */
function readImportedDenyPatterns({
  vibeToolName,
  toolConfig,
}: {
  vibeToolName: string;
  toolConfig: VibeToolConfig;
}): string[] {
  const patterns = readVibeToolPatterns({ toolConfig, kind: "deny" });
  if (vibeToolName !== VIBE_WEB_FETCH_TOOL) {
    return patterns;
  }
  return [...new Set([...patterns, ...toStringArray(toolConfig.denied_domains)])];
}

/**
 * A tool table's allow patterns for import: the replacing `allowlist` (with its
 * legacy `allow` spelling) and the additive `allowlist_extra` (Vibe v3.2.0+),
 * whose patterns are allows just the same. Records which of the two keys the
 * file uses in `usage`, so the import can tell an "extend" mode file apart.
 */
function readImportedAllowPatterns({
  toolConfig,
  usage,
}: {
  toolConfig: VibeToolConfig;
  usage: { replacing: boolean; extra: boolean };
}): string[] {
  const replacing = readVibeToolPatterns({ toolConfig, kind: "allow" });
  const extra = toStringArray(toolConfig.allowlist_extra);
  usage.replacing ||= replacing.length > 0;
  usage.extra ||= extra.length > 0;
  return [...replacing, ...extra];
}

/**
 * Only a file that uses `allowlist_extra` alone is read as "extend": with an
 * `allowlist` anywhere, the default "replace" keeps that table as authored.
 */
function resolveImportedAllowlistMode(usage: {
  replacing: boolean;
  extra: boolean;
}): Pick<VibePermissionsOverride, "allowlist_mode"> {
  return usage.extra && !usage.replacing ? { allowlist_mode: "extend" } : {};
}

/**
 * Warn before a legacy `allow` list is promoted into the enforced `allowlist`.
 *
 * Reading both spellings as one list is restriction-preserving on the deny side
 * — a denylist match wins over everything upstream — but the allow side runs the
 * other way: a pattern Vibe was ignoring becomes one it unconditionally permits,
 * and `_is_unconditionally_allowed` grants an allowlist match even under
 * `permission = "never"`. Dropping the legacy list instead would be its own
 * silent change, so the promotion stands and is announced.
 */
function warnOnLegacyAllowPromotion({
  vibeToolNames,
  tools,
  allowlistMode,
  warned,
  logger,
}: {
  vibeToolNames: readonly string[];
  tools: Record<string, VibeToolConfig>;
  allowlistMode: VibeAllowlistMode;
  warned: Set<string>;
  logger?: Logger;
}): void {
  const allowKey = allowlistMode === "extend" ? "allowlist_extra" : "allowlist";
  for (const vibeToolName of vibeToolNames) {
    if (warned.has(vibeToolName)) {
      continue;
    }
    const toolConfig = readVibeToolConfig({ tools, vibeToolName });
    const enforced = new Set([
      ...toStringArray(toolConfig.allowlist),
      ...toStringArray(toolConfig.allowlist_extra),
    ]);
    const promoted = toStringArray(toolConfig.allow).filter((pattern) => !enforced.has(pattern));
    if (promoted.length === 0) {
      continue;
    }
    warned.add(vibeToolName);
    logger?.warn(
      `Promoting ${promoted.join(", ")} from the legacy 'allow' key of [tools.${vibeToolName}] ` +
        `into its '${allowKey}', which is a key Vibe's permission engine actually reads. Those ` +
        `patterns were inert on disk and become unconditionally allowed — even under ` +
        `permission = "never" — so delete them from config.toml if the legacy list was stale.`,
    );
  }
}

function readVibeToolConfig({
  tools,
  vibeToolName,
}: {
  tools: Record<string, VibeToolConfig>;
  vibeToolName: string;
}): VibeToolConfig {
  return toVibeToolConfig(Object.hasOwn(tools, vibeToolName) ? tools[vibeToolName] : undefined);
}

function toVibeToolsRecord(value: unknown): Record<string, VibeToolConfig> {
  const record: Record<string, VibeToolConfig> = Object.create(null);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return record;
  }
  for (const [toolName, config] of Object.entries(value as Record<string, unknown>)) {
    record[toolName] = toVibeToolConfig(config);
  }
  return record;
}

function toVibeToolConfig(value: unknown): VibeToolConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return { ...(value as Record<string, unknown>) };
}

function applyWildcardPermission({
  action,
  toolConfig,
}: {
  action: PermissionAction;
  toolConfig: VibeToolConfig;
}): void {
  if (action === "allow") {
    toolConfig.permission = "always";
  } else if (action === "ask") {
    toolConfig.permission = "ask";
  } else {
    // Vibe's ToolPermission vocabulary is ALWAYS | NEVER | ASK, and Vibe's own
    // plan-mode profile uses `permission = "never"`. Emitting it keeps the
    // per-tool table meaningful (instead of an empty `[tools.<name>]`) and
    // makes the round-trip symmetric — import already reads "never" as deny.
    toolConfig.permission = "never";
  }
}

function fromVibePermission(value: unknown): PermissionAction | undefined {
  if (value === "always" || value === "allow") {
    return "allow";
  }
  if (value === "ask") {
    return "ask";
  }
  if (value === "deny" || value === "never") {
    return "deny";
  }
  return undefined;
}

function ensurePermission(
  permission: PermissionsConfig["permission"],
  category: string,
): Record<string, PermissionAction> {
  const existing = Object.hasOwn(permission, category) ? permission[category] : undefined;
  if (existing) {
    return existing;
  }
  // Null-prototype so a `denylist = ["__proto__"]` entry imports as a real rule
  // instead of a silently-dropped assignment to the object's prototype.
  const created: Record<string, PermissionAction> = Object.create(null);
  // `defineProperty` rather than assignment so a `[tools.__proto__]` table on
  // disk becomes a real (if useless) own category, instead of reaching the
  // prototype of the imported permission block and mutating it.
  Object.defineProperty(permission, category, {
    value: created,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  return created;
}

/**
 * A Windows managed-shell table identical to `bash` is this adapter's own
 * fan-out coming back, not a separate decision the author made, so it is
 * collapsed rather than imported as a standalone category. A table that differs
 * is kept: it is a real per-shell rule, and the next generate re-emits it
 * verbatim because an explicit category wins over the fan-out.
 */
function collapseFannedShellAliases({
  permission,
  vibeOverridePermission,
}: {
  permission: PermissionsConfig["permission"];
  vibeOverridePermission: Record<string, { sensitive_patterns: string[] }>;
}): void {
  for (const aliasCategory of VIBE_SHELL_ALIAS_TOOL_NAMES) {
    const aliasRules = permission[aliasCategory];
    const bashRules = permission.bash;
    if (aliasRules && bashRules && arePermissionRulesEqual(aliasRules, bashRules)) {
      delete permission[aliasCategory];
    }

    const aliasPatterns = vibeOverridePermission[aliasCategory];
    const bashPatterns = vibeOverridePermission.bash;
    if (
      aliasPatterns &&
      bashPatterns &&
      arePatternListsEqual(aliasPatterns.sensitive_patterns, bashPatterns.sensitive_patterns)
    ) {
      delete vibeOverridePermission[aliasCategory];
    }
  }
}

function arePermissionRulesEqual(
  a: Record<string, PermissionAction>,
  b: Record<string, PermissionAction>,
): boolean {
  const aKeys = Object.keys(a).toSorted();
  const bKeys = Object.keys(b).toSorted();
  return (
    aKeys.length === bKeys.length &&
    aKeys.every((key, index) => key === bKeys[index] && a[key] === b[key])
  );
}

/** Compares two pattern lists as sets: authoring order carries no meaning. */
function arePatternListsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const sortedB = [...b].toSorted();
  return [...a].toSorted().every((pattern, index) => pattern === sortedB[index]);
}
