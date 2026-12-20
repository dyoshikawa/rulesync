import { ROVO_DIR } from "../../constants/rovodev-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { RovodevSkill } from "./rovodev-skill.js";

/**
 * Skills for **Rovo CLI** (`rovo`), the successor to Rovo Dev CLI. Skills keep
 * Rovo Dev's Agent Skills layout and its `rovodev` frontmatter section, so this
 * reuses {@link RovodevSkill}; only the user directory moves to
 * `~/.rovo/skills/`, which Rovo CLI reads in place of `~/.rovodev/skills/`.
 * Rovo CLI also reads `~/.agents/skills/`, which stays a second root as it is
 * for `rovodev`. The target is global-only.
 *
 * @see https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta
 */
export class RovoSkill extends RovodevSkill {
  protected static override readonly globalConfigDir = ROVO_DIR;
  protected static override readonly toolTarget: ToolTarget = "rovo";
}
