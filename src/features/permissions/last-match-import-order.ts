import { isPermissionAction, type PermissionAction } from "../../types/permissions.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import type { Logger } from "../../utils/logger.js";
import { warnWithFallback } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isRecord } from "../../utils/type-guards.js";
import { allToolsCatchAllRestriction, keyCovers, raiseToAtLeast } from "./all-tools-key-order.js";
import type { OpencodeFamilyPermissionValue as PermissionValue } from "./opencode-family-action-only.js";
import { createGlobsOverlap } from "./opencode-overlap-glob.js";
import type { PermissionCategoryScope } from "./rulesync-permissions.js";
import { ALL_TOOLS_PERMISSION_CATEGORY, CATCH_ALL_PATTERN } from "./shell-command-categories.js";
import { isStricterAction } from "./single-action-collapse.js";

function isPermissionValue(value: unknown): value is PermissionValue {
  return (
    isPermissionAction(value) || (isRecord(value) && Object.values(value).every(isPermissionAction))
  );
}

/** The catch-all deny or ask of a category's rules, if they are rules at all. */
function catchAllRestriction(value: unknown): PermissionAction | undefined {
  return isPermissionValue(value) ? allToolsCatchAllRestriction(value) : undefined;
}

function hasLooserRule(value: unknown, action: PermissionAction): boolean {
  if (!isPermissionValue(value)) return false;
  const actions = typeof value === "string" ? [value] : Object.values(value);
  return actions.some((existing) => isStricterAction({ action, existing }));
}

/** Whether one key comes before another in `keys`, when both are there. */
function createPrecedes(keys: readonly string[]): (earlier: string, later: string) => boolean {
  const position = new Map(keys.map((key, index) => [key, index]));
  return (earlier, later) => {
    const from = position.get(earlier);
    const to = position.get(later);
    return from !== undefined && to !== undefined && from < to;
  };
}

/**
 * `keys` in their order, except that the keys `mustPrecede` puts before
 * another one (a relation without cycles) are written right before it when
 * they come later.
 */
function orderKeys(
  keys: readonly string[],
  mustPrecede: (earlier: string, later: string) => boolean,
): string[] {
  const ordered = new Set<string>();
  const write = (key: string): void => {
    if (ordered.has(key)) return;
    for (const other of keys) {
      if (other !== key && !ordered.has(other) && mustPrecede(other, key)) write(other);
    }
    ordered.add(key);
  };
  for (const key of keys) write(key);
  return [...ordered];
}

function inOrder(
  record: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(keys.map((key) => [key, record[key]]));
}

/** `keys` in the order `reference` has them, the ones it does not have last. */
function sortKeysBy(keys: readonly string[], reference: readonly string[]): string[] {
  const position = new Map(reference.map((key, index) => [key, index]));
  const positionOf = (key: string): number => position.get(key) ?? reference.length;
  return keys.toSorted((left, right) => positionOf(left) - positionOf(right));
}

/**
 * A category's rules in the document's order, except that a pattern goes
 * before each stricter one it overlaps that the tool's file has after it,
 * and that therefore overrides it there. Moving a looser pattern earlier only
 * makes the rules stricter, so an order in the file that loosens them is not
 * taken over.
 */
function keepOverriddenPatternsFirst({
  rules,
  imported,
  restrictions,
  known,
}: {
  rules: unknown;
  imported: unknown;
  /** Whether a pattern's place matters, as the later one of a pair. */
  restrictions: (pattern: string) => boolean;
  /** The file's order as generate writes it, which is no change of the user's. */
  known: unknown;
}): unknown {
  if (!isRecord(rules) || !isPermissionValue(rules)) return rules;
  if (!isRecord(imported) || !isPermissionValue(imported)) return rules;
  const globsOverlap = createGlobsOverlap();
  const patterns = Object.keys(rules);
  const precedes = createPrecedes(patterns);
  const precedesInFile = createPrecedes(Object.keys(imported));
  const isKnown = createPrecedes(isRecord(known) ? Object.keys(known) : []);
  // A looser pattern before a stricter one has no cycle, whatever the orders.
  const isLooser = (left: string, right: string): boolean =>
    isStricterAction({ action: rules[right]!, existing: rules[left] });
  const isOverriddenInFile = (earlier: string, later: string): boolean =>
    restrictions(later) &&
    isLooser(earlier, later) &&
    precedesInFile(earlier, later) &&
    !isKnown(earlier, later) &&
    isStricterAction({ action: imported[later]!, existing: imported[earlier] }) &&
    globsOverlap(earlier, later);
  const isReordered = patterns.some((earlier) =>
    patterns.some((later) => precedes(later, earlier) && isOverriddenInFile(earlier, later)),
  );
  if (!isReordered) return rules;
  return inOrder(
    rules,
    orderKeys(
      patterns,
      (earlier, later) =>
        isOverriddenInFile(earlier, later) ||
        (precedes(earlier, later) && isLooser(earlier, later) && globsOverlap(earlier, later)),
    ),
  );
}

