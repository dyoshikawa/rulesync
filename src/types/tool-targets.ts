import { z } from "zod/mini";

import { PerTargetFeaturesValueSchema } from "./features.js";
import type { PerTargetFeaturesValue } from "./features.js";
import {
  DEPRECATED_TOOL_TARGET_ALIAS_NAMES,
  resolveToolTargetAliasesInList,
} from "./tool-target-aliases.js";
import { ALL_TOOL_TARGET_TUPLES } from "./tool-target-tuples.js";

// A tool exists iff at least one feature supports it, so the master list is the
// union of every feature's tuple — no separately-maintained literal to drift.
// The union type is preserved via the explicit annotation so `z.enum` still
// infers a literal `ToolTarget`.
type AllToolTarget = (typeof ALL_TOOL_TARGET_TUPLES)[number][number];

export const ALL_TOOL_TARGETS: readonly [AllToolTarget, ...AllToolTarget[]] = [
  ...new Set(ALL_TOOL_TARGET_TUPLES.flat()),
] as [AllToolTarget, ...AllToolTarget[]];

export const ALL_TOOL_TARGETS_WITH_WILDCARD = [...ALL_TOOL_TARGETS, "*"] as const;

export const ToolTargetSchema = z.enum(ALL_TOOL_TARGETS);

export type ToolTarget = z.infer<typeof ToolTargetSchema>;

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

export const ToolTargetsSchema = z.array(ToolTargetSchema);

export type ToolTargets = z.infer<typeof ToolTargetsSchema>;

// `RulesyncTargetsSchema` is the legacy array-form schema. Used widely by
// frontmatter parsers for rules / commands / mcp / subagents / skills,
// which only accept the array form.
// Deprecated target aliases (`grokcli`) are accepted and rewritten to their
// replacement in place, so every reader of a parsed `targets` list only ever
// sees current target names. The cast keeps the parsed type free of aliases:
// `z.overwrite` changes the value, not the inferred type.
const CanonicalRulesyncTargetsSchema = z.array(z.enum(ALL_TOOL_TARGETS_WITH_WILDCARD));
export const RulesyncTargetsSchema = z
  .array(z.enum([...ALL_TOOL_TARGETS_WITH_WILDCARD, ...DEPRECATED_TOOL_TARGET_ALIAS_NAMES]))
  .check(
    z.overwrite((names) => resolveToolTargetAliasesInList({ names })),
  ) as unknown as typeof CanonicalRulesyncTargetsSchema;

export type RulesyncTargets = z.infer<typeof RulesyncTargetsSchema>;

// `RulesyncConfigTargetsSchema` is the union (array | object) used for
// `root.targets` inside `rulesync.jsonc`. The object form mirrors the
// per-target object form of `features`: the keys declare which tools to
// target, and the values carry the per-tool feature configuration.
// NOTE: We use `z.string()` for the key schema (not `z.enum(...)`) for the
// same reason as `RulesyncFeaturesSchema`: `z.record(z.enum(...))` requires
// ALL enum members to be present. Unknown target names (and the `*` key) are
// rejected at runtime by `Config#validateObjectFormTargetKeys`, which throws
// with a descriptive message listing the valid targets.
const RulesyncConfigTargetsObjectSchema = z.record(z.string(), PerTargetFeaturesValueSchema);
export const RulesyncConfigTargetsSchema = z.union([
  RulesyncTargetsSchema,
  RulesyncConfigTargetsObjectSchema,
]);

// The Zod schema infers `Record<string, ...>` (non-partial); we override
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
