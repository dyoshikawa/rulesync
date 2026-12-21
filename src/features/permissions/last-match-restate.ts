import { isDeepStrictEqual } from "node:util";

import type { PermissionAction } from "../../types/permissions.js";
import type { Logger } from "../../utils/logger.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import {
  ALL_TOOLS_PERMISSION_CATEGORY,
  CATCH_ALL_PATTERN,
  createShadowingRestrictionsTest,
} from "./shell-command-categories.js";
import { isStricterAction, sortRulesByActionPriority } from "./single-action-collapse.js";

/** A key's value: a pattern map, or (in `<target>.permission`) a bare action for every input. */
type PermissionValue = PermissionAction | Record<string, PermissionAction>;

/**
 * OpenCode (and its forks: Kilo, MiMo Code) applies the last matching rule,
 * and the `*` key comes first in the usual file, so a later key's allow overrides a pattern-specific `*` deny or
 * ask: `{"*": {".env": "deny"}, "read": {"*": "allow"}}` would read `.env`
 * freely. Canonically the stricter rule wins whatever its width, so each such
 * restriction is restated at the end of every other key that holds a looser
 * rule it overlaps, where it is matched after that rule. A `*` catch-all
 * (`{"*": {"*": "ask"}}` followed by per-tool allows) is the documented way to
 * set an OpenCode default, so it is not restated in the later keys.
 *
 * The `*` key's own patterns are reordered allow, then ask, then deny, so the
 * strictest matching one wins there too. This disables an allow carve-out
 * under a broader ask or deny in that key (`{"*": "deny", "src/**": "allow"}`
 * denies `src/**` as well), so a warning is logged whenever the order changes.
 * `<target>.permission["*"]` replaces the key with an exact order instead.
 *
 * A restated rule must never land after an overlapping stricter one, or it
 * would loosen what that rule says. The tail of a key is therefore written
 * asks first, then denies: every restated ask, then each of the key's own
 * denies and each `*` deny that overlaps one of those asks (moved after them),
 * then the restated `*` denies. A key whose own catch-all is a deny covers
 * every input of a restated ask already, so such an ask is restated as a deny.
 *
 * The same holds inside one key: a deny or ask written before a looser rule
 * of its key that it overlaps (`{"rm *": "deny", "*": "allow"}`) would be
 * overridden by it, so it is moved to the key's end, asks before denies (see
 * `orderKeyRestrictionsLast`), with a warning. The key's own catch-all `*` is
 * left in place: followed by narrower allows (`{"*": "ask", "git *": "allow"}`)
 * it is OpenCode's default with exceptions.
 *
 * `<target>.permission` (`overridePermission`) replaces the keys it names
 * before this step, so their rules are restated too. Its patterns keep their
 * authored order: only the restated `*` restrictions are added at the end of
 * an override key (a bare action string stays one when nothing is restated
 * into it), and an override `*` key is kept exactly as written, its
 * restrictions restated beside the shared `*` key's ones.
 */
export function restateAllToolsRestrictionsLast({
  sharedPermission,
  overridePermission = {},
  toolTarget,
  respellIntegerLikeKeys = true,
  logger,
}: {
  sharedPermission: Record<string, Record<string, PermissionAction>>;
  /** `<target>.permission`, which wins per key over `sharedPermission`. */
  overridePermission?: Record<string, PermissionValue>;
  toolTarget: string;
  /**
   * Whether the output is an object, where an integer-like key is hoisted
   * first whatever its place; see `orderIntegerLikeRestrictionsLast`. An
   * ordered-array output reorders its entries with that function instead.
   */
  respellIntegerLikeKeys?: boolean;
  logger?: Logger;
}): Record<string, PermissionValue> {
  const restrictions = collectAllToolsRestrictions([
    Object.hasOwn(sharedPermission, ALL_TOOLS_PERMISSION_CATEGORY)
      ? sharedPermission[ALL_TOOLS_PERMISSION_CATEGORY]
      : undefined,
    Object.hasOwn(overridePermission, ALL_TOOLS_PERMISSION_CATEGORY)
      ? overridePermission[ALL_TOOLS_PERMISSION_CATEGORY]
      : undefined,
  ]);
  const globsOverlap = createGlobsOverlap();
  const result: Record<string, PermissionValue> = {};
  const respelled: string[] = [];
  const movedInKey: string[] = [];
  // Spread so an override key keeps the shared key's place, as before.
  const permission: Record<string, PermissionValue> = {
    ...sharedPermission,
    ...overridePermission,
  };
  for (const [key, value] of Object.entries(permission)) {
    const { written, moved } = orderKey({
      key,
      value,
      overridden: Object.hasOwn(overridePermission, key),
      restrictions,
      globsOverlap,
      toolTarget,
      logger,
    });
    for (const pattern of moved) movedInKey.push(`${key}: ${pattern}`);
    if (written === undefined) {
      result[key] = value;
      continue;
    }
    if (!respellIntegerLikeKeys) {
      result[key] = written;
      continue;
    }
    const ordered = orderIntegerLikeRestrictionsLast({
      entries: Object.entries(written),
      respell: true,
      globsOverlap,
    });
    for (const pattern of ordered.moved) respelled.push(`${key}: ${pattern}`);
    result[key] = Object.fromEntries(ordered.entries);
  }
  if (movedInKey.length > 0) {
    logger?.warn(
      `${toolTarget} applies the last matching pattern of a key, so the deny/ask pattern(s) ${movedInKey.join(", ")} were moved after the looser rules of their key that they overlap, to let the stricter rule win. This disables an allow carve-out under a broader deny or ask pattern other than the key's catch-all "*" (e.g. "rm *": "deny", "rm -i *": "allow"). Set ${toolTarget}.permission.<key> to control the exact order.`,
    );
  }
  if (respelled.length > 0) {
    logger?.warn(
      `${toolTarget} reads permission patterns in object order, where an integer-like key always comes first, so a looser rule after it would override it. The deny/ask pattern(s) ${respelled.join(", ")} were written with a trailing "*" at the end of their key instead, which also covers the inputs that merely start with them.`,
    );
  }
  return result;
}

