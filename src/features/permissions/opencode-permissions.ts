import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { parse as parseJsonc } from "jsonc-parser";

import { OPENCODE_LAYOUT, type OpencodeLayout } from "../../constants/opencode-paths.js";
import type { AiFileParams } from "../../types/ai-file.js";
import { ValidationResult } from "../../types/ai-file.js";
import type {
  OpencodePermissionsOverride,
  PermissionAction,
  PermissionsConfig,
} from "../../types/permissions.js";
import type { OrderedKeyPaths } from "../../utils/content-equivalence.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { parseJsonc as parseJsoncStrict } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { isRecord, toRecord } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import {
  lowerOpencodeV2Mcp,
  mergeOpencodeConfigValues,
  opencodeV2PermissionKeysSharingAction,
  setOwnEntry,
  toOpencodeV2PermissionAction,
  toOpencodeV2PermissionRules,
  readOpencodeDotDirConfigLayers,
  warnOpencodeDotDirOverrides,
} from "../opencode-config.js";
import {
  findOpencodeMcpToolKeyOwner,
  opencodeMcpToolPermissionKey,
  sanitizeOpencodeMcpNamePart,
} from "../shared/opencode-family-mcp-tool-keys.js";
import {
  applySharedConfigPatch,
  PERMISSION_MAP_ORDERED_KEYS,
  sharedConfigFileKey,
} from "../shared/shared-config-gateway.js";
import {
  allToolsCatchAllRestriction,
  raiseEachToAtLeast,
  raiseIfOverriddenByAllTools,
  raiseToAtLeast,
} from "./all-tools-key-order.js";
import {
  orderIntegerLikeRestrictionsLast,
  orderLastMatchPermission,
} from "./last-match-restate.js";
import {
  collapseActionOnlyPermission,
  OPENCODE_FAMILY_ACTION_ONLY_PERMISSION_KEYS,
} from "./opencode-family-action-only.js";
import { readSubagentRules, type SubagentKeys } from "./opencode-subagent-keys.js";
import {
  opencodeV2RestatedPatterns,
  fromOpencodeUrlGlobs,
  withOpencodeUrlRules,
} from "./opencode-webfetch-url-globs.js";
import {
  collectWildcardServerRules,
  createIsWildcardServerCopy,
  isWildcardServerCategory,
  type NamedKey,
  warnAboutBuiltinKeys,
  type WildcardServerRules,
  withWildcardServerDefaults,
} from "./opencode-wildcard-server-mcp.js";
import { type PermissionCategoryScope, RulesyncPermissions } from "./rulesync-permissions.js";
import {
  ALL_TOOLS_PERMISSION_CATEGORY,
  CATCH_ALL_PATTERN,
  honorAllToolsOnBash,
  MCP_CATEGORY_PREFIX,
} from "./shell-command-categories.js";
import { isStricterAction, sortRulesByActionPriority } from "./single-action-collapse.js";
import {
  ToolPermissions,
  type ToolPermissionsFromFileParams,
  type ToolPermissionsFromRulesyncPermissionsParams,
  type ToolPermissionsSettablePaths,
} from "./tool-permissions.js";

const OpencodePermissionSchema = v.union([
  v.picklist(["allow", "ask", "deny"]),
  v.record(v.string(), v.picklist(["allow", "ask", "deny"])),
]);
type OpencodePermission = v.InferOutput<typeof OpencodePermissionSchema>;

/**
 * OpenCode V2 matches `webfetch` / `websearch` against the URL / query, so
 * their pattern maps are kept as V2 rules; only an empty map still collapses
 * (to `deny`, rather than emitting no rule and falling through to OpenCode's
 * default allow). The other action-only keys match `*` only, so they collapse
 * to a single action in V2 as in V1.
 */
const OPENCODE_V2_PATTERN_ACTION_KEYS = new Set(["webfetch", "websearch"]);

/** The keys OpenCode V2 still collapses to a single action. */
const OPENCODE_V2_ACTION_ONLY_PERMISSION_KEYS: ReadonlySet<string> = new Set(
  [...OPENCODE_FAMILY_ACTION_ONLY_PERMISSION_KEYS].filter(
    (key) => !OPENCODE_V2_PATTERN_ACTION_KEYS.has(key),
  ),
);

function collapsesInOpencodeV2({
  category,
  value,
}: {
  category: string;
  value: OpencodePermission;
}): boolean {
  if (typeof value === "string" || !OPENCODE_FAMILY_ACTION_ONLY_PERMISSION_KEYS.has(category)) {
    return false;
  }
  return !OPENCODE_V2_PATTERN_ACTION_KEYS.has(category) || Object.keys(value).length === 0;
}

/**
 * Canonical rulesync permission categories that carry a cross-tool meaning (see
 * the "Supported tool categories" list in `docs/reference/file-formats.md`).
 * On import, any OpenCode category outside this set — plus MCP tool names — is
 * treated as OpenCode-only and routed into the `opencode` override block so a
 * subsequent `rulesync generate` does not leak it into other tools' configs.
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
]);

/**
 * The canonical category of subagent launches. OpenCode has no `agent` key:
 * they are gated by the `task` key (see the documented key list at
 * https://opencode.ai/docs/permissions/; a fork may name it otherwise, see
 * `OpencodePermissions.subagentKeys`). Written verbatim, a canonical `agent:
 * deny` would be silently ignored by OpenCode. Unknown names pass through
 * unchanged.
 */
const AGENT_CATEGORY = "agent";

