import { isDeepStrictEqual } from "node:util";

import type { PermissionAction } from "../../types/permissions.js";
import type { Logger } from "../../utils/logger.js";
import {
  allToolsCatchAllRestriction,
  collectAllToolsRestrictions,
  describeAllToolsKeyMove,
  orderAllToolsKeyFirst,
} from "./all-tools-key-order.js";
import {
  canRestrictActionOnlyKey,
  type OpencodeFamilyPermissionValue as PermissionValue,
} from "./opencode-family-action-only.js";
import { createGlobsOverlap } from "./opencode-overlap-glob.js";
import { ALL_TOOLS_PERMISSION_CATEGORY, CATCH_ALL_PATTERN } from "./shell-command-categories.js";
import { isStricterAction, sortRulesByActionPriority } from "./single-action-collapse.js";

/**
 * OpenCode (and its forks: Kilo, MiMo Code) applies the last matching rule,
 * scanning every key whose name matches the tool, so the key written first is
 * the default the later keys override. The `*` key is therefore always written
 * first, and the canonical rules are restated around that order:
 *
 * - Another key's allow comes after the `*` key and would override a
 *   pattern-specific `*` deny or ask: `{"*": {".env": "deny"}, "read": {"*":
 *   "allow"}}` would read `.env` freely. Canonically the stricter rule wins
 *   whatever its width, so each such restriction is restated at the end of
 *   every other key that holds a looser rule it overlaps, where it is matched
 *   after that rule. A `*` ask the `*` key's own catch-all deny overrides there
 *   (the catch-all comes after it: always in the shared `*` key, whose patterns
 *   are sorted) is restated as a deny, so it never decides an input more
 *   loosely than the `*` key itself would. A `*` catch-all (`{"*": {"*":
 *   "ask"}}` followed by per-tool allows) is the documented way to set an
 *   OpenCode default, so it is not restated in the later keys.
 * - A key written before the `*` key yielded to it, so once the `*` key moves
 *   first its catch-all deny or ask is restated at the end of each such key
 *   too, with a warning. A `*` key written after the others never overrides
 *   their deny or ask with its allow.
 * - A key that accepts a single action only (`actionOnlyKeys`, which the tool
 *   collapses to its strictest action) takes only the restrictions that can
 *   match an input the tool checks it against (see
 *   `canRestrictActionOnlyKey`): restating `.env` into `todowrite` would only
 *   turn its `allow` into a `deny`. It takes every one of those, overlapping
 *   its own rules or not, and the `*` key's catch-all where that decides the
 *   inputs its own rules leave out (see `foldIntoActionOnlyKey`).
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
 * `orderKeyRestrictionsLast`), with a warning. The key's own catch-all is left
 * in place: followed by narrower allows (`{"*": "ask", "git *": "allow"}`) it
 * is OpenCode's default with exceptions. Only the literal pattern `*` is a
 * catch-all; `**` is moved like any other pattern.
 *
 * `<target>.permission` (`overridePermission`) replaces the keys it names
 * before this step, so their rules are restated too, and its `*` key's
 * restrictions are restated beside the shared `*` key's ones. An override key
 * is not reordered within itself: the restated rules are added at its end (a
 * bare action string stays one when nothing is restated into it), and a deny
 * of its own that overlaps a restated ask is moved after it, as above. An
 * override `*` key is kept exactly as written.
 */
