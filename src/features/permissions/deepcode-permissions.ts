import { join } from "node:path";

import {
  DEEPCODE_CONFIG_FILE_NAME,
  DEEPCODE_DIR,
  DEEPCODE_PERMISSIONS_KEY,
  DEEPCODE_SECURITY_KEY,
} from "../../constants/deepcode-paths.js";
import type { AiFileParams } from "../../types/ai-file.js";
import { isPermissionAction, type PermissionAction } from "../../types/permissions.js";
import type { OrderedKeyPaths } from "../../utils/content-equivalence.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isRecord } from "../../utils/type-guards.js";
import {
  applySharedConfigPatch,
  parseSharedConfigFile,
  sharedConfigFileKey,
} from "../shared/shared-config-gateway.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import {
  ALL_TOOLS_PERMISSION_CATEGORY,
  CATCH_ALL_PATTERN,
  createShadowingRestrictionsTest,
  mayCompareCommands,
} from "./shell-command-categories.js";
import { isStricterAction, PERMISSION_ACTION_PRIORITY } from "./single-action-collapse.js";
import {
  ToolPermissions,
  type ToolPermissionsFromFileParams,
  type ToolPermissionsFromRulesyncPermissionsParams,
  type ToolPermissionsSettablePaths,
} from "./tool-permissions.js";

const TOOL_LABEL = "DeepCode";

/** The tool-scoped override key, also where import routes unmapped tool names. */
const DEEPCODE_OVERRIDE_KEY = "deepcode";

type Rules = Record<string, PermissionAction>;

/**
 * Canonical categories and the DeepCode tool each one names in
 * `security.permissions`. DeepCode matches a rule's pattern against the
 * command line (`bash`), the path argument (`read`, `write`, `edit`, `grep`,
 * `glob`, `notebook_edit`) or, for a tool with no path argument, `key=value`
 * pairs of the call (`web_fetch` is matched against `url=<URL>`, `web_search`
 * against its query arguments). The all-tools `*` category is DeepCode's `*`
 * tool-name wildcard.
 *
 * @see https://github.com/HKUDS/DeepCode/blob/v2.5.0/docs/guide/configuration.md#permission-rules
 * @see https://github.com/HKUDS/DeepCode/blob/v2.5.0/core/harness/tools/__init__.py
 */
const CATEGORY_TO_DEEPCODE_TOOL: Readonly<Record<string, string>> = {
  [ALL_TOOLS_PERMISSION_CATEGORY]: ALL_TOOLS_PERMISSION_CATEGORY,
  bash: "bash",
  read: "read",
  write: "write",
  edit: "edit",
  grep: "grep",
  glob: "glob",
  webfetch: "web_fetch",
  websearch: "web_search",
  notebookedit: "notebook_edit",
  agent: "spawn_agent",
};

const DEEPCODE_TOOL_TO_CATEGORY: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(CATEGORY_TO_DEEPCODE_TOOL).map(([category, tool]) => [tool, category]),
);

/**
 * How specific DeepCode considers a pattern: `*` is the least specific, any
 * other pattern counts its characters that are not `*` or `?`. DeepCode sorts
 * each tool's patterns by this value (stable) and applies the last match, so
 * the more specific pattern wins whatever the JSON order, and file order only
 * breaks ties.
 */
export function deepcodePatternSpecificity(pattern: string): number {
  if (pattern === CATCH_ALL_PATTERN) return 0;
  let count = 0;
  for (const character of pattern) {
    if (character !== "*" && character !== "?") count += 1;
  }
  return count;
}

function patternsOverlap({
  left,
  right,
  comparesCommands,
}: {
  left: string;
  right: string;
  /** Whether they may be shell commands; see `createShadowingRestrictionsTest`. */
  comparesCommands: boolean;
}): boolean {
  return (
    left === right ||
    createShadowingRestrictionsTest([{ pattern: left, fromAllToolsCategory: false }], {
      comparesCommands,
    })(right).length > 0
  );
}

type KeyRule = {
  pattern: string;
  action: PermissionAction;
  restated: boolean;
  /** See `mayCompareCommands`; a restated rule keeps this from the key it comes from. */
  mayBeCommand: boolean;
};

/**
 * Order rules the way DeepCode evaluates them (specificity ascending), with
 * ties ordered allow, ask, deny so the strictest of two equally specific
 * matching rules is the last match.
 */
function orderForDeepcode(rules: KeyRule[]): KeyRule[] {
  return rules.toSorted(
    (a, b) =>
      deepcodePatternSpecificity(a.pattern) - deepcodePatternSpecificity(b.pattern) ||
      PERMISSION_ACTION_PRIORITY[a.action] - PERMISSION_ACTION_PRIORITY[b.action],
  );
}

/**
 * Whether `looser` would beat `stricter` in DeepCode on an input both match:
 * it is more specific. (Equal specificity is settled by
 * {@link orderForDeepcode}.) A catch-all `*` — the key's own, or the
 * all-tools one restated over it — is the documented default a narrower rule
 * carves out of (`{"*": "ask", "git *": "allow"}`), so an authored rule
 * beating it is intended.
 */
function beats({ looser, stricter }: { looser: KeyRule; stricter: KeyRule }): boolean {
  if (stricter.pattern === CATCH_ALL_PATTERN && !looser.restated) {
    return false;
  }
  return (
    deepcodePatternSpecificity(looser.pattern) > deepcodePatternSpecificity(stricter.pattern) &&
    patternsOverlap({
      left: looser.pattern,
      right: stricter.pattern,
      comparesCommands: looser.mayBeCommand || stricter.mayBeCommand,
    })
  );
}

/**
 * Make one tool key's rules safe under DeepCode's most-specific-wins order: no
 * rule may end up looser than a stricter rule that also matches the input.
 *
 * - An `ask` a more specific position would let beat an overlapping `deny` is
 *   raised to `deny` (dropping it would let the inputs only it covered fall
 *   to a looser rule).
 * - An `allow` that would beat an overlapping `ask` or `deny` is withheld; its
 *   inputs fall to the stricter rule or to DeepCode's own default.
 */