/**
 * Canonical categories folded into another OpenCode key on generate only.
 * OpenCode has no `write` key: its write tool asks for the `edit` permission
 * ("`edit` — file modifications including edit, write, patch"), so a canonical
 * `write` rule is merged into `edit`. The fold is one-way, so an imported
 * `edit` stays the canonical `edit` rather than splitting into two categories.
 *
 * @see https://opencode.ai/docs/permissions/
 */
const CANONICAL_TO_OPENCODE_FOLDED_PERMISSION_KEYS: Record<string, string> = {
  write: "edit",
};

/**
 * Canonical categories OpenCode has no tool for at all. Writing them into
 * `opencode.json` would leave a rule OpenCode validates and never consults, so
 * they are skipped with a warning instead.
 */
const OPENCODE_UNSUPPORTED_PERMISSION_CATEGORIES = new Set(["notebookedit"]);

/**
 * OpenCode permission keys (V1) and actions (V2) that are not MCP tools, so a
 * server whose name is a prefix of one (`external` vs. `external_directory`,
 * `opencode` vs. `opencode_read_mcp_resource`) does not claim it on import.
 */
const OPENCODE_BUILTIN_PERMISSION_KEYS: ReadonlySet<string> = new Set([
  "*",
  "read",
  "edit",
  "write",
  "patch",
  "apply_patch",
  "glob",
  "grep",
  "list",
  "bash",
  "shell",
  "task",
  "subagent",
  "external_directory",
  "todowrite",
  "question",
  "webfetch",
  "websearch",
  "lsp",
  "doom_loop",
  "skill",
  "opencode_list_mcp_resources",
  "opencode_read_mcp_resource",
]);

/**
 * The OpenCode permission key of a canonical `mcp__<server>__<tool>` category
 * (see {@link opencodeMcpToolPermissionKey}), or `<server>_*` for a
 * whole-server `mcp__<server>` category. Returns `undefined` for a category
 * that is not an MCP tool name or whose server part is itself a wildcard,
 * which has no OpenCode key that matches only MCP tools.
 */
function toOpencodeMcpPermissionKey(category: string): string | undefined {
  if (!category.startsWith(MCP_CATEGORY_PREFIX)) {
    return undefined;
  }
  const remainder = category.slice(MCP_CATEGORY_PREFIX.length);
  const separator = remainder.indexOf("__");
  const server = separator === -1 ? remainder : remainder.slice(0, separator);
  const tool = separator === -1 ? "" : remainder.slice(separator + 2);
  if (server === "" || /[*?]/.test(server)) {
    return undefined;
  }
  return opencodeMcpToolPermissionKey(server, tool === "" ? "*" : tool);
}

/**
 * The canonical `mcp__<server>__<tool>` category an OpenCode permission key
 * names, for a key that starts with the sanitized name of one of
 * `serverNames` followed by `_` (see {@link findOpencodeMcpToolKeyOwner}).
 * `<server>_*` becomes the whole-server `mcp__<server>`. Servers whose
 * sanitized names collide cannot be told apart, so they claim no key.
 */
function fromOpencodeMcpPermissionKey(
  key: string,
  serverNames: readonly string[],
): string | undefined {
  const sanitizedCounts = new Map<string, number>();
  for (const name of serverNames) {
    const sanitized = sanitizeOpencodeMcpNamePart(name);
    sanitizedCounts.set(sanitized, (sanitizedCounts.get(sanitized) ?? 0) + 1);
  }
  const owner = findOpencodeMcpToolKeyOwner({
    key,
    serverNames: serverNames.filter(
      (name) => sanitizedCounts.get(sanitizeOpencodeMcpNamePart(name)) === 1,
    ),
    builtinKeys: OPENCODE_BUILTIN_PERMISSION_KEYS,
  });
  if (owner === undefined) {
    return undefined;
  }
  return owner.toolName === "*"
    ? `${MCP_CATEGORY_PREFIX}${owner.serverName}`
    : `${MCP_CATEGORY_PREFIX}${owner.serverName}__${owner.toolName}`;
}

/** The MCP server names an OpenCode config declares (V1 flat map or V2 `mcp.servers`). */
function getOpencodeMcpServerNames(mcp: unknown): string[] {
  const lowered = lowerOpencodeV2Mcp(mcp);
  return isRecord(lowered) ? Object.keys(lowered) : [];
}

function toOpencodePermissionKey(canonical: string): string {
  return (
    lookupOwn({ record: CANONICAL_TO_OPENCODE_FOLDED_PERMISSION_KEYS, key: canonical }) ?? canonical
  );
}

/**
 * Merge two canonical pattern maps that land on the same OpenCode key.
 *
 * OpenCode evaluates a key's patterns in order and the last match wins, so
 * interleaving two maps could let one map's later `allow` shadow the other's
 * `deny`. Identical maps are kept as-is; otherwise each pattern keeps the
 * stricter action and the entries are ordered allow → ask → deny, which makes
 * the result at least as strict as either input for every path (it may be
 * stricter, never looser). The intersection of two ordered glob rule lists is
 * not expressible in general, so the merge fails closed: an `allow` carve-out
 * under a broader `ask`/`deny` pattern no longer takes effect.
 */
function mergePatternRules(
  base: Record<string, PermissionAction>,
  incoming: Record<string, PermissionAction>,
): Record<string, PermissionAction> {
  if (isDeepStrictEqual(Object.entries(base), Object.entries(incoming))) {
    return base;
  }
  const merged: Record<string, PermissionAction> = { ...base };
  for (const [pattern, action] of Object.entries(incoming)) {
    const existing = Object.hasOwn(merged, pattern) ? merged[pattern] : undefined;
    if (isStricterAction({ action, existing })) {
      merged[pattern] = action;
    }
  }
  return sortRulesByActionPriority(merged);
}