/** Whether `value` has a rule stricter than one of `other`'s that it overlaps. */
function restrictsMore({
  value,
  other,
  globsOverlap,
}: {
  value: unknown;
  other: unknown;
  globsOverlap: (left: string, right: string) => boolean;
}): boolean {
  if (!isPermissionValue(value) || !isPermissionValue(other)) return false;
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
 * The keys of the tool's own block in the order the document has them, with
 * two exceptions. A key the catch-all deny or ask of a later `*` key
 * overrides, in the file or in the document, goes before that `*` key. And of
 * two wildcard keys that only partly overlap, the one the file has later goes
 * later when that only makes the block stricter: its rules restrict the other
 * key's and not the other way round. Where each restricts the other no order
 * is stricter than the document's, which stays (generate warns about the
 * rules it overrides).
 */
function orderBlockKeys({
  permission,
  existingKeys,
  nativeKeys,
}: {
  permission: Record<string, unknown>;
  existingKeys: readonly string[];
  nativeKeys: readonly string[];
}): Record<string, unknown> {
  const globsOverlap = createGlobsOverlap();
  const keys = sortKeysBy(Object.keys(permission), existingKeys);
  const precedes = createPrecedes(keys);
  const precedesInFile = createPrecedes(nativeKeys);
  const isWildcard = (key: string): boolean => /[*?]/.test(key);
  const allToolsRestrict =
    catchAllRestriction(permission[ALL_TOOLS_PERMISSION_CATEGORY]) !== undefined;
  const ordered = orderKeys(keys, (earlier, later) => {
    if (earlier === ALL_TOOLS_PERMISSION_CATEGORY) return false;
    if (later === ALL_TOOLS_PERMISSION_CATEGORY) {
      return allToolsRestrict && (precedes(earlier, later) || precedesInFile(earlier, later));
    }
    return (
      isWildcard(earlier) &&
      isWildcard(later) &&
      precedesInFile(earlier, later) &&
      globsOverlap(earlier, later) &&
      !keyCovers(earlier, later) &&
      !keyCovers(later, earlier) &&
      restrictsMore({ value: permission[later], other: permission[earlier], globsOverlap }) &&
      !restrictsMore({ value: permission[earlier], other: permission[later], globsOverlap })
    );
  });
  return inOrder(permission, ordered);
}

/**
 * The merged document with what the order of the tool's file decides kept, for
 * a tool that applies the last matching rule across keys and within each key
 * (OpenCode and its forks). The merge puts the imported values at the places
 * the document has them, so a rule the file overrides with a later one could
 * end up after that one and apply again. Therefore:
 *
 * - In a shared category, a pattern goes before the category's catch-all deny
 *   or ask that overrides it in the file. The catch-all is the only pattern
 *   whose place generate keeps there (see `orderLastMatchPermission`). In the
 *   tool's own block, whose patterns generate writes as they are, the same
 *   holds for every pattern.
 * - A category overridden by the catch-all of a later `*` key goes before the
 *   shared `*` category. One only the tool's block has cannot, since generate
 *   writes the block's keys after the shared ones: its rules are raised to
 *   that catch-all instead.
 * - The keys of the tool's block follow the file where that decides anything
 *   (see `orderBlockKeys`).
 *
 * Only an order that makes the document stricter is taken over: a restriction
 * the file overrides with a later allow stays as the document has it. That
 * also holds for the other targets, which read the shared categories too: they
 * ignore the order or sort by strictness or specificity, except the other
 * OpenCode-family ones, for which it is stricter as well.
 */
