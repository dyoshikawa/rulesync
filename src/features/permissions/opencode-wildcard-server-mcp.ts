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
 * - `mcp__<prefix>*` is such a default for the servers whose names start that
 *   way, written as `<prefix>*_*` after the wider ones. Its `allow` rules only
 *   give those servers the `*` rules back.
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
  /** Whether it names whole servers, all of them or by a prefix, so that a default can be written. */
  isDefault: boolean;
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
  const prefix = /^\*+$/.test(tool) ? /^([^*?]*)\*+$/.exec(server)?.[1] : undefined;
  return prefix === undefined
    ? {
        isDefault: false,
        key: `${sanitizeNamePart(server)}_${sanitizeNamePart(tool)}`,
        tool,
      }
    : { isDefault: true, key: `${sanitizeNamePart(prefix)}${ALL_SERVERS_KEY}`, tool: "*" };
}

/** Whether a category has a wildcard server part, so that it matches no tool as it is written. */
export function isWildcardServerCategory(category: string): boolean {
  return parseWildcardServerCategory(category) !== undefined;
}

/**
 * The first of `keys` that names a server whose tools a default would match
 * besides its own, and that server's name as OpenCode writes it: `git_*_*` for
 * `mcp__git_*` matches `git_create_branch` of the server `git`.
 */
function findOtherServer(
  defaultKey: string,
  keys: readonly string[],
): { named: string; server: string } | undefined {
  for (const named of keys) {
    const name = /^mcp__([^*?]+?)(?:__.*)?$/.exec(named)?.[1] ?? /^([^*?]+)_\*$/.exec(named)?.[1];
    const server = name && sanitizeNamePart(name);
    if (server && defaultKey.startsWith(`${server}_`)) return { named, server };
  }
  return undefined;
}

const covers = (broad: string, narrow: string): boolean =>
  opencodeWildcardCovers({ broad, narrow, ignoreCase: true });

/**
 * The defaults for a map as it is written, the widest first: under each key the
 * `*` rules with the `deny` and `ask` rules of its categories restated in them,
 * unless that says no more than the `*` key does there. None where the map
 * states the `*_*` key, whose rules then say what those servers get, nor where
 * the `*` key has no catch-all: the built-in tools the keys reach then have
 * defaults of OpenCode's own, which differ per agent and cannot be given back.
 * `categories` are the config's own, for the servers a written key no longer
 * tells (`git_push` for `mcp__git__push`).
 */
function toServerDefaults(
  permission: Record<string, PermissionValue>,
  categories: readonly string[] = [],
): Record<string, Rules> {
  const star = toRules(lookupOwn({ record: permission, key: ALL_TOOLS_PERMISSION_CATEGORY }) ?? {});
  const keys = Object.keys(permission);
  if (!Object.hasOwn(star, CATCH_ALL_PATTERN) || keys.includes(ALL_SERVERS_KEY)) return {};
  const restrictionsOf: Record<string, Rules> = {};
  for (const [category, value] of Object.entries(permission)) {
    const { isDefault, key } = parseWildcardServerCategory(category) ?? {};
    if (!isDefault || key === undefined || keys.includes(key)) continue;
    if (findOtherServer(key, [...categories, ...keys]) !== undefined) continue;
    const restrictions = (restrictionsOf[key] ??= {});
    for (const [pattern, action] of Object.entries(toRules(value))) {
      const existing = lookupOwn({ record: restrictions, key: pattern });
      if (action !== "allow" && isStricterAction({ action, existing })) {
        restrictions[pattern] = action;
      }
    }
  }
  const defaults: Record<string, Rules> = {};
  // A key that covers another one is the shorter of the two.
  for (const key of Object.keys(restrictionsOf).toSorted((a, b) => a.length - b.length)) {
    const rules = restateInKey({
      rules: star,
      restrictions: Object.entries(sortRulesByActionPriority(restrictionsOf[key]!)),
      globsOverlap: createGlobsOverlap(),
    });
    if (!haveSameRules(rules, star) || Object.keys(defaults).some((wider) => covers(wider, key))) {
      defaults[key] = toRules(rules);
    }
  }
  return defaults;
}