function isSharedPermissionCategory(category: string): boolean {
  // `"*"` is OpenCode's all-tools key and carries a cross-tool meaning in the
  // canonical rulesync model (the string form `"permission": "allow"` normalizes
  // to the same `{ "*": { "*": action } }` shape), so it must stay in the shared
  // block rather than being routed into the OpenCode-only override.
  return (
    category === "*" ||
    CANONICAL_PERMISSION_CATEGORIES.has(category) ||
    category.startsWith(MCP_CATEGORY_PREFIX)
  );
}

/**
 * One entry of OpenCode V2's ordered `permissions` array. The last matching
 * entry wins.
 *
 * @see https://opencode.ai/v2/docs/permissions/
 */
const OpencodeV2PermissionRuleSchema = v.looseObject({
  action: v.string(),
  resource: v.string(),
  effect: v.picklist(["allow", "ask", "deny"]),
});
type OpencodeV2PermissionRule = v.InferOutput<typeof OpencodeV2PermissionRuleSchema>;

/**
 * OpenCode V2 actions mapped back to the V1 permission keys the import path
 * already translates into canonical categories.
 */
const OPENCODE_V2_TO_V1_PERMISSION_KEYS: Record<string, string> = {
  shell: "bash",
  subagent: "task",
};

/**
 * Folds OpenCode V2's ordered `permissions` array back into the V1 per-key
 * map the import path splits into canonical categories (`shell` → `bash`,
 * `subagent` → `task`). A pattern repeated for one action keeps its last
 * effect, as the last matching V2 rule wins. The map cannot interleave the
 * rules of two actions, so each action takes the place of its first rule, and
 * a repeated all-tools catch-all deny or ask raises the rules it overrides of
 * the actions placed after `*`.
 */
function fromOpencodeV2PermissionRules(
  rules: readonly OpencodeV2PermissionRule[],
): Record<string, Record<string, PermissionAction>> {
  const permission: Record<string, Record<string, PermissionAction>> = {};
  for (const { action, resource, effect } of rules) {
    const key = lookupOwn({ record: OPENCODE_V2_TO_V1_PERMISSION_KEYS, key: action }) ?? action;
    if (
      key === ALL_TOOLS_PERMISSION_CATEGORY &&
      resource === CATCH_ALL_PATTERN &&
      effect !== "allow" &&
      Object.hasOwn(permission, key)
    ) {
      const keys = Object.keys(permission);
      for (const overridden of keys.slice(keys.indexOf(key) + 1)) {
        setOwnEntry(permission, overridden, raiseEachToAtLeast(permission[overridden]!, effect));
      }
    }
    const patterns = Object.hasOwn(permission, key) ? permission[key]! : {};
    // Re-insert so the pattern takes the position of its last occurrence.
    // `setOwnEntry` keeps a `__proto__` action or resource an own key.
    delete patterns[resource];
    setOwnEntry(patterns, resource, effect);
    setOwnEntry(permission, key, patterns);
  }
  return permission;
}

/**
 * The V1 rules of `key`, raised to the all-tools catch-all denies and asks
 * OpenCode V2 evaluates after them: that of a `*` key later in the V1 map,
 * and that of the V2 array.
 */
function overriddenV1Rules({
  v1Map,
  key,
  v2AllTools,
}: {
  v1Map: unknown;
  key: string;
  v2AllTools: Record<string, PermissionAction> | undefined;
}): Record<string, unknown> {
  if (!isRecord(v1Map) || !Object.hasOwn(v1Map, key)) return {};
  const parsed = v.safeParse(v.record(v.string(), OpencodePermissionSchema), v1Map);
  let value: unknown = v1Map[key];
  // An invalid map is left for the schema to report.
  if (parsed.success && key !== ALL_TOOLS_PERMISSION_CATEGORY) {
    const v2CatchAll = allToolsCatchAllRestriction(v2AllTools);
    const raised = raiseIfOverriddenByAllTools({ permission: parsed.data, key });
    value = v2CatchAll === undefined ? raised : raiseToAtLeast(raised, v2CatchAll);
  }
  return typeof value === "string" ? { [CATCH_ALL_PATTERN]: value } : toRecord(value);
}

/**
 * OpenCode V2's `permissions` array for a V1-shaped map, with each key's
 * integer-like deny or ask patterns that a looser rule after them overlaps
 * moved to the end of the key's rules as written: the map hoisted them first
 * (JavaScript object order), while the array keeps the order it is given, so
 * the stricter rule wins under last-match-wins as it does canonically.
 */
function toOrderedV2PermissionRules(
  permission: Record<string, OpencodePermission>,
): ReturnType<typeof toOpencodeV2PermissionRules> {
  return Object.entries(permission).flatMap(([key, value]) => {
    if (typeof value === "string") {
      return toOpencodeV2PermissionRules({ [key]: value });
    }
    const action = toOpencodeV2PermissionAction(key);
    return orderIntegerLikeRestrictionsLast({
      entries: Object.entries(value),
      respell: false,
    }).entries.map(([resource, effect]) => ({ action, resource, effect }));
  });
}

/**
 * The keys of the two blocks as OpenCode reads them, without `*` and the
 * wildcard-server ones. A key written before the `*` key yielded to its
 * catch-all `deny` or `ask`, so its rules are raised to it.
 */
