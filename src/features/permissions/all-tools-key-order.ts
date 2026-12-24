import type { PermissionAction } from "../../types/permissions.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import {
  opencodeWildcardCovers,
  type OpencodeFamilyPermissionValue as PermissionValue,
} from "./opencode-family-action-only.js";
import { ALL_TOOLS_PERMISSION_CATEGORY, CATCH_ALL_PATTERN } from "./shell-command-categories.js";
import { isStricterAction } from "./single-action-collapse.js";

/*
 * The all-tools `*` key in OpenCode and its forks (Kilo, MiMo Code), which
 * apply the last matching rule across keys: where it is written, the
 * restrictions it gives every other key, and what moving it says. See
 * `orderLastMatchPermission`.
 */

/** The keys with the `*` key first, and the keys it was written after. */
export function orderAllToolsKeyFirst(keys: string[]): {
  orderedKeys: string[];
  keysBeforeAllTools: string[];
} {
  const allToolsIndex = keys.indexOf(ALL_TOOLS_PERMISSION_CATEGORY);
  if (allToolsIndex <= 0) {
    return { orderedKeys: keys, keysBeforeAllTools: [] };
  }
  return {
    orderedKeys: [
      ALL_TOOLS_PERMISSION_CATEGORY,
      ...keys.filter((key) => key !== ALL_TOOLS_PERMISSION_CATEGORY),
    ],
    keysBeforeAllTools: keys.slice(0, allToolsIndex),
  };
}

/**
 * Whether the permission key `broad` names every tool `narrow` names on some
 * platform (case-insensitively, as on macOS and Windows), so a key is moved
 * before every key it could match.
 */
export function keyCovers(broad: string, narrow: string): boolean {
  return opencodeWildcardCovers({ broad, narrow, ignoreCase: true });
}

/** Whether `broad` names more tools than `narrow`, all of `narrow`'s included. */
export function strictlyCovers(broad: string, narrow: string): boolean {
  if (broad === narrow || narrow === ALL_TOOLS_PERMISSION_CATEGORY) return false;
  return (
    broad === ALL_TOOLS_PERMISSION_CATEGORY ||
    (keyCovers(broad, narrow) && !keyCovers(narrow, broad))
  );
}

/**
 * The keys with every key written before the keys it strictly covers — the
 * all-tools `*` key first, a wildcard key such as `mcp_*` or `read*` before
 * the tools it names — and for each key moved, the keys it strictly covers
 * that it was written after. OpenCode applies the last matching rule across
 * keys, so a broad key written after a narrow one would let its allow
 * override the narrow key's deny or ask.
 *
 * Each step writes the first remaining key no remaining key strictly covers,
 * so the given order is kept between keys neither of which covers the other
 * unless one of them waits for a key that covers it: `["ab*", "*c", "a*"]`
 * is written `["*c", "a*", "ab*"]`, moving `*c` before `ab*`, which it only
 * partly overlaps. No order keeps every such pair (`a*` must come before
 * `ab*`, and moving either one past `*c` changes their order with it), so
 * the caller restates the deny and ask rules of a key moved before another it
 * partly overlaps into that key; see `orderLastMatchPermission`.
 */
export function orderBroadKeysFirst(
  keys: readonly string[],
  /** The name the tool matches a key's tools by (OpenCode 2.x renames some keys). */
  matchedName: (key: string) => string = (key) => key,
): {
  orderedKeys: string[];
  movedBefore: Map<string, string[]>;
} {
  const covers = (broad: string, narrow: string): boolean =>
    broad !== narrow && strictlyCovers(matchedName(broad), matchedName(narrow));
  const remaining = [...keys];
  const orderedKeys: string[] = [];
  while (remaining.length > 0) {
    const index = remaining.findIndex((key) => !remaining.some((other) => covers(other, key)));
    orderedKeys.push(...remaining.splice(index === -1 ? 0 : index, 1));
  }
  const position = new Map(orderedKeys.map((key, index) => [key, index]));
  const movedBefore = new Map<string, string[]>();
  for (const [index, key] of keys.entries()) {
    const passed = keys
      .slice(0, index)
      .filter((earlier) => position.get(earlier)! > position.get(key)! && covers(key, earlier));
    if (passed.length > 0) movedBefore.set(key, passed);
  }
  return { orderedKeys, movedBefore };
}

/** The deny or ask a `*` key's catch-all gives every input, if any. */
export function allToolsCatchAllRestriction(
  allTools: PermissionValue | undefined,
): PermissionAction | undefined {
  const action =
    typeof allTools === "string"
      ? allTools
      : allTools !== undefined && Object.hasOwn(allTools, CATCH_ALL_PATTERN)
        ? allTools[CATCH_ALL_PATTERN]
        : undefined;
  return action === "allow" ? undefined : action;
}

function stricterAction(left: PermissionAction, right: PermissionAction): PermissionAction {
  return isStricterAction({ action: left, existing: right }) ? left : right;
}

/** A pattern map with each action looser than `floor` raised to it. */
export function raiseEachToAtLeast(
  rules: Record<string, PermissionAction>,
  floor: PermissionAction,
): Record<string, PermissionAction> {
  return Object.fromEntries(
    Object.entries(rules).map(([pattern, action]) => [pattern, stricterAction(floor, action)]),
  );
}

/**
 * A key's rules raised to at least `floor`: each looser action becomes `floor`,
 * and the inputs no rule names get it too. It is what the rules decide where a
 * later catch-all deny or ask of another key overrides them, except that a
 * stricter rule of the key is kept. Unlike the order of the two keys, the
 * result survives the keys being written in different blocks.
 */
