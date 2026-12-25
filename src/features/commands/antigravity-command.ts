import * as v from "../../utils/valibot.js";

// looseObject preserves unknown keys during parsing
const AntigravityWorkflowFrontmatterSchema = v.looseObject({
  trigger: v.optional(v.string()),
  turbo: v.optional(v.boolean()),
});

// looseObject preserves unknown keys during parsing
export const AntigravityCommandFrontmatterSchema = v.looseObject({
  description: v.optional(v.string()),
  // Support for workflow-specific configuration
  ...AntigravityWorkflowFrontmatterSchema.entries,
});

export type AntigravityCommandFrontmatter = v.InferOutput<
  typeof AntigravityCommandFrontmatterSchema
>;