function toNamedKeys({
  permission,
  override,
}: {
  permission: PermissionsConfig["permission"];
  override: Record<string, OpencodePermission>;
}): NamedKey[] {
  const isNamed = (category: string): boolean =>
    category !== ALL_TOOLS_PERMISSION_CATEGORY && !isWildcardServerCategory(category);
  const merged = { ...permission, ...override };
  const order = Object.keys(merged);
  const toDecided = (category: string, value: OpencodePermission): OpencodePermission => {
    const catchAll = allToolsCatchAllRestriction(merged[ALL_TOOLS_PERMISSION_CATEGORY]);
    return catchAll !== undefined &&
      order.indexOf(category) < order.indexOf(ALL_TOOLS_PERMISSION_CATEGORY)
      ? raiseToAtLeast(value, catchAll)
      : value;
  };
  const shared = Object.entries(permission)
    .filter(([category]) => isNamed(category))
    .map(([category, value]): NamedKey => {
      const mcpKey = toOpencodeMcpPermissionKey(category);
      const server = category.slice(MCP_CATEGORY_PREFIX.length).split("__")[0]!;
      return {
        key: mcpKey ?? toOpencodePermissionKey(category),
        value: toDecided(category, value),
        serverPrefix: mcpKey === undefined ? undefined : `${sanitizeOpencodeMcpNamePart(server)}_`,
      };
    })
    .filter(({ key }) => !Object.hasOwn(override, key));
  const own = Object.entries(override)
    .filter(([key]) => isNamed(key))
    .map(([key, value]): NamedKey => ({
      key,
      value: toDecided(key, value),
      serverPrefix: undefined,
    }));
  return [...shared, ...own];
}

/**
 * Whether an authored key names a tool exactly, and no MCP tool as far as the
 * config says, so that a key written for a wildcard-server MCP category that
 * happens to match its name does not restrict it.
 */
function isApartFromMcp(key: string, namedKeys: readonly NamedKey[]): boolean {
  return (
    !/[*?]/.test(key) &&
    !namedKeys.some(
      ({ key: named, serverPrefix }) =>
        serverPrefix !== undefined && (named === key || key.startsWith(serverPrefix)),
    )
  );
}

/**
 * The keys the shared `agent` rules are written under. A fork's launch key
 * (MiMo Code's `actor`) is left out where the block states another subagent
 * key (`task`) and not that one: the block's rules used to stand for `agent`
 * as a whole, and the shared ones beside them would say something else about
 * starting a subagent than the author meant for this tool.
 */
function toWrittenSubagentKeys({
  subagentKeys: [launchKey, ...otherKeys],
  override,
  toolTarget,
  logger,
}: {
  subagentKeys: SubagentKeys;
  override: Record<string, OpencodePermission>;
  toolTarget: string;
  logger?: Logger | undefined;
}): readonly string[] {
  const stated = otherKeys.find((key) => Object.hasOwn(override, key));
  if (stated === undefined || Object.hasOwn(override, launchKey)) return [launchKey, ...otherKeys];
  logger?.warn(
    `The ${toolTarget}.permission.${stated} rules replace the shared "agent" rules, which were therefore not written under "${launchKey}" either. "${launchKey}" is what ${toolTarget} asks for when it starts a subagent, and "${stated}" does not cover it: set ${toolTarget}.permission.${launchKey} to say which subagents may start.`,
  );
  return otherKeys;
}

/**
 * Translates the shared canonical permission block into OpenCode's native
 * permission keys (`agent` → `task`, `write` → `edit`), so each rule is
 * written under the key OpenCode actually reads. A folded `write` is merged
 * with any canonical `edit` rules rather than replacing them.
 */
function toOpencodeSharedPermission({
  permission,
  override,
  subagentKeys,
  toolTarget,
  logger,
}: {
  permission: PermissionsConfig["permission"];
  /** `<target>.permission`, whose `*` key `bash` honors too; see `honorAllToolsOnBash`. */
  override: Record<string, OpencodePermission>;
  /** The keys a canonical `agent` rule is written under; see `OpencodePermissions.subagentKeys`. */
  subagentKeys: SubagentKeys;
  toolTarget: string;
  logger?: Logger;
}): {
  sharedPermission: Record<string, Record<string, PermissionAction>>;
  /** The rules for the wildcard-server MCP categories; see `withWildcardServerDefaults`. */
  wildcardRules: WildcardServerRules;
  /** The keys the config names other than for those categories. */
  namedKeys: readonly NamedKey[];
} {
  const allToolsOverride = lookupOwn({ record: override, key: ALL_TOOLS_PERMISSION_CATEGORY });
  const allTools = allToolsOverride ?? permission[ALL_TOOLS_PERMISSION_CATEGORY];
  const sharedPermission: Record<string, Record<string, PermissionAction>> = {};
  for (const [category, value] of Object.entries(
    honorAllToolsOnBash(permission, { allToolsOverride }),
  )) {
    if (OPENCODE_UNSUPPORTED_PERMISSION_CATEGORIES.has(category)) {
      logger?.warn(
        `OpenCode has no permission key for the "${category}" category; its rules were skipped.`,
      );
      continue;
    }
    const keys =
      category === AGENT_CATEGORY
        ? toWrittenSubagentKeys({ subagentKeys, override, toolTarget, logger })
        : [toOpencodeMcpPermissionKey(category) ?? toOpencodePermissionKey(category)];
    for (const key of keys) {
      const existing = Object.hasOwn(sharedPermission, key) ? sharedPermission[key] : undefined;
      if (existing) {
        const merged = mergePatternRules(existing, value);
        if (merged !== existing) {
          logger?.warn(
            `Several canonical categories map to OpenCode's "${key}" key, so their rules were merged; patterns were reordered allow, ask, deny so no rule set is loosened, which disables an allow carve-out under a broader ask or deny pattern. Set ${toolTarget}.permission.${key} to control the exact order.`,
          );
        }
        // OpenCode flattens every key's rules in object order and the last
        // match wins across keys too (a `*` key also matches `edit`), so the
        // merged map takes the native category's own position, never the
        // folded one's: placing it earlier could let a later key override it.
        if (category === key) {
          delete sharedPermission[key];
        }
        sharedPermission[key] = merged;
      } else {
        sharedPermission[key] = value;
      }
    }
  }
  const namedKeys = toNamedKeys({ permission, override });
  const wildcardRules = collectWildcardServerRules({
    permission,
    override,
    allTools,
    namedKeys,
    toolTarget,
    logger,
  });
  // A key that names a tool is a rule like any other wildcard key's, so it is
  // ordered with them.
  for (const [key, rules] of Object.entries(wildcardRules.tools)) {
    const existing = Object.hasOwn(sharedPermission, key) ? sharedPermission[key] : undefined;
    sharedPermission[key] = existing ? mergePatternRules(existing, rules) : rules;
  }
  return { sharedPermission, wildcardRules, namedKeys };
}

