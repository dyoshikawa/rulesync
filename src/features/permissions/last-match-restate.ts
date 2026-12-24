import { isDeepStrictEqual } from "node:util";

import type { PermissionAction } from "../../types/permissions.js";
import { uniq } from "../../utils/array.js";
import type { Logger } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import {
  allToolsCatchAllRestriction,
  collectAllToolsRestrictions,
  describeAllToolsKeyMove,
  keyCovers,
  orderAllToolsKeyFirst,
  orderBroadKeysFirst,
} from "./all-tools-key-order.js";
import {
  canRestrictActionOnlyKey,
  opencodeWildcardCovers,
  type OpencodeFamilyPermissionValue as PermissionValue,
} from "./opencode-family-action-only.js";
import { createGlobsOverlap } from "./opencode-overlap-glob.js";
import { orderLastMatchKeys, restrictsMore } from "./partial-overlap-order.js";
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
 * Other wildcard keys are handled like the `*` key (see `orderBroadKeysFirst`):
 * each is written before the keys it covers, and its deny and ask rules as
 * written, its catch-all included, are restated at the end of each of them.
 * Of two keys that only partly overlap, the one that restricts the other is
 * written last, so it decides the tools both match and no others (see
 * `orderLastMatchKeys`). Where each restricts the other, the earlier one's
 * deny rules are restated at the end of the later one where that holds a
 * looser rule they overlap, which reaches the later key's other tools too (see
 * `restatePartialDenies`). Its ask rules are not: at the end of a key an ask
 * could override a deny another key gives one of those tools, so an overridden
 * ask is only warned about, as is a deny when both keys are in
 * `<target>.permission`, whose order the author chose. Where one cannot follow
 * the other as it should, because of the keys it covers, all its rules are
 * restated into it. A restated ask never decides an input more loosely than
 * the deny it could override there for one of the key's tools: it is restated
 * as a deny where the `*` key's catch-all denies the tools of the key the
 * source key does not match, or where a key whose asks are not restated denies
 * some of its inputs. Every key whose rules this changes, other than through
 * the `*` key's own rules, is named in a warning.
 *
 * `<target>.permission` (`overridePermission`) replaces the keys it names
 * before this step, so their rules are restated too, and its `*` key's
 * restrictions are restated beside the shared `*` key's ones. An override key
 * is not reordered within itself: the restated rules are added at its end (a
 * bare action string stays one when nothing is restated into it), and a deny
 * of its own that overlaps a restated ask is moved after it, as above. An
 * override `*` key is kept exactly as written.
 */
