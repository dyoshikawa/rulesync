import type { PermissionAction, PermissionsConfig } from "../../types/permissions.js";
import type { Logger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { restateInKey } from "./last-match-restate.js";
import {
  OPENCODE_FAMILY_ACTION_ONLY_PERMISSION_KEYS,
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
 * Canonical MCP categories whose server part is a wildcard. OpenCode and its
 * forks name an MCP tool `<server>_<tool>`, like any other tool with a `_` in
 * its name, so they have no key for such a category as it is. It is written
 * verbatim, where it matches nothing but keeps its place on import, and
 * besides:
 *
 * - `mcp__*` is a default for the servers the config does not name, as the `*`
 *   key is for all tools. It is written as `*_*` right after the `*` key, with
 *   the `*` rules in it, so that every key the config names comes later and
 *   decides as if it was not there. The built-in tools with a `_` it would
 *   reach get the `*` rules back.
 * - `mcp__<prefix>*` names servers by the start of their name. It is written as
 *   `<prefix>*_*`, a wildcard key like any other, unless that is known to match
 *   other tools too.
 * - Anything else, such as one tool of every server (`mcp__*__delete*`), would
 *   reach other tools of the same name, and is only reported.
 */

type Rules = Record<string, PermissionAction>;

/** The key that matches every MCP tool, and any other tool with a `_` in its name. */
const ALL_SERVERS_KEY = "*_*";

/** `artifact_publish` takes an `allow` as a grant of its own, which `*` never gives. */
const EXPLICIT_ALLOW_KEYS: ReadonlySet<string> = new Set(["artifact_publish"]);

/** The built-in keys a global configuration is likely to restrict; see `warnAboutBuiltinKeys`. */
const COMMONLY_RESTRICTED_KEYS = ["external_directory", "bash_delete", "doom_loop"] as const;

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

type WildcardServerCategory = {
  kind: "all-servers" | "server-prefix" | "other";
  /** The key that matches the category's tools, among others. */
  key: string;
  /** The category's tool part, `*` for all of a server's tools. */
  tool: string;
};

function sanitizeNamePart(part: string): string {
  return part.replace(/[^a-zA-Z0-9_\-*?]/g, "_");
}

/** What a category with a wildcard server part names; `undefined` for another category. */
function parseWildcardServerCategory(category: string): WildcardServerCategory | undefined {
  if (!category.startsWith(MCP_CATEGORY_PREFIX)) return undefined;
  const [server = "", ...rest] = category.slice(MCP_CATEGORY_PREFIX.length).split("__");
  if (!/[*?]/.test(server)) return undefined;
  const tool = rest.join("__") || "*";
  const key = `${sanitizeNamePart(server)}_${sanitizeNamePart(tool)}`;
  const namesWholeServers = /^\*+$/.test(tool);
  if (namesWholeServers && /^\*+$/.test(server)) return { kind: "all-servers", key, tool };
  return {
    kind: namesWholeServers && /^[^*?]+\*+$/.test(server) ? "server-prefix" : "other",
    key,
    tool,
  };
}

/** Whether a category has a wildcard server part, so that it matches no tool as it is written. */
export function isWildcardServerCategory(category: string): boolean {
  return parseWildcardServerCategory(category) !== undefined;
}

/**
 * The key a category that names servers by a prefix is written under besides,
 * or `undefined` for another category, or where the key would reach further:
 * it matches a built-in tool, or tools of a server `keys` names, as `git_*_*`
 * for `mcp__git_*` matches `git_create_branch` of the server `git`.
 */
export function toServerPrefixKey({
  category,
  keys,
  builtinKeys,
}: {
  category: string;
  /** The categories and native keys of the config. */
  keys: readonly string[];
  builtinKeys: readonly string[];
}): string | undefined {
  const parsed = parseWildcardServerCategory(category);
  if (parsed?.kind !== "server-prefix") return undefined;
  const { key } = parsed;
  const isAnotherServer = (named: string): boolean => {
    const server = /^mcp__([^*?]+?)(?:__\*)?$/.exec(named)?.[1] ?? /^([^*?]+)_\*$/.exec(named)?.[1];
    return server !== undefined && key.startsWith(`${sanitizeNamePart(server)}_`);
  };
  return keys.some(isAnotherServer) ||
    builtinKeys.some((builtin) =>
      opencodeWildcardCovers({ broad: key, narrow: builtin, ignoreCase: true }),
    )
    ? undefined
    : key;
}

/**
 * The rules of the `*_*` key for a map as it is written: the `*` rules with the
 * `deny` and `ask` rules of the all-servers categories restated in them.
 * `undefined` when they say no more than the `*` key, or when that has no
 * catch-all: the built-in tools the key reaches then have defaults of
 * OpenCode's own, which differ per agent and cannot be given back.
 */
function toAllServersRules(permission: Record<string, PermissionValue>): Rules | undefined {
  const star = toRules(lookupOwn({ record: permission, key: ALL_TOOLS_PERMISSION_CATEGORY }) ?? {});
  if (!Object.hasOwn(star, CATCH_ALL_PATTERN)) return undefined;
  const restrictions: Rules = {};
  for (const [category, value] of Object.entries(permission)) {
    if (parseWildcardServerCategory(category)?.kind !== "all-servers") continue;
    for (const [pattern, action] of Object.entries(toRules(value))) {
      const existing = lookupOwn({ record: restrictions, key: pattern });
      if (action !== "allow" && isStricterAction({ action, existing })) {
        restrictions[pattern] = action;
      }
    }
  }
  const rules = restateInKey({
    rules: star,
    restrictions: Object.entries(sortRulesByActionPriority(restrictions)),
    globsOverlap: createGlobsOverlap(),
  });
  return haveSameRules(rules, star) ? undefined : rules;
}

/** Reports every category of the config with a wildcard server that is not enforced as written. */
export function warnAboutWildcardServerCategories({
  permission,
  override,
  allTools = {},
  added,
  builtinKeys,
  toolTarget,
  logger,
}: {
  permission: PermissionsConfig["permission"];
  override: Record<string, PermissionValue>;
  /** The `*` key as written. */
  allTools: PermissionValue | undefined;
  /** The keys `withAllServersRules` added. */
  added: Record<string, PermissionValue>;
  builtinKeys: readonly string[];
  toolTarget: string;
  logger?: Logger | undefined;
}): void {
  const keys = Object.keys({ ...permission, ...override });
  const hasAllToolsCatchAll = Object.hasOwn(toRules(allTools), CATCH_ALL_PATTERN);
  const isAllServersKeyWritten = Object.hasOwn(added, ALL_SERVERS_KEY);
  const describeEffect = (
    { kind, key, tool }: WildcardServerCategory,
    value: PermissionValue,
  ): string => {
    if (keys.includes(key))
      return ` Its rules are not enforced: the "${key}" key the config states decides there.`;
    if (kind !== "all-servers") {
      const byServer = tool === "*" ? "mcp__<server>" : `mcp__<server>__${tool}`;
      const applying = isAllServersKeyWritten
        ? ` The "${ALL_SERVERS_KEY}" default applies there.`
        : "";
      return ` Its rules are not enforced.${applying} Write them per server ("${byServer}"), or set ${toolTarget}.permission["${key}"], which matches every tool with such a name, MCP or not.`;
    }
    if (isAllServersKeyWritten) {
      return ` Its deny and ask rules were also written under "${ALL_SERVERS_KEY}" as a default for the MCP servers the config does not name; it also matches custom tools with a "_" in their name.`;
    }
    return !hasAllToolsCatchAll &&
      Object.values(toRules(value)).some((action) => action !== "allow")
      ? ` To have its deny and ask rules written as a default for MCP tools, give ${toolTarget}.permission["*"] a "*" rule with the action the other tools should have, or name the servers.`
      : "";
  };
  for (const [category, value] of Object.entries(permission)) {
    const parsed = parseWildcardServerCategory(category);
    if (parsed === undefined) continue;
    const isWritten =
      !keys.includes(parsed.key) &&
      toServerPrefixKey({ category, keys, builtinKeys }) !== undefined;
    if (isWritten) continue;
    logger?.warn(
      `OpenCode names MCP tools "<server>_<tool>" and has no permission key for the "${category}" category; it was written verbatim and matches no OpenCode tool.${describeEffect(parsed, value)}`,
    );
  }
}

/**
 * What the `*` key gives a built-in tool. A key that takes a single action
 * (`doom_loop`) gets that of the catch-all only: collapsing the `*` key's
 * path, command and host patterns into it would deny it for a `*.env` its
 * tool names never match. The others get the `*` rules as they are, which
 * decide the same under the tool's own key.
 */
function toBuiltinRules(key: string, star: Rules): PermissionValue {
  const catchAll = star[CATCH_ALL_PATTERN]!;
  if (OPENCODE_FAMILY_ACTION_ONLY_PERMISSION_KEYS.has(key)) return catchAll;
  return EXPLICIT_ALLOW_KEYS.has(key)
    ? Object.fromEntries(
        Object.entries(star).map(([pattern, action]) => [
          pattern,
          action === "allow" ? ("ask" as const) : action,
        ]),
      )
    : star;
}

/**
 * The ordered permission map with the rules for all MCP servers right after its
 * `*` key, followed by the built-in keys they would reach, unless the map has
 * them, with the `*` rules. The map itself where there are none to write, or
 * where it states the `*_*` key, whose rules then say what those servers get.
 */
export function withAllServersRules({
  permission,
  builtinKeys,
}: {
  permission: Record<string, PermissionValue>;
  /** The tool's built-in keys with a `_` that are no MCP tools. */
  builtinKeys: readonly string[];
}): {
  permission: Record<string, PermissionValue>;
  /** The keys added, `*_*` first; none when nothing was. */
  added: Record<string, PermissionValue>;
} {
  const { [ALL_TOOLS_PERMISSION_CATEGORY]: star, ...rest } = permission;
  const rules = Object.hasOwn(permission, ALL_SERVERS_KEY)
    ? undefined
    : toAllServersRules(permission);
  if (rules === undefined || star === undefined) return { permission, added: {} };
  const builtins = builtinKeys
    .filter((key) => !Object.hasOwn(permission, key))
    .map((key): [string, PermissionValue] => [key, toBuiltinRules(key, toRules(star))]);
  const added = { [ALL_SERVERS_KEY]: rules, ...Object.fromEntries(builtins) };
  return { permission: { [ALL_TOOLS_PERMISSION_CATEGORY]: star, ...added, ...rest }, added };
}

/**
 * Warns that built-in keys written with the `*` rules replace the same keys of
 * the global configuration, for a tool that merges the project file over it key
 * by key: a `deny` there would be gone without a word. Only the keys a global
 * configuration is likely to restrict are named.
 */
export function warnAboutBuiltinKeys({
  added,
  toolTarget,
  logger,
}: {
  /** The keys `withAllServersRules` added. */
  added: Record<string, PermissionValue>;
  toolTarget: string;
  logger?: Logger | undefined;
}): void {
  const loosening = COMMONLY_RESTRICTED_KEYS.filter((key) => {
    const value = lookupOwn({ record: added, key });
    return value !== undefined && Object.values(toRules(value)).some((action) => action !== "deny");
  });
  if (loosening.length === 0) return;
  logger?.warn(
    `The all-tools "*" rules were also written under ${loosening.join(", ")}, which the "${ALL_SERVERS_KEY}" default for MCP tools matches too. ${toolTarget} merges this project file over its global configuration key by key, so they replace those keys there. If the global configuration restricts one of them, state that rule under ${toolTarget}.permission as well.`,
  );
}

/**
 * Which keys of an imported map generate writes for the wildcard-server MCP
 * categories beside them, so that the categories alone give them again. The
 * built-in keys are such copies only beside the `*_*` rules generate writes.
 */
export function createIsWildcardServerCopy({
  permission,
  builtinKeys,
}: {
  permission: Record<string, PermissionValue>;
  builtinKeys: readonly string[];
}): (key: string) => boolean {
  const copies: Record<string, PermissionValue> = {};
  const keys = Object.keys(permission);
  for (const [category, value] of Object.entries(permission)) {
    const key = toServerPrefixKey({ category, keys, builtinKeys });
    if (key !== undefined) copies[key] = value;
  }
  const { [ALL_TOOLS_PERMISSION_CATEGORY]: star, [ALL_SERVERS_KEY]: stated } = permission;
  const rules = toAllServersRules(permission);
  if (star !== undefined && stated !== undefined && rules && haveSameRules(stated, rules)) {
    copies[ALL_SERVERS_KEY] = rules;
    for (const key of builtinKeys) copies[key] = toBuiltinRules(key, toRules(star));
  }
  return (key) => {
    const copy = lookupOwn({ record: copies, key });
    return copy !== undefined && haveSameRules(permission[key]!, copy);
  };
}