const OpencodePermissionsConfigSchema = v.looseObject({
  // OpenCode accepts either a per-tool object OR a bare top-level string that
  // applies uniformly to every tool (e.g. `"permission": "allow"`).
  // See https://opencode.ai/docs/permissions/ ("You can also set all
  // permissions at once").
  permission: v.optional(
    v.union([v.picklist(["allow", "ask", "deny"]), v.record(v.string(), OpencodePermissionSchema)]),
  ),
  // OpenCode V2's ordered rule list (read and written for a V2 layout only).
  permissions: v.optional(v.array(OpencodeV2PermissionRuleSchema)),
});

type OpencodePermissionsConfig = v.InferOutput<typeof OpencodePermissionsConfigSchema>;

export class OpencodePermissions extends ToolPermissions {
  /** Directory layout; OpenCode forks (MiMo Code) override it. */
  protected static readonly layout: OpencodeLayout = OPENCODE_LAYOUT;

  /**
   * The native keys a canonical `agent` rule is written under: first the one
   * the tool asks for when it launches a subagent, then any other it also
   * reads. OpenCode forks (MiMo Code) override it.
   */
  protected static readonly subagentKeys: SubagentKeys = ["task"];

  /**
   * The tool's built-in permission keys with a `_` that are no MCP tools, so a
   * key that matches MCP tools by it (`*_*`) reaches them as well. The MCP
   * resource and event tools are left out: they are MCP. OpenCode forks and
   * OpenCode 1.x override it.
   *
   * @see https://github.com/anomalyco/opencode/tree/v2.6.7/packages/core/src/tool/plugin
   */
  protected static readonly underscoredBuiltinKeys: readonly string[] = [
    "external_directory",
    "doom_loop",
    "generate_audio",
    "generate_image",
    "generate_video",
    "artifact_publish",
    ...["create", "delete", "list", "pause", "resume", "update"].map(
      (name) => `automation_${name}`,
    ),
    ...["copy", "forward", "list", "move", "unforward"].map((name) => `machine_${name}`),
    ...["create", "delete", "read", "update"].map((name) => `opencode_artifact_${name}`),
    ...["create", "interrupt", "move", "prompt", "read", "rename", "search"].map(
      (name) => `opencode_session_${name}`,
    ),
    "opencode_worktree_create",
    "opencode_worktree_list",
    "opencode_models",
  ];

  /**
   * The block names a category by the OpenCode key generate writes it under
   * (`task` for `agent`, `<server>_<tool>` for an MCP tool), and its value
   * replaces that key's. In the V2 layout the other keys OpenCode V2 reads as
   * the same action (`subagent` beside `task`, `write` beside `edit`) are
   * written beside it and come back with it.
   */
  static override importedCategoryScope(category: string): PermissionCategoryScope {
    const overrideKey =
      toOpencodeMcpPermissionKey(category) ??
      (category === AGENT_CATEGORY ? this.subagentKeys[0] : category);
    return {
      overrideKey,
      foldedKeys:
        this.layout.configVersion === "v2"
          ? opencodeV2PermissionKeysSharingAction(overrideKey)
          : [],
    };
  }

  /**
   * `agent` goes back to the block key it was read from: a fork's launch key
   * says something else than `task`, so neither may stand for the other.
   */
  override getImportedCategoryScope(category: string): PermissionCategoryScope {
    const ctor = this.constructor as typeof OpencodePermissions;
    const { permission } = this.json;
    if (category === AGENT_CATEGORY && ctor.subagentKeys.length > 1 && isRecord(permission)) {
      const { agentKey } = readSubagentRules(permission, ctor.subagentKeys);
      if (agentKey !== undefined) {
        return { overrideKey: agentKey, foldedKeys: [], isRepeatedInBlock: true };
      }
    }
    return ctor.importedCategoryScope(category);
  }

  /**
   * A subagent key left out as a copy of the one `agent` was read from (see
   * `readSubagentRules`) is only written again with the shared `agent` rules.
   * Where the block holds that key itself, the copy is kept beside it.
   */
  override getOverrideValuesNotRead({
    existingBlock,
  }: {
    existingBlock: Record<string, unknown>;
  }): Record<string, unknown> {
    const { subagentKeys } = this.constructor as typeof OpencodePermissions;
    const { permission } = this.json;
    if (!isRecord(permission) || !isRecord(existingBlock.permission)) return {};
    const { agentKey, isTakenUp } = readSubagentRules(permission, subagentKeys);
    if (agentKey === undefined || !Object.hasOwn(existingBlock.permission, agentKey)) return {};
    const copies = subagentKeys.filter(
      (key) => key !== agentKey && Object.hasOwn(permission, key) && isTakenUp(key),
    );
    return copies.length === 0
      ? {}
      : { permission: Object.fromEntries(copies.map((key) => [key, permission[key]])) };
  }

