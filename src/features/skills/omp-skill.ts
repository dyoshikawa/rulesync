import { OMP_LAYOUT } from "../../constants/omp-paths.js";
import { getOmpRulesyncOutputRoot } from "../../utils/omp.js";
import { PiSkill } from "./pi-skill.js";
import type { RulesyncSkill, RulesyncSkillFrontmatterInput } from "./rulesync-skill.js";

/**
 * Skill generator for **oh-my-pi** (`omp`), a fork of Pi. oh-my-pi keeps Pi's
 * `SKILL.md` format (`name` and `description` are required by its native
 * provider) and scans `skills/<name>/SKILL.md` under `.omp/` (project) and
 * the agent directory (`~/.omp/agent/` by default, global), so this target
 * reuses {@link PiSkill} with that layout.
 *
 * @see https://github.com/can1357/oh-my-pi/blob/main/docs/skills.md
 */
export class OmpSkill extends PiSkill {
  protected static override readonly layout = OMP_LAYOUT;

  /**
   * A relocated oh-my-pi agent directory (`OMP_PROFILE`, `PI_CODING_AGENT_DIR`,
   * `PI_CONFIG_DIR`) is not where `.rulesync/` belongs, so an imported skill
   * goes to the rulesync home instead.
   */
  protected override toRulesyncSkillWith(
    frontmatter: RulesyncSkillFrontmatterInput,
  ): RulesyncSkill {
    return super
      .toRulesyncSkillWith(frontmatter)
      .withOutputRoot(
        getOmpRulesyncOutputRoot({ nativeOutputRoot: this.outputRoot, global: this.global }),
      );
  }
}
