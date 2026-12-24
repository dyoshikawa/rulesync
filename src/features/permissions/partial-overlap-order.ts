import { isPermissionAction, type PermissionAction } from "../../types/permissions.js";
import { isRecord } from "../../utils/type-guards.js";
import { keyCovers, strictlyCovers } from "./all-tools-key-order.js";
import type { OpencodeFamilyPermissionValue as PermissionValue } from "./opencode-family-action-only.js";
import { ALL_TOOLS_PERMISSION_CATEGORY, CATCH_ALL_PATTERN } from "./shell-command-categories.js";
import { isStricterAction } from "./single-action-collapse.js";

/** Whether `value` is a permission key's rules: an action, or a map of them. */
export function isPermissionValue(value: unknown): value is PermissionValue {
  return (
    isPermissionAction(value) || (isRecord(value) && Object.values(value).every(isPermissionAction))
  );
}

/** Whether `value` has a rule stricter than one of `other`'s that it overlaps. */
export function restrictsMore({
  value,
  other,
  globsOverlap,
}: {
  value: PermissionValue;
  other: PermissionValue;
  globsOverlap: (left: string, right: string) => boolean;
}): boolean {
  const rulesOf = (rules: PermissionValue): Array<[string, PermissionAction]> =>
    Object.entries(typeof rules === "string" ? { [CATCH_ALL_PATTERN]: rules } : rules);
  return rulesOf(value).some(([pattern, action]) =>
    rulesOf(other).some(
      ([otherPattern, existing]) =>
        isStricterAction({ action, existing }) && globsOverlap(pattern, otherPattern),
    ),
  );
}

/**
 * The keys in the order a tool that applies the last matching rule across
 * keys has to read them: each key before the ones it covers (see
 * `orderBroadKeysFirst`), and of two wildcard keys that only partly overlap
 * (`github_*` and `*_search`), the one whose rules restrict the other's last.
 * The order of the shared block says nothing about which of the two should
 * win, and this way the stricter rule decides exactly the tools both match.
 * Two such keys keep their order where each restricts the other, so that no
 * order suits both (a key that `yields` comes first then), and where `keepsOrder` says the author chose it. Their
 * rules are compared as authored: what a key only takes from the `*` key is a
 * default, and no reason to override another key's rules.
 *
 * A pair whose order would contradict that of the pairs before it is left out.
 * `isForced` tells whether that wrote `other` before `key` against the order
 * they should have, so that the caller has to make up for it.
 */
export function orderLastMatchKeys({
  permission,
  keepsOrder,
  areUnrelated,
  yields = () => false,
  matchedName,
  globsOverlap,
}: {
  permission: Record<string, PermissionValue>;
  keepsOrder: (earlier: string, later: string) => boolean;
  /** Whether a key gives way to an authored one; see `orderLastMatchPermission`. */
  yields?: ((key: string) => boolean) | undefined;
  /** Whether two keys have nothing to do with each other; see `orderLastMatchPermission`. */
  areUnrelated: (left: string, right: string) => boolean;
  matchedName: (key: string) => string;
  globsOverlap: (left: string, right: string) => boolean;
}): {
  orderedKeys: string[];
  isForced: (other: string, key: string) => boolean;
  /** The pairs of keys written the other way round, the one that restricts the other last. */
  swapped: Array<[looser: string, stricter: string]>;
} {
  const keys = Object.keys(permission);
  /** The keys each key has to be written after. */
  const awaited = new Map(
    keys.map((key) => [
      key,
      new Set(
        keys.filter(
          (other) => other !== key && strictlyCovers(matchedName(other), matchedName(key)),
        ),
      ),
    ]),
  );
  const awaits = (key: string, other: string, seen = new Set<string>()): boolean => {
    if (key === other) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return [...awaited.get(key)!].some((next) => awaits(next, other, seen));
  };
  const dropped: Array<[earlier: string, later: string]> = [];
  const swapped: Array<[looser: string, stricter: string]> = [];
  const write = (earlier: string, later: string): boolean => {
    if (awaits(earlier, later)) {
      dropped.push([earlier, later]);
      return false;
    }
    awaited.get(later)!.add(earlier);
    return true;
  };
  const wildcards = keys.filter(
    (key) => key !== ALL_TOOLS_PERMISSION_CATEGORY && /[*?]/.test(matchedName(key)),
  );
  for (const [index, earlier] of wildcards.entries()) {
    for (const later of wildcards.slice(index + 1)) {
      const [left, right] = [matchedName(earlier), matchedName(later)];
      if (areUnrelated(earlier, later) || !globsOverlap(left, right)) continue;
      if (keyCovers(left, right) || keyCovers(right, left)) continue;
      const [first, second] = [permission[earlier]!, permission[later]!];
      const secondRestricts = restrictsMore({ value: second, other: first, globsOverlap });
      const firstRestricts = restrictsMore({ value: first, other: second, globsOverlap });
      if (firstRestricts && !secondRestricts && !keepsOrder(earlier, later)) {
        if (write(later, earlier)) swapped.push([later, earlier]);
      } else if (firstRestricts && yields(later) && !yields(earlier)) {
        write(later, earlier);
      } else if (firstRestricts || secondRestricts) {
        write(earlier, later);
      }
    }
  }
  const remaining = [...keys];
  const ordered = new Set<string>();
  while (remaining.length > 0) {
    const index = remaining.findIndex((key) =>
      [...awaited.get(key)!].every((other) => ordered.has(other)),
    );
    ordered.add(remaining.splice(Math.max(index, 0), 1)[0]!);
  }
  const orderedKeys = [...ordered];
  return {
    orderedKeys,
    swapped,
    isForced: (other, key) =>
      orderedKeys.indexOf(other) < orderedKeys.indexOf(key) &&
      dropped.some(([earlier, later]) => earlier === key && later === other),
  };
}
