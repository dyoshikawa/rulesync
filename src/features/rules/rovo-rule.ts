import { ROVO_DIR, ROVO_PRODUCT_NAME, ROVO_TOOL_TARGET } from "../../constants/rovodev-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { RovodevRule } from "./rovodev-rule.js";

/**
 * Rule generator for **Rovo CLI** (`rovo`), the successor to Rovo Dev CLI. Its
 * migration guide moves the personal settings folder from `~/.rovodev` to
 * `~/.rovo` and copies `AGENTS.md` across, so user memory is
 * `~/.rovo/AGENTS.md`. The target is global-only: Atlassian has not documented
 * which project folder Rovo CLI reads, so project output stays with `rovodev`.
 *
 * @see https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta
 */
export class RovoRule extends RovodevRule {
  protected static override readonly globalConfigDir = ROVO_DIR;
  protected static override readonly toolTarget: ToolTarget = ROVO_TOOL_TARGET;
  protected static override readonly displayName = ROVO_PRODUCT_NAME;
}