function resolveKeyRules({
  rules,
  toolKey,
  raised,
  withheld,
}: {
  rules: KeyRule[];
  toolKey: string;
  raised: string[];
  withheld: string[];
}): KeyRule[] {
  const denies = rules.filter((rule) => rule.action === "deny");
  const afterRaise = rules.map((rule) => {
    if (rule.action !== "ask") return rule;
    if (!denies.some((deny) => beats({ looser: rule, stricter: deny }))) return rule;
    raised.push(describeRule(toolKey, rule.pattern));
    return { ...rule, action: "deny" as const };
  });
  const restrictions = afterRaise.filter((rule) => rule.action !== "allow");
  const kept = afterRaise.filter((rule) => {
    if (rule.action !== "allow") return true;
    if (!restrictions.some((restriction) => beats({ looser: rule, stricter: restriction }))) {
      return true;
    }
    withheld.push(describeRule(toolKey, rule.pattern));
    return false;
  });
  return orderForDeepcode(kept);
}

function describeRule(toolKey: string, pattern: string): string {
  return `${quoteValueForWarning(toolKey)} ${quoteValueForWarning(pattern)}`;
}

/** Fold `rules` into `target`, keeping the stricter action on a shared pattern. */
function mergeStricter({ target, rules }: { target: Rules; rules: Rules }): void {
  for (const [pattern, action] of Object.entries(rules)) {
    if (isPrototypePollutionKey(pattern)) continue;
    const existing = Object.hasOwn(target, pattern) ? target[pattern] : undefined;
    if (isStricterAction({ action, existing })) {
      target[pattern] = action;
    }
  }
}

/** Whether two rule maps hold the same patterns with the same actions. */
function rulesEqual(a: Rules, b: Rules): boolean {
  const aKeys = Object.keys(a);
  return (
    aKeys.length === Object.keys(b).length &&
    aKeys.every((pattern) => Object.hasOwn(b, pattern) && a[pattern] === b[pattern])
  );
}

/** Whether a DeepCode tool key is a tool-name wildcard rather than one tool's name. */
function isToolWildcard(toolKey: string): boolean {
  return /[*?[]/.test(toolKey);
}

/**
 * Whether the rules under tool key `broad` can apply to calls of tool key
 * `narrow`: `broad` is a wildcard that matches `narrow`'s name, or overlaps
 * `narrow`'s own wildcard. Over-reports, the direction that restricts.
 */
function toolKeyCovers({ broad, narrow }: { broad: string; narrow: string }): boolean {
  if (broad === narrow || !isToolWildcard(broad)) return false;
  return patternsOverlap({ left: broad, right: narrow, comparesCommands: false });
}

/**
 * Write order for DeepCode tool keys: wildcards first, least specific first
 * (`*` leads), then concrete tool names in their canonical order. DeepCode
 * lets a later key override an earlier one, so a tool's own rules override
 * the defaults a broader wildcard sets.
 */
function orderToolKeys(keys: string[]): string[] {
  const wildcards = keys
    .filter((key) => isToolWildcard(key))
    .toSorted((a, b) => deepcodePatternSpecificity(a) - deepcodePatternSpecificity(b));
  return [...wildcards, ...keys.filter((key) => !isToolWildcard(key))];
}

/**
 * Translate the effective canonical permission block into DeepCode's
 * `security.permissions` map.
 *
 * DeepCode flattens the map into one rule list (tool keys in JSON order, each
 * key's patterns sorted by {@link deepcodePatternSpecificity}) and applies the
 * last rule whose tool-name wildcard and pattern both match. Canonically the
 * stricter rule wins (`deny` > `ask` > `allow`), so the output is arranged to
 * never let a looser rule win where the canonical config restricts:
 *
 * - Wildcard tool keys are written first (`*` leading, then narrower
 *   wildcards such as `mcp__github__*`), then concrete tools, so a tool's own
 *   rules override the defaults a wildcard sets. Each wildcard's other
 *   `ask` / `deny` patterns are restated in every later key it covers that
 *   holds an overlapping looser rule, and its catch-all `*` is restated over
 *   a looser catch-all of such a key.
 * - Within each key, rules are resolved by {@link resolveKeyRules} and ordered
 *   by {@link orderForDeepcode}.
 * - Every key is written as a pattern map, never DeepCode's plain-string
 *   form: DeepCode 2.4.0 and earlier deep-merge the project file over the
 *   user file, and a string would replace the user's whole map for that tool.
 *   (DeepCode 2.5.0 and later add a project's rules to the user's and let
 *   the stricter decide, where the map form is just as valid.)
 * - A `write` / `edit` `ask` or `deny` also covers DeepCode's other file
 *   tools (see {@link coverFileEditTools}), and a `bash` catch-all `ask` or
 *   `deny` also covers its `code` tool (see {@link coverCodeTool}).
 *
 * Category names without a mapping are written as a DeepCode tool name as
 * they stand (`apply_patch`, `mcp__github__*`, ...).
 */
export function convertToDeepcodePermissions({
  permission,
  logger,
}: {
  permission: Record<string, Rules>;
  logger?: Logger;
}): Record<string, Rules> {
  const byTool = groupByDeepcodeTool({ permission });
  coverFileEditTools({ byTool, logger });
  coverCodeTool({ byTool, logger });

  const raised: string[] = [];
  const withheld: string[] = [];
  const result: Record<string, Rules> = {};
  const orderedKeys = orderToolKeys([...byTool.keys()]);
  for (const [index, toolKey] of orderedKeys.entries()) {
    let rules: KeyRule[] = Object.entries(byTool.get(toolKey) ?? {}).map(([pattern, action]) => ({
      pattern,
      action,
      restated: false,
      mayBeCommand: mayCompareCommands(toolKey),
    }));
    for (const broad of orderedKeys.slice(0, index)) {
      if (!toolKeyCovers({ broad, narrow: toolKey })) continue;
      const restrictions = Object.entries(byTool.get(broad) ?? {}).filter(
        ([, action]) => action !== "allow",
      );
      rules = restateBroaderRestrictions({
        rules,
        restrictions,
        mayBeCommand: mayCompareCommands(toolKey, broad),
      });
    }
    const resolved = resolveKeyRules({ rules, toolKey, raised, withheld });
    if (resolved.length === 0) continue;
    result[toolKey] = Object.fromEntries(resolved.map((rule) => [rule.pattern, rule.action]));
  }

  if (raised.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} applies the most specific matching pattern, so the ask rule(s) for ${raised.join(", ")} were written as deny: a broader deny covers the same inputs and the narrower ask would otherwise override it.`,
    );
  }
  if (withheld.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} applies the most specific matching pattern, so the allow rule(s) for ${withheld.join(", ")} were withheld: a broader ask or deny covers the same inputs and the narrower allow would otherwise override it.`,
    );
  }
  return result;
}

