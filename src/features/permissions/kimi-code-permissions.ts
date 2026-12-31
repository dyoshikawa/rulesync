import { join } from "node:path";

import {
  KIMI_CODE_CONFIG_FILE_NAME,
  KIMI_CODE_DIR,
  KIMI_CODE_LOCAL_CONFIG_FILE_NAME,
} from "../../constants/kimi-code-paths.js";
import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import type { AiFileParams } from "../../types/ai-file.js";
import {
  KimiCodeSkillConfigEntrySchema,
  type PermissionAction,
  type PermissionsConfig,
} from "../../types/permissions.js";
import { formatError } from "../../utils/error.js";
import { readFileContent } from "../../utils/file.js";
import { globsIntersect } from "../../utils/glob.js";
import {
  getKimiCodeConfigSharedFileKey,
  getKimiCodeRelativeDirPath,
  getKimiCodeSharedConfigWritePaths,
  getKimiCodeRulesyncOutputRoot,
} from "../../utils/kimi-code.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { isRecord, isStringArray, toRecord } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import {
  applySharedConfigPatch,
  KIMI_CODE_CONFIG_SHARED_FILE_KEY,
  KIMI_CODE_LOCAL_CONFIG_SHARED_FILE_KEY,
  parseSharedConfig,
  stringifySharedConfig,
} from "../shared/shared-config-gateway.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import { honorAllToolsRestrictions } from "./shadowed-allows.js";
import { MCP_CATEGORY_PREFIX } from "./shell-command-categories.js";
import { isStricterAction } from "./single-action-collapse.js";
import {
  ToolPermissions,
  type ToolPermissionsFromFileParams,
  type ToolPermissionsFromRulesyncPermissionsParams,
  type ToolPermissionsSettablePaths,
} from "./tool-permissions.js";

type KimiCodePermissionsParams = Omit<AiFileParams, "relativeDirPath" | "relativeFilePath"> & {
  /** Patterns of the authored allow rules `withholdAllowsOverridingGuard` left out. */
  withheldAllowPatterns?: string[];
};

type KimiCodePermissionRule = {
  decision: PermissionAction;
  pattern: string;
  scope?: string;
  reason?: string;
};

const CATEGORY_TO_KIMI_CODE_TOOL: Record<string, string> = {
  bash: "Bash",
  read: "Read",
  write: "Write",
  edit: "Edit",
  grep: "Grep",
  glob: "Glob",
  websearch: "WebSearch",
  webfetch: "FetchURL",
  agent: "Agent",
};

function buildKimiCodePattern(category: string, pattern: string): string | null {
  if (category.startsWith(MCP_CATEGORY_PREFIX)) {
    return pattern === "*" || pattern === "" ? category : null;
  }
  if (category === "mcp") {
    return pattern === "*" || pattern === "" ? "mcp__*" : `mcp__${pattern}`;
  }
  const tool = lookupOwn({ record: CATEGORY_TO_KIMI_CODE_TOOL, key: category });
  if (!tool) {
    return null;
  }
  return pattern === "*" || pattern === "" ? tool : `${tool}(${pattern})`;
}

/**
 * Merge the authored `[tools]` entries over whatever the existing `config.toml`
 * already had. Every value is carried through exactly as it stands, including
 * an empty list: for Kimi, `enabled = []` is an allowlist admitting nothing —
 * the strictest possible setting — while the key being absent means no
 * allowlist at all. Rewriting one into the other would silently unlock every
 * tool, so nothing here is normalized or dropped.
 *
 * Returns `undefined` when neither side has anything, leaving the key unwritten.
 */
function mergeKimiCodeToolsSection({
  existingContent,
  patch,
}: {
  existingContent: string;
  patch: Record<string, unknown>;
}): Record<string, unknown> | undefined {
  let existing: unknown;
  try {
    existing = parseSharedConfig({ format: "toml", fileContent: existingContent }).tools;
  } catch {
    existing = undefined;
  }
  const merged: Record<string, unknown> = {
    ...toRecord(existing),
    ...toRecord(patch.tools),
  };
  if (Object.keys(merged).length === 0) {
    return undefined;
  }
  warnAboutMistypedToolLists(merged);
  return merged;
}

/**
 * Carry the existing `[permission]` siblings of `rules` over onto the generated
 * table. The gateway replaces the owned `permission` key wholesale and rulesync
 * only ever authors `rules`, so a hand-written sibling such as
 * `dangerous_command_guard = false` (Kimi Code 0.40.0) would otherwise be
 * deleted on every generate. Unmodeled keys pass through verbatim; `rules`
 * always comes from the patch, and so does `dangerous_command_guard` when the
 * `kimi-code.dangerousCommandGuard` override sets it. Leaving the override out
 * keeps whatever the file already has.
 *
 * @see https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#permission
 */
