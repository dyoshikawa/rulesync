import { z } from "zod/mini";

import { OPENHANDS_AGENTS_DIR_PATH } from "../../constants/openhands-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { FrontmatterMarkdownToolSubagent } from "./frontmatter-markdown-subagent.js";
import type { ToolSubagentSettablePaths } from "./tool-subagent.js";

// OpenHands file-based agent frontmatter. `name` falls back to the file name
// upstream but rulesync always writes it. The remaining keys are the
// documented optional fields; unknown keys pass through so newer OpenHands
// releases keep round-tripping. `permission_mode` is checked here because
// OpenHands refuses to load an agent whose value is not one of the three modes.
// @see https://docs.openhands.dev/sdk/guides/agent-file-based
// @see https://github.com/OpenHands/software-agent-sdk/blob/v1.65.0/openhands-sdk/openhands/sdk/subagent/schema.py
const OpenhandsSubagentFrontmatterSchema = z.looseObject({
  name: z.string(),
  description: z.optional(z.string()),
  model: z.optional(z.string()),
  color: z.optional(z.string()),
  tools: z.optional(z.union([z.string(), z.array(z.string())])),
  skills: z.optional(z.union([z.string(), z.array(z.string())])),
  max_iteration_per_run: z.optional(z.number()),
  max_budget_per_run: z.optional(z.number()),
  permission_mode: z.optional(z.enum(["always_confirm", "never_confirm", "confirm_risky"])),
  profile_store_dir: z.optional(z.string()),
});

type OpenhandsSubagentFrontmatter = z.infer<typeof OpenhandsSubagentFrontmatterSchema>;

/**
 * OpenHands file-based agent: a Markdown file with YAML frontmatter under
 * `.openhands/agents/` (project) or `~/.openhands/agents/` (user). Keys under
 * the `openhands:` section of a rulesync subagent (`tools`, `model`, `skills`,
 * `max_iteration_per_run`, `permission_mode`, ...) are copied into the
 * frontmatter verbatim.
 */
export class OpenhandsSubagent extends FrontmatterMarkdownToolSubagent<OpenhandsSubagentFrontmatter> {
  static getSettablePaths(_options: { global?: boolean } = {}): ToolSubagentSettablePaths {
    // Same relative path in both scopes; global mode resolves it under the
    // home directory (`~/.openhands/agents/`).
    return {
      relativeDirPath: OPENHANDS_AGENTS_DIR_PATH,
    };
  }

  protected static override getToolTarget(): ToolTarget {
    return "openhands";
  }

  protected static override getFrontmatterSchema() {
    return OpenhandsSubagentFrontmatterSchema;
  }
}