/** DeepCode's patch tool, matched against the files its payload names. */
const APPLY_PATCH_TOOL = "apply_patch";

/** DeepCode's notebook tool, matched against its `notebook_path` argument. */
const NOTEBOOK_EDIT_TOOL = "notebook_edit";

/** The file tools whose restrictions are carried to DeepCode's other file tools. */
const FILE_EDIT_SOURCE_TOOLS = ["write", "edit"] as const;

/**
 * DeepCode's other file tools, which get every `write` / `edit` restriction,
 * each with the rule that exempts it from a carried catch-all.
 */
const FILE_EDIT_CARRY_TOOLS: ReadonlyArray<{ tool: string; exemptWith: string }> = [
  { tool: NOTEBOOK_EDIT_TOOL, exemptWith: '"notebookedit"' },
  {
    tool: APPLY_PATCH_TOOL,
    exemptWith: `"${DEEPCODE_OVERRIDE_KEY}.permission.${APPLY_PATCH_TOOL}"`,
  },
];

/** The canonical category `notebook_edit` is imported into. */
const NOTEBOOK_EDIT_CATEGORY = "notebookedit";

/** DeepCode's shell tool, whose catch-all restriction is carried to `code`. */
const SHELL_TOOL = "bash";

/** DeepCode's code-mode tool, which runs a Python program in a subprocess. */
const CODE_TOOL = "code";

/** DeepCode's delegation tool, which the canonical `agent` category maps to. */
const SPAWN_AGENT_TOOL = "spawn_agent";

/**
 * The patterns of `rules` (the imported rules of a file tool generate carries
 * restrictions to, `notebook_edit` or `apply_patch`) whose action is exactly
 * the one generate carries there from the imported `write` / `edit` rules (see
 * {@link coverFileEditTools}): what a DeepCode file rulesync generated holds
 * for them, but also what a hand-written file that restricts the tool like
 * other edits holds. Import cannot tell the two apart, so the rules are kept
 * and the caller warns about them instead.
 */
function fileEditPatternsGenerateCarries({
  rules,
  shared,
}: {
  rules: Rules | undefined;
  shared: Record<string, Rules>;
}): string[] {
  if (rules === undefined) return [];
  const carried = fileEditRestrictions((tool) =>
    Object.hasOwn(shared, tool) ? shared[tool] : undefined,
  );
  // Generate may have raised a narrower carried pattern to the catch-all the
  // tool already had (see raiseToDestinationCatchAll).
  const catchAlls = [
    catchAllAction(rules),
    catchAllAction(shared[ALL_TOOLS_PERMISSION_CATEGORY]),
  ].filter((action) => action !== undefined);
  const destinationCatchAll = catchAlls.length === 0 ? undefined : strictestAction(catchAlls);
  return Object.entries(rules)
    .filter(([pattern, action]) => {
      if (!Object.hasOwn(carried, pattern)) return false;
      const carriedAction = carried[pattern];
      if (carriedAction === undefined) return false;
      return (
        carriedAction === action ||
        (!isCatchAllPattern(pattern) &&
          action === destinationCatchAll &&
          isStricterAction({ action, existing: carriedAction }))
      );
    })
    .map(([pattern]) => pattern);
}

/**
 * Warn about the `apply_patch` and `code` rules an import keeps in the
 * tool-scoped block although generate carries the same ones there from the
 * imported `write` / `edit` and `bash` rules. Kept, they are safe on their own
 * (generate merges them with the carried rules, the stricter action winning),
 * but the block's category replaces a shared category of the same name for
 * DeepCode, so a stricter shared `apply_patch` or `code` rule added later
 * would not reach it, and a `write` / `edit` / `bash` rule loosened later
 * would not loosen these tools.
 */
function warnOnCarriedToolScopedRules({
  shared,
  toolScoped,
  logger,
}: {
  shared: Record<string, Rules>;
  toolScoped: Record<string, Rules>;
  logger?: Logger;
}): void {
  const bashCatchAll = catchAllAction(shared[SHELL_TOOL]);
  const codeRules = Object.hasOwn(toolScoped, CODE_TOOL) ? toolScoped[CODE_TOOL] : undefined;
  const carried = [
    {
      tool: APPLY_PATCH_TOOL,
      source: "write/edit",
      patterns: fileEditPatternsGenerateCarries({
        rules: Object.hasOwn(toolScoped, APPLY_PATCH_TOOL)
          ? toolScoped[APPLY_PATCH_TOOL]
          : undefined,
        shared,
      }),
    },
    {
      tool: CODE_TOOL,
      source: "bash",
      patterns:
        bashCatchAll !== undefined &&
        bashCatchAll !== "allow" &&
        codeRules?.[CATCH_ALL_PATTERN] === bashCatchAll
          ? [CATCH_ALL_PATTERN]
          : [],
    },
  ].filter(({ patterns }) => patterns.length > 0);
  for (const { tool, source, patterns } of carried) {
    const block = `"${DEEPCODE_OVERRIDE_KEY}.permission.${tool}"`;
    warnWithFallback(
      logger,
      `${TOOL_LABEL} ${tool} rule(s) for ${patterns.map((pattern) => quoteValueForWarning(pattern)).join(", ")} match the ${source} ask/deny rules that generate also writes for ${tool}, and were imported into ${block}. If they came from a rulesync generate rather than being written for ${tool} on purpose, remove them there: generate keeps writing them from the ${source} rules, while ${block} replaces a shared "${tool}" category for ${TOOL_LABEL}, so a rule added to that later would not apply.`,
    );
  }
}

