import * as v from "../utils/valibot.js";
import {
  DEPRECATED_TOOL_TARGET_ALIAS_NAMES,
  resolveToolTargetAlias,
} from "./tool-target-aliases.js";
import { ALL_TOOL_TARGETS } from "./tool-targets.js";

/**
 * Fetch command targets for specifying file format interpretation
 * - "rulesync": rulesync format with frontmatter containing targets, description, etc.
 * - Tool targets: interpreted as tool-specific format (e.g., claudecode, cursor)
 */
const ALL_FETCH_TARGETS = ["rulesync", ...ALL_TOOL_TARGETS] as const;

const CanonicalFetchTargetSchema = v.picklist(ALL_FETCH_TARGETS);

// A deprecated target alias (`grokcli`) is accepted and rewritten to its
// replacement; the cast keeps the parsed type free of aliases.
export const FetchTargetSchema = v.pipe(
  v.picklist([...ALL_FETCH_TARGETS, ...DEPRECATED_TOOL_TARGET_ALIAS_NAMES]),
  v.transform((name) => resolveToolTargetAlias({ name })),
) as unknown as typeof CanonicalFetchTargetSchema;

export type FetchTarget = v.InferOutput<typeof FetchTargetSchema>;