export function keepLastMatchOrder({
  document,
  existing,
  importedPermission,
  baseline,
  blockKey,
  nativeKeys,
  categoryScope,
  toolTarget,
  logger,
}: {
  document: Record<string, unknown>;
  existing: Record<string, unknown>;
  importedPermission: unknown;
  /** What a generate of the existing document reads back; see `mergeImportedJson`. */
  baseline: { full: unknown } | undefined;
  blockKey: string;
  /**
   * The keys of the tool's `permission` map in the order the tool reads them,
   * or `undefined` for a tool that does not decide by it.
   */
  nativeKeys: readonly string[] | undefined;
  categoryScope: (category: string) => PermissionCategoryScope;
  toolTarget: ToolTarget;
  logger?: Logger | undefined;
}): Record<string, unknown> {
  if (nativeKeys === undefined || !isRecord(document.permission) || !isRecord(importedPermission)) {
    return document;
  }
  const permissionOf = (block: unknown): Record<string, unknown> =>
    isRecord(block) && isRecord(block.permission) ? block.permission : {};
  const block = document[blockKey];
  const existingBlock = permissionOf(existing[blockKey]);
  let shared = document.permission;
  let scoped = permissionOf(block);
  const moved: string[] = [];

  for (const [category, imported] of Object.entries(importedPermission)) {
    if (!Object.hasOwn(shared, category)) continue;
    if (Object.hasOwn(scoped, categoryScope(category).overrideKey)) continue;
    const rules = keepOverriddenPatternsFirst({
      rules: shared[category],
      imported,
      restrictions: (pattern) => pattern === CATCH_ALL_PATTERN,
      known: isRecord(baseline?.full) ? baseline.full[category] : undefined,
    });
    if (rules === shared[category]) continue;
    shared = { ...shared, [category]: rules };
    moved.push(`the patterns of ${quoteValueForWarning(category)}`);
  }
  // The rules the file has under each block key, in the file's order.
  const importedByKey = new Map(
    Object.entries(importedPermission).map(([category, rules]) => [
      categoryScope(category).overrideKey,
      rules,
    ]),
  );
  scoped = Object.fromEntries(
    Object.entries(scoped).map(([key, value]) => {
      if (!isRecord(value)) return [key, value];
      const previous = Object.hasOwn(existingBlock, key) ? existingBlock[key] : undefined;
      const rules = isRecord(previous)
        ? inOrder(value, sortKeysBy(Object.keys(value), Object.keys(previous)))
        : value;
      return [
        key,
        keepOverriddenPatternsFirst({
          rules,
          imported: importedByKey.get(key) ?? value,
          restrictions: () => true,
          known: undefined,
        }),
      ];
    }),
  );

  const allTools = scoped[ALL_TOOLS_PERMISSION_CATEGORY] ?? shared[ALL_TOOLS_PERMISSION_CATEGORY];
  const catchAll = catchAllRestriction(allTools);
  const importedCatchAll = catchAllRestriction(importedPermission[ALL_TOOLS_PERMISSION_CATEGORY]);
  if (
    catchAll !== undefined &&
    importedCatchAll !== undefined &&
    Object.hasOwn(shared, ALL_TOOLS_PERMISSION_CATEGORY)
  ) {
    const overridden = new Set(
      nativeKeys
        .slice(0, Math.max(nativeKeys.indexOf(ALL_TOOLS_PERMISSION_CATEGORY), 0))
        .flatMap((key) => [key, ...categoryScope(key).foldedKeys]),
    );
    const categories = Object.keys(shared);
    const precedes = createPrecedes(categories);
    const late = categories.filter((category) => {
      const key = categoryScope(category).overrideKey;
      return (
        precedes(ALL_TOOLS_PERMISSION_CATEGORY, category) &&
        overridden.has(key) &&
        hasLooserRule(Object.hasOwn(scoped, key) ? scoped[key] : shared[category], catchAll)
      );
    });
    if (late.length > 0) {
      shared = inOrder(
        shared,
        orderKeys(
          categories,
          (earlier, later) => later === ALL_TOOLS_PERMISSION_CATEGORY && late.includes(earlier),
        ),
      );
      moved.push(late.map((category) => quoteValueForWarning(category)).join(", "));
    }
    const sharedKeys = new Set(categories.map((category) => categoryScope(category).overrideKey));
    scoped = Object.fromEntries(
      Object.entries(scoped).map(([key, value]) =>
        overridden.has(key) && !sharedKeys.has(key) && isPermissionValue(value)
          ? [key, raiseToAtLeast(value, importedCatchAll)]
          : [key, value],
      ),
    );
  }

  if (moved.length > 0) {
    warnWithFallback(
      logger,
      `Import from ${toolTarget}: the tool applies the last matching rule, so ${moved.join(" and ")} were moved before the catch-all "*" deny or ask that overrides them in its file. Comments inside a reordered block of .rulesync/permissions.jsonc are not kept.`,
    );
  }
  const result: Record<string, unknown> = { ...document, permission: shared };
  if (isRecord(block) && isRecord(block.permission)) {
    result[blockKey] = {
      ...block,
      permission: orderBlockKeys({
        permission: scoped,
        existingKeys: Object.keys(existingBlock),
        nativeKeys,
      }),
    };
  }
  return result;
}