function mergeKimiCodePermissionSection({
  existingContent,
  patch,
  withheldAllowPatterns,
}: {
  existingContent: string;
  patch: Record<string, unknown>;
  withheldAllowPatterns: string[];
}): Record<string, unknown> {
  const siblings = readKimiCodePermissionSiblings(existingContent);
  // Kimi folds the legacy `deny` / `allow` / `ask` arrays into the same rule
  // list as `rules` and drops them itself whenever it rewrites the file
  // (`permissionToToml`). Import lifts them into `kimi-code.rules`, so once
  // every one of their rules is in the generated list they are removed, the
  // way Kimi would. Until then they are kept: removing a hand-written `deny`
  // nobody imported would silently weaken the config.
  const arrayKeys = KIMI_CODE_PERMISSION_ARRAY_KEYS.filter((key) => key in siblings);
  if (arrayKeys.length > 0) {
    const leftOut = describeKimiCodeRulesLeftOut({
      existing: readKimiCodeNativeRules({
        permissionConfig: Object.fromEntries(arrayKeys.map((key) => [key, siblings[key]])),
        includeArrayForm: true,
      }),
      generated: toRecord(patch.permission).rules,
      ignoredScopes: KIMI_CODE_IGNORED_USER_RULE_SCOPES,
      withheldAllowPatterns,
    });
    if (leftOut.length === 0) {
      for (const key of arrayKeys) {
        delete siblings[key];
      }
    } else {
      warnWithFallback(
        undefined,
        `Kimi Code permissions: kept the \`[permission] ${arrayKeys.join(" / ")}\` array form in ${getKimiCodeConfigSharedFileKey({ global: true })}, because these of its rules are not in the generated rules: ${leftOut.join(", ")}. Run \`rulesync import --targets kimi-code --features permissions --global\` to lift them into \`kimi-code.rules\`; the arrays are removed once every rule in them is generated.`,
      );
    }
  }
  return {
    ...siblings,
    ...toRecord(patch.permission),
  };
}

/**
 * The existing `[permission]` table without its `rules`, or an empty record
 * when the file has none (or cannot be parsed, which the gateway reports).
 */
function readKimiCodePermissionSiblings(existingContent: string): Record<string, unknown> {
  const { rules: _existingRules, ...siblings } = readKimiCodePermissionTable(existingContent);
  return siblings;
}

function readKimiCodePermissionTable(existingContent: string): Record<string, unknown> {
  try {
    return toRecord(parseSharedConfig({ format: "toml", fileContent: existingContent }).permission);
  } catch {
    return {};
  }
}

/**
 * The legacy per-decision rule arrays Kimi reads in the user `config.toml`, in
 * the order Kimi appends them after `rules`.
 *
 * @see https://github.com/MoonshotAI/kimi-code/blob/%40moonshot-ai/kimi-code%402.9.1/packages/agent-core-v2/src/agent/permissionRules/configSection.ts
 */
const KIMI_CODE_PERMISSION_ARRAY_KEYS = ["deny", "allow", "ask"] as const;

/**
 * Merge the `[permission]` table of the project `.kimi-code/local.toml`. Kimi
 * reads only `rules` there, so the other keys are kept as written, and the
 * table is retracted when nothing is left in it, so an empty source does not
 * leave a bare `[permission]` behind.
 */
