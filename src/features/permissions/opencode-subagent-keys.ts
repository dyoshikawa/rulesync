import type { PermissionAction } from "../../types/permissions.js";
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

/** Whether two values hold the same rules in the same order, a bare action being one on `*`. */
function sameRules(left: PermissionValue, right: PermissionValue): boolean {
  const entries = (value: PermissionValue): string =>
    JSON.stringify(
      Object.entries(typeof value === "string" ? { [CATCH_ALL_PATTERN]: value } : value),
    );
  return entries(left) === entries(right);
}

/**
 * What an imported map says about the canonical `agent` category: the key it
 * is read from and its rules, and which keys give nothing else.
 *
 * It is the key that gates subagent launches. A key generate writes beside it
 * is a copy when it says the same, and the tool's own otherwise. Such a key
 * alone, as an earlier rulesync wrote it, is read as `agent` too, except for
 * the rules looser than the all-tools catch-all, which gates launches there and
 * which they do not lift (MiMo Code's `task` is about its task list): then the
 * key stays the tool's own, and `agent` gets its other restrictions only.
 */
export function readSubagentRules(
  permission: Record<string, PermissionValue>,
  subagentKeys: SubagentKeys,
): {
  agentKey: string | undefined;
  rules: Record<string, PermissionAction>;
  isTakenUp: (key: string) => boolean;
} {
  const agentKey = subagentKeys.find((key) => Object.hasOwn(permission, key));
  if (agentKey === undefined) return { agentKey, rules: {}, isTakenUp: () => false };
  const value = permission[agentKey]!;
  const all = typeof value === "string" ? { [CATCH_ALL_PATTERN]: value } : value;
  const floor =
    allToolsCatchAllRestriction(
      lookupOwn({ record: permission, key: ALL_TOOLS_PERMISSION_CATEGORY }),
    ) ?? "ask";
  const rules =
    agentKey === subagentKeys[0]
      ? all
      : Object.fromEntries(
          Object.entries(all).filter(
            ([, action]) => !isStricterAction({ action: floor, existing: action }),
          ),
        );
  const isWhole = Object.keys(rules).length === Object.keys(all).length;
  return {
    agentKey,
    rules,
    isTakenUp: (key) =>
      (key === agentKey && isWhole) ||
      (key !== agentKey && subagentKeys.includes(key) && sameRules(permission[key]!, value)),
  };
}
