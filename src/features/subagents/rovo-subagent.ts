import { ROVO_DIR } from "../../constants/rovodev-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { RovodevSubagent } from "./rovodev-subagent.js";

/**
 * Subagent generator for **Rovo CLI** (`rovo`), the successor to Rovo Dev
 * CLI. Subagents keep Rovo Dev's Markdown format, so this reuses
 * {@link RovodevSubagent} and its `rovodev` frontmatter section; only the user
 * directory moves to `~/.rovo/subagents/`, which Rovo CLI reads in place of
 * `~/.rovodev/subagents/`. The target is global-only.
 *
 * @see https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta
 */
export class RovoSubagent extends RovodevSubagent {
  protected static override readonly globalConfigDir = ROVO_DIR;

  protected static override getToolTarget(): ToolTarget {
    return "rovo";
  }

  protected static override getSectionKey(): ToolTarget {
    return "rovodev";
  }
}