/**
 * Carry `write` / `edit` restrictions over to DeepCode's other file tools,
 * which DeepCode lists with them (`write`, `edit`, `apply_patch`,
 * `notebook_edit`) and which a canonical file restriction is meant to cover:
 *
 * - Both tools are matched by path like `write` / `edit`: `notebook_edit` by
 *   its `notebook_path`, and `apply_patch`, since DeepCode 2.5.0, by each
 *   file its payload names (the strictest decision over those files wins).
 *   So every `ask` / `deny` of `write` / `edit` is merged into both (the
 *   stricter action on a shared pattern). DeepCode 2.4.0 and earlier match
 *   `apply_patch` against the whole call (`patch=<payload>`), where a path
 *   pattern never matches: there the carried path rules have no effect and
 *   only a carried catch-all restricts patches.
 * - Only restrictions are carried, never an `allow`, so the carried tools
 *   are never looser than without the carry. A rule of their own that a
 *   carried restriction makes stricter, and an `allow` that `write` / `edit`
 *   carve out of a carried catch-all, are both warned about.
 *
 * @see https://github.com/HKUDS/DeepCode/blob/v2.5.0/docs/guide/configuration.md#permission-rules
 * @see https://github.com/HKUDS/DeepCode/blob/v2.5.0/core/harness/permissions.py
 */
function coverFileEditTools({
  byTool,
  logger,
}: {
  byTool: Map<string, Rules>;
  logger?: Logger;
}): void {
  const restrictions = Object.entries(fileEditRestrictions((tool) => byTool.get(tool)));
  if (restrictions.length === 0) return;

  warnOnAllowExclusionsNotCarried({ byTool, restrictions, logger });
  const overridden: string[] = [];
  for (const { tool } of FILE_EDIT_CARRY_TOOLS) {
    carryRestrictions({
      byTool,
      toolKey: tool,
      restrictions: raiseToDestinationCatchAll({ byTool, toolKey: tool, restrictions }),
      overridden,
    });
  }
  if (overridden.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL}'s other file tools also get every write/edit ask or deny rule, and the stricter action wins on a shared pattern, so the looser rule(s) ${overridden.join(", ")} were written with the write/edit action instead. A narrower allow pattern can still carve an exception out of a carried catch-all.`,
    );
  }
}

/**
 * Raise each carried narrower pattern to the catch-all `toolKey` already
 * has (its own, or a covering wildcard's or the all-tools `*`'s) when that is
 * stricter, unless `toolKey` states the same pattern itself. DeepCode applies
 * the more specific pattern, and a tool's own key overrides a wildcard's, so
 * a carried `"src/**": "ask"` would otherwise carve `src/` out of an
 * `apply_patch: {"*": "deny"}` or an all-tools `*` deny and leave the tool
 * looser than without the carry. Read before the carry, so a catch-all the
 * carry itself adds does not undo a source tool's own carve-out.
 */
function raiseToDestinationCatchAll({
  byTool,
  toolKey,
  restrictions,
}: {
  byTool: Map<string, Rules>;
  toolKey: string;
  restrictions: Array<[string, PermissionAction]>;
}): Array<[string, PermissionAction]> {
  const destinationCatchAll = effectiveCatchAllAction({ byTool, toolKey });
  if (destinationCatchAll === undefined) return restrictions;
  const own = byTool.get(toolKey) ?? {};
  return restrictions.map(([pattern, action]) =>
    !isCatchAllPattern(pattern) &&
    !Object.hasOwn(own, pattern) &&
    isStricterAction({ action: destinationCatchAll, existing: action })
      ? [pattern, destinationCatchAll]
      : [pattern, action],
  );
}

/**
 * Every `ask` / `deny` rule of `write` and `edit`, the ones carried to the
 * other file tools, with the stricter action on a pattern both restrict.
 * Generate carries exactly these, and import recognizes a carried
 * `notebook_edit` rule by them, so both read the rules through this one
 * function (`rulesOf` gives the rules of `write` and of `edit`).
 *
 * In a carried tool the rules of both share one key, where DeepCode applies
 * the most specific matching pattern, so a narrower rule of one source tool
 * would carve its inputs out of the other's catch-all (`write: {"*":
 * "deny"}` with `edit: {"src/*": "ask"}` would let a patch to `src/a.ts`
 * only ask). A pattern is therefore raised to the other source tool's
 * catch-all `ask` / `deny` when that is stricter, unless the other tool
 * states the same pattern itself; a carve-out of a tool's own catch-all
 * (`write: {"*": "deny", "src/*": "ask"}`) is kept.
 */
function fileEditRestrictions(rulesOf: (tool: string) => Rules | undefined): Rules {
  const restrictions: Rules = {};
  for (const tool of FILE_EDIT_SOURCE_TOOLS) {
    const others = FILE_EDIT_SOURCE_TOOLS.filter((other) => other !== tool).map(
      (other) => rulesOf(other) ?? {},
    );
    for (const [pattern, action] of Object.entries(rulesOf(tool) ?? {})) {
      if (action === "allow") continue;
      let carried: PermissionAction = action;
      for (const otherRules of others) {
        if (Object.hasOwn(otherRules, pattern)) continue;
        const otherCatchAll = catchAllAction(otherRules);
        if (
          otherCatchAll !== undefined &&
          isStricterAction({ action: otherCatchAll, existing: carried })
        ) {
          carried = otherCatchAll;
        }
      }
      mergeStricter({ target: restrictions, rules: { [pattern]: carried } });
    }
  }
  return restrictions;
}

/**
 * Merge `restrictions` into tool key `toolKey` (the stricter action on a
 * shared pattern), recording in `overridden` each rule the key already had
 * that a carried restriction made stricter, so it is not changed silently.
 */
function carryRestrictions({
  byTool,
  toolKey,
  restrictions,
  overridden,
}: {
  byTool: Map<string, Rules>;
  toolKey: string;
  restrictions: Array<[string, PermissionAction]>;
  overridden: string[];
}): void {
  const target = byTool.get(toolKey) ?? {};
  const own: Rules = { ...target };
  for (const [pattern, action] of restrictions) {
    mergeStricter({ target, rules: { [pattern]: action } });
  }
  for (const [pattern, action] of Object.entries(own)) {
    if (target[pattern] !== action) {
      overridden.push(`${describeRule(toolKey, pattern)} (${action})`);
    }
  }
  byTool.set(toolKey, target);
}

/**
 * Warn about the `allow` rules `write` / `edit` carve out of their own
 * catch-all `ask` / `deny`: the catch-all is carried to `notebook_edit` and
 * `apply_patch`, but an `allow` never is, since that would loosen those
 * tools, so their calls the exception names still follow the catch-all.
 * Called before the carry. Not reported for a tool: an exception that tool's
 * own rules already state, and one whose pattern also has a carried `ask` /
 * `deny` (from the other of `write` / `edit`), which the tool gets on that
 * pattern whatever its own rule says, so an allow of its own would not
 * exempt it.
 */