function mergeKimiCodeLocalPermissionSection({
  existingContent,
  patch,
  withheldAllowPatterns,
}: {
  existingContent: string;
  patch: Record<string, unknown>;
  withheldAllowPatterns: string[];
}): Record<string, unknown> | undefined {
  const rules = toRecord(patch.permission).rules;
  // Rulesync owns this list, but Kimi also appends to it (rules approved for
  // the project in a session), so say which rules a regeneration drops.
  const leftOut = describeKimiCodeRulesLeftOut({
    existing: readKimiCodeNativeRules({
      permissionConfig: readKimiCodePermissionTable(existingContent),
      includeArrayForm: false,
    }),
    generated: rules,
    withheldAllowPatterns,
  });
  if (leftOut.length > 0) {
    warnWithFallback(
      undefined,
      `Kimi Code permissions: replacing rules in ${KIMI_CODE_LOCAL_CONFIG_SHARED_FILE_KEY} that are not in the Rulesync source: ${leftOut.join(", ")}. Run \`rulesync import --targets kimi-code --features permissions\` first to keep them.`,
    );
  }
  const merged = {
    ...readKimiCodePermissionSiblings(existingContent),
    ...(Array.isArray(rules) && rules.length > 0 && { rules }),
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * Build Kimi's `[tools]` section from a rulesync override, or read one back on
 * import. Entries pass through verbatim: the section uses agent-file tool syntax
 * (exact built-in names, `mcp__server__*` globs), not the canonical
 * category/pattern shape, and an empty list is a meaningful setting rather than
 * an omission.
 *
 * On import the two lists rulesync models are only carried across when they are
 * string arrays, because that is what the override schema accepts; a
 * hand-written value of some other type stays in `config.toml`, which the merge
 * above preserves.
 *
 * Note that this section is registered in Kimi's v2 engine, so today it applies
 * under `kimi web` and experimental `kimi -p` rather than the interactive TUI.
 *
 * @see https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#tools
 */
function buildKimiCodeToolsSection(tools: unknown): Record<string, unknown> | undefined {
  if (!isRecord(tools)) {
    return undefined;
  }
  const section = Object.fromEntries(
    Object.entries(tools).filter(([key, value]) =>
      key === "enabled" || key === "disabled" ? isStringArray(value) : true,
    ),
  );
  return Object.keys(section).length > 0 ? section : undefined;
}

/**
 * Merge the authored `[skills]` table over the one the existing `config.toml`
 * already has, shallowly like the Codex CLI `skills` override: an authored
 * `config` list replaces the existing `[[skills.config]]` entries, and a
 * sibling key rulesync does not author is kept. Returns `undefined` when
 * nothing is authored, which leaves the table as it stands.
 *
 * Replacing the list drops existing entries the source lacks, which turns a
 * skill disabled by hand back on, so those entries are named in a warning.
 */
function mergeKimiCodeSkillsSection({
  existingContent,
  patch,
}: {
  existingContent: string;
  patch: Record<string, unknown>;
}): Record<string, unknown> | undefined {
  if (!isRecord(patch.skills)) {
    return undefined;
  }
  let existing: unknown;
  try {
    existing = parseSharedConfig({ format: "toml", fileContent: existingContent }).skills;
  } catch {
    existing = undefined;
  }
  const existingSection = toRecord(existing);
  if (Array.isArray(patch.skills.config)) {
    const leftOut = describeKimiCodeSkillEntriesLeftOut({
      existing: existingSection.config,
      generated: patch.skills.config,
    });
    if (leftOut.length > 0) {
      warnWithFallback(
        undefined,
        `Kimi Code permissions: replacing [[skills.config]] entries in ${getKimiCodeConfigSharedFileKey({ global: true })} that are not in the Rulesync source: ${leftOut.join(", ")}. Run \`rulesync import --targets kimi-code --features permissions --global\` first to keep them.`,
      );
    }
  }
  return { ...existingSection, ...patch.skills };
}

/**
 * The existing `[[skills.config]]` entries a regenerated list leaves out,
 * compared by their `name` / `path` and `enabled`, formatted for a warning
 * (`name "review-pr" (enabled = false)`).
 */
function describeKimiCodeSkillEntriesLeftOut({
  existing,
  generated,
}: {
  existing: unknown;
  generated: unknown[];
}): string[] {
  const describe = (entry: Record<string, unknown>): string => {
    const target =
      typeof entry.name === "string"
        ? `name ${JSON.stringify(entry.name)}`
        : `path ${JSON.stringify(entry.path)}`;
    return `${target} (enabled = ${String(entry.enabled)})`;
  };
  const kept = new Set(generated.filter(isRecord).map(describe));
  return (Array.isArray(existing) ? existing : [])
    .filter(isRecord)
    .map(describe)
    .filter((entry) => !kept.has(entry));
}

/**
 * Build Kimi's `[skills]` table from the `kimi-code.skills` override, or read
 * one back on import. A `[[skills.config]]` entry Kimi would reject (no
 * `enabled` boolean, or not exactly one non-empty `name` or `path`) is dropped
 * with a warning: Kimi refuses the whole table over it, and the override schema
 * would refuse the imported `permissions.jsonc`. A `config` that is not a list
 * is left out, so the merge keeps whatever the file has.
 *
 * @see https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#skills
 */
function buildKimiCodeSkillsSection({
  skills,
  logger,
}: {
  skills: unknown;
  logger?: Logger;
}): Record<string, unknown> | undefined {
  if (!isRecord(skills)) {
    return undefined;
  }
  const { config, ...siblings } = skills;
  const section: Record<string, unknown> = { ...siblings };
  if (Array.isArray(config)) {
    section.config = config.filter((entry) => {
      if (v.safeParse(KimiCodeSkillConfigEntrySchema, entry).success) {
        return true;
      }
      warnWithFallback(
        logger,
        `Kimi Code permissions: skipping the [[skills.config]] entry ${JSON.stringify(entry)}: Kimi requires \`enabled\` (a boolean) and exactly one non-empty \`name\` or \`path\`.`,
      );
      return false;
    });
  }
  return Object.keys(section).length > 0 ? section : undefined;
}

/**
 * Report a `[tools]` list carried through with a type Kimi does not accept.
 * The value is kept — deleting a user's setting to work around their typo would
 * be worse — but Kimi validates the section as a whole, so a bad sibling value can
 * take rulesync's own list down with it. rulesync is the only party that sees
 * both, so it says so.
 */
function warnAboutMistypedToolLists(section: Record<string, unknown>): void {
  for (const key of ["enabled", "disabled"] as const) {
    if (key in section && !isStringArray(section[key])) {
      warnWithFallback(
        undefined,
        `Kimi Code permissions: \`[tools] ${key}\` in ${KIMI_CODE_CONFIG_SHARED_FILE_KEY} is not a list of strings. It is left as written, but Kimi may reject the whole \`[tools]\` section — including entries rulesync generated.`,
      );
    }
  }
}

/**
 * The `kimi-code.rules` entries for the file being written: all of them for the
 * user `config.toml`, and only those the project `local.toml` accepts there.
 */
function selectKimiCodeOverrideRules({
  config,
  logger,
  global,
}: {
  config: PermissionsConfig;
  logger?: Logger;
  global: boolean;
}): KimiCodePermissionRule[] {
  const rules = config["kimi-code"]?.rules ?? [];
  return global ? rules : dropKimiCodeRulesInvalidInProject({ rules, logger });
}

function canonicalToKimiCodeRules({
  config,
  logger,
  global,
}: {
  config: PermissionsConfig;
  logger?: Logger;
  global: boolean;
}): { rules: KimiCodePermissionRule[]; withheldAllowPatterns: string[] } {
  const canonicalRules: KimiCodePermissionRule[] = [];
  const scope = global ? "user" : "project";
  const overrideRules = selectKimiCodeOverrideRules({ config, logger, global });

  // `*` restrictions reach `bash` and withhold the allows they cover in the
  // other categories, since Kimi Code has no rule spanning every tool.
  const permission = honorAllToolsRestrictions({
    permission: config.permission,
    toolLabel: "Kimi Code",
    logger,
  });
  for (const [category, rules] of Object.entries(permission)) {
    const isSupported =
      category === "mcp" ||
      category.startsWith(MCP_CATEGORY_PREFIX) ||
      lookupOwn({ record: CATEGORY_TO_KIMI_CODE_TOOL, key: category }) !== undefined;
    if (!isSupported) {
      if (Object.keys(rules).length > 0) {
        logger?.warn(`Kimi Code permissions: skipping unsupported category "${category}".`);
      }
      continue;
    }
    for (const [pattern, decision] of Object.entries(rules)) {
      if (category.startsWith(MCP_CATEGORY_PREFIX) && pattern !== "*" && pattern !== "") {
        if (decision === "deny") {
          logger?.warn(
            `Kimi Code permissions: broadening argument-specific deny for "${category}" to the whole MCP tool because Kimi does not match MCP tool arguments.`,
          );
          canonicalRules.push({
            decision,
            pattern: category,
            scope,
          });
        } else {
          logger?.warn(
            `Kimi Code permissions: skipping argument-specific ${decision} for "${category}" because Kimi does not match MCP tool arguments.`,
          );
        }
        continue;
      }
      const kimiCodePattern = buildKimiCodePattern(category, pattern);
      if (!kimiCodePattern) {
        continue;
      }
      canonicalRules.push({
        decision,
        pattern: kimiCodePattern,
        scope,
      });
    }
  }
  const { kept, withheldAllowPatterns } =
    config["kimi-code"]?.dangerousCommandGuard === true
      ? withholdAllowsOverridingGuard({ canonicalRules, overrideRules, logger })
      : { kept: canonicalRules, withheldAllowPatterns: [] };
  const rules = [...overrideRules, ...sortKimiCodeRulesFailClosed(kept)];
  if (global) {
    warnAboutIgnoredKimiCodeRuleScopes({ rules: overrideRules, logger });
  }
  warnAboutShadowedKimiCodeRules({ rules, logger });
  return { rules, withheldAllowPatterns };
}

/** The tools whose calls Kimi's built-in guards check. */
const KIMI_CODE_GUARDED_TOOLS = ["Bash", "Read", "Write", "Edit", "Grep", "Glob"];

/** An argument that matches everything: only `*`s, or a leading `**` path glob. */
const KIMI_CODE_CATCH_ALL_ARGUMENT = /^(?:\*+|\/?\*\*(?:\/\*+)*)$/;

/** Whether `rule` allows every call of a tool the built-in guards check. */
function isCatchAllAllowOfGuardedTool(rule: KimiCodePermissionRule): boolean {
  const { tool, argument } = splitKimiCodePattern(rule.pattern.trim());
  return (
    rule.decision === "allow" &&
    (argument === "" || KIMI_CODE_CATCH_ALL_ARGUMENT.test(argument)) &&
    KIMI_CODE_GUARDED_TOOLS.some((guarded) => globsIntersect(tool, guarded))
  );
}

/**
 * Kimi evaluates a matching `allow` rule before its built-in guards (sensitive
 * files and git control paths, and since 2.11.0 dangerous commands too), so a
 * catch-all `allow` next to `dangerous_command_guard = true` leaves the guard
 * nothing to check. An explicit `kimi-code.dangerousCommandGuard: true` is the
 * stricter, tool-specific statement of the two, so the canonical catch-all is
 * left out and Kimi's permission mode decides those calls: `yolo` still runs
 * them all except what the guards catch, `manual` prompts. A native
 * `kimi-code.rules` entry was written for Kimi itself (and is what import
 * produces), so it is written as authored, with a warning.
 *
 * @see https://github.com/MoonshotAI/kimi-code/blob/%40moonshot-ai/kimi-code%402.11.0/packages/agent-core-v2/src/agent/permissionPolicy/permissionPolicyService.ts
 */
function withholdAllowsOverridingGuard({
  canonicalRules,
  overrideRules,
  logger,
}: {
  canonicalRules: KimiCodePermissionRule[];
  overrideRules: KimiCodePermissionRule[];
  logger?: Logger;
}): { kept: KimiCodePermissionRule[]; withheldAllowPatterns: string[] } {
  const quote = (patterns: string[]): string => patterns.map((p) => `"${p}"`).join(", ");
  const withheldAllowPatterns = canonicalRules
    .filter(isCatchAllAllowOfGuardedTool)
    .map((rule) => rule.pattern);
  if (withheldAllowPatterns.length > 0) {
    logger?.warn(
      `Kimi Code permissions: not writing the allow rules for ${quote(withheldAllowPatterns)}: a matching allow rule outranks Kimi's built-in guards (for dangerous commands since Kimi Code 2.11.0), which \`kimi-code.dangerousCommandGuard: true\` keeps on. Kimi's permission mode decides these calls instead, so the default Always Ask mode may prompt for them. To allow them despite the guards, author the rules in \`kimi-code.rules\`.`,
    );
  }
  const nativePatterns = overrideRules
    .filter((rule) => !KIMI_CODE_IGNORED_USER_RULE_SCOPES.has(rule.scope ?? ""))
    .filter(isCatchAllAllowOfGuardedTool)
    .map((rule) => rule.pattern);
  if (nativePatterns.length > 0) {
    logger?.warn(
      `Kimi Code permissions: the \`kimi-code.rules\` allow rules for ${quote(nativePatterns)} outrank Kimi's built-in guards (for dangerous commands since Kimi Code 2.11.0), so \`kimi-code.dangerousCommandGuard: true\` does not cover the calls they match. Add ask or deny rules for the calls that must not run unprompted.`,
    );
  }
  return {
    kept: canonicalRules.filter((rule) => !isCatchAllAllowOfGuardedTool(rule)),
    withheldAllowPatterns,
  };
}

/**
 * Scopes Kimi silently ignores on a rule in the user `config.toml`.
 *
 * @see https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#permission
 */
const KIMI_CODE_IGNORED_USER_RULE_SCOPES = new Set(["turn-override", "session-runtime"]);

function warnAboutIgnoredKimiCodeRuleScopes({
  rules,
  logger,
}: {
  rules: KimiCodePermissionRule[];
  logger?: Logger;
}): void {
  for (const rule of rules) {
    if (rule.scope !== undefined && KIMI_CODE_IGNORED_USER_RULE_SCOPES.has(rule.scope)) {
      logger?.warn(
        `Kimi Code permissions: the ${rule.decision} rule for "${rule.pattern}" has scope "${rule.scope}", which Kimi ignores in ${KIMI_CODE_CONFIG_SHARED_FILE_KEY}. Use "user" or "project" for it to take effect.`,
      );
    }
  }
}

/**
 * Scopes Kimi accepts on a rule in the project `.kimi-code/local.toml`.
 *
 * @see https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#permission
 */
const KIMI_CODE_PROJECT_RULE_SCOPES = new Set(["project", "user"]);

/**
 * Kimi validates every project rule and refuses to start a session when one is
 * invalid, so a `kimi-code.rules` entry whose scope the project file does not
 * accept (`turn-override`, `session-runtime`) is left out of
 * `.kimi-code/local.toml` with a warning instead of being written.
 */
function dropKimiCodeRulesInvalidInProject({
  rules,
  logger,
}: {
  rules: KimiCodePermissionRule[];
  logger?: Logger;
}): KimiCodePermissionRule[] {
  return rules.flatMap((rule) => {
    if (rule.scope === undefined || KIMI_CODE_PROJECT_RULE_SCOPES.has(rule.scope)) {
      return [rule];
    }
    // A deny is kept as a project rule instead, so the restriction holds.
    if (rule.decision === "deny") {
      logger?.warn(
        `Kimi Code permissions: writing the deny rule for "${rule.pattern}" with scope "project" in ${KIMI_CODE_LOCAL_CONFIG_SHARED_FILE_KEY}: its scope "${rule.scope}" is not accepted there, and Kimi refuses to start a session on an invalid project rule.`,
      );
      return [{ ...rule, scope: "project" }];
    }
    logger?.warn(
      `Kimi Code permissions: skipping the ${rule.decision} rule for "${rule.pattern}" in ${KIMI_CODE_LOCAL_CONFIG_SHARED_FILE_KEY}: its scope "${rule.scope}" is not accepted there, and Kimi refuses to start a session on an invalid project rule. Use "project" or "user".`,
    );
    return [];
  });
}

/** Split a Kimi rule pattern (`Tool` or `Tool(arg)`) into its tool and argument. */
function splitKimiCodePattern(pattern: string): {
  tool: string;
  argument: string;
  hasArguments: boolean;
} {
  const opening = pattern.indexOf("(");
  const hasArguments = opening >= 0 && pattern.endsWith(")");
  return {
    tool: hasArguments ? pattern.slice(0, opening) : pattern,
    argument: hasArguments ? pattern.slice(opening + 1, -1) : "",
    hasArguments,
  };
}

/**
 * Whether `stricter` certainly matches every call `rule` matches: the same
 * pattern, or the bare name of the same tool (which matches every call of
 * it). Wildcard overlaps are not detected, so this never reports a false
 * shadow but can miss one.
 */
function kimiCodeRuleCovers({
  stricter,
  rule,
}: {
  stricter: KimiCodePermissionRule;
  rule: KimiCodePermissionRule;
}): boolean {
  return (
    stricter.pattern === rule.pattern ||
    stricter.pattern === splitKimiCodePattern(rule.pattern).tool
  );
}

/**
 * Kimi does not let the first matching rule win: a matching `deny` beats a
 * matching `ask`, which beats a matching `allow` (Kimi Code 2.6.0 docs). An
 * `allow` or `ask` meant to carve an exception out of a broader, stricter
 * rule therefore never takes effect, whether it comes from `kimi-code.rules`
 * or from a canonical category, so say so instead of letting the authored
 * order suggest otherwise. A rule whose own scope Kimi ignores already got
 * its warning and is skipped here.
 *
 * @see https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#permission
 */
function warnAboutShadowedKimiCodeRules({
  rules,
  logger,
}: {
  rules: KimiCodePermissionRule[];
  logger?: Logger;
}): void {
  for (const rule of rules) {
    if (rule.decision === "deny" || KIMI_CODE_IGNORED_USER_RULE_SCOPES.has(rule.scope ?? "")) {
      continue;
    }
    const shadowing = rules.find(
      (other) =>
        isStricterAction({ action: other.decision, existing: rule.decision }) &&
        !KIMI_CODE_IGNORED_USER_RULE_SCOPES.has(other.scope ?? "") &&
        kimiCodeRuleCovers({ stricter: other, rule }),
    );
    if (shadowing) {
      logger?.warn(
        `Kimi Code permissions: the ${rule.decision} rule for "${rule.pattern}" never takes effect: the matching ${shadowing.decision} rule "${shadowing.pattern}" outranks it, because Kimi ranks matching rules deny > ask > allow regardless of their order.`,
      );
    }
  }
}

function getKimiCodePatternSpecificity(pattern: string): {
  tool: string;
  toolLiteralLength: number;
  toolWildcardCount: number;
  literalLength: number;
  wildcardCount: number;
  hasArguments: boolean;
} {
  const { tool, argument, hasArguments } = splitKimiCodePattern(pattern);
  return {
    tool,
    toolLiteralLength: tool.replaceAll("*", "").replaceAll("?", "").length,
    toolWildcardCount: [...tool].filter((character) => "*?".includes(character)).length,
    literalLength: argument
      .replaceAll("*", "")
      .replaceAll("?", "")
      .replaceAll("[", "")
      .replaceAll("]", "").length,
    wildcardCount: [...argument].filter((character) => "*?[]".includes(character)).length,
    hasArguments,
  };
}

function sortKimiCodeRulesFailClosed(rules: KimiCodePermissionRule[]): KimiCodePermissionRule[] {
  const actionPriority: Record<PermissionAction, number> = {
    deny: 0,
    ask: 1,
    allow: 2,
  };
  return rules
    .map((rule, index) => ({
      rule,
      index,
      specificity: getKimiCodePatternSpecificity(rule.pattern),
    }))
    .toSorted((left, right) => {
      const actionOrder = actionPriority[left.rule.decision] - actionPriority[right.rule.decision];
      if (actionOrder !== 0) return actionOrder;
      if (left.specificity.tool.startsWith("mcp__") && right.specificity.tool.startsWith("mcp__")) {
        const toolLiteralOrder =
          right.specificity.toolLiteralLength - left.specificity.toolLiteralLength;
        if (toolLiteralOrder !== 0) return toolLiteralOrder;
        const toolWildcardOrder =
          left.specificity.toolWildcardCount - right.specificity.toolWildcardCount;
        if (toolWildcardOrder !== 0) return toolWildcardOrder;
      }
      const toolOrder = left.specificity.tool.localeCompare(right.specificity.tool);
      if (toolOrder !== 0) return toolOrder;
      if (left.specificity.hasArguments !== right.specificity.hasArguments) {
        return left.specificity.hasArguments ? -1 : 1;
      }
      const literalOrder = right.specificity.literalLength - left.specificity.literalLength;
      if (literalOrder !== 0) return literalOrder;
      const wildcardOrder = left.specificity.wildcardCount - right.specificity.wildcardCount;
      if (wildcardOrder !== 0) return wildcardOrder;
      return left.index - right.index;
    })
    .map(({ rule }) => rule);
}

/**
 * Read a `[[permission.rules]]` entry's pattern the way Kimi does. Besides the
 * `pattern = "Tool(arg)"` form Rulesync writes, Kimi accepts entries naming the
 * tool separately (`tool = "Bash"` plus `match` or `pattern` for the argument)
 * and folds them into `Tool(arg)`, or the bare tool name when no argument
 * pattern is given; `match` wins over `pattern`.
 *
 * @see https://github.com/MoonshotAI/kimi-code/blob/%40moonshot-ai/kimi-code%402.1.1/packages/agent-core-v2/src/agent/permissionRules/configSection.ts
 */
function readKimiCodeRulePattern(raw: Record<string, unknown>): string | undefined {
  const { tool, match, pattern } = raw;
  if (typeof tool !== "string") {
    return typeof pattern === "string" ? pattern : undefined;
  }
  const argument = typeof match === "string" ? match : pattern;
  return typeof argument === "string" ? `${tool}(${argument})` : tool;
}

/**
 * Read the rule declarations of a `[permission]` table in the order Kimi reads
 * them. The user `config.toml` also accepts the legacy per-decision form
 * (`[[permission.deny]]`, `[[permission.allow]]`, `[[permission.ask]]`, or a
 * single table under one of those keys), which Kimi appends after `rules` with
 * the decision taken from the key; the project `local.toml` reads only `rules`.
 *
 * @see https://github.com/MoonshotAI/kimi-code/blob/%40moonshot-ai/kimi-code%402.9.1/packages/agent-core-v2/src/agent/permissionRules/configSection.ts
 */
function collectKimiCodeRuleEntries({
  permissionConfig,
  includeArrayForm,
}: {
  permissionConfig: Record<string, unknown>;
  includeArrayForm: boolean;
}): Array<{ raw: unknown; decision?: PermissionAction }> {
  const entries: Array<{ raw: unknown; decision?: PermissionAction }> = [];
  const append = (value: unknown, decision?: PermissionAction): void => {
    if (value === undefined) return;
    for (const raw of Array.isArray(value) ? value : [value]) {
      entries.push({ raw, ...(decision && { decision }) });
    }
  };
  // The user `config.toml` also takes a single table under `rules`, which Kimi
  // wraps into a list; the project `local.toml` requires a list.
  if (includeArrayForm || Array.isArray(permissionConfig.rules)) {
    append(permissionConfig.rules);
  }
  if (includeArrayForm) {
    for (const key of KIMI_CODE_PERMISSION_ARRAY_KEYS) {
      append(permissionConfig[key], key);
    }
  }
  return entries;
}

function preserveKimiCodeRules({
  permissionConfig,
  includeArrayForm,
}: {
  permissionConfig: Record<string, unknown>;
  includeArrayForm: boolean;
}): {
  permission: PermissionsConfig["permission"];
  nativeRules: KimiCodePermissionRule[];
} {
  return {
    permission: {},
    nativeRules: readKimiCodeNativeRules({ permissionConfig, includeArrayForm }),
  };
}

/** The well-formed rules of a `[permission]` table, in the order Kimi reads them. */
function readKimiCodeNativeRules({
  permissionConfig,
  includeArrayForm,
}: {
  permissionConfig: Record<string, unknown>;
  includeArrayForm: boolean;
}): KimiCodePermissionRule[] {
  const nativeRules: KimiCodePermissionRule[] = [];
  for (const { raw, decision: forcedDecision } of collectKimiCodeRuleEntries({
    permissionConfig,
    includeArrayForm,
  })) {
    if (!isRecord(raw)) {
      continue;
    }
    const decision = forcedDecision ?? raw.decision;
    const pattern = readKimiCodeRulePattern(raw);
    if (
      (decision !== "allow" && decision !== "ask" && decision !== "deny") ||
      typeof pattern !== "string"
    ) {
      continue;
    }
    nativeRules.push({
      decision,
      pattern,
      ...(typeof raw.scope === "string" && { scope: raw.scope }),
      ...(typeof raw.reason === "string" && { reason: raw.reason }),
    });
  }
  return nativeRules;
}

/**
 * The existing rules a regenerated rule list leaves out, compared by decision
 * and pattern, formatted for a warning (`deny Bash(rm *)`).
 */
function describeKimiCodeRulesLeftOut({
  existing,
  generated,
  ignoredScopes = new Set<string>(),
  withheldAllowPatterns,
}: {
  existing: KimiCodePermissionRule[];
  generated: unknown;
  /** Allows the source has but generation withheld, with their own warning. */
  withheldAllowPatterns: string[];
  /** Scopes Kimi drops in the file being written; such a rule covers nothing. */
  ignoredScopes?: ReadonlySet<string>;
}): string[] {
  const kept = new Set(
    (Array.isArray(generated) ? generated : [])
      .filter(isRecord)
      .filter((rule) => !ignoredScopes.has(String(rule.scope ?? "")))
      // Read the pattern the way Kimi does, so a stray `tool` key is folded in.
      .map((rule) => `${String(rule.decision)} ${String(readKimiCodeRulePattern(rule))}`),
  );
  return (
    existing
      // A rule Kimi ignores in this file enforces nothing, so it needs no cover.
      .filter((rule) => !ignoredScopes.has(rule.scope ?? ""))
      .filter((rule) => rule.decision !== "allow" || !withheldAllowPatterns.includes(rule.pattern))
      .map((rule) => `${rule.decision} ${rule.pattern}`)
      .filter((rule) => !kept.has(rule))
  );
}

/**
 * Kimi Code permission rules: in the shared user `config.toml` (global), or in
 * the project-local `.kimi-code/local.toml` (project, Kimi Code 2.6.0+), which
 * Kimi reads only in the local environment once the workspace is trusted.
 *
 * @see https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#permission
 */
export class KimiCodePermissions extends ToolPermissions {
  private readonly withheldAllowPatterns: string[];

  constructor({ withheldAllowPatterns = [], ...params }: KimiCodePermissionsParams) {
    super({
      ...params,
      ...KimiCodePermissions.getSettablePaths({ global: params.global ?? true }),
    });
    this.withheldAllowPatterns = withheldAllowPatterns;
  }

  static getSettablePaths({
    global = true,
  }: { global?: boolean } = {}): ToolPermissionsSettablePaths {
    if (!global) {
      return {
        relativeDirPath: KIMI_CODE_DIR,
        relativeFilePath: KIMI_CODE_LOCAL_CONFIG_FILE_NAME,
      };
    }
    return {
      relativeDirPath: getKimiCodeRelativeDirPath({ global }),
      relativeFilePath: KIMI_CODE_CONFIG_FILE_NAME,
    };
  }

  /**
   * `config.toml` under both spellings its directory can take.
   * @see getKimiCodeSharedConfigWritePaths
   */
  static getExtraSharedWritePaths(): SharedWritePath[] {
    return getKimiCodeSharedConfigWritePaths();
  }

  shouldMergeExistingFileContent(): boolean {
    return true;
  }

  /**
   * Project `.kimi-code/local.toml` holds only `[[permission.rules]]`, so a
   * project-scope import keeps every other key in the existing `kimi-code`
   * block (`dangerousCommandGuard`, `defaultPermissionMode`, `tools`, `skills`,
   * and any other siblings) instead of dropping them.
   */
  override getOverrideValuesNotRead({
    existingBlock,
  }: {
    existingBlock: Record<string, unknown>;
  }): Record<string, unknown> {
    if (this.global) {
      return {};
    }
    const { rules: _rules, ...kept } = existingBlock;
    return kept;
  }

  /**
   * `.kimi-code/local.toml` is a machine-local file Kimi never needs, so a
   * source with no rules for it does not bring one into existence.
   */
  override shouldSkipCreationWhenPayloadEmpty(): boolean {
    return !this.global || super.shouldSkipCreationWhenPayloadEmpty();
  }

  setFileContent(fileContent: string): void {
    const paths = KimiCodePermissions.getSettablePaths({ global: this.global });
    const patch = parseSharedConfig({ format: "toml", fileContent: this.fileContent });
    if (!this.global) {
      this.fileContent = applySharedConfigPatch({
        fileKey: KIMI_CODE_LOCAL_CONFIG_SHARED_FILE_KEY,
        feature: "permissions",
        existingContent: fileContent,
        patch: {
          permission: mergeKimiCodeLocalPermissionSection({
            existingContent: fileContent,
            patch,
            withheldAllowPatterns: this.withheldAllowPatterns,
          }),
        },
        filePath: join(paths.relativeDirPath, paths.relativeFilePath),
      });
      return;
    }
    // The gateway replaces an owned key wholesale, and `tools` is a table, so
    // it is recomputed from the existing file: authoring only `enabled` must
    // not delete a hand-written `disabled` list.
    const mergedTools = mergeKimiCodeToolsSection({ existingContent: fileContent, patch });
    // Likewise `permission` is a table of which rulesync authors only `rules`.
    const mergedPermission = mergeKimiCodePermissionSection({
      existingContent: fileContent,
      patch,
      withheldAllowPatterns: this.withheldAllowPatterns,
    });
    // And `skills` is a table whose siblings rulesync does not author must survive.
    const mergedSkills = mergeKimiCodeSkillsSection({ existingContent: fileContent, patch });
    this.fileContent = applySharedConfigPatch({
      fileKey: getKimiCodeConfigSharedFileKey({ global: this.global }),
      feature: "permissions",
      existingContent: fileContent,
      patch: {
        ...patch,
        permission: mergedPermission,
        ...(mergedTools && { tools: mergedTools }),
        ...(mergedSkills && { skills: mergedSkills }),
      },
      filePath: join(paths.relativeDirPath, paths.relativeFilePath),
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = true,
  }: ToolPermissionsFromFileParams): Promise<KimiCodePermissions> {
    const paths = this.getSettablePaths({ global });
    return new KimiCodePermissions({
      outputRoot,
      fileContent: await readFileContent(
        join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
      ),
      validate,
      global,
    });
  }

  static fromRulesyncPermissions({
    outputRoot,
    rulesyncPermissions,
    logger,
    global = true,
  }: ToolPermissionsFromRulesyncPermissionsParams): KimiCodePermissions {
    const config = rulesyncPermissions.getJson();
    if (!global) {
      return KimiCodePermissions.projectFromRulesyncPermissions({ outputRoot, config, logger });
    }
    const defaultPermissionMode = config["kimi-code"]?.defaultPermissionMode;
    const dangerousCommandGuard = config["kimi-code"]?.dangerousCommandGuard;
    const tools = buildKimiCodeToolsSection(config["kimi-code"]?.tools);
    const skills = buildKimiCodeSkillsSection({ skills: config["kimi-code"]?.skills, logger });
    const { rules, withheldAllowPatterns } = canonicalToKimiCodeRules({
      config,
      logger,
      global: true,
    });
    const document = {
      ...(defaultPermissionMode && {
        default_permission_mode: defaultPermissionMode,
      }),
      ...(tools && { tools }),
      ...(skills && { skills }),
      permission: {
        ...(typeof dangerousCommandGuard === "boolean" && {
          dangerous_command_guard: dangerousCommandGuard,
        }),
        rules,
      },
    };

    let fileContent: string;
    try {
      fileContent = stringifySharedConfig({ format: "toml", document });
    } catch (error) {
      // The `kimi-code.tools` and `kimi-code.skills` overrides are passthrough
      // blocks, so a value TOML cannot represent (a null inside a list, say)
      // reaches the serializer. Name the file and the blocks, which the
      // serializer's own message does not.
      throw new Error(
        `Failed to serialize ${KIMI_CODE_CONFIG_SHARED_FILE_KEY}; check the \`kimi-code.tools\` and \`kimi-code.skills\` overrides for values TOML cannot represent: ${formatError(error)}`,
        { cause: error },
      );
    }

    return new KimiCodePermissions({
      outputRoot,
      fileContent,
      global: true,
      withheldAllowPatterns,
    });
  }

  /**
   * Project scope writes only `[[permission.rules]]` to `.kimi-code/local.toml`:
   * Kimi reads nothing else from that file, so the user-config overrides
   * (`defaultPermissionMode`, `dangerousCommandGuard`, `tools`, `skills`) are skipped
   * with a warning. Canonical rules carry `scope = "project"`, the scope Kimi
   * gives a project rule that omits it.
   */
  private static projectFromRulesyncPermissions({
    outputRoot,
    config,
    logger,
  }: {
    outputRoot?: string;
    config: PermissionsConfig;
    logger?: Logger;
  }): KimiCodePermissions {
    const override = config["kimi-code"];
    const globalOnlyKeys = (
      ["defaultPermissionMode", "dangerousCommandGuard", "tools", "skills"] as const
    )
      .filter((key) => override?.[key] !== undefined)
      .map((key) => `kimi-code.${key}`);
    if (globalOnlyKeys.length > 0) {
      logger?.warn(
        `Kimi Code permissions: ${globalOnlyKeys.join(", ")} only take effect in the user config.toml, so they are skipped for ${KIMI_CODE_LOCAL_CONFIG_SHARED_FILE_KEY}. Generate with --global to write them.`,
      );
    }
    const { rules, withheldAllowPatterns } = canonicalToKimiCodeRules({
      config,
      logger,
      global: false,
    });
    return new KimiCodePermissions({
      outputRoot,
      fileContent:
        rules.length > 0
          ? stringifySharedConfig({ format: "toml", document: { permission: { rules } } })
          : "",
      global: false,
      withheldAllowPatterns,
    });
  }

  toRulesyncPermissions({ logger }: { logger?: Logger } = {}): RulesyncPermissions {
    const config = parseSharedConfig({
      format: "toml",
      fileContent: this.getFileContent(),
    });
    const permissionConfig = toRecord(config.permission);
    const { permission, nativeRules } = preserveKimiCodeRules({
      permissionConfig,
      includeArrayForm: this.global,
    });
    // Kimi reads only `[[permission.rules]]` from the project `local.toml`, so
    // the user-config keys are lifted from `config.toml` alone.
    const userConfig = this.global ? config : {};
    const defaultPermissionMode = userConfig.default_permission_mode;
    const dangerousCommandGuard = this.global
      ? permissionConfig.dangerous_command_guard
      : undefined;
    const tools = buildKimiCodeToolsSection(userConfig.tools);
    const skills = buildKimiCodeSkillsSection({ skills: userConfig.skills, logger });
    // Experimental in Kimi Code 2.11.0 and not modeled. Generation never touches
    // the table (rulesync does not own that key), so only the copy is missing.
    if (userConfig.auto_review !== undefined) {
      logger?.warn(
        `Kimi Code permissions: the experimental \`[auto_review]\` table of ${this.getRelativePathFromCwd()} is not imported. Rulesync leaves it in that file as written.`,
      );
    }
    const toolOverride = {
      ...(defaultPermissionMode === "manual" ||
      defaultPermissionMode === "yolo" ||
      defaultPermissionMode === "auto"
        ? { defaultPermissionMode }
        : {}),
      ...(typeof dangerousCommandGuard === "boolean" && { dangerousCommandGuard }),
      ...(nativeRules.length > 0 && { rules: nativeRules }),
      ...(tools && { tools }),
      ...(skills && { skills }),
    };
    return RulesyncPermissions.fromImportedFileContent({
      outputRoot: getKimiCodeRulesyncOutputRoot({
        nativeOutputRoot: this.outputRoot,
        global: this.global,
      }),
      sourcePath: this.getRelativePathFromCwd(),
      fileContent: JSON.stringify(
        {
          permission,
          ...(Object.keys(toolOverride).length > 0 && {
            "kimi-code": toolOverride,
          }),
        },
        null,
        2,
      ),
    });
  }
}
