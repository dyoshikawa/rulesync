import type { PermissionAction, PermissionsConfig } from "../../types/permissions.js";
import type { Logger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { allToolsCatchAllRestriction } from "./all-tools-key-order.js";
import {
  opencodeWildcardCovers,
  type OpencodeFamilyPermissionValue as PermissionValue,
} from "./opencode-family-action-only.js";
import {
  ALL_TOOLS_PERMISSION_CATEGORY,
  CATCH_ALL_PATTERN,
  MCP_CATEGORY_PREFIX,
} from "./shell-command-categories.js";
import { isStricterAction, sortRulesByActionPriority } from "./single-action-collapse.js";

/*
 * Canonical MCP categories whose server part is a wildcard (`mcp__*`), which
 * OpenCode and its forks cannot name: what is written for them instead, and
 * how it is read back.
 */

/** Keys with a `_` that name no MCP tool, whatever wildcard matches them. */
export const OPENCODE_UNDERSCORED_BUILTIN_KEYS: ReadonlySet<string> = new Set([
  "external_directory",
  "doom_loop",
]);

/**
 * The rules OpenCode gets for a canonical MCP category whose server part is a
 * wildcard (`mcp__*`, `mcp__*__delete*`), under the key that matches its tools
 * by the `_` joining the server and tool names (`*_*`, `*_delete*`), or
 * `undefined` when none apply. OpenCode has no key for MCP tools alone, so the
 * key also matches its other tools with a `_` in their name. It therefore only
 * takes the category's restrictions, never an `allow`: an `ask` becomes a
 * `deny` under an all-tools catch-all `deny`, and is left out when the config
 * states no all-tools catch-all, where it could loosen a default of OpenCode's.
 */
function toWildcardServerMcpRules({
  category,
  rules,
  allTools,
}: {
  category: string;
  rules: Record<string, PermissionAction>;
  /** The `*` key written: the override one, else the shared one. */
  allTools: PermissionValue | undefined;
}): { key: string; rules: Record<string, PermissionAction> } | undefined {
  const [server = "", ...tool] = category.slice(MCP_CATEGORY_PREFIX.length).split("__");
  if (!/[*?]/.test(server)) return undefined;
  const deniesAll = allToolsCatchAllRestriction(allTools) === "deny";
  const hasCatchAll =
    typeof allTools === "string" ||
    (allTools !== undefined && Object.hasOwn(allTools, CATCH_ALL_PATTERN));
  const written = Object.entries(rules).flatMap(([pattern, action]) => {
    if (action === "allow" || (action === "ask" && !hasCatchAll)) return [];
    return [[pattern, deniesAll ? "deny" : action] as const];
  });
  if (written.length === 0) return undefined;
  const sanitize = (part: string): string => part.replace(/[^a-zA-Z0-9_\-*?]/g, "_");
  return {
    key: `${sanitize(server)}_${sanitize(tool.join("__") || "*")}`,
    rules: Object.fromEntries(written),
  };
}

/**
 * Whether the rules of `key` in an imported map are those generate writes for
 * a wildcard-server MCP category beside it, so that the category alone gives
 * them again.
 */
export function isWildcardServerCopy(
  permission: Record<string, PermissionValue>,
  key: string,
): boolean {
  const toRules = (value: PermissionValue): Record<string, PermissionAction> =>
    typeof value === "string" ? { [CATCH_ALL_PATTERN]: value } : value;
  const allTools = lookupOwn({ record: permission, key: ALL_TOOLS_PERMISSION_CATEGORY });
  return Object.entries(permission).some(([category, value]) => {
    if (!category.startsWith(MCP_CATEGORY_PREFIX)) return false;
    const written = toWildcardServerMcpRules({ category, rules: toRules(value), allTools });
    return (
      written?.key === key &&
      Object.entries(toRules(permission[key]!)).every(([pattern, action]) => {
        const given = lookupOwn({ record: written.rules, key: pattern });
        return given !== undefined && !isStricterAction({ action, existing: given });
      })
    );
  });
}

/** What the key written for a wildcard-server MCP category reaches, for its warning. */
function describeWildcardServerKey(key: string): string {
  const builtins = [...OPENCODE_UNDERSCORED_BUILTIN_KEYS].filter((builtin) =>
    opencodeWildcardCovers({ broad: key, narrow: builtin, ignoreCase: true }),
  );
  const reached =
    builtins.length === 0
      ? ""
      : `, ${builtins.join(" and ")} included unless the config states them`;
  return ` Its deny and ask rules were also written under "${key}", which matches every tool with such a name, MCP or not${reached}.`;
}

/**
 * `permission` with the rules of the wildcard-server MCP keys first, or right
 * after a `*` key that is first, so that every other key still comes later.
 */
export function withWildcardServerMcpRules(
  permission: Record<string, Record<string, PermissionAction>>,
  wildcardRules: Record<string, Record<string, PermissionAction>>,
): Record<string, Record<string, PermissionAction>> {
  const entries = Object.entries(permission);
  const start = entries[0]?.[0] === ALL_TOOLS_PERMISSION_CATEGORY ? 1 : 0;
  return Object.fromEntries([
    ...entries.slice(0, start),
    ...Object.entries(wildcardRules),
    ...entries.slice(start),
  ]);
}

/**
 * The OpenCode-named rules of every wildcard-server MCP category (see
 * {@link toWildcardServerMcpRules}), each reported since the category itself
 * matches nothing. None is written for a key the config states itself, shared
 * or in `<target>.permission`: its own rules say what OpenCode gets there.
 */
export function collectWildcardServerRules({
  permission,
  override,
  allTools,
  hasOwnKey,
  logger,
}: {
  permission: PermissionsConfig["permission"];
  override: Record<string, PermissionValue>;
  allTools: PermissionValue | undefined;
  /** Whether OpenCode has a key for the category's server. */
  hasOwnKey: (category: string) => boolean;
  logger?: Logger | undefined;
}): Record<string, Record<string, PermissionAction>> {
  const result: Record<string, Record<string, PermissionAction>> = {};
  for (const [category, rules] of Object.entries(permission)) {
    if (!category.startsWith(MCP_CATEGORY_PREFIX)) continue;
    if (hasOwnKey(category)) continue;
    const wildcard = toWildcardServerMcpRules({ category, rules, allTools });
    const isWritten =
      wildcard !== undefined &&
      !Object.hasOwn(override, wildcard.key) &&
      !Object.hasOwn(permission, wildcard.key);
    if (isWritten) {
      const merged = { ...result[wildcard.key] };
      for (const [pattern, action] of Object.entries(wildcard.rules)) {
        const existing = lookupOwn({ record: merged, key: pattern });
        if (isStricterAction({ action, existing })) merged[pattern] = action;
      }
      result[wildcard.key] = sortRulesByActionPriority(merged);
    }
    logger?.warn(
      `OpenCode names MCP tools "<server>_<tool>" and has no permission key for the "${category}" category; it was written verbatim and matches no OpenCode tool.${
        isWritten ? describeWildcardServerKey(wildcard.key) : ""
      }`,
    );
  }
  return result;
}