  private readonly json: OpencodePermissionsConfig;

  constructor(params: AiFileParams) {
    super(params);
    this.json = v.parse(OpencodePermissionsConfigSchema, parseJsonc(this.fileContent || "{}"));
  }

  getJson(): OpencodePermissionsConfig {
    return this.json;
  }

  static getSettablePaths({
    global = false,
  }: { global?: boolean } = {}): ToolPermissionsSettablePaths {
    return {
      relativeDirPath: global ? this.layout.globalDir : this.layout.configDir,
      relativeFilePath: this.layout.jsonFileName,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolPermissionsFromFileParams): Promise<OpencodePermissions> {
    const basePaths = this.getSettablePaths({ global });
    const jsonDir = join(outputRoot, basePaths.relativeDirPath);

    const jsoncPath = join(jsonDir, this.layout.jsoncFileName);
    const jsonPath = join(jsonDir, this.layout.jsonFileName);

    let fileContent = await readFileContentOrNull(jsoncPath);
    let relativeFilePath = this.layout.jsoncFileName;

    if (!fileContent) {
      fileContent = await readFileContentOrNull(jsonPath);
      if (fileContent) {
        relativeFilePath = this.layout.jsonFileName;
      }
    }

    // OpenCode merges `.opencode/opencode.json(c)` over the root config, so
    // their permission rules are imported too.
    const overlays = await readOpencodeDotDirConfigLayers({
      outputRoot,
      global,
      layout: this.layout,
    });
    const parsed = overlays
      .map(({ config }): unknown => config)
      .reduce(mergeOpencodeConfigValues, parseJsonc(fileContent ?? "{}"));
    return new this({
      outputRoot,
      relativeDirPath: basePaths.relativeDirPath,
      relativeFilePath,
      fileContent: JSON.stringify(this.toImportedJson(parsed), null, 2),
      validate,
    });
  }

  /**
   * A config as `fromFile` loads it: for a V2 layout, the `permissions` array
   * folded into the `permission` map (see `mergeV2PermissionRules`).
   */
  private static toImportedJson(parsed: unknown): Record<string, unknown> {
    const record = toRecord(parsed);
    // Read as an own property rather than through the prototype chain:
    // `jsonc-parser` assigns keys with `obj[key] = value`, so a literal
    // `"__proto__": { "permission": ... }` in the config replaces this
    // object's prototype, and `record.permission` would import a permission
    // block that the word "permission" never appears next to in the file.
    const v1Permission = Object.hasOwn(record, "permission") ? (record.permission ?? {}) : {};
    const { permissions: v2Rules, ...rest } = record;
    return {
      ...rest,
      permission: this.mergeV2PermissionRules({ v1Permission, v2Rules }),
    };
  }

  /**
   * A generated config keeps OpenCode V2's `permissions` array, which only
   * `fromFile` folds into the map `toRulesyncPermissions` reads.
   */
  override toImportedRulesyncPermissions(): RulesyncPermissions {
    const ctor = this.constructor as typeof OpencodePermissions;
    return new ctor({
      outputRoot: this.getOutputRoot(),
      relativeDirPath: this.getRelativeDirPath(),
      relativeFilePath: this.getRelativeFilePath(),
      fileContent: JSON.stringify(
        ctor.toImportedJson(parseJsonc(this.getFileContent() || "{}")),
        null,
        2,
      ),
      validate: false,
    }).toRulesyncPermissions();
  }

  /**
   * For a V2 layout, folds the V2 `permissions` array into the V1 map read
   * from the same config. OpenCode V2 applies the V1 map's rules before the
   * array's, so a key the array touches moves after the V1-only keys, with
   * the array's patterns after (and over) its V1 patterns: otherwise a later
   * V1 key could override a V2 rule that OpenCode V2 evaluates after it. The
   * V1 patterns an all-tools catch-all deny or ask overrides (of a `*` key
   * later in the V1 map, or of the array) are raised to it, since they move
   * after it.
   */
  private static mergeV2PermissionRules({
    v1Permission,
    v2Rules,
  }: {
    v1Permission: unknown;
    v2Rules: unknown;
  }): unknown {
    if (this.layout.configVersion !== "v2") {
      return v1Permission;
    }
    const parsedRules = v.safeParse(v.array(OpencodeV2PermissionRuleSchema), v2Rules);
    if (!parsedRules.success || parsedRules.data.length === 0) {
      return v1Permission;
    }
    const fromV2 = fromOpencodeV2PermissionRules(parsedRules.data);
    const merged: Record<string, unknown> = {};
    const v1Map = typeof v1Permission === "string" ? { "*": v1Permission } : v1Permission;
    if (isRecord(v1Map)) {
      for (const [key, value] of Object.entries(v1Map)) {
        setOwnEntry(merged, key, value);
      }
    }
    for (const [key, patterns] of Object.entries(fromV2)) {
      const combined: Record<string, unknown> = {};
      const base = overriddenV1Rules({ v1Map, key, v2AllTools: fromV2["*"] });
      for (const [resource, effect] of [...Object.entries(base), ...Object.entries(patterns)]) {
        delete combined[resource];
        setOwnEntry(combined, resource, effect);
      }
      delete merged[key];
      setOwnEntry(merged, key, combined);
    }
    return merged;
  }

  static async fromRulesyncPermissions({
    outputRoot = process.cwd(),
    rulesyncPermissions,
    logger,
    global = false,
  }: ToolPermissionsFromRulesyncPermissionsParams): Promise<OpencodePermissions> {
    const basePaths = this.getSettablePaths({ global });
    const jsonDir = join(outputRoot, basePaths.relativeDirPath);

    const jsoncPath = join(jsonDir, this.layout.jsoncFileName);
    const jsonPath = join(jsonDir, this.layout.jsonFileName);

    let fileContent = await readFileContentOrNull(jsoncPath);
    let relativeFilePath = this.layout.jsoncFileName;

    if (!fileContent) {
      fileContent = await readFileContentOrNull(jsonPath);
      if (fileContent) {
        relativeFilePath = this.layout.jsonFileName;
      }
    }

    const rulesyncJson = rulesyncPermissions.getJson();
    // Merge the shared canonical block with the OpenCode-only override. The
    // override wins per category, so an OpenCode-specific value (e.g. an
    // `external_directory` deny, or a `webfetch` value tuned only for OpenCode)
    // replaces the shared entry without affecting other tools' outputs. The
    // merge happens before the `*` restrictions are restated, so an override
    // category gets them at its end too.
    const overridePermission = rulesyncJson[this.layout.toolTarget]?.permission ?? {};

    const isV2 = this.layout.configVersion === "v2";
    const native = toOpencodeSharedPermission({
      permission: rulesyncJson.permission ?? {},
      override: overridePermission,
      subagentKeys: this.subagentKeys,
      toolTarget: this.layout.toolTarget,
      logger,
    });
    const { sharedPermission, wildcardRules, namedKeys } = native;
    const { hostOfGlob, ...blocks } = isV2
      ? withOpencodeUrlRules({
          shared: sharedPermission,
          override: overridePermission,
          toolTarget: this.layout.toolTarget,
          logger,
        })
      : { sharedPermission, overridePermission, hostOfGlob: undefined };
    const ordered = orderLastMatchPermission({
      ...blocks,
      toolTarget: this.layout.toolTarget,
      // V2's `permissions` array keeps any order, so integer-like keys are
      // moved there as written instead (see `toOrderedV2PermissionRules`).
      respellIntegerLikeKeys: !isV2,
      actionOnlyKeys: isV2
        ? OPENCODE_V2_ACTION_ONLY_PERMISSION_KEYS
        : OPENCODE_FAMILY_ACTION_ONLY_PERMISSION_KEYS,
      // V2 matches the actions its keys are written as (`bash` as `shell`).
      ...(isV2 && {
        matchedName: toOpencodeV2PermissionAction,
        restatedPatterns: opencodeV2RestatedPatterns(
          lookupOwn({ record: overridePermission, key: ALL_TOOLS_PERMISSION_CATEGORY }) ??
            sharedPermission[ALL_TOOLS_PERMISSION_CATEGORY],
        ),
      }),
      areUnrelated: (left, right) => {
        const keys = [left, right];
        if (keys.includes(ALL_TOOLS_PERMISSION_CATEGORY)) return false;
        return (
          // Written verbatim, it matches no tool.
          keys.some((key) => isWildcardServerCategory(key)) ||
          (keys.some((key) => Object.hasOwn(wildcardRules.tools, key)) &&
            keys.some((key) => isApartFromMcp(key, namedKeys)))
        );
      },
      isWithoutNotice: (key) =>
        isWildcardServerCategory(key) || Object.hasOwn(wildcardRules.tools, key),
      patternLabel: ({ key, pattern }) =>
        (key === "webfetch" ? hostOfGlob?.get(pattern) : undefined) ?? pattern,
      logger,
    });
    const { permission: restated, writtenBuiltins } = withWildcardServerDefaults({
      permission: ordered,
      rules: wildcardRules,
      builtinKeys: this.underscoredBuiltinKeys,
    });
    // OpenCode V2 appends the project's rules to the global ones instead.
    if (!isV2 && !global) {
      warnAboutBuiltinKeys({ writtenBuiltins, toolTarget: this.layout.toolTarget, logger });
    }

    const permission: Record<string, OpencodePermission> = {};
    for (const [category, value] of Object.entries(restated)) {
      permission[category] =
        isV2 && !collapsesInOpencodeV2({ category, value })
          ? value
          : collapseActionOnlyPermission({ toolName: "OpenCode", category, value, logger });
    }

    // OpenCode V2 reads the V1 `permission` map too and applies it before the
    // `permissions` array, so the V2 write retracts the V1 map rather than
    // leaving stale rules in front of the generated ones.
    const patch = isV2
      ? { permissions: toOrderedV2PermissionRules(permission), permission: undefined }
      : { permission };

    warnOpencodeDotDirOverrides({
      // OpenCode V2 appends an overlay's rules (from either spelling) after
      // the root config's, so they take precedence like a V1 overlay's keys.
      generated: isV2 ? { permission, permissions: patch.permissions } : { permission },
      overlays: await readOpencodeDotDirConfigLayers({ outputRoot, global, layout: this.layout }),
      rootFileName: relativeFilePath,
      logger,
    });

    return new this({
      outputRoot,
      relativeDirPath: basePaths.relativeDirPath,
      relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey: sharedConfigFileKey(basePaths),
        feature: "permissions",
        existingContent: fileContent ?? "",
        patch,
        filePath: join(jsonDir, relativeFilePath),
        logger,
      }),
      validate: true,
    });
  }

  /**
   * OpenCode 1.x and MiMo Code apply the last matching `permission` rule, in
   * key order across keys and within each key, so a file holding the
   * generated rules in another order is not up to date. OpenCode 2.x writes
   * the ordered `permissions` array instead, which is compared in order
   * anyway.
   */
  override getOrderedKeyPaths(): OrderedKeyPaths {
    return PERMISSION_MAP_ORDERED_KEYS.map((key) => [key]);
  }

  override getLastMatchKeyOrder(): readonly string[] {
    const permission = this.json.permission ?? {};
    return typeof permission === "string"
      ? [ALL_TOOLS_PERMISSION_CATEGORY]
      : Object.keys(permission);
  }

  toRulesyncPermissions(): RulesyncPermissions {
    const rawPermission = this.json.permission;

    // Top-level uniform string form (`"permission": "allow"`) or an empty config:
    // keep the existing all-tools wildcard behavior, with nothing to route into
    // the OpenCode override.
    if (rawPermission === undefined || typeof rawPermission === "string") {
      const permission = this.normalizePermission(rawPermission);
      return this.toRulesyncPermissionsDefault({
        fileContent: JSON.stringify({ permission }, null, 2),
      });
    }

    // Object form: split categories into the shared canonical block and the
    // OpenCode-only override. Shared categories are normalized into the canonical
    // pattern-to-action shape; OpenCode-only categories keep their original shape
    // (bare action string or pattern map) so the round-trip stays stable.
    const shared: PermissionsConfig["permission"] = {};
    const overrideOnly: NonNullable<OpencodePermissionsOverride["permission"]> = {};
    const mcpServerNames = getOpencodeMcpServerNames(this.json.mcp);
    const { layout, subagentKeys, underscoredBuiltinKeys } =
      this.constructor as typeof OpencodePermissions;
    const isV2 = layout.configVersion === "v2";
    const subagent = readSubagentRules(rawPermission, subagentKeys);
    const isWildcardServerCopy = createIsWildcardServerCopy({
      permission: rawPermission,
      builtinKeys: underscoredBuiltinKeys,
    });
    for (const [category, value] of Object.entries(rawPermission)) {
      // Translate OpenCode's native permission keys back into canonical category
      // names (`task` → `agent`, `<server>_<tool>` of a server the config
      // declares → `mcp__<server>__<tool>`) so they land in the shared block
      // instead of being treated as an OpenCode-only override.
      const canonicalCategory = fromOpencodeMcpPermissionKey(category, mcpServerNames) ?? category;
      if (category === subagent.agentKey && Object.keys(subagent.rules).length > 0) {
        shared[AGENT_CATEGORY] = subagent.rules;
      }
      if (subagent.isTakenUp(category) || isWildcardServerCopy(category)) continue;
      if (isSharedPermissionCategory(canonicalCategory)) {
        const rules = typeof value === "string" ? { [CATCH_ALL_PATTERN]: value } : value;
        const patterns = isV2 && category === "webfetch" ? fromOpencodeUrlGlobs(rules) : rules;
        // Two keys can name one canonical category: a verbatim
        // `mcp__<server>__<tool>` key earlier rulesync versions wrote next to
        // the `<server>_<tool>` key OpenCode reads. Keep the stricter rules.
        shared[canonicalCategory] = Object.hasOwn(shared, canonicalCategory)
          ? mergePatternRules(shared[canonicalCategory]!, patterns)
          : patterns;
      } else {
        overrideOnly[category] = raiseIfOverriddenByAllTools({
          permission: rawPermission,
          key: category,
        });
      }
    }
    // Beside another subagent key of the block, generate writes the launch key
    // only where the block states it too (see `toWrittenSubagentKeys`).
    const { agentKey } = subagent;
    if (
      agentKey === subagentKeys[0] &&
      subagentKeys.slice(1).some((key) => Object.hasOwn(overrideOnly, key))
    ) {
      overrideOnly[agentKey] = raiseIfOverriddenByAllTools({
        permission: rawPermission,
        key: agentKey,
      });
    }

    const json: PermissionsConfig =
      Object.keys(overrideOnly).length > 0
        ? {
            permission: shared,
            [(this.constructor as typeof OpencodePermissions).layout.toolTarget]: {
              permission: overrideOnly,
            },
          }
        : { permission: shared };

    return this.toRulesyncPermissionsDefault({
      fileContent: JSON.stringify(json, null, 2),
    });
  }

  validate(): ValidationResult {
    try {
      // Strict JSONC rather than JSON: the config may carry the user's
      // comments, which the gateway preserves on write-back.
      const json = parseJsoncStrict(this.fileContent || "{}");
      const result = v.safeParse(OpencodePermissionsConfigSchema, json);
      if (!result.success) {
        return { success: false, error: result.error };
      }
      return { success: true, error: null };
    } catch (error) {
      return {
        success: false,
        error: new Error(`Failed to parse OpenCode permissions JSON: ${formatError(error)}`),
      };
    }
  }

  /**
   * Normalize the uniform/undefined forms of OpenCode's `permission` field into
   * the canonical rulesync shape. The object form is handled directly in
   * `toRulesyncPermissions` (it needs to split shared vs OpenCode-only
   * categories), so this only covers the two remaining cases.
   */
  private normalizePermission(
    permission: PermissionAction | undefined,
  ): PermissionsConfig["permission"] {
    if (!permission) {
      return {};
    }

    // Top-level uniform string form (`"permission": "allow"`): OpenCode applies
    // it to every tool. The canonical rulesync model represents "all tools /
    // all inputs" with the wildcard tool key `"*"` and the wildcard glob `"*"`,
    // matching how OpenCode's own object syntax uses `"*"` as the all-tools key.
    return { "*": { "*": permission } };
  }
}