/**
 * One key's rules as written before the integer-like step, and the patterns
 * moved after a looser rule of the key, or `written: undefined` for an
 * override key kept as authored: an override `*` key always, any other one
 * when no `*` restriction is restated into it. See the caller.
 */
function orderKey({
  key,
  value,
  overridden,
  restrictions,
  globsOverlap,
  toolTarget,
  logger,
}: {
  key: string;
  value: PermissionValue;
  overridden: boolean;
  restrictions: Array<[string, PermissionAction]>;
  globsOverlap: (left: string, right: string) => boolean;
  toolTarget: string;
  logger?: Logger;
}): { written: Record<string, PermissionAction> | undefined; moved: string[] } {
  const rules = typeof value === "string" ? { [CATCH_ALL_PATTERN]: value } : value;
  if (key === ALL_TOOLS_PERMISSION_CATEGORY) {
    if (overridden) return { written: undefined, moved: [] };
    const sorted = sortRulesByActionPriority(rules);
    if (!isDeepStrictEqual(Object.keys(sorted), Object.keys(rules))) {
      logger?.warn(
        `The all-tools "*" permission patterns were reordered allow, ask, deny because ${toolTarget} applies the last matching pattern and the stricter rule must win, which may disable a looser carve-out under a broader ask or deny pattern (e.g. "*": "deny", "src/**": "allow"). Set ${toolTarget}.permission["*"] to control the exact order.`,
      );
    }
    return { written: sorted, moved: [] };
  }
  const restated = restateInKey({ rules, restrictions, globsOverlap });
  if (overridden) {
    return { written: restated === rules ? undefined : restated, moved: [] };
  }
  const inKey = orderKeyRestrictionsLast({ entries: Object.entries(restated), globsOverlap });
  return { written: Object.fromEntries(inKey.entries), moved: inKey.moved };
}

/**
 * The pattern-specific deny/ask rules of the given `*` keys, each pattern
 * once with its strictest action, so a pattern restricted by both keys is
 * restated once.
 */