function warnOnAllowExclusionsNotCarried({
  byTool,
  restrictions,
  logger,
}: {
  byTool: Map<string, Rules>;
  restrictions: Array<[string, PermissionAction]>;
  logger?: Logger;
}): void {
  const restricted = new Set(restrictions.map(([pattern]) => pattern));
  const dropped = FILE_EDIT_SOURCE_TOOLS.flatMap((source) => {
    const rules = byTool.get(source) ?? {};
    const catchAll = Object.hasOwn(rules, CATCH_ALL_PATTERN) ? rules[CATCH_ALL_PATTERN] : undefined;
    if (catchAll === undefined || catchAll === "allow") return [];
    return Object.entries(rules)
      .filter(
        ([pattern, action]) =>
          action === "allow" && pattern !== CATCH_ALL_PATTERN && !restricted.has(pattern),
      )
      .flatMap(([pattern]) => {
        const tools = FILE_EDIT_CARRY_TOOLS.filter(({ tool }) => {
          const own = byTool.get(tool) ?? {};
          return !(Object.hasOwn(own, pattern) && own[pattern] === "allow");
        });
        return tools.length === 0 ? [] : [{ rule: describeRule(source, pattern), tools }];
      });
  });
  if (dropped.length === 0) return;
  const tools = FILE_EDIT_CARRY_TOOLS.filter(({ tool }) =>
    dropped.some((entry) => entry.tools.some((missing) => missing.tool === tool)),
  );
  warnWithFallback(
    logger,
    `${TOOL_LABEL}'s ${tools.map(({ tool }) => tool).join(" and ")} tool(s) get the write/edit catch-all ask or deny, but not the allow rule(s) ${dropped.map(({ rule, tools: missing }) => `${rule} (for ${missing.map(({ tool }) => tool).join(", ")})`).join(", ")} carved out of it, since carrying an allow would loosen those tools, so their calls there still follow the catch-all. To exempt them too, add an allow rule with the same pattern for each tool named: ${tools.map(({ tool, exemptWith }) => `${exemptWith} for ${tool}`).join(" and/or ")}.`,
  );
}

/**
 * Carry a `bash` catch-all `ask` / `deny` over to DeepCode's `code` tool. A
 * `code` program runs in a subprocess and can start commands and open files
 * itself (only its calls of DeepCode tools go through the rules), so
 * DeepCode's security guide says a `bash` rule does not cover `code` and that
 * `code` must be denied as well where commands must not run.
 *
 * - `code` has no command line or path argument, so DeepCode matches its
 *   rules against `code=<program>`, where only a catch-all is meaningful: a
 *   `bash` pattern made only of `*` is carried as `code`'s `*`, while
 *   command-specific `bash` restrictions are not carried, and the ones
 *   stricter than what `code` ends up with are named in a warning.
 * - Only a restriction is carried, never an `allow`, so `code` is never
 *   looser than without the carry. A `code` catch-all of its own that the
 *   carry makes stricter is warned about, and so is a narrower `code` rule
 *   looser than the carried catch-all: every call is `code=<program>`, so a
 *   pattern such as `code=*` matches it and, being more specific, wins.
 * - `spawn_agent` can start an external agent, which runs commands of its
 *   own too, but it also starts DeepCode's own sub-agents and is what the
 *   canonical `agent` category controls (for every target), so no `bash`
 *   rule is carried there. A warning suggests a DeepCode-only
 *   `spawn_agent` rule when `spawn_agent` is looser than the `bash`
 *   catch-all.
 *
 * @see https://github.com/HKUDS/DeepCode/blob/v2.5.0/docs/guide/security.md#access-presets
 * @see https://github.com/HKUDS/DeepCode/blob/v2.5.0/core/harness/code_mode/tool.py
 */
function coverCodeTool({ byTool, logger }: { byTool: Map<string, Rules>; logger?: Logger }): void {
  const bashRules = byTool.get(SHELL_TOOL) ?? {};
  const restrictions = Object.entries(bashRules).filter(([, action]) => action !== "allow");
  if (restrictions.length === 0) return;

  const bashCatchAll = catchAllAction(bashRules);
  const carriesCatchAll = bashCatchAll !== undefined && bashCatchAll !== "allow";
  if (carriesCatchAll) {
    const ownLooser = Object.entries(byTool.get(CODE_TOOL) ?? {}).filter(
      ([pattern, action]) =>
        !isCatchAllPattern(pattern) && isStricterAction({ action: bashCatchAll, existing: action }),
    );
    const overridden: string[] = [];
    carryRestrictions({
      byTool,
      toolKey: CODE_TOOL,
      restrictions: [[CATCH_ALL_PATTERN, bashCatchAll]],
      overridden,
    });
    if (overridden.length > 0) {
      warnWithFallback(
        logger,
        `${TOOL_LABEL}'s ${CODE_TOOL} tool also gets the bash catch-all ask or deny, since a ${CODE_TOOL} program can run commands itself, and the stricter action wins on a shared pattern, so the looser rule(s) ${overridden.join(", ")} were written with the bash action instead.`,
      );
    }
    if (ownLooser.length > 0) {
      warnWithFallback(
        logger,
        `${TOOL_LABEL} matches every ${CODE_TOOL} call as code=<program> and applies the most specific matching pattern, so the ${CODE_TOOL} rule(s) ${ownLooser.map(([pattern, action]) => `${describeRule(CODE_TOOL, pattern)} (${action})`).join(", ")} still override the bash catch-all ${bashCatchAll} carried over to ${CODE_TOOL} and can let a ${CODE_TOOL} program run commands; remove them where commands must not run.`,
      );
    }
  }

  const codeCatchAll = effectiveCatchAllAction({ byTool, toolKey: CODE_TOOL });
  const notCarried = restrictions.filter(
    ([pattern, action]) =>
      !isCatchAllPattern(pattern) && isStricterAction({ action, existing: codeCatchAll }),
  );
  if (notCarried.length > 0) {
    const example = strictestAction(notCarried.map(([, action]) => action));
    warnWithFallback(
      logger,
      `${TOOL_LABEL} matches ${CODE_TOOL} rules against the program it runs rather than a command line, so only a bash catch-all ask or deny is carried over to ${CODE_TOOL}, and the bash rule(s) for ${notCarried.map(([pattern]) => quoteValueForWarning(pattern)).join(", ")} do not restrict commands a ${CODE_TOOL} program starts itself; add a "${DEEPCODE_OVERRIDE_KEY}.permission.${CODE_TOOL}" ask or deny rule (for example {"*": "${example}"}) where those commands must not run.`,
    );
  }

  if (!carriesCatchAll) return;
  const spawnAgentAction = effectiveCatchAllAction({ byTool, toolKey: SPAWN_AGENT_TOOL });
  if (isStricterAction({ action: bashCatchAll, existing: spawnAgentAction })) {
    warnWithFallback(
      logger,
      `A bash rule does not cover an external agent started with ${TOOL_LABEL}'s ${SPAWN_AGENT_TOOL} tool, which runs commands of its own, and the bash catch-all ${bashCatchAll} is not carried over to ${SPAWN_AGENT_TOOL}, since it also starts ${TOOL_LABEL}'s own sub-agents; add a "${DEEPCODE_OVERRIDE_KEY}.permission.${SPAWN_AGENT_TOOL}" ${bashCatchAll} rule where commands must not run through another agent.`,
    );
  }
}

