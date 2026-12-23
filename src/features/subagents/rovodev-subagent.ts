import { join } from "node:path";

import { ROVODEV_DIR, ROVODEV_SUBAGENTS_DIR_PATH } from "../../constants/rovodev-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import * as v from "../../utils/valibot.js";
import { FrontmatterMarkdownToolSubagent } from "./frontmatter-markdown-subagent.js";
import type { ToolSubagentSettablePaths } from "./tool-subagent.js";

const RovodevSubagentFrontmatterSchema = v.looseObject({
  name: v.string(),
  description: v.optional(v.string()),
});

type RovodevSubagentFrontmatter = v.InferOutput<typeof RovodevSubagentFrontmatterSchema>;

/**
 * Rovo Dev CLI subagents: markdown with YAML frontmatter plus body (system prompt).
 *
 * - **Project:** `.rovodev/subagents/*.md`
 * - **User:** `~/.rovodev/subagents/*.md` (same relative path under home when syncing with `--global`)
 *
 * Optional frontmatter fields such as `tools` are preserved under the rulesync `rovodev` key on round-trip.
 *
 * @see https://support.atlassian.com/rovo/docs/use-subagents-in-rovo-dev-cli/
 */
export class RovodevSubagent extends FrontmatterMarkdownToolSubagent<RovodevSubagentFrontmatter> {
  /** The user-level config directory; Rovo CLI reads `~/.rovo/`. */
  protected static readonly globalConfigDir: string = ROVODEV_DIR;

  // The home-directory root is applied by the processor in global mode, so
  // only the config directory name differs between the scopes.
  static getSettablePaths({
    global = false,
  }: { global?: boolean } = {}): ToolSubagentSettablePaths {
    return {
      relativeDirPath: global
        ? join(this.globalConfigDir, "subagents")
        : ROVODEV_SUBAGENTS_DIR_PATH,
    };
  }

  protected static override getToolTarget(): ToolTarget {
    return "rovodev";
  }

  protected static override getFrontmatterSchema() {
    return RovodevSubagentFrontmatterSchema;
  }
}