export function restateAllToolsRestrictionsLast({
  sharedPermission,
  overridePermission = {},
  toolTarget,
  respellIntegerLikeKeys = true,
  actionOnlyKeys = new Set(),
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
  /** The keys the tool collapses to a single action; see `canRestrictActionOnlyKey`. */
  actionOnlyKeys?: ReadonlySet<string>;
  logger?: Logger;
}): Record<string, PermissionValue> {
  const sharedAllTools = Object.hasOwn(sharedPermission, ALL_TOOLS_PERMISSION_CATEGORY)
    ? sharedPermission[ALL_TOOLS_PERMISSION_CATEGORY]
    : undefined;
  const overrideAllTools = Object.hasOwn(overridePermission, ALL_TOOLS_PERMISSION_CATEGORY)
    ? overridePermission[ALL_TOOLS_PERMISSION_CATEGORY]
    : undefined;
  const restrictions = collectAllToolsRestrictions({
    shared: sharedAllTools,
    override: overrideAllTools,
  });
  const globsOverlap = createGlobsOverlap();
  const result: Record<string, PermissionValue> = {};
  const respelled: string[] = [];
  const movedInKey: string[] = [];
  // Spread so an override key keeps the shared key's place, as before.
  const permission: Record<string, PermissionValue> = {
    ...sharedPermission,
    ...overridePermission,
  };
  const { orderedKeys, keysBeforeAllTools } = orderAllToolsKeyFirst(Object.keys(permission));
  const catchAll = allToolsCatchAllRestriction(overrideAllTools ?? sharedAllTools);
  for (const key of orderedKeys) {
    const value = permission[key]!;
    const writtenBeforeAllTools = keysBeforeAllTools.includes(key);
    if (actionOnlyKeys.has(key)) {
      result[key] = foldIntoActionOnlyKey({
        key,
        value,
        restrictions,
        catchAll,
        writtenBeforeAllTools,
      });
      continue;
    }
    const { written, moved } = orderKey({
      key,
      value,
      overridden: Object.hasOwn(overridePermission, key),
      restrictions: withCatchAll({
        restrictions,
        catchAll: writtenBeforeAllTools ? catchAll : undefined,
      }),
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
  warnAboutReordering({
    toolTarget,
    keysBeforeAllTools,
    allTools: overrideAllTools ?? sharedAllTools,
    sharedHasAllTools: sharedAllTools !== undefined,
    catchAll,
    movedInKey,
    respelled,
    logger,
  });
  return result;
}

/** The `*` restrictions, with the `*` key's catch-all deny or ask when it applies. */
function withCatchAll({
  restrictions,
  catchAll,
}: {
  restrictions: Array<[string, PermissionAction]>;
  catchAll: PermissionAction | undefined;
}): Array<[string, PermissionAction]> {
  return catchAll === undefined ? restrictions : [...restrictions, [CATCH_ALL_PATTERN, catchAll]];
}

/**
 * A single-action key's rules with every `*` restriction that can match its
 * input (see `canRestrictActionOnlyKey`) folded in, each pattern keeping its
 * strictest action. The tool collapses the key to its strictest action, so a
 * restriction is folded in whether or not it overlaps one of the key's own
 * rules: it still decides the inputs those rules do not name. For the same
 * reason the `*` key's catch-all deny or ask is folded in when it decides some
 * of the key's inputs: always when the key has no catch-all of its own (the
 * inputs its patterns do not name fall through to it), and when the key was
 * written before the `*` key. A value nothing is folded into is returned as
 * it is, a bare action included.
 */
function foldIntoActionOnlyKey({
  key,
  value,
  restrictions,
  catchAll,
  writtenBeforeAllTools,
}: {
  key: string;
  value: PermissionValue;
  restrictions: Array<[string, PermissionAction]>;
  catchAll: PermissionAction | undefined;
  writtenBeforeAllTools: boolean;
}): PermissionValue {
  const rules = typeof value === "string" ? { [CATCH_ALL_PATTERN]: value } : value;
  const takesCatchAll = writtenBeforeAllTools || !Object.hasOwn(rules, CATCH_ALL_PATTERN);
  const folded: Record<string, PermissionAction> = { ...rules };
  let changed = false;
  for (const [pattern, action] of withCatchAll({
    restrictions,
    catchAll: takesCatchAll ? catchAll : undefined,
  })) {
    if (!canRestrictActionOnlyKey({ key, pattern })) continue;
    const existing = Object.hasOwn(folded, pattern) ? folded[pattern] : undefined;
    if (isStricterAction({ action, existing })) {
      folded[pattern] = action;
      changed = true;
    }
  }
  return changed ? folded : value;
}

function warnAboutReordering({
  toolTarget,
  keysBeforeAllTools,
  allTools,
  sharedHasAllTools,
  catchAll,
  movedInKey,
  respelled,
  logger,
}: {
  toolTarget: string;
  keysBeforeAllTools: string[];
  /** The `*` key written: the override one, else the shared one. */
  allTools: PermissionValue | undefined;
  sharedHasAllTools: boolean;
  catchAll: PermissionAction | undefined;
  movedInKey: string[];
  respelled: string[];
  logger?: Logger | undefined;
}): void {
  if (keysBeforeAllTools.length > 0) {
    logger?.warn(
      describeAllToolsKeyMove({
        toolTarget,
        keysBeforeAllTools,
        allTools,
        sharedHasAllTools,
        catchAll,
      }),
    );
  }
  if (movedInKey.length > 0) {
    logger?.warn(
      `${toolTarget} applies the last matching pattern of a key, so the deny/ask pattern(s) ${movedInKey.join(", ")} were moved after the looser rules of their key that they overlap, to let the stricter rule win. This disables an allow carve-out under a broader deny or ask pattern other than the key's catch-all "*" (e.g. "rm *": "deny", "rm -i *": "allow"). Set ${toolTarget}.permission.<key> to write a key's own patterns in their authored order.`,
    );
  }
  if (respelled.length > 0) {
    logger?.warn(
      `${toolTarget} reads permission patterns in object order, where an integer-like key always comes first, so a looser rule after it would override it. The deny/ask pattern(s) ${respelled.join(", ")} were written with a trailing "*" at the end of their key instead, which also covers the inputs that merely start with them.`,
    );
  }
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
