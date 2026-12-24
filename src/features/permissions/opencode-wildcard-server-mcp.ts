import type { PermissionAction, PermissionsConfig } from "../../types/permissions.js";
import type { Logger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { orderBroadKeysFirst } from "./all-tools-key-order.js";
import { restateInKey } from "./last-match-restate.js";
import {
  OPENCODE_FAMILY_ACTION_ONLY_PERMISSION_KEYS,
  opencodeWildcardCovers,
  type OpencodeFamilyPermissionValue as PermissionValue,
} from "./opencode-family-action-only.js";
import { createGlobsOverlap } from "./opencode-overlap-glob.js";
import { restrictsMore } from "./partial-overlap-order.js";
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
 *   `*` rules back, and so are the tools a `mcp__*__list*` allow names.
 * - A category that names a tool of every server (`mcp__*__delete*`) is a rule
 *   for that tool, and its key (`*_delete*`) an ordinary wildcard key. Under an
 *   all-tools catch-all `deny` an `ask` there would loosen it for custom tools
 *   too, so it is written for the servers the config names (`github_delete*`).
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

/** The key for a wildcard-server category, and the tools it names, if any; `undefined` for another. */
function toWildcardServerKey(
  category: string,
): { key: string; tool: string; namesTool: boolean } | undefined {
  if (!category.startsWith(MCP_CATEGORY_PREFIX)) return undefined;
  const [server = "", ...rest] = category.slice(MCP_CATEGORY_PREFIX.length).split("__");
  if (!/[*?]/.test(server)) return undefined;
  const sanitize = (part: string): string => part.replace(/[^a-zA-Z0-9_\-*?]/g, "_");
  const tool = sanitize(rest.join("__")) || "*";
  return { key: `${sanitize(server)}_${tool}`, tool, namesTool: !/^\*+$/.test(tool) };
}

function mapActions(rules: Rules, action: PermissionAction): Rules {
  return Object.fromEntries(Object.keys(rules).map((pattern) => [pattern, action]));
}

function mergeStricter(target: Rules, rules: Rules): Rules {
  const merged = { ...target };
  for (const [pattern, action] of Object.entries(rules)) {
    const existing = lookupOwn({ record: merged, key: pattern });
    if (isStricterAction({ action, existing })) merged[pattern] = action;
  }
  return sortRulesByActionPriority(merged);
}

/** Whether a category is a wildcard-server MCP one, which matches no tool as it is written. */
export function isWildcardServerCategory(category: string): boolean {
  return toWildcardServerKey(category) !== undefined;
}

/** A key the config names, as OpenCode reads it. */
export type NamedKey = {
  key: string;
  value: PermissionValue;
  /** The `<server>_` its tools start with, for a category that names an MCP server. */
  serverPrefix: string | undefined;
};

/** A key such as `github_*`, which is how the tool's own block names an MCP server. */
const SERVER_KEY = /^[^*?]+_(?=\*$)/;

/**
 * The keys an `ask` of a wildcard-server category that names `tool` is written
 * under beside an all-tools catch-all `deny`: one for each server with a
 * looser rule that reaches it, since the `deny` covers the others already.
 * `undefined` when a looser key names no server, so that no such key is enough.
 */
function toServerAskKeys({
  key,
  tool,
  asks,
  namedKeys,
}: {
  key: string;
  tool: string;
  asks: Rules;
  namedKeys: readonly NamedKey[];
}): string[] | undefined {
  const globsOverlap = createGlobsOverlap();
  const looser = namedKeys.filter(
    (named) =>
      globsOverlap(named.key, key) &&
      restrictsMore({ value: asks, other: named.value, globsOverlap }),
  );
  const keys = new Set<string>();
  for (const named of looser) {
    const prefix = named.serverPrefix ?? SERVER_KEY.exec(named.key)?.[0];
    if (prefix === undefined) {
      if (/[*?]/.test(named.key)) return undefined;
      continue;
    }
    const serverKey = `${prefix}${tool}`;
    if (globsOverlap(named.key, serverKey)) keys.add(serverKey);
  }
  return [...keys];
}

/** The rules written for the wildcard-server MCP categories of a config. */
export type WildcardServerRules = {
  /** By key, the ones that are defaults like the `*` key, broad keys first. */
  defaults: Record<string, Rules>;
  /** By key, the ones that name a tool. */
  tools: Record<string, Rules>;
  /** The categories whose `ask` rules are written as `deny`. */
  askAsDeny: readonly string[];
};

/**
 * The rules for the wildcard-server MCP categories in `permission`. Only their
 * restrictions are written, since the keys match other tools as well, and an
 * `ask` (or a default at all) only beside an all-tools catch-all, since without
 * one the tools the keys reach have defaults of OpenCode's own, which cannot be
 * given back. Under a catch-all `deny` an `ask` that names a tool is written by
 * server (see {@link toServerAskKeys}), or as a `deny` where that is not
 * enough. A default that only says what the `*` key does is left out.
 */
function toWildcardServerRules({
  permission,
  allTools,
  namedKeys,
}: {
  permission: Record<string, PermissionValue>;
  /** The `*` key written: the override one, else the shared one. */
  allTools: PermissionValue | undefined;
  namedKeys: readonly NamedKey[];
}): WildcardServerRules {
  const globsOverlap = createGlobsOverlap();
  const star = allTools === undefined ? {} : toRules(allTools);
  const hasCatchAll = Object.hasOwn(star, CATCH_ALL_PATTERN);
  const deniesAll = star[CATCH_ALL_PATTERN] === "deny";
  const restrictions: Record<string, Rules> = {};
  const tools: Record<string, Rules> = {};
  const askAsDeny: string[] = [];
  for (const [category, value] of Object.entries(permission)) {
    const native = toWildcardServerKey(category);
    if (native === undefined) continue;
    const entries = Object.entries(toRules(value));
    const denies = Object.fromEntries(entries.filter(([, action]) => action === "deny"));
    const asks = Object.fromEntries(
      entries.filter(([, action]) => action === "ask" && hasCatchAll),
    );
    const add = (target: Record<string, Rules>, key: string, rules: Rules): void => {
      if (Object.keys(rules).length > 0) target[key] = mergeStricter(target[key] ?? {}, rules);
    };
    if (!native.namesTool) {
      if (hasCatchAll) add(restrictions, native.key, { ...asks, ...denies });
      continue;
    }
    add(tools, native.key, denies);
    if (!deniesAll) {
      add(tools, native.key, asks);
      continue;
    }
    const serverKeys = toServerAskKeys({ ...native, asks, namedKeys });
    if (serverKeys === undefined) {
      add(tools, native.key, mapActions(asks, "deny"));
      askAsDeny.push(category);
    }
    for (const key of serverKeys ?? []) add(tools, key, asks);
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
  // An allow that names a tool is no part of the servers' default: it gets the
  // `*` rules back, which is all an allow can give tools of any such name.
  if (Object.keys(defaults).length > 0) {
    for (const [category, value] of Object.entries(permission)) {
      const native = toWildcardServerKey(category);
      const isAllowed = native?.namesTool && toRules(value)[CATCH_ALL_PATTERN] === "allow";
      if (isAllowed && !Object.hasOwn(tools, native.key)) defaults[native.key] = star;
    }
  }
  return { defaults, tools, askAsDeny };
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
  namedKeys,
  toolTarget,
  logger,
}: {
  permission: PermissionsConfig["permission"];
  override: Record<string, PermissionValue>;
  allTools: PermissionValue | undefined;
  namedKeys: readonly NamedKey[];
  toolTarget: string;
  logger?: Logger | undefined;
}): WildcardServerRules {
  const all = toWildcardServerRules({ permission, allTools, namedKeys });
  const written = {
    ...all,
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
    const effect = describeWrittenRules({ category, rules, allTools, written, toolTarget });
    if (effect === undefined) continue;
    logger?.warn(
      `OpenCode names MCP tools "<server>_<tool>" and has no permission key for the "${category}" category; it was written verbatim and matches no OpenCode tool.${effect}`,
    );
  }
  return written;
}

/** What was written for a wildcard-server category, for its warning; `undefined` for another. */
function describeWrittenRules({
  category,
  rules,
  allTools,
  written,
  toolTarget,
}: {
  category: string;
  rules: Rules;
  allTools: PermissionValue | undefined;
  written: WildcardServerRules;
  toolTarget: string;
}): string | undefined {
  const native = toWildcardServerKey(category);
  if (native === undefined) return undefined;
  const star = allTools === undefined ? {} : toRules(allTools);
  const actions = new Set(Object.values(rules));
  if (!native.namesTool) {
    if (Object.hasOwn(written.defaults, native.key)) {
      return ` Its deny and ask rules were also written under "${native.key}" as a default for the MCP servers the config does not name; it also matches custom tools with a "_" in their name.`;
    }
    return !Object.hasOwn(star, CATCH_ALL_PATTERN) && (actions.has("ask") || actions.has("deny"))
      ? ` To have its deny and ask rules written as a default for MCP tools, give ${toolTarget}.permission["*"] a "*" rule with the action the other tools should have, or name the servers.`
      : "";
  }
  const effects: string[] = [];
  if (Object.hasOwn(written.defaults, native.key)) {
    effects.push(
      ` The all-tools "*" rules were written under "${native.key}", so that the default for MCP tools does not apply there.`,
    );
  }
  if (Object.hasOwn(written.tools, native.key)) {
    const asDeny = written.askAsDeny.includes(category)
      ? `, its ask rules as "deny" since an "ask" there would loosen the all-tools "deny" for every tool with such a name`
      : "";
    effects.push(
      ` Its restrictions were also written under "${native.key}"${asDeny}. That matches every tool with such a name, MCP or not; set ${toolTarget}.permission["${native.key}"] to decide otherwise.`,
    );
  }
  if (
    star[CATCH_ALL_PATTERN] === "deny" &&
    actions.has("ask") &&
    !written.askAsDeny.includes(category)
  ) {
    const serverKeys = Object.keys(written.tools).filter(
      (key) => key !== native.key && key.endsWith(`_${native.tool}`),
    );
    effects.push(
      serverKeys.length === 0
        ? ` The all-tools "deny" covers its ask rules, so OpenCode denies these tools; name the servers it should ask for.`
        : ` Its ask rules were also written under ${serverKeys.map((key) => `"${key}"`).join(", ")}, for the servers the config allows; the all-tools "deny" covers the others.`,
    );
  }
  return effects.join("");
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
}): { permission: Record<string, PermissionValue>; writtenBuiltins: string[] } {
  const star = lookupOwn({ record: permission, key: ALL_TOOLS_PERMISSION_CATEGORY });
  if (star === undefined || !Object.hasOwn(toRules(star), CATCH_ALL_PATTERN)) {
    return { permission, writtenBuiltins: [] };
  }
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
  return {
    permission: {
      [ALL_TOOLS_PERMISSION_CATEGORY]: star,
      ...defaults,
      ...first,
      ...rest,
      ...last,
    },
    writtenBuiltins: [...Object.keys(first), ...Object.keys(last)],
  };
}

