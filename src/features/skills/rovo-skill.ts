import { ROVO_DIR, ROVODEV_AGENTS_SKILLS_DIR_PATH } from "../../constants/rovodev-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { RovodevSkill } from "./rovodev-skill.js";
import type { ToolSkillSettablePaths } from "./tool-skill.js";

/**
 * Skills for **Rovo CLI** (`rovo`), the successor to Rovo Dev CLI. Skills keep
 * Rovo Dev's Agent Skills layout and its `rovodev` frontmatter section, so this
 * reuses {@link RovodevSkill}; only the user directory moves to
 * `~/.rovo/skills/`, which Rovo CLI reads in place of `~/.rovodev/skills/`.
 * The target is global-only.
 *
 * @see https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta
 */
export class RovoSkill extends RovodevSkill {
  protected static override readonly globalConfigDir = ROVO_DIR;
  protected static override readonly toolTarget: ToolTarget = "rovo";

  static override getSettablePaths(options: { global?: boolean } = {}): ToolSkillSettablePaths {
    // Rovo CLI also reads the shared `~/.agents/skills/`, but this target never
    // writes there, so that root is imported from and left out of `--delete`.
    return {
      relativeDirPath: super.getSettablePaths(options).relativeDirPath,
      importOnlySkillRoots: [ROVODEV_AGENTS_SKILLS_DIR_PATH],
    };
  }
}