export function orderLastMatchPermission({
  sharedPermission,
  overridePermission = {},
  toolTarget,
  respellIntegerLikeKeys = true,
  actionOnlyKeys = new Set(),
  matchedName = (key) => key,
  restatedPatterns = ({ pattern }) => [pattern],
  areUnrelated = () => false,
  yields,
  patternLabel = ({ pattern }) => pattern,
  isWithoutNotice,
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
  /**
   * The name the tool matches a key's tools by, when it is not the key:
   * OpenCode 2.x evaluates `bash` as `shell`, so `s*` covers it there.
   */
  matchedName?: (key: string) => string;
  /**
   * The patterns a restriction of another key is restated under in `key`, for
   * a key whose inputs the tool writes in another form (OpenCode 2.x's
   * `webfetch` URLs).
   */
  restatedPatterns?: (params: {
    key: string;
    pattern: string;
    action: PermissionAction;
  }) => readonly string[];
  /**
   * Whether two keys whose names overlap have nothing to do with each other,
   * so that neither restricts the other.
   */
  areUnrelated?: (left: string, right: string) => boolean;
  /**
   * Whether the author did not write the key, so that where it and another key
   * each restrict the other, the authored one decides the tools both match.
   */
  yields?: (key: string) => boolean;
  /** How a warning names a written pattern, where the author wrote another one. */
  patternLabel?: (params: { key: string; pattern: string }) => string;
  /**
   * Whether the author did not write the key, or it matches no tool: its place
   * is nothing to act on, and is not reported.
   */
  isWithoutNotice?: (key: string) => boolean;
  logger?: Logger;
}): Record<string, PermissionValue> {
  const ownValue = (
    map: Record<string, PermissionValue>,
    key: string,
  ): PermissionValue | undefined => (Object.hasOwn(map, key) ? map[key] : undefined);
  const sharedAllTools = ownValue(sharedPermission, ALL_TOOLS_PERMISSION_CATEGORY);
  const overrideAllTools = ownValue(overridePermission, ALL_TOOLS_PERMISSION_CATEGORY);
  const globsOverlap = createGlobsOverlap();
  const resultMap: Record<string, PermissionValue> = {};
  const respelled: string[] = [];
  const movedInKey: string[] = [];
  // Spread so an override key keeps the shared key's place, as before.
  const permission: Record<string, PermissionValue> = {
    ...sharedPermission,
    ...overridePermission,
  };
  const keys = Object.keys(permission);
  const { keysBeforeAllTools } = orderAllToolsKeyFirst(keys);
  const catchAll = allToolsCatchAllRestriction(overrideAllTools ?? sharedAllTools);
  const { movedBefore } = orderBroadKeysFirst(keys, matchedName);
  const { orderedKeys, isForced, swapped } = orderLastMatchKeys({
    permission,
    keepsOrder: (earlier, later) => writtenInOrder(overridePermission, earlier, later),
    areUnrelated,
    yields,
    matchedName,
    globsOverlap,
  });
  const keysOverlap = (left: string, right: string): boolean =>
    globsOverlap(matchedName(left), matchedName(right)) && !areUnrelated(left, right);
  const coversExactly = (broad: string, narrow: string): boolean =>
    opencodeWildcardCovers({
      broad: matchedName(broad),
      narrow: matchedName(narrow),
      ignoreCase: false,
    });
  const written: RestrictionSource[] = [];
  const restatedFrom: RestatedKey[] = [];
  const partialOverlaps: PartialOverlap[] = [];
  const respell = (key: string, rules: PermissionValue): PermissionValue => {
    if (!respellIntegerLikeKeys || typeof rules === "string") return rules;
    const { entries, moved } = orderIntegerLikeRestrictionsLast({
      entries: Object.entries(rules),
      respell: true,
      globsOverlap,
    });
    for (const pattern of moved) {
      const label = `${key}: ${pattern}`;
      if (!respelled.includes(label)) respelled.push(label);
    }
    return Object.fromEntries(entries);
  };
  for (const key of orderedKeys) {
    const value = permission[key]!;
    const earlier = written.filter((other) => keysOverlap(other.key, key));
    const sources = earlier.filter(
      (other) => keyCovers(matchedName(other.key), matchedName(key)) || isForced(other.key, key),
    );
    const partlyOverlapping = earlier.filter((other) => !sources.includes(other));
    const restate = (from: readonly RestrictionSource[], others: readonly RestrictionSource[]) =>
      restatedFromEarlierKeys({
        key,
        value,
        sources: from,
        partlyOverlapping: others,
        writtenBeforeAllTools: keysBeforeAllTools.includes(key),
        allToolsDenies: catchAll === "deny",
        coversExactly,
        restatedPatterns: (pattern, action) => restatedPatterns({ key, pattern, action }),
        globsOverlap,
      });
    const restated = restate(sources, partlyOverlapping);
    const otherSources = sources.filter((other) => other.key !== ALL_TOOLS_PERMISSION_CATEGORY);
    // What the key would be with the `*` key's rules alone, as before other
    // wildcard keys were ordered, to tell whether the other keys changed it.
    const fromAllToolsOnly =
      otherSources.length === 0 && partlyOverlapping.length === 0
        ? restated
        : restate(
            sources.filter((other) => other.key === ALL_TOOLS_PERMISSION_CATEGORY),
            [],
          );
    let result: PermissionValue;
    // The key as written, with the denies of partly overlapping keys as well.
    let final: PermissionValue;
    let changedByOtherKeys: boolean;
    if (actionOnlyKeys.has(key)) {
      const fold = (from: RestatedRules) =>
        foldIntoActionOnlyKey({
          key,
          value,
          restrictions: from.restrictions,
          catchAll: from.actionOnlyCatchAll,
        });
      result = fold(restated);
      final = result;
      changedByOtherKeys = !sameRules(result, fold(fromAllToolsOnly));
    } else {
      const ordered = orderKey({
        key,
        value,
        overridden: Object.hasOwn(overridePermission, key),
        restrictions: withCatchAll(restated),
        globsOverlap,
        toolTarget,
        logger,
      });
      movedInKey.push(
        ...uniq(ordered.moved.map((pattern) => `${key}: ${patternLabel({ key, pattern })}`)),
      );
      changedByOtherKeys =
        ordered.restatedInto !== undefined &&
        !sameRules(
          ordered.restatedInto.restated,
          restateInKey({
            rules: ordered.restatedInto.rules,
            restrictions: withCatchAll(fromAllToolsOnly),
            globsOverlap,
          }),
        );
      result = ordered.written === undefined ? value : respell(key, ordered.written);
      const partial = restatePartialDenies({
        value: ordered.written ?? value,
        partlyOverlapping,
        keepsAuthoredOrder: (other) => writtenInOrder(overridePermission, other, key),
        globsOverlap,
      });
      final = partial.restated === undefined ? result : respell(key, partial.restated);
      partialOverlaps.push(...partial.overlaps.map((overlap) => ({ key, ...overlap })));
    }
    if (changedByOtherKeys) {
      restatedFrom.push({
        key,
        sources: otherSources.map((other) => other.key),
        partial: otherSources
          .filter((other) => !coversExactly(other.key, key))
          .map((other) => other.key),
        raised: restated.raised.filter(
          (pattern) => typeof result !== "string" && result[pattern] === "deny",
        ),
      });
    }
    resultMap[key] = final;
    written.push(
      describeWrittenKey({
        key,
        position: written.length,
        shared: ownValue(sharedPermission, key),
        override: ownValue(overridePermission, key),
        authored: value,
        written: result,
        denies: final,
      }),
    );
  }
  const allTools = overrideAllTools ?? sharedAllTools;
  warnAboutReordering({
    toolTarget,
    keysBeforeAllTools: isAllToolsMoveNotable({
      permission,
      keysBeforeAllTools,
      allTools,
      globsOverlap,
    })
      ? keysBeforeAllTools
      : [],
    allTools,
    sharedHasAllTools: sharedAllTools !== undefined,
    catchAll,
    movedInKey,
    respelled,
    ...withoutUnnoticed({
      movedBefore,
      behindBlockKeys: swapped.filter(
        ([looser, stricter]) =>
          Object.hasOwn(overridePermission, looser) && !Object.hasOwn(overridePermission, stricter),
      ),
      isWithoutNotice,
    }),
    restatedFrom,
    partialOverlaps,
    logger,
  });
  return resultMap;
}