/** Whether a pattern is made only of `*`, which matches every input as `*` does. */
function isCatchAllPattern(pattern: string): boolean {
  return /^\*+$/.test(pattern);
}

/** The strictest of `actions` (at least one). */
function strictestAction(actions: PermissionAction[]): PermissionAction {
  return actions.reduce((stricter, action) =>
    isStricterAction({ action, existing: stricter }) ? action : stricter,
  );
}

/**
 * The strictest action of a rule map's catch-all patterns (`*`, `**`, ...),
 * if it has one. Equally specific rules are written with the strictest last,
 * so that is the one DeepCode applies.
 */
function catchAllAction(rules: Rules | undefined): PermissionAction | undefined {
  const actions = Object.entries(rules ?? {})
    .filter(([pattern]) => isCatchAllPattern(pattern))
    .map(([, action]) => action);
  return actions.length === 0 ? undefined : strictestAction(actions);
}

/**
 * The catch-all action a tool is left with: the strictest catch-all of its
 * own key and of every wildcard key that covers it (the all-tools `*`
 * included). A covering wildcard's catch-all applies where the tool's key has
 * none, and generate restates it over a looser catch-all of the tool.
 */
function effectiveCatchAllAction({
  byTool,
  toolKey,
}: {
  byTool: Map<string, Rules>;
  toolKey: string;
}): PermissionAction | undefined {
  const actions = [...byTool.entries()]
    .filter(([key]) => key === toolKey || toolKeyCovers({ broad: key, narrow: toolKey }))
    .map(([, rules]) => catchAllAction(rules))
    .filter((action) => action !== undefined);
  return actions.length === 0 ? undefined : strictestAction(actions);
}

/** Group the canonical categories by the DeepCode tool key they map to. */
function groupByDeepcodeTool({
  permission,
}: {
  permission: Record<string, Rules>;
}): Map<string, Rules> {
  const byTool = new Map<string, Rules>();
  for (const [category, rules] of Object.entries(permission)) {
    if (isPrototypePollutionKey(category) || !isRecord(rules)) continue;
    const toolKey = CATEGORY_TO_DEEPCODE_TOOL[category] ?? category;
    const target = byTool.get(toolKey) ?? {};
    mergeStricter({ target, rules });
    byTool.set(toolKey, target);
  }
  return byTool;
}

/**
 * Restate a broader wildcard key's `ask` / `deny` patterns in a later tool
 * key it covers, whose rules DeepCode matches after them: a same-pattern rule
 * takes the stricter action, and any other non-catch-all restriction is added
 * when it overlaps a looser rule of the key. The wildcard's catch-all is the
 * default a tool's own rules override, so it is restated only over the same
 * pattern.
 */
function restateBroaderRestrictions({
  rules,
  restrictions,
  mayBeCommand,
}: {
  rules: KeyRule[];
  restrictions: Array<[string, PermissionAction]>;
  mayBeCommand: boolean;
}): KeyRule[] {
  const result = [...rules];
  for (const [pattern, action] of restrictions) {
    const index = result.findIndex((rule) => rule.pattern === pattern);
    const existing = index === -1 ? undefined : result[index];
    if (existing) {
      const merged = { ...existing, mayBeCommand: existing.mayBeCommand || mayBeCommand };
      result[index] = isStricterAction({ action, existing: existing.action })
        ? { ...merged, action, restated: true }
        : merged;
      continue;
    }
    if (pattern === CATCH_ALL_PATTERN) continue;
    const overlapsLooser = result.some(
      (rule) =>
        isStricterAction({ action, existing: rule.action }) &&
        patternsOverlap({
          left: pattern,
          right: rule.pattern,
          comparesCommands: mayBeCommand || rule.mayBeCommand,
        }),
    );
    if (overlapsLooser) {
      result.push({ pattern, action, restated: true, mayBeCommand });
    }
  }
  return result;
}

/**
 * Parse one DeepCode tool key's spec into rules in the order DeepCode
 * evaluates them (by specificity, ties in file order), or `undefined` for a
 * spec that is neither a string nor a map. Unknown actions are collected in
 * `invalid`.
 */
function parseDeepcodeSpec({
  toolKey,
  spec,
  invalid,
}: {
  toolKey: string;
  spec: unknown;
  invalid: string[];
}): Rules | undefined {
  if (typeof spec !== "string" && !isRecord(spec)) {
    invalid.push(quoteValueForWarning(toolKey));
    return undefined;
  }
  const entries: Array<[string, unknown]> =
    typeof spec === "string" ? [[CATCH_ALL_PATTERN, spec]] : Object.entries(spec);
  const rules: Rules = {};
  const ordered = entries
    .filter(([pattern]) => !isPrototypePollutionKey(pattern))
    .toSorted(([a], [b]) => deepcodePatternSpecificity(a) - deepcodePatternSpecificity(b));
  for (const [pattern, rawAction] of ordered) {
    const action = typeof rawAction === "string" ? rawAction.toLowerCase() : rawAction;
    if (!isPermissionAction(action)) {
      invalid.push(describeRule(toolKey, pattern));
      continue;
    }
    rules[pattern] = action;
  }
  return rules;
}

