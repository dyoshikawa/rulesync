import type { PermissionAction, PermissionsConfig } from "../../types/permissions.js";
import type { Logger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { orderBroadKeysFirst } from "./all-tools-key-order.js";
import { restateInKey } from "./last-match-restate.js";
import {
  canRestrictActionOnlyKey,
  collapseActionOnlyPermission,
  opencodeWildcardCovers,
  type OpencodeFamilyPermissionValue as PermissionValue,
} from "./opencode-family-action-only.js";
import { createGlobsOverlap } from "./opencode-overlap-glob.js";
import {
  ALL_TOOLS_PERMISSION_CATEGORY,
  CATCH_ALL_PATTERN,
  MCP_CATEGORY_PREFIX,
} from "./shell-command-categories.js";
import { isStricterAction, sortRulesByActionPriority } from "./single-action-collapse.js";

/*
 * Canonical MCP categories whose server part is a wildcard (`mcp__*`), which
 * OpenCode and its forks cannot name: what is written for them besides, and
 * how it is read back.
 *
 * OpenCode names an MCP tool `<server>_<tool>`, so `*_*` matches every one of
 * them, and also the other tools with a `_` in their name. Two kinds of keys
 * follow from that:
 *
 * - A category that names servers only (`mcp__*`) is a default for them, as
 *   the `*` key is for all tools: its key is written right after `*`, holds
 *   the `*` rules too, and every key the config names comes later and decides
 *   as if it was not there. The built-in tools it would reach are given the
 *   `*` rules back.
 * - A category that names a tool of every server (`mcp__*__delete*`) is a rule
 *   for that tool, and its key (`*_delete*`) an ordinary wildcard key.
 */

type Rules = Record<string, PermissionAction>;

/** `artifact_publish` takes an `allow` as a grant of its own, which `*` never gives. */
const EXPLICIT_ALLOW_KEYS: ReadonlySet<string> = new Set(["artifact_publish"]);

function toRules(value: PermissionValue): Rules {
  return typeof value === "string" ? { [CATCH_ALL_PATTERN]: value } : value;
}

/** Whether two values hold the same rules, whatever their order. */
function haveSameRules(left: PermissionValue, right: PermissionValue): boolean {
  const [a, b] = [toRules(left), toRules(right)];
  const patterns = Object.keys(a);
  return (
    patterns.length === Object.keys(b).length &&
    patterns.every((pattern) => a[pattern] === lookupOwn({ record: b, key: pattern }))
  );
}

/** The key for a wildcard-server category, and whether it names tools; `undefined` for another. */
function toWildcardServerKey(category: string): { key: string; namesTool: boolean } | undefined {
  if (!category.startsWith(MCP_CATEGORY_PREFIX)) return undefined;
  const [server = "", ...rest] = category.slice(MCP_CATEGORY_PREFIX.length).split("__");
  if (!/[*?]/.test(server)) return undefined;
  const sanitize = (part: string): string => part.replace(/[^a-zA-Z0-9_\-*?]/g, "_");
  const tool = rest.join("__");
  return {
    key: `${sanitize(server)}_${sanitize(tool === "" ? "*" : tool)}`,
    namesTool: !/^\**$/.test(tool),
  };
}

function mergeStricter(target: Rules, rules: Rules): Rules {
  const merged = { ...target };
  for (const [pattern, action] of Object.entries(rules)) {
    const existing = lookupOwn({ record: merged, key: pattern });
    if (isStricterAction({ action, existing })) merged[pattern] = action;
  }
  return sortRulesByActionPriority(merged);
}

/** The rules written for the wildcard-server MCP categories of a config. */
export type WildcardServerRules = {
  /** By key, the ones that are defaults like the `*` key, broad keys first. */
  defaults: Record<string, Rules>;
  /** By key, the ones that name a tool. */
  tools: Record<string, Rules>;
};

/**
 * The rules for the wildcard-server MCP categories in `permission`. Only their
 * restrictions are written, since the keys match other tools as well: an
 * `ask` is a `deny` under an all-tools catch-all `deny`, and it (or a default
 * at all) is only written beside such a catch-all, since without one the tools
 * the keys reach have defaults of OpenCode's own, which cannot be given back.
 * A default that only says what the `*` key does is left out.
 */
function toWildcardServerRules({
  permission,
  allTools,
}: {
  permission: Record<string, PermissionValue>;
  /** The `*` key written: the override one, else the shared one. */
  allTools: PermissionValue | undefined;
}): WildcardServerRules {
  const globsOverlap = createGlobsOverlap();
  const star = allTools === undefined ? {} : toRules(allTools);
  const hasCatchAll = Object.hasOwn(star, CATCH_ALL_PATTERN);
  const deniesAll = star[CATCH_ALL_PATTERN] === "deny";
  const restrictions: Record<string, Rules> = {};
  const tools: Record<string, Rules> = {};
  for (const [category, value] of Object.entries(permission)) {
    const native = toWildcardServerKey(category);
    if (native === undefined) continue;
    const rules = Object.fromEntries(
      Object.entries(toRules(value))
        .filter(([, action]) => action === "deny" || (action === "ask" && hasCatchAll))
        .map(([pattern, action]) => [pattern, deniesAll ? ("deny" as const) : action]),
    );
    if (Object.keys(rules).length === 0 || (!native.namesTool && !hasCatchAll)) continue;
    const target = native.namesTool ? tools : restrictions;
    target[native.key] = mergeStricter(target[native.key] ?? {}, rules);
  }
  const defaults: Record<string, Rules> = {};
  for (const key of orderBroadKeysFirst(Object.keys(restrictions)).orderedKeys) {
    const applying = Object.entries(restrictions)
      .filter(([other]) => globsOverlap(other, key))
      .reduce<Rules>((merged, [, rules]) => mergeStricter(merged, rules), {});
    const rules = restateInKey({
      rules: star,
      restrictions: Object.entries(applying),
      globsOverlap,
    });
    if (!haveSameRules(rules, star)) defaults[key] = rules;
  }
  return { defaults, tools };
}

/**
 * {@link toWildcardServerRules} for a config, without the keys it states
 * itself in `<target>.permission` (and, for a default, in the shared block),
 * whose own rules say what OpenCode gets there. Every category is reported,
 * since it matches nothing itself.
 */
export function collectWildcardServerRules({
  permission,
  override,
  allTools,
  logger,
}: {
  permission: PermissionsConfig["permission"];
  override: Record<string, PermissionValue>;
  allTools: PermissionValue | undefined;
  logger?: Logger | undefined;
}): WildcardServerRules {
  const all = toWildcardServerRules({ permission, allTools });
  const written = {
    defaults: Object.fromEntries(
      Object.entries(all.defaults).filter(
        ([key]) => !Object.hasOwn(override, key) && !Object.hasOwn(permission, key),
      ),
    ),
    tools: Object.fromEntries(
      Object.entries(all.tools).filter(([key]) => !Object.hasOwn(override, key)),
    ),
  };
  for (const [category, rules] of Object.entries(permission)) {
    const native = toWildcardServerKey(category);
    if (native === undefined) continue;
    const hasCatchAll =
      allTools !== undefined && Object.hasOwn(toRules(allTools), CATCH_ALL_PATTERN);
    const restricts = Object.values(rules).some((action) => action !== "allow");
    let effect = "";
    if (native.namesTool && Object.hasOwn(written.tools, native.key)) {
      effect = ` Its deny and ask rules were also written under "${native.key}", which matches every tool with such a name, MCP or not.`;
    } else if (!native.namesTool && Object.hasOwn(written.defaults, native.key)) {
      effect = ` Its deny and ask rules were also written under "${native.key}" as a default for the MCP servers the config does not name; it also matches custom tools with a "_" in their name.`;
    } else if (!hasCatchAll && restricts) {
      effect = ` Give the all-tools "*" key a "*" rule to have its deny and ask rules written as a default for MCP tools, or name the servers.`;
    }
    logger?.warn(
      `OpenCode names MCP tools "<server>_<tool>" and has no permission key for the "${category}" category; it was written verbatim and matches no OpenCode tool.${effect}`,
    );
  }
  return written;
}

/** What the `*` key gives a built-in tool, as the tool writes the key's value. */
function toBuiltinRules(key: string, star: Rules): PermissionValue {
  const rules = Object.fromEntries(
    Object.entries(star)
      .filter(
        ([pattern]) => pattern === CATCH_ALL_PATTERN || canRestrictActionOnlyKey({ key, pattern }),
      )
      .map(([pattern, action]) => [
        pattern,
        action === "allow" && EXPLICIT_ALLOW_KEYS.has(key) ? ("ask" as const) : action,
      ]),
  );
  return collapseActionOnlyPermission({ toolName: "OpenCode", category: key, value: rules });
}

/**
 * The ordered permission map with the wildcard-server defaults right after its
 * `*` key, and the built-in keys the synthesized ones would reach, unless the
 * map has them, with the `*` rules: right after the defaults, or after the keys
 * that name a tool where one of those matches it and no other key of the config
 * does.
 */
export function withWildcardServerDefaults({
  permission,
  rules: { defaults, tools },
  builtinKeys,
}: {
  permission: Record<string, PermissionValue>;
  rules: WildcardServerRules;
  /** The tool's built-in keys with a `_` that are no MCP tools. */
  builtinKeys: readonly string[];
}): Record<string, PermissionValue> {
  const star = lookupOwn({ record: permission, key: ALL_TOOLS_PERMISSION_CATEGORY });
  if (star === undefined || !Object.hasOwn(toRules(star), CATCH_ALL_PATTERN)) return permission;
  const covers = (broad: string, narrow: string): boolean =>
    opencodeWildcardCovers({ broad, narrow, ignoreCase: true });
  const matching = (record: Record<string, unknown>, builtin: string): boolean =>
    Object.keys(record).some(
      (key) => key !== ALL_TOOLS_PERMISSION_CATEGORY && covers(key, builtin),
    );
  const { [ALL_TOOLS_PERMISSION_CATEGORY]: _star, ...rest } = permission;
  const authored = Object.fromEntries(
    Object.entries(rest).filter(([key]) => !Object.hasOwn(tools, key)),
  );
  const first: Record<string, PermissionValue> = {};
  const last: Record<string, PermissionValue> = {};
  for (const key of builtinKeys) {
    if (Object.hasOwn(permission, key)) continue;
    const isToolKey = matching(tools, key) && !matching(authored, key);
    if (!isToolKey && !matching(defaults, key)) continue;
    (isToolKey ? last : first)[key] = toBuiltinRules(key, toRules(star));
  }
  return { [ALL_TOOLS_PERMISSION_CATEGORY]: star, ...defaults, ...first, ...rest, ...last };
}

/**
 * Which keys of an imported map generate writes for the wildcard-server MCP
 * categories beside them, so that the categories alone give them again.
 */
export function createIsWildcardServerCopy({
  permission,
  builtinKeys,
}: {
  permission: Record<string, PermissionValue>;
  builtinKeys: readonly string[];
}): (key: string) => boolean {
  const star = lookupOwn({ record: permission, key: ALL_TOOLS_PERMISSION_CATEGORY });
  const rules = toWildcardServerRules({ permission, allTools: star });
  const withDefaults =
    star === undefined
      ? {}
      : withWildcardServerDefaults({
          permission: { [ALL_TOOLS_PERMISSION_CATEGORY]: star },
          rules,
          builtinKeys,
        });
  return (key) => {
    const value = permission[key]!;
    if (Object.hasOwn(rules.tools, key)) {
      const given = rules.tools[key]!;
      return Object.entries(toRules(value)).every(([pattern, action]) => {
        const existing = lookupOwn({ record: given, key: pattern });
        return existing !== undefined && !isStricterAction({ action, existing });
      });
    }
    const generated = lookupOwn({ record: withDefaults, key });
    return (
      key !== ALL_TOOLS_PERMISSION_CATEGORY &&
      generated !== undefined &&
      haveSameRules(value, generated)
    );
  };
}