/** What there is to report about the place of keys, without those nothing is said about. */
function withoutUnnoticed({
  movedBefore,
  behindBlockKeys,
  isWithoutNotice = () => false,
}: {
  movedBefore: ReadonlyMap<string, string[]>;
  behindBlockKeys: ReadonlyArray<[blockKey: string, sharedKey: string]>;
  isWithoutNotice?: ((key: string) => boolean) | undefined;
}): {
  movedBefore: Map<string, string[]>;
  behindBlockKeys: Array<[blockKey: string, sharedKey: string]>;
} {
  const isReported = (key: string): boolean => !isWithoutNotice(key);
  const moved = [...movedBefore]
    .filter(([key]) => isReported(key))
    .map(([key, passed]): [string, string[]] => [key, passed.filter(isReported)])
    .filter(([, passed]) => passed.length > 0);
  return {
    movedBefore: new Map(moved),
    behindBlockKeys: behindBlockKeys.filter(([, sharedKey]) => isReported(sharedKey)),
  };
}

/**
 * Whether writing the `*` key before the keys it was written after changes a
 * decision, other than through a rule restated for it: with nothing looser than
 * those keys' rules it decides the same first, its catch-all restated. An
 * import writes such an order itself.
 */
function isAllToolsMoveNotable({
  permission,
  keysBeforeAllTools,
  allTools,
  globsOverlap,
}: {
  permission: Record<string, PermissionValue>;
  keysBeforeAllTools: readonly string[];
  allTools: PermissionValue | undefined;
  globsOverlap: (left: string, right: string) => boolean;
}): boolean {
  return (
    allTools !== undefined &&
    keysBeforeAllTools.some((key) =>
      restrictsMore({ value: permission[key]!, other: allTools, globsOverlap }),
    )
  );
}