/**
 * Fold a later key's restriction into an earlier key it covers, as DeepCode
 * lets the later key override it: the earlier key's looser rules that
 * overlap the restriction would lose to it, so an `allow` is dropped and an
 * `ask` under a `deny` becomes `deny` (dropping it could let inputs only it
 * covered fall to a looser rule); then the restriction itself is added,
 * keeping the stricter action on a shared pattern.
 */
function foldLaterRestriction({
  rules,
  pattern,
  action,
  comparesCommands,
}: {
  rules: Rules;
  pattern: string;
  action: PermissionAction;
  comparesCommands: boolean;
}): Rules {
  const result: Rules = {};
  for (const [ownPattern, ownAction] of Object.entries(rules)) {
    if (
      !isStricterAction({ action, existing: ownAction }) ||
      !patternsOverlap({ left: pattern, right: ownPattern, comparesCommands })
    ) {
      result[ownPattern] = ownAction;
      continue;
    }
    if (ownAction === "ask") {
      result[ownPattern] = "deny";
    }
  }
  const existing = Object.hasOwn(result, pattern) ? result[pattern] : undefined;
  if (isStricterAction({ action, existing })) {
    result[pattern] = action;
  }
  return result;
}

/**
 * Whether generate writes wildcard key `laterKey` after wildcard key
 * `earlierKey` (see {@link orderToolKeys}: strictly more specific wildcards
 * come later), so the regenerated file keeps letting `laterKey` override
 * `earlierKey` without folding. Folding would be stricter than necessary
 * there: a later `web*` deny folded into an earlier `w*` would deny `write`
 * too, which DeepCode never does.
 *
 * Only a DeepCode-only `earlierKey` qualifies: one with a canonical category
 * (the all-tools `*`) lands in the shared block every other target reads,
 * while `laterKey` stays in the DeepCode-only block, so skipping the fold
 * there would hand those targets the earlier key's looser rules alone.
 */
function writesAfterOnRegenerate({
  laterKey,
  earlierKey,
}: {
  laterKey: string;
  earlierKey: string;
}): boolean {
  return (
    isToolWildcard(laterKey) &&
    isToolWildcard(earlierKey) &&
    DEEPCODE_TOOL_TO_CATEGORY[earlierKey] === undefined &&
    deepcodePatternSpecificity(laterKey) > deepcodePatternSpecificity(earlierKey)
  );
}

/**
 * Read DeepCode's `security.permissions` back into canonical form without
 * loosening it. A plain string is a catch-all rule, and each key's patterns
 * are listed in the order DeepCode evaluates them, so a reader that applies
 * the last matching canonical rule decides as DeepCode does within a key.
 * Across keys DeepCode lets a later key override an earlier one, so each
 * later wildcard key's `ask` / `deny` rules are folded into the earlier keys
 * it covers (see {@link foldLaterRestriction}), except a more specific
 * wildcard into a broader DeepCode-only one (see
 * {@link writesAfterOnRegenerate}); a later
 * key's `allow` over an earlier restriction is not carried over, which only
 * tightens.
 *
 * Tool names with a canonical category land in the shared `permission`
 * block; any other tool name (`apply_patch`, `code`, `multi_edit`, MCP
 * tools, wildcards) lands in the tool-scoped `deepcode.permission` block, so
 * it is written back for DeepCode only. Actions DeepCode does not know are
 * skipped with a warning. `notebook_edit` rules that only repeat the `write` /
 * `edit` restrictions generate carries to it stay in the shared
 * `notebookedit` category too, with a warning (see
 * {@link fileEditPatternsGenerateCarries}). The `apply_patch` and `code` rules
 * generate carries from `write` / `edit` and `bash` are kept as they stand in
 * the tool-scoped block, with a warning as well (see
 * {@link warnOnCarriedToolScopedRules}): only DeepCode reads it, regenerating merges them with
 * the same carried rules (the stricter action wins), and dropping them would
 * let a later edit of `write` / `edit` / `bash` silently loosen a rule that
 * was written for those tools on purpose.
 */
