import { isDeepStrictEqual } from "node:util";

import { isPermissionAction, type PermissionAction } from "../../types/permissions.js";
import { structuredValuesEquivalent } from "../../utils/content-equivalence.js";
import type { Logger } from "../../utils/logger.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { isRecord } from "../../utils/type-guards.js";
import { restateAllToolsRestrictionsLast } from "./last-match-restate.js";
import {
  collapseActionOnlyPermission,
  OPENCODE_FAMILY_ACTION_ONLY_PERMISSION_KEYS,
  type OpencodeFamilyPermissionValue as PermissionValue,
} from "./opencode-family-action-only.js";
import { CATCH_ALL_PATTERN } from "./shell-command-categories.js";

/** A key's value as OpenCode reads it: an action, or patterns mapped to actions. */
function asPermissionValue(value: unknown): PermissionValue | undefined {
  if (isPermissionAction(value)) return value;
  if (!isRecord(value)) return undefined;
  const rules: Record<string, PermissionAction> = {};
  for (const [pattern, action] of Object.entries(value)) {
    if (isPrototypePollutionKey(pattern) || !isPermissionAction(action)) return undefined;
    rules[pattern] = action;
  }
  return rules;
}

/** The key a `tools` toggle sets: OpenCode reads `write` and `patch` as `edit`. */
function toolToggleKey(tool: string): string {
  return tool === "write" || tool === "patch" ? "edit" : tool;
}

/**
 * An agent's `tools` and `permission` as OpenCode 1.x merges them, in order:
 * each `tools` toggle becomes its key's `allow` or `deny`, then `permission`
 * is assigned over that map, so a key both state keeps the place `tools`
 * gave it. OpenCode 2.x turns the toggles into rules of their own, placed
 * before the `permission` ones (`raisedToV2`), so a toggle still decides the
 * inputs a patterned `permission` entry of its key leaves out: it is kept as
 * that entry's catch-all. `undefined` when a value is not one OpenCode reads
 * (or a key is a prototype key), so the agent is left as written.
 *
 * @see https://github.com/anomalyco/opencode/blob/v1.19.6/packages/core/src/v1/config/agent.ts
 */
function mergeAgentRules({
  toggles,
  permission,
  raisedToV2,
}: {
  toggles: Array<[string, boolean]>;
  permission: Record<string, unknown>;
  raisedToV2: boolean;
}): Map<string, PermissionValue> | undefined {
  const merged = new Map<string, PermissionValue>();
  for (const [tool, enabled] of toggles) {
    merged.set(toolToggleKey(tool), enabled ? "allow" : "deny");
  }
  for (const [key, value] of Object.entries(permission)) {
    const rules = asPermissionValue(value);
    if (isPrototypePollutionKey(key) || rules === undefined) return undefined;
    const toggle = merged.get(key);
    merged.set(
      key,
      raisedToV2 &&
        typeof toggle === "string" &&
        typeof rules !== "string" &&
        !Object.hasOwn(rules, CATCH_ALL_PATTERN)
        ? { [CATCH_ALL_PATTERN]: toggle, ...rules }
        : rules,
    );
  }
  return merged;
}

/**
 * An OpenCode 1.x-style agent's `tools` and `permission` (OpenCode 1.x, MiMo
 * Code and Kilo agents, and the V1 fields OpenCode 2.x raises into its
 * `permissions` array), written so the strictest rule wins under OpenCode's
 * last-match-wins evaluation, as the permissions feature writes the config's
 * `permission` (see `restateAllToolsRestrictionsLast`): broad keys before the
 * narrower keys they match, their deny and ask rules restated at the end of
 * those keys, and each key's deny and ask rules after the looser rules of the
 * key they overlap, with a warning for each move.
 *
 * An agent whose rules are in that order already is left as it is. Otherwise
 * `tools` is kept as written when the merged rules keep its keys first, in
 * order, with their actions; if not, its toggles are written into
 * `permission` and `tools` is dropped, since OpenCode reads `tools` before
 * `permission` and no `permission` key could be placed before them (always
 * for `raisedToV2`, whose fields become one ordered array anyway). A key
 * written as a bare action stays one when nothing is restated into it, and a
 * key OpenCode 1.x accepts a single action for is collapsed to its strictest
 * one when a restated rule would give it patterns (`collapseActionOnlyKeys`).
 * Values OpenCode does not read leave the agent as it is.
 */