/** A key as written, as the later keys it overlaps see it; see `describeWrittenKey`. */
type RestrictionSource = {
  key: string;
  /** Its place in the written order. */
  position: number;
  /** Its deny and ask patterns, each once with its strictest action, its catch-all left out. */
  restrictions: Array<[string, PermissionAction]>;
  /** Its own catch-all deny or ask, as written. */
  catchAll: PermissionAction | undefined;
  /** Whether the key's own catch-all is a deny as authored. */
  deniesAll: boolean;
  /** Every pattern it denies as written, its catch-all included. */
  denies: string[];
};

/** The rules to restate at the end of a key; see `restatedFromEarlierKeys`. */
type RestatedRules = {
  restrictions: Array<[string, PermissionAction]>;
  catchAll: PermissionAction | undefined;
  actionOnlyCatchAll: PermissionAction | undefined;
  /** The ask patterns restated as denies, so as not to override a deny. */
  raised: string[];
};

/** A key whose rules restating another wildcard key's rules changed, for the warning. */
type RestatedKey = {
  key: string;
  /** The keys other than `*` restated into it. */
  sources: string[];
  /** Those of `sources` that do not match every tool the key matches. */
  partial: string[];
  raised: string[];
};

/**
 * Whether `<target>.permission` holds both keys, `earlier` first: the author
 * wrote them in the order the tool reads them. A key the shared block has too
 * takes its place there, so the override order can differ from the written one.
 */
function writtenInOrder(
  overridePermission: Record<string, PermissionValue>,
  earlier: string,
  later: string,
): boolean {
  const keys = Object.keys(overridePermission);
  return keys.includes(earlier) && keys.indexOf(earlier) < keys.indexOf(later);
}

/** What an earlier key's rules meet in a later key it only partly overlaps, for the warning. */
type PartialOverlap = {
  /** The later key. */
  key: string;
  source: string;
  /** The deny patterns of `source` restated in `key`. */
  restated: string[];
  /** The deny and ask patterns of `source` a looser rule of `key` still overrides. */
  overridden: string[];
};

function stricterOf(
  left: PermissionAction | undefined,
  right: PermissionAction | undefined,
): PermissionAction | undefined {
  return right !== undefined && isStricterAction({ action: right, existing: left }) ? right : left;
}

/**
 * A key as written, for the keys written after it: its deny and ask rules
 * as written (not those of a shared key `<target>.permission` replaced), so
 * those restated into it go on to the keys it covers, and an ask a later deny
 * of its own overrides (the `*` key's catch-all restated into a key written
 * before it) is a deny, as it decides there. The `*` key's are taken from its
 * shared and override value, as before other keys were restated. A key's
 * catch-all deny or ask is its own as written; the catch-all a key merely
 * took from the `*` key is not passed on, since the `*` key's catch-all is
 * the default the later keys override.
 */
function describeWrittenKey({
  key,
  position,
  shared,
  override,
  authored,
  written,
  denies,
}: {
  key: string;
  position: number;
  shared: PermissionValue | undefined;
  override: PermissionValue | undefined;
  authored: PermissionValue;
  /**
   * The key without the denies restated from the keys it only partly overlaps:
   * those are not passed on, since a key they reach takes them from there.
   */
  written: PermissionValue;
  /** The key as written, those denies included. */
  denies: PermissionValue;
}): RestrictionSource {
  const ownCatchAll = allToolsCatchAllRestriction(authored);
  const rules = typeof denies === "string" ? { [CATCH_ALL_PATTERN]: denies } : denies;
  return {
    key,
    position,
    restrictions:
      key === ALL_TOOLS_PERMISSION_CATEGORY
        ? collectAllToolsRestrictions({ shared, override })
        : collectAllToolsRestrictions({ shared: undefined, override: written }),
    catchAll:
      ownCatchAll === undefined
        ? undefined
        : stricterOf(ownCatchAll, allToolsCatchAllRestriction(written)),
    deniesAll: ownCatchAll === "deny",
    denies: Object.keys(rules).filter((pattern) => rules[pattern] === "deny"),
  };
}

/**
 * A key's rules with the deny rules of the earlier keys it only partly
 * overlaps restated at its end, where one of its looser rules would override
 * them for the tools both match (`restated`, `undefined` when none does). The
 * later key cannot be narrowed to the tools the earlier one leaves out, so a
 * restated deny applies to all of its tools. An earlier key's catch-all is
 * restated only as authored, not one it took from the `*` key, which is the
 * default this key overrides. `overlaps` names what was restated and what a
 * looser rule still overrides: every ask, and the denies of a key
 * `keepsAuthoredOrder` accepts.
 */