export function raiseToAtLeast(value: PermissionValue, floor: PermissionAction): PermissionValue {
  if (typeof value === "string") return stricterAction(floor, value);
  const raised = raiseEachToAtLeast(value, floor);
  return Object.hasOwn(raised, CATCH_ALL_PATTERN)
    ? raised
    : { [CATCH_ALL_PATTERN]: floor, ...raised };
}

/**
 * The rules of `key` as an import keeps them in the tool's own block, which
 * generate writes after the shared `*` key: raised to the catch-all deny or
 * ask of a `*` key the tool's file has after `key`, which overrides them there.
 */
export function raiseIfOverriddenByAllTools({
  permission,
  key,
}: {
  permission: Record<string, PermissionValue>;
  key: string;
}): PermissionValue {
  const value = permission[key]!;
  const keys = Object.keys(permission);
  const catchAll = Object.hasOwn(permission, ALL_TOOLS_PERMISSION_CATEGORY)
    ? allToolsCatchAllRestriction(permission[ALL_TOOLS_PERMISSION_CATEGORY])
    : undefined;
  return catchAll !== undefined && keys.indexOf(key) < keys.indexOf(ALL_TOOLS_PERMISSION_CATEGORY)
    ? raiseToAtLeast(value, catchAll)
    : value;
}

/**
 * The pattern-specific deny/ask rules of the shared and override `*` keys,
 * each pattern once with its strictest action, so a pattern restricted by
 * both keys is restated once. An ask is raised to a deny when the `*` key
 * written (the override one, else the shared one) denies its inputs through
 * its catch-all anyway; see `catchAllDeniesAsk`.
 */
export function collectAllToolsRestrictions({
  shared,
  override,
}: {
  shared: PermissionValue | undefined;
  override: PermissionValue | undefined;
}): Array<[string, PermissionAction]> {
  const restrictions = new Map<string, PermissionAction>();
  for (const value of [shared, override]) {
    if (value === undefined || typeof value === "string") continue;
    for (const [pattern, action] of Object.entries(value)) {
      if (action === "allow" || pattern === CATCH_ALL_PATTERN || isPrototypePollutionKey(pattern)) {
        continue;
      }
      if (isStricterAction({ action, existing: restrictions.get(pattern) })) {
        restrictions.set(pattern, action);
      }
    }
  }
  const deniesAsk = catchAllDeniesAsk({ shared, override });
  return [...restrictions].map(([pattern, action]) => [
    pattern,
    action === "ask" && deniesAsk(pattern) ? "deny" : action,
  ]);
}

/**
 * Whether the `*` key written (`override`, else `shared`) decides `deny` for
 * the inputs of an ask `pattern` through its own catch-all deny, matched after
 * the ask there: always in the shared `*` key, whose patterns are sorted allow,
 * ask, deny; in an override `*` key written as a bare `"deny"`, or whose `"*":
 * "deny"` comes after the ask or the ask is not its own (a shared `*` ask the
 * override key replaced).
 */
function catchAllDeniesAsk({
  shared,
  override,
}: {
  shared: PermissionValue | undefined;
  override: PermissionValue | undefined;
}): (pattern: string) => boolean {
  const allTools = override ?? shared;
  if (allToolsCatchAllRestriction(allTools) !== "deny") return () => false;
  if (override === undefined || typeof override === "string") return () => true;
  const patterns = Object.keys(override);
  const catchAllIndex = patterns.indexOf(CATCH_ALL_PATTERN);
  return (pattern) => {
    const index = patterns.indexOf(pattern);
    return index === -1 || index < catchAllIndex;
  };
}

/**
 * The warning for a `*` key moved first from after `keysBeforeAllTools`,
 * saying what the move changed. A `*` key without an allow rule decides what
 * it did once its deny and ask rules are restated at the end of those keys;
 * an allow of its own no longer overrides their deny or ask rules. A `*` key
 * only `<target>.permission` states lands after every shared key, which the
 * author can change only by stating a shared `*` key first for it to replace.
 */
export function describeAllToolsKeyMove({
  toolTarget,
  keysBeforeAllTools,
  allTools,
  sharedHasAllTools,
  catchAll,
}: {
  toolTarget: string;
  keysBeforeAllTools: string[];
  /** The `*` key written: the override one, else the shared one. */
  allTools: PermissionValue | undefined;
  sharedHasAllTools: boolean;
  catchAll: PermissionAction | undefined;
}): string {
  const moved = `The all-tools "*" permission key was written after ${keysBeforeAllTools.join(", ")}. ${toolTarget} applies the last matching rule across keys, so the "*" key was written first instead`;
  const allows =
    typeof allTools === "string"
      ? allTools === "allow"
      : Object.values(allTools ?? {}).includes("allow");
  const effect = allows
    ? `, where it is the default the other keys override and never overrides their deny or ask rules${
        catchAll === undefined
          ? ""
          : `, and its catch-all "${catchAll}" was restated at the end of those keys, which it overrode where it was written`
      }.`
    : `, and its deny and ask rules${
        catchAll === undefined ? "" : ` (its catch-all "${catchAll}" included)`
      } were restated at the end of those keys, where they decide what they did before.`;
  const fix = sharedHasAllTools
    ? ""
    : ` To place it yourself, add a "*" key at the start of the shared permission block: ${toolTarget}.permission["*"] replaces it there.`;
  return `${moved}${effect}${fix}`;
}
