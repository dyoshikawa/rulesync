import * as v from "../utils/valibot.js";
import { PerTargetFeaturesValueSchema } from "./features.js";
import type { PerTargetFeaturesValue } from "./features.js";
import {
  DEPRECATED_TOOL_TARGET_ALIAS_NAMES,
  resolveToolTargetAliasesInList,
} from "./tool-target-aliases.js";
import { ALL_TOOL_TARGET_TUPLES } from "./tool-target-tuples.js";

// A tool exists iff at least one feature supports it, so the master list is the
// union of every feature's tuple — no separately-maintained literal to drift.
// The union type is preserved via the explicit annotation so `v.picklist` still
// infers a literal `ToolTarget`.
type AllToolTarget = (typeof ALL_TOOL_TARGET_TUPLES)[number][number];

export const ALL_TOOL_TARGETS: readonly [AllToolTarget, ...AllToolTarget[]] = [
  ...new Set(ALL_TOOL_TARGET_TUPLES.flat()),
] as [AllToolTarget, ...AllToolTarget[]];

export const ALL_TOOL_TARGETS_WITH_WILDCARD = [...ALL_TOOL_TARGETS, "*"] as const;

export const ToolTargetSchema = v.picklist(ALL_TOOL_TARGETS);

export type ToolTarget = v.InferOutput<typeof ToolTargetSchema>;

export const PACKAGING_TOOL_TARGETS = [
  "antigravity-plugin",
  "augmentcode-plugin",
  "claudecode-plugin",
  "codexcli-plugin",
  "commandcode-plugin",
  "copilotcli-plugin",
  "devin-plugin",
  "gitlabduo-plugin",
  "kimi-code-plugin",
  "vibe-plugin",
  "zcode-plugin",
] as const satisfies readonly ToolTarget[];

export const ToolTargetsSchema = v.array(ToolTargetSchema);

export type ToolTargets = v.InferOutput<typeof ToolTargetsSchema>;

// `RulesyncTargetsSchema` is the legacy array-form schema. Used widely by
// frontmatter parsers for rules / commands / mcp / subagents / skills,
// which only accept the array form.
// Deprecated target aliases (`grokcli`) are accepted and rewritten to their
// replacement in place, so every reader of a parsed `targets` list only ever
// sees current target names. The cast keeps the parsed type free of aliases:
// `v.transform` changes the value, not the inferred type.
const CanonicalRulesyncTargetsSchema = v.array(v.picklist(ALL_TOOL_TARGETS_WITH_WILDCARD));
export const RulesyncTargetsSchema = v.pipe(
  v.array(v.picklist([...ALL_TOOL_TARGETS_WITH_WILDCARD, ...DEPRECATED_TOOL_TARGET_ALIAS_NAMES])),
  v.transform((names) => resolveToolTargetAliasesInList({ names })),
) as unknown as typeof CanonicalRulesyncTargetsSchema;

export type RulesyncTargets = v.InferOutput<typeof RulesyncTargetsSchema>;

// `RulesyncConfigTargetsSchema` is the union (array | object) used for
// `root.targets` inside `rulesync.jsonc`. The object form mirrors the
// per-target object form of `features`: the keys declare which tools to
// target, and the values carry the per-tool feature configuration.
// NOTE: The key schema is `v.string()` rather than `v.picklist(...)`: unknown
// target names (and the `*` key) are rejected at runtime by
// `Config#validateObjectFormTargetKeys`, which throws with a descriptive
// message listing the valid targets.
const RulesyncConfigTargetsObjectSchema = v.record(v.string(), PerTargetFeaturesValueSchema);
export const RulesyncConfigTargetsSchema = v.union([
  RulesyncTargetsSchema,
  RulesyncConfigTargetsObjectSchema,
]);

// The schema infers `Record<string, ...>` (non-partial); we override
// with `Partial<Record<ToolTarget, ...>>` so callers can supply just the
// subset of targets they care about, and so typos are caught at compile
// time.
export type RulesyncConfigTargetsObject = Partial<Record<ToolTarget, PerTargetFeaturesValue>>;

export type RulesyncConfigTargets = RulesyncTargets | RulesyncConfigTargetsObject;

/**
 * Type guard: returns true when `root.targets` is in the per-target object form.
 */
export const isRulesyncConfigTargetsObject = (
  value: RulesyncConfigTargets,
): value is RulesyncConfigTargetsObject => {
  return !Array.isArray(value);
};

/**
 * Whether a rulesync file's `targets` selects `toolTarget`: a missing list or
 * a `*` entry selects every tool, otherwise the tool must be listed.
 */
export function isTargetedByTargets({
  targets,
  toolTarget,
}: {
  targets: readonly string[] | undefined;
  toolTarget: ToolTarget;
}): boolean {
  if (!targets) {
    return true;
  }
  return targets.includes("*") || targets.includes(toolTarget);
}
