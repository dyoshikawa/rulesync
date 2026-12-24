import { isDeepStrictEqual } from "node:util";

import type { PermissionAction } from "../../types/permissions.js";
import type { Logger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { allToolsCatchAllRestriction } from "./all-tools-key-order.js";
import type { OpencodeFamilyPermissionValue as PermissionValue } from "./opencode-family-action-only.js";
import { ALL_TOOLS_PERMISSION_CATEGORY, CATCH_ALL_PATTERN } from "./shell-command-categories.js";
import { isStricterAction } from "./single-action-collapse.js";

/**
 * The native keys the canonical `agent` category is written under: first the
 * one the tool asks for when it launches a subagent, then any other it reads.
 */
export type SubagentKeys = readonly [string, ...string[]];

/** `rules` with every action looser than `floor` raised to it. */
function atLeast(
  rules: Record<string, PermissionAction>,
  floor: PermissionAction,
): Record<string, PermissionAction> {
  return Object.fromEntries(
    Object.entries(rules).map(([pattern, action]) => [
      pattern,
      isStricterAction({ action: floor, existing: action }) ? floor : action,
    ]),
  );
}

/** Whether `key` has a rule looser than the all-tools catch-all deny or ask. */
function liftsAllTools(permission: Record<string, PermissionValue>, key: string): boolean {
  const catchAll = allToolsCatchAllRestriction(
    lookupOwn({ record: permission, key: ALL_TOOLS_PERMISSION_CATEGORY }),
  );
  const value = permission[key]!;
  const rules = typeof value === "string" ? { [CATCH_ALL_PATTERN]: value } : value;
  return catchAll !== undefined && !sameRules(atLeast(rules, catchAll), rules);
}

/** Whether two values hold the same rules in the same order, a bare action being one on `*`. */
function sameRules(left: PermissionValue, right: PermissionValue): boolean {
  const entries = (value: PermissionValue): unknown =>
    Object.entries(typeof value === "string" ? { "*": value } : value);
  return isDeepStrictEqual(entries(left), entries(right));
}

/**
 * Canonical `agent` rules under each of the tool's subagent keys. Where a fork
 * launches subagents under a key of its own, beside `task` (MiMo Code's
 * `actor`), a rule looser than the all-tools catch-all does not lift it there:
 * that key is what lets a subagent start, and rulesync has not loosened it
 * before.
 */
export function toSubagentRules({
  rules,
  allTools,
  subagentKeys,
  toolTarget,
  logger,
}: {
  rules: Record<string, PermissionAction>;
  /** The `*` key written: the override one, else the shared one. */
  allTools: PermissionValue | undefined;
  subagentKeys: SubagentKeys;
  toolTarget: string;
  logger?: Logger | undefined;
}): Array<[string, Record<string, PermissionAction>]> {
  const [launchKey, ...otherKeys] = subagentKeys;
  const catchAll = allToolsCatchAllRestriction(allTools);
  if (otherKeys.length === 0 || catchAll === undefined) {
    return subagentKeys.map((key) => [key, rules]);
  }
  const restricted = atLeast(rules, catchAll);
  if (!sameRules(restricted, rules)) {
    logger?.warn(
      `${toolTarget} launches subagents under the "${launchKey}" permission, where "agent" rules looser than the all-tools "*": "${catchAll}" were written as "${catchAll}". Set ${toolTarget}.permission.${launchKey} to loosen it.`,
    );
  }
  return [[launchKey, restricted], ...otherKeys.map((key): [string, typeof rules] => [key, rules])];
}

/**
 * Which keys of an imported map are the canonical `agent` category: `agentKey`
 * holds its rules, and `isCopy` tells a key generate writes beside it, which
 * says the same. That is the key that gates subagent launches, or another one
 * the file has alone, as an earlier rulesync wrote it. A launch key looser than
 * the all-tools catch-all is left out: `toSubagentRules` would not write it
 * again, so it stays the tool's own.
 */
export function readSubagentKeys(
  permission: Record<string, PermissionValue>,
  subagentKeys: SubagentKeys,
): { agentKey: string | undefined; isCopy: (key: string) => boolean } {
  const [launchKey, ...otherKeys] = subagentKeys;
  const agentKey = subagentKeys.find(
    (key) =>
      Object.hasOwn(permission, key) &&
      !(otherKeys.length > 0 && key === launchKey && liftsAllTools(permission, key)),
  );
  return {
    agentKey,
    isCopy: (key) =>
      agentKey !== undefined &&
      subagentKeys.indexOf(key) > subagentKeys.indexOf(agentKey) &&
      sameRules(permission[key]!, permission[agentKey]!),
  };
}
