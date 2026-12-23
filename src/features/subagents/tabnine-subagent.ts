import { TABNINE_AGENTS_DIR_PATH } from "../../constants/tabnine-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import * as v from "../../utils/valibot.js";
import { FrontmatterMarkdownToolSubagent } from "./frontmatter-markdown-subagent.js";
import type {
  ToolSubagentFromRulesyncSubagentParams,
  ToolSubagentSettablePaths,
} from "./tool-subagent.js";

// Tabnine CLI subagent frontmatter. `name` and `description` are required by
// the tool; the remaining keys are the documented optional fields. Unknown keys
// pass through so newer Tabnine releases keep round-tripping.
// @see https://docs.tabnine.com/main/getting-started/tabnine-cli/features/subagents
const TabnineSubagentFrontmatterSchema = v.looseObject({
  name: v.string(),
  description: v.string(),
  /** "local" (default) runs inside the CLI; "remote" delegates to a Tabnine cloud agent. */
  kind: v.optional(v.string()),
  /** Built-in tool names the subagent may use; omitted = every tool. */
  tools: v.optional(v.array(v.string())),
  model: v.optional(v.string()),
  /** Sampling temperature, 0.0-2.0. */
  temperature: v.optional(v.number()),
  /** Maximum agent turns (Tabnine default: 15). */
  max_turns: v.optional(v.number()),
  /** Wall-clock budget in minutes (Tabnine default: 5). */
  timeout_mins: v.optional(v.number()),
});

type TabnineSubagentFrontmatter = v.InferOutput<typeof TabnineSubagentFrontmatterSchema>;

/**
 * Tabnine CLI subagent: a Markdown file with YAML frontmatter under
 * `.tabnine/agent/agents/` (project) or `~/.tabnine/agent/agents/` (user).
 * Tabnine only loads these when `experimental.enableAgents` is `true` in its
 * settings; rulesync writes the files and leaves that flag to the user.
 */
export class TabnineSubagent extends FrontmatterMarkdownToolSubagent<TabnineSubagentFrontmatter> {
  static getSettablePaths(_options: { global?: boolean } = {}): ToolSubagentSettablePaths {
    return {
      relativeDirPath: TABNINE_AGENTS_DIR_PATH,
    };
  }

  protected static override getToolTarget(): ToolTarget {
    return "tabnine";
  }

  protected static override getFrontmatterSchema() {
    return TabnineSubagentFrontmatterSchema;
  }

  protected static override toToolFrontmatter({
    rulesyncSubagent,
    logger,
  }: Pick<
    ToolSubagentFromRulesyncSubagentParams,
    "rulesyncSubagent" | "logger"
  >): TabnineSubagentFrontmatter {
    const rulesyncFrontmatter = rulesyncSubagent.getFrontmatter();

    // Tabnine refuses to load an agent without a non-empty description, so a
    // canonical subagent that omits one gets a minimal fallback (the way the
    // Cline adapter does) rather than a file the tool would not load or an
    // error that aborts every other target's generation.
    return this.withRequiredDescription({
      frontmatter: {
        name: rulesyncFrontmatter.name,
        description: rulesyncFrontmatter.description,
        ...this.getToolSection({ rulesyncSubagent, logger }),
      },
      toolLabel: "Tabnine CLI",
      requiredBy: "Tabnine",
      relativeFilePath: rulesyncSubagent.getRelativeFilePath(),
      logger,
    }) as TabnineSubagentFrontmatter;
  }
}