function collectAllToolsRestrictions(
  allToolsKeys: ReadonlyArray<PermissionValue | undefined>,
): Array<[string, PermissionAction]> {
  const restrictions = new Map<string, PermissionAction>();
  for (const value of allToolsKeys) {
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
  return [...restrictions];
}

/**
 * Whether two globs can name one input, with the left side's parsed test
 * built once per distinct pattern rather than once per pair.
 */
function createGlobsOverlap(): (left: string, right: string) => boolean {
  const tests = new Map<string, (allowPattern: string) => string[]>();
  return (left, right) => {
    let test = tests.get(left);
    if (test === undefined) {
      test = createShadowingRestrictionsTest([{ pattern: left, fromAllToolsCategory: true }]);
      tests.set(left, test);
    }
    return test(right).length > 0;
  };
}

/** An array-index-like key, which JavaScript (and so JSON) objects list before every other key. */
function isIntegerLikeKey(key: string): boolean {
  return /^(?:0|[1-9][0-9]*)$/.test(key) && Number(key) < 2 ** 32 - 1;
}

const PERMISSION_ACTIONS: ReadonlySet<string> = new Set(["allow", "ask", "deny"]);

function asPermissionAction(value: string): PermissionAction | undefined {
  return PERMISSION_ACTIONS.has(value) ? (value as PermissionAction) : undefined;
}

/**
 * One key's patterns, in the order the tool will match them, with every
 * integer-like deny or ask pattern (`8080`) that a looser rule after it
 * overlaps moved to the key's end.
 *
 * Canonically the stricter rule wins whatever its order, but an integer-like
 * key always comes first in a JavaScript (and so a parsed JSON) object, so in
 * a last-match-wins tool a looser rule later in the key would override it.
 * With `respell` (an object-form output, where the key would be hoisted again
 * however it is written) the moved pattern is written as `<pattern>*`, which
 * is no longer integer-like, keeps its place and covers `8080` (and the inputs
 * starting with it: a wider restriction, never a wider allow). Without it (an
 * ordered array such as OpenCode V2's `permissions`) the pattern is moved as
 * written. The tail follows the same order as a restated `*` restriction:
 * asks first, then denies, with the denies that overlap a moved ask moved
 * after it (see `moveRestrictionsLast`), so a moved ask never lands after a
 * stricter rule it overlaps. Entries whose value is not an action are left in
 * place.
 */
export function orderIntegerLikeRestrictionsLast<T extends string>({
  entries,
  respell,
  globsOverlap = createGlobsOverlap(),
}: {
  entries: ReadonlyArray<readonly [string, T]>;
  respell: boolean;
  globsOverlap?: (left: string, right: string) => boolean;
}): { entries: Array<[string, T]>; moved: string[] } {
  return moveRestrictionsLast({
    entries,
    isMovable: isIntegerLikeKey,
    respell,
    globsOverlap,
  });
}

/**
 * One key's patterns with every deny or ask pattern that a looser rule later
 * in the key overlaps (`{"rm *": "deny", "*": "allow"}`) moved to the key's
 * end as written, asks first, then denies, so the stricter rule wins under
 * last-match-wins as it does canonically. Moving a deny or ask later can only
 * make the key stricter.
 *
 * The key's own catch-all `*` is not moved: a `*` deny or ask followed by
 * narrower allows (`{"*": "ask", "git *": "allow"}`) is OpenCode's default
 * with exceptions, and moving it after them would disable every exception. A
 * deny the catch-all precedes therefore stays before a moved ask, which is
 * safe: the ask came after it already. Integer-like patterns are left to
 * `orderIntegerLikeRestrictionsLast`, which knows where an object puts them.
 * A narrower allow under another broad deny or ask (`{"rm *": "deny",
 * "rm -i *": "allow"}`) stops taking effect, so the caller warns.
 */
function orderKeyRestrictionsLast<T extends string>({
  entries,
  globsOverlap,
}: {
  entries: ReadonlyArray<readonly [string, T]>;
  globsOverlap: (left: string, right: string) => boolean;
}): { entries: Array<[string, T]>; moved: string[] } {
  return moveRestrictionsLast({
    entries,
    isMovable: (pattern) => pattern !== CATCH_ALL_PATTERN && !isIntegerLikeKey(pattern),
    respell: false,
    globsOverlap,
  });
}

/**
 * The tail logic shared by {@link orderIntegerLikeRestrictionsLast} and
 * {@link orderKeyRestrictionsLast}: each deny or ask pattern `isMovable`
 * accepts that a looser rule after it overlaps is moved to the key's end
 * (spelled `<pattern>*` with `respell`), asks first, then denies. A deny that
 * overlaps a moved ask is moved after it as well, so the ask never lands after
 * a stricter rule it overlaps: every such deny when the ask is respelled (its
 * trailing `*` reaches inputs an earlier deny decided), otherwise each one
 * written after the ask (an earlier one never decided an input the ask names).
 */
function moveRestrictionsLast<T extends string>({
  entries,
  isMovable,
  respell,
  globsOverlap,
}: {
  entries: ReadonlyArray<readonly [string, T]>;
  isMovable: (pattern: string) => boolean;
  respell: boolean;
  globsOverlap: (left: string, right: string) => boolean;
}): { entries: Array<[string, T]>; moved: string[] } {
  const spell = (pattern: string): string => (respell ? `${pattern}*` : pattern);
  const moved = entries
    .filter(([pattern, value], index) => {
      const action = asPermissionAction(value);
      return (
        action !== undefined &&
        action !== "allow" &&
        isMovable(pattern) &&
        entries.slice(index + 1).some(([later, laterValue]) => {
          const existing = asPermissionAction(laterValue);
          return (
            existing !== undefined &&
            isStricterAction({ action, existing }) &&
            globsOverlap(pattern, later)
          );
        })
      );
    })
    .map(([pattern]) => pattern);
  if (moved.length === 0) {
    return { entries: entries.map(([pattern, value]) => [pattern, value]), moved };
  }
  const valueOf = new Map(entries.map(([pattern, value]) => [pattern, value]));
  const indexOf = new Map(entries.map(([pattern], index) => [pattern, index]));
  const tail = new Map<string, T>();
  const raise = (pattern: string, value: T): void => {
    const existing = tail.get(pattern) ?? valueOf.get(pattern);
    const action = asPermissionAction(value);
    const existingAction = existing === undefined ? undefined : asPermissionAction(existing);
    tail.set(
      pattern,
      existing === undefined ||
        (action !== undefined && isStricterAction({ action, existing: existingAction }))
        ? value
        : existing,
    );
  };
  for (const pattern of moved) raise(spell(pattern), valueOf.get(pattern)!);
  // The asks as written at the end, whose trailing `*` may reach further.
  const asks = moved
    .filter((pattern) => valueOf.get(pattern) === "ask")
    .map((pattern) => ({ written: spell(pattern), index: indexOf.get(pattern)! }));
  const movedSet = new Set(moved);
  for (const [index, [pattern, value]] of entries.entries()) {
    if (value !== "deny" || movedSet.has(pattern)) continue;
    if (!asks.some((ask) => (respell || ask.index < index) && globsOverlap(pattern, ask.written))) {
      continue;
    }
    if (isIntegerLikeKey(pattern)) {
      movedSet.add(pattern);
      moved.push(pattern);
      raise(spell(pattern), value);
    } else {
      raise(pattern, value);
    }
  }
  const result: Array<[string, T]> = entries
    .filter(([pattern]) => !movedSet.has(pattern) && !tail.has(pattern))
    .map(([pattern, value]) => [pattern, value]);
  for (const [pattern, value] of tail) if (value === "ask") result.push([pattern, value]);
  for (const [pattern, value] of tail) if (value === "deny") result.push([pattern, value]);
  return { entries: result, moved };
}

/** One key's rules with the `*` restrictions restated at its end; see the caller. */
function restateInKey({
  rules,
  restrictions,
  globsOverlap,
}: {
  rules: Record<string, PermissionAction>;
  restrictions: Array<[string, PermissionAction]>;
  globsOverlap: (left: string, right: string) => boolean;
}): Record<string, PermissionAction> {
  const own = Object.entries(rules);
  const ownAction = (pattern: string): PermissionAction | undefined =>
    Object.hasOwn(rules, pattern) ? rules[pattern] : undefined;
  const overlapsLooserOwnRule = (pattern: string, action: PermissionAction): boolean =>
    own.some(
      ([ownPattern, existing]) =>
        isStricterAction({ action, existing }) && globsOverlap(pattern, ownPattern),
    );
  const allToolsDenies = restrictions
    .filter(([, action]) => action === "deny")
    .map(([pattern]) => pattern);
  let asks = restrictions
    .filter(([pattern, action]) => action === "ask" && overlapsLooserOwnRule(pattern, action))
    .map(([pattern]) => pattern);
  const denies = new Set(
    allToolsDenies.filter((pattern) => overlapsLooserOwnRule(pattern, "deny")),
  );
  if (ownAction(CATCH_ALL_PATTERN) === "deny") {
    for (const pattern of asks) denies.add(pattern);
    asks = [];
  }
  // An own deny of the same spelling absorbs the ask, and is moved to the
  // tail like any deny the restated rules overlap, so the looser own rules
  // written after it (`{".env": "deny", "*": "allow"}`) cannot override it.
  for (const pattern of asks) {
    if (ownAction(pattern) === "deny") denies.add(pattern);
  }
  asks = asks.filter((pattern) => ownAction(pattern) !== "deny");
  const overlapsAnAsk = (pattern: string): boolean =>
    asks.some((ask) => globsOverlap(ask, pattern));
  const ownDenies = own
    .filter(([pattern, action]) => action === "deny" && pattern !== CATCH_ALL_PATTERN)
    .map(([pattern]) => pattern);
  for (const pattern of [...ownDenies, ...allToolsDenies]) {
    if (overlapsAnAsk(pattern)) denies.add(pattern);
  }
  if (asks.length === 0 && denies.size === 0) {
    return rules;
  }
  const tail = new Set([...asks, ...denies]);
  const restated: Record<string, PermissionAction> = {};
  for (const [pattern, action] of own) {
    if (!tail.has(pattern)) restated[pattern] = action;
  }
  for (const pattern of asks) restated[pattern] = "ask";
  for (const pattern of denies) restated[pattern] = "deny";
  return restated;
}
