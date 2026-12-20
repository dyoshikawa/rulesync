import { ROVO_DIR } from "../../constants/rovodev-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { RovodevCommand } from "./rovodev-command.js";

/**
 * Saved prompts for **Rovo CLI** (`rovo`), the successor to Rovo Dev CLI.
 * They keep Rovo Dev's `prompts.yml` manifest and per-prompt content files, so
 * this reuses {@link RovodevCommand}; only the user directory moves to
 * `~/.rovo/` (`~/.rovo/prompts.yml` and `~/.rovo/prompts/<name>.md`), which
 * Rovo CLI reads in place of `~/.rovodev/`. The target is global-only.
 *
 * @see https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta
 */
export class RovoCommand extends RovodevCommand {
  protected static override readonly globalConfigDir = ROVO_DIR;
  protected static override readonly toolTarget: ToolTarget = "rovo";
  protected static override readonly displayName = "Rovo CLI";
}