export function convertFromDeepcodePermissions({
  permissions,
  logger,
}: {
  permissions: Record<string, unknown>;
  logger?: Logger;
}): { shared: Record<string, Rules>; toolScoped: Record<string, Rules> } {
  const invalid: string[] = [];
  const parsed: Array<[string, Rules]> = [];
  for (const [toolKey, spec] of Object.entries(permissions)) {
    if (isPrototypePollutionKey(toolKey)) continue;
    const rules = parseDeepcodeSpec({ toolKey, spec, invalid });
    if (rules !== undefined) parsed.push([toolKey, rules]);
  }
  const widened: string[] = [];
  for (let index = parsed.length - 1; index >= 0; index -= 1) {
    const entry = parsed[index];
    if (!entry) continue;
    const [toolKey] = entry;
    let rules = entry[1];
    // A shared wildcard key (the all-tools `*`) is what every target reads,
    // so a restriction folded into it applies to every tool, not only the
    // ones the later key's name matches.
    const sharedWildcard =
      isToolWildcard(toolKey) && DEEPCODE_TOOL_TO_CATEGORY[toolKey] !== undefined;
    for (const [laterKey, laterRules] of parsed.slice(index + 1)) {
      if (!toolKeyCovers({ broad: laterKey, narrow: toolKey })) continue;
      if (writesAfterOnRegenerate({ laterKey, earlierKey: toolKey })) continue;
      const before = rules;
      for (const [pattern, action] of Object.entries(laterRules)) {
        if (action === "allow") continue;
        rules = foldLaterRestriction({
          rules,
          pattern,
          action,
          comparesCommands: mayCompareCommands(toolKey, laterKey),
        });
      }
      if (sharedWildcard && !rulesEqual(before, rules)) {
        widened.push(`${quoteValueForWarning(laterKey)} into ${quoteValueForWarning(toolKey)}`);
      }
    }
    // Keep the evaluation order after folding, so a stricter, more specific
    // own rule stays after a folded broader one.
    parsed[index] = [
      toolKey,
      Object.fromEntries(
        Object.entries(rules).toSorted(
          ([a], [b]) => deepcodePatternSpecificity(a) - deepcodePatternSpecificity(b),
        ),
      ),
    ];
  }

  const shared: Record<string, Rules> = {};
  const toolScoped: Record<string, Rules> = {};
  for (const [toolKey, rules] of parsed) {
    if (Object.keys(rules).length === 0) continue;
    const category = DEEPCODE_TOOL_TO_CATEGORY[toolKey];
    if (category !== undefined) {
      shared[category] = rules;
    } else {
      toolScoped[toolKey] = rules;
    }
  }
  const carried = fileEditPatternsGenerateCarries({
    rules: shared[NOTEBOOK_EDIT_CATEGORY],
    shared,
  });
  if (carried.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} ${NOTEBOOK_EDIT_TOOL} rule(s) for ${carried.map((pattern) => quoteValueForWarning(pattern)).join(", ")} match the write/edit ask/deny rules that generate also writes for ${NOTEBOOK_EDIT_TOOL}, and were imported into the shared "${NOTEBOOK_EDIT_CATEGORY}" category, which other targets read too. If they came from a rulesync generate rather than being written for notebooks on purpose, remove them from "${NOTEBOOK_EDIT_CATEGORY}": generate keeps writing them for DeepCode from the write/edit rules.`,
    );
  }
  warnOnCarriedToolScopedRules({ shared, toolScoped, logger });
  if (widened.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} permission key(s) ${widened.toReversed().join(", ")}: the later wildcard key's ask/deny rules were folded into the all-tools key, so they now apply to every tool and to every target that reads the shared permission block, not only the tools the wildcard matches. Review the imported "*" rules and move the restriction to the specific tools if that is stricter than intended.`,
    );
  }
  if (invalid.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} permission rule(s) ${invalid.join(", ")} were not imported: the action must be "allow", "ask" or "deny".`,
    );
  }
  return { shared, toolScoped };
}

/**
 * Permissions generator for DeepCode.
 *
 * DeepCode reads per-tool rules from `security.permissions` in
 * `deepcode_config.json`: the project file at the project root and the user
 * file `~/.deepcode/deepcode_config.json`. A `deny` rule applies under every
 * access preset. The file also holds settings rulesync does not own, so only
 * `security.permissions` is replaced; `security.accessPreset`, `sandbox` and
 * every other key are kept, and the file is never deleted.
 *
 * @see https://github.com/HKUDS/DeepCode/blob/v2.5.0/docs/guide/configuration.md#permission-rules
 */
export class DeepcodePermissions extends ToolPermissions {
  constructor(params: AiFileParams) {
    super({
      ...params,
      fileContent: params.fileContent ?? "{}",
    });
  }

  static getSettablePaths({
    global = false,
  }: { global?: boolean } = {}): ToolPermissionsSettablePaths {
    return {
      relativeDirPath: global ? DEEPCODE_DIR : ".",
      relativeFilePath: DEEPCODE_CONFIG_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolPermissionsFromFileParams): Promise<DeepcodePermissions> {
    const paths = DeepcodePermissions.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? "{}";
    return new DeepcodePermissions({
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
    logger,
    global = false,
  }: ToolPermissionsFromRulesyncPermissionsParams): Promise<DeepcodePermissions> {
    const paths = DeepcodePermissions.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    // Read without initializing so generation stays side-effect-free under
    // `--dry-run`/`--check`; the write happens later in `writeAiFiles`.
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const existing = parseSharedConfigFile({
      fileKey: sharedConfigFileKey(paths),
      fileContent: existingContent,
      filePath,
    });

    const permissions = convertToDeepcodePermissions({
      permission: rulesyncPermissions.getJson().permission,
      logger,
    });

    // `security` is owned as a whole key, so its other settings
    // (`accessPreset`, `sandbox`, ...) are carried over before the rules
    // snapshot replaces `permissions`.
    const security: Record<string, unknown> = isRecord(existing[DEEPCODE_SECURITY_KEY])
      ? { ...existing[DEEPCODE_SECURITY_KEY] }
      : {};
    if (Object.keys(permissions).length > 0) {
      security[DEEPCODE_PERMISSIONS_KEY] = permissions;
    } else {
      delete security[DEEPCODE_PERMISSIONS_KEY];
    }

    return new DeepcodePermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey: sharedConfigFileKey(paths),
        feature: "permissions",
        existingContent,
        patch: {
          [DEEPCODE_SECURITY_KEY]: Object.keys(security).length > 0 ? security : undefined,
        },
        filePath,
      }),
      validate: true,
      global,
    });
  }

  /**
   * DeepCode applies the last match among each tool's patterns sorted by
   * specificity, and that sort is stable, so the order of equally specific
   * patterns in `security.permissions` decides between them: a file holding
   * the generated rules in another order is not up to date.
   */
  override getOrderedKeyPaths(): OrderedKeyPaths {
    return [["security", "permissions"]];
  }

  toRulesyncPermissions({ logger }: { logger?: Logger } = {}): RulesyncPermissions {
    let document: Record<string, unknown>;
    try {
      document = parseSharedConfigFile({
        fileKey: sharedConfigFileKey(DeepcodePermissions.getSettablePaths({ global: this.global })),
        fileContent: this.getFileContent(),
        filePath: join(this.getRelativeDirPath(), this.getRelativeFilePath()),
      });
    } catch (error) {
      throw new Error(
        `Failed to parse DeepCode config in ${join(this.getRelativeDirPath(), this.getRelativeFilePath())}: ${formatError(error)}`,
        { cause: error },
      );
    }
    const security = isRecord(document[DEEPCODE_SECURITY_KEY])
      ? document[DEEPCODE_SECURITY_KEY]
      : {};
    const permissions = isRecord(security[DEEPCODE_PERMISSIONS_KEY])
      ? security[DEEPCODE_PERMISSIONS_KEY]
      : {};
    const { shared, toolScoped } = convertFromDeepcodePermissions({ permissions, logger });

    const config: Record<string, unknown> = { permission: shared };
    if (Object.keys(toolScoped).length > 0) {
      config[DEEPCODE_OVERRIDE_KEY] = { permission: toolScoped };
    }
    return this.toRulesyncPermissionsDefault({
      fileContent: JSON.stringify(config, null, 2),
    });
  }
}