/**
 * Warns that the built-in keys written with the `*` rules replace the same
 * keys of the global configuration, for a tool that merges the project file
 * over it key by key: a `deny` there would be gone without a word.
 */
export function warnAboutBuiltinKeys({
  writtenBuiltins,
  toolTarget,
  logger,
}: {
  writtenBuiltins: readonly string[];
  toolTarget: string;
  logger?: Logger | undefined;
}): void {
  if (writtenBuiltins.length === 0) return;
  logger?.warn(
    `The built-in permission key(s) ${writtenBuiltins.join(", ")} were written with the all-tools "*" rules, since a key written for a wildcard MCP category matches them too. ${toolTarget} merges this project file over its global configuration key by key, so they replace the same keys there. If the global configuration denies or asks for one of them, state that rule under ${toolTarget}.permission as well.`,
  );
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
  const rules = toWildcardServerRules({ permission, allTools: star, namedKeys: [] });
  // The servers a file names are not known here, but a key that only repeats
  // the ask of the category for one server is generate's.
  const askCategories = Object.entries(permission).flatMap(([category, value]) => {
    const native = toWildcardServerKey(category);
    return native?.namesTool ? [{ suffix: `_${native.tool}`, rules: toRules(value) }] : [];
  });
  const deniesAll = star !== undefined && toRules(star)[CATCH_ALL_PATTERN] === "deny";
  const isGivenBy = (value: PermissionValue, given: Rules): boolean =>
    Object.entries(toRules(value)).every(([pattern, action]) => {
      const existing = lookupOwn({ record: given, key: pattern });
      return existing !== undefined && !isStricterAction({ action, existing });
    });
  const withDefaults =
    star === undefined
      ? {}
      : withWildcardServerDefaults({
          permission: { [ALL_TOOLS_PERMISSION_CATEGORY]: star },
          rules,
          builtinKeys,
        }).permission;
  return (key) => {
    const value = permission[key]!;
    if (Object.hasOwn(rules.tools, key)) return isGivenBy(value, rules.tools[key]!);
    if (
      deniesAll &&
      !key.startsWith(MCP_CATEGORY_PREFIX) &&
      askCategories.some(
        (category) =>
          key.endsWith(category.suffix) &&
          !/[*?]/.test(key.slice(0, -category.suffix.length)) &&
          isGivenBy(value, category.rules),
      )
    ) {
      return true;
    }
    const generated = lookupOwn({ record: withDefaults, key });
    return (
      key !== ALL_TOOLS_PERMISSION_CATEGORY &&
      generated !== undefined &&
      haveSameRules(value, generated)
    );
  };
}