function restatePartialDenies({
  value,
  partlyOverlapping,
  keepsAuthoredOrder,
  globsOverlap,
}: {
  value: PermissionValue;
  partlyOverlapping: readonly RestrictionSource[];
  keepsAuthoredOrder: (key: string) => boolean;
  globsOverlap: (left: string, right: string) => boolean;
}): { restated: PermissionValue | undefined; overlaps: Array<Omit<PartialOverlap, "key">> } {
  const rules = typeof value === "string" ? { [CATCH_ALL_PATTERN]: value } : value;
  const entries = Object.entries(rules);
  const isOverridden = (pattern: string, action: PermissionAction): boolean => {
    const own = entries.findIndex(
      ([existing, existingAction]) =>
        existing === pattern && !isStricterAction({ action, existing: existingAction }),
    );
    return entries.some(
      ([existing, existingAction], index) =>
        index > own &&
        isStricterAction({ action, existing: existingAction }) &&
        globsOverlap(pattern, existing),
    );
  };
  const denies = new Set<string>();
  const overlaps: Array<Omit<PartialOverlap, "key">> = [];
  for (const source of partlyOverlapping) {
    const catchAll = source.deniesAll ? "deny" : source.catchAll === undefined ? undefined : "ask";
    const overridden = withCatchAll({ restrictions: source.restrictions, catchAll }).filter(
      ([pattern, action]) => isOverridden(pattern, action),
    );
    if (overridden.length === 0) continue;
    const isRestated = (action: PermissionAction): boolean =>
      action === "deny" && !keepsAuthoredOrder(source.key);
    const restated = overridden.filter(([, action]) => isRestated(action));
    for (const [pattern] of restated) denies.add(pattern);
    overlaps.push({
      source: source.key,
      restated: restated.map(([pattern]) => pattern),
      overridden: overridden.filter(([, action]) => !isRestated(action)).map(([p]) => p),
    });
  }
  if (denies.size === 0) return { restated: undefined, overlaps };
  return {
    restated: Object.fromEntries([
      ...entries.filter(([pattern]) => !denies.has(pattern)),
      ...[...denies].map((pattern) => [pattern, "deny"] as const),
    ]),
    overlaps,
  };
}

/** Whether two values write the same rules in the same order. */
function sameRules(left: PermissionValue, right: PermissionValue): boolean {
  const entries = (value: PermissionValue) =>
    typeof value === "string" ? value : Object.entries(value);
  return isDeepStrictEqual(entries(left), entries(right));
}

/**
 * The rules of the keys written before `key` to restate at its end
 * (`sources`: the keys that cover it, and those moved before it from after
 * it): their pattern-specific deny and ask rules, each pattern once with its
 * strictest action, and the strictest of their catch-all denies and asks.
 * Canonically the stricter rule wins whatever its key, so every one of them
 * is restated, except the catch-all of the all-tools `*` key, which is the
 * documented OpenCode default the later keys override: it is restated only
 * into a key written before the `*` key, which yielded to it there. A key the
 * tool collapses to a single action (`actionOnlyCatchAll`) also takes that
 * catch-all when it has no catch-all of its own, since the inputs its
 * patterns leave out fall through to it.
 *
 * A restated ask is matched after every rule of the keys written before
 * `key`, so it is restated as a deny where it could override one for a tool
 * of `key`: the `*` key's catch-all deny, for the tools of `key` a source
 * that does not cover it exactly (case-sensitively) does not match, unless
 * that catch-all is restated into `key` itself; and a deny of a key that
 * only partly overlaps `key` and so restates nothing into it
 * (`partlyOverlapping`), written after the source, or anywhere when the
 * source does not cover `key` exactly. The deny rules of the sources are
 * restated after the asks, and those of `key` itself are moved after them.
 */