/** Reports every category of the config with a wildcard server that is not enforced as written. */
export function warnAboutWildcardServerCategories({
  permission,
  override,
  allTools = {},
  added,
  toolTarget,
  logger,
}: {
  permission: PermissionsConfig["permission"];
  override: Record<string, PermissionValue>;
  /** The `*` key as written. */
  allTools: PermissionValue | undefined;
  /** The keys `withServerDefaults` added. */
  added: Record<string, PermissionValue>;
  toolTarget: string;
  logger?: Logger | undefined;
}): void {
  const keys = Object.keys({ ...permission, ...override });
  const catchAll = lookupOwn({ record: toRules(allTools), key: CATCH_ALL_PATTERN });
  /** What there is to say about a category; `undefined` when nothing. */
  const describeEffect = (
    { isDefault, key, tool }: WildcardServerCategory,
    value: PermissionValue,
  ): string | undefined => {
    const actions = Object.values(toRules(value));
    const isAllServers = key === ALL_SERVERS_KEY;
    const serverKey = key.slice(0, -"_*".length);
    const stated = [key, ...(isDefault ? [serverKey, ALL_SERVERS_KEY] : [])].find(
      (native) => native !== ALL_TOOLS_PERMISSION_CATEGORY && keys.includes(native),
    );
    if (stated !== undefined) {
      return ` Its rules are not enforced: the "${stated}" key the config states decides there.`;
    }
    if (!isDefault) {
      const byServer = tool === "*" ? "mcp__<server>" : `mcp__<server>__${tool}`;
      return ` Its rules are not enforced. Write them per server ("${byServer}"), or set ${toolTarget}.permission["${key}"], which matches every tool with such a name, MCP or not.`;
    }
    const isLooser =
      catchAll !== undefined &&
      actions.some((action) => isStricterAction({ action: catchAll, existing: action }));
    const other = isAllServers ? undefined : findOtherServer(key, keys);
    if (other !== undefined) {
      // A native key would undo the `*` rules for every tool it matches, or is
      // the other server's own.
      const native =
        isLooser || serverKey === `${other.server}_*`
          ? ""
          : `, or set ${toolTarget}.permission["${serverKey}"]`;
      return ` Its rules are not enforced, since "${key}" would match the tools of "${other.named}" too. Name the servers ("mcp__<server>")${native}.`;
    }
    if (catchAll === undefined) {
      return actions.some((action) => action !== "allow")
        ? ` To have its deny and ask rules written as a default for MCP tools, give ${toolTarget}.permission["*"] a "*" rule with the action the other tools should have, or name the servers.`
        : "";
    }
    if (isAllServers) {
      return Object.hasOwn(added, key)
        ? ` Its deny and ask rules were also written under "${key}" as a default for the MCP servers the config does not name; it also matches custom tools with a "_" in their name.`
        : "";
    }
    return isLooser
      ? ` Its rules looser than the all-tools "*" ${catchAll} are not enforced, and those servers get the "*" rules. Name the servers ("mcp__<server>").`
      : undefined;
  };
  for (const [category, value] of Object.entries(permission)) {
    const parsed = parseWildcardServerCategory(category);
    const effect = parsed && describeEffect(parsed, value);
    if (effect === undefined) continue;
    logger?.warn(
      `OpenCode names MCP tools "<server>_<tool>" and has no permission key for the "${category}" category; it was written verbatim and matches no OpenCode tool.${effect}`,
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
 * The ordered permission map with the defaults for MCP servers right after its
 * `*` key, followed by the built-in keys they would reach, unless the map has
 * them, with the `*` rules.
 */
export function withServerDefaults({
  permission,
  categories,
  builtinKeys,
}: {
  permission: Record<string, PermissionValue>;
  /** The categories the map was written for. */
  categories?: readonly string[];
  /** The tool's built-in keys with a `_` that are no MCP tools. */
  builtinKeys: readonly string[];
}): {
  permission: Record<string, PermissionValue>;
  /** The keys added. */
  added: Record<string, PermissionValue>;
} {
  const { [ALL_TOOLS_PERMISSION_CATEGORY]: star, ...rest } = permission;
  const defaults = toServerDefaults(permission, categories);
  if (star === undefined || Object.keys(defaults).length === 0) return { permission, added: {} };
  const builtins = builtinKeys
    .filter(
      (key) =>
        !Object.hasOwn(permission, key) &&
        Object.keys(defaults).some((defaultKey) => covers(defaultKey, key)),
    )
    .map((key): [string, PermissionValue] => [key, toBuiltinRules(key, toRules(star))]);
  const added = { ...defaults, ...Object.fromEntries(builtins) };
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
  /** The keys `withServerDefaults` added. */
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
    `The all-tools "*" rules were also written under ${loosening.join(", ")}, which the defaults for MCP tools ("${ALL_SERVERS_KEY}") match too. ${toolTarget} merges this project file over its global configuration key by key, so they replace those keys there. If the global configuration restricts one of them, state that rule under ${toolTarget}.permission as well.`,
  );
}

/**
 * Which keys of an imported map generate wrote for the wildcard-server MCP
 * categories beside them, so that the categories alone give them again. Any
 * other key is the author's own, and dropping it could loosen the config, so a
 * default is only taken for a copy when
 *
 * - it is where generate writes it, after the `*` key and the wider copies and
 *   no other key, and the keys generate writes along with it are there too (a built-in
 *   key with other rules is stated by the config, and imported as such);
 * - `stated`, the keys the existing document has itself, does not have it; and
 * - generate gives the same rules for the `categories` of the config.
 *
 * A built-in key is a copy only beside such a default that reaches it.
 */
export function createIsWildcardServerCopy({
  permission,
  categories,
  stated = [],
  builtinKeys,
}: {
  permission: Record<string, PermissionValue>;
  categories: readonly string[];
  stated?: readonly string[];
  builtinKeys: readonly string[];
}): (key: string) => boolean {
  const keys = Object.keys(permission);
  const defaultKeys = new Set(
    keys.flatMap((category) => {
      const { isDefault, key } = parseWildcardServerCategory(category) ?? {};
      return isDefault && key !== undefined ? [key] : [];
    }),
  );
  /** Whether only the `*` key and `copies` come before the key, and all wider ones do. */
  const isInPlace = (key: string, copies: readonly string[]): boolean => {
    const before = keys.slice(0, keys.indexOf(key));
    return (
      before.includes(ALL_TOOLS_PERMISSION_CATEGORY) &&
      before.every((other) => other === ALL_TOOLS_PERMISSION_CATEGORY || copies.includes(other)) &&
      copies.every((other) => other === key || !covers(other, key) || before.includes(other))
    );
  };
  /** Those of `candidates` generate gives when the map has all other keys itself. */
  const keepCopies = (candidates: readonly string[]): string[] => {
    const others = Object.entries(permission).filter(([key]) => !candidates.includes(key));
    const defaults = toServerDefaults(Object.fromEntries(others), categories);
    if (Object.keys(defaults).some((key) => !keys.includes(key))) return [];
    return candidates.filter((key) => {
      const copy = lookupOwn({ record: defaults, key });
      return (
        copy !== undefined && haveSameRules(permission[key]!, copy) && isInPlace(key, candidates)
      );
    });
  };
  let copies = [...defaultKeys].filter(
    (key) =>
      keys.includes(key) &&
      !stated.includes(key) &&
      builtinKeys.every((builtin) => !covers(key, builtin) || keys.includes(builtin)),
  );
  // A default that is no copy is a key of the config for the others, so again
  // until none is left out.
  for (let previous = -1; copies.length !== previous;) {
    previous = copies.length;
    copies = keepCopies(copies);
  }
  const star = toRules(lookupOwn({ record: permission, key: ALL_TOOLS_PERMISSION_CATEGORY }) ?? {});
  return (key) =>
    copies.includes(key) ||
    (builtinKeys.includes(key) &&
      !stated.includes(key) &&
      copies.some((wide) => covers(wide, key)) &&
      haveSameRules(permission[key]!, toBuiltinRules(key, star)));
}