export function orderOpencodeAgentPermission({
  tools,
  permission,
  toolTarget,
  source,
  raisedToV2,
  logger,
}: {
  tools: unknown;
  permission: unknown;
  toolTarget: string;
  /** The agent, as the warnings name it (`opencodev1 subagent "reviewer.md"`). */
  source: string;
  /** Whether the fields are raised into an OpenCode 2.x `permissions` array. */
  raisedToV2: boolean;
  logger?: Logger | undefined;
}): { tools: unknown; permission: unknown } {
  const authored = { tools, permission };
  const read = readAgentRules({ tools, permission, raisedToV2 });
  if (read === undefined) return authored;
  const { permissionMap, toggles, merged } = read;

  const restated = restateAllToolsRestrictionsLast({
    sharedPermission: Object.fromEntries(
      [...merged].map(([key, value]) => [
        key,
        typeof value === "string" ? { [CATCH_ALL_PATTERN]: value } : value,
      ]),
    ),
    toolTarget,
    actionOnlyKeys: OPENCODE_FAMILY_ACTION_ONLY_PERMISSION_KEYS,
    source,
    logger,
  });
  const written = new Map<string, PermissionValue>(
    Object.entries(restated).map(([key, value]) => [
      key,
      asAuthoredShape({ key, value, authored: merged.get(key), toolTarget, raisedToV2, logger }),
    ]),
  );
  if (
    structuredValuesEquivalent({
      expected: [...written],
      existing: [...merged],
      orderedKeyPaths: [[]],
    })
  ) {
    return authored;
  }

  const toggleKeys = [...new Set(toggles.map(([tool]) => toolToggleKey(tool)))];
  const writtenKeys = [...written.keys()];
  const keepsTools = toggleKeys.every(
    (key, index) =>
      writtenKeys[index] === key &&
      (Object.hasOwn(permissionMap, key) || written.get(key) === merged.get(key)),
  );
  if (keepsTools && !raisedToV2) {
    return {
      tools,
      permission: permissionAfterTools({ permission, permissionMap, written }),
    };
  }
  if (!raisedToV2 && toggles.length > 0) {
    logger?.warn(
      `${source}: ${toolTarget} reads an agent's "tools" before its "permission", in key order, and applies the last matching rule, so the "tools" toggles were written into "permission" instead, where the stricter rule wins.`,
    );
  }
  const otherTools = Object.entries(tools ?? {}).filter(([, value]) => typeof value !== "boolean");
  return {
    tools: otherTools.length > 0 ? Object.fromEntries(otherTools) : undefined,
    permission: Object.fromEntries(written),
  };
}

/**
 * The agent's `permission` as a map, its `tools` toggles, and both merged
 * (see `mergeAgentRules`), or `undefined` for an agent left as written: one
 * with nothing to order, or with a value OpenCode does not read.
 */
function readAgentRules({
  tools,
  permission,
  raisedToV2,
}: {
  tools: unknown;
  permission: unknown;
  raisedToV2: boolean;
}):
  | {
      permissionMap: Record<string, unknown>;
      toggles: Array<[string, boolean]>;
      merged: Map<string, PermissionValue>;
    }
  | undefined {
  const permissionMap =
    permission === undefined
      ? {}
      : isPermissionAction(permission)
        ? { [CATCH_ALL_PATTERN]: permission }
        : isRecord(permission)
          ? permission
          : undefined;
  if (permissionMap === undefined || (tools !== undefined && !isRecord(tools))) return undefined;
  const toggles = Object.entries(tools ?? {}).filter(
    (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
  );
  const merged = mergeAgentRules({ toggles, permission: permissionMap, raisedToV2 });
  if (merged === undefined || merged.size === 0) return undefined;
  return { permissionMap, toggles, merged };
}

/**
 * A key's ordered value in the shape it was authored in: a bare action stays
 * one when nothing was restated into it, and otherwise a key OpenCode 1.x
 * accepts a single action for is collapsed to its strictest one (OpenCode 2.x
 * takes patterns for those keys too).
 */
function asAuthoredShape({
  key,
  value,
  authored,
  toolTarget,
  raisedToV2,
  logger,
}: {
  key: string;
  value: PermissionValue;
  authored: PermissionValue | undefined;
  toolTarget: string;
  raisedToV2: boolean;
  logger?: Logger | undefined;
}): PermissionValue {
  if (typeof authored !== "string" || typeof value === "string") return value;
  if (isDeepStrictEqual(value, { [CATCH_ALL_PATTERN]: authored })) return authored;
  return raisedToV2
    ? value
    : collapseActionOnlyPermission({ toolName: toolTarget, category: key, value, logger });
}

/**
 * The ordered `permission` keys, without the `tools` keys before them, for
 * an agent whose `tools` is kept as written: a bare action stays one, and no
 * `permission` is written for an agent that had none.
 */
function permissionAfterTools({
  permission,
  permissionMap,
  written,
}: {
  permission: unknown;
  permissionMap: Record<string, unknown>;
  written: ReadonlyMap<string, PermissionValue>;
}): unknown {
  const next = Object.fromEntries(
    [...written].filter(([key]) => Object.hasOwn(permissionMap, key)),
  );
  if (
    typeof permission === "string" &&
    isDeepStrictEqual(next, { [CATCH_ALL_PATTERN]: permission })
  ) {
    return permission;
  }
  return permission === undefined && Object.keys(next).length === 0 ? undefined : next;
}