function restatedFromEarlierKeys({
  key,
  value,
  sources,
  partlyOverlapping,
  writtenBeforeAllTools,
  allToolsDenies,
  coversExactly,
  restatedPatterns,
  globsOverlap,
}: {
  key: string;
  value: PermissionValue;
  sources: readonly RestrictionSource[];
  /** The keys written before `key` that overlap it without being `sources`. */
  partlyOverlapping: readonly RestrictionSource[];
  writtenBeforeAllTools: boolean;
  /** Whether the `*` key's catch-all is a deny. */
  allToolsDenies: boolean;
  /** Whether a key matches every tool another matches, case-sensitively. */
  coversExactly: (broad: string, narrow: string) => boolean;
  /** The patterns of `key` a restriction's pattern is restated under. */
  restatedPatterns: (pattern: string, action: PermissionAction) => readonly string[];
  globsOverlap: (left: string, right: string) => boolean;
}): RestatedRules {
  const restrictions = new Map<string, PermissionAction>();
  const raised = new Set<string>();
  let catchAll: PermissionAction | undefined;
  let actionOnlyCatchAll: PermissionAction | undefined;
  const hasOwnCatchAll = typeof value === "string" || Object.hasOwn(value, CATCH_ALL_PATTERN);
  for (const source of sources) {
    const exact = coversExactly(source.key, key);
    const overridable = partlyOverlapping
      .filter((other) => !exact || other.position > source.position)
      .flatMap((other) => other.denies);
    const restatedAction = (pattern: string, action: PermissionAction): PermissionAction => {
      if (action !== "ask") return action;
      const deniedElsewhere =
        (!exact && allToolsDenies && !writtenBeforeAllTools) ||
        overridable.some((deny) => globsOverlap(deny, pattern));
      if (!deniedElsewhere) return action;
      raised.add(pattern);
      return "deny";
    };
    const restated = source.restrictions.flatMap(([pattern, action]) =>
      restatedPatterns(pattern, action).map((written) => [written, action] as const),
    );
    for (const [pattern, action] of restated) {
      restrictions.set(
        pattern,
        stricterOf(restrictions.get(pattern), restatedAction(pattern, action))!,
      );
    }
    if (source.catchAll === undefined) continue;
    const sourceCatchAll = restatedAction(CATCH_ALL_PATTERN, source.catchAll);
    const isAllTools = source.key === ALL_TOOLS_PERMISSION_CATEGORY;
    if (!isAllTools || writtenBeforeAllTools) catchAll = stricterOf(catchAll, sourceCatchAll);
    if (!isAllTools || writtenBeforeAllTools || !hasOwnCatchAll) {
      actionOnlyCatchAll = stricterOf(actionOnlyCatchAll, sourceCatchAll);
    }
  }
  return { restrictions: [...restrictions], catchAll, actionOnlyCatchAll, raised: [...raised] };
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
}: {
  key: string;
  value: PermissionValue;
  restrictions: Array<[string, PermissionAction]>;
  /** The catch-all deny or ask to fold in, as `restatedFromEarlierKeys` decides it. */
  catchAll: PermissionAction | undefined;
}): PermissionValue {
  const rules = typeof value === "string" ? { [CATCH_ALL_PATTERN]: value } : value;
  const folded: Record<string, PermissionAction> = { ...rules };
  let changed = false;
  for (const [pattern, action] of withCatchAll({ restrictions, catchAll })) {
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
  movedBefore,
  allTools,
  sharedHasAllTools,
  catchAll,
  movedInKey,
  respelled,
  restatedFrom,
  partialOverlaps,
  behindBlockKeys,
  logger,
}: {
  toolTarget: string;
  keysBeforeAllTools: string[];
  /** Each key moved before the keys it covers that it was written after; see `orderBroadKeysFirst`. */
  movedBefore: ReadonlyMap<string, string[]>;
  /** The `*` key written: the override one, else the shared one. */
  allTools: PermissionValue | undefined;
  sharedHasAllTools: boolean;
  catchAll: PermissionAction | undefined;
  movedInKey: string[];
  respelled: string[];
  restatedFrom: readonly RestatedKey[];
  partialOverlaps: readonly PartialOverlap[];
  /** The keys of `<target>.permission` with the shared keys written after them; see `orderLastMatchKeys`. */
  behindBlockKeys: ReadonlyArray<[blockKey: string, sharedKey: string]>;
  logger?: Logger | undefined;
}): void {
  const quoteAll = (values: readonly string[]): string =>
    values.map((value) => quoteValueForWarning(value)).join(", ");
  const movedKeys = [...movedBefore].filter(([key]) => key !== ALL_TOOLS_PERMISSION_CATEGORY);
  if (movedKeys.length > 0) {
    logger?.warn(
      `${toolTarget} applies the last matching rule across keys, so the permission key(s) ${movedKeys
        .map(([key, passed]) => `${quoteValueForWarning(key)} (written after ${quoteAll(passed)})`)
        .join(
          ", ",
        )} were written before the narrower keys they match instead, where their allow rules no longer override those keys' deny or ask rules, and their deny and ask rules were restated at the end of those keys, where they decide what they did before.`,
    );
  }
  if (restatedFrom.length > 0) {
    const described = restatedFrom.map(({ key, sources, partial, raised }) => {
      const details = [
        ...(sources.length > 0 ? [`from ${quoteAll(sources)}`] : []),
        ...(partial.length > 0 ? [`${quoteAll(partial)} not matching all of its tools`] : []),
        ...(raised.length > 0 ? [`ask pattern(s) ${quoteAll(raised)} restated as deny`] : []),
      ];
      return `${quoteValueForWarning(key)}${details.length > 0 ? ` (${details.join("; ")})` : ""}`;
    });
    logger?.warn(
      `${toolTarget} applies the last matching rule across keys, so the deny and ask rules of broader permission keys were restated at the end of the keys they match, where the stricter rule wins as it does in the rulesync permissions: ${described.join(", ")}. A rule restated from a key that does not match all of a key's tools applies to its other tools too, and an ask that could override a deny for one of them is restated as a deny. Narrow the broader key to let a narrower key's looser rules apply.`,
    );
  }
  if (behindBlockKeys.length > 0) {
    logger?.warn(
      `${toolTarget} applies the last matching rule across keys, so for the tools both keys match, these shared permission keys, which are stricter, were written after the ${toolTarget}.permission ones and decide: ${behindBlockKeys
        .map(
          ([blockKey, sharedKey]) =>
            `${quoteValueForWarning(sharedKey)} after ${quoteValueForWarning(blockKey)}`,
        )
        .join(
          ", ",
        )}. State the shared key in ${toolTarget}.permission too, before the other one, to let that one decide.`,
    );
  }
  const describePartial = (patternsOf: (overlap: PartialOverlap) => string[]): string =>
    partialOverlaps
      .filter((overlap) => patternsOf(overlap).length > 0)
      .map(
        (overlap) =>
          `${quoteAll(patternsOf(overlap))} of ${quoteValueForWarning(overlap.source)} in ${quoteValueForWarning(overlap.key)}`,
      )
      .join(", ");
  const partlyRestated = describePartial(({ restated }) => restated);
  if (partlyRestated !== "") {
    logger?.warn(
      `${toolTarget} applies the last matching rule across keys, so a looser rule of a later permission key would override the deny rules of an earlier one for the tools both match. These deny patterns were restated at the end of the later key, where they deny its other tools too: ${partlyRestated}. Narrow the two keys so that they no longer overlap, or so that only one of them restricts the other.`,
    );
  }
  const partlyOverridden = describePartial(({ overridden }) => overridden);
  if (partlyOverridden !== "") {
    logger?.warn(
      `${toolTarget} applies the last matching rule across keys, so for the tools both keys match, a looser rule of a later permission key overrides these deny/ask patterns of an earlier one: ${partlyOverridden}. Narrow the two keys so that they no longer overlap, or, in ${toolTarget}.permission, write the stricter one last.`,
    );
  }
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
}): {
  written: Record<string, PermissionAction> | undefined;
  moved: string[];
  /** The key's rules and what restating gave them, for a key other than `*`. */
  restatedInto?: {
    rules: Record<string, PermissionAction>;
    restated: Record<string, PermissionAction>;
  };
} {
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
  const restatedInto = { rules, restated };
  if (overridden) {
    return { written: restated === rules ? undefined : restated, moved: [], restatedInto };
  }
  const inKey = orderKeyRestrictionsLast({ entries: Object.entries(restated), globsOverlap });
  return { written: Object.fromEntries(inKey.entries), moved: inKey.moved, restatedInto };
}

/** An array-index-like key, which JavaScript (and so JSON) objects list before every other key. */
export function isIntegerLikeKey(key: string): boolean {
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
export function restateInKey({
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
